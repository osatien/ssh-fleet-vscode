import * as vscode from 'vscode';
import type { AppConfig, ServerConfig } from '../config/types.js';
import type { ConnectionRegistry } from '../ssh/connection.js';
import type { SelectionState } from '../state/selection.js';
import { ServerFilterState } from '../state/serverFilter.js';
import type { ConnectionHistoryStore } from '../state/connectionHistory.js';
import {
  credentialRefFor,
  parseMetaPasswordDate,
  type PasswordHistoryStore
} from '../state/passwordHistory.js';
import {
  ALL_SERVERS_GROUP,
  FilterRootNode,
  FilterValueNode,
  GroupNode,
  HistoryEntryNode,
  ServerNode,
  type TreeNode
} from './serverTreeItem.js';
import { globMatch } from '../features/safety.js';
import { sortGroupNames } from '../features/groups.js';


/**
 * Servers a group checkbox should cascade to: members of the group that
 * are currently VISIBLE. Selecting a member the operator can't see is
 * the one thing the filter/selection rules exist to prevent — a later
 * "run on selected" would reach machines that aren't on screen.
 * Exported (with visibility injected) so the rule is testable without a
 * live TreeView.
 */
export function cascadeMembers(
  servers: readonly ServerConfig[],
  group: string,
  isVisible: (s: ServerConfig) => boolean
): ServerConfig[] {
  return servers.filter(s =>
    isVisible(s) && (group === ALL_SERVERS_GROUP || s.groups.includes(group))
  );
}

/**
 * Names to drop from the selection after a filter change: those whose
 * server is gone, or is no longer visible. Uses VISIBILITY rather than
 * the raw filter so an in-use server — which stays rendered — keeps its
 * checkbox instead of being silently unticked under the operator.
 */
export function selectionToDrop(
  selected: readonly string[],
  servers: readonly ServerConfig[],
  isVisible: (s: ServerConfig) => boolean
): string[] {
  return selected.filter(name => {
    const s = servers.find(x => x.name === name);
    return !s || !isVisible(s);
  });
}

