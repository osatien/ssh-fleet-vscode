import { describe, it, expect } from 'vitest';
import {
  PasswordHistoryStore,
  credentialRefFor,
  parseMetaPasswordDate
} from '../../src/state/passwordHistory.js';
import type * as vscode from 'vscode';

/** Minimal in-memory Memento. */
function memento(): vscode.Memento {
  const data = new Map<string, unknown>();
  return {
    get: (k: string) => data.get(k),
    update: async (k: string, v: unknown) => { data.set(k, v); },
    keys: () => [...data.keys()]
  } as unknown as vscode.Memento;
}

describe('credentialRefFor', () => {
  it('uses the explicit passwordRef', () => {
    expect(credentialRefFor({ name: 'a', auth: { type: 'password', passwordRef: 'shared-pw' } }))
      .toBe('shared-pw');
  });

  it('derives <name>-password when none is set, matching connect-time behaviour', () => {
    expect(credentialRefFor({ name: 'web-01', auth: { type: 'password' } }))
      .toBe('web-01-password');
  });

  it('uses passphraseRef for key auth, and nothing without one', () => {
    expect(credentialRefFor({ name: 'a', auth: { type: 'key', passphraseRef: 'k' } })).toBe('k');
    expect(credentialRefFor({ name: 'a', auth: { type: 'key' } })).toBeUndefined();
  });

  it('has no credential for agent auth', () => {
    expect(credentialRefFor({ name: 'a', auth: { type: 'agent' } })).toBeUndefined();
  });

  it('has no credential when the password is never cached (OTP)', () => {
    // cachePassword:false prompts fresh every connect and stores
    // nothing — reporting an age here would contradict the row's own
    // "prompts every connect" badge.
    expect(credentialRefFor({
      name: 'otp-01', auth: { type: 'password', cachePassword: false }
    })).toBeUndefined();
    // Even with an explicit ref, which a config may still carry from
    // before it was switched to OTP.
    expect(credentialRefFor({
      name: 'otp-01', auth: { type: 'password', passwordRef: 'old-ref', cachePassword: false }
    })).toBeUndefined();
  });

  it('has no credential for a plaintext password in the YAML', () => {
    expect(credentialRefFor({
      name: 'legacy', auth: { type: 'password', password: 'hunter2' }
    })).toBeUndefined();
  });
});

describe('PasswordHistoryStore', () => {
  it('records and reads back by ref', () => {
    const s = new PasswordHistoryStore(memento());
    s.record('shared-pw', 1000);
    expect(s.lastUpdated('shared-pw')).toBe(1000);
    expect(s.lastUpdated('other')).toBeUndefined();
    expect(s.lastUpdated(undefined)).toBeUndefined();
  });

  it('keying by ref means one rotation covers every server sharing it', () => {
    // A fleet on one service account shares a passwordRef; rotating it
    // once must show on all those rows, not just the one right-clicked.
    const s = new PasswordHistoryStore(memento());
    s.record('fleet-pw', 5000);
    const a = { name: 'web-01', auth: { type: 'password', passwordRef: 'fleet-pw' } };
    const b = { name: 'web-02', auth: { type: 'password', passwordRef: 'fleet-pw' } };
    expect(s.lastUpdated(credentialRefFor(a))).toBe(5000);
    expect(s.lastUpdated(credentialRefFor(b))).toBe(5000);
  });

  it('forget() clears a stamp when the secret is deleted', () => {
    // Update Credential… deletes the old value first; if the operator
    // then cancels the prompt, nothing is stored — the row must stop
    // claiming a credential was recently set.
    const s = new PasswordHistoryStore(memento());
    s.record('pw', 1000);
    s.forget('pw');
    expect(s.lastUpdated('pw')).toBeUndefined();
  });

  it('forget() on an unknown ref is a no-op', () => {
    const s = new PasswordHistoryStore(memento());
    expect(() => s.forget('never-seen')).not.toThrow();
  });

  it('survives a reload from the same memento', () => {
    const m = memento();
    new PasswordHistoryStore(m).record('pw', 42);
    expect(new PasswordHistoryStore(m).lastUpdated('pw')).toBe(42);
  });
});

describe('parseMetaPasswordDate', () => {
  it('accepts the shapes operators actually write in YAML', () => {
    expect(parseMetaPasswordDate('2026-08-01')).toBe(Date.parse('2026-08-01'));
    expect(parseMetaPasswordDate('2026-08-01 14:30')).toBe(Date.parse('2026-08-01T14:30'));
    expect(parseMetaPasswordDate('2026-08-01T14:30:00Z')).toBe(Date.parse('2026-08-01T14:30:00Z'));
  });

  it('returns undefined rather than rendering "Invalid Date"', () => {
    expect(parseMetaPasswordDate('last tuesday')).toBeUndefined();
    expect(parseMetaPasswordDate('')).toBeUndefined();
    expect(parseMetaPasswordDate(undefined)).toBeUndefined();
  });
});
