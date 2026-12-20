import { footerHtml } from '@profullstack/footer';
import { mkdirSync } from 'node:fs';
import { createApp, VERSION } from './api.ts';
import { loadConfig, type Config } from './config.ts';
import { migrate, openDb } from './db.ts';
import { createStorage } from './storage.ts';
import { scrub, sleep } from './util.ts';

/**
 * The house footer for an ICANN host: the Profullstack footer with its webring row, rendered
 * on the server from the template bundled with the package (this page holds sessions, so it
 * does not follow a moving template), then the network line the pit.world snippet serves for
 * this host. Any failure leaves the plain webring row.
 */
async function loadFooter(publicUrl: string): Promise<string> {
  const host = new URL(publicUrl).host;
  if (/^(127\.|localhost|\[::1\])/.test(host)) return '';
  let html = `<footer class="plain-footer"><nav class="ring" aria-label="Profullstack webring"><a href="https://rssamplifier.com/ring/profullstack/previous">&larr; previous</a> <span>Profullstack webring</span> <a href="https://rssamplifier.com/ring/profullstack/next">next &rarr;</a></nav></footer>`;
  try {
    html = await footerHtml({
      site: `${publicUrl}/`, name: 'c0mpute queue', version: 'bundled', subscribe: false,
      links: [{ label: 'How it works', href: '/#/how' }, { label: 'c0mpute', href: 'https://c0mpute.com/' }],
    } as any);
  } catch (e) {
    console.error('[queue] footer render failed:', scrub((e as any)?.message ?? e));
  }
  try {
    const r = await fetch(`https://pit.world/snippets/footer.html?site=${encodeURIComponent(host)}`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) html += await r.text();
  } catch {}
  return html;
}

export async function startServer(over: Partial<Config> = {}, opts: { fetch?: typeof fetch } = {}) {
  const cfg = loadConfig(over);
  const db = openDb(cfg);
  // The database can be away for a moment (a failover, a snapshot freezing it): wait for it
  // instead of exiting, so a restart at a bad moment is not a restart loop. Migrations are
  // safe to try again: each file is applied once, under a lock.
  let applied: string[] = [];
  for (let attempt = 1; ; attempt++) {
    try {
      applied = await migrate(db);
      break;
    } catch (e: any) {
      if (e?.code !== 'database_unavailable' || attempt >= 150) throw e;
      if (attempt === 1 || attempt % 15 === 0) console.log(`[queue] waiting for the database: ${e.message}`);
      await sleep(2000);
    }
  }
  if (applied.length) console.log(`[queue] applied migrations: ${applied.join(', ')}`);
  if (cfg.storage === 'local') mkdirSync(cfg.localDir, { recursive: true });
  const storage = createStorage(cfg);
  const { app, core } = createApp({ db, cfg, storage }, { footer: await loadFooter(cfg.publicUrl), fetch: opts.fetch });

  // Expiry recovery runs on startup and periodically, including while no workers are polling.
  let stopped = false;
  const guard = (name: string, fn: () => Promise<unknown>) => async () => {
    if (stopped) return;
    try {
      await fn();
    } catch (e) {
      console.error(`[queue] ${name} failed:`, scrub((e as any)?.message ?? e));
    }
  };
  const reap = guard('lease recovery', async () => {
    const n = await core.reapExpired();
    if (n) console.log(`[queue] recovered ${n} expired lease(s)`);
  });
  const gc = guard('gc', async () => {
    const r = await core.gc();
    if (r.attempts + r.results + r.inputs) console.log(`[queue] gc: ${JSON.stringify(r)}`);
  });
  await reap();
  const timers = [setInterval(reap, cfg.reapIntervalMs), setInterval(gc, cfg.gcIntervalMs)];
  setTimeout(gc, 30_000).unref?.();

  const server = Bun.serve({
    port: cfg.port,
    hostname: process.env.HOST ?? '127.0.0.1',
    fetch: app.fetch,
    maxRequestBodySize: cfg.maxInputBytes * 4 + 1024 * 1024,
    idleTimeout: 120,
  });
  console.log(`[queue] c0mpute queue ${VERSION} on ${server.hostname}:${server.port}, public ${cfg.publicUrl}, storage ${storage.driver}, database ${db.kind}`);

  const stop = async () => {
    stopped = true;
    timers.forEach(clearInterval);
    await server.stop();
    await db.end();
  };
  return { cfg, db, core, server, stop, url: `http://127.0.0.1:${server.port}` };
}

if (import.meta.main) {
  const s = await startServer();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, async () => {
      console.log(`[queue] ${sig}: stopping`);
      await s.stop();
      process.exit(0);
    });
  }
}
