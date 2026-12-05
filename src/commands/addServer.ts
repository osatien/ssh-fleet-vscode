import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import * as YAML from 'yaml';
import type { CommandContext } from './context.js';
import { parseServerShorthand } from '../config/compat.js';

export async function cmdAddServer(ctx: CommandContext): Promise<void> {
  const name = await vscode.window.showInputBox({
    prompt: 'Server name (used in TreeView)',
    placeHolder: 'web-01',
    ignoreFocusOut: true
  });
  if (!name) {
    return;
  }

  const hostInput = await vscode.window.showInputBox({
    prompt: 'Host (or user@host or user@host:port)',
    placeHolder: 'deploy@10.1.2.3',
    ignoreFocusOut: true
  });
  if (!hostInput) {
    return;
  }
  const { user: parsedUser, host, port } = parseServerShorthand(hostInput);

  const user = parsedUser ?? await vscode.window.showInputBox({
    prompt: 'Username',
    placeHolder: 'deploy',
    ignoreFocusOut: true
  });
  if (!user) {
    return;
  }

  const authType = await vscode.window.showQuickPick(['key', 'password', 'agent'], {
    title: 'Authentication type'
  });
  if (!authType) {
    return;
  }

  const groupsRaw = await vscode.window.showInputBox({
    prompt: 'Groups (comma-separated, optional)',
    placeHolder: 'prod, web'
  });
  const groups = groupsRaw ? groupsRaw.split(',').map(s => s.trim()).filter(Boolean) : [];

  const newEntry: Record<string, unknown> = { name, host, port, user, groups };

  if (authType === 'key') {
    const keyPath = await vscode.window.showInputBox({
      prompt: 'Path to private key',
      placeHolder: '~/.ssh/id_ed25519',
      ignoreFocusOut: true
    });
    if (!keyPath) {
      return;
    }
    newEntry.auth = { type: 'key', keyPath };
  } else if (authType === 'password') {
    const ref = `${name}-password`;
    const password = await vscode.window.showInputBox({
      prompt: `Password (will be stored in keychain as '${ref}')`,
      password: true,
      ignoreFocusOut: true
    });
    if (password === undefined) {
      return;
    }
    if (password) {
      await ctx.secrets.set(ref, password);
    }
    newEntry.auth = { type: 'password', passwordRef: ref };
  } else {
    newEntry.auth = { type: 'agent' };
  }

  const target = await appendToConfig(ctx, newEntry);
  await ctx.config.reload();
  void vscode.window.showInformationMessage(
    `SSH Fleet: added '${name}' to ${path.basename(target)}.`
  );
}

/**
 * Append the server entry to the ACTIVE config file — the one the loader
 * actually reads (`<workdir>/config/<active>.yml`). When no config file
 * exists yet, create `config/default.yml`, which `resolveActiveConfig`
 * picks up by convention. Returns the path written to.
 */
async function appendToConfig(
  ctx: CommandContext,
  entry: Record<string, unknown>
): Promise<string> {
  const dir = ctx.workspace.configDir();
  if (!dir) {
    throw new Error('No SSH Fleet workspace set — run "SSH Fleet: Setup Workspace" first.');
  }
  let target = await ctx.workspace.resolveActiveConfig();
  if (!target) {
    await ctx.workspace.ensureLayout();
    target = path.join(dir, 'default.yml');
  }
  let text = '';
  try {
    text = await fs.readFile(target, 'utf-8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  const doc = text
    ? YAML.parseDocument(text)
    : new YAML.Document({ servers: [] });
  // Covers both a missing `servers:` key and a present-but-null one
  // (`servers:` with no entries parses to null, not an empty seq).
  let seq = doc.get('servers');
  if (!YAML.isSeq(seq)) {
    seq = new YAML.YAMLSeq();
    doc.set('servers', seq);
  }
  (seq as YAML.YAMLSeq).add(doc.createNode(entry));
  await fs.writeFile(target, doc.toString({ lineWidth: 0 }), 'utf-8');
  return target;
}
