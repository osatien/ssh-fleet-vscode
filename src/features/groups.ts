import * as fs from 'node:fs/promises';
import * as YAML from 'yaml';
import type { ServerConfig } from '../config/types.js';
import { parseServerShorthand } from '../config/compat.js';
import { log } from '../util/logger.js';

/**
 * Group membership editing — writes `groups:` entries back into the
 * active config YAML. We edit the YAML document in place (parseDocument,
 * not parse) so operator comments and formatting survive the round-trip,
 * matching the ruamel.yaml semantics the config files originally came from.
 *
 * Groups are stored on the servers themselves (each server's `groups:`
 * list) rather than in a separate registry: the TreeView already renders
 * per-server `groups:` as collapsible group nodes with a cascade
 * checkbox, so a group written here is immediately one-click selectable
 * — and the file stays portable across machines and other tools.
 */

/** Matches the name-resolution rules in config/compat.ts: a shorthand
 *  scalar entry resolves to its host part; a map entry to `name ?? host`.
 *  Exported so other config-editing features locate the same entry the
 *  loader resolved a server from. */
export function entryName(item: unknown): string | undefined {
  if (YAML.isScalar(item) && typeof item.value === 'string') {
    return parseServerShorthand(item.value).host;
  }
  if (YAML.isMap(item)) {
    const name = item.get('name');
    if (typeof name === 'string' && name) return name;
    const host = item.get('host');
    if (typeof host === 'string' && host) return host;
  }
  return undefined;
}

/**
 * Outcome of a group edit. `changed` and `matched` are deliberately
 * separate: "the server was already in the group" and "no entry in the
 * YAML matched that server name" both write nothing, but only the second
 * means something is wrong (a name the loaded config resolves
 * differently from the file text), and the operator has to be told.
 */
export interface GroupEditResult {
  /** Entries actually rewritten. */
  changed: number;
  /** Requested server names found in the YAML at all. */
  matched: string[];
  /** Requested names with no matching entry — nothing was done for them. */
  missing: string[];
}

async function editConfig(
  configPath: string,
  edit: (servers: YAML.YAMLSeq, doc: YAML.Document, seen: Set<string>) => number
): Promise<GroupEditResult> {
  const text = await fs.readFile(configPath, 'utf-8');
  const doc = YAML.parseDocument(text);
  const servers = doc.get('servers');
  if (!YAML.isSeq(servers)) {
    throw new Error(`No 'servers:' list found in ${configPath}`);
  }
  const seen = new Set<string>();
  const changed = edit(servers, doc, seen);
  if (changed > 0) {
    await fs.writeFile(configPath, doc.toString({ lineWidth: 0 }), 'utf-8');
  }
  return { changed, matched: [...seen], missing: [] };
}

function groupsSeqOf(item: YAML.YAMLMap): YAML.YAMLSeq | undefined {
  const g = item.get('groups', true);
  return YAML.isSeq(g) ? g : undefined;
}

function seqHas(seq: YAML.YAMLSeq, value: string): boolean {
  return seq.items.some(n => YAML.isScalar(n) && n.value === value);
}

/**
 * Add `group` to each named server's `groups:` list in the config file.
 * Shorthand scalar entries (`user@host:port`) can't carry a `groups:`
 * field, so they're expanded to the equivalent map form first — same
 * name/user/port resolution as compat.ts, so connect semantics are
 * unchanged. Returns how many server entries were modified.
 */
export async function addServersToGroup(
  configPath: string,
  serverNames: readonly string[],
  group: string
): Promise<GroupEditResult> {
  const wanted = new Set(serverNames);
  const res = await editConfig(configPath, (servers, doc, seen) => {
    let changed = 0;
    servers.items.forEach((item, i) => {
      const name = entryName(item);
      if (!name || !wanted.has(name)) return;
      seen.add(name);
      if (YAML.isScalar(item) && typeof item.value === 'string') {
        const parsed = parseServerShorthand(item.value);
        const entry: Record<string, unknown> = { host: parsed.host };
        if (parsed.user) entry.user = parsed.user;
        if (parsed.port !== 22) entry.port = parsed.port;
        entry.groups = [group];
        servers.set(i, doc.createNode(entry));
        changed++;
        return;
      }
      if (!YAML.isMap(item)) return;
      const g = groupsSeqOf(item);
      if (!g) {
        item.set('groups', doc.createNode([group]));
        changed++;
      } else if (!seqHas(g, group)) {
        g.add(doc.createNode(group));
        changed++;
      }
    });
    log.info(`Groups: added '${group}' to ${changed} server(s) in ${configPath}`);
    return changed;
  });
  return { ...res, missing: serverNames.filter(n => !res.matched.includes(n)) };
}

