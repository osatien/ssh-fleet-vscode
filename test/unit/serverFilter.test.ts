import { describe, it, expect } from 'vitest';
import { ServerFilterState } from '../../src/state/serverFilter.js';
import type { ServerConfig } from '../../src/config/types.js';

function server(name: string, groups: string[], meta?: Record<string, string>): ServerConfig {
  return {
    name, host: `${name}.example.com`, port: 22, user: 'u',
    auth: { type: 'agent' }, groups, ...(meta ? { meta } : {})
  };
}

const WEB1 = server('web-01', ['prod', 'web'], { environment: 'PRD', module: 'api' });
const WEB2 = server('web-02', ['canary', 'web'], { environment: 'PRD', module: 'api' });
const DB1 = server('db-01', ['prod'], { environment: 'PRD', module: 'db' });
const LOOSE = server('scratch', []);
const ALL = [WEB1, WEB2, DB1, LOOSE];

describe('group filter axis', () => {
  it('passes everything when no group is selected', () => {
    const f = new ServerFilterState();
    expect(ALL.filter(s => f.passes(s))).toEqual(ALL);
  });

  it('keeps only members of the selected group', () => {
    const f = new ServerFilterState();
    f.setGroups(['prod']);
    expect(ALL.filter(s => f.passes(s)).map(s => s.name)).toEqual(['web-01', 'db-01']);
  });

  it('is ANY-of across several groups, not ALL-of', () => {
    // Groups are tags: "show me prod or canary" is the useful reading.
    const f = new ServerFilterState();
    f.setGroups(['prod', 'canary']);
    expect(ALL.filter(s => f.passes(s)).map(s => s.name)).toEqual(['web-01', 'web-02', 'db-01']);
  });

  it('excludes servers with no groups at all', () => {
    const f = new ServerFilterState();
    f.setGroups(['prod']);
    expect(f.passes(LOOSE)).toBe(false);
  });

  it('combines with the other axes as AND', () => {
    const f = new ServerFilterState();
    f.setGroups(['web']);
    f.setModules(['db']);
    // web-01/web-02 are in `web` but module=api; db-01 is module=db but
    // not in `web` — the intersection is empty.
    expect(ALL.filter(s => f.passes(s))).toEqual([]);
  });

  it('toggleGroup flips one value at a time', () => {
    const f = new ServerFilterState();
    f.toggleGroup('prod');
    expect(f.selectedGroups).toEqual(['prod']);
    f.toggleGroup('canary');
    expect(f.selectedGroups.sort()).toEqual(['canary', 'prod']);
    f.toggleGroup('prod');
    expect(f.selectedGroups).toEqual(['canary']);
  });

  it('counts towards isActive and clear()', () => {
    const f = new ServerFilterState();
    expect(f.isActive()).toBe(false);
    f.setGroups(['prod']);
    expect(f.isActive()).toBe(true);
    expect(f.summary()).toContain('group=prod');
    f.clear();
    expect(f.isActive()).toBe(false);
    expect(f.selectedGroups).toEqual([]);
  });

  it('availableGroups lists every distinct group, sorted', () => {
    expect(ServerFilterState.availableGroups(ALL)).toEqual(['canary', 'prod', 'web']);
  });
});
