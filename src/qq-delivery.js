import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertScope, digest, transaction } from './companion-store.js';

const validId = id => /^-?[1-9]\d{0,19}$/.test(String(id ?? ''));
const fault = (status, reason) => Object.assign(new Error(reason), { deliveryStatus: status });

export function confirmsMessage(msg, { key, self, messageId, type }) {
  if (!msg || msg.recalled || msg.is_recalled || String(msg.message_id) !== String(messageId)) return false;
  if (msg.self_id != null && String(msg.self_id) !== String(self)) return false;
  const [kind, id] = key.split(':');
  if (msg.message_type !== kind || !self) return false;
  const sender = String(msg.sender?.user_id ?? msg.user_id ?? '');
  if (kind === 'group') {
    if (String(msg.group_id) !== id || sender !== String(self)
        || (msg.user_id != null && String(msg.user_id) !== sender)) return false;
  } else {
    // Some OneBot implementations return the peer in user_id and no target_id.
    if (msg.group_id != null || [msg.target_id, msg.peer_id].some(v => v != null && String(v) !== id)) return false;
    if (msg.user_id != null && ![id, String(self)].includes(String(msg.user_id))) return false;
    if (sender !== String(self) && !(String(msg.user_id) === id && !msg.sender?.user_id && msg.target_id == null)) return false;
    if (sender === String(self) && ![msg.target_id, msg.peer_id, msg.user_id].some(v => String(v) === id)) return false;
  }
  if (!Array.isArray(msg.message)) return false;
  if (type === 'record' && msg.message.some(s => s.type === 'reply')) return false;
  return msg.message.some(s => s.type === type || (type === 'image' && ['mface', 'sticker'].includes(s.type)));
}

