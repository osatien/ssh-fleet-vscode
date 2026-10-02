import { describe, it, expect } from 'vitest';
import { wrapBackup, buildSftpBackupCommand } from '../../src/features/backup.js';
import type { AutoBackupConfig } from '../../src/config/types.js';

const ENABLED: AutoBackupConfig = {
  enabled: true,
  backupDir: '/opt/backup',
  commands: ['rm', 'mv', 'cp', '>', 'sed']
};
const DISABLED: AutoBackupConfig = { enabled: false, backupDir: '/opt/backup', commands: [] };

describe('wrapBackup — passthrough cases', () => {
  it('returns original when disabled', () => {
    expect(wrapBackup('rm /tmp/foo', DISABLED)).toBe('rm /tmp/foo');
  });

  it('returns original on empty input', () => {
    expect(wrapBackup('', ENABLED)).toBe('');
    expect(wrapBackup('   ', ENABLED)).toBe('   ');
  });

  it('returns original for non-modifying commands', () => {
    expect(wrapBackup('ls -la', ENABLED)).toBe('ls -la');
    expect(wrapBackup('cat foo', ENABLED)).toBe('cat foo');
  });

  it('returns original when target is inside backup_dir', () => {
    expect(wrapBackup('rm /opt/backup/old.txt', ENABLED)).toBe('rm /opt/backup/old.txt');
    expect(wrapBackup('rm /opt/backup/sub/x', ENABLED)).toBe('rm /opt/backup/sub/x');
  });

  it('returns original when target is /dev/null', () => {
    expect(wrapBackup('echo > /dev/null', ENABLED)).toBe('echo > /dev/null');
  });
});

/** Fixed stamp so assertions can pin exact names — the builders take it
 *  as a parameter precisely so one operation stamps every server alike. */
const TS = '20260801T000000Z';

describe('mirror-path layout', () => {
  it('absolute file mirrors under backupDir with timestamp suffix', () => {
    const r = wrapBackup('rm /tmp/foo', ENABLED, TS);
    expect(r).toContain('mkdir -p /opt/backup/tmp');
    expect(r).toContain('cp -a /tmp/foo /opt/backup/tmp/foo.20260801T000000Z');
  });

  it('root-level file mirrors directly under backupDir', () => {
    const r = wrapBackup('rm /foo', ENABLED, TS);
    expect(r).toContain('mkdir -p /opt/backup ');
    expect(r).toContain('cp -a /foo /opt/backup/foo.20260801T000000Z');
  });

  it('directory target (trailing slash) mirrors as a directory copy', () => {
    const r = wrapBackup('rm -rf /opt/app/logs/', ENABLED, TS);
    expect(r).toContain('mkdir -p /opt/backup/opt/app');
    expect(r).toContain('cp -a /opt/app/logs/ /opt/backup/opt/app/logs.20260801T000000Z');
  });

  it('relative target resolves against remote $(pwd) at run time', () => {
    const r = wrapBackup('cd /opt/app && rm foo.txt', ENABLED, TS);
    expect(r).toMatch(/^cd \/opt\/app\s*&&\s*if /);
    expect(r).toContain('mkdir -p /opt/backup"$(pwd)"');
    expect(r).toContain('cp -a foo.txt /opt/backup"$(pwd)"/foo.txt.20260801T000000Z');
  });

  it('relative target in a subdir mirrors the subdir too', () => {
    const r = wrapBackup('rm sub/foo.txt', ENABLED, TS);
    expect(r).toContain('mkdir -p /opt/backup"$(pwd)"/sub');
    expect(r).toContain('cp -a sub/foo.txt /opt/backup"$(pwd)"/sub/foo.txt.20260801T000000Z');
  });

  it('each of several targets gets its own mirror mkdir', () => {
    const r = wrapBackup('rm /etc/a.conf /var/b.conf', ENABLED, TS);
    expect(r).toContain('mkdir -p /opt/backup/etc');
    expect(r).toContain('mkdir -p /opt/backup/var');
    expect(r).toContain('cp -a /etc/a.conf /opt/backup/etc/a.conf.20260801T000000Z');
    expect(r).toContain('cp -a /var/b.conf /opt/backup/var/b.conf.20260801T000000Z');
  });

  it('sftp upload backup mirrors and quotes paths with spaces', () => {
    const r = buildSftpBackupCommand('/opt/my app/f.yml', {
      enabled: true, backupDir: '/opt/backup', commands: ['upload']
    }, TS);
    expect(r).toContain(`mkdir -p '/opt/backup/opt/my app'`);
    // Whole destination inside one pair of quotes — possible now that the
    // stamp is a local literal rather than a `$(date)` that had to sit
    // outside the quoting to be expanded by the remote shell.
    expect(r).toContain(`cp -a '/opt/my app/f.yml' '/opt/backup/opt/my app/f.yml.20260801T000000Z'`);
  });

  it('redirect overwrite mirrors the redirect target', () => {
    const r = wrapBackup('echo hi > /opt/app/out.log', ENABLED, TS);
    expect(r).toContain('mkdir -p /opt/backup/opt/app');
    expect(r).toContain('cp -a /opt/app/out.log /opt/backup/opt/app/out.log.20260801T000000Z');
  });
});

