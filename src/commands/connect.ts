import * as vscode from 'vscode';
import { basename } from 'node:path';
import type { CommandContext } from './context.js';
import type { ServerConfig } from '../config/types.js';
import { extractServerName, pickServer } from './serverPicker.js';
import { enforceServerCap } from './helpers.js';
import { credentialRefFor } from '../state/passwordHistory.js';
import {
  convertToPasswordRef,
  setPlaintextPassword,
  stampPasswordUpdate
} from '../features/serverCredential.js';

const AUTH_FAIL_RE = /authentication methods failed|auth\s+(failed|rejected|denied)|password\s+rejected|access denied/i;
const PASSPHRASE_FAIL_RE = /passphrase|encrypted\s+OpenSSH\s+private\s+key/i;

/**
 * Wrap a connect-and-recover-from-bad-secret attempt.
 *
 * If ssh2 rejects auth, the most likely cause is a stale password / passphrase
 * in SecretStorage (user typed it wrong on first prompt and getOrPrompt
 * faithfully re-uses it forever). We surface that as an actionable error:
 * one click forgets the bad secret and re-prompts.
 */
export async function connectWithRetry(
  ctx: CommandContext,
  server: ServerConfig,
  attempt: number = 0
): Promise<boolean> {
  try {
    await ctx.registry.ensure(server);
    return true;
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    const ref = badSecretRef(server, msg);
    if (ref && attempt === 0) {
      const choice = await vscode.window.showErrorMessage(
        `SSH Fleet: ${server.name} rejected the credential.\n\n${msg}`,
        'Re-enter & retry',
        'Cancel'
      );
      if (choice === 'Re-enter & retry') {
        await ctx.secrets.delete(ref);
        // The connection object may be in 'error' state — drop it so a fresh
        // Client gets created with the new credential.
        ctx.registry.disconnect(server.name);
        return connectWithRetry(ctx, server, attempt + 1);
      }
      return false;
    }
    // Map well-known transport / auth failures to actionable buttons so
    // the operator's next click is one step toward fixing the cause
    // rather than a context-less "connect failed" toast.
    const action = await pickConnectErrorAction(msg);
    if (action) {
      const choice = await vscode.window.showErrorMessage(
        `SSH Fleet: ${server.name} — ${msg}`, action.label
      );
      if (choice === action.label) await action.run(ctx, server);
      return false;
    }
    void vscode.window.showErrorMessage(`SSH Fleet: connect failed — ${msg}`);
    return false;
  }
}

interface ConnectErrorAction {
  label: string;
  run: (ctx: CommandContext, server: ServerConfig) => Promise<void>;
}

function pickConnectErrorAction(msg: string): Promise<ConnectErrorAction | undefined> {
  // Permission denied (auth methods exhausted but not a stored-secret bug —
  // the credential rotation case is already handled above via badSecretRef)
  if (/permission denied|auth.*(failed|rejected)/i.test(msg)) {
    return Promise.resolve({
      label: 'Update Credential',
      run: async (_ctx, server) =>
        vscode.commands.executeCommand('ssh-fleet.updateCredential', { server: server.name }),
    });
  }
  // Host key changed / mismatched — operator may have rebuilt the box and
  // expects a new fingerprint; needs to delete the stored entry first.
  if (/host key.*(changed|mismatch|verification failed)/i.test(msg)) {
    return Promise.resolve({
      label: 'Manage Known Hosts',
      run: async () =>
        vscode.commands.executeCommand('ssh-fleet.manageKnownHosts'),
    });
  }
  // Network-layer issues — operator most likely needs to fix the host /
  // port in their config (typo, wrong env, VPN down, etc.).
  if (/connection refused|timed out|getaddrinfo|ENOTFOUND|EHOSTUNREACH|ECONNREFUSED/i.test(msg)) {
    return Promise.resolve({
      label: 'Open Config',
      run: async () =>
        vscode.commands.executeCommand('ssh-fleet.openConfig'),
    });
  }
  return Promise.resolve(undefined);
}

