# Changelog

All notable changes to this project. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

## [0.13.0] — 2026-09-14

### Added
- **Auto-backup now covers deleting a remote file from the file explorer.** Deletes are gated by `rm` in `autoBackup.commands` while editor saves stay gated by `upload`, and a delete always backs up rather than reusing the once-per-session copy a save would.
- **Copy Selected Hosts to Clipboard** is now on a server row's right-click menu, not only the view title and Command Palette.

### Changed
- **Task file selection is remembered per config.** Each `config/*.yml` keeps its own set of ticked `tasks/*.yml` files and its own "load this config's inline tasks" toggle, so switching configs swaps the task library along with the servers. An existing selection carries over to whichever config loads first; a config opened for the first time starts with nothing ticked.

### Fixed
- Turning auto-backup on mid-session now applies from the next editor save. A skipped backup was recorded as though it had run, so the file had to be reopened first.

## [0.12.0] — 2026-08-19

### Added
- **Flat server entries**: credential fields can sit directly on the entry (`password`, `passwordRef`, `cachePassword`) instead of inside an `auth:` block. Credential edits made from the UI keep whichever shape the entry already uses.
- **Plaintext passwords are moved into the OS keychain on load**, leaving a `passwordRef` behind. `settings.plaintextPasswords` chooses `migrate` (default), `warn` or `ignore`; `$VAR` references and `ENC(...)` markers are never touched.
- **Copy Selected Hosts to Clipboard**. Copy Host on a multi-row selection copies one host per line.

### Changed
- **Update Credential…** now works whatever the storage shape — keychain refs, servers without an explicit ref, and plaintext passwords, which it offers to move into the keychain or rewrite in place.
- **Auto-backup now covers saving a remote file from the editor**, once per editing session rather than on every save.
- `$VAR` / `${VAR}` are no longer expanded in task `command:` and `args:`, alias bodies, or `settings.lsCommand` — those run on the server, where the variable belongs. Use a task's `env:` block to pass a local value in.

### Fixed
- Credential age was missing for passwords stored without a prompt, such as when adding a server.

## [0.11.0] — 2026-08-02

### Added
- **Filter by group**: pick which groups to show and the server list narrows to their members. Selecting several groups shows the union; combined with the env/module/text filters it narrows further.
- Server rows show **when their stored credential was last set**, from the extension's own rotations or from a `last_password_update` field in the config. Servers that never cache a credential (OTP, plaintext password, agent) don't show the line.

### Changed
- All filter conditions now live under one collapsible **Filter** row, so the server list no longer starts seven rows down. The row carries the active filter summary while collapsed and opens itself whenever a filter is set. "Recent connections" stays at the top level.
- **Remove from Group** no longer asks which group when the answer is already clear — removing a server from the group node it's shown under, or from its only group, happens directly.
- Adding to a group now distinguishes "already in that group" from "that server isn't in the config file", which previously reported the same message.

### Fixed
- Connect and Disconnect were missing from the right-click menu for servers shown under a group.
- Ticking a group's checkbox no longer selects members hidden by the active filter, and a connected server no longer loses its tick when a filter is applied — its row is still on screen. A server that disconnects while filtered out now drops out of the selection with its row.
- The credential-age line no longer appears for servers whose password is never stored.

## [0.10.0] — 2026-08-02

### Added
- **Copy files and directories between servers**: right-click a path in the Console → **Advanced** → copy it from that server to every other ticked server, at the same path. Directories offer either an exact replica (files missing on the source are removed on the targets) or a copy-over that leaves extra files in place, and you choose whether the copies keep the source's timestamps.
- **Backup into the backup directory** as a menu action, for files and directories, on one server or all ticked ones — the same mirrored layout the automatic backups use.
- Backup menu entries for directories (previously files only).
- **Advanced submenu** in the Console context menu, grouping the lower-frequency actions by destination so the top level stays short.

### Changed
- Timestamps in file names are now UTC in compact ISO form (`20260801T160518Z`), generated once per operation so every server in one fan-out gets the same name. Previously each server stamped its own, which also produced a literal `%3N` on servers without GNU `date`.
- `safety.autoBackup.backupDir` has no default any more. Set it to a directory your SSH user can write; enabling automatic backup without it is now reported when the config loads, instead of silently pointing at `/opt/backup`.
- `settings.remoteTempDir` falls back to the SSH user's home directory when it can't be created on a server, instead of failing the operation.
- Locally packed folders no longer carry macOS `.DS_Store` / `._*` metadata onto Linux servers.
- Delete actions turn red on hover rather than standing out permanently; menu rows show a clearer hover highlight; long paths no longer stretch the menu across the screen.
- Dropping files onto the Console panel is no longer offered — the editor intercepts those drops. Use the **Servers** tree (also supports folders, with no size limit).

