import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as YAML from 'yaml';
import {
  findPlaintextPasswords,
  migratePlaintextPasswords
} from '../../src/features/plaintextMigration.js';
import { normalizeRawConfig } from '../../src/config/compat.js';

const find = (text: string): ReturnType<typeof findPlaintextPasswords> =>
  findPlaintextPasswords(YAML.parseDocument(text));

const entry = (body: string): string => `servers:\n  - name: web-01\n    host: 10.0.0.1\n${body}`;

describe('findPlaintextPasswords — what counts as a secret to move', () => {
  it('finds a literal password', () => {
    expect(find(entry('    auth:\n      type: password\n      password: s3cret\n')))
      .toEqual([{ server: 'web-01', ref: 'web-01-password', password: 's3cret', flat: false }]);
  });

  it('reuses an existing passwordRef instead of the default name', () => {
    const r = find(entry('    auth:\n      type: password\n      passwordRef: fleet-pw\n      password: s3cret\n'));
    expect(r[0].ref).toBe('fleet-pw');
  });

  it('LEAVES an environment-variable reference alone', () => {
    // loader.ts expands these before the config is loaded, so judging by
    // the in-memory value would look like a plaintext secret and the
    // migration would delete the operator's `$VAR` line.
    expect(find(entry('    auth:\n      type: password\n      password: $SSH_PASSWORD\n'))).toEqual([]);
    expect(find(entry('    auth:\n      type: password\n      password: ${SSH_PASSWORD}\n'))).toEqual([]);
  });

  it('leaves legacy ENC(...) markers alone', () => {
    expect(find(entry('    auth:\n      type: password\n      password: ENC(abc123)\n'))).toEqual([]);
  });

  it('leaves an OTP server alone — its password is never used', () => {
    expect(find(entry(
      '    auth:\n      type: password\n      cachePassword: false\n      password: ignored\n'
    ))).toEqual([]);
  });

  it('ignores key and agent auth', () => {
    expect(find(entry('    auth:\n      type: key\n      keyPath: ~/.ssh/id_ed25519\n'))).toEqual([]);
    expect(find(entry('    auth:\n      type: agent\n'))).toEqual([]);
  });

  it('ignores shorthand entries, which have no auth block', () => {
    expect(find('servers:\n  - ops@10.0.0.9\n')).toEqual([]);
  });

  it('falls back to host when the entry has no name, like the loader does', () => {
    const r = find('servers:\n  - host: 10.0.0.7\n    auth:\n      type: password\n      password: p\n');
    expect(r[0]).toMatchObject({ server: '10.0.0.7', ref: '10.0.0.7-password' });
  });
});

describe('findPlaintextPasswords — legacy flat entries (host/username/password)', () => {
  // The shape configs imported from other tooling actually use: no
  // `auth:` block at all, password directly on the server entry.
  const FLAT = [
    'servers:',
    '  - host: app-01.example.net',
    '    username: svc',
    '    password: "ab1cd2\'EF>gh"',
    '    environment: LPA',
    ''
  ].join('\n');

  it('finds a flat password and marks it flat', () => {
    expect(find(FLAT)).toEqual([{
      server: 'app-01.example.net',
      ref: 'app-01.example.net-password',
      // Quotes/escapes are the YAML parser's job — a single quote and a
      // `>` inside a double-quoted scalar are literal characters.
      password: "ab1cd2'EF>gh",
      flat: true
    }]);
  });

  it('leaves a flat entry alone when key_file wins over password', () => {
    // compat.ts prefers key_file, so the password is never used.
    expect(find('servers:\n  - host: h\n    key_file: ~/.ssh/id\n    password: unused\n')).toEqual([]);
  });

  it('leaves a flat OTP entry alone', () => {
    expect(find('servers:\n  - host: h\n    cachePassword: false\n    password: p\n')).toEqual([]);
  });

  it('still skips flat env-var references', () => {
    expect(find('servers:\n  - host: h\n    password: $SSH_PASSWORD\n')).toEqual([]);
  });
});

