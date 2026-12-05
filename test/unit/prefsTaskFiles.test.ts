import { describe, it, expect } from 'vitest';
import { PrefsStore } from '../../src/state/prefs.js';
import type * as vscode from 'vscode';

const KEY = 'ssh-fleet.prefs.v1';

/** Minimal in-memory Memento, seeded with an optional starting payload
 *  so migration from the legacy flat shape can be exercised. */
function memento(seed: Record<string, unknown> = {}): vscode.Memento {
  const data = new Map<string, unknown>(Object.entries(seed));
  return {
    keys: () => [...data.keys()],
    get: <T>(k: string, d?: T) => (data.has(k) ? (data.get(k) as T) : d),
    update: async (k: string, v: unknown) => {
      if (v === undefined) data.delete(k); else data.set(k, v);
    }
  } as vscode.Memento;
}

describe('per-config task-file selection', () => {
  it('keeps each config’s ticked files apart', async () => {
    const prefs = new PrefsStore(memento());

    prefs.setActiveConfigName('prod.yml');
    await prefs.setSelectedTaskFiles(['deploy.yml', 'rollback.yml']);

    prefs.setActiveConfigName('lab.yml');
    await prefs.setSelectedTaskFiles(['scratch.yml']);
    expect(prefs.selectedTaskFiles).toEqual(['scratch.yml']);

    prefs.setActiveConfigName('prod.yml');
    expect(prefs.selectedTaskFiles).toEqual(['deploy.yml', 'rollback.yml']);
  });

  it('scopes the include-config-tasks toggle per config too', async () => {
    const prefs = new PrefsStore(memento());

    prefs.setActiveConfigName('prod.yml');
    await prefs.setIncludeActiveConfigTasks(false);

    prefs.setActiveConfigName('lab.yml');
    // A config seen for the first time loads its own inline tasks.
    expect(prefs.includeActiveConfigTasks).toBe(true);

    prefs.setActiveConfigName('prod.yml');
    expect(prefs.includeActiveConfigTasks).toBe(false);
  });

  it('starts a never-seen config with nothing ticked', async () => {
    const prefs = new PrefsStore(memento());
    prefs.setActiveConfigName('prod.yml');
    await prefs.setSelectedTaskFiles(['deploy.yml']);

    prefs.setActiveConfigName('brand-new.yml');
    expect(prefs.selectedTaskFiles).toEqual([]);
    expect(prefs.includeActiveConfigTasks).toBe(true);
  });

  it('survives a round trip through the memento', async () => {
    const store = memento();
    const first = new PrefsStore(store);
    first.setActiveConfigName('prod.yml');
    await first.setSelectedTaskFiles(['deploy.yml']);
    first.setActiveConfigName('lab.yml');
    await first.setSelectedTaskFiles(['scratch.yml']);

    const second = new PrefsStore(store);
    second.setActiveConfigName('prod.yml');
    expect(second.selectedTaskFiles).toEqual(['deploy.yml']);
    second.setActiveConfigName('lab.yml');
    expect(second.selectedTaskFiles).toEqual(['scratch.yml']);
  });

  it('dedupes and sorts what it stores', async () => {
    const prefs = new PrefsStore(memento());
    prefs.setActiveConfigName('prod.yml');
    await prefs.setSelectedTaskFiles(['b.yml', 'a.yml', 'b.yml']);
    expect(prefs.selectedTaskFiles).toEqual(['a.yml', 'b.yml']);
  });

  it('leaves the global toggles config-independent', async () => {
    const prefs = new PrefsStore(memento());
    prefs.setActiveConfigName('prod.yml');
    await prefs.setDeselectAfterRun(true);
    await prefs.setHideTimestamps(true);

    prefs.setActiveConfigName('lab.yml');
    expect(prefs.deselectAfterRun).toBe(true);
    expect(prefs.hideTimestamps).toBe(true);
  });
});