export class ServerTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  private config: AppConfig;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    initialConfig: AppConfig,
    private readonly registry: ConnectionRegistry,
    onDidConfigChange: vscode.Event<AppConfig>,
    private readonly selection: SelectionState,
    private readonly extensionUri: vscode.Uri,
    private readonly filter: ServerFilterState,
    private readonly connectionHistory: ConnectionHistoryStore,
    private readonly passwordHistory: PasswordHistoryStore
  ) {
    this.config = initialConfig;
    this.subscriptions.push(onDidConfigChange(c => {
      this.config = c;
      // Drop selections for servers no longer in config.
      const known = new Set(c.servers.map(s => s.name));
      this.selection.prune(known, new Set(c.tasks.map(t => t.name)));
      this.emitter.fire(undefined);
    }));
    this.subscriptions.push(registry.onChange(() => {
      // Visibility depends on connection state as well as the filter
      // (`isVisible` = passes OR in-use), so DISCONNECTING can hide a
      // row just as narrowing the filter can. Without reconciling here,
      // a server that stayed selected because it was connected keeps
      // its tick after it drops off the tree — and run-on-selected
      // would still reach it.
      this.applyFilterToSelection();
      this.emitter.fire(undefined);
    }));
    this.subscriptions.push(selection.onDidChange(() => {
      this.emitter.fire(undefined);
    }));
    // Filter change → auto-deselect hidden servers + refresh tree.
    this.subscriptions.push(filter.onDidChange(() => {
      this.applyFilterToSelection();
      this.emitter.fire(undefined);
    }));
    // A new `connected` event stamps the timestamp; refresh so the Recent
    // Connections row resorts and ServerNode tooltips re-render with the
    // updated "last connected" line.
    this.subscriptions.push(connectionHistory.onDidChange(() => {
      this.emitter.fire(undefined);
    }));
    this.subscriptions.push(passwordHistory.onDidChange(() => {
      this.emitter.fire(undefined);
    }));
    // Initial reconcile: both `filter` and `selection` hydrate from their
    // own mementos independently, so a previous session could leave us
    // with selection entries that don't pass the loaded filter (operator
    // saw them in the tree last time because they were connected — but
    // connections are gone after a window restart). Without this, those
    // stale selections persist invisibly and Connect Selected would
    // resurrect hidden servers.
    this.applyFilterToSelection();
  }

  /** True when the operator has engaged with this server at all in this
   *  session — connected, connecting, or in an error state. Used to keep
   *  in-use servers visible even when the active filter would otherwise
   *  hide them: the operator's mental model is "I'm working with this
   *  server, don't make it disappear because I narrowed env=…". Only
   *  fully-idle servers are hidden by filter. */
  private isInUse(name: string): boolean {
    const state = this.registry.get(name)?.state ?? 'idle';
    return state !== 'idle';
  }

  private isVisible(s: ServerConfig): boolean {
    return this.filter.passes(s) || this.isInUse(s.name);
  }

  /**
   * Drop checkbox selection for any server the operator can no longer
   * see. The predicate is `isVisible`, NOT `filter.passes` — an in-use
   * server stays rendered when a filter would otherwise hide it, so
   * unticking it would silently clear a checkbox on a row sitting right
   * there. The hazard this guards against is an INVISIBLE selection
   * (Connect Selected reaching machines that aren't on screen), and a
   * visible row doesn't have it.
   */
  private applyFilterToSelection(): void {
    if (!this.filter.isActive()) return;
    for (const name of selectionToDrop(
      this.selection.servers, this.config.servers, s => this.isVisible(s)
    )) {
      this.selection.setServer(name, false);
    }
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  /**
   * Mirror a checkbox click onto the rest of a shift/ctrl multi-row
   * highlight. VSCode reports only the row whose checkbox was physically
   * clicked in `onDidChangeCheckboxState` — highlighted rows do NOT get
   * the click natively. When the clicked row is itself part of the
   * highlight, the operator's intent is "apply to everything I
   * highlighted", so we synthesize the same state change for the other
   * highlighted server rows. Clicking a checkbox on a row *outside* the
   * highlight leaves the highlight alone (matches list UX elsewhere).
   */
  private expandToHighlight(
    treeView: vscode.TreeView<TreeNode>,
    items: ReadonlyArray<readonly [TreeNode, vscode.TreeItemCheckboxState]>
  ): ReadonlyArray<readonly [TreeNode, vscode.TreeItemCheckboxState]> {
    const clicked = items.find(([i]) => i.kind === 'server');
    if (!clicked || treeView.selection.length < 2) return items;
    const clickedName = (clicked[0] as ServerNode).server.name;
    const highlighted = treeView.selection.filter(
      (n): n is ServerNode => n.kind === 'server'
    );
    if (!highlighted.some(n => n.server.name === clickedName)) return items;
    const seen = new Set(
      items.filter(([i]) => i.kind === 'server')
        .map(([i]) => (i as ServerNode).server.name)
    );
    const extra: (readonly [TreeNode, vscode.TreeItemCheckboxState])[] = [];
    for (const n of highlighted) {
      if (!seen.has(n.server.name)) {
        seen.add(n.server.name);
        extra.push([n, clicked[1]] as const);
      }
    }
    return [...items, ...extra];
  }

  /** Wire onDidChangeCheckboxState from a TreeView into the selection state. */
  bindCheckbox(treeView: vscode.TreeView<TreeNode>): vscode.Disposable {
    return treeView.onDidChangeCheckboxState(ev => {
      const cap = this.config.settings.maxServersPerAction;
      let blocked = false;
      for (const [item, newState] of this.expandToHighlight(treeView, ev.items)) {
        if (item.kind === 'server') {
          const checked = newState === vscode.TreeItemCheckboxState.Checked;
          // Refuse when ticking would push the selection past the cap.
          // The user has to untick something (or raise the cap in config)
          // to proceed — there's no in-UI override by design.
          if (
            checked &&
            cap > 0 &&
            !this.selection.isServerSelected(item.server.name) &&
            this.selection.servers.length >= cap
          ) {
            blocked = true;
            continue;
          }
          this.selection.setServer(item.server.name, checked);
        } else if (item.kind === 'group') {
          // Toggling a group checkbox cascades to its members — but only
          // the ones the operator can actually SEE. A group of ten with
          // two passing the current filter renders as two rows; ticking
          // it used to select all ten, so a following Connect Selected /
          // run would reach eight machines that aren't on screen. Same
          // rule the synthetic "All servers" branch and the Select Group
          // command already apply.
          const checked = newState === vscode.TreeItemCheckboxState.Checked;
          const members = cascadeMembers(
            this.config.servers, item.group, s => this.isVisible(s)
          );
          if (checked && cap > 0) {
            // Compute the post-cascade selection size and refuse the
            // whole cascade if it would push past the cap.
            const cur = new Set(this.selection.servers);
            let projected = cur.size;
            for (const m of members) if (!cur.has(m.name)) projected++;
            if (projected > cap) {
              blocked = true;
              continue;
            }
          }
          for (const m of members) {
            this.selection.setServer(m.name, checked);
          }
        } else if (item.kind === 'filter-value') {
          // Toggling a filter-value checkbox flips that env/module in/out
          // of the active filter set — multi-select happens entirely in the
          // sidebar (no QuickPick popup).
          const next = newState === vscode.TreeItemCheckboxState.Checked;
          if (item.axis === 'env') {
            const cur = new Set(this.filter.selectedEnvs);
            if (next) cur.add(item.value); else cur.delete(item.value);
            this.filter.setEnvs([...cur]);
          } else if (item.axis === 'group') {
            const cur = new Set(this.filter.selectedGroups);
            if (next) cur.add(item.value); else cur.delete(item.value);
            this.filter.setGroups([...cur]);
          } else {
            const cur = new Set(this.filter.selectedModules);
            if (next) cur.add(item.value); else cur.delete(item.value);
            this.filter.setModules([...cur]);
          }
        }
      }
      if (blocked) {
        void vscode.window.showWarningMessage(
          `SSH Fleet: maxServersPerAction = ${cap} — untick a server first, ` +
          `or raise the cap in your config (settings.maxServersPerAction).`
        );
        // Re-render so the rejected check visually un-ticks itself
        // (VSCode optimistically renders the new check state from the event;
        // we have to fire the change to revert it).
        this.refresh();
      }
    });
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: TreeNode): TreeNode[] {
    if (!element) {
      const out: TreeNode[] = [];
      // All filter CONDITIONS live under one collapsible row: with env,
      // module, group, text, recent and clear each taking a line, the
      // server list used to start seven rows down. The summary rides on
      // the row itself, so a collapsed Filter still shows what's active.
      const summary = this.filter.summary();
      out.push(new FilterRootNode(
        'all', 'Filter', summary || '(none)',
        this.filter.isActive() ? 'filter-filled' : 'filter',
        // Starts expanded only when something is filtering: an active
        // filter is state the operator should be able to see and undo at
        // a glance. Idle, it stays out of the way. (VSCode remembers a
        // manual toggle afterwards — the node has a stable id.)
        { expandable: true, expanded: this.filter.isActive() }
      ));
      // Recent connections stays at top level — it's a shortcut list of
      // servers to reconnect to, not a filter condition, and burying it
      // would defeat the point of having it.
      out.push(...this.recentConnRow());

      // Visibility = passes the filter OR is in-use (connected / connecting /
      // error). Keeps actively-used servers from disappearing when the
      // operator narrows the filter mid-session — see `isInUse`.
      const visible = this.config.servers.filter(s => this.isVisible(s));
      const grouped = visible.filter(s => s.groups.length > 0);
      const ungrouped = visible.filter(s => s.groups.length === 0);

      // When NO server has explicit groups, wrap them all under a single
      // synthetic "All servers (N)" node — its cascade checkbox lets the
      // operator batch-select every server in one click. When some
      // servers are explicitly grouped, the ungrouped subset still
      // renders flat at root (no synthetic wrapper).
      if (grouped.length === 0 && ungrouped.length > 0) {
        const node = this.makeGroupNode(ALL_SERVERS_GROUP, ungrouped);
        out.push(node);
        return out;
      }

      for (const s of ungrouped) out.push(this.makeServerNode(s));
      const groups = this.groupServers(grouped);
      for (const [g, list] of groups.entries()) {
        out.push(this.makeGroupNode(g, list));
      }
      return out;
    }
    if (element.kind === 'group') {
      const visible = this.config.servers.filter(s => this.isVisible(s));
      // Synthetic "All servers" group → expand to every visible server
      // (none of which are explicitly grouped). Real groups → bucket as
      // before via `groupServers`.
      if (element.group === ALL_SERVERS_GROUP) {
        return visible.map(server => this.makeServerNode(server));
      }
      const list = this.groupServers(visible.filter(s => s.groups.length > 0)).get(element.group) ?? [];
      return list.map(server => this.makeServerNode(server, element.group));
    }
    if (element.kind === 'filter-root' && element.axis === 'all') {
      return this.filterRoots();
    }
    if (element.kind === 'filter-root' && element.axis === 'env') {
      const selected = new Set(this.filter.selectedEnvs);
      return ServerFilterState.availableEnvs(this.config.servers)
        .map(v => new FilterValueNode('env', v, selected.has(v)));
    }
    if (element.kind === 'filter-root' && element.axis === 'module') {
      const selected = new Set(this.filter.selectedModules);
      return ServerFilterState.availableModules(this.config.servers)
        .map(v => new FilterValueNode('module', v, selected.has(v)));
    }
    if (element.kind === 'filter-root' && element.axis === 'group') {
      const selected = new Set(this.filter.selectedGroups);
      return ServerFilterState.availableGroups(this.config.servers)
        .map(v => new FilterValueNode('group', v, selected.has(v)));
    }
    if (element.kind === 'filter-root' && element.axis === 'recent') {
      // Sort: pinned first (newest-pinned on top), then unpinned by ts desc.
      // This matches the dropdown design we'd discussed earlier — operators
      // see their "kept" combos at the top, recent activity below.
      const history = this.filter.getHistory();
      const pinned = history.filter(e => e.pinned).sort((a, b) => b.ts - a.ts);
      const recent = history.filter(e => !e.pinned).sort((a, b) => b.ts - a.ts);
      return [...pinned, ...recent].map(e =>
        new HistoryEntryNode(e.envs, e.mods, e.ts, !!e.pinned)
      );
    }
    if (element.kind === 'filter-root' && element.axis === 'recent-conn') {
      // Render recent entries with full ServerNode parity — same state
      // icon, badges, checkbox, right-click menu as the main list. The
      // whole point of Recent is to bypass the current filter (so the
      // operator can reconnect to a server they were just on, even after
      // narrowing env=DEV mid-session), so we do NOT call isVisible() here.
      const byName = new Map(this.config.servers.map(s => [s.name, s]));
      return this.connectionHistory.recent(10)
        .map(e => byName.get(e.name))
        .filter((s): s is ServerConfig => !!s)
        .map(s => this.makeServerNode(s));
    }
    return [];
  }

  /**
   * Top-level filter rows: Env (expandable), Module (expandable), Text
   * (click → input box), Clear (only when filter is active).
   */
  private filterRoots(): FilterRootNode[] {
    const envs = this.filter.selectedEnvs;
    const mods = this.filter.selectedModules;
    const text = this.filter.filterText;
    const rows: FilterRootNode[] = [];
    rows.push(new FilterRootNode(
      'env', 'Env', envs.length === 0 ? '(any)' : envs.join(', '),
      'globe', { expandable: true }
    ));
    rows.push(new FilterRootNode(
      'module', 'Module', mods.length === 0 ? '(any)' : mods.join(', '),
      'package', { expandable: true }
    ));
    // Groups double as a filter axis: with a big fleet the operator
    // usually wants to see one or two groups at a time, not every group
    // that exists. Empty selection = show everything, same as the other
    // axes, so this row costs nothing until it's used.
    const groups = this.filter.selectedGroups;
    if (ServerFilterState.availableGroups(this.config.servers).length > 0) {
      rows.push(new FilterRootNode(
        'group', 'Group', groups.length === 0 ? '(any)' : groups.join(', '),
        'folder', { expandable: true }
      ));
    }
    rows.push(new FilterRootNode(
      'text', 'Text', text || '(none)',
      'search', { expandable: false, commandId: 'ssh-fleet.filterByText' }
    ));
    const history = this.filter.getHistory();
    if (history.length > 0) {
      const pinnedCount = history.filter(e => e.pinned).length;
      const total = history.length;
      const desc = pinnedCount > 0
        ? `${total} (${pinnedCount} ★)`
        : `${total}`;
      rows.push(new FilterRootNode(
        'recent', 'Recent filters', desc,
        'history', { expandable: true }
      ));
    }
    if (this.filter.isActive()) {
      rows.push(new FilterRootNode(
        'clear', 'Clear filter', '',
        'close', { expandable: false, commandId: 'ssh-fleet.filterClear' }
      ));
    }
    return rows;
  }

  /** The "Recent connections" shortcut row, or nothing when there's no
   *  history for servers in the current config. */
  private recentConnRow(): FilterRootNode[] {
    const known = new Set(this.config.servers.map(s => s.name));
    const recentConns = this.connectionHistory.recent(10).filter(e => known.has(e.name));
    if (recentConns.length === 0) return [];
    return [new FilterRootNode(
      'recent-conn', 'Recent connections', `${recentConns.length}`,
      'debug-disconnect', { expandable: true }
    )];
  }

  /**
   * Bucket the given servers by their declared `groups`. Callers pass only
   * the subset they want grouped — typically servers with a non-empty
   * `groups:` array — so ungrouped servers can render flat at root level
   * without a synthetic wrapper.
   */
  private groupServers(servers: ServerConfig[]): Map<string, ServerConfig[]> {
    const map = new Map<string, ServerConfig[]>();
    for (const s of servers) {
      for (const g of s.groups) {
        const list = map.get(g) ?? [];
        list.push(s);
        map.set(g, list);
      }
    }
    // Operator-defined order (settings.groupOrder) first, rest alphabetical.
    const ordered = sortGroupNames([...map.keys()], this.config.settings.groupOrder);
    return new Map(ordered.map(g => [g, map.get(g)!]));
  }

  private makeGroupNode(group: string, members: readonly ServerConfig[]): GroupNode {
    let sel = 0;
    let conn = 0;
    for (const s of members) {
      if (this.selection.isServerSelected(s.name)) sel++;
      if (this.registry.get(s.name)?.state === 'connected') conn++;
    }
    const node = new GroupNode(group, members.length, sel, conn);
    node.checkboxState = checkboxStateForList(members, this.selection);
    return node;
  }

  private makeServerNode(server: ServerConfig, parentGroup?: string): ServerNode {
    const conn = this.registry.get(server.name);
    const state = conn?.state ?? 'idle';
    const err = conn?.errorMessage;
    const warn = warningLabelFor(server, this.config);
    const selected = this.selection.isServerSelected(server.name);
    const ts = this.connectionHistory.lastConnected(server.name);
    // Our own rotation record wins; the config's `last_password_update`
    // is the fallback for credentials rotated outside this workstation.
    const pwTs = this.passwordHistory.lastUpdated(credentialRefFor(server))
      ?? parseMetaPasswordDate(server.meta?.last_password_update);
    return new ServerNode(server, state, err, warn, selected, this.extensionUri, ts, pwTs, parentGroup);
  }

  dispose(): void {
    for (const s of this.subscriptions) {
      s.dispose();
    }
    this.emitter.dispose();
  }
}

/** All / none / partial → checkbox state for a group cascade. Partial is
 *  rendered as Checked so the next click toggles the whole group off
 *  (matching how VSCode tree groups behave for any tri-state cascade). */
function checkboxStateForList(
  list: readonly ServerConfig[],
  selection: SelectionState
): vscode.TreeItemCheckboxState {
  const all = list.every(s => selection.isServerSelected(s.name));
  const none = list.every(s => !selection.isServerSelected(s.name));
  if (all) return vscode.TreeItemCheckboxState.Checked;
  if (none) return vscode.TreeItemCheckboxState.Unchecked;
  return vscode.TreeItemCheckboxState.Checked;
}

function warningLabelFor(
  server: ServerConfig,
  config: AppConfig
): { label: string; color: string } | undefined {
  for (const p of config.safety.serverWarnPatterns) {
    if (globMatch(p.pattern, server.name) || globMatch(p.pattern, server.host)) {
      return { label: p.label, color: p.color };
    }
  }
  return undefined;
}