function badSecretRef(server: ServerConfig, errorMessage: string): string | undefined {
  if (server.auth.type === 'password' && AUTH_FAIL_RE.test(errorMessage)) {
    return server.auth.passwordRef;
  }
  if (server.auth.type === 'key' && PASSPHRASE_FAIL_RE.test(errorMessage)) {
    return server.auth.passphraseRef;
  }
  return undefined;
}

export async function cmdConnect(ctx: CommandContext, arg: unknown): Promise<void> {
  const server = await pickServer(ctx.config.config, arg, 'Connect to server');
  if (!server) {
    return;
  }
  // Success is visible via TreeView state-icon + status bar; failure path
  // surfaces its own warning/Re-enter-and-retry flow inside connectWithRetry.
  await connectWithRetry(ctx, server);
}

/** Copy the server's hostname to the clipboard. The TreeView right-click
 *  passes the server's TreeItem; we extract the name and look up the
 *  current host in the config (in case the operator changed `host:` after
 *  the tree was built). Uses a brief toast as feedback so the operator
 *  knows the copy landed. */
export async function cmdCopyHost(
  ctx: CommandContext,
  arg: unknown,
  multi?: unknown
): Promise<void> {
  // Shift/ctrl-highlighting several rows and hitting Copy Host should
  // copy all of them — one host per line, ready to paste into a ticket,
  // an ansible inventory or another tool's host list.
  const highlighted = Array.isArray(multi)
    ? multi.map(extractServerName).filter((n): n is string => !!n)
    : [];
  if (highlighted.length > 1) {
    const hosts = highlighted
      .map(n => ctx.config.config.servers.find(s => s.name === n)?.host)
      .filter((h): h is string => !!h);
    // Every highlighted row missing from the config means the tree is
    // stale (renamed or removed under it). Writing the empty join would
    // wipe whatever the operator had on the clipboard and still report
    // success, so say what happened instead.
    if (hosts.length === 0) {
      void vscode.window.showWarningMessage(
        'SSH Fleet: none of the highlighted servers are in the active config — nothing copied.'
      );
      return;
    }
    await vscode.env.clipboard.writeText(hosts.join('\n'));
    void vscode.window.setStatusBarMessage(`SSH Fleet: copied ${hosts.length} hosts`, 2000);
    return;
  }
  const server = await pickServer(ctx.config.config, arg, 'Copy host of which server?');
  if (!server) return;
  await vscode.env.clipboard.writeText(server.host);
  void vscode.window.setStatusBarMessage(`SSH Fleet: copied ${server.host}`, 2000);
}

/** Connect every server currently ticked in the TreeView, in parallel.
 *  Defensive: when a filter is active, drop selection entries that don't
 *  pass the filter — VSCode hides their checkbox rows but the Set still
 *  remembers them, and operators don't expect an action to reach into
 *  servers they can't see. */
export async function cmdConnectSelected(ctx: CommandContext): Promise<void> {
  const names = ctx.selection.servers;
  if (names.length === 0) {
    void vscode.window.showInformationMessage(
      'SSH Fleet: tick at least one server in the sidebar first.'
    );
    return;
  }
  const all = names
    .map(n => ctx.config.config.servers.find(s => s.name === n))
    .filter((s): s is ServerConfig => !!s);
  const targets = ctx.serverFilter.isActive()
    ? all.filter(s => ctx.serverFilter.passes(s))
    : all;
  if (targets.length === 0) {
    void vscode.window.showInformationMessage(
      'SSH Fleet: every ticked server is hidden by the active filter — clear the filter or tick a visible server.'
    );
    return;
  }
  if (!enforceServerCap(ctx, targets.length, 'Connect Selected')) return;
  const results = await Promise.all(targets.map(s => connectWithRetry(ctx, s)));
  const failed = results.filter(r => !r).length;
  if (failed > 0) {
    void vscode.window.showWarningMessage(
      `SSH Fleet: ${results.length - failed}/${results.length} connected; ${failed} failed (see output).`
    );
  }
  // Success path: silent — TreeView dots turn green, status bar updates.
}

/** Disconnect every server currently ticked. */
export function cmdDisconnectSelected(ctx: CommandContext): void {
  const names = ctx.selection.servers;
  if (names.length === 0) {
    void vscode.window.showInformationMessage(
      'SSH Fleet: tick at least one server in the sidebar first.'
    );
    return;
  }
  for (const name of names) {
    closeForServer(ctx, name);
  }
}