// All bridge QQ writes go through this class. Store only fingerprints and
// receipt metadata, never an image, text body or voice file in the outbox.
export class QQDelivery {
  constructor(store, { gateway, account, onLeftGroup = () => {}, onConfirmed = () => {}, onSending = () => {}, onReceipt = () => {}, onReconciled = () => {}, readDelayMs = 250 }) {
    this.store = store;
    this.db = store.db;
    this.gateway = gateway;
    this.account = account;
    this.delay = readDelayMs;
    this.onLeftGroup = onLeftGroup;
    this.onConfirmed = onConfirmed;
    this.onSending = onSending;
    this.onReceipt = onReceipt;
    this.onReconciled = onReconciled;
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS qq_outbox(n INTEGER PRIMARY KEY, scope TEXT, account TEXT, stamp TEXT, type TEXT, status TEXT, message TEXT, created INTEGER, updated INTEGER)',
      "CREATE UNIQUE INDEX IF NOT EXISTS qq_outbox_once ON qq_outbox(scope,stamp) WHERE status!='rejected'",
      'CREATE INDEX IF NOT EXISTS qq_outbox_scope ON qq_outbox(scope,n)',
      'CREATE TABLE IF NOT EXISTS receipt_links(n INTEGER PRIMARY KEY REFERENCES qq_outbox(n) ON DELETE CASCADE, kind TEXT, ref TEXT, due INTEGER, revision INTEGER, applied INTEGER DEFAULT 0)',
      "UPDATE qq_outbox SET status='unknown' WHERE status='sending'",
    ].join(';'));
    this.db.prepare("DELETE FROM qq_outbox WHERE status IN ('confirmed','rejected') AND updated<?")
      .run(store.now() - 90 * 86400_000);
  }

  async dispatch(key, message, options = {}) {
    const [kind, id] = assertScope(key).split(':');
    const { trigger = randomUUID(), part = 0, timeoutMs = 20_000, poke, guard, source = 'chat' } = options;
    const segments = Array.isArray(message) ? message : [message];
    const type = poke ? 'poke' : segments.find(s => ['image', 'record', 'video', 'file'].includes(s?.type))?.type || 'text';
    const account = String(this.account() || '');
    const bot = this.gateway();
    if (!/^[1-9]\d*$/.test(account) || !bot?.isConnected) throw fault('not_sent', 'QQ 连接或身份尚未确认');
    const action = poke ? (kind === 'private' ? 'send_poke' : 'group_poke') : 'send_' + kind + '_msg';
    const params = poke ? { ...(kind === 'group' ? { group_id: Number(id) } : {}), user_id: Number(poke) }
      : { [kind === 'private' ? 'user_id' : 'group_id']: Number(id), message: segments };
    if (poke && (!Number.isSafeInteger(params.user_id) || params.user_id < 1 || (kind === 'private' && String(poke) !== id))) {
      throw fault('not_sent', '拍一拍目标无效');
    }
    // Stable logical IDs protect reminders and jobs even when a re-render
    // changes bytes. Ordinary multi-part replies also include the part index.
    const stamp = digest(JSON.stringify([account, trigger, part, options.identity ?? params]));
    guard?.();
    const ticket = guard?.ticket;
    const now = this.store.now();
    // Validate at the head of the per-chat queue. No await between this check,
    // claiming the outbox row and reserving a slot, including shared CLI limits.
    const { quota } = options;
    const slots = quota && (quota.times.get(quota.key) || []).filter(t => now - t < 3600_000);
    quota?.check(slots, now);
    const claim = transaction(this.db, () => {
      const row = this.db.prepare("INSERT OR IGNORE INTO qq_outbox(scope,account,stamp,type,status,created,updated) VALUES(?,?,?,?,'sending',?,?)")
        .run(key, account, stamp, type, now, now);
      // Link the opportunity and its receipt in one transaction. If changing
      // the ticket fails, the insert rolls back before any QQ request.
      if (row.changes && ticket) this.onSending(ticket, row.lastInsertRowid);
      const link = options.link || (ticket && { kind: 'opportunity', ref: ticket.id });
      if (row.changes && link) this.db.prepare('INSERT INTO receipt_links(n,kind,ref,due,revision) VALUES(?,?,?,?,?)')
        .run(row.lastInsertRowid, link.kind, String(link.ref), link.due || 0, link.revision || 0);
      return row;
    });
    if (!claim.changes) {
      if (ticket) this.onReceipt(ticket, 'skipped', null);
      throw fault('duplicate', '本次消息正在发送、已送达或结果未知，请勿重复发送');
    }
    const n = claim.lastInsertRowid;
    if (quota) quota.times.set(quota.key, [...slots, now]);
    let status = 'unknown', messageId = null, result;
    try {
      const response = await bot.request(action, params, { timeoutMs, noReplay: true });
      if (response?.status === 'failed' && Number.isInteger(response.retcode) && response.retcode !== 0) {
        status = 'rejected';
        if (kind === 'group' && /已被移出该群|请重新加群|不是群成员|群不存在|result=110\b/i.test(response.wording || response.message || '')) {
          this.onLeftGroup(key);
        }
        throw fault(status, 'QQ 网关已明确拒绝本次发送');
      }
      if (response?.status !== 'ok' || response.retcode !== 0) throw new Error('missing receipt');
      if (!poke) {
        const mid = response.data?.message_id;
        if (!validId(mid) || (typeof mid === 'number' && !Number.isSafeInteger(mid))) throw new Error('invalid message id');
        messageId = String(mid);
        this.db.prepare('UPDATE qq_outbox SET message=? WHERE n=?').run(messageId, n);
        if (!await this.verify({ key, self: account, messageId, type })) throw new Error('unconfirmed');
      }
      status = 'confirmed';
      result = { message_id: response.data?.message_id ?? null, verified: !poke, receiptId: n };
    } catch (err) {
      if (status === 'rejected') throw err;
      throw fault('unknown', '发送结果未知，已挂起，请勿重发');
    } finally {
      if (status === 'rejected' && quota) {
        const current = quota.times.get(quota.key);
        const i = current?.indexOf(now) ?? -1;
        if (i >= 0) current.splice(i, 1);
      }
      try {
        this.db.prepare('UPDATE qq_outbox SET status=?,updated=? WHERE n=?').run(status, this.store.now(), n);
        if (ticket) this.onReceipt(ticket, status, n);
      } catch {
        // A storage failure after the request is never a reason to send again.
        throw fault('unknown', '回执保存失败，请勿重复投递');
      }
    }
    try { this.onConfirmed({ key, source, type, n, messageId, ticket, version: guard?.version }); } catch { /* receipt already durable */ }
    return result;
  }

  async verify(expected) {
    for (let i = 0; i < 3; i++) {
      if (i) await sleep(this.delay * i);
      if (String(this.account()) !== expected.self) break;
      try {
        const detail = await this.gateway().getMessage(expected.messageId, { timeoutMs: 3000 });
        if (String(this.account()) === expected.self && confirmsMessage(detail, expected)) return true;
      } catch { /* only the read can be retried */ }
    }
    return false;
  }

  // A crash can occur between confirming a QQ receipt and updating its
  // originating reminder, media, voice or sticker record. Projection is
  // idempotent and local only. No operation here calls a send endpoint.
  syncReceipts(n = null) {
    const rows = this.db.prepare('SELECT q.n,q.scope,q.message,l.kind,l.ref,l.due,l.revision FROM qq_outbox q'
      + " JOIN receipt_links l ON l.n=q.n WHERE q.status='confirmed' AND l.applied=0 AND (? IS NULL OR q.n=?) ORDER BY q.n").all(n, n);
    for (const row of rows) {
      this.onReconciled(row);
      this.db.prepare('UPDATE receipt_links SET applied=1 WHERE n=?').run(row.n);
    }
  }

  // Operator-initiated reconciliation is read-only at QQ. There is no replay endpoint.
  async recheck(n) {
    const row = this.db.prepare("SELECT * FROM qq_outbox WHERE n=? AND status='unknown'").get(n);
    if (!row?.message) return false;
    if (!await this.verify({ key: row.scope, self: row.account, messageId: row.message, type: row.type })) return false;
    const changed = this.db.prepare("UPDATE qq_outbox SET status='confirmed',updated=? WHERE n=? AND status='unknown'").run(this.store.now(), n).changes;
    if (changed) this.syncReceipts(n);
    return !!changed;
  }
}