describe('migration from the legacy flat selection', () => {
  it('hands the old shared selection to the first config that loads', () => {
    const store = memento({
      [KEY]: {
        selectedTaskFiles: ['legacy.yml'],
        includeActiveConfigTasks: false,
        deselectAfterRun: true
      }
    });
    const prefs = new PrefsStore(store);
    prefs.setActiveConfigName('prod.yml');

    expect(prefs.selectedTaskFiles).toEqual(['legacy.yml']);
    expect(prefs.includeActiveConfigTasks).toBe(false);
    // Unrelated global toggles ride through untouched.
    expect(prefs.deselectAfterRun).toBe(true);
  });

  it('does not hand it to a second config as well', () => {
    const store = memento({
      [KEY]: { selectedTaskFiles: ['legacy.yml'] }
    });
    const prefs = new PrefsStore(store);
    prefs.setActiveConfigName('prod.yml');
    prefs.setActiveConfigName('lab.yml');

    expect(prefs.selectedTaskFiles).toEqual([]);
  });

  it('holds the old selection until a real config resolves', () => {
    const store = memento({
      [KEY]: { selectedTaskFiles: ['legacy.yml'] }
    });
    const prefs = new PrefsStore(store);
    // No workdir config yet — the selection must not be dropped or
    // claimed by the placeholder bucket.
    prefs.setActiveConfigName(undefined);
    expect(prefs.selectedTaskFiles).toEqual(['legacy.yml']);

    prefs.setActiveConfigName('prod.yml');
    expect(prefs.selectedTaskFiles).toEqual(['legacy.yml']);
  });

  it('drops the legacy keys once migrated', () => {
    const store = memento({
      [KEY]: { selectedTaskFiles: ['legacy.yml'], includeActiveConfigTasks: false }
    });
    const prefs = new PrefsStore(store);
    prefs.setActiveConfigName('prod.yml');

    const payload = store.get<Record<string, unknown>>(KEY)!;
    expect(payload.selectedTaskFiles).toBeUndefined();
    expect(payload.includeActiveConfigTasks).toBeUndefined();
    expect(payload.taskFilesByConfig).toEqual({
      'prod.yml': { files: ['legacy.yml'], includeConfigTasks: false }
    });
  });
});

describe('ticks made before any config file exists', () => {
  it('hands them to the first config that resolves', async () => {
    const prefs = new PrefsStore(memento());
    // Workdir has tasks/ but config/ is still empty.
    prefs.setActiveConfigName(undefined);
    await prefs.setSelectedTaskFiles(['scratch.yml']);
    await prefs.setIncludeActiveConfigTasks(false);

    prefs.setActiveConfigName('first.yml');
    expect(prefs.selectedTaskFiles).toEqual(['scratch.yml']);
    expect(prefs.includeActiveConfigTasks).toBe(false);
  });

  it('does not hand them to a second config as well', async () => {
    const prefs = new PrefsStore(memento());
    prefs.setActiveConfigName(undefined);
    await prefs.setSelectedTaskFiles(['scratch.yml']);

    prefs.setActiveConfigName('first.yml');
    prefs.setActiveConfigName('second.yml');
    expect(prefs.selectedTaskFiles).toEqual([]);
  });

  it('prefers them over an older flat selection', async () => {
    const store = memento({
      [KEY]: { selectedTaskFiles: ['legacy.yml'] }
    });
    const prefs = new PrefsStore(store);
    prefs.setActiveConfigName(undefined);
    await prefs.setSelectedTaskFiles(['newer.yml']);

    prefs.setActiveConfigName('first.yml');
    expect(prefs.selectedTaskFiles).toEqual(['newer.yml']);
    // Both unattributed sources are cleared, so nothing can be re-claimed.
    const payload = store.get<Record<string, unknown>>(KEY)!;
    expect(payload.selectedTaskFiles).toBeUndefined();
    expect(payload.taskFilesByConfig).not.toHaveProperty('__default');
  });

  it('leaves no placeholder behind when a config was already active', async () => {
    const store = memento();
    const prefs = new PrefsStore(store);
    prefs.setActiveConfigName('prod.yml');
    await prefs.setSelectedTaskFiles(['deploy.yml']);
    // Operator points the extension at a workdir with no config/*.yml.
    prefs.setActiveConfigName(undefined);
    expect(prefs.selectedTaskFiles).toEqual([]);

    prefs.setActiveConfigName('prod.yml');
    expect(prefs.selectedTaskFiles).toEqual(['deploy.yml']);
  });
});
