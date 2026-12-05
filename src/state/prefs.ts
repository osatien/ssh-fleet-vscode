import * as vscode from 'vscode';
import { log } from '../util/logger.js';

const KEY = 'ssh-fleet.prefs.v1';

/** Bucket key used before any config has been resolved — no workdir yet,
 *  or a workdir whose `config/` holds no YAML. Matches the convention in
 *  `ServerFilterState` so both per-config stores read the same way. */
const NO_CONFIG_KEY = '__default';

/** One config's task-file selection. Both halves are per-config: which
 *  `tasks/*.yml` files are ticked, and whether that config's own inline
 *  `tasks:` block contributes. */
interface TaskFileSelection {
  /** Basenames under `<workdir>/tasks/` that are ticked. */
  files: string[];
  /** Whether the active config's own `tasks:` block loads. */
  includeConfigTasks: boolean;
}

interface PrefsPayload {
  hideTimestamps?: boolean;
  deselectAfterRun?: boolean;
  /** Legacy flat selection, shared by every config. Claimed by the first
   *  real config that becomes active and then removed — see `ensureMigrated`. */
  selectedTaskFiles?: string[];
  /** Legacy flat counterpart to `selectedTaskFiles`. */
  includeActiveConfigTasks?: boolean;
  /** Per-config selection, keyed by config basename (e.g. `default.yml`).
   *  Fields are optional because a bucket may record one half only. */
  taskFilesByConfig?: Record<string, Partial<TaskFileSelection>>;
}

/**
 * User-level UI preferences that persist across sessions in the workdir
 * state file. Distinct from `ssh-fleet.workspaceDir` (a single setting)
 * and from session state like SelectionState — these are toggles the user
 * wants remembered.
 *
 * Two of them — the task-file selection and the include-config-tasks
 * toggle — are stored **per active config** rather than globally. A
 * production config and a lab config rarely want the same task library
 * loaded, and before this the two fought over one shared list. The active
 * config name arrives via `setActiveConfigName`, which `ConfigStore`
 * calls at the start of every reload so the selection always resolves
 * against the config that is actually about to load.
 */
export class PrefsStore implements vscode.Disposable {
  private cache: PrefsPayload;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  /** Basename of the active config, or undefined before one resolves. */
  private activeConfigName: string | undefined;

  constructor(private readonly state: vscode.Memento) {
    this.cache = state.get<PrefsPayload>(KEY) ?? {};
  }

  get hideTimestamps(): boolean {
    return this.cache.hideTimestamps ?? false;
  }
  get deselectAfterRun(): boolean {
    return this.cache.deselectAfterRun ?? false;
  }

  // ─── Per-config task-file selection ───────────────────────────────

  /** The config whose task-file selection the getters below answer for. */
  get activeConfig(): string | undefined {
    return this.activeConfigName;
  }

  /**
   * Point the task-file getters at a different config. Called by
   * `ConfigStore.reload()` before it reads the selection, so a config
   * switch loads the incoming config's task files rather than the
   * outgoing one's.
   *
   * Deliberately does NOT fire `onDidChange`: the reload that follows
   * fires `ConfigStore.onDidChange`, which the Tasks tree already
   * re-renders on. Firing here as well would make `extension.ts` see a
   * changed selection key and request another reload — a loop.
   */
  setActiveConfigName(name: string | undefined): void {
    if (name === this.activeConfigName) return;
    this.activeConfigName = name;
    const key = this.currentKey();
    this.claimUnattributed(key);
    if (!this.cache.taskFilesByConfig?.[key]) {
      this.seedNewConfig(key);
    }
    log.info(
      `Prefs: task-file selection now scoped to '${key}' ` +
      `files=[${this.selectedTaskFiles.join(',')}] configTasks=${this.includeActiveConfigTasks}`
    );
  }

  private currentKey(): string {
    return this.activeConfigName ?? NO_CONFIG_KEY;
  }

  private bucket(): Partial<TaskFileSelection> | undefined {
    return this.cache.taskFilesByConfig?.[this.currentKey()];
  }

