import { DatabaseSync } from 'node:sqlite';
import { verifiedRequest, publish, digest, BillingError } from './invoice.mjs';
const hour = 3600000;
export function journal(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS binding(scope TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS queue(id TEXT PRIMARY KEY,body TEXT NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,next INTEGER NOT NULL DEFAULT 0,done INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS replies(event TEXT NOT NULL,recipient TEXT NOT NULL,PRIMARY KEY(event,recipient));`);
  return db;
}
export const scopeId = (cfg, business) => digest('worker-v1', cfg.repository, cfg.inbox, business);
export function start(db, scope, count) {
  if (!Number.isSafeInteger(count) || count < 0) throw Error('Invalid inbox offset.');
  if (db.prepare('select 1 from binding').get())
    throw Error('This worker has already been initialized.');
  db.prepare('insert into binding values (?,?)').run(scope, count);
}
export function cursor(db, scope) {
  const r = db.prepare('select cursor from binding where scope=?').get(scope);
  if (!r) throw Error('Initialize a dedicated database for this repository, inbox and business.');
  return r.cursor;
}
export function ingest(db, scope, cfg, offset, inbox) {
  if (
    inbox?.address !== cfg.inbox ||
    !Array.isArray(inbox.messages) ||
    !Number.isSafeInteger(inbox.total) ||
    !Number.isSafeInteger(inbox.next) ||
    inbox.next !== offset + inbox.messages.length ||
    inbox.next > inbox.total ||
    inbox.messages.length > 100
  )
    throw Error('Unexpected personal inbox identity or page. No invoices processed.');
  db.exec('begin immediate');
  try {
    if (cursor(db, scope) !== offset) throw Error('Inbox cursor changed.');
    for (const m of inbox.messages) {
      const req = verifiedRequest(cfg, m);
      if (!req) continue;
      // Include dry mode in the event identity so a preview cannot occupy a later live request.
      if (req.dry) req.event = digest('dry', req.event);
      db.prepare('insert or ignore into queue(id,body) values(?,?)').run(
        req.event,
        JSON.stringify(req),
      );
    }
    db.prepare('update binding set cursor=? where scope=?').run(inbox.next, scope);
    db.exec('commit');
  } catch (e) {
    db.exec('rollback');
    throw e;
  }
}
export async function processOne(db, cfg, { business, key, send, fetchImpl, now = Date.now() }) {
  // A lease tolerates crashes and simultaneous scheduled ticks. The API is the authority on idempotency.
  const row = db
    .prepare(
      'update queue set next=?,attempt=attempt+1 where id=(select id from queue where done=0 and next<=? order by next,rowid limit 1) returning *',
    )
    .get(now + 5 * 60000, now);
  if (!row) return false;
  const req = JSON.parse(row.body);
  const reply = async (to, text) => {
    // Reserve delivery first. Retrying a timed-out DM could notify a payer twice.
    if (!db.prepare('insert or ignore into replies values(?,?)').run(row.id, to).changes) return;
    await send(to, text);
  };
  const done = () => db.prepare("update queue set done=1,body='{}' where id=?").run(row.id);
  try {
    if (req.cents > cfg.cap * 100) {
      await reply(req.actor, 'Invoice request exceeds the current repository limit.');
      done();
      return true;
    }
    const r = req.dry ? null : await publish(cfg, req, { business, key, fetchImpl });
    if (req.dry || r?.closed) {
      await reply(
        req.actor,
        req.dry
          ? 'Preview only. No invoice was created.'
          : 'This invoice has closed. No payment link was sent.',
      );
    } else {
      const text =
        'Invoice from the repository’s CoinPay business for $' +
        (req.cents / 100).toFixed(2) +
        ' USD. Review the description on CoinPay.\nPlatform fee ' +
        Number((r.feeRate * 100).toFixed(6)) +
        '%. Review and pay only if expected: ' +
        r.link;
      await reply(req.actor, text);
      if (req.actor !== req.payer) await reply(req.payer, text);
    }
    done();
    return true;
  } catch (e) {
    if (e instanceof BillingError && [400, 401, 403, 404, 410, 422].includes(e.status)) {
      await reply(
        req.actor,
        'CoinPay declined this invoice request (' + e.status + '). No payment link was sent.',
      );
      done();
    } else {
      // No automatic replacement key. A transient timeout may already have committed.
      db.prepare('update queue set next=? where id=?').run(
        now + Math.min(hour, 30000 * 2 ** Math.min(row.attempt, 7)),
        row.id,
      );
      throw Error('Invoice or reply unavailable. Retry this worker with the same state.');
    }
    return true;
  }
}
