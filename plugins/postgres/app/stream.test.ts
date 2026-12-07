// bun test plugins/postgres/app  (pure parts of the streaming copies; stream-test.sh runs them for real)
import { describe, expect, test } from 'bun:test';
import { parseStandbys, SYNC_GRACE_MS, syncMode, syncSetting } from './stream.ts';

const A = 'c0_aaaaaaaaaaaa';
const B = 'c0_bbbbbbbbbbbb';

describe('standbys.json', () => {
  test('keeps only well-formed tags, sorted and unique', () => {
    expect(parseStandbys(JSON.stringify({ names: [B, A, A, "x'); DROP", 'c0_ZZZ'] }))).toEqual([A, B]);
    expect(parseStandbys('not json')).toEqual([]);
    expect(parseStandbys(null)).toEqual([]);
    expect(parseStandbys('{"names":"c0_aaaaaaaaaaaa"}')).toEqual([]);
  });
});

describe('synchronous_standby_names', () => {
  test('off never waits', () => {
    expect(syncSetting('off', [A, B], [A], 0)).toEqual({ value: '', state: 'off' });
    expect(syncMode(undefined)).toBe('off');
    expect(syncMode('yes')).toBe('off');
  });
  test('on waits for any holder while one streams, then degrades after the grace period', () => {
    expect(syncSetting('on', [A, B], [A], 0)).toEqual({ value: `ANY 1 ("${A}", "${B}")`, state: 'on' });
    expect(syncSetting('on', [A, B], [], SYNC_GRACE_MS - 1).state).toBe('on');
    expect(syncSetting('on', [A, B], [], SYNC_GRACE_MS + 1)).toEqual({ value: '', state: 'degraded' });
    // A streaming standby that is not a holder (a removed node) does not count.
    expect(syncSetting('on', [A], ['c0_cccccccccccc'], Infinity).state).toBe('degraded');
  });
  test('strict always waits while there is a holder to wait for', () => {
    expect(syncSetting('strict', [A, B], [], Infinity)).toEqual({ value: `ANY 1 ("${A}", "${B}")`, state: 'strict' });
    expect(syncSetting('strict', [], [], Infinity)).toEqual({ value: '', state: 'degraded' });
  });
});
