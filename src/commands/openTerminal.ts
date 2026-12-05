import * as vscode from 'vscode';
import type { CommandContext } from './context.js';
import { pickServer } from './serverPicker.js';
import { connectWithRetry } from './connect.js';
import { SshPty } from '../ssh/pty.js';

export async function cmdOpenTerminal(ctx: CommandContext, arg: unknown): Promise<void> {
  const server = await pickServer(ctx.config.config, arg, 'Open Terminal for server');
  if (!server) {
    return;
  }

  if (!(await connectWithRetry(ctx, server))) {
    return;
  }
  const conn = ctx.registry.get(server.name);
  if (!conn) {
    return;
  }

  const pty = new SshPty({
    connection: conn,
    safety: ctx.config.config.safety,
    aliases: ctx.config.config.aliases,
    env: { ...ctx.config.config.env, ...server.env },
    recordHistory: (name, command) => {
      void ctx.history.record(name, command);
    }
  });

  // Every click spawns a fresh terminal. Multiple parallel shells to the
  // same host share the underlying persistent SSH connection (SFTP /
  // mirror / broadcast keep working), but each PTY is independent so an
  // operator can run `tail -f` in one and interactive work in another.
  // Terminal tab names get `#2`, `#3`, … suffixes so they're
  // distinguishable in VSCode's terminal picker.
  const existing = ctx.terminals.get(server.name) ?? [];
  const suffix = existing.length > 0 ? ` #${existing.length + 1}` : '';
  const terminal = vscode.window.createTerminal({
    name: `SSH: ${server.name}${suffix}`,
    pty,
    iconPath: new vscode.ThemeIcon('terminal-linux')
  });
  ctx.terminals.set(server.name, [...existing, terminal]);
  const existingPtys = ctx.ptys.get(server.name) ?? [];
  ctx.ptys.set(server.name, [...existingPtys, pty]);

  const closeSub = vscode.window.onDidCloseTerminal(closed => {
    if (closed === terminal) {
      // Remove just this terminal; keep siblings alive. Drop the map key
      // when the last terminal for this server closes to avoid an empty-
      // array orphan that would misreport length on the next Open.
      const list = ctx.terminals.get(server.name) ?? [];
      const remaining = list.filter(t => t !== terminal);
      if (remaining.length > 0) {
        ctx.terminals.set(server.name, remaining);
      } else {
        ctx.terminals.delete(server.name);
      }

      const ptyList = ctx.ptys.get(server.name) ?? [];
      const remainingPtys = ptyList.filter(p => p !== pty);
      if (remainingPtys.length > 0) {
        ctx.ptys.set(server.name, remainingPtys);
      } else {
        ctx.ptys.delete(server.name);
      }
      // Closing the Terminal just removes the shell channel; the connection
      // stays persistent. SFTP / FSP / mirror / broadcast all remain usable
      // on the same Client. Explicit "Disconnect" on the TreeView (or
      // "Disconnect All") tears the connection down.
      closeSub.dispose();
    }
  });

  terminal.show();
}
