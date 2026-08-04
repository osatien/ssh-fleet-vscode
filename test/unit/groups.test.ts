import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  addServersToGroup,
  removeServersFromGroup,
  matchPastedList,
  sortGroupNames
} from '../../src/features/groups.js';
import type { ServerConfig } from '../../src/config/types.js';

function server(name: string, host: string, groups: string[] = []): ServerConfig {
  return {
    name,
    host,
    port: 22,
    user: 'deploy',
    auth: { type: 'agent' },
    groups
  };
}

describe('matchPastedList', () => {
  const servers = [
    server('web-01', '10.0.0.1'),
    server('web-02', '10.0.0.2'),
    server('db-01', 'db01.internal.example.com')
  ];

  it('matches by name and by host', () => {
    const r = matchPastedList('web-01\n10.0.0.2', servers);
    expect(r.matched.map(s => s.name)).toEqual(['web-01', 'web-02']);
    expect(r.unmatched).toEqual([]);
  });

  it('matches user@host:port shorthand by host part', () => {
    const r = matchPastedList('root@db01.internal.example.com:2222', servers);
    expect(r.matched.map(s => s.name)).toEqual(['db-01']);
  });

  it('is case-insensitive', () => {
    const r = matchPastedList('WEB-01\nDB01.INTERNAL.EXAMPLE.COM', servers);
    expect(r.matched.map(s => s.name)).toEqual(['web-01', 'db-01']);
  });

  it('treats a single line as a token list — every token matched or reported', () => {
    const r = matchPastedList('web-01, web-02; 10.0.0.9', servers);
    expect(r.matched.map(s => s.name)).toEqual(['web-01', 'web-02']);
    expect(r.unmatched).toEqual(['10.0.0.9']);
  });

  it('collects every matching token on a multi-line row, deduping same-server columns', () => {
    // Spreadsheet-style rows: name + IP of the SAME server on one line
    // must resolve to one server; note columns must not produce noise.
    const r = matchPastedList(
      'web-01\t10.0.0.1\tprimary frontend\ndb-01 db01.internal.example.com',
      servers
    );
    expect(r.matched.map(s => s.name)).toEqual(['web-01', 'db-01']);
    expect(r.unmatched).toEqual([]);
  });

  it('matches different servers named on the same multi-line row', () => {
    const r = matchPastedList('web-01 web-02\ndb-01\n', servers);
    expect(r.matched.map(s => s.name)).toEqual(['web-01', 'web-02', 'db-01']);
  });

  it('skips comments and blank lines', () => {
    const r = matchPastedList('# fleet A\n\nweb-01\n', servers);
    expect(r.matched.map(s => s.name)).toEqual(['web-01']);
    expect(r.unmatched).toEqual([]);
  });

  it('reports unmatched lines and dedupes repeats', () => {
    const r = matchPastedList('web-01\nweb-01\nnope-99', servers);
    expect(r.matched.map(s => s.name)).toEqual(['web-01']);
    expect(r.unmatched).toEqual(['nope-99']);
  });

  it('returns matches in config order regardless of paste order', () => {
    const r = matchPastedList('db-01\nweb-01', servers);
    expect(r.matched.map(s => s.name)).toEqual(['web-01', 'db-01']);
  });
});

describe('sortGroupNames', () => {
  it('falls back to alphabetical with no explicit order', () => {
    expect(sortGroupNames(['zeta', 'alpha', 'mid'], [])).toEqual(['alpha', 'mid', 'zeta']);
  });

  it('puts ordered names first, rest alphabetical after', () => {
    expect(sortGroupNames(['a', 'b', 'c', 'd'], ['c', 'a'])).toEqual(['c', 'a', 'b', 'd']);
  });

  it('ignores stale names in the order list', () => {
    expect(sortGroupNames(['a', 'b'], ['gone', 'b'])).toEqual(['b', 'a']);
  });

  it('does not mutate its input', () => {
    const names = ['b', 'a'];
    sortGroupNames(names, []);
    expect(names).toEqual(['b', 'a']);
  });
});

