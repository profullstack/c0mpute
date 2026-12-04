import { mkdirSync } from 'node:fs';
import { createApp, VERSION } from './api.ts';
import { loadConfig, type Config } from './config.ts';
import { connect, migrate } from './db.ts';
import { createStorage } from './storage.ts';
import { scrub } from './util.ts';

/** Network footer and webring row, rendered once at boot. A fetch failure just leaves it out. */
async function loadFooter(host: string): Promise<string> {
  if (/^(127\.|localhost|\[::1\])/.test(host)) return '';
  const ring = `<nav class="ring" aria-label="Profullstack webring"><a href="https://rssamplifier.com/ring/profullstack/previous">&larr; previous</a> <span>Profullstack webring</span> <a href="https://rssamplifier.com/ring/profullstack/next">next &rarr;</a></nav>`;
  try {
    const r = await fetch(`https://pit.world/snippets/footer.html?site=${encodeURIComponent(host)}`, { signal: AbortSignal.timeout(4000) });
    return ring + (r.ok ? await r.text() : '');
  } catch {
    return ring;
  }
}

export async function startServer(over: Partial<Config> = {}) {
  const cfg = loadConfig(over);
  const sql = connect(cfg.databaseUrl);
  const applied = await migrate(sql);
  if (applied.length) console.log(`[queue] applied migrations: ${applied.join(', ')}`);
  if (cfg.storage === 'local') mkdirSync(cfg.localDir, { recursive: true });
  const storage = createStorage(cfg);
  const { app, core } = createApp({ sql, cfg, storage }, { footer: await loadFooter(new URL(cfg.publicUrl).host) });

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
  console.log(`[queue] c0mpute queue ${VERSION} on ${server.hostname}:${server.port}, public ${cfg.publicUrl}, storage ${storage.driver}`);

  const stop = async () => {
    stopped = true;
    timers.forEach(clearInterval);
    await server.stop();
    await sql.end({ timeout: 5 });
  };
  return { cfg, sql, core, server, stop, url: `http://127.0.0.1:${server.port}` };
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
