import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { promptUploadDest, packFolderArgs } from '../../src/features/upload.js';

const execFileP = promisify(execFile);
const inputBox = vi.mocked(vscode.window.showInputBox);
const infoModal = vi.mocked(vscode.window.showInformationMessage);

beforeEach(() => {
  inputBox.mockReset();
  inputBox.mockResolvedValue(undefined);
  infoModal.mockReset();
  infoModal.mockResolvedValue(undefined);
});

describe('promptUploadDest — known destination (one-click confirm)', () => {
  it('confirms via a modal naming the destination and servers, no typing', async () => {
    infoModal.mockResolvedValueOnce('Upload' as never);
    const dest = await promptUploadDest({
      fileCount: 2, serverNames: ['app1', 'app2', 'db-01'], commonCwd: '/opt/app'
    });
    expect(dest).toBe('/opt/app/');
    const [message, options] = infoModal.mock.calls[0];
    expect(message).toContain('2 file(s)');
    const detail = (options as { detail: string }).detail;
    // Destination gets its own line so it reads as a path, not prose.
    expect(detail).toContain('Destination:\n/opt/app/');
    expect(detail).toContain('app1, app2, db-01');
    expect((options as { modal: boolean }).modal).toBe(true);
    expect(inputBox).not.toHaveBeenCalled();
  });

  it('truncates the server list past 8 names', async () => {
    infoModal.mockResolvedValueOnce('Upload' as never);
    const names = Array.from({ length: 12 }, (_, i) => `s${i + 1}`);
    await promptUploadDest({ fileCount: 1, serverNames: names, commonCwd: '/x' });
    const detail = (infoModal.mock.calls[0][1] as { detail: string }).detail;
    expect(detail).toContain('s8');
    expect(detail).not.toContain('s9,');
    expect(detail).toContain('+4 more');
  });

  it('cancels when the modal is dismissed', async () => {
    expect(await promptUploadDest({ fileCount: 1, serverNames: ['a'], commonCwd: '/x' })).toBeUndefined();
    expect(inputBox).not.toHaveBeenCalled();
  });

  it('"Change destination…" falls through to the input box, pre-filled', async () => {
    infoModal.mockResolvedValueOnce('Change destination…' as never);
    inputBox.mockResolvedValueOnce('  /srv/other  ');
    const dest = await promptUploadDest({ fileCount: 1, serverNames: ['a'], commonCwd: '/opt/app' });
    expect(dest).toBe('/srv/other');
    expect(inputBox.mock.calls[0][0]!.value).toBe('/opt/app/');
  });
});

describe('promptUploadDest — unknown destination (must type)', () => {
  it('skips the modal and warns that the cwd is not established', async () => {
    await promptUploadDest({ fileCount: 1, serverNames: ['a'], commonCwd: undefined });
    expect(infoModal).not.toHaveBeenCalled();
    const opts = inputBox.mock.calls[0][0]!;
    expect(opts.prompt).toContain('NOT established');
    expect(opts.value).toBe('/');
  });

  it('returns the trimmed destination and lists servers', async () => {
    inputBox.mockResolvedValueOnce('  /opt/dest  ');
    const dest = await promptUploadDest({ fileCount: 1, serverNames: ['a', 'b'], commonCwd: undefined });
    expect(dest).toBe('/opt/dest');
    expect(inputBox.mock.calls[0][0]!.prompt).toContain('a, b');
  });

  it('cancels on Esc', async () => {
    expect(await promptUploadDest({ fileCount: 1, serverNames: ['a'], commonCwd: undefined })).toBeUndefined();
  });
});

/**
 * Round-trip test for the folder-drop pack/extract commands. Uses the
 * EXACT argv shapes treeDropUploadFlow builds (pack: `tar -czf <out>
 * -C <parent> -- <base>`; extract: `tar -xzf <archive> -C <dest>`) so a
 * behavioral drift in either command line fails here before it fails on
 * a fleet. Local tar only — the remote side runs the same tar family.
 */
