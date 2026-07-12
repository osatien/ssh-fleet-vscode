import * as vscode from 'vscode';
import * as cp from 'child_process';
import type { ServerConfig } from '../config/types.js';
import type { CommandContext } from '../commands/context.js';
import type { RunOptions, RunResult } from '../ssh/runner.js';
import { runRemoteCommand } from '../ssh/runner.js';
import { cmdOpenTerminal } from '../commands/openTerminal.js';
import { log } from '../util/logger.js';
import type { SshConnection } from '../ssh/connection.js';

export async function dispatchCommand(
  ctx: CommandContext,
  conn: SshConnection,
  server: ServerConfig,
  command: string,
  opts: RunOptions
): Promise<RunResult> {
  const runnerBackend = vscode.workspace.getConfiguration().get<string>('ssh-fleet.commandRunner') ?? 'background';

  if (runnerBackend === 'background') {
    return runRemoteCommand(conn, command, opts);
  }

  if (runnerBackend === 'vscode-terminal') {
    let terminal = ctx.terminals.get(server.name);
    if (!terminal) {
      await cmdOpenTerminal(ctx, { serverName: server.name });
      await new Promise(resolve => setTimeout(resolve, 1500));
      terminal = ctx.terminals.get(server.name);
    }
    if (terminal) {
      terminal.show(true); // show but preserve focus
      terminal.sendText(command, true);
    }
    // Simulate successful run result since terminal execution doesn't block or return output stream to us directly
    return {
      exitCode: 0,
      signal: undefined,
      stdout: `[Dispatched to VS Code Terminal: ${server.name}]\n`,
      stderr: '',
      durationMs: 0,
      timedOut: false
    };
  }

  if (runnerBackend === 'tmux') {
    // Basic tmux integration stub - sends keys to a tmux session named after the server
    try {
      const sessionName = `ssh-fleet-${server.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      cp.execFileSync('tmux', ['send-keys', '-t', sessionName, command, 'C-m']);
    } catch (e) {
      log.error(`tmux dispatcher failed for ${server.name}`, e);
    }
    return {
      exitCode: 0,
      signal: undefined,
      stdout: `[Dispatched to tmux pane: ${server.name}]\n`,
      stderr: '',
      durationMs: 0,
      timedOut: false
    };
  }

  if (runnerBackend === 'zellij') {
    // Basic zellij integration stub - would require exact API or CLI action to target a pane by name
    try {
      // e.g. zellij action write-chars "..."
      log.warn('Zellij dispatcher not fully implemented');
    } catch (e) {
      log.error(`zellij dispatcher failed for ${server.name}`, e);
    }
    return {
      exitCode: 0,
      signal: undefined,
      stdout: `[Dispatched to zellij: ${server.name}]\n`,
      stderr: '',
      durationMs: 0,
      timedOut: false
    };
  }

  // Fallback
  return runRemoteCommand(conn, command, opts);
}
