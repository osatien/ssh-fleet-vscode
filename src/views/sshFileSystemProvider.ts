import * as vscode from 'vscode';
import type { ConnectionRegistry } from '../ssh/connection.js';
import type { ConfigStore } from '../config/loader.js';
import { classifySftpError, isSftpEnoent, type SshSftp, type SftpStat } from '../ssh/sftp.js';
import type { SshConnection } from '../ssh/connection.js';
import { runRemoteCommand } from '../ssh/runner.js';
import { buildSftpBackupCommand } from '../features/backup.js';
import { log } from '../util/logger.js';

export const SCHEME = 'ssh-fleet';

interface ParsedUri {
  serverName: string;
  remotePath: string;
}

function parseUri(uri: vscode.Uri): ParsedUri {
  if (uri.scheme !== SCHEME) {
    throw new Error(`expected ${SCHEME}:// URI, got ${uri.scheme}://`);
  }
  if (!uri.authority) {
    throw new Error(`${SCHEME}:// URI is missing the server name (authority)`);
  }
  return {
    serverName: uri.authority,
    remotePath: uri.path === '' ? '/' : uri.path
  };
}

export function buildUri(serverName: string, remotePath: string): vscode.Uri {
  const path = remotePath.startsWith('/') ? remotePath : '/' + remotePath;
  return vscode.Uri.from({ scheme: SCHEME, authority: serverName, path });
}

function fileTypeFor(stat: SftpStat): vscode.FileType {
  if (stat.isSymbolicLink) {
    return vscode.FileType.SymbolicLink | (stat.isDirectory ? vscode.FileType.Directory : vscode.FileType.File);
  }
  if (stat.isDirectory) {
    return vscode.FileType.Directory;
  }
  return vscode.FileType.File;
}

function mapError(err: unknown, uri: vscode.Uri, op: string): vscode.FileSystemError {
  const code = (err as { code?: string | number }).code;
  const message = (err as Error).message ?? String(err);
  // VSCode's File Explorer turns FSP errors into a silent yellow ! with no
  // popup. Always log to OutputChannel so the operator has SOMETHING to look
  // at when a mounted folder appears empty.
  log.warn(`FSP ${op} failed on ${uri.toString()} (code=${String(code)}): ${message}`);
  // The FileSystemProvider contract requires FileSystemError instances —
  // a plain Error becomes an unhandled rejection in some VSCode versions.
  switch (classifySftpError(err)) {
    case 'enoent': return vscode.FileSystemError.FileNotFound(uri);
    case 'eacces': return vscode.FileSystemError.NoPermissions(uri);
    default: return vscode.FileSystemError.Unavailable(`SFTP ${op}: ${message}`);
  }
}

function unavailable(uri: vscode.Uri, msg: string): vscode.FileSystemError {
  return vscode.FileSystemError.Unavailable(`${uri.toString()}: ${msg}`);
}

/**
 * VSCode FileSystemProvider over SSH/SFTP.
 *
 * Each `ssh-fleet://<server-name>/<path>` URI resolves to the SSH connection for
 * that server (auto-connects on demand) and proxies all VFS operations through
 * an SFTPWrapper channel. The same connection backs interactive Terminals and
 * batch broadcasts simultaneously — SFTP is just a third channel on the same Client.
 */