describe('wrapBackup — rm', () => {
  it('wraps rm <path> with cp -a backup', () => {
    const result = wrapBackup('rm /tmp/foo', ENABLED);
    expect(result).toContain('cp -a /tmp/foo');
    expect(result).toContain('mkdir -p /opt/backup');
    expect(result).toContain('rm /tmp/foo');
    expect(result).toContain("if ");
    expect(result).toContain('then');
    expect(result).toContain('exit 1');
  });

  it('handles multiple rm targets', () => {
    const result = wrapBackup('rm /tmp/a /tmp/b', ENABLED);
    expect(result).toContain('cp -a /tmp/a');
    expect(result).toContain('cp -a /tmp/b');
  });

  it('skips wildcard targets with a warning', () => {
    const result = wrapBackup('rm /tmp/*.log', ENABLED);
    expect(result).toContain('[WARN]');
    expect(result).toMatch(/wildcard|unresolvable/);
    expect(result).toContain('rm /tmp/*.log');
  });

  it('preserves sudo prefix', () => {
    const result = wrapBackup('sudo rm /tmp/x', ENABLED);
    expect(result).toContain('sudo cp -a /tmp/x');
    expect(result).toContain('sudo mkdir -p');
  });
});

describe('wrapBackup — mv / cp', () => {
  it('mv backups source (first non-flag arg)', () => {
    const result = wrapBackup('mv /tmp/a /tmp/b', ENABLED);
    expect(result).toContain('cp -a /tmp/a');
    // /tmp/b is destination, not source — should not be backed up
    const cpaCount = (result.match(/cp -a/g) ?? []).length;
    expect(cpaCount).toBe(1);
  });

  it('cp backups destination (last non-flag arg)', () => {
    const result = wrapBackup('cp /src/a /src/b /dst/', ENABLED);
    expect(result).toContain('cp -a /dst/');
  });

  it('cp with single src+dst backs up dst', () => {
    const result = wrapBackup('cp /src/a /dst/file', ENABLED);
    expect(result).toContain('cp -a /dst/file');
  });
});

describe('wrapBackup — sed', () => {
  it('wraps sed -i with file backup', () => {
    const result = wrapBackup('sed -i s/a/b/ /etc/foo.conf', ENABLED);
    expect(result).toContain('cp -a /etc/foo.conf');
  });

  it('does not wrap sed without -i', () => {
    expect(wrapBackup('sed s/a/b/ /etc/foo.conf', ENABLED)).toBe('sed s/a/b/ /etc/foo.conf');
  });
});

describe('wrapBackup — redirect overwrite', () => {
  it('wraps echo > /etc/file', () => {
    const result = wrapBackup('echo hello > /etc/foo', ENABLED);
    expect(result).toContain('cp -a /etc/foo');
    expect(result).toContain('mkdir -p /opt/backup');
  });

  it('does not wrap >> append', () => {
    expect(wrapBackup('echo hi >> /var/log/app', ENABLED)).toBe('echo hi >> /var/log/app');
  });

  it('does not wrap stderr redirect 2>', () => {
    expect(wrapBackup('cmd 2>/tmp/err', ENABLED)).toBe('cmd 2>/tmp/err');
  });

  it('does not wrap fd redirect &>', () => {
    expect(wrapBackup('cmd &>/tmp/log', ENABLED)).toBe('cmd &>/tmp/log');
  });
});

