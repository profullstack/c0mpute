// bun test plugins/postgres/app  (pure parts of the WAL archive and restore; pitr-test.sh runs them for real)
import { describe, expect, test } from 'bun:test';
import { baseDue, parseTarget, stagedName } from './pitr.ts';

describe('pitr', () => {
  test('a base backup is due when none waits and the last is old enough', () => {
    expect(baseDue(100_000, null, false, 24)).toBe(true);
    expect(baseDue(100_000, 100_000 - 3600, false, 24)).toBe(false);
    expect(baseDue(100_000, 100_000 - 24 * 3600, false, 24)).toBe(true);
    expect(baseDue(100_000, null, true, 24)).toBe(false);
  });
  test('restore targets come out in the form recovery_target_time takes', () => {
    expect(parseTarget('2026-12-07T09:30:00Z', Date.parse('2026-12-08T00:00:00Z'))).toBe('2026-12-07 09:30:00.000+00');
    expect(parseTarget(0)).toBe('1970-01-01 00:00:00.000+00');
    expect(parseTarget('latest')).toBe('latest');
    expect(() => parseTarget('soon')).toThrow();
    expect(() => parseTarget('2999-01-01T00:00:00Z')).toThrow(/future/);
  });
  test('staged names stay inside the restore directory', () => {
    expect(stagedName('base.tar')).toBe('base.tar');
    expect(stagedName('wal/000000010000000000000003')).toBe('wal/000000010000000000000003');
    expect(stagedName('wal/00000002.history')).toBe('wal/00000002.history');
    for (const bad of ['../etc/passwd', 'wal/../../x', 'wal/000000010000000000000003/x', 'ready', '', null]) expect(() => stagedName(bad as any)).toThrow();
  });
});