describe('migratePlaintextPasswords', () => {
  let dir: string;
  let cfg: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-fleet-migrate-'));
    cfg = path.join(dir, 'default.yml');
  });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('stores the secret, strips it from the file, and writes a ref', async () => {
    await fs.writeFile(cfg, [
      'servers:',
      '  # frontline',
      '  - name: web-01',
      '    host: 10.0.0.1',
      '    user: ops',
      '    auth:',
      '      type: password',
      '      password: s3cret',
      ''
    ].join('\n'), 'utf-8');

    const stored: Record<string, string> = {};
    const moved = await migratePlaintextPasswords(cfg, async (ref, v) => { stored[ref] = v; });

    expect(moved).toHaveLength(1);
    expect(stored).toEqual({ 'web-01-password': 's3cret' });
    const text = await fs.readFile(cfg, 'utf-8');
    expect(text).not.toContain('s3cret');
    expect(text).toContain('passwordRef: web-01-password');
    expect(text).toContain('# frontline');           // comments survive
    expect(text).toContain('user: ops');             // other fields untouched
  });

  it('does not touch the file when the keychain write fails', async () => {
    const original = 'servers:\n  - name: web-01\n    host: 10.0.0.1\n    auth:\n      type: password\n      password: s3cret\n';
    await fs.writeFile(cfg, original, 'utf-8');

    await expect(migratePlaintextPasswords(cfg, async () => {
      throw new Error('keychain unavailable');
    })).rejects.toThrow('keychain unavailable');

    // The only copy of the password must still be there.
    expect(await fs.readFile(cfg, 'utf-8')).toBe(original);
  });

  it('is a no-op — and leaves the file byte-identical — when there is nothing to move', async () => {
    const clean = 'servers:\n  - name: web-01\n    host: 10.0.0.1\n    auth:\n      type: password\n      passwordRef: pw\n';
    await fs.writeFile(cfg, clean, 'utf-8');
    expect(await migratePlaintextPasswords(cfg, async () => { /* unused */ })).toEqual([]);
    expect(await fs.readFile(cfg, 'utf-8')).toBe(clean);
  });

  it('KEEPS a legacy flat entry flat — password becomes passwordRef, no auth block', async () => {
    await fs.writeFile(cfg, [
      'servers:',
      '  - host: app-01.example.net',
      '    username: svc',
      '    password: "ab1cd2\'EF>gh"',
      '    environment: LPA',
      ''
    ].join('\n'), 'utf-8');

    const stored: Record<string, string> = {};
    const moved = await migratePlaintextPasswords(cfg, async (ref, v) => { stored[ref] = v; });

    expect(moved).toHaveLength(1);
    expect(stored['app-01.example.net-password']).toBe("ab1cd2'EF>gh");
    const text = await fs.readFile(cfg, 'utf-8');
    expect(text).not.toContain('ab1cd2');
    expect(text).toContain('passwordRef: app-01.example.net-password');
    expect(text).toContain('username: svc');        // untouched
    expect(text).toContain('environment: LPA');     // untouched
    // The entry's SHAPE must survive: tooling that reads and rewrites
    // this file expects flat keys, so no `auth:` block may appear.
    expect(text).not.toContain('auth:');
    const reparsed = YAML.parse(text) as { servers: Record<string, unknown>[] };
    expect(reparsed.servers[0]).toEqual({
      host: 'app-01.example.net',
      username: 'svc',
      environment: 'LPA',
      passwordRef: 'app-01.example.net-password'
    });
  });

  it('round-trips: a migrated flat entry reloads as the same password server', async () => {
    // The whole point of keeping the shape is that the file still loads.
    // This walks the real chain — migrate, re-read, run the compat layer
    // — so a change to either half can't quietly break the other.
    await fs.writeFile(cfg, [
      'servers:',
      '  # LNP fleet',
      '  - host: app-01.example.net',
      '    username: svc',
      '    password: "ab1cd2\'EF>gh"',
      '    environment: LPA',
      '    last_password_update: 2026-08-14',
      '    groups:',
      '      - LNP IG V1',
      ''
    ].join('\n'), 'utf-8');

    await migratePlaintextPasswords(cfg, async () => { /* stored */ });
    const text = await fs.readFile(cfg, 'utf-8');
    expect(text).toContain('# LNP fleet');

    const norm = normalizeRawConfig(YAML.parse(text)) as { servers: Record<string, unknown>[] };
    expect(norm.servers[0]).toEqual({
      name: 'app-01.example.net',
      host: 'app-01.example.net',
      port: 22,
      user: 'svc',
      auth: { type: 'password', passwordRef: 'app-01.example.net-password' },
      groups: ['LNP IG V1'],
      // An unquoted YAML date must survive as a string — compat only
      // keeps string meta, so a Date here would drop credential age.
      meta: { environment: 'LPA', last_password_update: '2026-08-14' }
    });
  });

  it('migrates several servers in one pass', async () => {
    await fs.writeFile(cfg, [
      'servers:',
      '  - name: a',
      '    host: 10.0.0.1',
      '    auth: { type: password, password: pa }',
      '  - name: b',
      '    host: 10.0.0.2',
      '    auth: { type: password, password: pb }',
      ''
    ].join('\n'), 'utf-8');
    const stored: Record<string, string> = {};
    const moved = await migratePlaintextPasswords(cfg, async (r, v) => { stored[r] = v; });
    expect(moved.map(m => m.server)).toEqual(['a', 'b']);
    expect(stored).toEqual({ 'a-password': 'pa', 'b-password': 'pb' });
    const text = await fs.readFile(cfg, 'utf-8');
    expect(text).not.toMatch(/p[ab]\b/);
  });
});
