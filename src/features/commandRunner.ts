import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import type { ServerConfig } from '../config/types.js';
import type { CommandContext } from '../commands/context.js';
import type { RunOptions, RunResult } from '../ssh/runner.js';
import { envInitScript } from './aliases.js';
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

  const envMap = { ...ctx.config.config.env, ...server.env };
  const envPrefix = envInitScript(envMap);
  const commandWithEnv = envPrefix ? `${envPrefix}; ${command}` : command;

  if (runnerBackend === 'background') {
    return runRemoteCommand(conn, commandWithEnv, opts);
  }

  if (runnerBackend === 'vscode-terminal') {
    let terms = ctx.terminals.get(server.name);
    let terminal = terms && terms.length > 0 ? terms[terms.length - 1] : undefined;
    if (!terminal) {
      await cmdOpenTerminal(ctx, { serverName: server.name });
      await new Promise(resolve => setTimeout(resolve, 1500));
      terms = ctx.terminals.get(server.name);
      terminal = terms && terms.length > 0 ? terms[terms.length - 1] : undefined;
    }
    const ptys = ctx.ptys.get(server.name);
    const pty = ptys && ptys.length > 0 ? ptys[ptys.length - 1] : undefined;
    if (!terminal || !pty) {
      return {
        exitCode: 1,
        signal: undefined,
        stdout: '',
        stderr: '[ERROR] Failed to obtain interactive terminal/pty.\n',
        durationMs: 0,
        timedOut: false
      };
    }

    const markerHex = crypto.randomBytes(4).toString('hex');
    const marker = `__SSH_FLEET_DONE__${markerHex}__`;

    const showEcho = server.showInitialCommand ?? ctx.config.config.settings.showInitialCommand ?? true;
    let echoStripped = showEcho;
    let startMarkerOutput = '';
    let wrappedCommand: string;

    if (!showEcho) {
      const startMarkerHex = crypto.randomBytes(4).toString('hex');
      startMarkerOutput = `__SSH_FLEET_START__${startMarkerHex}__`;
      wrappedCommand = ` echo "__SSH_FLEET"'_START__${startMarkerHex}__'; ${commandWithEnv}; echo "__SSH_FLEET"'_DONE__${markerHex}__'$?`;
    } else {
      wrappedCommand = ` ${commandWithEnv}; echo "__SSH_FLEET"'_DONE__${markerHex}__'$?`;
    }

    const start = Date.now();
    let exitCode: number | null = null;
    let timedOut = false;
    let accumulator = '';

    const sub = pty.onDidWrite(chunk => {
      if (exitCode !== null) return; // Already finished
      accumulator += chunk;
      
      let chunkToEmit = chunk;
      if (!echoStripped) {
        const markerIndex = accumulator.indexOf(startMarkerOutput);
        if (markerIndex !== -1) {
          echoStripped = true;
          let afterStart = accumulator.slice(markerIndex + startMarkerOutput.length);
          if (afterStart.startsWith('\r\n')) {
            afterStart = afterStart.slice(2);
          } else if (afterStart.startsWith('\n') || afterStart.startsWith('\r')) {
            afterStart = afterStart.slice(1);
          }
          chunkToEmit = afterStart;
        } else {
          chunkToEmit = '';
        }
      }

      if (!chunkToEmit) {
        // Evaluate marker even if we don't emit, just in case
        const markerIndex = accumulator.indexOf(marker);
        if (markerIndex !== -1) {
          const afterMarker = accumulator.slice(markerIndex + marker.length);
          const codeMatch = afterMarker.match(/^(\d+)/);
          if (codeMatch) exitCode = parseInt(codeMatch[1], 10);
        }
        return;
      }
      
      const markerIndex = accumulator.indexOf(marker);
      if (markerIndex !== -1) {
        const afterMarker = accumulator.slice(markerIndex + marker.length);
        const codeMatch = afterMarker.match(/^(\d+)/);
        if (codeMatch) {
          exitCode = parseInt(codeMatch[1], 10);
        }
        
        const cleanChunk = chunkToEmit.replace(accumulator.slice(markerIndex), '').replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
        if (cleanChunk && opts.onStdout) opts.onStdout(cleanChunk);
      } else {
        const cleanChunk = chunkToEmit.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
        if (cleanChunk && opts.onStdout) opts.onStdout(cleanChunk);
      }
    });

    terminal.show(true); // show but preserve focus
    terminal.sendText(wrappedCommand, true);

    const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 0;
    while (exitCode === null && !timedOut) {
      if (timeoutMs > 0 && Date.now() - start > timeoutMs) {
        timedOut = true;
        break;
      }
      await new Promise(r => setTimeout(r, 100));
    }

    sub.dispose();

    return {
      exitCode: exitCode ?? 0,
      signal: undefined,
      stdout: '',
      stderr: '',
      durationMs: Date.now() - start,
      timedOut
    };
  }

  if (runnerBackend === 'tmux') {
    const sessionName = `ssh-fleet-${server.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const tmpFile = path.join(os.tmpdir(), `ssh-fleet-tmux-${server.name}-${crypto.randomBytes(4).toString('hex')}.log`);
    const markerHex = crypto.randomBytes(4).toString('hex');
    const marker = `__SSH_FLEET_DONE__${markerHex}__`;
    
    const showEcho = server.showInitialCommand ?? ctx.config.config.settings.showInitialCommand ?? true;
    let echoStripped = showEcho;
    let startMarkerOutput = '';
    let wrappedCommand: string;

    if (!showEcho) {
      const startMarkerHex = crypto.randomBytes(4).toString('hex');
      startMarkerOutput = `__SSH_FLEET_START__${startMarkerHex}__`;
      wrappedCommand = ` echo "__SSH_FLEET"'_START__${startMarkerHex}__'; ${commandWithEnv}; echo "__SSH_FLEET"'_DONE__${markerHex}__'$?`;
    } else {
      wrappedCommand = ` ${commandWithEnv}; echo "__SSH_FLEET"'_DONE__${markerHex}__'$?`;
    }

    const start = Date.now();
    let exitCode: number | null = null;
    let timedOut = false;

    try {
      // Ensure the tmux session exists
      try {
        cp.execFileSync('tmux', ['has-session', '-t', sessionName], { stdio: 'ignore' });
      } catch (e) {
        cp.execFileSync('tmux', ['new-session', '-d', '-s', sessionName]);
      }

      // 1. Clear any existing pipe, then pipe to our tmpFile
      cp.execFileSync('tmux', ['pipe-pane', '-t', sessionName]);
      cp.execFileSync('tmux', ['pipe-pane', '-o', '-t', sessionName, `cat > ${tmpFile}`]);

      // 2. Send the command
      cp.execFileSync('tmux', ['send-keys', '-t', sessionName, wrappedCommand, 'C-m']);

      // 3. Poll the tmpFile
      let pos = 0;
      let accumulator = '';
      const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 0;

      while (true) {
        if (timeoutMs > 0 && Date.now() - start > timeoutMs) {
          timedOut = true;
          break;
        }

        if (fs.existsSync(tmpFile)) {
          const stat = fs.statSync(tmpFile);
          if (stat.size > pos) {
            const buffer = Buffer.alloc(stat.size - pos);
            const fd = fs.openSync(tmpFile, 'r');
            fs.readSync(fd, buffer, 0, buffer.length, pos);
            fs.closeSync(fd);

            pos = stat.size;
            const chunk = buffer.toString('utf8');
            accumulator += chunk;

            let chunkToEmit = chunk;
            if (!echoStripped) {
              const markerIndex = accumulator.indexOf(startMarkerOutput);
              if (markerIndex !== -1) {
                echoStripped = true;
                let afterStart = accumulator.slice(markerIndex + startMarkerOutput.length);
                if (afterStart.startsWith('\r\n')) {
                  afterStart = afterStart.slice(2);
                } else if (afterStart.startsWith('\n') || afterStart.startsWith('\r')) {
                  afterStart = afterStart.slice(1);
                }
                chunkToEmit = afterStart;
              } else {
                chunkToEmit = '';
              }
            }

            if (!chunkToEmit) {
              // Evaluate marker even if we don't emit
              const markerIndex = accumulator.indexOf(marker);
              if (markerIndex !== -1) {
                const afterMarker = accumulator.slice(markerIndex + marker.length);
                const codeMatch = afterMarker.match(/^(\d+)/);
                if (codeMatch) exitCode = parseInt(codeMatch[1], 10);
                break;
              }
              continue; // Jump out of the IF but keep polling
            }

            const markerIndex = accumulator.indexOf(marker);
            if (markerIndex !== -1) {
              const afterMarker = accumulator.slice(markerIndex + marker.length);
              const codeMatch = afterMarker.match(/^(\d+)/);
              if (codeMatch) {
                exitCode = parseInt(codeMatch[1], 10);
              }
              
              const cleanChunk = chunkToEmit.replace(accumulator.slice(markerIndex), '').replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
              if (cleanChunk && opts.onStdout) opts.onStdout(cleanChunk);
              break;
            } else {
              const cleanChunk = chunkToEmit.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
              if (cleanChunk && opts.onStdout) opts.onStdout(cleanChunk);
            }
          }
        }
        await new Promise(r => setTimeout(r, 100)); // poll every 100ms
      }
    } catch (e) {
      const msg = (e as Error).message;
      log.error(`tmux dispatcher failed for ${server.name}`, e);
      if (opts.onStderr) opts.onStderr(`[TMUX ERROR] ${msg}\n`);
    } finally {
      // Cleanup pipe and temp file
      try { cp.execFileSync('tmux', ['pipe-pane', '-t', sessionName]); } catch (e) { /* ignore */ }
      if (fs.existsSync(tmpFile)) {
        try { fs.unlinkSync(tmpFile); } catch (e) { /* ignore */ }
      }
    }

    return {
      exitCode: exitCode ?? 0,
      signal: undefined,
      stdout: '',
      stderr: '',
      durationMs: Date.now() - start,
      timedOut
    };
  }

  // Fallback
  return runRemoteCommand(conn, commandWithEnv, opts);
}
