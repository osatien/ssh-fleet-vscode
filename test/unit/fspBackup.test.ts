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
};
let backupEnabled: boolean;
let fsp: InstanceType<typeof SshFileSystemProvider>;

/** Number of auto-backup commands run so far (the `cp -a` guard shape). */
const backupCalls = (): number =>
  runRemoteCommand.mock.calls.filter(c => String(c[1]).includes('cp -a')).length;

beforeEach(() => {
  runRemoteCommand.mockReset().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  backupEnabled = true;
  sftp = {
    stat: vi.fn().mockResolvedValue({ mtime: 1000, size: 2, ctime: 1000, isDirectory: false }),
    readFile: vi.fn().mockResolvedValue(Buffer.from('hi')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined)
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
            commands: ['rm', 'mv', 'cp', '>', 'sed', 'upload']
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
    await save();
    await fsp.delete(URI, { recursive: false });
    await save();
    expect(backupCalls()).toBe(2);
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