  /**
   * Starting selection for a config seen for the first time.
   *
   * Current policy: start with no task files ticked, and let the config's
   * own inline `tasks:` block load. A freshly picked config usually
   * describes a different fleet, so inheriting the previous config's task
   * files would surface tasks that may not apply to it — while its own
   * inline tasks are unambiguously meant for it.
   *
   * Never seeds the `__default` bucket. That bucket has to mean "the
   * operator ticked files before any config existed" and nothing else, or
   * `claimUnattributed` could not tell a real pending selection from an
   * empty placeholder and would discard the former.
   */
  private seedNewConfig(key: string): void {
    if (key === NO_CONFIG_KEY) return;
    const map = this.cache.taskFilesByConfig ?? {};
    map[key] = { files: [], includeConfigTasks: true };
    this.cache.taskFilesByConfig = map;
    void this.persist(false);
  }

  /**
   * Hand a selection that isn't attributed to any config over to the first
   * real config that becomes active.
   *
   * Two shapes can be unattributed: the legacy flat fields saved before
   * selections were per-config, and the `__default` bucket written when the
   * operator ticked files in a workdir that had no `config/*.yml` yet. The
   * `__default` bucket wins when both exist — it can only have been written
   * after the flat fields stopped being updated, so it is the later intent.
   *
   * Skipped while the key is itself `__default`: claiming it there would
   * strand the selection once an actual config resolves a moment later.
   */
  private claimUnattributed(key: string): void {
    if (key === NO_CONFIG_KEY) return;
    const map = this.cache.taskFilesByConfig ?? {};
    const placeholder = map[NO_CONFIG_KEY];
    const legacyFiles = this.cache.selectedTaskFiles;
    const legacyInclude = this.cache.includeActiveConfigTasks;
    const hasLegacy = legacyFiles !== undefined || legacyInclude !== undefined;
    if (!placeholder && !hasLegacy) return;

    if (!map[key]) {
      map[key] = placeholder
        ? { files: placeholder.files ?? [], includeConfigTasks: placeholder.includeConfigTasks ?? true }
        : { files: legacyFiles ? [...legacyFiles] : [], includeConfigTasks: legacyInclude ?? true };
    }
    delete map[NO_CONFIG_KEY];
    this.cache.taskFilesByConfig = map;
    delete this.cache.selectedTaskFiles;
    delete this.cache.includeActiveConfigTasks;
    log.info(`Prefs: attributed the pending task-file selection to '${key}'`);
    void this.persist(false);
  }

  /** Ticked task files for the active config. Empty means "no task files"
   *  — i.e. only the config's own inline tasks load. */
  get selectedTaskFiles(): string[] {
    const b = this.bucket();
    // No bucket yet only happens before a real config resolves; fall back
    // to any un-migrated flat value so the selection isn't briefly lost.
    if (!b) return this.cache.selectedTaskFiles ?? [];
    return b.files ?? [];
  }

  /** Whether the active config's own `tasks:` block contributes tasks. */
  get includeActiveConfigTasks(): boolean {
    const b = this.bucket();
    if (!b) return this.cache.includeActiveConfigTasks ?? true;
    return b.includeConfigTasks ?? true;
  }

  async setSelectedTaskFiles(files: string[]): Promise<void> {
    const next = [...new Set(files)].sort();
    const cur = this.selectedTaskFiles;
    if (cur.length === next.length && cur.every((v, i) => v === next[i])) return;
    this.writeBucket({ files: next });
    await this.persist();
  }

  async setIncludeActiveConfigTasks(v: boolean): Promise<void> {
    if (this.includeActiveConfigTasks === v) return;
    this.writeBucket({ includeConfigTasks: v });
    await this.persist();
  }

  /** Merge a partial selection into the active config's bucket. */
  private writeBucket(patch: Partial<TaskFileSelection>): void {
    const map = this.cache.taskFilesByConfig ?? {};
    const key = this.currentKey();
    map[key] = { ...(map[key] ?? {}), ...patch };
    this.cache.taskFilesByConfig = map;
  }

  // ─── Global toggles ───────────────────────────────────────────────

  async setHideTimestamps(v: boolean): Promise<void> {
    if (this.cache.hideTimestamps === v) return;
    this.cache.hideTimestamps = v;
    await this.persist();
  }
  async setDeselectAfterRun(v: boolean): Promise<void> {
    if (this.cache.deselectAfterRun === v) return;
    this.cache.deselectAfterRun = v;
    await this.persist();
  }

  /** `fire: false` persists without notifying — used by bookkeeping writes
   *  (migration, seeding a new config) that don't change what the operator
   *  sees and must not trigger a config reload. */
  private async persist(fire = true): Promise<void> {
    await this.state.update(KEY, this.cache);
    if (fire) this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