/**
 * Remove `group` from the given servers' `groups:` lists — or from every
 * server when `serverNames` is undefined (deletes the whole group). An
 * emptied `groups:` list is dropped entirely to keep the YAML tidy.
 */
export async function removeServersFromGroup(
  configPath: string,
  serverNames: readonly string[] | undefined,
  group: string
): Promise<GroupEditResult> {
  const wanted = serverNames ? new Set(serverNames) : undefined;
  const res = await editConfig(configPath, (servers, _doc, seen) => {
    let changed = 0;
    for (const item of servers.items) {
      const name = entryName(item);
      if (!name || (wanted && !wanted.has(name))) continue;
      seen.add(name);
      if (!YAML.isMap(item)) continue;
      const g = groupsSeqOf(item);
      if (!g || !seqHas(g, group)) continue;
      g.items = g.items.filter(n => !(YAML.isScalar(n) && n.value === group));
      if (g.items.length === 0) item.delete('groups');
      changed++;
    }
    log.info(`Groups: removed '${group}' from ${changed} server(s) in ${configPath}`);
    return changed;
  });
  return {
    ...res,
    missing: serverNames ? serverNames.filter(n => !res.matched.includes(n)) : []
  };
}

/**
 * Order group names for display: names present in `order` come first
 * (in that order), the rest follow alphabetically. Stale entries in
 * `order` (groups that no longer exist) are ignored.
 */
export function sortGroupNames(
  names: readonly string[],
  order: readonly string[]
): string[] {
  const rank = new Map(order.map((g, i) => [g, i]));
  return [...names].sort((a, b) => {
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b);
  });
}

/** Persist the full display order into `settings.groupOrder` of the
 *  active config. Always writes the complete current order so the file
 *  stays a faithful, hand-editable record. */
export async function writeGroupOrder(
  configPath: string,
  order: readonly string[]
): Promise<void> {
  const text = await fs.readFile(configPath, 'utf-8');
  const doc = YAML.parseDocument(text);
  doc.setIn(['settings', 'groupOrder'], doc.createNode([...order]));
  await fs.writeFile(configPath, doc.toString({ lineWidth: 0 }), 'utf-8');
  log.info(`Groups: wrote groupOrder [${order.join(', ')}] to ${configPath}`);
}

export interface PasteMatchResult {
  /** Matched servers in config order, deduped. */
  matched: ServerConfig[];
  /** Input lines that matched nothing (comments/empties excluded). */
  unmatched: string[];
}

/**
 * Match a pasted free-form server list against the configured servers.
 * A candidate matches a server when it equals the server's name or host
 * (case-insensitive); `user@host:port` shorthand compares by host part.
 *
 * Granularity adapts to the input shape:
 * - Single line ("web-01 web-02, 10.0.0.3") — a token list: every token
 *   is matched (or reported unmatched) on its own.
 * - Multiple lines — line-oriented, one report per line: ALL matching
 *   tokens on a line are collected (a spreadsheet row carrying both
 *   hostname and IP of the same server dedupes to that one server),
 *   and a line is unmatched only when none of its tokens hit — extra
 *   columns like notes don't produce noise.
 */
export function matchPastedList(
  text: string,
  servers: readonly ServerConfig[]
): PasteMatchResult {
  const byKey = new Map<string, ServerConfig>();
  for (const s of servers) {
    byKey.set(s.name.toLowerCase(), s);
    byKey.set(s.host.toLowerCase(), s);
  }
  const lines = text.split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
  const units = lines.length === 1
    ? lines[0].split(/[\s,;]+/).filter(Boolean)
    : lines;

  const found = new Set<ServerConfig>();
  const unmatched: string[] = [];
  for (const unit of units) {
    let hit = false;
    for (const c of [unit, ...unit.split(/[\s,;]+/)].filter(Boolean)) {
      const s = byKey.get(c.toLowerCase())
        ?? byKey.get(parseServerShorthand(c).host.toLowerCase());
      if (s) {
        found.add(s);
        hit = true;
      }
    }
    if (!hit) unmatched.push(unit);
  }
  const matched = servers.filter(s => found.has(s));
  return { matched, unmatched };
}