### Fixed
- A destructive command on a path containing spaces failed with a confusing "No such file or directory": the auto-backup wrapper split quoted paths on whitespace. It now understands shell quoting.
- A command targeting a file that exists on only some servers no longer aborts on the rest — a missing target is not a backup failure.
- Uploads from the panel now go through the auto-connect confirmation like every other batch action.
- Directory contents are backed up before an upload extracts over them.
- Downloads land under `<workdir>/download/` with the remote file's own modification time preserved.

## [0.9.0] — 2026-08-01

### Added
- Drag-and-drop upload: drop files onto the Console panel or the Servers tree to upload them to the ticked servers. A confirmation always names the target servers and the destination directory, and says so explicitly when the servers' current directory isn't established yet.
- Dropping folders onto the Servers tree packs them as `.tar.gz` locally, uploads, and optionally extracts them on each server (folders land as folders, contents keep their names).
- The 📎 file picker opens in `<workdir>/upload`, else `download`, else the workdir root.

### Changed
- Auto-backup now mirrors the original path — `/opt/app/config.yml` is backed up to `<backupDir>/opt/app/config.yml.<timestamp>` instead of a flat `<timestamp>_config.yml`, so same-named files from different directories no longer collide and the restore path is obvious.
- Delete actions moved to a fenced "⚠ Danger zone" at the bottom of the output context menu, with red styling and a pulsing menu border on hover.
- The ad-hoc unlock countdown is now an idle timeout — typing keeps it open instead of locking mid-command.
- A server that can't be prepared (unreachable, bad destination) no longer cancels an upload for the other servers in the batch.

### Fixed
- Uploads from the panel now go through the same auto-connect confirmation as every other batch action, instead of silently connecting to ticked-but-disconnected servers.
- Remote archive commands guard against directory names being parsed as `tar`/`zip` options.
- Downloads can no longer be written outside the mirror directory when a remote path contains `..` segments.

## [0.8.0] — 2026-07-31

### Added
- `settings.autoConnectOnRun` — a run that targets selected-but-disconnected servers now asks first (`confirm`, the new default), listing the servers it would auto-connect. `always` connects without asking; `never` skips disconnected servers.
- **Backup** context-menu item on remote file paths: copies the file in place with a `.bakYYYYMMDD` suffix (a same-day repeat gets `_HHMMSS` instead of overwriting). Single-server and all-selected variants.
- Dashed divider between each server's output section in multi-server runs.
- The starter config now documents every available setting and task field (guarded by a test), including `interpreter:` script-task examples.

### Fixed
- Console could go permanently blank after a very large single-command output (~10k+ lines) until the panel was reopened — the DOM trimmer could detach the block still receiving output, and the Clear button leaked the rendered-line counter.

## [0.7.0] — 2026-07-29

### Added
- Live counts: `✓selected/total · ⚡connected` next to the Servers view title and in the status bar; group rows show their own `✓n ⚡n` with a long-form hover tooltip.
- Adjustable group order — right-click a group → **Move Group Up / Down**. Persisted as `settings.groupOrder`; unlisted groups follow alphabetically.
- `settings.remoteTempDir` (default `/tmp`) — remote staging directory for script tasks and "Download as archive…", for fleets where `/tmp` is noexec or restricted. Created on demand.
- Script tasks accept `interpreter:` (e.g. `python3`) — the uploaded file is run through the interpreter, so no shebang or exec bit is needed.

### Changed
- Configs view defaults to collapsed, with the active config name shown next to its title.
- Failed-server lists in run/task/broadcast "Done" summaries are no longer truncated with "+N more" — every name is shown inline.
- Creating a group from a pasted list no longer auto-selects the members (the group checkbox is one click away).

### Fixed
- Group nodes now keep their expand/collapse state across membership changes and window reloads (stable tree-item identity).

## [0.6.0] — 2026-07-22

