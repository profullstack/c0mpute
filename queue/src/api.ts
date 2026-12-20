import { Hono, type Context } from 'hono';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mountAuth, sessionPrincipal } from './auth.ts';
import { EXECUTION, publicLimits, publicPricing } from './config.ts';
import { createCore, type Ctx, type Principal } from './core.ts';
import { mcpHandler } from './mcp.ts';
import { PRESETS, PROTOCOL_VERSIONS, TOOLS, WORKLOAD, presetInfo, toolInfo } from './presets.ts';
import { LocalStorage } from './storage.ts';
import { HttpError, scrub } from './util.ts';

export const VERSION = '0.1.0';
const PUBLIC_DIR = join(import.meta.dir, '..', 'public');
const BLOB_TYPES: Record<string, string> = {
  mp4: 'video/mp4', zip: 'application/zip', mp3: 'audio/mpeg', m4a: 'audio/mp4', opus: 'audio/ogg', wav: 'audio/wav',
  jpg: 'image/jpeg', txt: 'text/plain; charset=utf-8', srt: 'text/plain; charset=utf-8', vtt: 'text/vtt; charset=utf-8',
};
const DIST_CLI = join(import.meta.dir, '..', 'dist', 'c0q.js');

type Env = { Variables: { principal: Principal; workerId: string; via: 'key' | 'session' } };

async function readBody(c: Context): Promise<any> {
  const text = await c.req.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'bad_json', 'request body is not valid JSON');
  }
}

