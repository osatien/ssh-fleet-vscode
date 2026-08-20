import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { deepExpand } from '../../src/config/loader.js';

/**
 * `$VAR` in a config means two completely different things depending on
 * the field: "substitute this workstation's value" for ordinary config,
 * and "the remote shell's variable, leave it alone" for anything that
 * gets executed on the server. Getting this wrong is silent — the command
 * still runs, just with the wrong values — so the split is pinned here.
 */

const ORIGINAL = { ...process.env };

beforeEach(() => {
  process.env.HOME = '/Users/local';
  process.env.SSH_PASSWORD = 'from-env';
  process.env.IG_BASE = '/opt/local-base';
});
afterEach(() => {
  process.env = { ...ORIGINAL };
});

describe('config values expand against the local environment', () => {
  it('expands both the braced and bare forms', () => {
    expect(deepExpand({ user: '${HOME}', key: '$HOME' }))
      .toEqual({ user: '/Users/local', key: '/Users/local' });
  });

  it('leaves an unset variable as written, rather than emptying it', () => {
    // Blanking it would turn `keyPath: $NOT_SET/id` into `/id` — a path
    // that exists often enough to fail confusingly.
    expect(deepExpand({ keyPath: '$NOT_SET/id' })).toEqual({ keyPath: '$NOT_SET/id' });
  });

  it('reaches values nested in objects and arrays', () => {
    expect(deepExpand({ servers: [{ auth: { password: '${SSH_PASSWORD}' } }] }))
      .toEqual({ servers: [{ auth: { password: 'from-env' } }] });
  });

  it('leaves non-strings alone', () => {
    expect(deepExpand({ port: 22, on: true, none: null }))
      .toEqual({ port: 22, on: true, none: null });
  });
});

describe('remote shell code is left for the remote shell', () => {
  it('does not touch a task command', () => {
    // `$HOME` here is the SERVER's home. Expanding it would run the
    // command against this workstation's path on every host.
    expect(deepExpand({ tasks: [{ command: 'ls $HOME' }] }))
      .toEqual({ tasks: [{ command: 'ls $HOME' }] });
  });

  it('does not touch task args', () => {
    expect(deepExpand({ tasks: [{ args: '--base $IG_BASE' }] }))
      .toEqual({ tasks: [{ args: '--base $IG_BASE' }] });
  });

  it('preserves a shell script fragment verbatim, variables and all', () => {
    // The shape real inventory/diff one-liners take: locally-unset names
    // survived by accident before, but anything the workstation happens
    // to export did not.
    const cmd = 'RD=; for p in $IG_BASE; do [ -d "$p" ] && RD="$p"; done; echo "$RD"';
    expect(deepExpand({ tasks: [{ command: cmd }] })).toEqual({ tasks: [{ command: cmd }] });
  });

  it('applies to a task file, where tasks sit at the root', () => {
    // Task files list tasks directly; the main config nests them under
    // `tasks:`. Both must be recognised as the same field.
    expect(deepExpand([{ command: 'echo $HOME' }])).toEqual([{ command: 'echo $HOME' }]);
  });

  it('does not touch aliases, which expand into remote commands', () => {
    expect(deepExpand({ aliases: { home: 'ls $HOME' } }))
      .toEqual({ aliases: { home: 'ls $HOME' } });
  });

  it('does not touch settings.lsCommand', () => {
    expect(deepExpand({ settings: { lsCommand: 'ls -ltr $HOME' } }))
      .toEqual({ settings: { lsCommand: 'ls -ltr $HOME' } });
  });

  it('still expands a task env value — the deliberate way to inject a local value', () => {
    expect(deepExpand({ tasks: [{ command: 'echo $TOKEN', env: { TOKEN: '${SSH_PASSWORD}' } }] }))
      .toEqual({ tasks: [{ command: 'echo $TOKEN', env: { TOKEN: 'from-env' } }] });
  });

  it('still expands a task src, which is a local file path', () => {
    expect(deepExpand({ tasks: [{ src: '${HOME}/payloads/check.sh' }] }))
      .toEqual({ tasks: [{ src: '/Users/local/payloads/check.sh' }] });
  });

  it('does not exempt a field just because its name contains "command"', () => {
    // safety.autoBackup.commands is a list of verbs to match, not code.
    expect(deepExpand({ safety: { autoBackup: { commands: ['$HOME'] } } }))
      .toEqual({ safety: { autoBackup: { commands: ['/Users/local'] } } });
  });
});
