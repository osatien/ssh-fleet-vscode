import * as vscode from 'vscode';

const STATE_KEY = 'ssh-fleet.password-history.v1';

/**
 * When each server's stored credential was last changed.
 *
 * Two sources, in priority order:
 *  1. This store — stamped whenever the extension itself writes a new
 *     secret (the "Update Credential…" command, or the first-connect
 *     prompt that seeds an empty ref).
 *  2. The server's `last_password_update` meta field, carried over from
 *     configs written by other tooling. Used when this workstation has
 *     never rotated the credential itself, so a freshly-installed
 *     extension still shows what the config knows.
 *
 * Keyed flat by server name and stored per secret REF, not per server:
 * several servers can legitimately share one `passwordRef` (a fleet with
 * one service account), and rotating it once should show up on all of
 * them rather than only the row the operator happened to right-click.
 */
export class PasswordHistoryStore implements vscode.Disposable {
  /** secret ref → epoch ms of the last write we performed. */
  private cache: Record<string, number> = {};

  private readonly emitter = new vscode.EventEmitter<string>();
  /** Fires with the affected ref so views can re-render. */
  readonly onDidChange = this.emitter.event;

  constructor(private readonly memento: vscode.Memento) {
    const raw = memento.get<unknown>(STATE_KEY);
    if (raw && typeof raw === 'object') {
      this.cache = raw as Record<string, number>;
    }
  }

  record(ref: string, at: number = Date.now()): void {
    this.cache[ref] = at;
    void this.memento.update(STATE_KEY, this.cache);
    this.emitter.fire(ref);
  }

  /** Drop the record for a ref whose secret no longer exists. Keeping
   *  it would answer "last updated 3d ago" for a credential that was
   *  deleted (an Update Credential… cancelled at the prompt), implying
   *  a cached value that isn't there. */
  forget(ref: string): void {
    if (!(ref in this.cache)) return;
    delete this.cache[ref];
    void this.memento.update(STATE_KEY, this.cache);
    this.emitter.fire(ref);
  }

  /** Epoch ms of the last recorded change for this ref, if any. */
  lastUpdated(ref: string | undefined): number | undefined {
    return ref ? this.cache[ref] : undefined;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/**
 * Resolve the credential ref a server authenticates with, or undefined
 * for auth types that keep no secret here (agent, or key without a
 * stored passphrase). Mirrors the ref-derivation in connection.ts: a
 * password server with no explicit `passwordRef` falls back to
 * `<name>-password`.
 */
export function credentialRefFor(server: {
  name: string;
  auth: {
    type: string;
    passwordRef?: string;
    passphraseRef?: string;
    password?: string;
    cachePassword?: boolean;
  };
}): string | undefined {
  if (server.auth.type === 'password') {
    // Two password modes never put anything in SecretStorage, so there
    // is no "last updated" to report — and claiming one would directly
    // contradict the row's own 🔐 OTP badge:
    //   cachePassword: false → prompted fresh every connect
    //   plaintext `password:` → read straight from the YAML
    if (server.auth.cachePassword === false) return undefined;
    if (server.auth.password) return undefined;
    return server.auth.passwordRef ?? `${server.name}-password`;
  }
  if (server.auth.type === 'key') {
    return server.auth.passphraseRef;
  }
  return undefined;
}

/**
 * Parse a `last_password_update` meta value into epoch ms. Accepts what
 * operators actually write in YAML — `2026-08-01`, `2026-08-01 14:30`,
 * or a full ISO timestamp. Returns undefined for anything unparseable
 * rather than rendering "Invalid Date" in a tooltip.
 */
export function parseMetaPasswordDate(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const ms = Date.parse(v.trim().replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : undefined;
}
