import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { promptUploadDest } from '../../src/features/upload.js';

const execFileP = promisify(execFile);
const inputBox = vi.mocked(vscode.window.showInputBox);

beforeEach(() => {
  inputBox.mockReset();
  inputBox.mockResolvedValue(undefined);
});

describe('promptUploadDest', () => {
  it('lists the target server names in the prompt', async () => {
    await promptUploadDest({ fileCount: 2, serverNames: ['app1', 'app2', 'db-01'], commonCwd: '/opt/app' });
    const opts = inputBox.mock.calls[0][0]!;
    expect(opts.prompt).toContain('app1, app2, db-01');
    expect(opts.title).toContain('3 server(s)');
  });

  it('truncates the server list past 8 names', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `s${i + 1}`);
    await promptUploadDest({ fileCount: 1, serverNames: names, commonCwd: '/x' });
    const opts = inputBox.mock.calls[0][0]!;
    expect(opts.prompt).toContain('s8');
    expect(opts.prompt).not.toContain('s9,');
    expect(opts.prompt).toContain('+4 more');
  });

  it('pre-fills the common cwd with a trailing slash', async () => {
    await promptUploadDest({ fileCount: 1, serverNames: ['a'], commonCwd: '/opt/app' });
    expect(inputBox.mock.calls[0][0]!.value).toBe('/opt/app/');
  });

  it('warns explicitly when no cwd is established', async () => {
    await promptUploadDest({ fileCount: 1, serverNames: ['a'], commonCwd: undefined });
    const opts = inputBox.mock.calls[0][0]!;
    expect(opts.prompt).toContain('NOT established');
    expect(opts.value).toBe('/');
  });

  it('returns undefined when the operator cancels (Esc)', async () => {
    expect(await promptUploadDest({ fileCount: 1, serverNames: ['a'], commonCwd: '/x' })).toBeUndefined();
  });

  it('returns the trimmed destination on confirm', async () => {
    inputBox.mockResolvedValueOnce('  /opt/dest  ');
    expect(await promptUploadDest({ fileCount: 1, serverNames: ['a'], commonCwd: '/x' })).toBe('/opt/dest');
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

  async function pack(parent: string, base: string, archive: string): Promise<void> {
    await execFileP('tar', ['-czf', archive, '-C', parent, '--', base]);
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