export function createApp(ctx: Ctx, opts: { footer?: string; fetch?: typeof fetch } = {}) {
  const core = createCore({ ...ctx, fetch: ctx.fetch ?? opts.fetch });
  const { cfg, storage } = ctx;
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } }, err.status as any);
    }
    console.error('[queue] internal error:', scrub((err as any)?.stack ?? err));
    return c.json({ error: { code: 'internal', message: 'internal error' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'not found' } }, 404));

  // An older hostname moves to PUBLIC_URL for good: 301, or 308 so a POST stays a POST. A request
  // that carries an API key is still answered there, because fetch drops the Authorization header
  // on a cross-origin redirect: a CLI or worker saved with the old URL would only see 401s.
  if (cfg.legacyHosts.length) {
    app.use('*', async (c, next) => {
      const host = (c.req.header('host') ?? '').toLowerCase();
      if (!(cfg.legacyHosts.includes(host) || cfg.legacyHosts.includes(host.replace(/:\d+$/, ''))) || c.req.header('authorization')) return next();
      const u = new URL(c.req.url);
      c.header('cache-control', 'no-store');
      return c.redirect(`${cfg.publicUrl}${u.pathname}${u.search}`, ['GET', 'HEAD'].includes(c.req.method) ? 301 : 308);
    });
  }

  const bearer = (c: Context) => (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const limits = () => ({
    version: VERSION,
    limits: publicLimits(cfg),
    workload: WORKLOAD,
    tools: TOOLS.map(toolInfo),
    presets: PRESETS.map(presetInfo),
    pricing: publicPricing(cfg),
    execution: EXECUTION,
    worker_protocols: PROTOCOL_VERSIONS,
    storage: storage.driver,
    database: ctx.db.kind,
  });

  app.get('/healthz', async (c) => {
    await ctx.db.call('c0q_auth', { hash: '' });
    return c.json({ ok: true, version: VERSION, database: ctx.db.kind, read_replica: ctx.db.replica });
  });
  app.get('/v1/limits', (c) => c.json(limits()));
  app.get('/v1/presets', (c) => c.json({ presets: limits().presets }));
  // Public, like the limits: which job types exist and which of them a worker can run right now.
  app.get('/v1/tools', async (c) => c.json({ tools: await core.tools() }));

  // ------------------------------------------------------------ tenant API
  const user = new Hono<Env>();
  /** An API key (CLI, agents) or, from our own page, the session cookie of a c0mpute sign-in. */
  const identify = async (c: Context<Env>): Promise<Principal | null> => {
    const key = bearer(c);
    if (key) {
      c.set('via', 'key');
      return (await core.authenticate(key))?.principal ?? null;
    }
    c.set('via', 'session');
    return sessionPrincipal(c, core, cfg);
  };
  user.use('*', async (c, next) => {
    const who = await identify(c);
    if (!who) throw new HttpError(401, 'unauthorized', 'sign in with c0mpute, or send an API key');
    // Signed in but not approved yet: the account may see that, and nothing else.
    if (who.role === 'pending' && c.req.path !== '/v1/whoami') {
      throw new HttpError(403, 'not_approved', 'this account is waiting for an operator to approve it');
    }
    c.set('principal', who);
    await next();
  });
  const P = (c: Context<Env>) => c.get('principal');
  user.get('/whoami', (c) => c.json({ ...P(c), auth: c.get('via') }));
  // A key for the terminal and agents, made from the signed-in page only: a key must not mint keys.
  user.post('/keys', async (c) => {
    const p = P(c);
    // The key is for the caller's own account: for an operator that is a tenant key, never an operator key.
    if (c.get('via') !== 'session' || !(p.role === 'tenant' || p.role === 'operator') || !p.tenantId) throw new HttpError(403, 'session_required', 'make API keys from the signed-in web page');
    c.header('cache-control', 'no-store');
    return c.json(await core.createKey({ tenant_id: p.tenantId, label: String((await readBody(c))?.label ?? 'web').slice(0, 100) }), 201);
  });
  user.post('/inputs', async (c) => c.json(await core.createInput(P(c), await readBody(c)), 201));
  user.get('/inputs/:id', async (c) => c.json(await core.getInput(P(c), c.req.param('id'))));
  user.post('/inputs/:id/upload-url', async (c) => c.json(await core.inputUploadUrl(P(c), c.req.param('id'))));
  user.post('/inputs/:id/finalize', async (c) => c.json(await core.finalizeInput(P(c), c.req.param('id'))));
  /** The Idempotency-Key header, or `idempotency_key` in the body for clients that cannot set one. */
  const idem = (c: Context<Env>, body: any) => {
    const key = c.req.header('idempotency-key') ?? body?.idempotency_key ?? null;
    return key ? String(key) : null;
  };
  user.post('/quotes', async (c) => {
    const body = await readBody(c);
    const q = await core.quote(P(c), idem(c, body), body);
    return c.json(q, q.replayed ? 200 : 201);
  });
  user.get('/quotes/:id', async (c) => c.json(await core.getQuote(P(c), c.req.param('id'))));
  user.post('/groups', async (c) => {
    const body = await readBody(c);
    const g = await core.submitGroup(P(c), idem(c, body), body);
    return c.json(g, g.replayed ? 200 : 201);
  });
  user.get('/groups', async (c) => c.json({ groups: await core.listGroups(P(c), Number(c.req.query('limit') ?? 30)) }));
  user.get('/groups/:id', async (c) => c.json(await core.getGroup(P(c), c.req.param('id'))));
  user.post('/groups/:id/cancel', async (c) => c.json(await core.cancelGroup(P(c), c.req.param('id'))));
  user.post('/groups/:id/rerun', async (c) => {
    const body = await readBody(c);
    const g = await core.rerun(P(c), c.req.param('id'), body, idem(c, body));
    return c.json(g, g.replayed ? 200 : 201);
  });
  // Pay for a batch that is held because its payment did not finish.
  user.post('/groups/:id/pay', async (c) => c.json(await core.payGroup(P(c), c.req.param('id'))));
  user.get('/account', async (c) => c.json(await core.account(P(c))));
  user.post('/account/billing/disconnect', async (c) => c.json(await core.disconnectBilling(P(c))));
  user.get('/groups/:id/receipt', async (c) => c.json(await core.receipt(P(c), { groupId: c.req.param('id') })));
  user.get('/jobs/:id', async (c) => c.json(await core.getJob(P(c), c.req.param('id'))));
  user.get('/jobs/:id/attempts', async (c) => c.json({ attempts: await core.listAttempts(P(c), c.req.param('id')) }));
  user.post('/jobs/:id/cancel', async (c) => c.json(await core.cancelJob(P(c), c.req.param('id'))));
  user.post('/jobs/:id/result-url', async (c) => c.json(await core.resultUrl(P(c), c.req.param('id'))));
  user.post('/jobs/:id/preview-url', async (c) => c.json(await core.previewUrl(P(c), c.req.param('id'))));
  user.get('/jobs/:id/receipt', async (c) => c.json(await core.receipt(P(c), { jobId: c.req.param('id') })));
  user.post('/jobs/:id/retry', async (c) => {
    const body = await readBody(c);
    const r = await core.retryJob(P(c), c.req.param('id'), body, idem(c, body));
    return c.json(r, r.replayed ? 200 : 201);
  });

  // ------------------------------------------------------- worker protocol
  const worker = new Hono<Env>();
  worker.use('*', async (c, next) => {
    const who = await core.authenticate(bearer(c));
    if (!who?.workerId) throw new HttpError(401, 'unauthorized', 'missing, invalid or revoked worker token');
    c.set('workerId', who.workerId);
    await next();
  });
  const W = (c: Context<Env>) => c.get('workerId');
  worker.post('/enroll', async (c) => c.json(await core.enroll(W(c), await readBody(c))));
  worker.post('/claim', async (c) => c.json(await core.claim(W(c), await readBody(c))));
  worker.post('/renew', async (c) => c.json(await core.renew(W(c), await readBody(c))));
  worker.post('/progress', async (c) => c.json(await core.progress(W(c), await readBody(c))));
  worker.post('/upload-url', async (c) => c.json(await core.uploadUrl(W(c), await readBody(c))));
  worker.post('/complete', async (c) => c.json(await core.complete(W(c), await readBody(c))));
  worker.post('/fail', async (c) => c.json(await core.fail(W(c), await readBody(c))));
  worker.post('/drain', async (c) => c.json(await core.setDraining(W(c), (await readBody(c))?.draining !== false)));

  // -------------------------------------------------------------- operator
  const admin = new Hono<Env>();
  admin.use('*', async (c, next) => {
    const who = await identify(c);
    if (who?.role !== 'operator') throw new HttpError(403, 'operator_required', 'operator access required');
    c.set('principal', who);
    await next();
  });
  admin.get('/overview', async (c) => c.json(await core.overview()));
  admin.post('/tenants', async (c) => c.json(await core.createTenant(await readBody(c)), 201));
  admin.get('/tenants', async (c) => c.json({ tenants: await core.listTenants() }));
  admin.patch('/tenants/:id', async (c) => c.json(await core.updateTenant(c.req.param('id'), await readBody(c))));
  admin.post('/keys', async (c) => c.json(await core.createKey(await readBody(c)), 201));
  admin.post('/workers', async (c) => c.json(await core.createWorker(await readBody(c)), 201));
  admin.get('/workers', async (c) => c.json({ workers: await core.listWorkers() }));
  admin.patch('/workers/:id', async (c) => c.json(await core.updateWorker(c.req.param('id'), await readBody(c))));
  admin.post('/reap', async (c) => c.json({ expired: await core.reapExpired() }));
  admin.post('/gc', async (c) => c.json(await core.gc()));

  // One file of an HLS bundle. The token in the path is the credential (a player cannot send a
  // key or a cookie with every segment), it names one job and it expires.
  app.get('/v1/preview/:token/:file', async (c) => {
    const f = await core.previewFile(c.req.param('token'), c.req.param('file'));
    return new Response(f.body as unknown as BodyInit, {
      headers: { 'content-type': f.contentType, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
    });
  });

  mountAuth(app, core, cfg, { fetch: opts.fetch });
  app.route('/v1/worker', worker);
  app.route('/v1/admin', admin);
  app.route('/v1', user);

  // ------------------------------------------------------------------- MCP
  app.post('/mcp', async (c) => {
    const who = await core.authenticate(bearer(c));
    const out = await mcpHandler(core, limits, who?.principal ?? null, await readBody(c));
    return out === null ? c.body(null, 202) : c.json(out);
  });
  app.get('/mcp', (c) => c.json({ error: { code: 'method_not_allowed', message: 'POST JSON-RPC to this endpoint' } }, 405));

  // ------------------------------------------- coordinator-hosted objects
  if (storage instanceof LocalStorage) {
    const keyOf = (c: Context) => decodeURIComponent(new URL(c.req.url).pathname.slice('/blob/'.length));
    app.put('/blob/*', async (c) => {
      const key = keyOf(c);
      const q = new URL(c.req.url).searchParams;
      storage.verify('PUT', key, q);
      const max = key.startsWith('inputs/') ? cfg.maxInputBytes : cfg.maxInputBytes * 4;
      // In parts: `Content-Range: bytes <start>-<end>/<total>` appends where the kept bytes end,
      // and `bytes */<total>` with no body asks where that is. 202 until the last byte is here.
      const range = c.req.header('content-range');
      if (range != null) {
        const ask = /^bytes \*\/(\d+)$/.exec(range);
        if (ask) return c.json({ complete: false, offset: await storage.received(key) }, 202);
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
        if (!m || Number(m[2]) < Number(m[1]) || Number(m[2]) >= Number(m[3])) throw new HttpError(400, 'bad_range', 'bad Content-Range');
        const r = await storage.putPart(key, c.req.raw.body, Number(m[1]), Number(m[2]), Number(m[3]), max);
        if (!r.complete) return c.json(r, 202);
        return c.json({ size: r.size, md5: r.md5 }, 200, { ETag: `"${r.md5}"` });
      }
      const meta = await storage.put(key, c.req.raw.body, max);
      return c.json(meta, 200, { ETag: `"${meta.md5}"` });
    });
    app.get('/blob/*', async (c) => {
      const key = keyOf(c);
      const q = new URL(c.req.url).searchParams;
      storage.verify('GET', key, q);
      const file = storage.file(key);
      if (!(await file.exists())) throw new HttpError(404, 'no_object', 'no such object');
      const headers: Record<string, string> = { 'accept-ranges': 'bytes', 'cache-control': 'private, no-store' };
      const name = q.get('f');
      if (name) headers['content-disposition'] = `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"`;
      // Results are served as what they are, and never as anything a browser would run.
      const type = BLOB_TYPES[key.slice(key.lastIndexOf('.') + 1)];
      if (type) headers['content-type'] = type;
      headers['x-content-type-options'] = 'nosniff';
      const m = /^bytes=(\d+)-(\d*)$/.exec(c.req.header('range') ?? '');
      if (m) {
        const size = file.size;
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (start <= end && start < size) {
          headers['content-range'] = `bytes ${start}-${end}/${size}`;
          return new Response(file.slice(start, end + 1), { status: 206, headers });
        }
      }
      return new Response(file, { headers });
    });
  }

  // ------------------------------------------------------- PWA and CLI
  const types: Record<string, string> = {
    html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
    svg: 'image/svg+xml', webmanifest: 'application/manifest+json', md: 'text/markdown; charset=utf-8',
  };
  const asset = (name: string) => {
    const p = join(PUBLIC_DIR, name);
    if (!existsSync(p)) return null;
    let body = readFileSync(p, 'utf8');
    const headers: Record<string, string> = { 'content-type': types[name.split('.').pop()!] ?? 'text/plain', 'cache-control': 'no-cache' };
    if (name === 'index.html') {
      body = body.replace('<!--footer-->', opts.footer ?? '').replaceAll('__ORIGIN__', cfg.publicUrl);
      // The footer is markup from elsewhere: nothing on this page may run a script that is not ours.
      headers['content-security-policy'] = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' https:; connect-src 'self' https:; form-action 'self' https://pit.world; base-uri 'none'; frame-ancestors 'none'";
      headers['referrer-policy'] = 'same-origin';
      headers['x-content-type-options'] = 'nosniff';
    }
    return new Response(body, { headers });
  };
  app.get('/', () => asset('index.html')!);
  // Every tool has a page of its own at /<tool id>, served by the same app shell.
  for (const t of TOOLS) app.get(`/${t.id}`, () => asset('index.html')!);
  for (const f of ['app.js', 'md5.js', 'app.css', 'sw.js', 'manifest.webmanifest', 'icon.svg']) app.get(`/${f}`, (c) => asset(f) ?? c.notFound());
  app.get('/cli.js', (c) =>
    existsSync(DIST_CLI)
      ? new Response(Bun.file(DIST_CLI), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } })
      : c.json({ error: { code: 'not_built', message: 'run `bun run build:cli` on the coordinator' } }, 404),
  );
  app.get('/install.sh', (c) =>
    c.text(`#!/bin/sh
# c0mpute queue CLI and worker (c0q). Needs bun (https://bun.sh) and, for workers, ffmpeg.
set -e
command -v bun >/dev/null 2>&1 || { echo "c0q needs bun: curl -fsSL https://bun.sh/install | bash" >&2; exit 1; }
BIN="\${C0Q_BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$BIN"
TMP="$(mktemp)"
# The bundle starts with its own "#!/usr/bin/env bun" line.
curl -fsSL "${cfg.publicUrl}/cli.js" > "$TMP"
chmod +x "$TMP"
mv "$TMP" "$BIN/c0q"
echo "installed $BIN/c0q"
echo "next: c0q login --url ${cfg.publicUrl} --key <api key>"
`),
  );

  return { app, core };
}
