import type { AutoBackupConfig } from '../config/types.js';
import * as path from 'node:path/posix';
import { utcStamp } from '../util/timestamp.js';

function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_./@:%+=,-]+$/.test(s)) {
    return s;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the shell command that backs up an existing remote file before
 * an SFTP write replaces it. Returns null when no backup should run
 * (autoBackup disabled, or 'upload' isn't in the commands list, or the
 * target is under the backup dir itself).
 *
 * The returned command is conditional: if dest doesn't exist on the
 * remote, the backup silently no-ops; if dest exists, it runs
 * `mkdir -p <mirror dir> && cp -a dest <backupDir><dest>.<ts>` (mirror
 * layout — see mirrorExprs). Run via runRemoteCommand and treat
 * non-zero exit as a fatal error — that matches `wrapBackup`'s "abort
 * on backup failure" rule for shell commands. Returns null → caller
 * proceeds straight to write.
 */
export function buildSftpBackupCommand(
  destPath: string,
  cfg: AutoBackupConfig,
  /** Shared per-operation UTC stamp — pass the SAME value for every
   *  server in one fan-out so the copies are named identically. */
  stamp: string = utcStamp(),
  /** Which `autoBackup.commands` verb gates this backup. Writing over an
   *  SFTP channel is an upload; removing a file through the file
   *  explorer is an `rm`, and an operator who listed only one of them
   *  meant only one of them. */
  verb: string = 'upload'
): string | null {
  // No backupDir configured → nothing to back up INTO. Schema refuses
  // `enabled: true` without one, so this is belt-and-braces.
  if (!cfg.enabled || !cfg.backupDir || !cfg.commands.includes(verb)) {
    return null;
  }
  const backupDir = cfg.backupDir.replace(/\/+$/, '');
  // Skip if dest IS the backup dir or under it — would loop on itself.
  const cleanDest = destPath.replace(/\/+$/, '');
  if (cleanDest === backupDir || cleanDest.startsWith(backupDir + '/')) {
    return null;
  }
  const destQ = shellQuote(destPath);
  const { mkdirDirExpr, bakExpr } = mirrorExprs(cleanDest, backupDir, stamp);
  return `if [ -e ${destQ} ]; then mkdir -p ${mkdirDirExpr} && cp -a ${destQ} ${bakExpr}; fi`;
}

/**
 * Command for an OPERATOR-REQUESTED backup of `targetPath` into
 * `backupDir`, using the same mirror layout as the automatic ones
 * (`<backupDir><original path>.<ts>`). Unlike `buildSftpBackupCommand`
 * this ignores `autoBackup.enabled` / `commands` — the operator asked
 * for it explicitly, so the automatic-safety-net switches don't apply.
 * `cp -a` covers files and directories alike.
 */
export function buildExplicitBackupCommand(
  targetPath: string,
  backupDir: string,
  stamp: string = utcStamp()
): string {
  const dir = backupDir.replace(/\/+$/, '');
  const clean = targetPath.replace(/\/+$/, '');
  const { mkdirDirExpr, bakExpr } = mirrorExprs(clean, dir, stamp);
  return `mkdir -p ${mkdirDirExpr} && cp -a ${shellQuote(clean)} ${bakExpr} && ` +
    `printf %s ${bakExpr}`;
}

/**
 * Split a command into shell words, honouring quotes and backslash
 * escapes, and returning each word with the quoting REMOVED.
 *
 * A plain `split(/\s+/)` tears `rm '/opt/my app/f.sh'` into `'/opt/my`
 * and `app/f.sh'` — two paths that don't exist. The backup step then
 * fails to copy them and, because a failed backup aborts the command,
 * the whole `rm` is refused with a baffling "No such file or directory".
 */
const ANSI_C_ESCAPES: Record<string, string> = {
  n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v',
  e: '\x1b', '\\': '\\', "'": "'", '"': '"'
};

export function tokenizeShell(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === quote) { quote = null; continue; }
      // Inside double quotes a backslash still escapes; inside single
      // quotes it is literal, matching POSIX shells.
      if (quote === '"' && c === '\\' && i + 1 < input.length) {
        cur += input[++i];
        continue;
      }
      cur += c;
      continue;
    }
    // ANSI-C quoting: `$'…'` is a single token whose backslash escapes
    // bash resolves BEFORE the command runs. Treating the `$` as an
    // ordinary character (and the quote as a plain one) produced a
    // target like `$/tmp/a\tb` that matches nothing on the remote — the
    // backup then silently no-ops while the real command still deletes
    // the real file.
    if (c === '$' && input[i + 1] === "'") {
      i++;
      started = true;
      for (i++; i < input.length && input[i] !== "'"; i++) {
        if (input[i] === '\\' && i + 1 < input.length) {
          const e = input[++i];
          cur += ANSI_C_ESCAPES[e] ?? e;
        } else {
          cur += input[i];
        }
      }
      continue;
    }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (c === '\\' && i + 1 < input.length) { cur += input[++i]; started = true; continue; }
    if (/\s/.test(c)) {
      if (started) { out.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

function hasGlob(target: string): boolean {
  return /[*?[]/.test(target);
}

/** A target still carrying shell expansion (`$VAR`, `$(cmd)`, backticks)
 *  after tokenising: only the remote shell knows what it resolves to, so
 *  we can neither back it up nor claim we did. Treated exactly like a
 *  wildcard — skip the backup and SAY SO, rather than emitting a test
 *  against a path that can never exist and quietly proceeding. */
function hasExpansion(target: string): boolean {
  return /[$`]/.test(target);
}


/**
 * Mirror-path backup layout: a backup of `/opt/app/config.yml` lands at
 * `<backupDir>/opt/app/config.yml.<ts>` — the backup tree shadows the
 * real tree, so same-named files from different directories can never
 * collide, and the restore path is self-evident from the backup's
 * location. Relative targets (wrapped shell commands can carry them)
 * resolve against the remote `$(pwd)` at RUN time — correct because the
 * backup snippet executes after any `cd /x && ` prefix of the wrapped
 * command. Returns the two shell expressions the call sites splice in:
 * the dir to `mkdir -p`, and the full backup destination.
 */
function mirrorExprs(
  target: string,
  backupDir: string,
  stamp: string
): { mkdirDirExpr: string; bakExpr: string } {
  const clean = target.replace(/\/+$/, '');
  if (clean.startsWith('/')) {
    const dir = path.dirname(clean);
    return {
      mkdirDirExpr: shellQuote(dir === '/' ? backupDir : backupDir + dir),
      bakExpr: shellQuote(`${backupDir}${clean}.${stamp}`)
    };
  }
  const dirQ = shellQuote(backupDir);
  const relDir = path.dirname(clean);
  return {
    mkdirDirExpr: `${dirQ}"$(pwd)"${relDir === '.' ? '' : shellQuote('/' + relDir)}`,
    bakExpr: `${dirQ}"$(pwd)"/${shellQuote(`${clean}.${stamp}`)}`
  };
}

/**
 * Wrap a destructive command with a best-effort backup.
 *
 * - rm/mv/cp/sed/redirect-overwrite get a `cp -a $TARGET <backupDir><target>.<ts>`
 *   prefix (mirror layout — see mirrorExprs)
 * - on backup failure the original command is aborted (else-branch returns non-zero)
 * - wildcard targets are skipped with a warning
 */
export function wrapBackup(
  command: string,
  cfg: AutoBackupConfig,
  stamp: string = utcStamp()
): string {
  if (!cfg.enabled || !cfg.backupDir || !command.trim()) {
    return command;
  }

  const stripped = command.trim();
  const cdMatch = stripped.match(/^(cd\s+\S+\s*&&\s*)/);
  const cdPrefix = cdMatch ? cdMatch[1] : '';
  const workCmd = cdMatch ? stripped.slice(cdPrefix.length) : stripped;

  let work = workCmd.trim();
  let hasSudo = false;
  if (work.startsWith('sudo ')) {
    hasSudo = true;
    work = work.slice(5).trim();
  }

  const parts = tokenizeShell(work);
  if (parts.length === 0 || !parts[0]) {
    return command;
  }
  const baseCmd = parts[0];
  const sudoPrefix = hasSudo ? 'sudo ' : '';
  const backupDir = cfg.backupDir.replace(/\/+$/, '');

  // Redirect overwrite: cmd > /path/file (skip 2>, &>, etc.)
  if (cfg.commands.includes('>')) {
    // Match a `>` that is *neither* `>>` (append) nor `2>` / `&>` (fd redirect).
    // The negative lookbehind excludes digits, `&`, and `>` itself; the
    // negative lookahead excludes a following `>`.
    // Quote-aware: `> '/var/log/my app.log'` must capture the whole
    // quoted path, not just up to the first space.
    const m = workCmd.match(/(?<![0-9&>])>(?!>)\s*('[^']*'|"[^"]*"|\S+)/);
    if (m && m[1]) {
      const target = tokenizeShell(m[1])[0] ?? m[1];
      if (target !== '/dev/null') {
        if (hasGlob(target) || hasExpansion(target)) {
          const why = hasGlob(target) ? 'wildcard' : 'shell expansion in';
          return `echo ${shellQuote(`[WARN] auto-backup skipped — ${why} target: ${target}`)}; ${command}`;
        }
        const cleanTarget = target.replace(/\/+$/, '');
        if (cleanTarget === backupDir || cleanTarget.startsWith(backupDir + '/')) {
          return command;
        }
        const { mkdirDirExpr, bakExpr } = mirrorExprs(target, backupDir, stamp);
        const targetQ = shellQuote(target);
        return (
          `${cdPrefix}` +
          `if ${sudoPrefix}mkdir -p ${mkdirDirExpr} && { [ ! -e ${targetQ} ] || ` +
          `{ ${sudoPrefix}cp -a ${targetQ} ${bakExpr} && echo ${shellQuote(`[backup] ${target} -> ${backupDir}`)}; }; }; then ` +
          `${workCmd}; ` +
          `else echo '[WARN] backup failed — command aborted'; exit 1; fi`
        );
      }
    }
  }

  if (!cfg.commands.includes(baseCmd)) {
    return command;
  }

  const targets: string[] = [];
  if (baseCmd === 'rm') {
    for (const p of parts.slice(1)) {
      if (!p.startsWith('-')) {
        targets.push(p);
      }
    }
  } else if (baseCmd === 'mv') {
    for (const p of parts.slice(1)) {
      if (!p.startsWith('-')) {
        targets.push(p);
        break;
      }
    }
  } else if (baseCmd === 'cp') {
    const nonFlag = parts.slice(1).filter(p => !p.startsWith('-'));
    if (nonFlag.length >= 2) {
      const last = nonFlag[nonFlag.length - 1];
      if (last) {
        targets.push(last);
      }
    }
  } else if (baseCmd === 'sed') {
    const hasInPlace = parts.slice(1).some(p => p === '-i' || p.startsWith('-i'));
    if (!hasInPlace) {
      return command;
    }
    let skipExpr = true;
    for (const p of parts.slice(1)) {
      if (p.startsWith('-')) {
        continue;
      }
      if (skipExpr) {
        skipExpr = false;
        continue;
      }
      targets.push(p);
    }
  } else {
    return command;
  }

  if (targets.length === 0) {
    return command;
  }

  const backupTargets: string[] = [];
  let sawGlob = false;
  for (const t of targets) {
    if (hasGlob(t) || hasExpansion(t)) {
      sawGlob = true;
      continue;
    }
    const clean = t.replace(/\/+$/, '');
    if (clean === backupDir || clean.startsWith(backupDir + '/')) {
      continue;
    }
    backupTargets.push(t);
  }

  if (backupTargets.length === 0) {
    if (sawGlob) {
      const first = targets.find(t => hasGlob(t) || hasExpansion(t)) ?? '';
      return `echo ${shellQuote(`[WARN] auto-backup skipped — unresolvable target: ${first}`)}; ${command}`;
    }
    return command;
  }

  // Each target gets its own mkdir — mirror dirs differ per target.
  const backupCmds = backupTargets.map(t => {
    const { mkdirDirExpr, bakExpr } = mirrorExprs(t, backupDir, stamp);
    // `[ ! -e t ] ||` — nothing there is not a backup failure. Without
    // this, deleting a file that exists on only some servers aborts the
    // command on the rest with a confusing "No such file or directory".
    // Inner braces matter: `A || B && C` is `(A || B) && C`, so without
    // them the "[backup] …" line prints even when nothing was copied.
    return `${sudoPrefix}mkdir -p ${mkdirDirExpr} && { [ ! -e ${shellQuote(t)} ] || ` +
      `{ ${sudoPrefix}cp -a ${shellQuote(t)} ${bakExpr} && echo ${shellQuote(`[backup] ${t} -> ${backupDir}`)}; }; }`;
  });

  const globWarn = sawGlob
    ? `echo '[WARN] auto-backup skipped for wildcard / shell-expansion targets'; `
    : '';

  return (
    `${cdPrefix}` +
    `if ${backupCmds.join(' && ')}; then ` +
    `${globWarn}${workCmd}; ` +
    `else echo '[WARN] backup failed — command aborted'; exit 1; fi`
  );
}
