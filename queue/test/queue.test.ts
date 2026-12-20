import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { freemem, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { buildMaster, checkBundle } from '../src/hls.ts';
import { HLS_LADDER, findPreset, presetId, runnablePresets } from '../src/presets.ts';
import { startServer } from '../src/server.ts';
import { parseEncoders, runWorker, speechConfig, speechModules } from '../src/worker.ts';
import { entryRange, readZipDirectory, writeStoredZip } from '../src/zip.ts';
import { sleep } from '../src/util.ts';

// Needs a throwaway PostgreSQL database whose name contains "test": its public schema is reset.
const DB = process.env.TEST_DATABASE_URL ?? '';
const run = DB ? describe : describe.skip;
if (!DB) console.warn('TEST_DATABASE_URL not set: integration tests skipped');

const ADMIN = 'test-admin-key';
const md5 = (b: Uint8Array | string) => new Bun.CryptoHasher('md5').update(b).digest('hex');
// TEST_DB_DRIVER=http runs the same suite through the c0mpute db driver against a stand-in
// for its /v1/sql endpoint (one statement per request, jsonb answered as text).
const VIA_HTTP = process.env.TEST_DB_DRIVER === 'http';
const hasFfmpeg = !!Bun.which('ffmpeg') && !!Bun.which('ffprobe');

// A stand-in for c0mpute.com's OAuth 2.1 endpoints: token (PKCE checked), who-am-I and revoke.
const C0 = 'https://c0mpute.test';
const c0mpute = (() => {
  const codes = new Map<string, { sub: string; name: string; challenge: string; redirect: string }>();
  const live = new Map<string, { sub: string; name: string }>();
  const state = { revoked: 0, down: false };
  /** Spendable balance per c0mpute user, micro-USD, and the charges taken, by person and idempotency key. */
  const balances = new Map<string, number>();
  const charges = new Map<string, { sub: string; micros: number; kind: string }>();
  const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
  return {
    live, balances, charges,
    get revoked() { return state.revoked; },
    /** While true, billing answers 503: c0mpute is there, the charge is not known to have happened. */
    set down(v: boolean) { state.down = v; },
    approve(c: { sub: string; name: string; challenge: string; redirect: string }) {
      const code = `code-${codes.size + 1}-${Math.random().toString(36).slice(2)}`;
      codes.set(code, c);
      return code;
    },
    fetch: (async (input: any, init?: any) => {
      const url = new URL(String(input));
      if (url.origin !== C0) return fetch(input, init);
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (url.pathname === '/api/oauth/token') {
        const c = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        const proof = b64(new Bun.CryptoHasher('sha256').update(form.get('code_verifier') ?? '').digest());
        if (!c || form.get('client_id') !== 'c0c_test' || form.get('redirect_uri') !== c.redirect || proof !== c.challenge) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        const key = `c0k_${Math.random().toString(36).slice(2)}${Date.now()}`;
        live.set(key, c);
        return Response.json({ access_token: key, token_type: 'Bearer', scope: 'profile' });
      }
      if (url.pathname === '/api/v1/me') {
        const u = live.get(String(new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, ''));
        // An email is offered on purpose: nothing may bind to it.
        return u ? Response.json({ id: u.sub, name: u.name, email: 'operator@profullstack.com' }) : Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      if (url.pathname === '/api/v1/billing/charge') {
        const u = live.get(String(new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, ''));
        if (!u) return Response.json({ error: { code: 'unauthorized' } }, { status: 401 });
        if (state.down) return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
        const body = JSON.parse(String(init?.body ?? '{}'));
        const micros = Math.round(Number(body.cost_usd) * 1e6);
        if (body.kind !== 'queue.job' || !(micros > 0) || typeof body.idem_key !== 'string') return Response.json({ error: { code: 'bad_request' } }, { status: 400 });
        const key = `${u.sub}|${body.idem_key}`;
        const balance = balances.get(u.sub) ?? 0;
        // A repeated key is the same charge, answered again, never taken again.
        if (charges.has(key)) return Response.json({ charged: true, cost_usd: micros / 1e6, balance_usd: balance / 1e6 });
        if (balance < micros) return Response.json({ charged: false, reason: 'insufficient_balance', balance_usd: balance / 1e6, top_up_url: `${C0}/checkout` }, { status: 402 });
        balances.set(u.sub, balance - micros);
        charges.set(key, { sub: u.sub, micros, kind: body.kind });
        return Response.json({ charged: true, cost_usd: micros / 1e6, balance_usd: (balance - micros) / 1e6 });
      }
      if (url.pathname === '/api/oauth/revoke') {
        if (live.delete(form.get('token') ?? '')) state.revoked++;
        return Response.json({});
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    }) as unknown as typeof fetch,
  };
})();

run(`c0mpute queue (${VIA_HTTP ? 'c0mpute db driver' : 'postgres driver'})`, () => {
  let raw: postgres.Sql<{}>;
  let fake: ReturnType<typeof Bun.serve> | null = null;
  let s: Awaited<ReturnType<typeof startServer>>;
  let dir: string;
  let n = 0;

  async function http(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = await fetch(s.url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  }
  const ok = async (method: string, path: string, token: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await http(method, path, token, body, headers);
    if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const tenant = async (extra: object = {}) => (await ok('POST', '/v1/admin/tenants', ADMIN, { name: `tenant-${++n}`, ...extra })).api_key as string;
  const worker = async (slots = 1, presets = ['h264-720p@1'], protocol = 1) => {
    const w = await ok('POST', '/v1/admin/workers', ADMIN, { name: `worker-${++n}`, slots_ceiling: slots });
    const e = await http('POST', '/v1/worker/enroll', w.worker_token, { protocol, presets, slots });
    return { token: w.worker_token as string, id: w.worker_id as string, enroll: e };
  };
  async function input(key: string, bytes: Uint8Array | string = `media-${++n}`) {
    const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
    const i = await ok('POST', '/v1/inputs', key, { filename: `clip-${n}.mov`, size_bytes: data.byteLength, md5: md5(data) });
    expect((await fetch(i.upload.url, { method: 'PUT', body: data as any })).status).toBe(200);
    expect((await ok('POST', `/v1/inputs/${i.input_id}/finalize`, key)).status).toBe('ready');
    return i.input_id as string;
  }
  const submit = async (key: string, count: number, preset = 'h264-720p') => {
    const id = await input(key);
    return ok('POST', '/v1/groups', key, { jobs: Array.from({ length: count }, () => ({ input_id: id, preset })) });
  };
  const claim = async (w: { token: string }, free = 1, max?: number) => (await ok('POST', '/v1/worker/claim', w.token, { free_slots: free, max })).leases as any[];
  /** Upload fake output bytes for a lease and return the completion body. */
  async function upload(w: { token: string }, lease: any, text = `out-${lease.attempt_id}`) {
    const data = new TextEncoder().encode(text);
    const up = await ok('POST', '/v1/worker/upload-url', w.token, { attempt_id: lease.attempt_id, token: lease.token });
    expect((await fetch(up.url, { method: 'PUT', body: data as any })).status).toBe(200);
    return { attempt_id: lease.attempt_id, token: lease.token, size_bytes: data.byteLength, md5: md5(data), media: { height: 720 }, timings: { exec_ms: 5 } };
  }
  const complete = async (w: { token: string }, lease: any) => http('POST', '/v1/worker/complete', w.token, await upload(w, lease));
  const reap = () => ok('POST', '/v1/admin/reap', ADMIN);
  /** Finish every queued or running job so one test's backlog never reaches the next. */
  async function settle() {
    await raw`update attempts set state = 'canceled', finished_at = now() where state = 'leased'`;
    await raw`update jobs set state = 'canceled', finished_at = now() where state in ('queued', 'running')`;
    await raw`update workers set status = 'revoked'`;
  }

  beforeAll(async () => {
    const name = new URL(DB).pathname.slice(1);
    if (!name.includes('test')) throw new Error(`refusing to reset database "${name}": its name must contain "test"`);
    raw = postgres(DB, {
      max: 4, onnotice: () => {},
      types: { int8: { to: 20, from: [20], serialize: (x: number) => String(x), parse: (x: string) => Number(x) } },
    }) as unknown as postgres.Sql<{}>;
    await raw.unsafe('drop schema public cascade; create schema public;');
    let dbOver = {};
    if (VIA_HTTP) {
      const pg = postgres(DB, { max: 10, onnotice: () => {} });
      fake = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(req) {
          const u = new URL(req.url);
          if (req.method !== 'POST' || u.pathname !== '/a/test/v1/sql') return Response.json({ error: 'not found' }, { status: 404 });
          if (req.headers.get('authorization') !== 'Bearer db-token') return Response.json({ error: 'unauthorized' }, { status: 401 });
          const b: any = await req.json();
          try {
            const r: any = b.params?.length ? await pg.unsafe(b.query, b.params) : await pg.unsafe(b.query);
            const rows = Array.isArray(r[0]) ? [...r[r.length - 1]] : [...r];
            return Response.json({ rows: rows.map((x: any) => ('r' in x && x.r !== null && typeof x.r === 'object' ? { ...x, r: JSON.stringify(x.r) } : x)), count: rows.length });
          } catch (e: any) {
            return Response.json({ error: String(e?.message ?? e) }, { status: 400 });
          }
        },
      });
      // The same stand-in doubles as the read replica, so stale-tolerant reads take that path.
      dbOver = { c0mputeDbUrl: `http://127.0.0.1:${fake.port}/a/test`, c0mputeDbToken: 'db-token', c0mputeDbReadUrl: `http://127.0.0.1:${fake.port}/a/test` };
    }
    dir = mkdtempSync(join(tmpdir(), 'c0q-test-'));
    const port = 20000 + Math.floor(Math.random() * 20000);
    s = await startServer({
      ...dbOver, port, publicUrl: `http://127.0.0.1:${port}`, databaseUrl: DB, adminKey: ADMIN, storage: 'local', localDir: join(dir, 'blobs'),
      blobSecret: 'test-secret', leaseSeconds: 1.5, renewSeconds: 0.4, backoffBaseSeconds: 0.2, claimLimit: 8,
      reapIntervalMs: 3_600_000, gcIntervalMs: 3_600_000, maxInputBytes: 64 * 1024 * 1024,
      c0mputeOrigin: C0, oauthClientId: 'c0c_test', operatorSubs: ['u_operator'], legacyHosts: ['queue.legacy.test'],
    }, { fetch: c0mpute.fetch });
  });
  afterAll(async () => {
    await s?.stop();
    fake?.stop(true);
    await raw?.end({ timeout: 2 });
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('publishes limits and presets without a key', async () => {
    const l = await ok('GET', '/v1/limits', '');
    expect(l.limits.max_group_jobs).toBe(100);
    expect(l.database).toBe(VIA_HTTP ? 'c0mpute' : 'postgres');
    expect(l.presets.map((p: any) => p.id)).toContain('h264-720p@1');
    expect((await http('GET', '/v1/groups', '')).status).toBe(401);
  });

  // ------------------------------------------------- Sign in with c0mpute

  /** A browser: keeps cookies, follows the sign-in to the end, sends Origin like a page would. */
  function browser() {
    const jar = new Map<string, string>();
    const take = (r: Response) => {
      for (const c of r.headers.getSetCookie()) {
        const [pair, ...attrs] = c.split(';').map((x) => x.trim());
        const [k, v] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
        if (!v || attrs.some((a) => /^max-age=0$/i.test(a))) jar.delete(k);
        else jar.set(k, v);
      }
    };
    const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(s.url + path, {
        method, redirect: 'manual',
        headers: {
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(method === 'GET' ? {} : { origin: s.cfg.publicUrl }),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      take(r);
      return { status: r.status, location: r.headers.get('location') ?? '', setCookie: r.headers.getSetCookie(), body: (await r.json().catch(() => ({}))) as any };
    };
    /** The whole sign-in as the c0mpute account `sub`; returns where the callback sent the browser. */
    const signIn = async (sub: string, name = `name of ${sub}`) => {
      const start = await req('GET', '/auth/c0mpute');
      const to = new URL(start.location);
      const code = c0mpute.approve({ sub, name, challenge: to.searchParams.get('code_challenge')!, redirect: to.searchParams.get('redirect_uri')! });
      return { start, to, done: await req('GET', `/auth/c0mpute/callback?code=${code}&state=${to.searchParams.get('state')}`) };
    };
    return { jar, req, signIn };
  }

  test('nothing but the limits is readable without signing in', async () => {
    const b = browser();
    for (const path of ['/v1/whoami', '/v1/groups', '/v1/jobs/x', '/v1/inputs/x']) expect((await b.req('GET', path)).status).toBe(401);
    for (const path of ['/v1/admin/overview', '/v1/admin/tenants', '/v1/admin/workers']) expect((await b.req('GET', path)).status).toBe(403);
    expect((await b.req('POST', '/v1/admin/tenants', { name: 'sneaky' })).status).toBe(403);
    expect((await b.req('POST', '/v1/keys', {})).status).toBe(401);
    // A made-up session cookie is nobody.
    b.jar.set('c0q_session', 'c0s_' + 'a'.repeat(40));
    expect((await b.req('GET', '/v1/whoami')).status).toBe(401);
    expect((await b.req('GET', '/v1/admin/overview')).status).toBe(403);
  });

  test('sign in with c0mpute: PKCE redirect, account bound by user id, c0mpute token revoked', async () => {
    const b = browser();
    const { start, to, done } = await b.signIn('u_alice', 'Alice');
    expect(start.status).toBe(302);
    expect(to.origin + to.pathname).toBe(`${C0}/oauth/authorize`);
    expect(Object.fromEntries(to.searchParams)).toMatchObject({
      response_type: 'code', client_id: 'c0c_test', code_challenge_method: 'S256', redirect_uri: `${s.cfg.publicUrl}/auth/c0mpute/callback`,
    });
    expect(to.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Identity only: the consent screen must not offer the queue databases, spending or anything else.
    expect(to.searchParams.get('scope')).toBe('profile');
    expect(done.status).toBe(302);
    expect(done.location).toBe('/');
    const cookie = done.setCookie.find((c) => c.startsWith('c0q_session='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // The queue asked c0mpute who this is, then gave the key back: none is left alive.
    expect(c0mpute.live.size).toBe(0);
    expect(c0mpute.revoked).toBeGreaterThan(0);

    // A new account waits for approval and can see only that.
    const me = (await b.req('GET', '/v1/whoami')).body;
    expect(me).toMatchObject({ role: 'pending', sub: 'u_alice', name: 'Alice', auth: 'session' });
    expect((await b.req('GET', '/v1/groups')).body.error.code).toBe('not_approved');
    expect((await b.req('POST', '/v1/inputs', { size_bytes: 1, md5: md5('x') })).status).toBe(403);
    expect((await b.req('GET', '/v1/admin/overview')).status).toBe(403);

    // The operator is whoever c0mpute says has an allowlisted user id. The name plays no part.
    const imposter = browser();
    await imposter.signIn('u_mallory', 'u_operator');
    expect((await imposter.req('GET', '/v1/whoami')).body.role).toBe('pending');
    expect((await imposter.req('GET', '/v1/admin/tenants')).status).toBe(403);
    const op = browser();
    await op.signIn('u_operator', 'Op');
    const opWho = (await op.req('GET', '/v1/whoami')).body;
    expect(opWho).toMatchObject({ role: 'operator', sub: 'u_operator' });
    // An operator has an account of their own, approved from the start, and can submit with it.
    expect(opWho.tenantId).toMatch(/^ten_/);
    const bytes = new TextEncoder().encode('operator upload');
    const opInput = await op.req('POST', '/v1/inputs', { filename: 'op.mov', size_bytes: bytes.byteLength, md5: md5(bytes) });
    expect(opInput.status).toBe(201);
    expect((await fetch(opInput.body.upload.url, { method: 'PUT', body: bytes as any })).status).toBe(200);
    expect((await op.req('POST', `/v1/inputs/${opInput.body.input_id}/finalize`)).body.status).toBe('ready');
    const opGroup = await op.req('POST', '/v1/groups', { jobs: [{ input_id: opInput.body.input_id, preset: 'h264-720p' }] });
    expect(opGroup.status).toBe(201);
    expect((await raw`select tenant_id from groups where id = ${opGroup.body.id}`)[0]!.tenant_id).toBe(opWho.tenantId);
    // Signing in again is the same account, and a key made on the page is a tenant key for it.
    const opAgain = browser();
    await opAgain.signIn('u_operator', 'Op');
    expect((await opAgain.req('GET', '/v1/whoami')).body.tenantId).toBe(opWho.tenantId);
    const opKey = await op.req('POST', '/v1/keys', { label: 'op' });
    expect(opKey.body.role).toBe('tenant');
    expect((await http('GET', '/v1/whoami', opKey.body.api_key)).body).toMatchObject({ role: 'tenant', tenantId: opWho.tenantId });
    expect((await http('GET', '/v1/admin/overview', opKey.body.api_key)).status).toBe(403);
    // The bootstrap admin key has no account and still cannot submit.
    expect((await http('POST', '/v1/inputs', ADMIN, { size_bytes: 1, md5: md5('x') })).body.error.code).toBe('tenant_key_required');
    await settle();
    const { tenants } = (await op.req('GET', '/v1/admin/tenants')).body;
    const alice = tenants.find((t: any) => t.c0mpute_sub === 'u_alice');
    expect(alice.approved_at).toBeNull();

    // Approval takes effect on the session Alice already has.
    expect((await op.req('PATCH', `/v1/admin/tenants/${alice.id}`, { approved: true })).status).toBe(200);
    expect((await b.req('GET', '/v1/whoami')).body).toMatchObject({ role: 'tenant', tenantId: alice.id });
    expect((await b.req('GET', '/v1/groups')).body.groups).toEqual([]);
    // Signing in again is the same account, not a second one.
    const again = browser();
    await again.signIn('u_alice', 'Alice Renamed');
    expect((await again.req('GET', '/v1/whoami')).body).toMatchObject({ role: 'tenant', tenantId: alice.id, name: 'Alice Renamed' });

    // A key for the terminal comes from the signed-in page only, and stops with the account.
    const made = await b.req('POST', '/v1/keys', { label: 'laptop' });
    expect(made.status).toBe(201);
    expect((await ok('GET', '/v1/whoami', made.body.api_key)).tenantId).toBe(alice.id);
    expect((await http('POST', '/v1/keys', made.body.api_key, {})).status).toBe(403);
    await op.req('PATCH', `/v1/admin/tenants/${alice.id}`, { approved: false });
    expect((await b.req('GET', '/v1/whoami')).body.role).toBe('pending');
    expect((await http('GET', '/v1/groups', made.body.api_key)).status).toBe(401);
  });

  test('the old hostname moves for good, but a request with an API key is still answered there', async () => {
    const at = (method: string, path: string, headers: Record<string, string> = {}) =>
      fetch(s.url + path, { method, redirect: 'manual', headers: { host: 'queue.legacy.test', ...headers } });
    const page = await at('GET', '/?x=1');
    expect(page.status).toBe(301);
    expect(page.headers.get('location')).toBe(`${s.cfg.publicUrl}/?x=1`);
    const deep = await at('GET', '/auth/c0mpute');
    expect(deep.status).toBe(301);
    expect(deep.headers.get('location')).toBe(`${s.cfg.publicUrl}/auth/c0mpute`);
    // A POST keeps its method.
    expect((await at('POST', '/auth/signout')).status).toBe(308);
    // fetch drops Authorization on a cross-origin redirect, so a saved CLI or worker keeps working.
    const key = await tenant();
    const api = await at('GET', '/v1/whoami', { authorization: `Bearer ${key}` });
    expect(api.status).toBe(200);
    // The current hostname is served as before.
    expect((await fetch(s.url + '/', { redirect: 'manual' })).status).toBe(200);
  });

  test('a session cookie cannot be used from another site', async () => {
    const op = browser();
    await op.signIn('u_operator');
    expect((await op.req('POST', '/v1/admin/tenants', { name: 'from-evil' }, { origin: 'https://evil.example' })).body.error.code).toBe('cross_site');
    expect((await op.req('POST', '/auth/signout', undefined, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await op.req('GET', '/v1/whoami')).body.role).toBe('operator'); // still signed in
  });

  test('sign out ends the session on the server, not just in the browser', async () => {
    const b = browser();
    await b.signIn('u_operator');
    const stolen = b.jar.get('c0q_session')!;
    expect((await b.req('GET', '/v1/admin/overview')).status).toBe(200);
    const out = await b.req('POST', '/auth/signout');
    expect(out.body).toEqual({ ok: true, ended: 1 });
    expect(out.setCookie.find((c) => c.startsWith('c0q_session='))).toMatch(/Max-Age=0/i);
    expect(b.jar.has('c0q_session')).toBe(false);
    expect((await b.req('GET', '/v1/whoami')).status).toBe(401);
    // A copy of the old cookie is dead too.
    b.jar.set('c0q_session', stolen);
    expect((await b.req('GET', '/v1/whoami')).status).toBe(401);
    expect((await b.req('GET', '/v1/admin/overview')).status).toBe(403);
    // Signing out twice is fine.
    expect((await b.req('POST', '/auth/signout')).body).toEqual({ ok: true, ended: 0 });
  });

  test('a sign-in that fails leaves no session', async () => {
    const b = browser();
    // No state cookie (a callback opened cold), a wrong state, a wrong code, and a cancel.
    expect((await browser().req('GET', '/auth/c0mpute/callback?code=x&state=y')).location).toMatch(/^\/\?signin_error=/);
    const start = await b.req('GET', '/auth/c0mpute');
    const state = new URL(start.location).searchParams.get('state');
    expect((await b.req('GET', `/auth/c0mpute/callback?code=x&state=not-${state}`)).location).toMatch(/signin_error/);
    await b.req('GET', '/auth/c0mpute');
    const state2 = new URL((await b.req('GET', '/auth/c0mpute')).location).searchParams.get('state');
    expect((await b.req('GET', `/auth/c0mpute/callback?code=forged&state=${state2}`)).location).toMatch(/signin_error/);
    expect(b.jar.has('c0q_session')).toBe(false);
    expect((await b.req('GET', '/v1/whoami')).status).toBe(401);
  });

  test('the page explains the queue, hides Sign out when signed out, and carries the house footer', async () => {
    const html = await (await fetch(s.url + '/')).text();
    expect(html).toContain('How the c0mpute queue works');
    expect(html).toContain('Sign in with c0mpute');
    expect(html).toContain(`${s.cfg.publicUrl}/install.sh`);
    expect(html).not.toContain('__ORIGIN__');
    expect(html).toMatch(/<button id="signout"[^>]* hidden>/);
    expect(html).not.toMatch(/pit\.world network|Moshpit name/i);
    // `button { display: inline-flex }` used to beat the hidden attribute: Sign out showed while signed out.
    expect(await (await fetch(s.url + '/app.css')).text()).toMatch(/\[hidden\]\s*{\s*display:\s*none\s*!important/);
    const js = await (await fetch(s.url + '/app.js')).text();
    expect(js).toContain("fetch('/auth/signout', { method: 'POST' })");
    expect(js).not.toMatch(/localStorage\.setItem|authorization: `Bearer/);
  });

  test('an input is usable only after size and checksum verification', async () => {
    const key = await tenant();
    const data = new TextEncoder().encode('real bytes');
    const i = await ok('POST', '/v1/inputs', key, { filename: 'a.mov', size_bytes: data.byteLength, md5: md5('other bytes') });
    expect((await http('POST', `/v1/inputs/${i.input_id}/finalize`, key)).body.error.code).toBe('not_uploaded');
    await fetch(i.upload.url, { method: 'PUT', body: data as any });
    expect((await http('POST', `/v1/inputs/${i.input_id}/finalize`, key)).body.error.code).toBe('checksum_mismatch');
    const sub = await http('POST', '/v1/groups', key, { jobs: [{ input_id: i.input_id, preset: 'h264-720p' }] });
    expect(sub.status).toBe(422);
    expect(sub.body.error.details.errors[0]).toMatchObject({ index: 0, code: 'input_not_ready' });
    // A finalized input is immutable: its upload URL stops accepting writes.
    const good = await ok('POST', '/v1/inputs', key, { size_bytes: data.byteLength, md5: md5(data) });
    await fetch(good.upload.url, { method: 'PUT', body: data as any });
    await ok('POST', `/v1/inputs/${good.input_id}/finalize`, key);
    expect((await fetch(good.upload.url, { method: 'PUT', body: 'tampered!!' })).status).toBe(409);
    expect((await http('POST', '/v1/inputs', key, { size_bytes: 1e12, md5: md5('x') })).body.error.code).toBe('input_too_large');
  });

  test('an upload sent in parts continues from the byte the store holds', async () => {
    const key = await tenant();
    const other = await tenant();
    const data = crypto.getRandomValues(new Uint8Array(300_000));
    const total = data.byteLength;
    const i = await ok('POST', '/v1/inputs', key, { filename: 'big.mov', size_bytes: total, md5: md5(data) });
    expect(i.upload).toMatchObject({ method: 'PUT', resumable: true, part_bytes: 16 * 1024 * 1024 });
    const part = async (url: string, start: number, end: number, body: BodyInit | null = data.slice(start, end) as any, init: object = {}) => {
      const r = await fetch(url, { method: 'PUT', headers: { 'content-range': `bytes ${start}-${end - 1}/${total}` }, body, ...init });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
    };
    const where = async (url: string) => {
      const r = await fetch(url, { method: 'PUT', headers: { 'content-range': `bytes */${total}` } });
      return { status: r.status, body: (await r.json()) as any };
    };
    expect(await where(i.upload.url)).toEqual({ status: 202, body: { complete: false, offset: 0 } });
    expect(await part(i.upload.url, 0, 100_000)).toEqual({ status: 202, body: { complete: false, offset: 100_000 } });
    expect(await where(i.upload.url)).toEqual({ status: 202, body: { complete: false, offset: 100_000 } });
    // Parts are taken only where the kept bytes end: no hole, no overlap, nothing past the total.
    const hole = await part(i.upload.url, 150_000, 200_000);
    expect(hole.status).toBe(409);
    expect(hole.body.error).toMatchObject({ code: 'offset_mismatch', details: { offset: 100_000 } });
    expect((await part(i.upload.url, 50_000, 100_000)).body.error.code).toBe('offset_mismatch');
    for (const bad of ['bytes 5-4/10', 'bytes 0-10/10', 'bytes 0-9/*', 'items 0-9/10']) {
      const r = await fetch(i.upload.url, { method: 'PUT', headers: { 'content-range': bad }, body: 'x' });
      expect(((await r.json()) as any).error.code, bad).toBe('bad_range');
    }
    const long = await fetch(i.upload.url, { method: 'PUT', headers: { 'content-range': `bytes 100000-100009/${total}` }, body: data.slice(100_000, 100_050) as any });
    expect(((await long.json()) as any).error.code).toBe('part_too_long');
    expect((await where(i.upload.url)).body.offset).toBe(100_000);
    const big = await fetch(i.upload.url, { method: 'PUT', headers: { 'content-range': `bytes 0-9/${65 * 1024 * 1024}` }, body: 'x'.repeat(10) });
    expect(big.status).toBe(413);
    // A partial object is not an object: nothing to finalize, nothing to submit.
    expect((await http('POST', `/v1/inputs/${i.input_id}/finalize`, key)).body.error.code).toBe('not_uploaded');

    // A connection that drops in the middle of a part: what arrived is kept.
    let cut!: (e: Error) => void;
    const dropped = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(data.slice(100_000, 130_000));
        cut = (e) => c.error(e);
      },
    });
    const sending = part(i.upload.url, 100_000, 200_000, dropped, { duplex: 'half' }).catch(() => null);
    for (let t = 0; t < 200 && (await where(i.upload.url).catch(() => ({ body: { offset: 0 } }))).body.offset < 130_000; t++) await sleep(25);
    // One writer per object: a second sender is refused while a part is being written.
    expect((await part(i.upload.url, 130_000, 140_000)).body.error.code).toBe('upload_in_progress');
    cut(new Error('connection lost'));
    await sending;
    let kept = 0;
    for (let t = 0; t < 200; t++) {
      const w = await where(i.upload.url).catch(() => null);
      if (w?.status === 202) { kept = w.body.offset; break; }
      await sleep(25);
    }
    expect(kept).toBe(130_000);

    // The owner asks where to continue and gets a fresh URL; nobody else learns the input exists.
    const again = await ok('POST', `/v1/inputs/${i.input_id}/upload-url`, key);
    expect(again).toMatchObject({ input_id: i.input_id, status: 'pending', size_bytes: total, received_bytes: 130_000, upload: { resumable: true } });
    expect((await http('POST', `/v1/inputs/${i.input_id}/upload-url`, other)).status).toBe(404);
    const viaMcp = (await mcpCall('queue_upload_url', { input_id: i.input_id }, key)).structuredContent;
    expect(viaMcp).toMatchObject({ input_id: i.input_id, received_bytes: 130_000 });
    expect((await mcpCall('queue_upload_url', { input_id: i.input_id }, other)).structuredContent.error.code).toBe('input_not_found');

    expect(await part(again.upload.url, 130_000, 250_000)).toEqual({ status: 202, body: { complete: false, offset: 250_000 } });
    const last = await part(again.upload.url, 250_000, total);
    expect(last).toEqual({ status: 200, body: { size: total, md5: md5(data) } });
    // Every byte is here and only the answer could have been lost: the owner is told so.
    expect((await ok('POST', `/v1/inputs/${i.input_id}/upload-url`, key)).received_bytes).toBe(total);
    expect((await ok('POST', `/v1/inputs/${i.input_id}/finalize`, key)).status).toBe('ready');
    expect((await http('POST', `/v1/inputs/${i.input_id}/upload-url`, key)).body.error.code).toBe('input_finalized');
    expect((await part(again.upload.url, 0, 10)).body.error.code).toBe('object_sealed');

    // A part that starts at 0 starts over, and a whole-object PUT still works and clears the parts.
    const j = await ok('POST', '/v1/inputs', key, { size_bytes: total, md5: md5(data) });
    expect((await part(j.upload.url, 0, 1000, new Uint8Array(1000).fill(7) as any)).body.offset).toBe(1000);
    expect((await part(j.upload.url, 0, 2000)).body.offset).toBe(2000);
    expect((await fetch(j.upload.url, { method: 'PUT', body: data as any })).status).toBe(200);
    expect((await where(j.upload.url)).body.offset).toBe(0);
    expect((await ok('POST', `/v1/inputs/${j.input_id}/finalize`, key)).md5).toBe(md5(data));
    const k = await ok('POST', '/v1/inputs', key, { size_bytes: total, md5: md5(data) });
    await part(k.upload.url, 0, 1000, new Uint8Array(1000).fill(7) as any);
    expect((await part(k.upload.url, 0, total)).status).toBe(200);
    expect((await ok('POST', `/v1/inputs/${k.input_id}/finalize`, key)).status).toBe('ready');
  });

  test('100 jobs submitted twice with one idempotency key are 100 logical jobs', async () => {
    const key = await tenant();
    const id = await input(key);
    const body = { name: 'batch', jobs: Array.from({ length: 100 }, () => ({ input_id: id, preset: 'h264-720p' })) };
    const h = { 'idempotency-key': 'retry-key-0001' };
    const [a, b] = await Promise.all([http('POST', '/v1/groups', key, body, h), http('POST', '/v1/groups', key, body, h)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    expect(a.body.jobs.map((j: any) => j.id)).toEqual(b.body.jobs.map((j: any) => j.id));
    expect(new Set(a.body.jobs.map((j: any) => j.id)).size).toBe(100);
    const c = await http('POST', '/v1/groups', key, body, h);
    expect(c.status).toBe(200);
    expect(c.body.replayed).toBe(true);
    const [{ count }] = await raw`select count(*) as count from jobs where group_id = ${a.body.id}`;
    expect(count).toBe(100);
    // Same key, different body: conflict.
    const d = await http('POST', '/v1/groups', key, { ...body, jobs: body.jobs.slice(0, 5) }, h);
    expect(d.status).toBe(409);
    expect(d.body.error.code).toBe('idempotency_conflict');
    expect((await http('POST', '/v1/groups', key, { jobs: [...body.jobs, body.jobs[0]] })).body.error.code).toBe('too_many_jobs');
    await settle();
  });

  test('an invalid entry returns its index and reason and nothing is created', async () => {
    const key = await tenant();
    const other = await tenant();
    const mineId = await input(key);
    const theirs = await input(other);
    const r = await http('POST', '/v1/groups', key, {
      jobs: [{ input_id: mineId, preset: 'h264-720p' }, { input_id: mineId, preset: 'nope' }, { input_id: theirs, preset: 'h264-720p' }, { input_id: mineId, preset: 'h264-720p', preset_version: 9 }],
    }, { 'idempotency-key': 'fix-and-retry' });
    expect(r.status).toBe(422);
    expect(r.body.error.details.errors.map((e: any) => [e.index, e.code])).toEqual([[1, 'unknown_preset'], [2, 'input_not_found'], [3, 'unknown_preset']]);
    expect((await ok('GET', '/v1/groups', key)).groups.length).toBe(0);
    // The corrected body goes through under the same key.
    const fixed = await http('POST', '/v1/groups', key, { jobs: [{ input_id: mineId, preset: 'h264-720p' }] }, { 'idempotency-key': 'fix-and-retry' });
    expect(fixed.status).toBe(201);
    await settle();
  });

  test('competing claims never lease one job twice and respect capacity, oldest first', async () => {
    const key = await tenant();
    const g = await submit(key, 30);
    const ws = await Promise.all(Array.from({ length: 6 }, () => worker(4)));
    const rounds = await Promise.all(ws.flatMap((w) => [claim(w, 4, 4), claim(w, 4, 4)]));
    const leases = rounds.flat();
    expect(leases.length).toBe(24); // 6 workers x ceiling 4, although each asked twice
    expect(new Set(leases.map((l) => l.job_id)).size).toBe(24);
    for (const w of ws) {
      const [{ c }] = await raw`select count(*) as c from attempts where worker_id = ${w.id} and state = 'leased'`;
      expect(c).toBe(4);
    }
    const order = g.jobs.map((j: any) => j.id);
    expect(leases.map((l) => order.indexOf(l.job_id)).sort((a, b) => a - b)).toEqual(Array.from({ length: 24 }, (_, i) => i));
    // The claim limit caps one round trip even when more slots are free.
    const big = await worker(20);
    expect((await claim(big, 20, 20)).length).toBe(6); // only 6 jobs were left
    const view = await ok('GET', `/v1/groups/${g.id}`, key);
    expect(view.counts).toMatchObject({ queued: 0, running: 30 });
    await settle();
  });

  test('a lost worker: lease expiry requeues the job and another worker finishes it', async () => {
    const key = await tenant();
    const g = await submit(key, 1);
    const jobId = g.jobs[0].id;
    const a = await worker();
    const b = await worker();
    const [la] = await claim(a);
    expect((await ok('POST', '/v1/worker/renew', a.token, { leases: [{ attempt_id: la.attempt_id, token: la.token }] })).leases[0].ok).toBe(true);
    await sleep(1700); // worker A disappears
    expect((await reap()).expired).toBe(1);
    const queued = await ok('GET', `/v1/jobs/${jobId}`, key);
    expect(queued.state).toBe('queued');
    expect(queued.error.code).toBe('lease_lost');
    // A reconnecting worker learns its lease is gone and drops the work.
    expect((await ok('POST', '/v1/worker/renew', a.token, { leases: [{ attempt_id: la.attempt_id, token: la.token }] })).leases[0]).toMatchObject({ ok: false, reason: 'lease_lost' });
    const [lb] = await claim(b);
    expect(lb.job_id).toBe(jobId);
    expect(lb.attempt_number).toBe(2);

    // Both race to complete: only the current lease publishes.
    const bodyA = await upload(a, la).catch(() => null);
    expect(bodyA).toBeNull(); // the expired attempt cannot even get a destination
    const bodyB = await upload(b, lb);
    const win = await http('POST', '/v1/worker/complete', b.token, bodyB);
    expect(win.status).toBe(200);
    // The response was lost: replaying the winning completion returns the recorded success.
    const replay = await http('POST', '/v1/worker/complete', b.token, bodyB);
    expect(replay.body).toMatchObject({ ok: true, replayed: true, state: 'succeeded' });
    // The same attempt reporting a different result cannot replace the published one.
    expect((await http('POST', '/v1/worker/complete', b.token, { ...bodyB, md5: md5('else') })).status).toBe(422);
    const done = await ok('GET', `/v1/jobs/${jobId}`, key);
    expect(done.state).toBe('succeeded');
    expect(done.result.md5).toBe(bodyB.md5);
    const hist = (await ok('GET', `/v1/jobs/${jobId}/attempts`, key)).attempts;
    expect(hist.map((x: any) => x.state)).toEqual(['expired', 'succeeded']);
    expect(JSON.stringify(hist)).not.toContain(la.token);
    const dl = await ok('POST', `/v1/jobs/${jobId}/result-url`, key);
    expect(await (await fetch(dl.url)).text()).toBe(`out-${lb.attempt_id}`);
    await settle();
  });

  test('a stale completion never replaces the published result; orphan cleanup keeps the winner', async () => {
    const key = await tenant();
    const g = await submit(key, 1);
    const jobId = g.jobs[0].id;
    const a = await worker();
    const b = await worker();
    const [la] = await claim(a);
    const bodyA = await upload(a, la, 'stale output'); // uploaded, then A disconnects
    await sleep(1700);
    await reap();
    const [lb] = await claim(b);
    const bodyB = await upload(b, lb, 'winning output');
    const [ra, rb] = await Promise.all([http('POST', '/v1/worker/complete', a.token, bodyA), http('POST', '/v1/worker/complete', b.token, bodyB)]);
    expect(rb.status).toBe(200);
    expect(ra.status).toBe(409);
    expect(ra.body.error.code).toBe('lease_lost');
    const [{ value }] = await raw`select value from counters where name = 'stale_completions'`;
    expect(value).toBeGreaterThanOrEqual(1);
    const dl = await ok('POST', `/v1/jobs/${jobId}/result-url`, key);
    expect(await (await fetch(dl.url)).text()).toBe('winning output');
    // The published object is immutable even while B's upload URL is still valid.
    const up = await ok('POST', '/v1/worker/upload-url', b.token, { attempt_id: lb.attempt_id, token: lb.token }).catch((e) => String(e));
    expect(String(up)).toContain('409');

    // Nothing is collected inside the grace period; afterwards only the loser goes.
    expect((await ok('POST', '/v1/admin/gc', ADMIN)).attempts).toBe(0);
    await raw`update attempts set finished_at = now() - interval '2 hours' where job_id = ${jobId}`;
    expect((await ok('POST', '/v1/admin/gc', ADMIN)).attempts).toBe(1);
    expect(await (await fetch(dl.url)).text()).toBe('winning output');
    const [{ output_key }] = await raw`select output_key from attempts where id = ${la.attempt_id}`;
    expect(await Bun.file(join(dir, 'blobs', output_key)).exists()).toBe(false);
    await settle();
  });

  test('lease loss counts against the attempt budget', async () => {
    const key = await tenant();
    const g = await submit(key, 1);
    const w = await worker();
    for (let i = 1; i <= 3; i++) {
      const [l] = await claim(w);
      expect(l.attempt_number).toBe(i);
      await sleep(1700);
      await reap();
    }
    const j = await ok('GET', `/v1/jobs/${g.jobs[0].id}`, key);
    expect(j).toMatchObject({ state: 'failed', attempts: 3, error: { code: 'lease_lost' } });
    expect((await claim(w)).length).toBe(0);
    await settle();
  }, 15_000);

  test('corrupt input fails at once on one attempt; transient failures back off, then surface the last cause', async () => {
    const key = await tenant();
    const g = await submit(key, 3);
    const w = await worker(3);
    const [l0, l1, l2] = await claim(w, 3, 3);
    const failWith = (l: any, code: string, message: string) => ok('POST', '/v1/worker/fail', w.token, { attempt_id: l.attempt_id, token: l.token, code, message });

    expect((await failWith(l0, 'corrupt_input', 'moov atom not found')).state).toBe('failed');
    const bad = await ok('GET', `/v1/jobs/${l0.job_id}`, key);
    expect(bad).toMatchObject({ state: 'failed', attempts: 1, error: { code: 'corrupt_input' } });

    // A sibling finishes regardless.
    expect((await complete(w, l1)).status).toBe(200);

    expect((await failWith(l2, 'transcode_failed', 'see https://signed.example/x?sig=secret')).state).toBe('queued');
    let view = await ok('GET', `/v1/groups/${g.id}`, key);
    expect(view.counts).toMatchObject({ queued: 1, succeeded: 1, failed: 1 }); // a delayed retry counts as queued
    expect(view.next_eligible_at).toBeTruthy();
    const retrying = view.jobs.find((j: any) => j.id === l2.job_id);
    expect(retrying.waiting.code).toBe('retry_backoff');
    expect(retrying.error.message).not.toContain('signed.example'); // signed URLs stay out of stored messages
    expect((await claim(w)).length).toBe(0); // not eligible yet
    for (let i = 2; i <= 3; i++) {
      let l: any;
      for (let t = 0; t < 40 && !l; t++) {
        await sleep(100);
        [l] = await claim(w);
      }
      expect(l.attempt_number).toBe(i);
      await failWith(l, i === 3 ? 'upload_failed' : 'transcode_failed', `try ${i}`);
    }
    view = await ok('GET', `/v1/groups/${g.id}`, key);
    expect(view.done).toBe(true);
    expect(view.jobs.find((j: any) => j.id === l2.job_id)).toMatchObject({ state: 'failed', attempts: 3, error: { code: 'upload_failed', message: 'try 3' } });
    await settle();
  });

  test('cancel revokes the lease and prevents publication; a committed result stays', async () => {
    const key = await tenant();
    const g = await submit(key, 3);
    const w = await worker(2);
    const [l0, l1] = await claim(w, 2, 2);
    expect((await complete(w, l0)).status).toBe(200);
    const body1 = await upload(w, l1); // cancel arrives during the upload
    const c = await ok('POST', `/v1/groups/${g.id}/cancel`, key);
    expect(c.canceled).toBe(2); // one running, one queued
    expect(c.counts).toMatchObject({ succeeded: 1, canceled: 2 });
    expect((await ok('POST', '/v1/worker/renew', w.token, { leases: [{ attempt_id: l1.attempt_id, token: l1.token }] })).leases[0]).toMatchObject({ ok: false, reason: 'canceled' });
    const late = await http('POST', '/v1/worker/complete', w.token, body1);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('canceled');
    expect((await http('POST', `/v1/jobs/${l1.job_id}/result-url`, key)).status).toBe(409);
    // Completion had already committed for the first job: cancel returns the recorded state.
    expect((await ok('POST', `/v1/jobs/${l0.job_id}/cancel`, key)).state).toBe('succeeded');
    expect((await claim(w, 2, 2)).length).toBe(0);
    await settle();
  });

  test('a draining worker finishes active jobs and receives zero new claims', async () => {
    const key = await tenant();
    await submit(key, 3);
    const w = await worker(2);
    const [l0] = await claim(w, 1, 1);
    await ok('POST', '/v1/worker/drain', w.token, { draining: true });
    expect((await ok('POST', '/v1/worker/claim', w.token, { free_slots: 2 }))).toEqual({ leases: [], draining: true });
    expect((await complete(w, l0)).status).toBe(200);
    // The operator can drain and resume a machine too.
    await ok('PATCH', `/v1/admin/workers/${w.id}`, ADMIN, { draining: false });
    expect((await claim(w, 1, 1)).length).toBe(1);
    await ok('PATCH', `/v1/admin/workers/${w.id}`, ADMIN, { status: 'revoked' });
    expect((await http('POST', '/v1/worker/claim', w.token, { free_slots: 1 })).status).toBe(401);
    await settle();
  });

  test('unsupported protocol versions are rejected at enrollment', async () => {
    const w = await worker(1, ['h264-720p@1'], 99);
    expect(w.enroll.status).toBe(426);
    expect(w.enroll.body.error.details.supported).toEqual([1]);
    expect((await claim(w)).length).toBe(0); // never enrolled: no slots, no presets
  });

  test('a ready job with no compatible worker stays visible with an explanation', async () => {
    const key = await tenant();
    const g = await submit(key, 1, 'h264-1080p');
    const w = await worker(1, ['h264-720p@1']);
    expect((await claim(w)).length).toBe(0);
    const j = (await ok('GET', `/v1/groups/${g.id}`, key)).jobs[0];
    expect(j.state).toBe('queued');
    expect(j.waiting.code).toBe('no_compatible_worker');
    const o = await ok('GET', '/v1/admin/overview', ADMIN);
    expect(o.queue.find((q: any) => q.preset === 'h264-1080p@1')).toMatchObject({ ready: 1, compatible_workers_online: 0 });
    const w2 = await worker(1, ['h264-1080p@1']);
    expect((await ok('GET', `/v1/jobs/${j.id}`, key)).waiting.code).toBe('waiting_for_slot');
    expect((await claim(w2)).length).toBe(1);
    await settle();
  });

  test('per-tenant concurrency is enforced across competing workers', async () => {
    const capped = await tenant({ max_running: 2 });
    const free = await tenant();
    await submit(capped, 6);
    const g2 = await submit(free, 2);
    const ws = await Promise.all(Array.from({ length: 4 }, () => worker(4)));
    const leases = (await Promise.all(ws.map((w) => claim(w, 4, 4)))).flat();
    const [{ c }] = await raw`select count(*) as c from jobs j join tenants t on t.id = j.tenant_id where j.state = 'running' and t.max_running = 2`;
    expect(c).toBe(2);
    // The uncapped tenant is not starved by the capped tenant's older backlog.
    expect(leases.filter((l) => g2.jobs.some((j: any) => j.id === l.job_id)).length).toBe(2);
    await settle();
  });

  test("no other tenant's jobs, metadata or download credentials are exposed", async () => {
    const a = await tenant();
    const b = await tenant();
    const g = await submit(a, 1);
    const w = await worker();
    const [l] = await claim(w);
    await complete(w, l);
    const jobId = g.jobs[0].id;
    const inputId = g.jobs[0].input_id;
    for (const [method, path] of [
      ['GET', `/v1/groups/${g.id}`], ['GET', `/v1/jobs/${jobId}`], ['GET', `/v1/jobs/${jobId}/attempts`],
      ['POST', `/v1/jobs/${jobId}/result-url`], ['POST', `/v1/jobs/${jobId}/cancel`], ['POST', `/v1/groups/${g.id}/cancel`],
      ['POST', `/v1/groups/${g.id}/rerun`], ['GET', `/v1/inputs/${inputId}`], ['POST', `/v1/inputs/${inputId}/finalize`],
    ] as const) {
      const r = await http(method, path, b, method === 'POST' ? {} : undefined);
      expect([method, path, r.status]).toEqual([method, path, 404]);
      expect(JSON.stringify(r.body)).not.toContain('url');
    }
    expect((await ok('GET', '/v1/groups', b)).groups).toEqual([]);
    expect((await http('GET', '/v1/admin/overview', b)).status).toBe(403);
    expect((await http('POST', '/v1/worker/claim', b, {})).status).toBe(401);
    // MCP goes through the same tenant scope.
    const mcp = (name: string, args: object, key: string) => ok('POST', '/mcp', key, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    expect((await mcp('queue_status', { job_id: jobId }, b)).result.isError).toBe(true);
    const mine = await mcp('queue_result', { job_id: jobId }, a);
    expect(mine.result.isError).toBe(false);
    expect(mine.result.structuredContent.url).toContain('/blob/');
    expect((await mcp('queue_status', { group_id: g.id }, a)).result.structuredContent.counts.succeeded).toBe(1);
    expect((await ok('POST', '/mcp', '', { jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.length).toBeGreaterThan(5);
    // A blob URL is bound to its object and method.
    const dl = await ok('POST', `/v1/jobs/${jobId}/result-url`, a);
    expect((await fetch(dl.url.replace(/attempts\/[^/]+/, 'attempts/job_other'))).status).toBe(403);
    expect((await fetch(dl.url, { method: 'PUT', body: 'x' })).status).toBe(403);
    await settle();
  });

  test('reruns are new jobs linked to the originals', async () => {
    const key = await tenant();
    const g = await submit(key, 2);
    const w = await worker(2);
    const [l0, l1] = await claim(w, 2, 2);
    await complete(w, l0);
    await ok('POST', '/v1/worker/fail', w.token, { attempt_id: l1.attempt_id, token: l1.token, code: 'corrupt_input', message: 'bad' });
    const r = await ok('POST', `/v1/groups/${g.id}/rerun`, key, {});
    expect(r.rerun_of).toBe(g.id);
    expect(r.jobs.length).toBe(1);
    expect(r.jobs[0]).toMatchObject({ rerun_of: l1.job_id, state: 'queued', attempts: 0 });
    const original = await ok('GET', `/v1/jobs/${l1.job_id}`, key);
    expect(original).toMatchObject({ state: 'failed', rerun_job_id: r.jobs[0].id });
    expect((await ok('GET', `/v1/jobs/${l1.job_id}/attempts`, key)).attempts.length).toBe(1);
    expect((await http('POST', `/v1/groups/${g.id}/rerun`, key, { job_ids: [l0.job_id] })).body.error.code).toBe('not_rerunnable');
    await settle();
  });

  // ------------------------------------------------ presets, quotes, caps

  /** Price h264-720p at $0.01 a job plus $0.25 per GiB of input for one test; a tiny input costs 10001 micro-USD. */
  async function priced<T>(fn: () => Promise<T>, free = 1_000_000_000_000): Promise<T> {
    const before = { ...s.cfg.rates['h264-720p@1']! };
    const allowance = s.cfg.freeMonthlyMicros;
    Object.assign(s.cfg.rates['h264-720p@1']!, { per_job_micros: 10_000, per_input_gib_micros: 250_000 });
    // These tests are about quotes and caps: an allowance nobody reaches keeps payment out of them.
    s.cfg.freeMonthlyMicros = free;
    try {
      return await fn();
    } finally {
      Object.assign(s.cfg.rates['h264-720p@1']!, before);
      s.cfg.freeMonthlyMicros = allowance;
    }
  }
  const JOB = 10_001;
  const microsOf = (n: number) => `${Math.floor(n / 1e6)}.${String(n % 1_000_000).padStart(6, '0')}`;
  const mcpCall = async (name: string, args: object, key: string) =>
    (await ok('POST', '/mcp', key, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  /** Upload these bytes as a lease's output and return the completion body. */
  async function uploadBytes(w: { token: string }, lease: any, data: Uint8Array, media: object = {}) {
    const up = await ok('POST', '/v1/worker/upload-url', w.token, { attempt_id: lease.attempt_id, token: lease.token });
    expect((await fetch(up.url, { method: 'PUT', body: data as any })).status).toBe(200);
    return { attempt_id: lease.attempt_id, token: lease.token, size_bytes: data.byteLength, md5: md5(data), media, timings: { exec_ms: 5 } };
  }
  /** A two-rendition-free, full-ladder HLS bundle made of filler bytes, as a stored ZIP. */
  async function fakeBundle(edit: (files: Record<string, string>) => void = () => {}) {
    const files: Record<string, string> = {};
    for (const r of HLS_LADDER) {
      files[`${r.height}p.m3u8`] = `#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.000000,\n${r.height}p-000000.ts\n#EXTINF:1.000000,\n${r.height}p-000001.ts\n#EXT-X-ENDLIST\n`;
      files[`${r.height}p-000000.ts`] = `segment ${r.height} zero `.repeat(40);
      files[`${r.height}p-000001.ts`] = `segment ${r.height} one `.repeat(10);
    }
    const sizes = () => Object.entries(files).map(([name, v]) => ({ name, size: v.length }));
    files['master.m3u8'] = buildMaster((await checkBundle(sizes(), async (name) => files[name]!, HLS_LADDER, { master: false })).renditions);
    edit(files);
    const work = mkdtempSync(join(dir, 'bundle-'));
    const list = Object.entries(files).map(([name, body], i) => {
      writeFileSync(join(work, `f${i}`), body);
      return { name, path: join(work, `f${i}`) };
    });
    await writeStoredZip(join(work, 'out.zip'), list);
    return { files, bytes: new Uint8Array(await Bun.file(join(work, 'out.zip')).arrayBuffer()) };
  }

  test('limits publish preset metadata, the price list and who runs the jobs', async () => {
    const l = await ok('GET', '/v1/limits', '');
    const ids = l.presets.map((p: any) => p.id);
    for (const id of ['h264-480p@1', 'h264-720p@1', 'h264-1080p@1', 'video-720p@1', 'video-1080p@1', 'video-4k@1', 'video-4k-av1@1', 'video-4k-hevc@1', 'hls@1']) expect(ids).toContain(id);
    expect(l.presets.find((p: any) => p.id === 'video-4k-av1@1')).toMatchObject({ kind: 'file', ext: 'mp4', video_codec: 'av1', width: 3840, height: 2160, requires_encoders: ['libsvtav1', 'aac'], contract: 'video-4k-av1' });
    const hls = l.presets.find((p: any) => p.id === 'hls@1');
    expect(hls).toMatchObject({ kind: 'hls-bundle', ext: 'zip', segment_seconds: 6 });
    expect(hls.renditions.map((r: any) => r.height)).toEqual([360, 480, 720, 1080]);
    expect(JSON.stringify(l.presets)).not.toContain('libx264 -');
    expect(l.pricing).toMatchObject({ currency: 'USD', priced: false, max_cost_required: false, charge: { status: 'not_charged', charged_micros: 0 } });
    expect(l.execution).toMatchObject({ modes: ['trusted'], p2p: false });
    expect((await ok('GET', '/v1/presets', '')).presets.length).toBe(l.presets.length);
    expect((await mcpCall('queue_limits', {}, await tenant())).structuredContent.presets.map((p: any) => p.id)).toEqual(ids);
  });

  test('routing is by preset and version: a worker is leased only what it enrolled for', async () => {
    const key = await tenant();
    const id = await input(key);
    const g = await ok('POST', '/v1/groups', key, { jobs: [{ input_id: id, preset: 'hls' }, { input_id: id, preset: 'video-4k-av1', preset_version: 1 }, { input_id: id, preset: 'h264-720p' }] });
    expect(g.jobs.map((j: any) => j.preset)).toEqual(['hls@1', 'video-4k-av1@1', 'h264-720p@1']);
    // An FFmpeg without SVT-AV1 enrolls without the AV1 presets; a version nobody defined is dropped.
    const h264Only = await worker(4, ['h264-720p@1', 'hls@2', 'video-4k-av1@7']);
    expect(h264Only.enroll.body.presets).toEqual(['h264-720p@1']);
    const first = await claim(h264Only, 4, 4);
    expect(first.map((l) => `${l.preset.name}@${l.preset.version}`)).toEqual(['h264-720p@1']);
    expect(await claim(h264Only, 4, 4)).toEqual([]);
    let view = await ok('GET', `/v1/groups/${g.id}`, key);
    expect(view.jobs[0].waiting.code).toBe('no_compatible_worker');
    expect(view.jobs[1].waiting.code).toBe('no_compatible_worker');
    const bundles = await worker(4, ['hls@1']);
    expect((await claim(bundles, 4, 4)).map((l) => l.preset.name)).toEqual(['hls']);
    const av1 = await worker(4, ['video-4k-av1@1', 'h264-720p@1']);
    expect((await claim(av1, 4, 4)).map((l) => l.preset.name)).toEqual(['video-4k-av1']);
    view = await ok('GET', `/v1/groups/${g.id}`, key);
    expect(view.counts.running).toBe(3);
    expect((await http('POST', '/v1/groups', key, { jobs: [{ input_id: id, preset: 'hls', preset_version: 2 }] })).body.error.details.errors[0]).toMatchObject({ index: 0, code: 'unknown_preset' });
    await settle();
  });

  test('a quote prices jobs, repeats under its key and refuses a total above the maximum', async () => {
    await priced(async () => {
      const key = await tenant();
      const other = await tenant();
      const id = await input(key);
      const jobs = [{ input_id: id, preset: 'h264-720p' }, { input_id: id, preset: 'h264-720p' }, { input_id: id, preset: 'h264-480p' }];
      const q = await http('POST', '/v1/quotes', key, { jobs, max_cost_usd: '0.05' }, { 'Idempotency-Key': 'quote-key-1' });
      expect(q.status).toBe(201);
      expect(q.body).toMatchObject({
        currency: 'USD', total_micros: 2 * JOB, total_usd: '0.020002', max_cost_usd: '0.050000', group_id: null, execution: 'trusted',
        charge: { status: 'not_charged', charged_usd: '0.000000' },
      });
      expect(q.body.items.map((i: any) => [i.index, i.preset, i.cost_micros])).toEqual([[0, 'h264-720p@1', JOB], [1, 'h264-720p@1', JOB], [2, 'h264-480p@1', 0]]);
      // The same key and body is the same quote; the same key with another body is a conflict.
      const again = await http('POST', '/v1/quotes', key, { jobs, max_cost_usd: '0.05' }, { 'Idempotency-Key': 'quote-key-1' });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ quote_id: q.body.quote_id, replayed: true });
      expect((await http('POST', '/v1/quotes', key, { jobs: jobs.slice(0, 1) }, { 'Idempotency-Key': 'quote-key-1' })).body.error.code).toBe('idempotency_conflict');
      expect((await ok('GET', `/v1/quotes/${q.body.quote_id}`, key)).total_micros).toBe(2 * JOB);
      // Above the maximum: refused with the numbers, and nothing is kept.
      const over = await http('POST', '/v1/quotes', key, { jobs, max_cost_usd: '0.02' });
      expect(over.status).toBe(402);
      expect(over.body.error).toMatchObject({ code: 'cost_cap_exceeded', details: { cost_micros: 2 * JOB, max_cost_micros: 20_000 } });
      expect((await http('POST', '/v1/quotes', key, { jobs, max_cost_usd: '1.0000001' })).body.error.code).toBe('bad_amount');
      expect((await http('POST', '/v1/quotes', key, { jobs: [{ input_id: 'inp_nope', preset: 'h264-720p' }] })).body.error.code).toBe('invalid_jobs');
      expect(Number((await raw`select count(*)::int as n from quotes where tenant_id = (select tenant_id from quotes where id = ${q.body.quote_id})`)[0]!.n)).toBe(1);
      // Another account can neither read the quote nor spend it.
      expect((await http('GET', `/v1/quotes/${q.body.quote_id}`, other)).status).toBe(404);
      const theirs = await input(other);
      expect((await http('POST', '/v1/groups', other, { jobs: [{ input_id: theirs, preset: 'h264-720p' }], quote_id: q.body.quote_id })).body.error.code).toBe('quote_not_found');
    });
  });

  test('a priced submission needs a maximum, and a refused one creates nothing and keeps its key usable', async () => {
    await priced(async () => {
      const key = await tenant();
      const id = await input(key);
      const jobs = [{ input_id: id, preset: 'h264-720p' }, { input_id: id, preset: 'h264-720p' }];
      const groups = async () => (await ok('GET', '/v1/groups', key)).groups.length;
      const head = { 'Idempotency-Key': 'capped-submit-1' };
      const none = await http('POST', '/v1/groups', key, { jobs }, head);
      expect(none.status).toBe(422);
      expect(none.body.error).toMatchObject({ code: 'cost_cap_required', details: { cost_micros: 2 * JOB } });
      const low = await http('POST', '/v1/groups', key, { jobs, max_cost_usd: '0.02' }, head);
      expect(low.status).toBe(402);
      expect(low.body.error.code).toBe('cost_cap_exceeded');
      expect((await http('POST', '/v1/groups', key, { jobs, max_cost_usd: '0.03', execution: 'p2p' }, head)).body.error.code).toBe('execution_not_available');
      expect(await groups()).toBe(0);
      // The key was not spent by the refusals.
      const g = await http('POST', '/v1/groups', key, { jobs, max_cost_usd: '0.03' }, head);
      expect(g.status).toBe(201);
      expect(g.body).toMatchObject({ execution: 'trusted', cost: { quoted_micros: 2 * JOB, quoted_usd: '0.020002', max_cost_micros: 30_000, chain_quoted_micros: 2 * JOB, charge: { status: 'not_charged' } } });
      expect(g.body.jobs[0].cost).toEqual({ quoted_micros: JOB, quoted_usd: '0.010001' });
      const replay = await http('POST', '/v1/groups', key, { jobs, max_cost_usd: '0.03' }, head);
      expect(replay.status).toBe(200);
      expect(replay.body.id).toBe(g.body.id);
      // The same key with another maximum is another request.
      expect((await http('POST', '/v1/groups', key, { jobs, max_cost_usd: '0.04' }, head)).body.error.code).toBe('idempotency_conflict');
      expect(await groups()).toBe(1);
      await settle();
    });
  });

  test('a quote is spent once, by the jobs and prices it was made for', async () => {
    await priced(async () => {
      const key = await tenant();
      const id = await input(key);
      const jobs = [{ input_id: id, preset: 'h264-720p' }];
      const fresh = async (body: object = {}) => (await ok('POST', '/v1/quotes', key, { jobs, max_cost_usd: '0.02', ...body })).quote_id as string;

      // Two submissions race for one quote under different keys: exactly one group exists.
      const q1 = await fresh();
      const race = await Promise.all(['race-key-aaaa', 'race-key-bbbb'].map((k) => http('POST', '/v1/groups', key, { jobs, quote_id: q1 }, { 'Idempotency-Key': k })));
      expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(race.find((r) => r.status === 409)!.body.error.code).toBe('quote_used');
      const won = race.find((r) => r.status === 201)!.body;
      expect(won.cost).toMatchObject({ quote_id: q1, quoted_micros: JOB, max_cost_micros: 20_000 });
      expect((await ok('GET', `/v1/quotes/${q1}`, key)).group_id).toBe(won.id);

      // A submission's own maximum can only tighten the quote's.
      const tight = await http('POST', '/v1/groups', key, { jobs, quote_id: await fresh(), max_cost_usd: '0.005' });
      expect(tight.body.error.code).toBe('cost_cap_exceeded');
      const loose = await ok('POST', '/v1/groups', key, { jobs, quote_id: await fresh(), max_cost_usd: '9' });
      expect(loose.cost.max_cost_micros).toBe(20_000);

      expect((await http('POST', '/v1/groups', key, { jobs: [...jobs, ...jobs], quote_id: await fresh() })).body.error.code).toBe('quote_mismatch');
      const expired = await fresh();
      await raw`update quotes set expires_at = now() - interval '1 second' where id = ${expired}`;
      expect((await http('POST', '/v1/groups', key, { jobs, quote_id: expired })).body.error.code).toBe('quote_expired');
      // Prices moved after the quote: it is not honoured silently at either price.
      const stale = await fresh();
      s.cfg.rates['h264-720p@1']!.per_job_micros = 15_000;
      const moved = await http('POST', '/v1/groups', key, { jobs, quote_id: stale });
      s.cfg.rates['h264-720p@1']!.per_job_micros = 10_000;
      expect(moved.status).toBe(409);
      expect(moved.body.error).toMatchObject({ code: 'quote_stale', details: { quoted_micros: JOB, cost_micros: 15_001 } });
      expect((await ok('GET', '/v1/groups', key)).groups.length).toBe(2);
      await settle();
    });
  });

  test('the maximum covers retries and reruns; retries of one job cannot both run; nothing is charged', async () => {
    await priced(async () => {
      const key = await tenant();
      const id = await input(key);
      const pair = [{ input_id: id, preset: 'h264-720p' }, { input_id: id, preset: 'h264-720p' }];
      // Room for the two jobs and exactly one more.
      const g = await ok('POST', '/v1/groups', key, { jobs: pair, max_cost_usd: '0.030003' });
      const w = await worker(4);
      const [l0, l1] = await claim(w, 2, 2);
      // A failure that is retried automatically is the same job at the same price.
      await ok('POST', '/v1/worker/fail', w.token, { attempt_id: l0.attempt_id, token: l0.token, code: 'transcode_failed', message: 'flaky' });
      let view = await ok('GET', `/v1/groups/${g.id}`, key);
      expect(view.jobs[0]).toMatchObject({ state: 'queued', attempts: 1, cost: { quoted_micros: JOB } });
      expect(view.cost.chain_quoted_micros).toBe(2 * JOB);
      await raw`update jobs set eligible_at = now() where group_id = ${g.id}`;
      const [l0b] = await claim(w, 1, 1);
      for (const l of [l0b, l1]) await ok('POST', '/v1/worker/fail', w.token, { attempt_id: l.attempt_id, token: l.token, code: 'corrupt_input', message: 'bad' });
      const [a, b] = [l0.job_id as string, l1.job_id as string];

      // A job receipt exists only once the job has finished.
      expect((await ok('GET', `/v1/jobs/${a}/receipt`, key))).toMatchObject({ receipt: 'job', state: 'failed', attempts: 2, quoted_micros: JOB, batch_charged_micros: 0, charge: { status: 'not_charged' } });

      // Five retries of one job at once, no key: one new job, never two.
      const burst = await Promise.all(Array.from({ length: 5 }, () => http('POST', `/v1/jobs/${a}/retry`, key, {})));
      expect(burst.filter((r) => r.status === 201).length).toBe(1);
      expect(burst.filter((r) => r.status !== 201).every((r) => r.body.error.code === 'not_rerunnable')).toBe(true);
      const retry = burst.find((r) => r.status === 201)!.body;
      expect(retry).toMatchObject({ retry_of: a, job: { rerun_of: a, state: 'queued', cost: { quoted_micros: JOB } }, cost: { chain_quoted_micros: 3 * JOB, max_cost_micros: 30_003 } });
      expect((await http('GET', `/v1/jobs/${retry.job.id}/receipt`, key)).body.error.code).toBe('not_final');

      // The chain is at its maximum: the other job cannot be retried until the tenant raises it.
      const full = await http('POST', `/v1/jobs/${b}/retry`, key, {});
      expect(full.status).toBe(402);
      expect(full.body.error).toMatchObject({ code: 'cost_cap_exceeded', details: { cost_micros: JOB, already_quoted_micros: 3 * JOB, max_cost_micros: 30_003 } });
      expect((await http('POST', `/v1/groups/${g.id}/rerun`, key, {})).status).toBe(402);
      const raised = await http('POST', `/v1/jobs/${b}/retry`, key, { max_cost_usd: '0.07' }, { 'Idempotency-Key': 'retry-b-key-1' });
      expect(raised.status).toBe(201);
      expect(raised.body.cost).toMatchObject({ chain_quoted_micros: 4 * JOB, max_cost_micros: 70_000 });
      // The same key answers with the retry already made, also once that retry has been canceled.
      const sameKey = await http('POST', `/v1/jobs/${b}/retry`, key, { max_cost_usd: '0.07' }, { 'Idempotency-Key': 'retry-b-key-1' });
      expect(sameKey.status).toBe(200);
      expect(sameKey.body.job.id).toBe(raised.body.job.id);

      // Cancel and retry racing on the retried job: afterwards there is at most one live job for `a`.
      const [cancel, racing] = await Promise.all([
        http('POST', `/v1/jobs/${retry.job.id}/cancel`, key),
        http('POST', `/v1/jobs/${a}/retry`, key, {}),
      ]);
      expect(cancel.body.state).toBe('canceled');
      expect([201, 422]).toContain(racing.status);
      const live = await raw`select count(*)::int as n from jobs where rerun_of = ${a} and state in ('queued', 'running', 'succeeded')`;
      expect(Number(live[0]!.n)).toBe(racing.status === 201 ? 1 : 0);

      // Two jobs retried at once under a maximum that fits one of them.
      const key2 = await tenant();
      const id2 = await input(key2);
      const g2 = await ok('POST', '/v1/groups', key2, { jobs: [{ input_id: id2, preset: 'h264-720p' }, { input_id: id2, preset: 'h264-720p' }], max_cost_usd: '0.030003' });
      await ok('POST', `/v1/groups/${g2.id}/cancel`, key2);
      const both = await Promise.all(g2.jobs.map((j: any) => http('POST', `/v1/jobs/${j.id}/retry`, key2, {})));
      expect(both.map((r) => r.status).sort()).toEqual([201, 402]);
      const chain = await ok('GET', `/v1/groups/${g2.id}`, key2);
      expect(chain.cost.chain_quoted_micros).toBe(3 * JOB);
      expect(chain.cost.chain_quoted_micros).toBeLessThanOrEqual(chain.cost.max_cost_micros);

      const r = await ok('GET', `/v1/groups/${g.id}/receipt`, key);
      expect(r).toMatchObject({ receipt: 'group', final: true, execution: 'trusted', totals: { jobs: 2, failed: 2, charged_micros: 0, charged_usd: '0.000000' }, charge: { status: 'not_charged' } });
      expect(r.cost).toMatchObject({ quoted_micros: 2 * JOB, max_cost_micros: 70_000 });
      await settle();
    });
  });

  test('an HLS bundle is checked by the coordinator before it is published, then previewed from the ZIP', async () => {
    const key = await tenant();
    const other = await tenant();
    const id = await input(key);
    const submitHls = async () => (await ok('POST', '/v1/groups', key, { jobs: [{ input_id: id, preset: 'hls' }] })).jobs[0].id as string;
    const w = await worker(8, ['hls@1']);
    const refused: [string, Uint8Array][] = [
      ['not a ZIP', new TextEncoder().encode('MZ this is something else entirely, and long enough')],
      ['a playlist that sends players to another host', (await fakeBundle((f) => (f['720p.m3u8'] = f['720p.m3u8']!.replace('720p-000000.ts', 'https://evil.example/720p-000000.ts')))).bytes],
      ['a file that is not part of an HLS ladder', (await fakeBundle((f) => (f['index.html'] = '<script>alert(1)</script>'))).bytes],
      ['a rendition missing', (await fakeBundle((f) => {
        for (const n of Object.keys(f)) if (n.startsWith('480p')) delete f[n];
      })).bytes],
    ];
    for (const [what, bytes] of refused) {
      const jobId = await submitHls();
      const [lease] = await claim(w, 1, 1);
      const done = await http('POST', '/v1/worker/complete', w.token, await uploadBytes(w, lease, bytes, { renditions: 'whatever the worker says' }));
      expect(done.status, what).toBe(422);
      expect(done.body.error.code, what).toBe('bundle_invalid');
      expect((await ok('GET', `/v1/jobs/${jobId}`, key)).state, what).toBe('running');
      await ok('POST', `/v1/jobs/${jobId}/cancel`, key);
    }

    const jobId = await submitHls();
    const [lease] = await claim(w, 1, 1);
    const good = await fakeBundle();
    expect((await http('POST', '/v1/worker/complete', w.token, await uploadBytes(w, lease, good.bytes, { segments: 999, acodec: 'aac' }))).status).toBe(200);
    const job = await ok('GET', `/v1/jobs/${jobId}`, key);
    // What is published is what the coordinator measured, not what the worker claimed.
    expect(job.result.media).toMatchObject({ container: 'hls', bundle: 'zip', entry: 'master.m3u8', verified: true, files: 13, segments: 8, duration_seconds: 7, acodec: 'aac' });
    expect(job.result.media.renditions.map((r: any) => [r.height, r.segments])).toEqual([[360, 2], [480, 2], [720, 2], [1080, 2]]);

    const dl = await ok('POST', `/v1/jobs/${jobId}/result-url`, key);
    expect(dl).toMatchObject({ kind: 'hls-bundle', content_type: 'application/zip', md5: md5(good.bytes) });
    expect(dl.filename.endsWith('.hls.zip')).toBe(true);
    const got = new Uint8Array(await (await fetch(dl.url)).arrayBuffer());
    expect(md5(got)).toBe(dl.md5);

    const pv = await ok('POST', `/v1/jobs/${jobId}/preview-url`, key);
    expect(pv).toMatchObject({ kind: 'hls', content_type: 'application/vnd.apple.mpegurl' });
    // A player has no key and no cookie: the URL alone is the credential.
    const master = await fetch(pv.url);
    expect(master.status).toBe(200);
    expect(master.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    expect(await master.text()).toBe(good.files['master.m3u8']!);
    const variant = await fetch(new URL('720p.m3u8', pv.url));
    expect(await variant.text()).toBe(good.files['720p.m3u8']!);
    const seg = await fetch(new URL('720p-000001.ts', pv.url));
    expect(seg.headers.get('content-type')).toBe('video/mp2t');
    expect(await seg.text()).toBe(good.files['720p-000001.ts']!);
    expect((await fetch(new URL('999p-000000.ts', pv.url))).status).toBe(404);
    expect((await fetch(new URL('..%2Fsecret', pv.url))).status).toBe(404);
    // A token is for one job and one expiry: changing either breaks the signature.
    const [, token] = /\/v1\/preview\/([^/]+)\//.exec(pv.url)!;
    const [tJob, tExp, tSig] = token!.split('.');
    for (const forged of [`${tJob}.${Number(tExp) + 60}.${tSig}`, `job_someoneelse00000000.${tExp}.${tSig}`, `${tJob}.${tExp}.${'0'.repeat(64)}`]) {
      expect((await fetch(`${s.url}/v1/preview/${forged}/master.m3u8`)).status).toBe(403);
    }
    const past = Math.floor(Date.now() / 1000) - 5;
    const expiredSig = new Bun.CryptoHasher('sha256', 'test-secret').update(`preview\n${tJob}\n${past}`).digest('hex');
    const late = await fetch(`${s.url}/v1/preview/${tJob}.${past}.${expiredSig}/master.m3u8`);
    expect(late.status).toBe(403);
    expect(((await late.json()) as any).error.code).toBe('url_expired');

    // Nothing of it is reachable from another account, by REST or by MCP.
    for (const [method, path] of [['POST', `/v1/jobs/${jobId}/preview-url`], ['POST', `/v1/jobs/${jobId}/result-url`], ['GET', `/v1/jobs/${jobId}/receipt`], ['GET', `/v1/groups/${job.group_id}/receipt`], ['POST', `/v1/jobs/${jobId}/retry`]] as const) {
      expect((await http(method, path, other)).status, path).toBe(404);
    }
    for (const tool of ['queue_preview', 'queue_receipt', 'queue_retry', 'queue_result']) {
      expect((await mcpCall(tool, { job_id: jobId }, other)).isError, tool).toBe(true);
    }
    // A preview stops with the result's retention.
    await raw`update jobs set output_deleted_at = now() where id = ${jobId}`;
    expect((await fetch(pv.url)).status).toBe(404);
    expect((await http('POST', `/v1/jobs/${jobId}/preview-url`, key)).status).toBe(410);
    await settle();
  });

  test('REST and MCP offer the same operations with the same answers', async () => {
    const key = await tenant();
    const tools = (await ok('POST', '/mcp', '', { jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools as any[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      'queue_account', 'queue_cancel', 'queue_create_input', 'queue_finalize_input', 'queue_limits', 'queue_list_groups', 'queue_preview',
      'queue_quote', 'queue_receipt', 'queue_result', 'queue_retry', 'queue_status', 'queue_submit', 'queue_tools', 'queue_upload_url',
    ]);
    for (const t of tools) expect(t.inputSchema.additionalProperties, t.name).toBe(false);
    await priced(async () => {
      const id = await input(key);
      const jobs = [{ input_id: id, preset: 'h264-720p' }];
      const q = await mcpCall('queue_quote', { jobs, max_cost_usd: '0.03', idempotency_key: 'mcp-quote-1' }, key);
      expect(q.structuredContent).toMatchObject({ total_usd: '0.010001', max_cost_usd: '0.030000', charge: { status: 'not_charged' } });
      expect((await ok('GET', `/v1/quotes/${q.structuredContent.quote_id}`, key)).total_micros).toBe(JOB);
      expect((await mcpCall('queue_quote', { jobs, max_cost_usd: '0.01' }, key))).toMatchObject({ isError: true, structuredContent: { error: { code: 'cost_cap_exceeded' } } });
      expect((await mcpCall('queue_submit', { jobs, idempotency_key: 'mcp-submit-1' }, key)).structuredContent.error.code).toBe('cost_cap_required');
      const g = (await mcpCall('queue_submit', { jobs, quote_id: q.structuredContent.quote_id, idempotency_key: 'mcp-submit-1' }, key)).structuredContent;
      expect(g.cost).toMatchObject({ quoted_micros: JOB, max_cost_micros: 30_000 });
      const jobId = g.jobs[0].id as string;
      expect((await mcpCall('queue_receipt', { job_id: jobId }, key)).structuredContent.error.code).toBe('not_final');
      await mcpCall('queue_cancel', { job_id: jobId }, key);
      const retried = (await mcpCall('queue_retry', { job_id: jobId, idempotency_key: 'mcp-retry-1' }, key)).structuredContent;
      expect(retried).toMatchObject({ retry_of: jobId, job: { state: 'queued' }, cost: { chain_quoted_micros: 2 * JOB } });
      expect((await mcpCall('queue_retry', { job_id: jobId, idempotency_key: 'mcp-retry-1' }, key)).structuredContent).toMatchObject({ replayed: true, job: { id: retried.job.id } });
      // Over the maximum by MCP exactly as by REST.
      await mcpCall('queue_cancel', { job_id: retried.job.id }, key);
      expect((await mcpCall('queue_retry', { job_id: jobId }, key)).structuredContent.error.code).toBe('cost_cap_exceeded');
      expect((await http('POST', `/v1/jobs/${jobId}/retry`, key, {})).body.error.code).toBe('cost_cap_exceeded');
      const viaMcp = (await mcpCall('queue_receipt', { group_id: g.id }, key)).structuredContent;
      expect(viaMcp).toEqual(await ok('GET', `/v1/groups/${g.id}/receipt`, key));
      expect((await mcpCall('queue_receipt', { job_id: jobId }, key)).structuredContent).toEqual(await ok('GET', `/v1/jobs/${jobId}/receipt`, key));
      expect((await mcpCall('queue_preview', { job_id: jobId }, key)).structuredContent.error.code).toBe('no_result');
      expect((await http('POST', `/v1/jobs/${jobId}/preview-url`, key)).body.error.code).toBe('no_result');
    });
    await settle();
  });

  // --------------------------------------------------------------- billing

  test('beyond the free allowance a batch is paid from the c0mpute balance, exactly once', async () => {
    await priced(async () => {
      // A person signs in, is approved, and makes a key: an account bound to their c0mpute user id.
      const b = browser();
      await b.signIn('u_payer', 'Payer');
      const who = (await b.req('GET', '/v1/whoami')).body;
      await ok('PATCH', `/v1/admin/tenants/${who.tenantId}`, ADMIN, { approved: true });
      const key = (await b.req('POST', '/v1/keys', { label: 'pay' })).body.api_key as string;
      const id = await input(key);
      const job = { input_id: id, preset: 'h264-720p' };
      const groups = async () => (await ok('GET', '/v1/groups', key)).groups.length;
      const account = () => ok('GET', '/v1/account', key);
      const w = await worker(8);

      expect(await account()).toMatchObject({ priced: true, free_monthly_micros: 25_000, used_this_month_micros: 0, free_remaining_usd: '0.025000', credit_micros: 0, billing: { connected: false } });
      expect((await ok('GET', '/v1/limits', '')).pricing).toMatchObject({ priced: true, free_monthly_usd: '0.025000', paid_from: 'c0mpute balance' });

      // Inside the allowance: nothing is asked for and nothing is taken.
      const free = await ok('POST', '/v1/groups', key, { jobs: [job, job], max_cost_usd: '1' });
      expect(free.cost).toMatchObject({ quoted_micros: 2 * JOB, payment: 'none', due_micros: 0, charge: { status: 'not_charged', charged_micros: 0 } });
      expect(await account()).toMatchObject({ used_this_month_micros: 2 * JOB, free_remaining_micros: 25_000 - 2 * JOB });
      // A quote says what the next job would take from the balance: the part the allowance does not cover.
      const DUE = 3 * JOB - 25_000;
      expect(await ok('POST', '/v1/quotes', key, { jobs: [job] })).toMatchObject({ total_micros: JOB, free_micros: JOB - DUE, due_micros: DUE, charge: { status: 'not_charged' } });

      // Past the allowance without billing connected: refused, and nothing is created.
      const none = await http('POST', '/v1/groups', key, { jobs: [job], max_cost_usd: '1' });
      expect(none.status).toBe(402);
      expect(none.body.error).toMatchObject({ code: 'billing_required', details: { due_micros: DUE } });
      expect(await groups()).toBe(1);

      // Connecting billing is its own step: it asks c0mpute for "billing", and the key is kept, not revoked.
      const revokedBefore = c0mpute.revoked;
      const start = await b.req('GET', '/auth/c0mpute?billing=1');
      const to = new URL(start.location);
      expect(to.searchParams.get('scope')!.split(' ').sort()).toEqual(['billing', 'profile']);
      const code = c0mpute.approve({ sub: 'u_payer', name: 'Payer', challenge: to.searchParams.get('code_challenge')!, redirect: to.searchParams.get('redirect_uri')! });
      await b.req('GET', `/auth/c0mpute/callback?code=${code}&state=${to.searchParams.get('state')}`);
      expect(c0mpute.revoked).toBe(revokedBefore);
      expect((await account()).billing.connected).toBe(true);
      // The key is sealed where it is kept, and the operator's account list never carries it.
      const stored = (await raw`select billing_token from tenants where id = ${who.tenantId}`)[0]!.billing_token as string;
      expect(stored.startsWith('v1.')).toBe(true);
      expect(stored).not.toContain('c0k_');
      const listed = (await ok('GET', '/v1/admin/tenants', ADMIN)).tenants.find((t: any) => t.id === who.tenantId);
      expect(listed).toMatchObject({ billing_connected: true });
      expect('billing_token' in listed).toBe(false);
      expect('billing_token' in (await ok('PATCH', `/v1/admin/tenants/${who.tenantId}`, ADMIN, { approved: true }))).toBe(false);

      // An empty balance: the batch is canceled, nothing ran, nothing is billable, and the answer says where to add funds.
      c0mpute.balances.set('u_payer', 0);
      const broke = await http('POST', '/v1/groups', key, { jobs: [job], max_cost_usd: '1' });
      expect(broke.status).toBe(402);
      expect(broke.body.error).toMatchObject({ code: 'insufficient_balance', details: { due_micros: DUE, due_usd: microsOf(DUE), top_up_url: `${C0}/checkout`, balance_micros: 0 } });
      const refused = await ok('GET', `/v1/groups/${broke.body.error.details.group_id}`, key);
      expect(refused).toMatchObject({ counts: { canceled: 1 }, cost: { payment: 'refused', charge: { status: 'payment_refused', charged_micros: 0 } } });
      expect(refused.jobs[0].error.code).toBe('payment_refused');
      expect((await account()).used_this_month_micros).toBe(2 * JOB);
      expect(c0mpute.charges.size).toBe(0);

      // With funds: charged exactly what was due, and only then can a worker take the job.
      c0mpute.balances.set('u_payer', 1_000_000);
      const head = { 'Idempotency-Key': 'paid-batch-0001' };
      const paid = await http('POST', '/v1/groups', key, { jobs: [job], max_cost_usd: '1' }, head);
      expect(paid.status).toBe(201);
      expect(paid.body.cost).toMatchObject({ payment: 'paid', due_micros: 0, charge: { status: 'charged', charged_micros: DUE, charged_usd: microsOf(DUE) } });
      expect(c0mpute.balances.get('u_payer')).toBe(1_000_000 - DUE);
      expect([...c0mpute.charges.values()]).toEqual([{ sub: 'u_payer', micros: DUE, kind: 'queue.job' }]);
      // The same submission again is the same batch and no second charge.
      const again = await http('POST', '/v1/groups', key, { jobs: [job], max_cost_usd: '1' }, head);
      expect([again.status, again.body.id]).toEqual([200, paid.body.id]);
      expect(c0mpute.charges.size).toBe(1);
      expect(c0mpute.balances.get('u_payer')).toBe(1_000_000 - DUE);
      const leases = await claim(w, 8, 8);
      expect(leases.length).toBe(3);
      const receipt = await ok('GET', `/v1/groups/${paid.body.id}/receipt`, key);
      expect(receipt).toMatchObject({ charge: { status: 'charged', charged_micros: DUE }, totals: { charged_micros: DUE, charged_usd: microsOf(DUE) } });

      // A job that fails is not billable: what was paid for it becomes credit, and the next job uses it.
      const mine = leases.find((l) => l.job_id === paid.body.jobs[0].id)!;
      await ok('POST', '/v1/worker/fail', w.token, { attempt_id: mine.attempt_id, token: mine.token, code: 'corrupt_input', message: 'bad' });
      expect(await account()).toMatchObject({ used_this_month_micros: 2 * JOB, paid_total_micros: DUE, credit_micros: DUE, credit_usd: microsOf(DUE) });
      const onCredit = await ok('POST', '/v1/groups', key, { jobs: [job], max_cost_usd: '1' });
      expect(onCredit.cost).toMatchObject({ payment: 'none', charge: { status: 'not_charged' } });
      expect(c0mpute.charges.size).toBe(1);
      expect((await account()).credit_micros).toBe(0);

      // c0mpute does not answer: the batch is held, not lost and not run, and paying later charges it once.
      c0mpute.down = true;
      const held = await http('POST', '/v1/groups', key, { jobs: [job], max_cost_usd: '1' });
      c0mpute.down = false;
      expect(held.status).toBe(503);
      expect(held.body.error).toMatchObject({ code: 'billing_unavailable', details: { due_micros: JOB } });
      const gid = held.body.error.details.group_id as string;
      let view = await ok('GET', `/v1/groups/${gid}`, key);
      expect(view).toMatchObject({ counts: { queued: 1 }, cost: { payment: 'pending', due_micros: JOB, charge: { status: 'payment_pending' } } });
      expect(view.jobs[0].waiting.code).toBe('payment_pending');
      expect((await claim(w, 8, 8)).map((l) => l.job_id)).toEqual([onCredit.jobs[0].id]);
      // Another account cannot pay for it, see it, or learn anything from trying.
      expect((await http('POST', `/v1/groups/${gid}/pay`, await tenant())).status).toBe(404);
      const [p1, p2] = await Promise.all([http('POST', `/v1/groups/${gid}/pay`, key), http('POST', `/v1/groups/${gid}/pay`, key)]);
      expect([p1.status, p2.status]).toEqual([200, 200]);
      view = await ok('GET', `/v1/groups/${gid}`, key);
      expect(view.cost).toMatchObject({ payment: 'paid', charge: { status: 'charged', charged_micros: JOB } });
      expect(c0mpute.charges.size).toBe(2);
      expect(c0mpute.balances.get('u_payer')).toBe(1_000_000 - DUE - JOB);
      expect(Number((await raw`select count(*)::int as n from charges where group_id = ${gid}`)[0]!.n)).toBe(1);
      expect((await claim(w, 8, 8)).map((l) => l.job_id)).toEqual([view.jobs[0].id]);

      // A retry is paid for like any other work, and by MCP the account reads the same as by REST.
      await ok('POST', `/v1/jobs/${view.jobs[0].id}/cancel`, key);
      expect((await account()).credit_micros).toBe(JOB);
      const retried = await ok('POST', `/v1/jobs/${view.jobs[0].id}/retry`, key, {});
      expect(retried.cost.charge.status).toBe('not_charged');
      expect(c0mpute.charges.size).toBe(2);
      expect((await mcpCall('queue_account', {}, key)).structuredContent).toEqual(await account());

      // Disconnecting gives the key back to c0mpute and forgets it.
      const off = await ok('POST', '/v1/account/billing/disconnect', key);
      expect(off.billing.connected).toBe(false);
      expect(c0mpute.revoked).toBe(revokedBefore + 1);
      expect((await raw`select billing_token from tenants where id = ${who.tenantId}`)[0]!.billing_token).toBeNull();
      expect((await http('POST', '/v1/groups', key, { jobs: [job, job], max_cost_usd: '1' })).body.error.code).toBe('billing_required');
      await settle();
    }, 25_000);
  });

  test('a key c0mpute no longer accepts is dropped, and an unpriced queue never asks for payment', async () => {
    await priced(async () => {
      const b = browser();
      await b.signIn('u_lapsed', 'Lapsed');
      const who = (await b.req('GET', '/v1/whoami')).body;
      await ok('PATCH', `/v1/admin/tenants/${who.tenantId}`, ADMIN, { approved: true });
      const key = (await b.req('POST', '/v1/keys', { label: 'pay' })).body.api_key as string;
      const start = await b.req('GET', '/auth/c0mpute?billing=1');
      const to = new URL(start.location);
      const code = c0mpute.approve({ sub: 'u_lapsed', name: 'Lapsed', challenge: to.searchParams.get('code_challenge')!, redirect: to.searchParams.get('redirect_uri')! });
      await b.req('GET', `/auth/c0mpute/callback?code=${code}&state=${to.searchParams.get('state')}`);
      expect((await ok('GET', '/v1/account', key)).billing.connected).toBe(true);
      // The person revoked the app at c0mpute.
      for (const [k, u] of c0mpute.live) if (u.sub === 'u_lapsed') c0mpute.live.delete(k);
      const job = { input_id: await input(key), preset: 'h264-720p' };
      const r = await http('POST', '/v1/groups', key, { jobs: [job], max_cost_usd: '1' });
      expect(r.status).toBe(402);
      expect(r.body.error).toMatchObject({ code: 'billing_required', details: { due_micros: JOB } });
      expect(r.body.error.details.connect_url).toContain('/auth/c0mpute?billing=1');
      expect((await ok('GET', '/v1/account', key)).billing.connected).toBe(false);
    }, 0);
    // No prices: no allowance to speak of, no payment, whatever was or was not connected.
    const key = await tenant();
    const g = await ok('POST', '/v1/groups', key, { jobs: [{ input_id: await input(key), preset: 'h264-720p' }] });
    expect(g.cost).toMatchObject({ payment: 'none', quoted_micros: 0, charge: { status: 'not_charged' } });
    expect(await ok('GET', '/v1/account', key)).toMatchObject({ priced: false, used_this_month_micros: 0, credit_micros: 0 });
    await settle();
  });

  // ------------------------------------------------------------ tool pages

  test('every tool has a page of its own and says whether a worker can run it', async () => {
    await settle(); // no worker of an earlier test may count as online
    const ids = ['transcode', 'hls', 'audio', 'thumbnails', 'transcribe', 'speak', 'ocr'];
    const before = (await ok('GET', '/v1/tools', '')).tools as any[];
    expect(before.map((t) => t.id)).toEqual(ids);
    for (const t of before) {
      expect(t).toMatchObject({ path: `/${t.id}`, available: false, presets_online: [] });
      expect(t.presets.length).toBeGreaterThan(0);
      expect(t.title.length * t.summary.length * t.accept.length * t.output.length).toBeGreaterThan(0);
      // The page is the app shell at the tool's own path.
      const page = await fetch(s.url + t.path);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toContain('text/html');
      expect(await page.text()).toContain('id="view"');
    }
    expect((await fetch(`${s.url}/no-such-tool`)).status).toBe(404);
    // Every preset belongs to exactly one tool, and the tools between them hold every preset.
    const l = await ok('GET', '/v1/limits', '');
    expect(l.tools.map((t: any) => t.id)).toEqual(ids);
    expect(l.tools.flatMap((t: any) => t.presets).sort()).toEqual(l.presets.map((p: any) => p.id).sort());
    for (const p of l.presets) expect(ids).toContain(p.tool);
    expect(l.presets.find((p: any) => p.id === 'audio-mp3@1')).toMatchObject({ tool: 'audio', input: 'audio', audio_codec: 'mp3', video_codec: null, ext: 'mp3', requires: ['libmp3lame'] });
    expect(l.presets.find((p: any) => p.id === 'ocr-text@1')).toMatchObject({ tool: 'ocr', kind: 'ocr', input: 'document', requires: ['bin:tesseract', 'bin:pdftoppm'], requires_encoders: [] });
    expect(JSON.stringify(l.presets)).not.toContain('{sheet_fps}');

    // Availability follows the workers that are online, preset by preset.
    await worker(1, ['ocr-text@1', 'audio-mp3@1']);
    const after = Object.fromEntries(((await ok('GET', '/v1/tools', '')).tools as any[]).map((t) => [t.id, t]));
    expect(after.ocr).toMatchObject({ available: true, presets_online: ['ocr-text@1'] });
    expect(after.audio).toMatchObject({ available: true, presets_online: ['audio-mp3@1'] });
    expect(after.transcode.available).toBe(false);
    expect(after.thumbnails.available).toBe(false);
    // The same answer by MCP.
    const key = await tenant();
    expect((await mcpCall('queue_tools', {}, key)).structuredContent.tools).toEqual(Object.values(after));
    // A job for a tool nobody can run waits, and says why.
    const g = await ok('POST', '/v1/groups', key, { jobs: [{ input_id: await input(key), preset: 'poster-jpg' }] });
    expect(g.jobs[0]).toMatchObject({ tool: 'thumbnails', preset: 'poster-jpg@1', state: 'queued', waiting: { code: 'no_compatible_worker' } });
    await settle();
  });

  test('recovery runs with no workers polling, and state survives a coordinator restart', async () => {
    const key = await tenant();
    const g = await submit(key, 2);
    const w = await worker(2);
    const [l0, l1] = await claim(w, 2, 2);
    const cfg = s.cfg;
    await s.stop(); // coordinator goes away while both jobs run
    await sleep(300);
    s = await startServer({ ...cfg, reapIntervalMs: 200 });
    // One worker renews its still-valid lease after the restart and completes.
    expect((await ok('POST', '/v1/worker/renew', w.token, { leases: [{ attempt_id: l0.attempt_id, token: l0.token }] })).leases[0].ok).toBe(true);
    expect((await complete(w, l0)).status).toBe(200);
    // The other never comes back: the timer recovers it with nobody polling.
    await sleep(2200);
    const view = await ok('GET', `/v1/groups/${g.id}`, key);
    expect(view.counts).toMatchObject({ succeeded: 1, queued: 1, running: 0 });
    expect(view.jobs.find((j: any) => j.id === l1.job_id).error.code).toBe('lease_lost');
    await settle();
  }, 15_000);

  (hasFfmpeg ? test : test.skip)('end to end: real workers transcode good files, a corrupt one fails once, a killed worker is covered', async () => {
    await s.stop();
    s = await startServer({ ...s.cfg, leaseSeconds: 4, renewSeconds: 1, reapIntervalMs: 500, claimLimit: 1 });
    const key = await tenant();
    const clip = join(dir, 'good.mp4');
    const gen = Bun.spawnSync(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', clip]);
    expect(gen.exitCode).toBe(0);
    const good = await input(key, new Uint8Array(await Bun.file(clip).arrayBuffer()));
    const corrupt = await input(key, new Uint8Array(4096).fill(7));
    const playlist = await input(key, '#EXTM3U\n#EXTINF:1,\n/etc/hostname\n');
    const g = await ok('POST', '/v1/groups', key, {
      jobs: [{ input_id: good, preset: 'h264-720p' }, { input_id: corrupt, preset: 'h264-720p' }, { input_id: good, preset: 'h264-480p' }, { input_id: playlist, preset: 'h264-720p' }, { input_id: good, preset: 'h264-720p' }],
    });
    const mk = async () => {
      const w = await ok('POST', '/v1/admin/workers', ADMIN, { name: `real-${++n}`, slots_ceiling: 1 });
      return runWorker({ url: s.url, token: w.worker_token, slots: 1, pollMs: 200, tmpDir: join(dir, 'work'), log: () => {} });
    };
    const doomed = await mk();
    for (let i = 0; i < 100 && doomed.active() === 0; i++) await sleep(50);
    await doomed.kill(); // stops mid-job without a word
    const [w1, w2] = [await mk(), await mk()];
    let view: any;
    for (let i = 0; i < 240; i++) {
      view = await ok('GET', `/v1/groups/${g.id}`, key);
      if (view.done) break;
      await sleep(500);
    }
    expect(view.done).toBe(true);
    expect(view.counts).toMatchObject({ succeeded: 3, failed: 2 });
    expect(view.jobs[1]).toMatchObject({ state: 'failed', attempts: 1, error: { code: 'corrupt_input' } });
    expect(view.jobs[3]).toMatchObject({ state: 'failed', attempts: 1, error: { code: 'unsupported_input' } });
    expect(view.jobs[0].result.media).toMatchObject({ vcodec: 'h264', height: 720, acodec: 'aac' });
    expect(view.jobs[2].result.media).toMatchObject({ vcodec: 'h264', height: 480 });
    // Download one result and decode it.
    const dl = await ok('POST', `/v1/jobs/${view.jobs[0].id}/result-url`, key);
    const outFile = join(dir, 'result.mp4');
    await Bun.write(outFile, await fetch(dl.url));
    expect(md5(new Uint8Array(await Bun.file(outFile).arrayBuffer()))).toBe(dl.md5);
    const dec = Bun.spawnSync(['ffmpeg', '-v', 'error', '-i', outFile, '-f', 'null', '-']);
    expect(dec.exitCode).toBe(0);
    expect(dec.stderr.toString()).toBe('');
    const attempts = (await raw`select a.state from attempts a join jobs j on j.id = a.job_id where j.group_id = ${g.id}`).map((a) => a.state);
    expect(attempts.filter((x) => x === 'expired').length).toBe(1); // the killed worker's job, finished by another
    await Promise.all([w1.drain(), w2.drain()]);
    const o = await ok('GET', '/v1/admin/overview', ADMIN);
    expect(o.succeeded_24h.exec_ms).toBeGreaterThan(0);
    expect(o.bytes_transferred.bytes_out).toBeGreaterThan(0);
  }, 180_000);

  (hasFfmpeg ? test : test.skip)('end to end: a real worker makes an HLS bundle and a 4K AV1 file that play, download and preview', async () => {
    const encoders = parseEncoders(Bun.spawnSync(['ffmpeg', '-hide_banner', '-encoders']).stdout.toString());
    // A worker carries 4K AV1 when FFmpeg has SVT-AV1 and the machine has the memory for one
    // encode. The test submits it only when that memory is also free right now.
    const av1Preset = findPreset('video-4k-av1')!;
    const carriesAv1 = runnablePresets(encoders, Math.floor(totalmem() / 1024 ** 2)).some((p) => presetId(p) === presetId(av1Preset));
    // C0Q_TEST_SKIP_4K=1: for a shared machine where free memory is no promise (swap full, an OOM daemon).
    const hasAv1 = carriesAv1 && !process.env.C0Q_TEST_SKIP_4K && freemem() >= (av1Preset.minMemoryMb + 1024) * 1024 ** 2;
    if (!hasAv1) console.warn(`4K AV1 half skipped: libsvtav1 ${encoders.includes('libsvtav1') ? 'present' : 'missing'}, ${Math.round(freemem() / 1024 ** 2)} MiB free, ${av1Preset.minMemoryMb + 1024} needed`);
    const key = await tenant();
    // Seven seconds, so every rendition has a full six-second segment and a short one.
    const long = join(dir, 'seven.mp4');
    const short = join(dir, 'one.mp4');
    const make = (out: string, secs: number) => Bun.spawnSync(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=320x240:rate=24:duration=${secs}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${secs}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', out]);
    expect(make(long, 7).exitCode).toBe(0);
    expect(make(short, 1).exitCode).toBe(0);
    const longBytes = new Uint8Array(await Bun.file(long).arrayBuffer());
    const hlsInput = await input(key, longBytes);
    const av1Input = await input(key, new Uint8Array(await Bun.file(short).arrayBuffer()));
    const g = await ok('POST', '/v1/groups', key, {
      jobs: [{ input_id: hlsInput, preset: 'hls' }, ...(hasAv1 ? [{ input_id: av1Input, preset: 'video-4k-av1' }] : [])],
    }, { 'Idempotency-Key': 'e2e-hls-av1-1' });
    const reg = await ok('POST', '/v1/admin/workers', ADMIN, { name: `real-${++n}`, slots_ceiling: 1 });
    const w = await runWorker({ url: s.url, token: reg.worker_token, slots: 1, threads: 4, pollMs: 200, tmpDir: join(dir, 'work'), log: () => {} });
    // The worker told the coordinator what this FFmpeg can encode, and carries exactly that.
    const enrolled = (await ok('GET', '/v1/admin/workers', ADMIN)).workers.find((x: any) => x.id === reg.worker_id);
    expect(enrolled.presets).toContain('hls@1');
    expect(enrolled.presets.includes('video-4k-av1@1')).toBe(carriesAv1);
    expect(enrolled.hardware.encoders).toContain('libx264');
    let view: any;
    for (let i = 0; i < 400; i++) {
      view = await ok('GET', `/v1/groups/${g.id}`, key);
      if (view.done) break;
      await sleep(500);
    }
    await w.drain();
    expect(view.jobs.map((j: any) => [j.preset, j.state, j.error?.message])).toEqual([['hls@1', 'succeeded', undefined], ...(hasAv1 ? [['video-4k-av1@1', 'succeeded', undefined]] : [])]);

    // ---- HLS: the bundle, its checksum, and that a player can play it.
    const hlsJob = view.jobs[0];
    expect(hlsJob.result.media).toMatchObject({ container: 'hls', bundle: 'zip', entry: 'master.m3u8', vcodec: 'h264', acodec: 'aac', verified: true, files: 13, segments: 8 });
    expect(hlsJob.result.media.renditions.map((r: any) => [r.width, r.height, r.segments])).toEqual([[640, 360, 2], [854, 480, 2], [1280, 720, 2], [1920, 1080, 2]]);
    expect(Math.abs(hlsJob.result.media.duration_seconds - 7)).toBeLessThan(0.5);
    const dl = await ok('POST', `/v1/jobs/${hlsJob.id}/result-url`, key);
    const zip = new Uint8Array(await (await fetch(dl.url)).arrayBuffer());
    expect(zip.byteLength).toBe(dl.size_bytes);
    expect(md5(zip)).toBe(dl.md5);
    expect(md5(zip)).toBe(hlsJob.result.md5);
    const entries = await readZipDirectory(zip.byteLength, async (a, b) => zip.subarray(a, b));
    expect(entries[0]!.name).toBe('master.m3u8');
    const out = join(dir, 'unpacked');
    mkdirSync(out);
    for (const e of entries) {
      const { start, end } = entryRange(e);
      writeFileSync(join(out, e.name), zip.subarray(start, end));
    }
    const masterText = await Bun.file(join(out, 'master.m3u8')).text();
    expect(masterText.match(/#EXT-X-STREAM-INF/g)!.length).toBe(4);
    expect(masterText).toContain('RESOLUTION=1920x1080\n1080p.m3u8');
    for (const [height, width] of [[360, 640], [1080, 1920]]) {
      // Every frame of the rendition decodes, and it is what the ladder says.
      const dec = Bun.spawnSync(['ffmpeg', '-v', 'error', '-allowed_extensions', 'ALL', '-i', join(out, `${height}p.m3u8`), '-f', 'null', '-']);
      expect(dec.stderr.toString()).toBe('');
      expect(dec.exitCode).toBe(0);
      const info = JSON.parse(Bun.spawnSync(['ffprobe', '-v', 'error', '-allowed_extensions', 'ALL', '-print_format', 'json', '-show_streams', '-show_format', join(out, `${height}p.m3u8`)]).stdout.toString());
      const v = info.streams.find((x: any) => x.codec_type === 'video');
      expect([v.codec_name, v.width, v.height, v.pix_fmt]).toEqual(['h264', width, height, 'yuv420p']);
      expect(info.streams.find((x: any) => x.codec_type === 'audio').codec_name).toBe('aac');
      expect(Math.abs(Number(info.format.duration) - 7)).toBeLessThan(0.5);
    }
    // Segments start on a keyframe: a player can switch rendition at every boundary.
    const key0 = JSON.parse(Bun.spawnSync(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_frames', '-read_intervals', '%+#1', '-print_format', 'json', join(out, '720p-000001.ts')]).stdout.toString());
    expect(key0.frames[0].key_frame).toBe(1);
    // The preview serves the same bytes straight from the stored ZIP.
    const pv = await ok('POST', `/v1/jobs/${hlsJob.id}/preview-url`, key);
    expect(await (await fetch(pv.url)).text()).toBe(masterText);
    const seg = new Uint8Array(await (await fetch(new URL('1080p-000000.ts', pv.url))).arrayBuffer());
    expect(md5(seg)).toBe(md5(new Uint8Array(await Bun.file(join(out, '1080p-000000.ts')).arrayBuffer())));
    // A real player, over HTTP, with nothing but the URL. Not spawnSync: this process is the server.
    const player = Bun.spawn(['ffmpeg', '-v', 'error', '-i', pv.url, '-t', '2', '-f', 'null', '-'], { stdout: 'ignore', stderr: 'pipe' });
    const playerErr = await new Response(player.stderr).text();
    expect(await player.exited).toBe(0);
    expect(playerErr).toBe('');

    const receipt = await ok('GET', `/v1/jobs/${hlsJob.id}/receipt`, key);
    expect(receipt).toMatchObject({
      receipt: 'job', state: 'succeeded', preset: 'hls@1', batch_charged_micros: 0, charge: { status: 'not_charged' },
      input: { input_id: hlsInput, size_bytes: longBytes.byteLength, md5: md5(longBytes) },
      output: { size_bytes: zip.byteLength, md5: md5(zip) },
    });
    expect(receipt.attempts).toBeGreaterThanOrEqual(1); // a lapsed lease on a busy machine is a second attempt, not an error
    expect(receipt.usage.exec_ms).toBeGreaterThan(0);
    expect(receipt.usage.bytes_in).toBe(longBytes.byteLength);
    expect(receipt.usage.bytes_out).toBe(zip.byteLength);

    // ---- AV1: a real 3840x2160 AV1 file.
    if (hasAv1) {
      const av1Job = view.jobs[1];
      expect(av1Job.result.media).toMatchObject({ container: 'mp4', vcodec: 'av1', acodec: 'aac', width: 3840, height: 2160 });
      const a = await ok('POST', `/v1/jobs/${av1Job.id}/result-url`, key);
      expect(a.filename.endsWith('.video-4k-av1.mp4')).toBe(true);
      const file = join(dir, 'result-av1.mp4');
      await Bun.write(file, await fetch(a.url));
      expect(md5(new Uint8Array(await Bun.file(file).arrayBuffer()))).toBe(a.md5);
      const info = JSON.parse(Bun.spawnSync(['ffprobe', '-v', 'error', '-print_format', 'json', '-show_streams', file]).stdout.toString());
      const v = info.streams.find((x: any) => x.codec_type === 'video');
      expect([v.codec_name, v.width, v.height, v.pix_fmt]).toEqual(['av1', 3840, 2160, 'yuv420p']);
      const dec = Bun.spawnSync(['ffmpeg', '-v', 'error', '-i', file, '-f', 'null', '-']);
      expect(dec.stderr.toString()).toBe('');
      expect(dec.exitCode).toBe(0);
      const apv = await ok('POST', `/v1/jobs/${av1Job.id}/preview-url`, key);
      expect(apv).toMatchObject({ kind: 'file', content_type: 'video/mp4' });
      const part = await fetch(apv.url, { headers: { range: 'bytes=0-99' } });
      expect(part.status).toBe(206);
      expect(part.headers.get('content-type')).toBe('video/mp4');
      expect(part.headers.get('content-disposition')).toBeNull(); // shown in the page, not saved
    }
    const total = await ok('GET', `/v1/groups/${g.id}/receipt`, key);
    expect(total).toMatchObject({ final: true, totals: { jobs: hasAv1 ? 2 : 1, succeeded: hasAv1 ? 2 : 1, failed: 0, charged_micros: 0 } });
  }, 420_000);

  (hasFfmpeg ? test : test.skip)('end to end: audio, thumbnail and OCR jobs make what their tool promises', async () => {
    const hasOcr = !!Bun.which('tesseract') && !!Bun.which('pdftoppm');
    // CI installs Tesseract and says so: there, a missing OCR run is a failure, not a skip.
    if (process.env.C0Q_TEST_REQUIRE_OCR) expect(hasOcr).toBe(true);
    if (!hasOcr) console.warn('OCR half skipped: tesseract or pdftoppm is not installed');
    const key = await tenant();
    const run = (cmd: string[]) => Bun.spawnSync(cmd);
    const bytesOf = async (path: string) => new Uint8Array(await Bun.file(path).arrayBuffer());
    const video = join(dir, 'tools.mp4');
    const sound = join(dir, 'tools.m4a');
    expect(run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=7', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', video]).exitCode).toBe(0);
    expect(run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=3', '-c:a', 'aac', sound]).exitCode).toBe(0);
    const videoIn = await input(key, await bytesOf(video));
    const soundIn = await input(key, await bytesOf(sound));
    const jobs: { input_id: string; preset: string }[] = [
      { input_id: videoIn, preset: 'audio-mp3' }, { input_id: videoIn, preset: 'audio-wav-16k' }, { input_id: soundIn, preset: 'audio-opus' },
      { input_id: videoIn, preset: 'poster-jpg' }, { input_id: videoIn, preset: 'contact-sheet-jpg' },
      { input_id: soundIn, preset: 'poster-jpg' }, // sound has no picture: refused once, not retried
    ];
    if (hasOcr) {
      const font = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
      const page = (n: number, text: string) => {
        const out = join(dir, `page${n}.png`);
        const draw = `drawtext=text='${text}':fontsize=96:fontcolor=black:x=60:y=120${existsSync(font) ? `:fontfile=${font}` : ''}`;
        expect(run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=1600x360', '-vf', draw, '-frames:v', '1', out]).exitCode).toBe(0);
        return out;
      };
      const [p1, p2] = [page(1, 'HELLO QUEUE 2026'), page(2, 'SECOND PAGE HERE')];
      // Tesseract itself makes the PDF fixture: two image pages.
      writeFileSync(join(dir, 'pages.txt'), `${p1}\n${p2}\n`);
      expect(run(['tesseract', join(dir, 'pages.txt'), join(dir, 'scan'), 'pdf']).exitCode).toBe(0);
      jobs.push({ input_id: await input(key, await bytesOf(p1)), preset: 'ocr-text' }, { input_id: await input(key, await bytesOf(join(dir, 'scan.pdf'))), preset: 'ocr-text' }, { input_id: videoIn, preset: 'ocr-text' });
    }
    const g = await ok('POST', '/v1/groups', key, { jobs });
    const reg = await ok('POST', '/v1/admin/workers', ADMIN, { name: `real-${++n}`, slots_ceiling: 2 });
    const w = await runWorker({ url: s.url, token: reg.worker_token, slots: 2, threads: 2, pollMs: 200, tmpDir: join(dir, 'work'), log: () => {} });
    const enrolled = (await ok('GET', '/v1/admin/workers', ADMIN)).workers.find((x: any) => x.id === reg.worker_id);
    for (const id of ['audio-mp3@1', 'audio-m4a@1', 'audio-opus@1', 'audio-wav-16k@1', 'poster-jpg@1', 'contact-sheet-jpg@1']) expect(enrolled.presets).toContain(id);
    // A worker carries OCR exactly when both programs are installed.
    expect(enrolled.presets.includes('ocr-text@1')).toBe(hasOcr);
    expect(enrolled.hardware.programs.includes('tesseract')).toBe(!!Bun.which('tesseract'));
    let view: any;
    for (let i = 0; i < 240; i++) {
      view = await ok('GET', `/v1/groups/${g.id}`, key);
      if (view.done) break;
      await sleep(500);
    }
    await w.drain();
    const by = (i: number) => view.jobs[i];
    expect(view.jobs.slice(0, 6).map((j: any) => [j.preset, j.tool, j.state, j.error?.code])).toEqual([
      ['audio-mp3@1', 'audio', 'succeeded', undefined], ['audio-wav-16k@1', 'audio', 'succeeded', undefined], ['audio-opus@1', 'audio', 'succeeded', undefined],
      ['poster-jpg@1', 'thumbnails', 'succeeded', undefined], ['contact-sheet-jpg@1', 'thumbnails', 'succeeded', undefined],
      ['poster-jpg@1', 'thumbnails', 'failed', 'unsupported_input'],
    ]);
    expect(by(5)).toMatchObject({ attempts: 1, error: { message: 'the file has no video stream' } });

    /** Download a result, check its checksum, and return what ffprobe says about it. */
    const fetched = async (job: any, ext: string) => {
      const dl = await ok('POST', `/v1/jobs/${job.id}/result-url`, key);
      expect(dl.filename.endsWith(`.${ext}`)).toBe(true);
      const res = await fetch(dl.url);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const file = join(dir, `dl-${job.index}.${ext}`);
      await Bun.write(file, res);
      expect(md5(await bytesOf(file))).toBe(dl.md5);
      const probe = run(['ffprobe', '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
      return { dl, file, type: res.headers.get('content-type'), info: probe.exitCode === 0 ? JSON.parse(probe.stdout.toString()) : null };
    };
    const mp3 = await fetched(by(0), 'mp3');
    expect(mp3.type).toBe('audio/mpeg');
    expect(mp3.info.streams.map((x: any) => [x.codec_type, x.codec_name])).toEqual([['audio', 'mp3']]);
    expect(Math.abs(Number(mp3.info.format.duration) - 7)).toBeLessThan(0.5);
    expect(by(0).result.media).toMatchObject({ container: 'mp3', acodec: 'mp3', vcodec: null, width: null });
    const wav = await fetched(by(1), 'wav');
    expect(wav.info.streams[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '16000', channels: 1 });
    const opus = await fetched(by(2), 'opus');
    expect(opus.info.streams.map((x: any) => x.codec_name)).toEqual(['opus']);
    expect(Math.abs(Number(opus.info.format.duration) - 3)).toBeLessThan(0.5);
    const poster = await fetched(by(3), 'jpg');
    expect(poster.type).toBe('image/jpeg');
    expect(poster.info.streams[0]).toMatchObject({ codec_name: 'mjpeg', width: 1280, height: 720 });
    expect(by(3).result).toMatchObject({ content_type: 'image/jpeg', media: { container: 'jpg', vcodec: 'mjpeg', width: 1280, duration_seconds: null } });
    const sheet = await fetched(by(4), 'jpg');
    // Sixteen 320x180 cells in a 4 by 4 grid.
    expect(sheet.info.streams[0]).toMatchObject({ codec_name: 'mjpeg', width: 1280, height: 720 });
    // The sheet is not one frame blown up: its lower half differs from its upper half.
    const half = (crop: string) => md5(run(['ffmpeg', '-v', 'error', '-i', sheet.file, '-vf', crop, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']).stdout);
    expect(half('crop=1280:360:0:0')).not.toBe(half('crop=1280:360:0:360'));
    // A picture previews as a picture, shown in the page.
    const pv = await ok('POST', `/v1/jobs/${by(3).id}/preview-url`, key);
    expect(pv).toMatchObject({ kind: 'file', content_type: 'image/jpeg' });
    const shown = await fetch(pv.url);
    expect([shown.status, shown.headers.get('content-type'), shown.headers.get('content-disposition')]).toEqual([200, 'image/jpeg', null]);

    if (hasOcr) {
      expect(view.jobs.slice(6).map((j: any) => [j.preset, j.tool, j.state, j.error?.code])).toEqual([
        ['ocr-text@1', 'ocr', 'succeeded', undefined], ['ocr-text@1', 'ocr', 'succeeded', undefined], ['ocr-text@1', 'ocr', 'failed', 'unsupported_input'],
      ]);
      expect(by(8).attempts).toBe(1);
      const one = await ok('POST', `/v1/jobs/${by(6).id}/result-url`, key);
      expect(one).toMatchObject({ kind: 'ocr', content_type: 'text/plain; charset=utf-8' });
      const text = await (await fetch(one.url)).text();
      expect(md5(text)).toBe(one.md5);
      expect(text).toContain('HELLO QUEUE 2026');
      expect(by(6).result.media).toMatchObject({ container: 'txt', source: 'image', pages: 1, language: 'eng' });
      expect(by(6).result.media.words).toBeGreaterThanOrEqual(3);
      const pdf = await ok('POST', `/v1/jobs/${by(7).id}/preview-url`, key);
      expect(pdf.content_type).toBe('text/plain; charset=utf-8');
      const both = await fetch(pdf.url);
      expect(both.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      const pages = (await both.text()).split('\f');
      expect(pages.length).toBe(2);
      expect(pages[0]).toContain('HELLO QUEUE 2026');
      expect(pages[1]).toContain('SECOND PAGE HERE');
      expect(by(7).result.media).toMatchObject({ source: 'pdf', pages: 2 });
    }
    const receipt = await ok('GET', `/v1/groups/${g.id}/receipt`, key);
    expect(receipt.totals).toMatchObject({ jobs: jobs.length, succeeded: hasOcr ? 7 : 5, failed: hasOcr ? 2 : 1, charged_micros: 0 });
  }, 300_000);

  (hasFfmpeg ? test : test.skip)('end to end: text is read aloud, and the speech is written down again', async () => {
    const speech = speechConfig();
    const modules = speechModules(speech);
    const hasSpeech = modules.includes('piper') && modules.includes('faster_whisper');
    // CI installs both engines and says so: there, a missing speech run is a failure, not a skip.
    if (process.env.C0Q_TEST_REQUIRE_SPEECH) expect(modules.sort()).toEqual(['faster_whisper', 'piper']);
    if (!hasSpeech) {
      console.warn(`speech round trip skipped: this machine has ${modules.join(', ') || 'neither piper nor faster_whisper'}`);
      return;
    }
    const key = await tenant();
    const said = 'Hello world. This is a test of the queue.';
    const textIn = await input(key, said);
    const binary = await input(key, new Uint8Array(2048).fill(0));
    const g1 = await ok('POST', '/v1/groups', key, { jobs: [{ input_id: textIn, preset: 'speech-wav' }, { input_id: textIn, preset: 'speech-mp3' }, { input_id: binary, preset: 'speech-wav' }] });
    const reg = await ok('POST', '/v1/admin/workers', ADMIN, { name: `real-${++n}`, slots_ceiling: 1 });
    const w = await runWorker({ url: s.url, token: reg.worker_token, slots: 1, threads: 2, pollMs: 200, tmpDir: join(dir, 'work'), log: () => {} });
    const enrolled = (await ok('GET', '/v1/admin/workers', ADMIN)).workers.find((x: any) => x.id === reg.worker_id);
    for (const id of ['speech-wav@1', 'speech-mp3@1', 'transcript-txt@1', 'transcript-srt@1', 'transcript-vtt@1']) expect(enrolled.presets).toContain(id);
    expect(enrolled.hardware.speech.sort()).toEqual(['faster_whisper', 'piper']);
    const finish = async (id: string) => {
      let view: any;
      for (let i = 0; i < 360; i++) {
        view = await ok('GET', `/v1/groups/${id}`, key);
        if (view.done) break;
        await sleep(500);
      }
      return view;
    };
    const v1 = await finish(g1.id);
    expect(v1.jobs.map((j: any) => [j.preset, j.tool, j.state, j.error?.code])).toEqual([
      ['speech-wav@1', 'speak', 'succeeded', undefined], ['speech-mp3@1', 'speak', 'succeeded', undefined], ['speech-wav@1', 'speak', 'failed', 'unsupported_input'],
    ]);
    expect(v1.jobs[2].attempts).toBe(1);
    expect(v1.jobs[0].result).toMatchObject({ content_type: 'audio/wav', media: { container: 'wav', acodec: 'pcm_s16le', characters: said.length } });
    expect(v1.jobs[0].result.media.duration_seconds).toBeGreaterThan(1.5);
    expect(v1.jobs[1].result.media).toMatchObject({ container: 'mp3', acodec: 'mp3' });
    const wav = await ok('POST', `/v1/jobs/${v1.jobs[0].id}/result-url`, key);
    const spoken = new Uint8Array(await (await fetch(wav.url)).arrayBuffer());
    expect(md5(spoken)).toBe(wav.md5);

    // The speech the queue made is the input of the transcription.
    const heardIn = await input(key, spoken);
    const g2 = await ok('POST', '/v1/groups', key, { jobs: [{ input_id: heardIn, preset: 'transcript-txt' }, { input_id: heardIn, preset: 'transcript-srt' }, { input_id: heardIn, preset: 'transcript-vtt' }, { input_id: textIn, preset: 'transcript-txt' }] });
    const v2 = await finish(g2.id);
    await w.drain();
    for (const j of v2.jobs) if (j.error && j.error.code !== 'corrupt_input') console.warn(`${j.preset} failed: ${j.error.code}: ${j.error.message}`);
    expect(v2.jobs.map((j: any) => [j.preset, j.tool, j.state, j.error?.code])).toEqual([
      ['transcript-txt@1', 'transcribe', 'succeeded', undefined], ['transcript-srt@1', 'transcribe', 'succeeded', undefined], ['transcript-vtt@1', 'transcribe', 'succeeded', undefined],
      ['transcript-txt@1', 'transcribe', 'failed', 'corrupt_input'], // a text file is not audio
    ]);
    const body = async (job: any) => {
      const dl = await ok('POST', `/v1/jobs/${job.id}/result-url`, key);
      const res = await fetch(dl.url);
      const text = await res.text();
      expect(md5(text)).toBe(dl.md5);
      return { text, type: res.headers.get('content-type'), dl };
    };
    const txt = await body(v2.jobs[0]);
    // Small models mishear a word now and then; the sentence is recognizably the one that went in.
    expect(txt.text.toLowerCase()).toContain('hello');
    expect(txt.text.toLowerCase()).toContain('test');
    expect(v2.jobs[0].result.media).toMatchObject({ container: 'txt', language: 'en' });
    expect(v2.jobs[0].result.media.words).toBeGreaterThanOrEqual(5);
    expect(v2.jobs[0].result.media.model).toContain('faster-whisper');
    const srt = await body(v2.jobs[1]);
    expect(srt.dl.filename.endsWith('.transcript-srt.srt')).toBe(true);
    expect(srt.text).toMatch(/^1\n00:00:0\d,\d{3} --> 00:00:0\d,\d{3}\n\S/);
    const vtt = await body(v2.jobs[2]);
    expect(vtt.type).toBe('text/vtt; charset=utf-8');
    expect(vtt.text).toMatch(/^WEBVTT\n\n00:00:0\d\.\d{3} --> 00:00:0\d\.\d{3}\n\S/);
  }, 420_000);
});
