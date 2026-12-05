import * as fs from 'node:fs/promises';
import * as YAML from 'yaml';
import { entryName } from './groups.js';
import { log } from '../util/logger.js';

/**
 * Get plaintext passwords out of the config file and into the OS
 * keychain, automatically.
 *
 * What this does and does not buy you — worth being precise, because
 * "encrypted config" invites the wrong assumption:
 *
 *  - The file stops carrying a readable secret, so committing it,
 *    sharing it, or having it swept into a backup no longer leaks the
 *    password. That is the whole benefit, and it is a real one.
 *  - The secret ends up encrypted at rest by the OS keychain, with the
 *    key managed by the OS — not by a scheme invented here.
 *  - It does NOT make the config portable: another machine's keychain
 *    doesn't have the secret, so the extension prompts for it there.
 *    (Ciphertext in the file plus a key in the keychain would have the
 *    same limitation, with more moving parts and a false impression of
 *    self-containment.)
 *  - It does NOT undo past exposure. A password that was already
 *    committed or shared has to be CHANGED on the server; deleting it
 *    from the file only stops the next leak.
 *
 * Detection reads the RAW YAML, never the loaded config: `loader.ts`
 * expands `${VAR}` / `$VAR` at load time, so a deliberate
 * `password: $SSH_PASSWORD` looks like a plaintext secret in memory.
 * Migrating that would store the resolved value and delete the variable
 * reference — silently dismantling the operator's setup.
 */

export interface PlaintextCandidate {
  /** Server name as the loader resolves it (`name ?? host`). */
  server: string;
  /** Keychain ref to store under — the existing one, or the default. */
  ref: string;
  /** The literal value written in the file. */
  password: string;
  /** True when the password sits directly on the server entry (legacy
   *  flat form) rather than inside an `auth:` block. The rewrite keeps
   *  that shape — a flat `passwordRef:` — instead of restructuring. */
  flat: boolean;
}

/** Values that are references or markers, not secrets to migrate. */
function isLiteralSecret(v: unknown): v is string {
  if (typeof v !== 'string' || v === '') return false;
  // `$VAR` / `${VAR}`: the operator is deliberately sourcing the secret
  // from the environment; the file is already clean.
  if (/\$\{?\w+\}?/.test(v)) return false;
  // Legacy `ENC(...)` placeholders from the retired master-password
  // scheme — compat.ts already reroutes these to a keychain prompt.
  if (v.startsWith('ENC(') && v.endsWith(')')) return false;
  return true;
}

/**
 * Server entries in `doc` whose auth block holds a literal password.
 * Pure and exported for testing — the destructive part below is a thin
 * wrapper around it.
 */
export function findPlaintextPasswords(doc: YAML.Document): PlaintextCandidate[] {
  const servers = doc.get('servers');
  if (!YAML.isSeq(servers)) return [];
  const out: PlaintextCandidate[] = [];
  for (const item of servers.items) {
    if (!YAML.isMap(item)) continue;            // shorthand entries carry no auth
    const name = entryName(item);
    if (!name) continue;
    const auth = item.get('auth', true);
    const hasAuthMap = YAML.isMap(auth);

    // Two shapes carry a password, and the legacy one is what configs
    // imported from other tooling actually look like:
    //   auth: { type: password, password: … }   ← canonical
    //   password: …                             ← flat, at server level
    // compat.ts accepts both, so migration has to as well; looking only
    // inside `auth:` silently skipped every legacy config.
    const password = hasAuthMap ? auth.get('password') : item.get('password');
    if (!isLiteralSecret(password)) continue;

    if (hasAuthMap) {
      const type = auth.get('type');
      if (type !== undefined && type !== 'password') continue;
      // `cachePassword: false` means the value is never used (prompted
      // every connect), so there's nothing to preserve or gain.
      if (auth.get('cachePassword') === false) continue;
    } else {
      // Flat form: compat prefers `key_file` over `password`, so a key
      // entry's stray password is dead weight we shouldn't touch.
      if (typeof item.get('key_file') === 'string') continue;
      if (item.get('cachePassword') === false) continue;
    }

    const existingRef = hasAuthMap ? auth.get('passwordRef') : undefined;
    out.push({
      server: name,
      ref: typeof existingRef === 'string' && existingRef ? existingRef : `${name}-password`,
      password,
      flat: !hasAuthMap
    });
  }
  return out;
}

/**
 * Move every literal password in `configPath` into the keychain via
 * `setSecret`, replacing it with a `passwordRef`. Returns what moved.
 * Writes the file only when something changed, and only after every
 * secret is safely stored — a failure mid-way leaves the file intact so
 * the password is never lost.
 */
export async function migratePlaintextPasswords(
  configPath: string,
  setSecret: (ref: string, value: string) => Promise<void>
): Promise<PlaintextCandidate[]> {
  const text = await fs.readFile(configPath, 'utf-8');
  const doc = YAML.parseDocument(text);
  const candidates = findPlaintextPasswords(doc);
  if (candidates.length === 0) return [];

  // Store first, rewrite second. If the keychain write throws we bail
  // out with the file untouched rather than deleting the only copy.
  for (const c of candidates) {
    await setSecret(c.ref, c.password);
  }

  const servers = doc.get('servers');
  if (!YAML.isSeq(servers)) return [];
  const byName = new Map(candidates.map(c => [c.server, c]));
  for (const item of servers.items) {
    if (!YAML.isMap(item)) continue;
    const name = entryName(item);
    const c = name ? byName.get(name) : undefined;
    if (!c) continue;
    if (c.flat) {
      // Keep the entry's SHAPE: a flat `password:` becomes a flat
      // `passwordRef:`, never a restructured `auth:` block. Configs in
      // this format are read and written by other tooling, and quietly
      // reshaping them would break it.
      item.delete('password');
      item.set('passwordRef', c.ref);
      continue;
    }
    const auth = item.get('auth', true);
    if (!YAML.isMap(auth)) continue;
    auth.delete('password');
    auth.set('passwordRef', c.ref);
  }
  await fs.writeFile(configPath, doc.toString({ lineWidth: 0 }), 'utf-8');
  log.info(
    `Credentials: moved ${candidates.length} plaintext password(s) into the keychain ` +
    `(${candidates.map(c => `${c.server}→${c.ref}`).join(', ')}) in ${configPath}`
  );
  return candidates;
}
