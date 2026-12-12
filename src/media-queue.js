import { randomUUID } from 'node:crypto';
import { assertScope, digest, transaction } from './companion-store.js';
import { fail } from './bear-tools-state.js';

const day = 86400_000;
const MiB = 1024 * 1024;
const kinds = new Set(['image', 'video', 'picture', 'song', 'voice']);
const deliverable = new Set(['image', 'song', 'voice']);
// Lists and progress polls must not copy conversation text or the complete
// transcript. The result action fetches the detailed product separately.
function summaryOf(raw) {
  const result = JSON.parse(raw);
  if (result.transcript?.segments) delete result.transcript.segments;
  return result;
}
const statusRow = r => ({
  id: r.id, scope: r.scope, kind: r.kind, status: r.status, delivery: r.delivery,
  created: r.created, updated: r.updated, expires: r.expires, bytes: r.bytes, messageId: r.message,
  ...(r.summary ? { result: summaryOf(r.summary) } : {}),
});

// Only an in-process closure knows how to render or send. Queued requests are
// never replayed on startup. The DB retains no input URL, secret or prompt.
export class MediaQueue {
  constructor(store, { concurrency = 2 } = {}) {
    this.store = store;
    this.db = store.db;
    this.concurrency = concurrency;
    this.active = new Map();
    this.pending = [];
    this.running = 0;
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS media_tasks(id TEXT PRIMARY KEY,scope TEXT,kind TEXT,stamp TEXT,refs TEXT,status TEXT,delivery TEXT,created INTEGER,updated INTEGER,expires INTEGER,summary TEXT,bytes INTEGER,message TEXT)',
      'CREATE INDEX IF NOT EXISTS task_index ON media_tasks(scope,stamp)',
      'CREATE TABLE IF NOT EXISTS media_results(id TEXT PRIMARY KEY REFERENCES media_tasks(id) ON DELETE CASCADE,mime TEXT,body BLOB)',
      "UPDATE media_tasks SET status='interrupted' WHERE status IN ('queued','running')",
      "UPDATE media_tasks SET delivery='unknown' WHERE delivery='sending'",
    ].join(';'));
    this.prune();
  }

  prune() {
    this.db.prepare("DELETE FROM media_tasks WHERE expires<=? AND status NOT IN ('running','queued') AND delivery!='sending'").run(this.store.now());
  }

  visible(scope, refs) {
    return refs.length && refs.every(id => {
      const row = this.store.input(scope, id);
      return row?.observed && !row.suppressed && !row.recovered;
    });
  }

  lookup(scope, id) {
    const row = this.db.prepare('SELECT * FROM media_tasks WHERE scope=? AND id=? AND expires>?').get(assertScope(scope), id, this.store.now());
    if (!row || !this.visible(scope, JSON.parse(row.refs))) fail('本会话没有该任务或来源已失效', 404);
    return row;
  }

  list(scope) {
    return this.db.prepare('SELECT * FROM media_tasks WHERE scope=? AND expires>? ORDER BY created DESC LIMIT 30')
      .all(assertScope(scope), this.store.now()).filter(r => this.visible(scope, JSON.parse(r.refs))).map(statusRow);
  }

  get(scope, id) { return statusRow(this.lookup(scope, id)); }

  // The bridge long poll must finish before the tool times out, even when
  // other tasks are ahead of this one. Always read the latest visible row.
  async wait(scope, job, timeoutMs = 90_000) {
    this.lookup(scope, job.id);
    if (timeoutMs > 0) {
      let timer;
      try {
        await Promise.race([job.done, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
      } finally { clearTimeout(timer); }
    }
    const row = this.get(scope, job.id);
    const pending = row.status === 'queued' || row.status === 'running' || row.delivery === 'sending';
    return { ...row, pending, reused: job.reused };
  }

  result(scope, id) {
    const row = this.lookup(scope, id);
    if (row.status !== 'ready') fail('任务尚无可用成品', 409);
    const asset = this.db.prepare('SELECT mime,body FROM media_results WHERE id=?').get(id);
    if (!asset) fail('成品不可用', 404);
    return { ...statusRow(row), result: JSON.parse(row.summary || '{}'), mime: asset.mime, buffer: Buffer.from(asset.body) };
  }

  submit(scope, { kind, refs, fingerprint }, render, send) {
    assertScope(scope);
    if (!kinds.has(kind) || !Array.isArray(refs) || refs.length > 5 || !this.visible(scope, refs)) fail('需要当前可见的媒体来源', 403);
    const stamp = digest(JSON.stringify([kind, refs, fingerprint]));
    const now = this.store.now();
    const old = this.db.prepare("SELECT * FROM media_tasks WHERE scope=? AND stamp=? AND expires>? AND status IN ('queued','running','ready')"
      + ' ORDER BY created DESC LIMIT 1').get(scope, stamp, now);
    if (old) return { id: old.id, reused: true, done: this.active.get(old.id)?.done || Promise.resolve(statusRow(old)) };
    if (this.active.size >= 8 || [...this.active.values()].filter(t => t.scope === scope).length >= 2) fail('任务队列已满，请稍后再试', 429);
    const recent = this.db.prepare('SELECT count(*) n FROM media_tasks WHERE scope=? AND created>?').get(scope, now - 3600_000);
    if (recent.n >= 20) fail('每个会话每小时最多创建 20 个媒体任务', 429);
    const id = randomUUID();
    this.db.prepare("INSERT INTO media_tasks VALUES (?,?,?,?,?,'queued','not_sent',?,?,?,NULL,0,NULL)")
      .run(id, scope, kind, stamp, JSON.stringify(refs), now, now, now + day);
    const controller = new AbortController();
    const { promise: done, resolve } = Promise.withResolvers();
    const task = { scope, id, controller, render, send, resolve, done };
    this.active.set(id, task);
    this.pending.push(task);
    queueMicrotask(() => this.pump());
    return { id, reused: false, done };
  }

  pump() {
    while (this.running < this.concurrency && this.pending.length) {
      const task = this.pending.shift();
      this.running++;
      void this.execute(task).then(task.resolve, () => task.resolve({ id: task.id, status: 'failed' })).finally(() => {
        this.active.delete(task.id);
        this.running--;
        this.pump();
      });
    }
  }

  async execute({ scope, id, controller, render, send }) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]);
    const check = () => {
      signal.throwIfAborted();
      return this.lookup(scope, id);
    };
    try {
      check();
      this.db.prepare("UPDATE media_tasks SET status='running',updated=? WHERE id=?").run(this.store.now(), id);
      const { mime, buffer, summary = {} } = await render({ signal, check });
      check();
      const note = JSON.stringify(summary);
      if (note.length > 16000 || !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > 12 * MiB) fail('媒体产物无效或过大');
      this.prune();
      const used = this.db.prepare('SELECT coalesce(sum(bytes),0) n FROM media_tasks').get().n;
      if (used + buffer.length > 256 * MiB) fail('媒体暂存空间已满');
      transaction(this.db, () => {
        this.db.prepare('INSERT INTO media_results VALUES(?,?,?)').run(id, mime, buffer);
        this.db.prepare("UPDATE media_tasks SET status='ready',summary=?,bytes=?,updated=? WHERE id=?")
          .run(note, buffer.length, this.store.now(), id);
      });
      this.store.trace(scope, 'media', 'ready', buffer.length);
      if (send) await this.deliver(scope, id, send);
      return this.get(scope, id);
    } catch (error) {
      const status = controller.signal.aborted ? 'cancelled' : 'failed';
      const reason = signal.aborted ? (controller.signal.aborted ? 'cancelled' : 'timeout')
        : error.publicReason || 'processing_failed';
      this.db.prepare("UPDATE media_tasks SET status=?,summary=?,updated=? WHERE id=? AND status IN ('running','queued')")
        .run(status, JSON.stringify({ reason }), this.store.now(), id);
      this.store.trace(scope, 'media', status);
      try { return this.get(scope, id); }
      catch { return { id, status: 'cancelled' }; }
    }
  }

  async deliver(scope, id, send) {
    const asset = this.result(scope, id);
    if (!deliverable.has(asset.kind)) fail('查看结果不支持投递');
    const claim = this.db.prepare("UPDATE media_tasks SET delivery='sending',updated=? WHERE id=? AND delivery IN ('not_sent','rejected')")
      .run(this.store.now(), id);
    if (!claim.changes) fail('任务已发出或结果未知，禁止重发', 409);
    let delivery = 'unknown', message = null;
    try {
      const guard = () => {
        if (this.lookup(scope, id).delivery !== 'sending') fail('任务已失效', 409);
      };
      const receipt = await send(asset, guard);
      if (receipt?.messageId != null) {
        delivery = 'confirmed';
        message = String(receipt.messageId);
      }
    } catch (error) {
      if (['rejected', 'not_sent'].includes(error.deliveryStatus)) delivery = error.deliveryStatus;
    } finally {
      this.db.prepare('UPDATE media_tasks SET delivery=?,message=?,updated=? WHERE id=?').run(delivery, message, this.store.now(), id);
      this.store.trace(scope, 'media_delivery', delivery);
    }
    return this.get(scope, id);
  }

  confirmReceipt(scope, id, message) {
    this.db.prepare("UPDATE media_tasks SET delivery='confirmed',message=?,updated=? WHERE scope=? AND id=? AND delivery='unknown'")
      .run(message, this.store.now(), scope, id);
  }

  abort(id) {
    const task = this.active.get(id);
    if (!task) return;
    task.controller.abort();
    const index = this.pending.indexOf(task);
    if (index < 0) return;
    this.pending.splice(index, 1);
    this.active.delete(id);
    task.resolve({ id, status: 'cancelled' });
  }

  cancel(scope, id) {
    const task = this.lookup(scope, id);
    if (task.delivery === 'sending') fail('已开始发送，不能撤销在途投递', 409);
    if (!['queued', 'running'].includes(task.status)) fail('任务已经结束', 409);
    this.abort(id);
    this.db.prepare("UPDATE media_tasks SET status='cancelled',updated=? WHERE id=?").run(this.store.now(), id);
    return this.get(scope, id);
  }

  revoke(scope, source) {
    const ids = this.db.prepare('SELECT id FROM media_tasks WHERE scope=? AND EXISTS(SELECT 1 FROM json_each(refs) WHERE value=?)')
      .all(scope, String(source));
    for (const { id } of ids) {
      this.abort(id);
      this.db.prepare('DELETE FROM media_tasks WHERE id=?').run(id);
    }
    return ids.length;
  }
}