### Added
- Named server groups, managed from the UI: right-click servers → **Add to Group…** / **Remove from Group…**, or save the current checkbox selection as a group. Groups are written to the active config's `groups:` field, so each group is a tree node whose checkbox selects all members.
- **Create Group from Pasted Server List…** — matches clipboard lines/tokens against configured names and hosts (`user@host:port` shorthand included), previews matches, then writes the group and selects its members.
- **Select Group…** (palette or group right-click) replaces the selection with a group's members; filter-hidden members are skipped with a warning. **Delete Group…** dissolves a group without touching servers.
- Shift/Ctrl multi-select in the server tree — a checkbox click applies to every highlighted row, and right-click commands act on the whole highlight.

### Fixed
- **Add Server** wrote to `.vscode/ssh-fleet.yml`, a file the extension never reads — it now appends to the active config (creating `config/default.yml` if none exists).

## [0.5.0] — 2026-06-17

### Changed
- Server row terminal icon now opens a **new terminal on every click** instead of re-showing the existing one. Multiple parallel shells per host share the underlying SSH connection; tab names get `#2`, `#3`, … suffixes. Disconnecting a server disposes all its terminals.

## [0.4.0] — 2026-06-17

### Added
- All "Download" right-click outputs (single file, multi-server, archive) now land in `<workspace>/download/` with `<base>_<server>_<ts><ext>` filenames — multi-server downloads sit side-by-side in one folder, and the timestamp suffix means re-downloads never silently overwrite previous copies.
- Real progress bars for remote file open / download / archive download — `mirror.download` now streams via SFTP read stream + pipe, emits byte-level progress events, and shows `12.4 MB / 50.0 MB (24%)` instead of a frozen-looking click.

### Changed
- Removed the cloud-download inline icon from server rows (still reachable via command palette).
- `Open file in editor` (push/pull-tracked) is unchanged; only the "Download…" menu items relocated.

### Fixed
- Ad-hoc command history (↑↓ arrow recall + "Run from History") no longer pollutes with navigation clicks, breadcrumb cd's, `lsRemoteDir`, recursive cd suffixes, or task runs — only operator-typed input from the Ad-hoc input box is recorded.

## [0.3.0] — 2026-06-17

### Added
- **Recent Connections** filter row — lists the last 10 servers connected this workspace, sorted by recency. Same icons / checkbox / right-click menu as the main server list. Bypasses the active filter so you can reconnect to a recently-used server even when filtered to a narrower env/module.
- Server tooltip shows `last connected: 5min ago` when there's a recorded connection.

### Fixed
- `Copy All` now copies the full output buffer instead of just the visible portion. Manual selection (Cmd+C / Ctrl+C) of off-screen lines also works again.

## [0.2.0] — 2026-05-13

### Added
- **Filter history per config** — env + module combos auto-captured into a `Recent` row above the servers list. Click to re-apply; pin to keep across the 10-item cap.
- **Server tooltip shows `environment` and `module`** from `meta` (in addition to groups).
- **Right-click a server → "Filter by Environment & Module"** sets the filter to that server's metadata.
- **Connected / connecting / error servers stay visible** even when the active filter would hide them.

### Changed
- `Connect Selected` and `Reconnect All Disconnected` now respect the active filter — they no longer reach into hidden servers.
- The active config row in the Task Files list is hidden when the config declares no `tasks:` block.
- Filter history only captures env + module combinations (text filter no longer pollutes the list); empty selections are skipped.

### Fixed
- Selection ↔ filter reconcile at activation — fixes a stale-selection bug where `Connect Selected` would silently resurrect hidden servers after a window reload.

## [0.1.0] — 2026-05-05

Initial release.

- Multi-server SSH management with TreeView, parallel command broadcast, and aggregated output.
- Remote file editing — direct via `ssh-fleet://` URI scheme, or via local mirror with explicit push/pull.
- Tasks (command / upload / script) loaded from the active config and from `<workdir>/tasks/*.yml`.
- YAML-driven config with legacy compat layer for `username` / `key_file` / `password: ENC(...)` / snake_case fields.
- Auth: key, password, SSH agent, keyboard-interactive (2FA / OTP).
- Host-key trust-on-first-use; auto-reconnect with exponential backoff.
- Safety: glob-based warn patterns, auto-backup wrap for destructive commands, dest-check pre-flight.
- File-backed state at `<workdir>/.ssh-fleet-state.json` so selection / filter / bookmarks / schedule / command history survive user-profile resets.
- Optional `preventSleep` keeps the workstation awake while operating SSH Fleet (caffeinate / systemd-inhibit / `python.exe` ctypes script).
