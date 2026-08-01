import * as crypto from 'node:crypto';

/**
 * Timestamps that end up in REMOTE file names.
 *
 * Two rules, both learned the hard way:
 *
 * 1. **Generated locally, once per operation.** A backup or download
 *    that fans out to twenty servers must produce ONE identifier, so
 *    `ls` / `find` can answer "everything from that change" across the
 *    fleet. Letting each server stamp its own (`$(date)` in the remote
 *    shell) gave twenty near-but-not-equal names, and a host with a
 *    skewed clock produced one that sorted in the wrong place entirely.
 *    It also depended on `date +%3N`, a GNU coreutils extension that
 *    BusyBox and macOS write out literally — `file.2026-…-%3NZ`.
 *
 * 2. **UTC, marked with `Z`.** Operator and servers routinely sit in
 *    different zones (an EDT workstation driving CT hosts), so there is
 *    no single "local" time that is right for both — and a bare local
 *    stamp silently invites reading it as the wrong zone. UTC is also
 *    immune to DST: during the autumn fall-back hour a local-time name
 *    repeats itself, which means two different moments collide on one
 *    filename and sort out of order.
 *
 * Server-local reading isn't lost: `ls -lc` / `stat -c %z` still render
 * the backup's creation time in the server's own zone.
 */

/**
 * `20260801T160518Z` — ISO 8601 **basic** format (the separator-less
 * variant the standard defines alongside the extended one). Chosen over
 * `2026-08-01T16-05-18Z` purely for length: appended to a filename that
 * already has a name and an extension, the punctuation added noise
 * without adding information. Still sorts lexicographically, still says
 * UTC via the `Z`.
 *
 * Second precision: callers that fan out share one stamp explicitly
 * (pass it in), so servers never disagree. The residual case — the same
 * operator re-running the same destructive command against the same
 * path inside one second — would reuse a backup name; the window is a
 * single second of double-submission, and every such command has to be
 * re-typed or re-confirmed first.
 */
export function utcStamp(now: Date = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/**
 * Suffix for a temporary remote path (`…/_ssh-fleet_<token>_name`).
 * Time alone is not enough: two windows driving the same server, or two
 * actions started in the same millisecond, would derive the same name —
 * and staging flows `rm -rf` their directory before use, so a collision
 * silently destroys the other operation's files. The random half makes
 * that impossible; the time half keeps the names sortable and lets a
 * human tell when a leftover was created.
 */
export function stagingToken(now: Date = new Date()): string {
  return `${utcStamp(now)}_${crypto.randomBytes(4).toString('hex')}`;
}
