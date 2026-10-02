import * as vscode from 'vscode';
import type { ServerConfig } from '../config/types.js';
import type { ConnectionRegistry } from '../ssh/connection.js';

export type AutoConnectMode = 'confirm' | 'always' | 'never';

/**
 * Gate for every batch run path (ad-hoc broadcast, palette Run Command,
 * tasks): decides what to do about selected servers that are NOT yet
 * connected. Running used to silently `registry.ensure()` (auto-connect)
 * every ticked server — risky, because the checkbox selection persists
 * across sessions, so a long-forgotten tick could get a command executed
 * on a machine the operator never meant to touch today.
 *
 * Returns the servers the run may proceed on, or undefined if the
 * operator cancelled outright:
 * - all targets connected → pass through untouched (no prompt, any mode)
 * - mode 'always'         → pass through untouched (legacy behavior)
 * - mode 'never'          → connected subset only (may be empty)
 * - mode 'confirm' (def.) → modal listing the disconnected servers;
 *                           operator picks connect-all / connected-only /
 *                           cancel.
 */
export async function gateAutoConnect(
  servers: readonly ServerConfig[],
  registry: ConnectionRegistry,
  mode: AutoConnectMode
): Promise<ServerConfig[] | undefined> {
  const isConnected = (s: ServerConfig): boolean =>
    registry.get(s.name)?.state === 'connected';
  const disconnected = servers.filter(s => !isConnected(s));
  if (disconnected.length === 0 || mode === 'always') {
    return [...servers];
  }
  const connected = servers.filter(isConnected);
  if (mode === 'never') {
    return connected;
  }
  const buttons = connected.length > 0
    ? ['Connect & Run', `Connected Only (${connected.length})`]
    : ['Connect & Run'];
  const choice = await vscode.window.showWarningMessage(
    `Auto-connect ${disconnected.length} server(s) to run this?`,
    {
      modal: true,
      detail:
        `These selected servers are not connected yet:\n\n` +
        disconnected.map(s => s.name).join(', ') +
        `\n\nTo stop this prompt, set settings.autoConnectOnRun to ` +
        `'always' (connect without asking) or 'never' (skip disconnected servers).`
    },
    ...buttons
  );
  if (!choice) return undefined;
  return choice === 'Connect & Run' ? [...servers] : connected;
}
