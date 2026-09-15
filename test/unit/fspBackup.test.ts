import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as vscode from 'vscode';

const runRemoteCommand = vi.fn();
vi.mock('../../src/ssh/runner.js', () => ({
  runRemoteCommand: (...args: unknown[]) => runRemoteCommand(...args)
}));

const { SshFileSystemProvider } = await import('../../src/views/sshFileSystemProvider.js');

/**
 * Saving a remote file from the editor overwrites it just as surely as
 * `sed -i` does, and until this was wired up only the command paths
 * honoured `safety.autoBackup` — so the same file was protected or not
 * depending on which door you came in through.
 */

const uriFor = (server: string, path: string): vscode.Uri =>
  vscode.Uri.from({ scheme: 'ssh-fleet', authority: server, path }) as vscode.Uri;

const URI = uriFor('web-01', '/etc/app.conf');
const BYTES = new Uint8Array([104, 105]);

let sftp: {
  stat: ReturnType<typeof vi.fn>;
  readFile: ReturnType<typeof vi.fn>;
  writeFile: ReturnType<typeof vi.fn>;
  unlink: ReturnType<typeof vi.fn>;
  rmdir: ReturnType<typeof vi.fn>;
  readdir: ReturnType<typeof vi.fn>;
};
let backupEnabled: boolean;
let verbs: string[];
let fsp: InstanceType<typeof SshFileSystemProvider>;

/** Number of auto-backup commands run so far (the `cp -a` guard shape). */
const backupCalls = (): number =>
  runRemoteCommand.mock.calls.filter(c => String(c[1]).includes('cp -a')).length;

beforeEach(() => {
  runRemoteCommand.mockReset().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  backupEnabled = true;
  verbs = ['rm', 'mv', 'cp', '>', 'sed', 'upload'];
  sftp = {
    stat: vi.fn().mockResolvedValue({ mtime: 1000, size: 2, ctime: 1000, isDirectory: false }),
    readFile: vi.fn().mockResolvedValue(Buffer.from('hi')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    rmdir: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn().mockResolvedValue([])
  };
  const registry = { ensure: vi.fn().mockResolvedValue({ sftp }) };
  const config = {
    get config() {
      return {
        servers: [{ name: 'web-01', host: '10.0.0.1' }],
        safety: {
          autoBackup: {
            enabled: backupEnabled,
            backupDir: '/opt/backup',
            commands: verbs
          }
        }
      };
    }
  };
  fsp = new SshFileSystemProvider(registry as never, config as never);
});

const save = (): Promise<void> =>
  fsp.writeFile(URI, BYTES, { create: true, overwrite: true });

describe('editor saves honour safety.autoBackup', () => {
  it('backs up the existing content before the write lands', async () => {
    await save();
    expect(backupCalls()).toBe(1);
    // Backup must be ordered BEFORE the write, or it copies the new content.
    expect(runRemoteCommand.mock.invocationCallOrder[0])
      .toBeLessThan(sftp.writeFile.mock.invocationCallOrder[0]);
    expect(String(runRemoteCommand.mock.calls[0][1])).toContain('/opt/backup');
  });

  it('does not back up when auto-backup is off', async () => {
    backupEnabled = false;
    await save();
    expect(backupCalls()).toBe(0);
    expect(sftp.writeFile).toHaveBeenCalled();
  });

  it('does not back up a file that does not exist yet', async () => {
    sftp.stat.mockRejectedValue(Object.assign(new Error('no such file'), { code: 2 }));
    await save();
    expect(backupCalls()).toBe(0);
    expect(sftp.writeFile).toHaveBeenCalled();
  });

  it('aborts the save when the backup fails, leaving the remote untouched', async () => {
    runRemoteCommand.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'Permission denied' });
    await expect(save()).rejects.toThrow(/Permission denied[\s\S]*NOT saved/);
    expect(sftp.writeFile).not.toHaveBeenCalled();
  });
});

describe('one backup per editing session, not per keystroke', () => {
  it('backs up the first save only', async () => {
    await save();
    await save();
    await save();
    expect(backupCalls()).toBe(1);
    expect(sftp.writeFile).toHaveBeenCalledTimes(3);
  });

  it('backs up again after the file is re-read, which starts a new session', async () => {
    await save();
    await fsp.readFile(URI);     // reopening reads
    await save();
    expect(backupCalls()).toBe(2);
  });

  it('backs up again after the file is deleted and recreated', async () => {
    await save();                                  // 1 — first save
    await fsp.delete(URI, { recursive: false });   // 2 — the delete itself
    await save();                                  // 3 — mark was cleared
    // 3 rather than 2 is the point: without the delete clearing the
    // session mark, the recreated file's first save would go unbacked.
    expect(backupCalls()).toBe(3);
  });

  it('starts backing up from the next save when auto-backup is switched on mid-session', async () => {
    // A skipped backup must not count as "already backed up", or enabling
    // the setting would appear to do nothing until the file is reopened.
    backupEnabled = false;
    await save();
    backupEnabled = true;
    await save();
    expect(backupCalls()).toBe(1);
  });

  it('tracks each file separately', async () => {
    await save();
    await fsp.writeFile(uriFor('web-01', '/etc/other.conf'), BYTES,
      { create: true, overwrite: true });
    expect(backupCalls()).toBe(2);
  });
});

describe('deletes through the file explorer are backed up too', () => {
  // Deleting is the least reversible thing the provider does, and it was
  // the one path with no net: right-click Delete in the console backed
  // up, the same file removed from the explorer did not.
  it('copies the file aside before unlinking it', async () => {
    await fsp.delete(URI, { recursive: false });
    expect(backupCalls()).toBe(1);
    expect(runRemoteCommand.mock.invocationCallOrder[0])
      .toBeLessThan(sftp.unlink.mock.invocationCallOrder[0]);
  });

  it('aborts the delete when the backup fails, leaving the file in place', async () => {
    runRemoteCommand.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'Read-only file system' });
    await expect(fsp.delete(URI, { recursive: false }))
      .rejects.toThrow(/Read-only file system[\s\S]*nothing was deleted/);
    expect(sftp.unlink).not.toHaveBeenCalled();
  });

  it('backs up a directory as well — cp -a covers both', async () => {
    sftp.stat.mockResolvedValue({ mtime: 1000, size: 0, ctime: 1000, isDirectory: true });
    await fsp.delete(URI, { recursive: true });
    expect(backupCalls()).toBe(1);
  });

  it('is gated by the rm verb, not upload', async () => {
    // An operator who listed only `upload` asked for uploads to be
    // backed up, not deletions — the verbs are separate on purpose.
    verbs = ['upload'];
    await fsp.delete(URI, { recursive: false });
    expect(backupCalls()).toBe(0);
    expect(sftp.unlink).toHaveBeenCalled();
  });

  it('still backs up a save when only upload is listed', async () => {
    verbs = ['upload'];
    await save();
    expect(backupCalls()).toBe(1);
  });

  it('does not back up a delete when auto-backup is off', async () => {
    backupEnabled = false;
    await fsp.delete(URI, { recursive: false });
    expect(backupCalls()).toBe(0);
    expect(sftp.unlink).toHaveBeenCalled();
  });
});
