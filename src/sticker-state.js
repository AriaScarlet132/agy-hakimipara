import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sniffImage } from './media-normalize.js';
import { applyStickerNote, normalizeNoteScope, sanitizeStickerText, stickerForScope } from './sticker-lib.js';

export const stickerHash = buffer => createHash('sha256').update(buffer).digest('hex');

export function explicitSticker(media) {
  return !media?.quoted && (media?.kind === 'sticker' || (media?.kind === 'image'
    && (['1', 'emoji', 'sticker'].includes(String(media.subType)) || media.isSticker === true
      || /^[a-f0-9]{16,64}$/i.test(media.emojiId || ''))));
}

// Parse only the authenticated sender's own text, never resolved quotes,
// captions, cards, forwards, model arguments, or a question about deletion.
export function ownerStickerCommand(event, ownerQQ) {
  const owner = String(ownerQQ ?? '');
  if (!/^[1-9]\d*$/.test(owner) || String(event.user_id) !== owner
      || (event.sender?.user_id != null && String(event.sender.user_id) !== owner)
      || event.post_type !== 'message' || !['private', 'group'].includes(event.message_type)
      || !/^-?[1-9]\d*$/.test(String(event.message_id ?? event.msg_id ?? ''))
      || !Array.isArray(event.message)) return null;
  let text = '', reply = '', addressed = false;
  for (const seg of event.message) {
    if (seg?.type === 'text' && typeof seg.data?.text === 'string') text += seg.data.text;
    else if (seg?.type === 'reply' && !reply && /^-?[1-9]\d*$/.test(String(seg.data?.id))) reply = String(seg.data.id);
    else if (seg?.type === 'at' && event.self_id && String(seg.data?.qq) === String(event.self_id)) addressed = true;
    else return null;
  }
  text = text.trim();
  if (text === '/表情记录') return { recent: true };
  const command = /^\/停用表情(?:\s+(-?[1-9]\d*))?$/.exec(text);
  if (command) {
    if (reply && command[1] && reply !== command[1]) return null;
    return { reply: reply || command[1] || '' };
  }
  if (event.message_type === 'group' && !addressed && !reply) return null;
  if (/^(?:请|帮我)?(?:删除|删掉|停用)(?:刚才|上一)?(?:这|那)?(?:张|个)?表情(?:包)?[。！!]*$/.test(text)
      || /^(?:这|那)(?:张|个)表情(?:包)?(?:删掉|删除|停用|以后别发了)[。！!]*$/.test(text)) {
    if (!reply && !/刚才|上一|这|那/.test(text)) return null;
    return { reply };
  }
  return null;
}

function scopeOf(key) {
  const scope = normalizeNoteScope(key);
  if (!/^(private|group):[1-9]\d*$/.test(scope)) throw new Error('无效的表情会话');
  return scope;
}