describe('addServersToGroup / removeServersFromGroup (YAML round-trip)', () => {
  let dir: string;
  let cfg: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-fleet-groups-'));
    cfg = path.join(dir, 'default.yml');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function write(text: string): Promise<void> {
    await fs.writeFile(cfg, text, 'utf-8');
  }
  async function read(): Promise<string> {
    return fs.readFile(cfg, 'utf-8');
  }

  it('appends to an existing groups list and creates a missing one', async () => {
    await write([
      'servers:',
      '  - name: web-01',
      '    host: 10.0.0.1',
      '    groups: [prod]',
      '  - name: web-02',
      '    host: 10.0.0.2',
      ''
    ].join('\n'));
    const r = await addServersToGroup(cfg, ['web-01', 'web-02'], 'canary');
    expect(r.changed).toBe(2);
    const text = await read();
    expect(text).toMatch(/groups: \[ prod, canary \]|groups:\s*\n\s*- prod\s*\n\s*- canary/);
    expect(text).toContain('canary');
  });

  it('does not duplicate an existing membership', async () => {
    await write('servers:\n  - name: web-01\n    host: 10.0.0.1\n    groups: [prod]\n');
    const r = await addServersToGroup(cfg, ['web-01'], 'prod');
    expect(r.changed).toBe(0);
    expect((await read()).match(/prod/g)?.length).toBe(1);
  });

  it('preserves comments on unrelated entries', async () => {
    await write('servers:\n  # frontline\n  - name: web-01\n    host: 10.0.0.1\n');
    await addServersToGroup(cfg, ['web-01'], 'prod');
    expect(await read()).toContain('# frontline');
  });

  it('expands shorthand scalar entries into map form', async () => {
    await write('servers:\n  - root@10.0.0.5:2222\n');
    const r = await addServersToGroup(cfg, ['10.0.0.5'], 'prod');
    expect(r.changed).toBe(1);
    const text = await read();
    expect(text).toContain('host: 10.0.0.5');
    expect(text).toContain('user: root');
    expect(text).toContain('port: 2222');
    expect(text).toContain('prod');
  });

  it('matches map entries that have no name (falls back to host)', async () => {
    await write('servers:\n  - host: 10.0.0.7\n');
    const r = await addServersToGroup(cfg, ['10.0.0.7'], 'prod');
    expect(r.changed).toBe(1);
  });

  it('removes a membership and drops an emptied groups key', async () => {
    await write('servers:\n  - name: web-01\n    host: 10.0.0.1\n    groups: [prod]\n');
    const r = await removeServersFromGroup(cfg, ['web-01'], 'prod');
    expect(r.changed).toBe(1);
    const text = await read();
    expect(text).not.toContain('groups');
    expect(text).not.toContain('prod');
  });

  it('keeps other memberships when removing one', async () => {
    await write('servers:\n  - name: web-01\n    host: 10.0.0.1\n    groups: [prod, canary]\n');
    await removeServersFromGroup(cfg, ['web-01'], 'canary');
    const text = await read();
    expect(text).toContain('prod');
    expect(text).not.toContain('canary');
  });

  it('deletes a group everywhere when serverNames is undefined', async () => {
    await write([
      'servers:',
      '  - name: web-01',
      '    host: 10.0.0.1',
      '    groups: [prod]',
      '  - name: web-02',
      '    host: 10.0.0.2',
      '    groups: [prod, canary]',
      ''
    ].join('\n'));
    const r = await removeServersFromGroup(cfg, undefined, 'prod');
    expect(r.changed).toBe(2);
    const text = await read();
    expect(text).not.toContain('prod');
    expect(text).toContain('canary');
  });

  it('throws when the config has no servers list', async () => {
    await write('tasks: []\n');
    await expect(addServersToGroup(cfg, ['x'], 'g')).rejects.toThrow(/servers/);
  });
});

describe('group edit outcomes are distinguishable', () => {
  let dir: string;
  let cfg: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-fleet-outcome-'));
    cfg = path.join(dir, 'default.yml');
    await fs.writeFile(cfg,
      'servers:\n  - name: web-01\n    host: 10.0.0.1\n    groups: [prod]\n', 'utf-8');
  });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('separates "already in the group" from "not found in the file"', async () => {
    // Already a member: matched, nothing written, nothing missing.
    const already = await addServersToGroup(cfg, ['web-01'], 'prod');
    expect(already).toEqual({ changed: 0, matched: ['web-01'], missing: [] });

    // Name the YAML doesn't contain: also writes nothing, but the
    // operator must be told rather than shown "already in the group".
    const absent = await addServersToGroup(cfg, ['ghost-99'], 'prod');
    expect(absent.changed).toBe(0);
    expect(absent.matched).toEqual([]);
    expect(absent.missing).toEqual(['ghost-99']);
  });

  it('reports a partial match honestly', async () => {
    const r = await addServersToGroup(cfg, ['web-01', 'ghost-99'], 'canary');
    expect(r.changed).toBe(1);
    expect(r.missing).toEqual(['ghost-99']);
  });

  it('removal reports missing names too', async () => {
    const r = await removeServersFromGroup(cfg, ['ghost-99'], 'prod');
    expect(r.changed).toBe(0);
    expect(r.missing).toEqual(['ghost-99']);
  });
});