export class SshFileSystemProvider implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  /**
   * Mtime of each remote file the moment we last read it — used to warn the
   * user if the remote changed externally between read and save.
   */
  private readonly lastSeenMtime = new Map<string, number>();

  /**
   * URIs already auto-backed-up since they were last read.
   *
   * Every other write path backs up once per operation, but an editor
   * saves over and over. Backing up each save would bury the copy that
   * actually matters — the content as it stood BEFORE this editing
   * session — under a pile of intermediate ones, and fill backupDir.
   * `readFile` clears the mark, so "once per editing session" falls out
   * naturally: opening a file reads it, so a later reopen backs up again.
   */
  private readonly backedUp = new Set<string>();

  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly config: ConfigStore
  ) {}

  private async connFor(serverName: string): Promise<SshConnection> {
    const server = this.config.config.servers.find(s => s.name === serverName);
    if (!server) {
      throw vscode.FileSystemError.FileNotFound(`server '${serverName}' not in config`);
    }
    return this.registry.ensure(server);
  }

  private async sftpFor(serverName: string): Promise<SshSftp> {
    return (await this.connFor(serverName)).sftp;
  }

  /**
   * Copy the current remote content aside before this provider destroys
   * it, honouring `safety.autoBackup` exactly as the command paths do.
   *
   * `verb` is the `autoBackup.commands` entry that gates it: a save over
   * an SFTP channel is an `upload`, deleting through the file explorer
   * is an `rm`. Returns whether a backup actually ran — false means
   * auto-backup is off or doesn't cover this verb, which the caller must
   * NOT record as "already backed up".
   *
   * Throws on failure, which aborts the operation. That matches every
   * other backed-up path: a safety net that silently lets the write
   * through when it fails is worse than no net, because the operator is
   * relying on it.
   */
  private async runAutoBackup(
    serverName: string,
    remotePath: string,
    verb: 'upload' | 'rm',
    failureSuffix: string
  ): Promise<boolean> {
    const cfg = this.config.config.safety.autoBackup;
    const cmd = buildSftpBackupCommand(remotePath, cfg, undefined, verb);
    // Null when auto-backup is off, has no backupDir, doesn't list this
    // verb, or the target IS the backup dir.
    if (!cmd) return false;
    const conn = await this.connFor(serverName);
    const r = await runRemoteCommand(conn, cmd, { timeoutMs: 30_000 });
    if (r.exitCode !== 0) {
      const detail = r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`;
      throw new Error(
        `Auto-backup of ${remotePath} failed: ${detail} (backupDir: ${cfg.backupDir})` +
        ` — ${failureSuffix}`
      );
    }
    log.info(`FSP auto-backed-up ${serverName}:${remotePath} before ${verb}`);
    return true;
  }

  watch(_uri: vscode.Uri, _options: { recursive: boolean; excludes: readonly string[] }): vscode.Disposable {
    // SFTP has no native file-watch — emit nothing. Save round-trips suffice.
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { serverName, remotePath } = parseUri(uri);
    let sftp: SshSftp;
    try {
      sftp = await this.sftpFor(serverName);
    } catch (err) {
      log.warn(`FSP stat: cannot open SFTP for ${serverName} — ${(err as Error).message}`);
      throw unavailable(uri, `cannot connect to ${serverName} — ${(err as Error).message}`);
    }
    try {
      const s = await sftp.stat(remotePath);
      return {
        type: fileTypeFor(s),
        size: s.size,
        mtime: s.mtime,
        ctime: s.ctime
      };
    } catch (err) {
      throw mapError(err, uri, 'stat');
    }
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const { serverName, remotePath } = parseUri(uri);
    let sftp: SshSftp;
    try {
      sftp = await this.sftpFor(serverName);
    } catch (err) {
      log.warn(`FSP readDirectory: cannot open SFTP for ${serverName} — ${(err as Error).message}`);
      throw unavailable(uri, `cannot connect to ${serverName} — ${(err as Error).message}`);
    }
    try {
      const entries = await sftp.readdir(remotePath);
      log.info(`FSP readDirectory ${serverName}:${remotePath} -> ${entries.length} entries`);
      return entries.map(e => [e.name, fileTypeFor(e.stat)] as [string, vscode.FileType]);
    } catch (err) {
      throw mapError(err, uri, 'readdir');
    }
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { serverName, remotePath } = parseUri(uri);
    const sftp = await this.sftpFor(serverName);
    try {
      const buf = await sftp.readFile(remotePath);
      // A fresh read starts a fresh editing session, so the next save
      // earns a backup again (see `backedUp`).
      this.backedUp.delete(uri.toString());
      try {
        const stat = await sftp.stat(remotePath);
        this.lastSeenMtime.set(uri.toString(), stat.mtime);
      } catch (err) {
        // stat failure on read isn't fatal — but log it. Without a recorded
        // mtime, the next save's conflict-detection silently disables.
        log.warn(`FSP readFile mtime probe failed for ${uri.toString()}: ${(err as Error).message}`);
      }
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err) {
      throw mapError(err, uri, 'readFile');
    }
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean }
  ): Promise<void> {
    const { serverName, remotePath } = parseUri(uri);
    const sftp = await this.sftpFor(serverName);
    let existed = true;
    let currentMtime: number | undefined;
    try {
      const stat = await sftp.stat(remotePath);
      currentMtime = stat.mtime;
    } catch (err) {
      // Only "file genuinely missing" justifies treating this as a create.
      // Permission-denied / transport-broken stats here would otherwise
      // make the conflict-detection check silently no-op and let the real
      // writeFile fail with the same error the user just hit invisibly.
      if (!isSftpEnoent(err)) {
        throw mapError(err, uri, 'writeFile-stat');
      }
      existed = false;
    }
    if (existed && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }
    if (!existed && !options.create) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    // Mtime conflict guard: if the remote file is newer than the last time
    // we read it, someone else changed it — warn before overwriting.
    if (existed && currentMtime !== undefined) {
      const seen = this.lastSeenMtime.get(uri.toString());
      if (seen !== undefined && currentMtime > seen) {
        const proceed = await vscode.window.showWarningMessage(
          `Remote ${remotePath} on ${serverName} was modified since you opened it. Overwrite anyway?`,
          { modal: true },
          'Overwrite'
        );
        if (proceed !== 'Overwrite') {
          throw new Error('Save cancelled — remote was modified externally');
        }
      }
    }

    // After the conflict guard, before the bytes land: an overwrite the
    // operator has just confirmed is still an overwrite.
    if (existed && !this.backedUp.has(uri.toString())) {
      // Marked only when a backup really ran: a skipped one must not
      // count, or enabling auto-backup mid-session would appear to do
      // nothing until the file is reopened.
      const ran = await this.runAutoBackup(
        serverName, remotePath, 'upload', 'the file was NOT saved'
      );
      if (ran) this.backedUp.add(uri.toString());
    }

    try {
      await sftp.writeFile(remotePath, Buffer.from(content));
      // Update our snapshot so the next save round-trip starts clean.
      try {
        const stat = await sftp.stat(remotePath);
        this.lastSeenMtime.set(uri.toString(), stat.mtime);
      } catch (err) {
        // Non-fatal — bytes are on disk. But the missing mtime means the
        // next save's conflict-detection silently disables; surface that.
        log.warn(`FSP writeFile mtime probe failed for ${uri.toString()}: ${(err as Error).message}`);
      }
      this.emitter.fire([{
        type: existed ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created,
        uri
      }]);
    } catch (err) {
      throw mapError(err, uri, 'writeFile');
    }
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    const { serverName, remotePath } = parseUri(uri);
    const sftp = await this.sftpFor(serverName);

    let s: SftpStat;
    try {
      s = await sftp.stat(remotePath);
    } catch (err) {
      throw mapError(err, uri, 'delete');
    }

    // Deleting is the least reversible thing this provider does, so the
    // net applies regardless of the file's editing history — unlike a
    // save there is no "already backed up this session" to lean on, and
    // the content may have changed since that backup was taken.
    // `cp -a` in the backup command covers directories too.
    await this.runAutoBackup(serverName, remotePath, 'rm', 'nothing was deleted');

    try {
      if (s.isDirectory) {
        if (!options.recursive) {
          await sftp.rmdir(remotePath);
        } else {
          await this.recursiveDelete(sftp, remotePath);
        }
      } else {
        await sftp.unlink(remotePath);
      }
      this.lastSeenMtime.delete(uri.toString());
      this.backedUp.delete(uri.toString());
      this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
    } catch (err) {
      throw mapError(err, uri, 'delete');
    }
  }

  private async recursiveDelete(sftp: SshSftp, remotePath: string): Promise<void> {
    const entries = await sftp.readdir(remotePath);
    for (const e of entries) {
      const child = remotePath.replace(/\/$/, '') + '/' + e.name;
      if (e.stat.isDirectory) {
        await this.recursiveDelete(sftp, child);
      } else {
        await sftp.unlink(child);
      }
    }
    await sftp.rmdir(remotePath);
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    const oldP = parseUri(oldUri);
    const newP = parseUri(newUri);
    if (oldP.serverName !== newP.serverName) {
      throw new Error('Cross-server rename is not supported');
    }
    const sftp = await this.sftpFor(oldP.serverName);
    if (!options.overwrite) {
      try {
        await sftp.stat(newP.remotePath);
        throw vscode.FileSystemError.FileExists(newUri);
      } catch (err) {
        if (err instanceof vscode.FileSystemError) {
          throw err;
        }
        // Only "target doesn't exist" justifies falling through to the
        // rename. Permission-denied / transport / other failures used to
        // be silently swallowed — that let the rename clobber a remote
        // file the operator didn't know was there. Surface every other
        // error via mapError so the operator sees it.
        if (!isSftpEnoent(err)) {
          throw mapError(err, newUri, 'rename-precheck');
        }
      }
    }
    try {
      await sftp.rename(oldP.remotePath, newP.remotePath);
      const seen = this.lastSeenMtime.get(oldUri.toString());
      this.lastSeenMtime.delete(oldUri.toString());
      if (seen !== undefined) {
        this.lastSeenMtime.set(newUri.toString(), seen);
      }
      this.emitter.fire([
        { type: vscode.FileChangeType.Deleted, uri: oldUri },
        { type: vscode.FileChangeType.Created, uri: newUri }
      ]);
    } catch (err) {
      throw mapError(err, oldUri, 'rename');
    }
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const { serverName, remotePath } = parseUri(uri);
    const sftp = await this.sftpFor(serverName);
    try {
      await sftp.mkdir(remotePath);
      this.emitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
    } catch (err) {
      log.error(`mkdir failed: ${remotePath}`, err);
      throw mapError(err, uri, 'mkdir');
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
