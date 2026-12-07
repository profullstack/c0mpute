import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { startServer } from '../src/server.ts';
import { runWorker } from '../src/worker.ts';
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
  const state = { revoked: 0 };
  const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
  return {
    live,
    get revoked() { return state.revoked; },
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
    expect((await op.req('GET', '/v1/whoami')).body).toMatchObject({ role: 'operator', sub: 'u_operator' });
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
});
