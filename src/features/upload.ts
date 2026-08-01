import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

const execFileP = promisify(execFile);
import type { AppConfig, ServerConfig } from '../config/types.js';
import type { ConnectionRegistry, SshConnection } from '../ssh/connection.js';
import type { OutputManager } from '../output/channel.js';
import type { VirtualCwdState } from '../state/cwd.js';
import { runRemoteCommand } from '../ssh/runner.js';
import { buildSftpBackupCommand } from './backup.js';
import { classifySftpError, isSftpEnoent } from '../ssh/sftp.js';
import { gateAutoConnect } from './autoConnect.js';

function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_./@:%+=,-]+$/.test(s)) {
    return s;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface UploadOutcome {
  ok: number;
  failed: number;
}

/**
 * The shared multi-server SFTP upload pipeline — used by the panel's
 * ad-hoc upload row, the panel's drag-and-drop, and the server-tree
 * drag-and-drop. Four phases:
 *  1. per-server: connect (registry.ensure) + resolve whether `dest`
 *     behaves as a directory (`/home/x` and `/home/x/` both mean "drop
 *     the file inside"; matches GNU cp semantics)
 *  2. destCheck: stat each final remote path, collect pre-existing ones
 *  3. one overwrite-confirmation modal listing every collision
 *  4. upload (auto-backup wrap → mkdirP → write → optional chmod 0755)
 *
 * Flow-level aborts/cancellations are surfaced through `note` so each
 * entry point can render them in its own UI (panel line vs toast);
 * per-server results always go to the OutputManager. Returns undefined
 * when the run aborted before phase 4.
 */
export async function uploadToServers(opts: {
  servers: readonly ServerConfig[];
  paths: readonly string[];
  dest: string;
  exec: boolean;
  config: AppConfig;
  registry: ConnectionRegistry;
  output: OutputManager;
  note: (text: string, kind: 'warn' | 'error') => void;
}): Promise<UploadOutcome | undefined> {
  const { servers, paths, dest, exec, config, registry, output, note } = opts;
  const multi = paths.length > 1;

  interface ServerCtx { server: ServerConfig; conn: SshConnection; destIsDir: boolean }
  // Prep is per-server fault-tolerant, matching the write phase below:
  // one unreachable host (bad key, flaky link) must not cancel the
  // upload for the other nineteen. Failures are reported on their own
  // server's line and that server drops out of the run.
  let failed = 0;
  const prepped = await Promise.all(servers.map(async (server): Promise<ServerCtx | undefined> => {
    try {
      const conn = await registry.ensure(server);
      let destIsDir = dest.endsWith('/');
      let destExists = false;
      try {
        const st = await conn.sftp.stat(dest);
        destExists = true;
        if (st.isDirectory) destIsDir = true;
      } catch (err) {
        if (!isSftpEnoent(err)) throw err;
        // ENOENT → leave defaults; treat as new file path (single-file
        // case) or fail validation (multi-file case below).
      }
      // Multi-file requires dest to be an existing directory — there's
      // no sensible interpretation of "drop N files at one file path".
      if (multi && !destIsDir) {
        throw new Error(
          `needs ${dest} to be an existing directory for a multi-file upload ` +
          `(${destExists ? 'it is a file' : 'does not exist'})`
        );
      }
      return { server, conn, destIsDir };
    } catch (err) {
      output.line(server.name, `✗ upload prep failed: ${(err as Error).message}`);
      failed++;
      return undefined;
    }
  }));
  const serverCtxs = prepped.filter((c): c is ServerCtx => !!c);
  if (serverCtxs.length === 0) {
    note('✗ upload aborted — no server could be prepared (see output)', 'error');
    return { ok: 0, failed };
  }

  // destCheck overwrite confirmation, gated on the operator's safety
  // config exactly like `upload` tasks are.
  const destCheckCfg = config.safety.destCheck;
  if (destCheckCfg.enabled && destCheckCfg.commands.includes('upload')) {
    const existingTargets = (await Promise.all(
      serverCtxs.flatMap(({ server, conn, destIsDir }) =>
        paths.map(async localPath => {
          const baseName = localPath.split(/[\\/]/).pop() ?? 'upload';
          const remotePath = destIsDir
            ? dest.replace(/\/+$/, '') + '/' + baseName
            : dest;
          try {
            await conn.sftp.stat(remotePath);
            return { server: server.name, path: remotePath };
          } catch (err) {
            // ENOENT and EACCES (treat unreadable-but-existing as
            // present, matching destCheck.findExistingDestServers) —
            // only ENOENT means "doesn't exist".
            return isSftpEnoent(err) ? null : { server: server.name, path: remotePath };
          }
        })
      )
    )).filter((e): e is { server: string; path: string } => e !== null);

    // One modal for every collision. Truncate detail at 20 entries so a
    // 50-server fleet doesn't blow the dialog.
    if (existingTargets.length > 0) {
      const max = 20;
      const detail = existingTargets.slice(0, max).map(e => `${e.server}: ${e.path}`).join('\n');
      const more = existingTargets.length > max ? `\n... and ${existingTargets.length - max} more` : '';
      const proceed = await vscode.window.showWarningMessage(
        `Overwrite ${existingTargets.length} existing ${existingTargets.length === 1 ? 'file' : 'files'}?`,
        { modal: true, detail: detail + more },
        'Overwrite'
      );
      if (proceed !== 'Overwrite') {
        note('(upload cancelled — destinations already exist)', 'warn');
        return undefined;
      }
    }
  }

  let ok = 0;
  await Promise.all(serverCtxs.map(async ({ server, conn, destIsDir }) => {
    try {
      for (const localPath of paths) {
        const baseName = localPath.split(/[\\/]/).pop() ?? 'upload';
        const remotePath = destIsDir
          ? dest.replace(/\/+$/, '') + '/' + baseName
          : dest;
        const data = await fs.readFile(localPath);
        // Auto-backup pre-existing dest if operator has autoBackup +
        // 'upload' enabled. buildSftpBackupCommand returns null when
        // disabled, in which case we skip straight to mkdir + write.
        const backupCmd = buildSftpBackupCommand(remotePath, config.safety.autoBackup);
        if (backupCmd) {
          const r = await runRemoteCommand(conn, backupCmd, { timeoutMs: 30_000 });
          if (r.exitCode !== 0) {
            throw new Error(`auto-backup failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`}`);
          }
        }
        const dirOnly = remotePath.slice(0, remotePath.lastIndexOf('/'));
        if (dirOnly) await conn.sftp.mkdirP(dirOnly);
        await conn.sftp.writeFile(remotePath, data);
        if (exec) {
          const r = await runRemoteCommand(
            conn,
            `chmod 0755 ${shellQuote(remotePath)}`,
            { timeoutMs: 10_000 }
          );
          if (r.exitCode !== 0) {
            output.line(
              server.name,
              `⚠ chmod 0755 failed for ${remotePath}: ${r.stderr.trim() || r.stdout.trim()}`
            );
          }
        }
        output.line(
          server.name,
          `✓ ${remotePath} (${(data.byteLength / 1024).toFixed(1)} KB${exec ? ', mode 0755' : ''})`
        );
        ok++;
      }
    } catch (err) {
      // Translate ssh2's terse "Failure" into something actionable. SFTP
      // SSH_FX_FAILURE (code 4) lumps permission, disk-full, quota, and
      // "writing to a directory" together — point the operator at the
      // most likely culprits instead of leaving them stumped.
      const e = err as Error & { code?: string | number };
      const kind = classifySftpError(err);
      const codeTag = e.code !== undefined ? ` (code=${e.code})` : '';
      let humanMsg: string;
      if (kind === 'eacces') {
        humanMsg = `permission denied${codeTag} — verify ${server.user} can write to ${dest}`;
      } else if (kind === 'enoent') {
        humanMsg = `path not found${codeTag} — ${dest} or its parent dir doesn't exist`;
      } else if (e.message === 'Failure') {
        humanMsg =
          `SFTP failure${codeTag} — likely permission, quota, disk full, or dest is a directory ` +
          `(try \`ls -ld ${dest}\` and \`df -h\` on the server)`;
      } else {
        humanMsg = `${e.message}${codeTag}`;
      }
      output.line(server.name, `✗ upload failed: ${humanMsg}`);
      failed++;
    }
  }));

  return { ok, failed };
}

/**
 * Destination confirmation for drop uploads — ALWAYS shown, even when
 * the target directory is unambiguous. A drop is a low-precision
 * gesture (files can land on the panel by accident, and "which dir am I
 * in right now?" is exactly the thing operators lose track of), so the
 * upload never starts without an explicit Enter on a visible path.
 * When the targets' working directory isn't established yet (server
 * just ticked / not connected) or differs between servers, the prompt
 * says so explicitly and requires the operator to type the destination.
 */
export async function promptUploadDest(opts: {
  fileCount: number;
  serverNames: readonly string[];
  commonCwd: string | undefined;
}): Promise<string | undefined> {
  const known = !!opts.commonCwd;
  // The exact target list must be visible IN the confirmation — a count
  // alone can hide a stale tick. Truncate past 8 so a big fleet doesn't
  // push the actual question out of view.
  const max = 8;
  const names = opts.serverNames.slice(0, max).join(', ')
    + (opts.serverNames.length > max ? ` … +${opts.serverNames.length - max} more` : '');
  const dest = await vscode.window.showInputBox({
    title: `Upload ${opts.fileCount} file(s) to ${opts.serverNames.length} server(s)?`,
    prompt: known
      ? `Target servers: ${names} — confirm the destination directory, Enter uploads, Esc cancels.`
      : `Target servers: ${names} — ⚠ their current directory is NOT established yet ` +
        '(just selected / not connected / directories differ), type the destination explicitly.',
    value: known ? opts.commonCwd!.replace(/\/+$/, '') + '/' : '/',
    ignoreFocusOut: true,
    validateInput: v => v.trim().startsWith('/') ? undefined : 'Absolute path required'
  });
  const trimmed = dest?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * The server-tree drag-and-drop upload flow: files dropped on a server
 * node / group node / the blank area upload to that server / the group
 * members / the ticked selection. Runs the auto-connect gate, the cap,
 * a destination InputBox (pre-filled with the targets' common cwd),
 * then the shared pipeline. Notes surface as toasts here — the drop
 * didn't happen in the panel, so panel lines would go unseen.
 */
export async function treeDropUploadFlow(deps: {
  servers: readonly ServerConfig[];
  paths: readonly string[];
  config: AppConfig;
  registry: ConnectionRegistry;
  output: OutputManager;
  cwd: VirtualCwdState;
}): Promise<void> {
  const { servers, config, registry, output, cwd } = deps;

  // Partition the drop: SFTP can only write files, so dropped FOLDERS
  // are packed into .tar.gz locally first (tar over zip — every fleet
  // host can unpack tar.gz, `unzip` is frequently missing; local tar
  // exists on macOS/Linux and Windows 10+).
  const filePaths: string[] = [];
  const dirPaths: string[] = [];
  for (const p of deps.paths) {
    try {
      const st = await fs.stat(p);
      (st.isDirectory() ? dirPaths : filePaths).push(p);
    } catch {
      // vanished between drop and stat — skip
    }
  }
  if (filePaths.length === 0 && dirPaths.length === 0) return;

  let extractAfter = false;
  if (dirPaths.length > 0) {
    const folderNames = dirPaths.map(d => path.basename(d.replace(/[\\/]+$/, ''))).join(', ');
    const choice = await vscode.window.showInformationMessage(
      `${dirPaths.length} folder(s) dropped — packed as .tar.gz locally before upload.`,
      {
        modal: true,
        detail:
          `Folders: ${folderNames}\n\n` +
          `"Upload & Extract" unpacks each archive in the destination directory ` +
          `on every server and removes the archive; "Archive Only" leaves the .tar.gz there.`
      },
      'Upload & Extract',
      'Archive Only'
    );
    if (!choice) return;
    extractAfter = choice === 'Upload & Extract';
  }

  const gated = await gateAutoConnect(servers, registry, config.settings.autoConnectOnRun);
  if (!gated) return;
  if (gated.length === 0) {
    void vscode.window.showWarningMessage(
      'SSH Fleet: no connected servers among the drop targets — connect first, or set autoConnectOnRun.'
    );
    return;
  }
  const cap = config.settings.maxServersPerAction;
  if (cap > 0 && gated.length > cap) {
    void vscode.window.showErrorMessage(
      `SSH Fleet: drop upload blocked — ${gated.length} servers exceeds settings.maxServersPerAction = ${cap}.`
    );
    return;
  }

  const dest = await promptUploadDest({
    fileCount: filePaths.length + dirPaths.length,
    serverNames: gated.map(s => s.name),
    commonCwd: cwd.commonCwd(gated.map(s => s.name))
  });
  if (!dest) return;
  const destClean = dest.replace(/\/+$/, '');

  // Pack folders only now — all prompts are behind us, no wasted work
  // when the operator cancels earlier.
  let packDir: string | undefined;
  const archiveNames: string[] = [];
  const uploadPaths = [...filePaths];
  try {
    if (dirPaths.length > 0) {
      packDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-fleet-pack-'));
      for (const dir of dirPaths) {
        const base = path.basename(dir.replace(/[\\/]+$/, ''));
        const archive = path.join(packDir, `${base}.tar.gz`);
        try {
          // `--` ends option parsing — a folder named e.g.
          // `--checkpoint-action=exec=…` must be a positional operand,
          // never a GNU tar flag (classic argv-injection vector).
          await execFileP('tar', ['-czf', archive, '-C', path.dirname(dir), '--', base]);
        } catch (err) {
          const e = err as Error & { code?: string };
          const hint = e.code === 'ENOENT'
            ? ' (no `tar` on this machine — Windows 10 1803+ ships tar.exe; on older systems install tar, or upload files individually)'
            : '';
          void vscode.window.showErrorMessage(
            `SSH Fleet: packing folder '${base}' failed — ${e.message}${hint}`
          );
          return;
        }
        uploadPaths.push(archive);
        archiveNames.push(`${base}.tar.gz`);
      }
    }

    output.header(
      `▶ Drop upload: ${uploadPaths.length} file(s) → ${destClean}/ on ${gated.length} server(s)`
    );
    const res = await uploadToServers({
      servers: gated,
      paths: uploadPaths,
      // Trailing slash forces directory semantics — the prompt asked for a dir.
      dest: destClean + '/',
      exec: false,
      config,
      registry,
      output,
      note: (text, kind) => {
        const show = kind === 'error' ? vscode.window.showErrorMessage : vscode.window.showWarningMessage;
        void show(`SSH Fleet: ${text}`);
      }
    });
    if (!res) return;
    output.header(`■ Drop upload done: ${res.ok} succeeded${res.failed ? `, ${res.failed} failed` : ''}`);
    if (res.failed > 0) {
      void vscode.window.showWarningMessage(
        `SSH Fleet: drop upload — ${res.failed} upload(s) failed, see SSH Fleet output.`
      );
    }

    // Remote extraction — per server; a server whose upload failed will
    // fail extraction too and report on its own line.
    if (extractAfter && archiveNames.length > 0) {
      const extractCmd = archiveNames.map(n =>
        `tar -xzf ${shellQuote(`${destClean}/${n}`)} -C ${shellQuote(destClean)} && ` +
        `rm -f ${shellQuote(`${destClean}/${n}`)}`
      ).join(' && ');
      await Promise.all(gated.map(async server => {
        const conn = registry.get(server.name);
        if (!conn) return;
        const r = await runRemoteCommand(conn, extractCmd, { timeoutMs: 120_000 });
        output.line(server.name, r.exitCode === 0
          ? `✓ extracted ${archiveNames.join(', ')} in ${destClean}`
          : `✗ extract failed (exit ${r.exitCode}): ${r.stderr.trim() || r.stdout.trim()}`);
      }));
    }
  } finally {
    if (packDir) {
      await fs.rm(packDir, { recursive: true, force: true }).catch(() => { /* best-effort */ });
    }
  }
}
