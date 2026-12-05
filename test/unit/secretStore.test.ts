import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as vscode from 'vscode';
import { SecretStore } from '../../src/secrets/store.js';

/** Minimal stand-in for vscode.SecretStorage — a Map plus the three
 *  methods SecretStore actually calls. */
function fakeStorage(): { store: vscode.SecretStorage; keys: Map<string, string> } {
  const keys = new Map<string, string>();
  return {
    keys,
    store: {
      get: async (k: string) => keys.get(k),
      store: async (k: string, v: string) => { keys.set(k, v); },
      delete: async (k: string) => { keys.delete(k); },
      onDidChange: (() => ({ dispose: () => { /* unused */ } })) as never
    } as vscode.SecretStorage
  };
}

let backing: ReturnType<typeof fakeStorage>;
let store: SecretStore;
let written: string[];
let deleted: string[];

beforeEach(() => {
  backing = fakeStorage();
  store = new SecretStore(backing.store);
  written = [];
  deleted = [];
  store.onDidWrite = ref => written.push(ref);
  store.onDidDelete = ref => deleted.push(ref);
  vi.mocked(vscode.window.showInputBox).mockReset().mockResolvedValue(undefined);
});

describe('SecretStore write notifications', () => {
  // The Servers tree reads credential age purely from these callbacks.
  // When only getOrPrompt announced its writes, every path that stores a
  // secret directly — Add Server, moving a plaintext password into the
  // keychain, config migration — left the row showing no age for a
  // credential the operator had just set.
  it('announces a direct set as a rotation', async () => {
    await store.set('web-01-password', 's3cret');
    expect(written).toEqual(['web-01-password']);
  });

  it('announces every subsequent set, since each one is a rotation', async () => {
    await store.set('pw', 'first');
    await store.set('pw', 'second');
    expect(written).toEqual(['pw', 'pw']);
  });

  it('announces a prompted write exactly once, not twice', async () => {
    vi.mocked(vscode.window.showInputBox).mockResolvedValue('typed');
    expect(await store.getOrPrompt('pw', 'Password')).toBe('typed');
    expect(written).toEqual(['pw']);
  });

  it('announces nothing when the operator cancels the prompt', async () => {
    expect(await store.getOrPrompt('pw', 'Password')).toBeUndefined();
    expect(written).toEqual([]);
    expect(await store.get('pw')).toBeUndefined();
  });

  it('does not re-announce when getOrPrompt serves a cached value', async () => {
    await store.set('pw', 'stored');
    written.length = 0;
    expect(await store.getOrPrompt('pw', 'Password')).toBe('stored');
    expect(written).toEqual([]);
    expect(vscode.window.showInputBox).not.toHaveBeenCalled();
  });

  it('announces deletes, so a cleared credential stops reporting an age', async () => {
    await store.set('pw', 'stored');
    await store.delete('pw');
    expect(deleted).toEqual(['pw']);
    expect(await store.get('pw')).toBeUndefined();
  });
});

describe('SecretStore key namespacing', () => {
  it('prefixes stored keys so refs cannot collide with other extensions', async () => {
    await store.set('pw', 'stored');
    expect([...backing.keys.keys()]).toEqual(['ssh-fleet:pw']);
    // …and reads go through the same prefix.
    expect(await store.get('pw')).toBe('stored');
  });
});
