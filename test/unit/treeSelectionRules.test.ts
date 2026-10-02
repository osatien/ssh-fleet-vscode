import { describe, it, expect } from 'vitest';
import { cascadeMembers, selectionToDrop } from '../../src/views/serverTreeProvider.js';
import { ALL_SERVERS_GROUP } from '../../src/views/serverTreeItem.js';
import type { ServerConfig } from '../../src/config/types.js';

function server(name: string, groups: string[] = []): ServerConfig {
  return { name, host: name, port: 22, user: 'u', auth: { type: 'agent' }, groups };
}

const PROD_A = server('prod-a', ['prod']);
const PROD_B = server('prod-b', ['prod']);
const DEV_A = server('dev-a', ['dev']);
const LOOSE = server('scratch');
const ALL = [PROD_A, PROD_B, DEV_A, LOOSE];

/** Stands in for "passes the filter, or is connected/in use". */
const visibleOnly = (names: string[]) => (s: ServerConfig) => names.includes(s.name);
const allVisible = () => true;

describe('cascadeMembers — ticking a group checkbox', () => {
  it('selects the group members', () => {
    expect(cascadeMembers(ALL, 'prod', allVisible).map(s => s.name))
      .toEqual(['prod-a', 'prod-b']);
  });

  it('NEVER selects a member the filter is hiding', () => {
    // The group renders as one row here; ticking it must not reach the
    // member that isn't on screen — a later "run on selected" would hit
    // a machine the operator cannot see.
    const visible = visibleOnly(['prod-a']);
    expect(cascadeMembers(ALL, 'prod', visible).map(s => s.name)).toEqual(['prod-a']);
  });

  it('applies the same rule to the synthetic "All servers" group', () => {
    const visible = visibleOnly(['dev-a', 'scratch']);
    expect(cascadeMembers(ALL, ALL_SERVERS_GROUP, visible).map(s => s.name))
      .toEqual(['dev-a', 'scratch']);
  });

  it('returns nothing for a group with no visible members', () => {
    expect(cascadeMembers(ALL, 'prod', visibleOnly(['dev-a']))).toEqual([]);
  });
});

describe('selectionToDrop — reconciling the selection after a filter change', () => {
  it('drops servers that are no longer visible', () => {
    expect(selectionToDrop(['prod-a', 'dev-a'], ALL, visibleOnly(['dev-a'])))
      .toEqual(['prod-a']);
  });

  it('KEEPS a connected server the filter would otherwise hide', () => {
    // Visibility already exempts in-use servers from being hidden; the
    // row is on screen, so silently clearing its checkbox would be the
    // operator losing state they can see.
    const inUseExempt = (s: ServerConfig) => s.name === 'prod-a';
    expect(selectionToDrop(['prod-a'], ALL, inUseExempt)).toEqual([]);
  });

  it('drops names whose server vanished from the config', () => {
    expect(selectionToDrop(['ghost'], ALL, allVisible)).toEqual(['ghost']);
  });

  it('keeps everything when nothing is hidden', () => {
    expect(selectionToDrop(['prod-a', 'dev-a'], ALL, allVisible)).toEqual([]);
  });
});

describe('selectionToDrop — visibility can change WITHOUT the filter changing', () => {
  it('drops a server that was only visible because it was connected', () => {
    // Kept while connected under an active filter it doesn't pass…
    const whileConnected = (s: ServerConfig) => s.name === 'prod-a';
    expect(selectionToDrop(['prod-a'], ALL, whileConnected)).toEqual([]);
    // …and dropped once it disconnects, since the row leaves the tree.
    const afterDisconnect = () => false;
    expect(selectionToDrop(['prod-a'], ALL, afterDisconnect)).toEqual(['prod-a']);
  });
});