describe('folder pack/extract round-trip (mirrors treeDropUploadFlow)', () => {
  async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-fleet-packtest-'));
    try {
      return await fn(dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  /** Uses the SHIPPED argv/env builder so a change to the real packing
   *  command is caught here rather than on someone's fleet. */
  async function pack(parent: string, base: string, archive: string): Promise<void> {
    const { args, env } = packFolderArgs(archive, parent, base);
    await execFileP('tar', args, { env });
  }
  async function extract(archive: string, dest: string): Promise<void> {
    await execFileP('tar', ['-xzf', archive, '-C', dest]);
  }

  it('keeps the folder as a folder under dest — nested dirs, binary content', () =>
    withTmp(async dir => {
      const src = path.join(dir, 'demo');
      await fs.mkdir(path.join(src, 'sub'), { recursive: true });
      await fs.writeFile(path.join(src, 'a.txt'), 'hello');
      const binary = Buffer.from([0, 1, 2, 255, 254, 0, 128]);
      await fs.writeFile(path.join(src, 'sub', 'b.bin'), binary);

      const archive = path.join(dir, 'demo.tar.gz');
      await pack(dir, 'demo', archive);
      const dest = path.join(dir, 'dest');
      await fs.mkdir(dest);
      await extract(archive, dest);

      // Folder lands AS a folder — contents do not spill into dest.
      expect((await fs.readdir(dest)).sort()).toEqual(['demo']);
      expect(await fs.readFile(path.join(dest, 'demo', 'a.txt'), 'utf-8')).toBe('hello');
      expect(await fs.readFile(path.join(dest, 'demo', 'sub', 'b.bin'))).toEqual(binary);
    }));

  it('handles hostile leading-dash folder names and spaces', () =>
    withTmp(async dir => {
      for (const name of ['--checkpoint-action=exec=echo pwned', 'my folder']) {
        const src = path.join(dir, name);
        await fs.mkdir(src, { recursive: true });
        await fs.writeFile(path.join(src, 'f.txt'), name);

        const archive = path.join(dir, 'out.tar.gz');
        await pack(dir, name, archive);
        const dest = path.join(dir, 'dest-' + name.length);
        await fs.mkdir(dest, { recursive: true });
        await extract(archive, dest);

        expect(await fs.readFile(path.join(dest, name, 'f.txt'), 'utf-8')).toBe(name);
        await fs.rm(archive);
      }
    }));

  it('excludes .DS_Store and ._* AppleDouble junk from the archive', () =>
    withTmp(async dir => {
      const src = path.join(dir, 'demo');
      await fs.mkdir(path.join(src, 'sub'), { recursive: true });
      await fs.writeFile(path.join(src, 'a.txt'), 'hello');
      await fs.writeFile(path.join(src, '.DS_Store'), 'finder junk');
      await fs.writeFile(path.join(src, '._a.txt'), 'appledouble');
      await fs.writeFile(path.join(src, 'sub', '.DS_Store'), 'nested junk');

      const archive = path.join(dir, 'demo.tar.gz');
      await pack(dir, 'demo', archive);
      const listing = (await execFileP('tar', ['-tzf', archive])).stdout;

      expect(listing).toContain('demo/a.txt');
      expect(listing).not.toContain('.DS_Store');
      expect(listing).not.toContain('._');
    }));

  it('re-extracting merges: overwrites same-named files, keeps extras', () =>
    withTmp(async dir => {
      const src = path.join(dir, 'app');
      await fs.mkdir(src, { recursive: true });
      await fs.writeFile(path.join(src, 'config.yml'), 'v1');
      const dest = path.join(dir, 'dest');
      await fs.mkdir(dest);

      const a1 = path.join(dir, 'app1.tar.gz');
      await pack(dir, 'app', a1);
      await extract(a1, dest);
      // Simulate remote-side drift: an extra file plus a stale config.
      await fs.writeFile(path.join(dest, 'app', 'extra.log'), 'keep me');
      await fs.writeFile(path.join(src, 'config.yml'), 'v2');
      const a2 = path.join(dir, 'app2.tar.gz');
      await pack(dir, 'app', a2);
      await extract(a2, dest);

      expect(await fs.readFile(path.join(dest, 'app', 'config.yml'), 'utf-8')).toBe('v2');
      expect(await fs.readFile(path.join(dest, 'app', 'extra.log'), 'utf-8')).toBe('keep me');
    }));
});
