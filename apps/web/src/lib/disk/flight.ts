// One build per key at a time, and only a few builds at once.
//
// A disk report holds every ledger row it reads while it adds them up. For the
// largest fleet that was 2.5 million rows for 30 days until the read was
// narrowed (./dashboard-dues.ts), which took the web process past its memory
// limit on every poll on 2026-12-20; it is still about 200,000 rows and some
// seconds of work. Both dashboards poll the report (/dashboard/nodes every
// minute, /dashboard/disk every two) with no client timeout, so a build slower
// than the poll, or a few open tabs, would hold several copies at once. This
// keeps it to one copy per account and range, and a couple across accounts.
//
// No "server-only" import: plain logic, tested in flight.test.ts.

export type Flight<T> = (key: string, build: () => Promise<T>) => Promise<T>;

/**
 * Callers asking for `key` while its build runs share that build's result (or
 * its error). At most `max` builds run at once; the rest wait their turn.
 * Nothing is cached once a build settles.
 */
export function createFlight<T>(max = 2): Flight<T> {
  const inflight = new Map<string, Promise<T>>();
  const waiting: (() => void)[] = [];
  let running = 0;
  const take = async () => {
    if (running < max) {
      running++;
      return;
    }
    // The build that finishes hands its slot over, so `running` stays as it is.
    await new Promise<void>((go) => waiting.push(go));
  };
  const give = () => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
  return (key, build) => {
    const have = inflight.get(key);
    if (have) return have;
    const p = (async () => {
      await take();
      try {
        return await build();
      } finally {
        give();
        inflight.delete(key);
      }
    })();
    inflight.set(key, p);
    return p;
  };
}
