import * as vscode from 'vscode';
import type { ServerConfig, ConnectionState } from '../config/types.js';
import { formatLastConnected } from '../state/connectionHistory.js';

export type TreeNode =
  | GroupNode
  | ServerNode
  | FilterRootNode
  | FilterValueNode
  | HistoryEntryNode;

/**
 * Synthetic top-level filter row in the Servers TreeView. Env / Module rows
 * are expandable: each child is a checkbox row for one possible value, so
 * multi-select happens *inline* in the sidebar instead of a popup picker.
 * Text and Clear stay as leaf rows that trigger commands when clicked.
 */
export class FilterRootNode extends vscode.TreeItem {
  readonly kind = 'filter-root' as const;
  constructor(
    readonly axis: 'all' | 'env' | 'module' | 'group' | 'text' | 'clear' | 'recent' | 'recent-conn',
    label: string,
    description: string,
    iconId: string,
    options: { expandable: boolean; commandId?: string; expanded?: boolean }
  ) {
    super(
      label,
      options.expandable
        ? (options.expanded
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed)
        : vscode.TreeItemCollapsibleState.None
    );
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(iconId);
    this.contextValue = `filter-${axis}`;
    // Stable id so VSCode remembers whether the operator left this row
    // expanded — the description changes as the filter changes, and
    // label-derived identity would reset the state on every edit.
    this.id = `filter:${axis}`;
    if (options.commandId) {
      this.command = { command: options.commandId, title: label };
    }
    this.tooltip = description ? `${label}: ${description}` : label;
  }
}

/**
 * One row under the "Recent" filter root — a saved env+module snapshot.
 * Clicking applies the combo; right-click menu toggles pinned state or
 * clears the unpinned history. Pinned entries display ★ and persist
 * past the MAX_RECENT cap; unpinned entries show a relative timestamp
 * and eventually fall off.
 */
export class HistoryEntryNode extends vscode.TreeItem {
  readonly kind = 'history-entry' as const;
  constructor(
    readonly envs: string[],
    readonly mods: string[],
    readonly ts: number,
    readonly pinned: boolean
  ) {
    const label = formatHistoryLabel(envs, mods);
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = pinned ? '★' : formatRelativeTime(ts);
    this.iconPath = new vscode.ThemeIcon(pinned ? 'star-full' : 'history');
    this.contextValue = pinned ? 'history-entry-pinned' : 'history-entry';
    this.tooltip = `${label}${pinned ? ' · pinned' : ''}`;
    this.command = {
      command: 'ssh-fleet.applyHistoryEntry',
      title: 'Apply filter',
      arguments: [{ envs, mods }]
    };
  }
}

