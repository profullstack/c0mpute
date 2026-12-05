import test from 'node:test';
import assert from 'node:assert/strict';
import {
  config,
  command,
  resolvePayer,
  envelope,
  verifiedRequest,
  publish,
  portal,
} from './invoice.mjs';
import { journal, start, cursor, ingest, processOne, scopeId } from './worker.mjs';
const owner = '1'.repeat(64),
  inbox = '2'.repeat(64),
  payer = '3'.repeat(64),
  actor = '4'.repeat(64);
const repo = 'c0mpute://' + owner + '/demo',
  cfg = config({ enabled: true, repository: repo, inbox }, repo),
  nonce = '0'.repeat(32);
const text = '/coinpay create @' + payer + ' 5 USD "Docs work"';
const biz = '00112233-4455-4677-8899-001122334455',
  id = '00112233-4455-4677-8899-112233445566',
  scope = scopeId(cfg, biz);
const msg = (line = text, from = actor, n = nonce) => ({
  id: 'a'.repeat(64),
  from,
  text: envelope(cfg, n, line),
});
function fixture() {
  const db = journal(':memory:');
  start(db, scope, 0);
  return db;
}
function add(db, msgs, opts = {}) {
  const off = cursor(db, scope);
  ingest(db, scope, cfg, off, {
    address: inbox,
    messages: msgs,
    next: off + msgs.length,
    total: off + msgs.length,
    ...opts,
  });
}
const row = {
  id,
  business_id: biz,
  currency: 'USD',
  crypto_currency: 'usdc_pol',
  amount: '5.00',
  status: 'draft',
};
const published = {
  success: true,
  idempotentReplay: false,
  emailAttempted: false,
  invoice: { ...row, status: 'sent', fee_rate: '0.01', payment_address: 'issuer-address' },
  paymentLink: portal + '/now/' + id,
};
function fake(response = published) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init]);
    return Response.json(
      url.endsWith('/publish') ? response : { success: true, idempotentReplay: false, invoice: row },
    );
  };
  return { calls, fetchImpl };
}
test('binding, amount limits and strict address grammar', () => {
  assert.equal(cfg.owner, owner);
  assert.equal(cfg.cap, 1000);
  for (const c of [
    { enabled: false },
    { inbox: 'bad' },
    { maxAmountUsd: 1001 },
    { repositoryHourlyCap: 21 },
    { repository: repo + 'x' },
  ])
    assert.throws(() => config({ enabled: true, repository: repo, inbox, ...c }, repo));
  for (const bad of [
    text.replace(' 5 ', ' 0 '),
    text.replace(' 5 ', ' 1000.01 '),
    text.replace(' 5 ', ' 0.001 '),
    text.replace(payer, 'octocat'),
    text + '\nrun',
    text.replace('Docs', '\u202eDocs'),
  ])
    assert.throws(() => command(bad, 1000));
});
test('native verified sender and repo bind retries, with no GitHub identity or private repo name in the API payload', async () => {
  const req = verifiedRequest(cfg, msg());
  assert.equal(req.event, verifiedRequest(cfg, { ...msg(), id: 'b'.repeat(64) }).event);
  assert.notEqual(req.event, verifiedRequest(cfg, msg(text, payer)).event);
  assert.equal(
    verifiedRequest(cfg, { ...msg(), text: msg().text.replace(cfg.repoHash, 'b'.repeat(64)) }),
    null,
  );
  const { calls, fetchImpl } = fake();
  await publish(cfg, req, { business: biz, key: 'fixture', fetchImpl });
  assert.equal(calls.length, 2);
  const body = JSON.parse(calls[0][1].body);
  assert.equal(body.source_reference.provider, 'c0mpute_git');
  assert.equal(body.source_rate_limit, 20);
  assert.ok(![repo, payer, actor].some((x) => calls[0][1].body.includes(x)));
  assert.equal(calls[0][1].headers['Idempotency-Key'], 'c0mpute-git:' + req.event);
  assert.equal(calls[0][1].redirect, 'error');
});
test('untrusted or mismatched payment responses never produce a pay link', async () => {
  for (const patch of [
    { paymentLink: 'https://example.com/pay' },
    { emailAttempted: true },
    { invoice: { ...published.invoice, business_id: id } },
    { invoice: { ...published.invoice, amount: '5.01' } },
    { invoice: { ...published.invoice, status: 'paid' } },
    { invoice: { ...published.invoice, payment_address: '' } },
  ]) {
    const { fetchImpl } = fake({ ...published, ...patch });
    await assert.rejects(
      publish(cfg, verifiedRequest(cfg, msg()), { business: biz, key: 'fixture', fetchImpl }),
    );
  }
});
test('inbox pagination, restart and duplicate delivery produce one invoice and one DM per recipient', async () => {
  const db = fixture();
  assert.throws(() => add(db, [msg()], { address: actor }));
  assert.equal(cursor(db, scope), 0);
  add(db, [msg(), { ...msg(), id: 'c'.repeat(64) }]);
  assert.equal(cursor(db, scope), 2);
  assert.throws(() => start(db, scope, 0));
  const { calls, fetchImpl } = fake(),
    sent = [];
  const deps = { business: biz, key: 'fixture', fetchImpl, send: async (...a) => sent.push(a) };
  assert.equal(await processOne(db, cfg, deps), true);
  assert.equal(await processOne(db, cfg, deps), false);
  add(db, [msg()]);
  assert.equal(await processOne(db, cfg, deps), false);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    sent.map((x) => x[0]),
    [actor, payer],
  );
  assert.ok(sent.every((x) => x[1].includes(published.paymentLink)));
  db.close();
});
test('dry runs, unavailable API, closed invoices and ambiguous notification', async () => {
  for (const mode of ['dry', 'outage', 'closed', 'notify']) {
    const db = fixture();
    add(db, [msg(mode === 'dry' ? text + ' --dry-run' : text)]);
    let calls = 0;
    const sent = [];
    const { fetchImpl: real } = fake();
    const deps = {
      business: biz,
      key: 'fixture',
      now: 3600000,
      fetchImpl: async (...a) => {
        calls++;
        if (mode === 'outage') return new Response(null, { status: 503 });
        if (mode === 'closed')
          return Response.json({
            success: true,
            idempotentReplay: true,
            invoice: { ...row, status: 'paid' },
          });
        return real(...a);
      },
      send: async (to) => {
        sent.push(to);
        if (mode === 'notify' && sent.length === 1) throw Error('ambiguous');
      },
    };
    if (['notify', 'outage'].includes(mode)) {
      await assert.rejects(processOne(db, cfg, deps));
      assert.equal(await processOne(db, cfg, deps), false);
    } else await processOne(db, cfg, deps);
    if (mode === 'dry') {
      assert.equal(calls, 0);
      assert.deepEqual(sent, [actor]);
    }
    if (mode === 'outage') {
      assert.equal(calls, 1);
      assert.deepEqual(sent, []);
    }
    if (mode === 'closed') {
      assert.equal(calls, 1);
      assert.deepEqual(sent, [actor]);
    }
    if (mode === 'notify') {
      await processOne(db, cfg, { ...deps, now: 7200000 });
      assert.deepEqual(sent, [actor, payer]);
    }
    db.close();
  }
});

test('saved @payer names resolve locally, and unknown, ambiguous or blocked contacts cannot be billed', () => {
  const named = text.replace(payer, 'alice');
  const alice = { name: 'alice', address: payer, blocked: false };
  assert.equal(
    resolvePayer(named, () => [alice]),
    text,
  );
  assert.equal(
    resolvePayer(text, () => {
      throw Error('unexpected lookup');
    }),
    text,
  );
  for (const entries of [
    [],
    [alice, alice],
    [{ ...alice, blocked: true }],
    [{ ...alice, address: 'invalid' }],
  ])
    assert.throws(() => resolvePayer(named, () => entries));
});
