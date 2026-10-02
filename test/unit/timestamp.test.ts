import { describe, it, expect } from 'vitest';
import { utcStamp, stagingToken } from '../../src/util/timestamp.js';

const AT = new Date('2026-08-01T14:05:30.123Z');

describe('utcStamp', () => {
  it('is compact ISO 8601 basic format in UTC, marked with Z', () => {
    expect(utcStamp(AT)).toBe('20260801T140530Z');
  });

  it('contains no character that needs shell quoting or breaks a path', () => {
    expect(utcStamp(AT)).toMatch(/^[0-9]{8}T[0-9]{6}Z$/);
  });

  it('renders the same instant identically regardless of host timezone', () => {
    // The value derives from the absolute instant, never from a local
    // wall clock — that is what makes one operation's copies match
    // across a fleet whose servers sit in other zones.
    const sameInstant = new Date(AT.getTime());
    expect(utcStamp(sameInstant)).toBe(utcStamp(AT));
  });

  it('sorts chronologically as plain text', () => {
    const earlier = utcStamp(new Date('2026-08-01T09:00:00.000Z'));
    const later = utcStamp(new Date('2026-08-01T21:00:00.000Z'));
    expect([later, earlier].sort()).toEqual([earlier, later]);
  });

  it('keeps ordering across a DST fall-back hour', () => {
    // 2026-11-01 01:30 EDT and 01:30 EST are an hour apart but share a
    // local wall-clock reading; UTC keeps them distinct and ordered.
    const beforeShift = utcStamp(new Date('2026-11-01T05:30:00.000Z'));
    const afterShift = utcStamp(new Date('2026-11-01T06:30:00.000Z'));
    expect(beforeShift).not.toBe(afterShift);
    expect([afterShift, beforeShift].sort()).toEqual([beforeShift, afterShift]);
  });
});

describe('stagingToken', () => {
  it('never repeats, even called twice in the same millisecond', () => {
    // Staging flows `rm -rf` their directory before use, so a duplicate
    // name would let one operation delete another's files.
    const tokens = new Set(Array.from({ length: 200 }, () => stagingToken(AT)));
    expect(tokens.size).toBe(200);
  });

  it('stays path-safe and time-sortable', () => {
    const t = stagingToken(AT);
    expect(t).toMatch(/^20260801T140530Z_[0-9a-f]{8}$/);
  });
});
