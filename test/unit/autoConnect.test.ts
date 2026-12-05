import { describe, it, expect } from 'vitest';
import { gateAutoConnect } from '../../src/features/autoConnect.js';
import type { ServerConfig } from '../../src/config/types.js';
import type { ConnectionRegistry } from '../../src/ssh/connection.js';

function server(name: string): ServerConfig {
  return { name, host: name, port: 22, user: 'u', auth: { type: 'agent' }, groups: [] };
}

/** Registry stub: the given names report 'connected', everything else 'idle'. */
function registryWith(connected: string[]): ConnectionRegistry {
  return {
    get: (name: string) =>
      connected.includes(name) ? { state: 'connected' } : { state: 'idle' }
  } as unknown as ConnectionRegistry;
}

const A = server('a');
const B = server('b');
const C = server('c');

describe('gateAutoConnect', () => {
  it('passes through untouched when everything is connected (any mode)', async () => {
    const reg = registryWith(['a', 'b']);
    for (const mode of ['confirm', 'always', 'never'] as const) {
      expect(await gateAutoConnect([A, B], reg, mode)).toEqual([A, B]);
    }
  });

  it("mode 'always' keeps the legacy silent auto-connect", async () => {
    expect(await gateAutoConnect([A, B, C], registryWith(['a']), 'always')).toEqual([A, B, C]);
  });

  it("mode 'never' drops disconnected servers", async () => {
    expect(await gateAutoConnect([A, B, C], registryWith(['b']), 'never')).toEqual([B]);
  });

  it("mode 'never' can return an empty list", async () => {
    expect(await gateAutoConnect([A, B], registryWith([]), 'never')).toEqual([]);
  });

  it("mode 'confirm' resolves to cancel when the modal is dismissed", async () => {
    // The vscode mock's showWarningMessage resolves undefined (dismissed)
    // — the gate must treat that as a hard cancel, not a pass-through.
    expect(await gateAutoConnect([A, B], registryWith(['a']), 'confirm')).toBeUndefined();
  });
});