export function cmdDisconnect(ctx: CommandContext, arg: unknown): void {
  const fromArg = extractServerName(arg);
  if (fromArg) {
    closeForServer(ctx, fromArg);
    return;
  }
  const list = ctx.registry.list().map(c => c.server.name);
  if (list.length === 0) {
    void vscode.window.showInformationMessage('SSH Fleet: nothing connected.');
    return;
  }
  void vscode.window.showQuickPick(list, { title: 'Disconnect which server?' }).then(name => {
    if (name) {
      closeForServer(ctx, name);
    }
  });
}

export function cmdDisconnectAll(ctx: CommandContext): void {
  for (const conn of ctx.registry.list()) {
    closeForServer(ctx, conn.server.name);
  }
}

/**
 * Connect every configured server that's currently idle/error. Useful after
 * sleep-wake (where TCP keepalive killed all connections at once) or when
 * starting a session and you want everything online without per-server
 * clicks. Already-connected servers are left alone.
 */
export async function cmdReconnectAll(ctx: CommandContext): Promise<void> {
  const all = ctx.config.config.servers;
  // When a filter is active, "All" means "all currently in scope" — the
  // operator's mental model is the visible set, not the full config.
  // Without this, after narrowing the filter and disconnecting the visible
  // server, the viewsWelcome "Reconnect All" button would silently re-
  // establish the hidden servers' connections too.
  const inScope = ctx.serverFilter.isActive()
    ? all.filter(s => ctx.serverFilter.passes(s))
    : all;
  const targets = inScope.filter(s => {
    const live = ctx.registry.get(s.name);
    return !live || live.state === 'idle' || live.state === 'error';
  });
  if (targets.length === 0) {
    void vscode.window.showInformationMessage(
      `SSH Fleet: all ${all.length} server(s) already connected.`
    );
    return;
  }
  if (!enforceServerCap(ctx, targets.length, 'Reconnect All')) return;
  const results = await Promise.all(targets.map(s => connectWithRetry(ctx, s)));
  const ok = results.filter(r => r).length;
  const failed = results.length - ok;
  if (failed === 0) {
    void vscode.window.showInformationMessage(
      `SSH Fleet: reconnected ${ok}/${targets.length} server(s).`
    );
  } else {
    void vscode.window.showWarningMessage(
      `SSH Fleet: reconnected ${ok}/${targets.length}; ${failed} still failing.`
    );
  }
}

/**
 * Manual "the password rotated, here's the new one" entry point. Purges
 * the cached SecretStorage entry for the server's auth ref and prompts
 * for a new value, storing it back. Disconnects the server first so the
 * next connect picks up the new credential.
 */
/**
 * Rotate a server's credential, wherever that credential actually lives.
 *
 * Three storage shapes exist and the command used to serve only one of
 * them, leaving "edit the YAML by hand" as the answer for the rest:
 *  - keychain (`passwordRef`, or the `<name>-password` default connect
 *    derives when none is written) → prompt and re-store
 *  - plaintext `password:` in the config → offer to move it into the
 *    keychain, or rewrite it in the file if that's deliberate
 *  - agent / passphrase-less key → nothing here to rotate
 */
