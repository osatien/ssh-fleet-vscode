import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Guard for a failure mode that produces NO error anywhere: a menu
 * `when` clause that stops matching a row's `contextValue` simply makes
 * the item vanish from the context menu. Adding the `-in-group` suffix
 * to server rows did exactly that to Connect / Disconnect, because those
 * two used exact equality while every other server action used a prefix
 * regex.
 *
 * So: enumerate the contextValues ServerNode can actually produce, and
 * assert each server-scoped menu entry still matches the ones it is
 * meant to.
 */
const pkg = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8')
) as { contributes: { menus: Record<string, { command: string; when?: string }[]> } };

/** Every contextValue ServerNode assigns — see views/serverTreeItem.ts. */
const SERVER_CONTEXT_VALUES = [
  'server',
  'server-connected',
  'server-in-group',
  'server-connected-in-group'
] as const;

/** Evaluate the `viewItem` half of a when clause against one value. */
function matches(when: string, viewItem: string): boolean {
  const clause = when.split('&&').map(s => s.trim()).find(s => s.startsWith('viewItem'));
  if (!clause) return true;
  const re = clause.match(/^viewItem\s*=~\s*\/(.*)\/$/);
  if (re) return new RegExp(re[1]).test(viewItem);
  const eq = clause.match(/^viewItem\s*==\s*(\S+)$/);
  if (eq) return eq[1] === viewItem;
  throw new Error(`unrecognised when clause: ${clause}`);
}

const serverMenuItems = pkg.contributes.menus['view/item/context'].filter(
  m => m.when?.includes('ssh-fleet.servers') && m.when?.includes('viewItem')
    && SERVER_CONTEXT_VALUES.some(v => matches(m.when!, v))
);

describe('server-row context menus survive every ServerNode contextValue', () => {
  it('actions that apply to any server row match all four values', () => {
    // These are scoped "any server", so a grouped row must not lose them.
    const anyServer = [
      'ssh-fleet.openTerminal', 'ssh-fleet.browseRemote',
      'ssh-fleet.updateCredential', 'ssh-fleet.copyHost',
      'ssh-fleet.filterByServerMeta', 'ssh-fleet.addToGroup'
    ];
    for (const cmd of anyServer) {
      const item = serverMenuItems.find(m => m.command === cmd);
      expect(item, `${cmd} has no server-row menu entry`).toBeDefined();
      for (const v of SERVER_CONTEXT_VALUES) {
        expect(matches(item!.when!, v), `${cmd} does not match ${v}`).toBe(true);
      }
    }
  });

  it('Connect shows on idle rows whether or not they sit under a group', () => {
    const item = serverMenuItems.find(m => m.command === 'ssh-fleet.connect')!;
    expect(matches(item.when!, 'server')).toBe(true);
    expect(matches(item.when!, 'server-in-group')).toBe(true);
    // …and never on a connected row.
    expect(matches(item.when!, 'server-connected')).toBe(false);
    expect(matches(item.when!, 'server-connected-in-group')).toBe(false);
  });

  it('Disconnect shows on connected rows whether or not they sit under a group', () => {
    const item = serverMenuItems.find(m => m.command === 'ssh-fleet.disconnect')!;
    expect(matches(item.when!, 'server-connected')).toBe(true);
    expect(matches(item.when!, 'server-connected-in-group')).toBe(true);
    expect(matches(item.when!, 'server')).toBe(false);
  });

  it('the two Remove-from-group variants partition the rows exactly', () => {
    const ask = serverMenuItems.find(m => m.command === 'ssh-fleet.removeFromGroup')!;
    const direct = serverMenuItems.find(m => m.command === 'ssh-fleet.removeFromThisGroup')!;
    for (const v of SERVER_CONTEXT_VALUES) {
      const inGroup = v.endsWith('-in-group');
      // Exactly one of the two offers itself on any given row.
      expect(matches(ask.when!, v)).toBe(!inGroup);
      expect(matches(direct.when!, v)).toBe(inGroup);
    }
  });

  it('every command referenced by a menu entry is actually contributed', () => {
    const declared = new Set(
      (pkg as unknown as { contributes: { commands: { command: string }[] } })
        .contributes.commands.map(c => c.command)
    );
    for (const m of serverMenuItems) {
      expect(declared.has(m.command), `${m.command} is not in contributes.commands`).toBe(true);
    }
  });
});