function formatHistoryLabel(envs: string[], mods: string[]): string {
  const parts: string[] = [];
  if (envs.length > 0) parts.push(envs.join('/'));
  if (mods.length > 0) parts.push(mods.join('/'));
  return parts.join(' · ');
}

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}min`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const d = Math.floor(hr / 24);
  if (d < 7) return `${d}d`;
  return new Date(ts).toLocaleDateString();
}

/**
 * One selectable value under a Filter Env / Module root. Renders with a
 * native TreeView checkbox so toggling fires `onDidChangeCheckboxState`,
 * which the provider translates into a `serverFilter.toggleEnv/Module` call.
 */
export class FilterValueNode extends vscode.TreeItem {
  readonly kind = 'filter-value' as const;
  constructor(
    readonly axis: 'env' | 'module' | 'group',
    readonly value: string,
    selected: boolean
  ) {
    super(value, vscode.TreeItemCollapsibleState.None);
    this.contextValue = `filter-value-${axis}`;
    this.checkboxState = selected
      ? vscode.TreeItemCheckboxState.Checked
      : vscode.TreeItemCheckboxState.Unchecked;
  }
}

/** Sentinel group name for the synthetic "All servers" wrapper that
 *  appears when no server has any explicit `groups:` field. Picked to
 *  not collide with any plausible user-defined group name. */
export const ALL_SERVERS_GROUP = '__all__';

export class GroupNode extends vscode.TreeItem {
  readonly kind = 'group' as const;
  constructor(
    readonly group: string,
    readonly count: number,
    selectedCount = 0,
    connectedCount = 0
  ) {
    const displayName = group === ALL_SERVERS_GROUP ? 'All servers' : group;
    super(`${displayName} (${count})`, vscode.TreeItemCollapsibleState.Expanded);
    // Stable identity so VSCode can remember this node's expand/collapse
    // state across refreshes AND window reloads. Without it, identity
    // falls back to the label — which embeds the member count, so any
    // membership change made the node "new" and reset it to Expanded.
    // Group names are unique at root level, so the id can't collide
    // (servers deliberately get NO id — the same server renders under
    // several groups and ids must be unique per tree).
    this.id = `group:${group}`;
    this.contextValue = group === ALL_SERVERS_GROUP ? 'group-all' : 'group';
    this.iconPath = new vscode.ThemeIcon(group === ALL_SERVERS_GROUP ? 'server' : 'folder');
    // Live counts as dimmed description text, compact (✓3 ⚡2) — zero
    // parts are omitted so untouched groups stay visually quiet. The
    // tooltip spells the numbers out for anyone unsure of the glyphs.
    const bits: string[] = [];
    if (selectedCount > 0) bits.push(`✓${selectedCount}`);
    if (connectedCount > 0) bits.push(`⚡${connectedCount}`);
    this.description = bits.join(' ');
    this.tooltip = `${displayName}: ${count} server(s) · ${selectedCount} selected · ${connectedCount} connected`;
  }
}

export class ServerNode extends vscode.TreeItem {
  readonly kind = 'server' as const;
  constructor(
    readonly server: ServerConfig,
    readonly state: ConnectionState,
    readonly errorMessage: string | undefined,
    readonly warnLabel: { label: string; color: string } | undefined,
    selected: boolean,
    extensionUri: vscode.Uri,
    lastConnectedTs?: number,
    passwordUpdatedTs?: number,
    /** The group node this row is rendered under, when it is. The same
     *  server appears under every group it belongs to, so this is the
     *  only way an action invoked from the row can know WHICH group the
     *  operator was looking at — "Remove from Group" uses it to skip
     *  asking a question the tree already answered. Undefined for rows
     *  at top level (ungrouped, Recent connections). */
    readonly parentGroup?: string
  ) {
    super(server.name, vscode.TreeItemCollapsibleState.None);

    const stateText = state === 'connected'
      ? 'connected'
      : state === 'connecting'
        ? 'connecting…'
        : state === 'error'
          ? `error: ${errorMessage ?? 'unknown'}`
          : 'idle';

    // Mark password servers that opted out of caching — typically OTP /
    // dynamic-password setups where every connect prompts fresh. The badge
    // tells operators "this one will ask you every time, that's by design,
    // not a bug" — without it the per-connect prompt looks broken.
    const isOtp =
      server.auth.type === 'password' && server.auth.cachePassword === false;

    // Description carries the warn badge (when present) and an OTP marker.
    // `user@host` lives in the tooltip, so the row stays compact while still
    // showing critical "this is PROD" / "this needs OTP" cues at a glance.
    const badges: string[] = [];
    if (warnLabel) badges.push(`${colorEmoji(warnLabel.color)} ${warnLabel.label}`);
    if (isOtp) badges.push('🔐 OTP');
    this.description = badges.join('  ');
    // Reuse the same relative-time formatter used in the Recent Connections
    // row, so "5min ago" on hover matches the description shown on the
    // recent-conn list (one source of truth, no drift).
    const lastConnectedLine = lastConnectedTs
      ? `last connected: ${formatLastConnected(lastConnectedTs)}\n\n`
      : '';
    // Only meaningful for auth types that keep a secret here; agent auth
    // and passphrase-less keys pass undefined and render nothing.
    const passwordLine = passwordUpdatedTs
      ? `credential updated: ${formatLastConnected(passwordUpdatedTs)}\n\n`
      : '';
    this.tooltip = new vscode.MarkdownString(
      `**${server.name}**\n\n` +
      `\`${server.user}@${server.host}:${server.port}\`\n\n` +
      `state: ${stateText}\n\n` +
      lastConnectedLine +
      passwordLine +
      (server.groups.length > 0 ? `groups: ${server.groups.join(', ')}\n\n` : '') +
      (server.meta?.environment ? `environment: ${server.meta.environment}\n\n` : '') +
      (server.meta?.module ? `module: ${server.meta.module}\n\n` : '') +
      (warnLabel ? `⚠️ tagged: \`${warnLabel.label}\`\n\n` : '') +
      (isOtp ? '🔐 prompts every connect (`cachePassword: false`)' : '')
    );
    // SVG icons with hard-coded fill colours so VSCode doesn't recolour them
    // when the row is focused/selected (ThemeIcon + ThemeColor gets overridden
    // by list.activeSelectionForeground — fine for built-in icons, wrong here
    // because state colour carries semantics).
    const iconUri = vscode.Uri.joinPath(extensionUri, 'resources', 'icons', `state-${state}.svg`);
    this.iconPath = { light: iconUri, dark: iconUri };
    // `-in-group` suffix lets package.json show a labelled "Remove from
    // <group>" item on rows that sit under a group node, and the plain
    // "Remove from Group…" (which asks) everywhere else.
    const base = state === 'connected' ? 'server-connected' : 'server';
    this.contextValue = parentGroup ? `${base}-in-group` : base;
    this.checkboxState = selected
      ? vscode.TreeItemCheckboxState.Checked
      : vscode.TreeItemCheckboxState.Unchecked;
    // No default click command — toggling selection (checkbox) is the primary action.
  }
}

/** Map a hex colour from config to the closest emoji dot for visual TreeView badges. */
function colorEmoji(hex: string): string {
  const m = hex.match(/^#([0-9a-fA-F]{3,8})$/);
  if (!m) {
    return '🏷️';
  }
  let h = m[1];
  if (h.length === 3) {
    h = h.split('').map(c => c + c).join('');
  } else if (h.length === 8) {
    h = h.slice(0, 6);
  } else if (h.length !== 6) {
    return '🏷️';
  }
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min < 32) {
    return max < 64 ? '⚫' : max > 192 ? '⚪' : '🟤';
  }
  if (r >= g && r >= b) {
    return g > 160 ? '🟡' : '🔴';
  }
  if (g >= r && g >= b) {
    return b > 160 ? '🔵' : '🟢';
  }
  return r > 160 ? '🟣' : '🔵';
}