export async function cmdUpdateCredential(ctx: CommandContext, arg: unknown): Promise<void> {
  const server = await pickServer(ctx.config.config, arg, 'Update credential for…');
  if (!server) return;

  if (server.auth.type === 'agent') {
    void vscode.window.showInformationMessage(
      `SSH Fleet: ${server.name} uses agent auth — credentials live in your local ssh-agent, not in ssh-fleet.`
    );
    return;
  }
  if (server.auth.type === 'key' && !server.auth.passphraseRef) {
    void vscode.window.showInformationMessage(
      `SSH Fleet: ${server.name} uses key auth without a stored passphrase — nothing to update here.`
    );
    return;
  }

  // Plaintext in the YAML: the value the extension would rotate isn't in
  // the keychain at all, so ask where it should live from now on.
  if (server.auth.type === 'password' && server.auth.password) {
    await updatePlaintextCredential(ctx, server);
    return;
  }

  // `credentialRefFor` derives the same ref connect() uses — including
  // the `<name>-password` default — so the command no longer refuses a
  // server that connects perfectly well without an explicit ref.
  const ref = credentialRefFor(server);
  if (!ref) {
    void vscode.window.showWarningMessage(
      `SSH Fleet: ${server.name} keeps no credential in ssh-fleet, so there is nothing to update.`
    );
    return;
  }
  const label = server.auth.type === 'password'
    ? `Password for ${server.user}@${server.host}`
    : `Passphrase for ${server.auth.type === 'key' ? server.auth.keyPath ?? '(default key)' : ''}`;

  // Disconnect first so the next operation re-auths against the new value.
  closeForServer(ctx, server.name);
  // Purge the old, then prompt → store via getOrPrompt's existing flow.
  await ctx.secrets.delete(ref);
  const fresh = await ctx.secrets.getOrPrompt(ref, label);
  if (fresh) {
    void vscode.window.showInformationMessage(
      `SSH Fleet: credential updated for ${server.name}. Next connect will use the new value.`
    );
  } else {
    void vscode.window.showInformationMessage(
      `SSH Fleet: credential for ${server.name} cleared (cancelled).`
    );
  }
}

/**
 * The plaintext branch. Default action moves the secret into the OS
 * keychain (and takes it out of the file); the alternative keeps the
 * operator's chosen storage and just rewrites the value, stamping
 * `last_password_update` so the row can still show its age.
 */
async function updatePlaintextCredential(
  ctx: CommandContext,
  server: ServerConfig
): Promise<void> {
  const configPath = await ctx.workspace.resolveActiveConfig();
  if (!configPath) {
    void vscode.window.showErrorMessage('SSH Fleet: no active config file to update.');
    return;
  }
  const TO_KEYCHAIN = 'Move to keychain';
  const IN_FILE = 'Keep it in the config file';
  const choice = await vscode.window.showWarningMessage(
    `${server.name}'s password is stored in plain text in ${basename(configPath)}.`,
    {
      modal: true,
      detail:
        'Moving it to the OS keychain leaves only a reference in the file, ' +
        'so the config can be shared or committed safely.'
    },
    TO_KEYCHAIN,
    IN_FILE
  );
  if (!choice) return;

  const fresh = await vscode.window.showInputBox({
    prompt: `New password for ${server.user}@${server.host}`,
    password: true,
    ignoreFocusOut: true
  });
  if (!fresh) return;

  closeForServer(ctx, server.name);
  try {
    if (choice === TO_KEYCHAIN) {
      const ref = server.auth.type === 'password' && server.auth.passwordRef
        ? server.auth.passwordRef
        : `${server.name}-password`;
      await ctx.secrets.set(ref, fresh);
      await convertToPasswordRef(configPath, server.name, ref);
      await ctx.config.reload();
      void vscode.window.showInformationMessage(
        `SSH Fleet: ${server.name}'s password moved to the keychain as '${ref}'.`
      );
    } else {
      await setPlaintextPassword(configPath, server.name, fresh);
      // No keychain entry to date-stamp, so the age goes in the config —
      // the same field other tooling writes and the loader already reads.
      await stampPasswordUpdate(configPath, server.name);
      await ctx.config.reload();
      void vscode.window.showInformationMessage(
        `SSH Fleet: ${server.name}'s password updated in ${basename(configPath)}.`
      );
    }
  } catch (err) {
    void vscode.window.showErrorMessage(
      `SSH Fleet: could not update ${server.name} — ${(err as Error).message}`
    );
  }
}

function closeForServer(ctx: CommandContext, name: string): void {
  // Dispose EVERY terminal attached to this server — since 0.5.0 operators
  // can open multiple parallel shells against the same host. Snapshot the
  // list before disposing because each dispose triggers onDidCloseTerminal
  // which mutates the map back.
  const terms = ctx.terminals.get(name);
  if (terms) {
    for (const t of [...terms]) {
      t.dispose();
    }
    ctx.terminals.delete(name);
  }
  ctx.ptys.delete(name);
  ctx.registry.disconnect(name);
}