describe('wrapBackup — cd && prefix', () => {
  it('preserves cd prefix in wrapped output', () => {
    const result = wrapBackup('cd /tmp && rm foo', ENABLED);
    expect(result.startsWith('cd /tmp &&')).toBe(true);
    expect(result).toContain('cp -a foo');
  });
});

describe('wrapBackup — selective commands', () => {
  it('does not wrap commands not in cfg.commands', () => {
    const cfg: AutoBackupConfig = { enabled: true, backupDir: '/opt/backup', commands: ['rm'] };
    expect(wrapBackup('mv a b', cfg)).toBe('mv a b'); // mv not in commands
    const wrapped = wrapBackup('rm a', cfg);
    expect(wrapped).toContain('cp -a a');
  });
});

describe('shell-quoting aware target extraction', () => {
  it('keeps a quoted path with spaces in one piece', () => {
    const r = wrapBackup(`rm -f '/opt/my app/test copy.sh'`, ENABLED, TS);
    // One backup of the real path — not two of split fragments.
    expect((r.match(/cp -a/g) ?? []).length).toBe(1);
    expect(r).toContain(`cp -a '/opt/my app/test copy.sh' '/opt/backup/opt/my app/test copy.sh.${TS}'`);
  });

  it('handles double quotes and backslash-escaped spaces', () => {
    expect(wrapBackup(`rm "/opt/a b/c.txt"`, ENABLED, TS)).toContain(`cp -a '/opt/a b/c.txt'`);
    expect(wrapBackup('rm /opt/a\\ b/c.txt', ENABLED, TS)).toContain(`cp -a '/opt/a b/c.txt'`);
  });

  it('captures a quoted redirect target whole', () => {
    const r = wrapBackup(`echo hi > '/var/log/my app.log'`, ENABLED, TS);
    expect(r).toContain(`cp -a '/var/log/my app.log'`);
  });

  it('does not abort the command when the target does not exist', () => {
    // `rm` of a file that exists on only some servers must still run on
    // the rest — a missing file is not a backup failure.
    const r = wrapBackup('rm /tmp/maybe-missing', ENABLED, TS);
    expect(r).toContain('[ ! -e /tmp/maybe-missing ] ||');
  });

  it('only claims "[backup]" when a copy actually happened', () => {
    // `A || B && C` parses as `(A || B) && C`; the inner braces keep the
    // echo attached to the copy.
    const r = wrapBackup('rm /tmp/x', ENABLED, TS);
    expect(r).toContain('|| { cp -a /tmp/x');
  });
});

describe('targets the wrapper cannot resolve', () => {
  it("parses ANSI-C quoting ($'…') into the real path", () => {
    // bash resolves `$'…'` escapes before the command runs; treating the
    // `$` as an ordinary character produced a target that matches nothing,
    // so the backup silently no-opped while the rm still deleted the file.
    const r = wrapBackup(`rm $'/tmp/a\\tb.txt'`, ENABLED, TS);
    // The backup copies the RESOLVED path (real tab), while the `then`
    // branch still runs the operator's original text verbatim.
    expect(r).toContain(`cp -a '/tmp/a\tb.txt'`);
    expect(r).toContain(`rm $'/tmp/a\\tb.txt'`);
  });

  it("handles $' with an escaped quote inside", () => {
    const r = wrapBackup(String.raw`rm $'/tmp/it\'s here'`, ENABLED, TS);
    expect(r).toContain(`cp -a '/tmp/it'\\''s here'`);
  });

  it('SKIPS and warns for an unexpanded variable rather than pretending', () => {
    const r = wrapBackup('rm $TARGET', ENABLED, TS);
    expect(r).toContain('[WARN]');
    expect(r).toContain('rm $TARGET');
    expect(r).not.toContain('cp -a');
  });

  it('SKIPS and warns for command substitution', () => {
    const r = wrapBackup('rm $(cat /tmp/list)', ENABLED, TS);
    expect(r).toContain('[WARN]');
    // The `$(cat` fragment is never handed to cp — only a resolvable
    // token could be, and the operator is told the backup was partial.
    expect(r).not.toContain('cp -a $');
  });

  it('shares one stamp across every target of a single command', () => {
    // Two targets, one command → one operation → one identifier.
    const r = wrapBackup('rm /etc/a.conf /var/b.conf', ENABLED, TS);
    expect((r.match(new RegExp(TS, 'g')) ?? []).length).toBe(2);
  });
});
