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
import { utcStamp } from '../util/timestamp.js';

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
 * argv + env for packing a dropped folder into `<archive>`. Exported so
 * tests pin the SHIPPED command rather than a copy that can drift:
 * the macOS-metadata exclusions and the `--` option terminator are both
 * behaviour we never want to lose silently.
 */
export function packFolderArgs(
  archive: string,
  parent: string,
  base: string
): { args: string[]; env: NodeJS.ProcessEnv } {
  // `.DS_Store` is Finder's own folder-state file and `._name`
  // AppleDouble companions carry macOS extended attributes — on a Linux
  // target both extract as visible junk beside the real files.
  const args = ['-czf', archive, '--exclude', '.DS_Store', '--exclude', '._*'];
  if (process.platform === 'darwin') {
    // bsdtar-only flag; GNU tar on Linux/Windows would reject it.
    args.splice(2, 0, '--no-mac-metadata');
  }
  // `--` ends option parsing — a folder named e.g.
  // `--checkpoint-action=exec=…` must be a positional operand, never a
  // tar flag (classic argv-injection vector).
  args.push('-C', parent, '--', base);
  // COPYFILE_DISABLE is the older macOS switch for the same AppleDouble
  // behaviour — belt and braces across OS versions.
  return { args, env: { ...process.env, COPYFILE_DISABLE: '1' } };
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
  /**
   * When set (JS ms), stamp this mtime on every written file instead of
   * leaving the remote's "now". Used by server→server sync, where the
   * point is to make targets identical to the source — including its
   * timestamp. Deploy-style uploads leave this unset so `ls -ltr` still
   * surfaces "what landed here recently".
   */
  preserveMtimeMs?: number;
}): Promise<UploadOutcome | undefined> {
  const { servers, paths, dest, exec, config, registry, output, note, preserveMtimeMs } = opts;
  const multi = paths.length > 1;
  // ONE stamp for the whole fan-out: the backups this upload displaces
  // are one operation and must be named identically on every server —
  // and two servers stamping the same second independently would be
  // indistinguishable anyway.
  const backupStamp = utcStamp();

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
        const backupCmd = buildSftpBackupCommand(remotePath, config.safety.autoBackup, backupStamp);
        if (backupCmd) {
          const r = await runRemoteCommand(conn, backupCmd, { timeoutMs: 30_000 });
          if (r.exitCode !== 0) {
            throw new Error(
              `auto-backup failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`}` +
              ` (backupDir: ${config.safety.autoBackup.backupDir}) — the write was NOT performed`
            );
          }
        }
        const dirOnly = remotePath.slice(0, remotePath.lastIndexOf('/'));
        if (dirOnly) await conn.sftp.mkdirP(dirOnly);
        // NOTE: the remote file deliberately gets the CURRENT time, not
        // the local file's mtime. `ls -ltr` (this extension's default
        // listing command) is how operators answer "what changed on this
        // box recently / did my deploy land?" — a file that keeps its
        // authoring date would sort as old and hide the change. Same
        // reason scp and rsync only preserve times when asked (-p/-t).
        // The previous content keeps its original timestamps in the
        // auto-backup copy, so nothing is lost.
        await conn.sftp.writeFile(remotePath, data);
        if (preserveMtimeMs !== undefined) {
          // Best-effort: a server may refuse utimes for a non-owner, and
          // that must not fail an upload whose bytes already landed.
          const secs = Math.floor(preserveMtimeMs / 1000);
          try {
            await conn.sftp.utimes(remotePath, secs, secs);
          } catch { /* timestamps are a nicety; the bytes are the payload */ }
        }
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
 * Resolve a staging directory ON a server: use `settings.remoteTempDir`
 * when this login user can create it, else fall back to `$HOME` (always
 * writable, and never noexec in practice). Returns the directory that
 * actually exists afterwards, so callers can report where things landed.
 *
 * Needed because remoteTempDir is one config value applied to a whole
 * fleet: a path under one account's home, or a locked-down /tmp, is
 * fine on some hosts and unusable on others. Failing the whole
 * operation there would be needless — the staging location is an
 * implementation detail, not something worth aborting over.
 */
export async function resolveRemoteStagingDir(
  conn: SshConnection,
  configured: string,
  onFallback?: (used: string, wanted: string) => void
): Promise<string> {
  const wanted = configured.replace(/\/+$/, '') || '/';
  const r = await runRemoteCommand(
    conn,
    // `[ -w ]` matters as much as the mkdir: `mkdir -p` on a directory
    // that ALREADY exists exits 0 whether or not this user can write
    // into it, so a pre-existing shared staging dir would be reported as
    // usable and every later write would fail. Same probe shape as
    // state/backupHealth.ts uses for the backup directory.
    `mkdir -p ${shellQuote(wanted)} 2>/dev/null && [ -w ${shellQuote(wanted)} ] ` +
    `&& printf %s ${shellQuote(wanted)} || printf %s "$HOME"`,
    { timeoutMs: 15_000 }
  );
  const used = (r.stdout.trim() || '/tmp').replace(/\/+$/, '') || '/';
  if (used !== wanted) onFallback?.(used, wanted);
  return used;
}

/**
 * Confirm before extracting archives over directories that already
 * exist on any target. Extraction MERGES (same-named files overwritten,
 * everything else left), which the upload-phase destCheck can't see —
 * it only ever stats the `.tar.gz`. Returns false when the operator
 * declines. Gated by the same destCheck switch as file overwrites.
 */
export async function confirmDirectoryMerge(opts: {
  servers: readonly ServerConfig[];
  destDir: string;
  folderNames: readonly string[];
  config: AppConfig;
  registry: ConnectionRegistry;
}): Promise<boolean> {
  const { servers, destDir, folderNames, config, registry } = opts;
  const destCheckCfg = config.safety.destCheck;
  if (!destCheckCfg.enabled || !destCheckCfg.commands.includes('upload')) return true;

  const existing: string[] = [];
  await Promise.all(servers.map(async server => {
    const conn = registry.get(server.name);
    if (!conn) return;
    for (const folder of folderNames) {
      const p = `${destDir}/${folder}`;
      try {
        const st = await conn.sftp.stat(p);
        if (st.isDirectory) existing.push(`${server.name}: ${p}`);
      } catch {
        // missing → nothing to collide with
      }
    }
  }));
  if (existing.length === 0) return true;

  const max = 20;
  const list = existing.slice(0, max).join('\n')
    + (existing.length > max ? `\n… and ${existing.length - max} more` : '');
  const proceed = await vscode.window.showWarningMessage(
    `Merge into ${existing.length} existing director${existing.length === 1 ? 'y' : 'ies'}?`,
    {
      modal: true,
      detail:
        `${list}\n\nExtracting overwrites same-named files inside; ` +
        'other files there are left untouched.\n\n' +
        // Must mirror buildSftpBackupCommand's OWN gate exactly (enabled
        // AND 'upload' in commands) — promising a backup that won't run
        // is worse than promising none.
        (config.safety.autoBackup.enabled
          && config.safety.autoBackup.commands.includes('upload')
          ? `Each directory is copied to ${config.safety.autoBackup.backupDir} first.`
          : 'Auto-backup will NOT run for this — overwritten files are not recoverable.')
    },
    'Merge & Extract'
  );
  return proceed === 'Merge & Extract';
}

/**
 * Back up the target directories (autoBackup permitting) and extract the
 * uploaded archives in `destDir`, removing each archive afterwards.
 * Per-server: a backup failure skips that server's extraction, and a
 * dropped channel is reported on that server's line rather than
 * escaping as an unhandled rejection.
 */
export async function extractArchivesOnServers(opts: {
  servers: readonly ServerConfig[];
  destDir: string;
  archiveNames: readonly string[];
  config: AppConfig;
  registry: ConnectionRegistry;
  output: OutputManager;
  /**
   * `tar -m` — ignore the mtimes stored in the archive and stamp the
   * extraction time instead. True for deploy-style uploads (so `ls -ltr`
   * shows what just landed, matching how plain file uploads behave);
   * false for server→server sync, where the target should end up
   * byte-and-timestamp identical to the source.
   */
  setMtimeToNow?: boolean;
}): Promise<void> {
  const { servers, destDir, archiveNames, config, registry, output, setMtimeToNow } = opts;
  const folderNames = archiveNames.map(n => n.replace(/\.tar\.gz$/, ''));
  const backupStamp = utcStamp();
  const flags = setMtimeToNow ? '-xzmf' : '-xzf';
  const extractCmd = archiveNames.map(n =>
    `tar ${flags} ${shellQuote(`${destDir}/${n}`)} -C ${shellQuote(destDir)} && ` +
    `rm -f ${shellQuote(`${destDir}/${n}`)}`
  ).join(' && ');

  await Promise.all(servers.map(async server => {
    const conn = registry.get(server.name);
    if (!conn) return;
    try {
      // The upload phase only ever saw the .tar.gz; the directory it
      // unpacks over is what actually loses content. `cp -a` recurses,
      // so the same helper (and mirror layout) covers a whole tree.
      for (const folder of folderNames) {
        const backupCmd = buildSftpBackupCommand(`${destDir}/${folder}`, config.safety.autoBackup, backupStamp);
        if (!backupCmd) continue;
        const b = await runRemoteCommand(conn, backupCmd, { timeoutMs: 300_000 });
        if (b.exitCode !== 0) {
          output.line(
            server.name,
            `✗ extract skipped — backup of ${destDir}/${folder} failed: ` +
            (b.stderr.trim() || b.stdout.trim() || `exit ${b.exitCode}`)
          );
          return;
        }
      }
      const r = await runRemoteCommand(conn, extractCmd, { timeoutMs: 120_000 });
      output.line(server.name, r.exitCode === 0
        ? `✓ extracted ${archiveNames.join(', ')} in ${destDir}`
        : `✗ extract failed (exit ${r.exitCode}): ${r.stderr.trim() || r.stdout.trim()}`);
    } catch (err) {
      // runRemoteCommand REJECTS (not just non-zero exit) when the
      // channel dies mid-command — realistic for a multi-minute `cp -a`.
      output.line(server.name, `✗ extract failed: ${(err as Error).message}`);
    }
  }));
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
  // The exact target list must be visible IN the confirmation — a count
  // alone can hide a stale tick. Truncate past 8 so a big fleet doesn't
  // push the actual question out of view.
  const max = 8;
  const names = opts.serverNames.slice(0, max).join(', ')
    + (opts.serverNames.length > max ? ` … +${opts.serverNames.length - max} more` : '');

  // Known destination → one-click confirm. Re-typing a path the operator
  // can already read on screen is friction without safety value; what
  // matters is that they SEE which servers and which directory before
  // anything is written, and can still redirect it.
  if (opts.commonCwd) {
    const dir = opts.commonCwd.replace(/\/+$/, '') + '/';
    // Destination on its own line, first — it's the single fact most
    // worth double-checking, and buried in the title it reads as part
    // of a sentence instead of as a path.
    const choice = await vscode.window.showInformationMessage(
      `Upload ${opts.fileCount} file(s)?`,
      {
        modal: true,
        detail:
          `Destination:\n${dir}\n\n` +
          `Servers (${opts.serverNames.length}):\n${names}`
      },
      'Upload',
      'Change destination…'
    );
    if (!choice) return undefined;
    if (choice === 'Upload') return dir;
  }

  // No established directory (server just ticked / not connected /
  // directories differ), or the operator asked to redirect — make them
  // state the destination explicitly.
  const dest = await vscode.window.showInputBox({
    title: `Upload ${opts.fileCount} file(s) to ${opts.serverNames.length} server(s)?`,
    prompt: opts.commonCwd
      ? `Target servers: ${names}`
      : `Target servers: ${names} — ⚠ their current directory is NOT established yet ` +
        '(just selected / not connected / directories differ), type the destination explicitly.',
    value: opts.commonCwd ? opts.commonCwd.replace(/\/+$/, '') + '/' : '/',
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
        const { args, env } = packFolderArgs(archive, path.dirname(dir), base);
        try {
          await execFileP('tar', args, { env });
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
      // Extraction MERGES into an existing directory (same-named files
      // overwritten, others left). The upload-phase destCheck only saw
      // the .tar.gz — the directory it unpacks into is a separate,
      // usually-more-consequential collision, so confirm it here.
      const folderNames = archiveNames.map(n => n.replace(/\.tar\.gz$/, ''));
      const merged = await confirmDirectoryMerge({
        servers: gated, destDir: destClean, folderNames, config, registry
      });
      if (!merged) {
        output.header(
          `■ Extraction skipped — archives left in ${destClean} on ${gated.length} server(s)`
        );
        return;
      }
      await extractArchivesOnServers({
        servers: gated, destDir: destClean, archiveNames, config, registry, output,
        // Deploy semantics, same as this flow's plain file uploads: the
        // freshly-landed files should show up at the end of `ls -ltr`.
        setMtimeToNow: true
      });
    }
  } finally {
    if (packDir) {
      await fs.rm(packDir, { recursive: true, force: true }).catch(() => { /* best-effort */ });
    }
  }
}
