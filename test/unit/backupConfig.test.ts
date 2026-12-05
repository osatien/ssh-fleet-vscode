import { describe, it, expect } from 'vitest';
import { appConfigSchema } from '../../src/config/schema.js';
import { normalizeRawConfig } from '../../src/config/compat.js';
import { wrapBackup, buildSftpBackupCommand } from '../../src/features/backup.js';

/**
 * `safety.autoBackup.backupDir` has NO default: an invented directory is
 * one the operator never chose and usually can't write. These pin the
 * three shapes that matter — config absent entirely, partially given,
 * and the contradictory "enabled without a directory".
 */
function parse(raw: unknown): ReturnType<typeof appConfigSchema.parse> {
  return appConfigSchema.parse(normalizeRawConfig(raw));
}

describe('autoBackup config — missing / partial safety block', () => {
  it('accepts a config with no safety block at all', () => {
    const cfg = parse({ servers: [] });
    expect(cfg.safety.autoBackup.enabled).toBe(false);
    expect(cfg.safety.autoBackup.backupDir).toBeUndefined();
    expect(cfg.safety.destCheck.enabled).toBe(true);
  });

  it('accepts safety with no autoBackup block', () => {
    const cfg = parse({ servers: [], safety: { serverWarnPatterns: [] } });
    expect(cfg.safety.autoBackup.enabled).toBe(false);
    expect(cfg.safety.autoBackup.backupDir).toBeUndefined();
  });

  it('accepts backupDir without enabling automatic backups', () => {
    const cfg = parse({ servers: [], safety: { autoBackup: { backupDir: '/var/tmp/bk' } } });
    expect(cfg.safety.autoBackup.enabled).toBe(false);
    expect(cfg.safety.autoBackup.backupDir).toBe('/var/tmp/bk');
  });

  it('REJECTS enabled: true without a backupDir', () => {
    expect(() => parse({ servers: [], safety: { autoBackup: { enabled: true } } }))
      .toThrow(/backupDir is not set/);
  });

  it('treats an empty-string backupDir as "not configured"', () => {
    // `backupDir: ""` in YAML reads as "I left this blank", not as a
    // path — same outcome as omitting the key.
    const cfg = parse({ servers: [], safety: { autoBackup: { backupDir: '' } } });
    expect(cfg.safety.autoBackup.backupDir).toBeUndefined();
  });

  it('REJECTS enabled: true with a blank backupDir', () => {
    expect(() => parse({ servers: [], safety: { autoBackup: { enabled: true, backupDir: '  ' } } }))
      .toThrow(/backupDir is not set/);
  });
});

describe('backup command builders with no backupDir', () => {
  const NO_DIR = { enabled: true, commands: ['rm', 'upload'] } as never;

  it('wrapBackup leaves the command untouched', () => {
    expect(wrapBackup('rm /tmp/x', NO_DIR)).toBe('rm /tmp/x');
  });

  it('buildSftpBackupCommand returns null instead of a broken command', () => {
    expect(buildSftpBackupCommand('/tmp/x', NO_DIR)).toBeNull();
  });
});