// stickers.json remains the QQ/local pack inventory. Private notes and received
// bytes never enter that account-wide file or the publicly scanned pack roots.
export class StickerState {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000; PRAGMA secure_delete=ON;'
      + 'CREATE TABLE IF NOT EXISTS images(sha TEXT PRIMARY KEY, bytes BLOB NOT NULL);'
      + 'CREATE TABLE IF NOT EXISTS sources(scope TEXT, message TEXT, sha TEXT REFERENCES images(sha), summary TEXT,'
      + ' PRIMARY KEY(scope,message,sha));'
      + 'CREATE INDEX IF NOT EXISTS sources_sha ON sources(sha,scope);'
      + 'CREATE TABLE IF NOT EXISTS notes(scope TEXT,id TEXT,body TEXT NOT NULL, PRIMARY KEY(scope,id));'
      + 'CREATE TABLE IF NOT EXISTS retired(sha TEXT PRIMARY KEY,scope TEXT,request TEXT,actor TEXT,created INTEGER);'
      + 'CREATE TABLE IF NOT EXISTS deliveries(seq INTEGER PRIMARY KEY,scope TEXT,trigger_id TEXT,id TEXT,sha TEXT,'
      + ' status TEXT, message TEXT, created INTEGER);'
      + 'CREATE INDEX IF NOT EXISTS deliveries_recent ON deliveries(scope,status,seq);'
      + 'CREATE INDEX IF NOT EXISTS deliveries_usage ON deliveries(scope,sha,status);'
      + "CREATE UNIQUE INDEX IF NOT EXISTS deliveries_once ON deliveries(scope,trigger_id,sha) WHERE status!='rejected';"
      + "UPDATE deliveries SET status='unknown' WHERE status='sending';");
  }

  close() { this.db.close(); }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  isRetired(sha) {
    return !!sha && !!this.db.prepare('SELECT 1 FROM retired WHERE sha=?').get(sha);
  }

  // Only called after an authorised image read. Never infer a sticker from an
  // ordinary photo's filename, caption, aspect ratio or extension.
  learn(key, messageId, media, bytes) {
    const scope = scopeOf(key);
    if (!messageId || !explicitSticker(media) || !Buffer.isBuffer(bytes) || bytes.length > 8 * 1024 * 1024) return null;
    const info = sniffImage(bytes);
    if (!info || info.width * info.height > 16_000_000) return null;
    const sha = stickerHash(bytes);
    return this.transaction(() => {
      if (this.isRetired(sha)) return null;
      if (!this.db.prepare('SELECT 1 FROM images WHERE sha=?').get(sha)) {
        const budget = this.db.prepare('SELECT COUNT(*) AS n,coalesce(sum(length(bytes)),0) AS used FROM images').get();
        if (budget.n >= 2000 || budget.used + bytes.length > 512 * 1024 * 1024) return null;
        this.db.prepare('INSERT INTO images VALUES(?,?)').run(sha, bytes);
      }
      this.db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?,?,?)')
        .run(scope, String(messageId), sha, sanitizeStickerText(media.summary, 60));
      return 'em_' + sha;
    });
  }

  recall(key, messageId) {
    const scope = scopeOf(key);
    return this.transaction(() => {
      const removed = this.db.prepare('DELETE FROM sources WHERE scope=? AND message=? RETURNING sha')
        .all(scope, String(messageId));
      for (const { sha } of removed) {
        if (!this.db.prepare('SELECT 1 FROM sources WHERE sha=? AND scope=?').get(sha, scope)) {
          this.db.prepare('DELETE FROM notes WHERE scope=? AND id=?').run(scope, 'em_' + sha);
        }
        this.db.prepare('DELETE FROM images WHERE sha=? AND NOT EXISTS(SELECT 1 FROM sources WHERE sha=?)').run(sha, sha);
      }
      this.db.prepare("UPDATE deliveries SET status='recalled' WHERE scope=? AND message=?").run(scope, String(messageId));
      return removed.length;
    });
  }

  readLearned(key, id) {
    const row = this.db.prepare('SELECT bytes FROM images JOIN sources USING(sha) WHERE scope=? AND sha=?'
      + ' AND sha NOT IN (SELECT sha FROM retired) LIMIT 1').get(scopeOf(key), id.slice(3));
    if (!row) throw new Error('表情来源不可见');
    const bytes = Buffer.from(row.bytes);
    if ('em_' + stickerHash(bytes) !== id) throw new Error('表情内容已变化');
    return bytes;
  }

  // Apply visibility BEFORE ranking, vectorisation, previews, counts and aliases.
  visible(base, key) {
    const scope = scopeOf(key);
    const blocked = new Set(this.db.prepare('SELECT sha FROM retired').all().map(r => r.sha));
    const notes = new Map(this.db.prepare('SELECT id,body FROM notes WHERE scope=?').all(scope)
      .map(r => [r.id, JSON.parse(r.body)]));
    const learned = this.db.prepare('SELECT source.sha,source.summary,count(d.seq) AS useCount,max(d.created) AS lastUsedAt'
      + ' FROM (SELECT sha,max(summary) AS summary FROM sources WHERE scope=? GROUP BY sha) source'
      + " LEFT JOIN deliveries d ON d.sha=source.sha AND d.scope=? AND d.status='confirmed' GROUP BY source.sha")
      .all(scope, scope).map(({ sha, summary, useCount, lastUsedAt }) => ({
        id: 'em_' + sha, sha256: sha, source: 'ai', assetScope: scope, noteScope: scope, desc: summary, useCount, lastUsedAt,
      }));
    const out = [];
    for (const item of [...learned, ...base]) {
      if (blocked.has(item.sha256)) continue;
      const entry = stickerForScope(item, scope);
      if (!entry) continue;
      const note = notes.get(entry.id);
      if (note) {
        entry.noteScope = scope;
        entry.localNote = note.localNote;
        if (note.ocr) entry.ocr = note.ocr;
        entry.usage = note.usage || entry.usage;
        entry.tags = [...new Set([...note.tags, ...entry.tags])].slice(0, 20);
      }
      out.push(entry);
    }
    return out;
  }

  annotate(key, entry, patch) {
    const scope = scopeOf(key);
    if (!stickerForScope(entry, scope) || this.isRetired(entry.sha256)) throw new Error('表情不可用');
    const previous = this.db.prepare('SELECT body FROM notes WHERE scope=? AND id=?').get(scope, entry.id);
    const before = previous ? JSON.parse(previous.body) : { localNote: entry.localNote };
    const { entry: updated } = applyStickerNote([{ id: entry.id, ...before, noteScope: scope }], entry.id, patch);
    const { localNote, tags, usage } = updated;
    const ocr = sanitizeStickerText(patch.ocr ?? before.ocr, 200);
    this.db.prepare('INSERT OR REPLACE INTO notes VALUES(?,?,?)').run(scope, entry.id, JSON.stringify({ localNote, tags, usage, ocr }));
  }

  recent(key, count = 3) {
    return this.db.prepare("SELECT id,sha,message,created FROM deliveries WHERE scope=? AND status='confirmed'"
      + ' ORDER BY seq DESC LIMIT ?').all(scopeOf(key), count);
  }

  // Claim immediately before dispatch. A timeout, malformed receipt or crash is
  // never permission to send that image again for the same inbound turn.
  async deliver(key, trigger, id, bytes, dispatch) {
    const scope = scopeOf(key);
    const sha = stickerHash(bytes);
    if (!trigger || this.isRetired(sha)) throw new Error('表情已停用或缺少会话标识');
    const claim = this.db.prepare("INSERT OR IGNORE INTO deliveries(scope,trigger_id,id,sha,status,created) VALUES(?,?,?,?,'sending',?)")
      .run(scope, String(trigger), id, sha, Date.now());
    if (!claim.changes) throw new Error('本轮该图已发送或结果未知，请勿重发');
    let status = 'unknown', message = null;
    try {
      const result = await dispatch(claim.lastInsertRowid);
      if (result?.status === 'failed' && Number.isInteger(result.retcode) && result.retcode !== 0) {
        status = 'rejected';
        throw new Error('QQ 拒绝发送表情');
      }
      if (result?.status !== 'ok' || result.retcode !== 0 || !/^-?[1-9]\d*$/.test(String(result.data?.message_id ?? ''))) {
        throw new Error('缺少发送回执');
      }
      status = 'confirmed';
      message = String(result.data.message_id);
      return result.data;
    } catch (error) {
      if (status === 'rejected') throw error;
      throw new Error('表情发送结果未知，请勿重发');
    } finally {
      this.db.prepare('UPDATE deliveries SET status=?,message=? WHERE seq=?').run(status, message, claim.lastInsertRowid);
    }
  }

  confirmReceipt(scope, seq, message) {
    this.db.prepare("UPDATE deliveries SET status='confirmed',message=? WHERE scope=? AND seq=? AND status='unknown'")
      .run(message, scopeOf(scope), Number(seq));
  }

  retireSent(key, actor, request, reply = '') {
    const scope = scopeOf(key);
    if (!actor || !request) throw new Error('缺少停用请求来源');
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM retired WHERE scope=? AND request=?').get(scope, String(request))) return 'already_removed';
      const sent = this.db.prepare("SELECT sha FROM deliveries WHERE scope=? AND status='confirmed'"
        + " AND (?='' OR message=?) ORDER BY seq DESC LIMIT 1").get(scope, reply, reply);
      if (!sent) return 'missing';
      const result = this.db.prepare('INSERT OR IGNORE INTO retired VALUES(?,?,?,?,?)')
        .run(sent.sha, scope, String(request), String(actor), Date.now());
      this.db.prepare('DELETE FROM sources WHERE sha=?').run(sent.sha);
      this.db.prepare('DELETE FROM images WHERE sha=?').run(sent.sha);
      this.db.prepare('DELETE FROM notes WHERE id=?').run('em_' + sent.sha);
      return result.changes ? 'removed' : 'already_removed';
    });
  }
}
