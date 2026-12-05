import * as fs from 'node:fs/promises';
import * as YAML from 'yaml';
import { entryName } from './groups.js';
import { log } from '../util/logger.js';

/**
 * Credential edits that touch the config FILE.
 *
 * A password can live in two places — the OS keychain (via
 * `auth.passwordRef`) or, for people who chose convenience, plainly in
 * the YAML (`auth.password`). Before this module the UI could only
 * rotate the first kind, so half the fleet had to be edited by hand and
 * the "Update Credential…" command refused to help. These helpers let
 * the same command serve both: rewrite the value in place, or lift it
 * out of the file into the keychain.
 *
 * All edits go through `parseDocument` so comments and formatting
 * survive, same as the group editing in features/groups.ts.
 */

async function editServerEntry(
  configPath: string,
  serverName: string,
  edit: (entry: YAML.YAMLMap, doc: YAML.Document) => boolean
): Promise<boolean> {
  const text = await fs.readFile(configPath, 'utf-8');
  const doc = YAML.parseDocument(text);
  const servers = doc.get('servers');
  if (!YAML.isSeq(servers)) {
    throw new Error(`No 'servers:' list found in ${configPath}`);
  }
  for (const item of servers.items) {
    if (entryName(item) !== serverName) continue;
    if (!YAML.isMap(item)) {
      // A `user@host:port` shorthand entry carries no auth block at all,
      // so there is nothing to rewrite — the caller reports this rather
      // than silently doing nothing.
      throw new Error(
        `'${serverName}' is written in shorthand form; expand it into a full entry with its own credential fields first`
      );
    }
    if (!edit(item, doc)) return false;
    await fs.writeFile(configPath, doc.toString({ lineWidth: 0 }), 'utf-8');
    return true;
  }
  return false;
}

/**
 * Where a credential edit should write: inside the entry's `auth:` block
 * when it has one, otherwise directly on the entry — the flat legacy
 * shape (`host` / `username` / `password`) that compat.ts also accepts.
 *
 * Shape-preserving on purpose. These files are often generated and
 * rewritten by other tooling that expects flat keys, so introducing an
 * `auth:` block is not a safe edit — and it would leave the flat
 * `password:` sitting next to a block that silently overrides it.
 */
function credentialTarget(entry: YAML.YAMLMap, doc: YAML.Document): YAML.YAMLMap {
  const auth = entry.get('auth', true);
  if (YAML.isMap(auth)) return auth;
  if (entry.has('password') || entry.has('passwordRef')) {
    return entry;   // flat entry already expressing password auth
  }
  // No auth expressed at all (key / agent / auto-detect). An explicit
  // block is clearer here, and it takes precedence over a stray
  // `key_file` — which a flat `password:` would not.
  const created = doc.createNode({ type: 'password' }) as YAML.YAMLMap;
  entry.set('auth', created);
  return created;
}

/** Overwrite a server's plaintext password in place, keeping whichever
 *  shape the entry already uses. */
export async function setPlaintextPassword(
  configPath: string,
  serverName: string,
  password: string
): Promise<boolean> {
  return editServerEntry(configPath, serverName, (entry, doc) => {
    const target = credentialTarget(entry, doc);
    target.set('password', password);
    log.info(`Credential: rewrote plaintext password for ${serverName} in ${configPath}`);
    return true;
  });
}

/**
 * Move a server off a plaintext password: drop the `password` and point
 * `passwordRef` at the keychain entry the caller already wrote — written
 * in the entry's existing shape (inside `auth:`, or flat).
 * The ref is written explicitly rather than relying on the
 * `<name>-password` default so renaming the server later doesn't quietly
 * orphan the stored secret.
 */
export async function convertToPasswordRef(
  configPath: string,
  serverName: string,
  ref: string
): Promise<boolean> {
  return editServerEntry(configPath, serverName, (entry, doc) => {
    const target = credentialTarget(entry, doc);
    target.delete('password');
    target.set('passwordRef', ref);
    log.info(`Credential: ${serverName} now uses keychain ref '${ref}' in ${configPath}`);
    return true;
  });
}

/**
 * Record when a credential was last changed, in the config itself.
 * Needed for plaintext servers: their age can't come from the
 * extension's keychain-rotation log because they never touch the
 * keychain, and this is the same field other tooling writes (the compat
 * layer already reads it into `meta.last_password_update`).
 */
export async function stampPasswordUpdate(
  configPath: string,
  serverName: string,
  when: Date = new Date()
): Promise<boolean> {
  const day = when.toISOString().slice(0, 10);
  return editServerEntry(configPath, serverName, entry => {
    entry.set('last_password_update', day);
    return true;
  });
}
