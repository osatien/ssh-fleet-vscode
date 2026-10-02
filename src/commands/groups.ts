import * as vscode from 'vscode';
import { basename } from 'node:path';
import type { CommandContext } from './context.js';
import type { ServerConfig } from '../config/types.js';
import {
  addServersToGroup,
  removeServersFromGroup,
  matchPastedList,
  sortGroupNames,
  writeGroupOrder
} from '../features/groups.js';
import { extractServerName } from './serverPicker.js';
import { enforceServerCap } from './helpers.js';
import { ALL_SERVERS_GROUP } from '../views/serverTreeItem.js';

/**
 * Group management commands. Groups live in the active config's YAML
 * (each server's `groups:` list — see features/groups.ts), so every
 * command here ends with a config reload to refresh the TreeView.
 */

async function activeConfigPath(ctx: CommandContext): Promise<string | undefined> {
  const p = await ctx.workspace.resolveActiveConfig();
  if (!p) {
    void vscode.window.showErrorMessage(
      'SSH Fleet: no active config file — set up a workspace and add a config first.'
    );
  }
  return p;
}

function existingGroups(ctx: CommandContext): string[] {
  const out = new Set<string>();
  for (const s of ctx.config.config.servers) {
    for (const g of s.groups) out.add(g);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

function validateGroupName(name: string): string | undefined {
  const n = name.trim();
  if (!n) return 'Group name cannot be empty';
  if (n === ALL_SERVERS_GROUP) return `'${ALL_SERVERS_GROUP}' is reserved`;
  return undefined;
}

/**
 * Existing group or a fresh name, in ONE picker: existing groups are
 * listed, and anything typed that matches no existing group grows a
 * "Create group '<typed>'" row at the top — Enter on it creates the
 * group directly. (A plain showQuickPick can't do this: it only accepts
 * list items, so typing a brand-new name filters everything out and
 * Enter silently does nothing.)
 */
async function promptGroupName(ctx: CommandContext): Promise<string | undefined> {
  const groups = existingGroups(ctx);
  if (groups.length === 0) {
    const name = await vscode.window.showInputBox({
      prompt: 'New group name',
      placeHolder: 'e.g. web-prod',
      ignoreFocusOut: true,
      validateInput: validateGroupName
    });
    return name?.trim() || undefined;
  }

  interface GroupPickItem extends vscode.QuickPickItem {
    /** Set on the synthetic "create new" row; existing rows use `label`. */
    createValue?: string;
    invalid?: boolean;
  }
  const memberCount = (g: string): number =>
    ctx.config.config.servers.filter(s => s.groups.includes(g)).length;
  const baseItems: GroupPickItem[] = groups.map(g => ({
    label: g,
    description: `${memberCount(g)} server(s)`
  }));

  return new Promise<string | undefined>(resolve => {
    const qp = vscode.window.createQuickPick<GroupPickItem>();
    qp.title = 'Add to which group?';
    qp.placeholder = 'Pick an existing group, or type a new name and press Enter';
    qp.ignoreFocusOut = true;
    qp.items = baseItems;

    qp.onDidChangeValue(value => {
      const typed = value.trim();
      if (!typed || groups.includes(typed)) {
        qp.items = baseItems;
        return;
      }
      const err = validateGroupName(typed);
      const createRow: GroupPickItem = {
        label: `$(add) Create group '${typed}'`,
        description: err ? `⚠ ${err}` : '',
        alwaysShow: true,
        createValue: typed,
        invalid: !!err
      };
      qp.items = [createRow, ...baseItems];
    });

    let resolved = false;
    const done = (value: string | undefined): void => {
      if (resolved) return;
      resolved = true;
      qp.hide();
      qp.dispose();
      resolve(value);
    };
    qp.onDidAccept(() => {
      const picked = qp.selectedItems[0] ?? qp.activeItems[0];
      if (!picked) return; // typed nothing acceptable yet — keep the picker open
      if (picked.invalid) return; // reserved/empty name — stay open, error shown inline
      done(picked.createValue ?? picked.label);
    });
    qp.onDidHide(() => done(undefined));
    qp.show();
  });
}

/**
 * Resolve target server names for a context-menu command. With
 * `canSelectMany` the second command argument carries every highlighted
 * (shift/ctrl-selected) tree item; fall back to the single clicked item,
 * then to the ticked checkbox selection so the command also works from
 * the palette.
 */
function targetServerNames(ctx: CommandContext, arg: unknown, multi: unknown): string[] {
  const names = new Set<string>();
  if (Array.isArray(multi)) {
    for (const item of multi) {
      const n = extractServerName(item);
      if (n) names.add(n);
    }
  }
  if (names.size === 0) {
    const n = extractServerName(arg);
    if (n) names.add(n);
  }
  if (names.size === 0) {
    for (const n of ctx.selection.servers) names.add(n);
  }
  return [...names];
}

/**
 * Replace the checkbox selection with `servers`, honouring the active
 * filter the same way the TreeView does: members the filter hides (and
 * that aren't in use) are NOT selected. An invisibly-selected server
 * would let Connect Selected / run-on-selected act on machines the
 * operator can't see in the tree — the exact hazard the tree's own
 * filter/selection reconcile exists to prevent.
 */
function selectServersRespectingFilter(
  ctx: CommandContext,
  servers: readonly ServerConfig[],
  actionLabel: string
): void {
  const visible = servers.filter(s =>
    ctx.serverFilter.passes(s) ||
    (ctx.registry.get(s.name)?.state ?? 'idle') !== 'idle'
  );
  const hidden = servers.length - visible.length;
  if (visible.length === 0) {
    // Don't clear the operator's existing selection just to select
    // nothing — keep it and explain why the group can't be selected.
    void vscode.window.showWarningMessage(
      `SSH Fleet: every member is hidden by the active server filter — ` +
      'nothing was selected. Clear the filter first.'
    );
    return;
  }
  if (!enforceServerCap(ctx, visible.length, actionLabel)) return;
  ctx.selection.replaceServers(visible.map(s => s.name));
  if (hidden > 0) {
    void vscode.window.showWarningMessage(
      `SSH Fleet: ${hidden} member(s) are hidden by the active server filter and were ` +
      'NOT selected — clear the filter to select the whole group.'
    );
  }
}

async function addToGroupAndReload(
  ctx: CommandContext,
  names: readonly string[],
  group: string
): Promise<void> {
  const path = await activeConfigPath(ctx);
  if (!path) return;
  const res = await addServersToGroup(path, names, group);
  await ctx.config.reload();
  // Three distinct outcomes — collapsing them into "already in the
  // group" hid the one that actually needs attention: a server the
  // loaded config knows but whose entry can't be found in the file.
  if (res.missing.length > 0) {
    void vscode.window.showWarningMessage(
      `SSH Fleet: could not find ${res.missing.length} server(s) in ${basename(path)} — ` +
      `${res.missing.join(', ')}. ${res.changed} added to '${group}'.`
    );
  } else if (res.changed > 0) {
    void vscode.window.showInformationMessage(
      `SSH Fleet: added ${res.changed} server(s) to group '${group}'.`
    );
  } else {
    void vscode.window.showInformationMessage(
      `SSH Fleet: ${names.length === 1 ? `'${names[0]}' is` : `all ${names.length} servers are`} already in '${group}'.`
    );
  }
}

/** Right-click on one or more servers (or with ticked servers) → pick/create a group. */
export async function cmdAddToGroup(ctx: CommandContext, arg: unknown, multi: unknown): Promise<void> {
  const names = targetServerNames(ctx, arg, multi);
  if (names.length === 0) {
    void vscode.window.showWarningMessage(
      'SSH Fleet: right-click a server (shift/ctrl-click for several) or tick some checkboxes first.'
    );
    return;
  }
  const group = await promptGroupName(ctx);
  if (!group) return;
  await addToGroupAndReload(ctx, names, group);
}

/** View-title action: snapshot the current checkbox selection into a named group. */
export async function cmdSaveSelectionAsGroup(ctx: CommandContext): Promise<void> {
  const names = ctx.selection.servers;
  if (names.length === 0) {
    void vscode.window.showWarningMessage('SSH Fleet: tick some servers first, then save them as a group.');
    return;
  }
  const group = await promptGroupName(ctx);
  if (!group) return;
  await addToGroupAndReload(ctx, names, group);
}

/**
 * Build a group from a pasted server list: reads the clipboard (fallback:
 * an input box), matches each line/token against configured names and
 * hosts, previews the matches in a multi-select QuickPick, then writes
 * the group and selects its members.
 */
export async function cmdGroupFromPastedList(ctx: CommandContext): Promise<void> {
  let text = (await vscode.env.clipboard.readText()).trim();
  if (!text) {
    text = (await vscode.window.showInputBox({
      prompt: 'Server names / hosts (space, comma or newline separated)',
      placeHolder: 'web-01 web-02 10.1.2.3 deploy@db-01:2222',
      ignoreFocusOut: true
    }))?.trim() ?? '';
  }
  if (!text) return;

  const { matched, unmatched } = matchPastedList(text, ctx.config.config.servers);
  if (matched.length === 0) {
    void vscode.window.showWarningMessage(
      `SSH Fleet: nothing in the pasted list matched a configured server ` +
      `(${unmatched.length} line(s) checked). Copy the list first, then run this command.`
    );
    return;
  }

  const items = matched.map(s => ({
    label: s.name,
    description: `${s.user}@${s.host}:${s.port}`,
    picked: true,
    server: s
  }));
  const unmatchedNote = unmatched.length > 0
    ? ` · ${unmatched.length} unmatched: ${unmatched.slice(0, 5).join(', ')}${unmatched.length > 5 ? '…' : ''}`
    : '';
  const picked = await vscode.window.showQuickPick(items, {
    title: `Matched ${matched.length}/${matched.length + unmatched.length} pasted entries${unmatchedNote}`,
    placeHolder: 'Confirm which matched servers join the group',
    canPickMany: true,
    ignoreFocusOut: true
  });
  if (!picked || picked.length === 0) return;

  const group = await promptGroupName(ctx);
  if (!group) return;
  const names = picked.map(p => p.server.name);
  await addToGroupAndReload(ctx, names, group);
  // Deliberately NO auto-select of the new members: the group's cascade
  // checkbox is one click away, and auto-selecting dragged in cap errors
  // and filter warnings that read like the group creation itself failed.
  if (unmatched.length > 0) {
    void vscode.window.showWarningMessage(
      `SSH Fleet: ${unmatched.length} pasted line(s) matched no configured server: ` +
      unmatched.slice(0, 8).join(', ') + (unmatched.length > 8 ? ' …' : '')
    );
  }
}

/**
 * Replace the checkbox selection with a group's members. Reachable from
 * a group node's right-click menu and from the palette (group picked via
 * QuickPick). The group cascade checkbox stays additive; this command is
 * the "select exactly this group" variant.
 */
export async function cmdSelectGroupMembers(ctx: CommandContext, arg: unknown): Promise<void> {
  let group = (arg as { group?: string } | undefined)?.group;
  if (!group || group === ALL_SERVERS_GROUP) {
    const groups = existingGroups(ctx);
    if (groups.length === 0) {
      void vscode.window.showInformationMessage(
        'SSH Fleet: no groups yet — tick servers and use "Save Selection as Group", or right-click servers → Add to Group.'
      );
      return;
    }
    const counts = new Map(groups.map(g => [
      g, ctx.config.config.servers.filter(s => s.groups.includes(g)).length
    ]));
    group = await vscode.window.showQuickPick(groups.map(g => ({
      label: g,
      description: `${counts.get(g)} server(s)`
    })), { title: 'Select which group?' }).then(p => p?.label);
    if (!group) return;
  }
  const g = group;
  const members = ctx.config.config.servers.filter(s => s.groups.includes(g));
  if (members.length === 0) {
    void vscode.window.showWarningMessage(`SSH Fleet: group '${g}' has no members.`);
    return;
  }
  selectServersRespectingFilter(ctx, members, `select group '${g}'`);
}

/** Right-click on server(s) → pick one of their groups to leave. */
/** The group a clicked row was rendered under, when every clicked row
 *  agrees on it. Disagreement (a multi-select spanning two groups) means
 *  there IS a choice to make, so we fall through to the picker. */
function contextGroup(arg: unknown, multi: unknown): string | undefined {
  const items = Array.isArray(multi) && multi.length > 0 ? multi : [arg];
  const groups = items.map(i => (i as { parentGroup?: string } | undefined)?.parentGroup);
  const first = groups[0];
  return first && groups.every(g => g === first) ? first : undefined;
}

export async function cmdRemoveFromGroup(ctx: CommandContext, arg: unknown, multi: unknown): Promise<void> {
  const names = targetServerNames(ctx, arg, multi);
  if (names.length === 0) {
    void vscode.window.showWarningMessage(
      'SSH Fleet: right-click a server (shift/ctrl-click for several) or tick some checkboxes first.'
    );
    return;
  }
  const wanted = new Set(names);
  const groups = new Set<string>();
  for (const s of ctx.config.config.servers) {
    if (wanted.has(s.name)) for (const g of s.groups) groups.add(g);
  }
  if (groups.size === 0) {
    void vscode.window.showInformationMessage('SSH Fleet: the chosen server(s) are not in any group.');
    return;
  }
  // The tree already answers "which group?" when the row was clicked
  // under one, and a server in exactly one group leaves nothing to pick
  // either. The picker only earns its keystroke when a real choice
  // exists; the toast afterwards is the confirmation, and re-adding
  // undoes it.
  const sorted = [...groups].sort();
  const fromContext = contextGroup(arg, multi);
  const group = (fromContext && groups.has(fromContext))
    ? fromContext
    : sorted.length === 1
      ? sorted[0]
      : await vscode.window.showQuickPick(sorted, {
        title: names.length === 1
          ? `Remove '${names[0]}' from which group?`
          : `Remove ${names.length} servers from which group?`
      });
  if (!group) return;
  const path = await activeConfigPath(ctx);
  if (!path) return;
  const res = await removeServersFromGroup(path, names, group);
  await ctx.config.reload();
  if (res.missing.length > 0) {
    void vscode.window.showWarningMessage(
      `SSH Fleet: could not find ${res.missing.join(', ')} in ${basename(path)}; ` +
      `removed ${res.changed} other server(s) from '${group}'.`
    );
  } else {
    void vscode.window.showInformationMessage(
      `SSH Fleet: removed ${res.changed} server(s) from '${group}'.`
    );
  }
}

/**
 * Move a group one slot up/down in the display order. The full current
 * order (operator order + alphabetical tail, exactly as rendered) is
 * materialised into `settings.groupOrder` on first move, so subsequent
 * moves permute a complete explicit list rather than a partial one.
 */
async function moveGroupByDelta(ctx: CommandContext, arg: unknown, delta: -1 | 1): Promise<void> {
  const group = (arg as { group?: string } | undefined)?.group;
  if (!group || group === ALL_SERVERS_GROUP) return;
  const order = sortGroupNames(existingGroups(ctx), ctx.config.config.settings.groupOrder);
  const i = order.indexOf(group);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= order.length) return; // already at the edge
  [order[i], order[j]] = [order[j], order[i]];
  const path = await activeConfigPath(ctx);
  if (!path) return;
  await writeGroupOrder(path, order);
  await ctx.config.reload();
}

export async function cmdGroupMoveUp(ctx: CommandContext, arg: unknown): Promise<void> {
  await moveGroupByDelta(ctx, arg, -1);
}

export async function cmdGroupMoveDown(ctx: CommandContext, arg: unknown): Promise<void> {
  await moveGroupByDelta(ctx, arg, 1);
}

/** Right-click on a group node → dissolve the group (servers stay). */
export async function cmdDeleteGroup(ctx: CommandContext, arg: unknown): Promise<void> {
  const group = (arg as { group?: string } | undefined)?.group;
  if (!group || group === ALL_SERVERS_GROUP) return;
  const memberCount = ctx.config.config.servers.filter(s => s.groups.includes(group)).length;
  const choice = await vscode.window.showWarningMessage(
    `Delete group '${group}'?`,
    {
      modal: true,
      detail: `Removes '${group}' from ${memberCount} server(s) in the active config. ` +
        'The servers themselves are not touched.'
    },
    'Delete group'
  );
  if (choice !== 'Delete group') return;
  const path = await activeConfigPath(ctx);
  if (!path) return;
  await removeServersFromGroup(path, undefined, group);
  await ctx.config.reload();
  void vscode.window.showInformationMessage(`SSH Fleet: group '${group}' deleted.`);
}
