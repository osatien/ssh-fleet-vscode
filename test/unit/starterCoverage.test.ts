import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { settingsSchema, taskSchema } from '../../src/config/schema.js';

/**
 * Guard: every user-facing config knob must have a worked example in the
 * starter template (resources/starter/default.yml) — that file is what
 * Setup Workspace hands to new users, and a setting without an example
 * there is effectively undiscoverable. Adding a field to the schema
 * without documenting it in the starter fails this test on purpose.
 */

const starter = fs.readFileSync(
  path.join(process.cwd(), 'resources', 'starter', 'default.yml'),
  'utf-8'
);

/** Present = appears as an active or commented example line — plain
 *  `key:`, list-item `- key:`, or commented `# key:` / `# - key:`. */
function documented(key: string): boolean {
  return new RegExp(`^\\s*(#\\s*)?(-\\s+)?${key}:`, 'm').test(starter);
}

describe('starter template documents every config field', () => {
  it('covers all settings.* keys', () => {
    const missing = Object.keys(settingsSchema.shape).filter(k => !documented(k));
    expect(missing, `settings keys missing an example in resources/starter/default.yml: ${missing.join(', ')}`).toEqual([]);
  });

  it('covers all task fields', () => {
    // .sourceType() unwraps the ZodEffects added by taskSchema's superRefine.
    const shape = taskSchema.sourceType().shape;
    const missing = Object.keys(shape).filter(k => !documented(k));
    expect(missing, `task fields missing an example in resources/starter/default.yml: ${missing.join(', ')}`).toEqual([]);
  });
});
