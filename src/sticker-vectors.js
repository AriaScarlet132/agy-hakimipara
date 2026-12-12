import { loopbackServiceURL, scoredCosine } from './bear-memory.js';
import { stickerDocument } from './sticker-ranking.js';
import { stickerHash } from './sticker-state.js';

// Only the already filtered view is eligible for embedding. Cache by content
// and model, never by shared QQ ID: two scopes can annotate one image differently.
export class StickerVectors {
  constructor(db, getConfig, fetchImpl = fetch) {
    this.getConfig = getConfig;
    this.fetch = fetchImpl;
    this.lastMode = 'unqueried';
    this.health = 'unprobed';
    this.checked = 0;
    this.busy = false;
    db.exec('CREATE TABLE IF NOT EXISTS sticker_vectors(digest TEXT PRIMARY KEY,vector BLOB NOT NULL)');
    this.read = db.prepare('SELECT vector FROM sticker_vectors WHERE digest=?');
    this.db = db;
    this.trim = db.prepare('DELETE FROM sticker_vectors WHERE rowid IN (SELECT rowid FROM sticker_vectors ORDER BY rowid DESC LIMIT -1 OFFSET 8192)');
  }

  status(entries = []) {
    const cfg = this.getConfig();
    const enabled = Boolean(cfg?.model && cfg.enabled !== false && loopbackServiceURL(cfg.url, 9881, '/v1/embeddings'));
    const docs = new Set(entries.map(e => stickerDocument(e).trim()).filter(Boolean));
    const has = this.db.prepare('SELECT 1 FROM sticker_vectors WHERE digest=?');
    let indexed = 0;
    if (enabled) for (const text of docs) if (has.get(stickerHash(JSON.stringify([cfg.model, text])))) indexed++;
    return { enabled, health: enabled ? this.health : 'off', checked: this.checked,
      mode: this.lastMode, indexed, total: docs.size, busy: this.busy };
  }

  async warm(entries, current = () => true) {
    if (this.busy || !entries.length || !current()) return 0;
    return (await this.run(entries, '', current)) || 0;
  }

  async scores(entries, query) {
    if (this.busy || !query.trim() || !entries.length) return null;
    const result = await this.run(entries, query);
    this.lastMode = result?.size ? 'hybrid' : 'lexical';
    return result;
  }

  async run(entries, query, current) {
    this.busy = true;
    try {
      const cfg = this.getConfig();
      const url = loopbackServiceURL(cfg?.url, 9881, '/v1/embeddings');
      if (!url || !cfg.model || cfg.enabled === false) return null;
      const docs = new Map();
      for (const entry of entries) {
        const text = stickerDocument(entry).trim();
        if (!text) continue;
        const digest = stickerHash(JSON.stringify([cfg.model, text]));
        if (!docs.has(digest)) {
          const row = this.read.get(digest);
          const vector = row && row.vector.byteLength % 4 === 0 && row.vector.byteLength <= 8192 * 4
            ? new Float32Array(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength / 4) : null;
          docs.set(digest, { digest, text, ids: [], vector: vector?.length && vector.every(Number.isFinite) ? vector : null });
        }
        docs.get(digest).ids.push(entry.id);
      }
      if (!docs.size) return null;
      // A cold library is indexed progressively. Never hold up a reply on the
      // full corpus or fall back to sending the documents to another host.
      const pending = [...docs.values()].filter(doc => !doc.vector);
      if (current && !pending.length) return 0;
      const signal = AbortSignal.timeout(current ? 1200 : 2000);
      let needle;
      do {
        const batch = pending.splice(0, 16);
        const input = batch.map(doc => doc.text);
        if (!current && !needle) input.unshift(query.trim().slice(0, 512));
        this.checked = Date.now();
        this.health = 'unavailable';
        const res = await this.fetch(url, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'content-type': 'application/json', ...(cfg.token ? { Authorization: 'Bearer ' + cfg.token } : {}) },
          body: JSON.stringify({ model: cfg.model, input, encoding_format: 'float', dimensions: 1024 }),
        });
        if (!res.ok) return null;
        const { data } = await res.json();
        if (!Array.isArray(data) || data.length !== input.length) return null;
        data.sort((a, b) => a.index - b.index);
        const dims = needle?.length ?? data[0]?.embedding?.length;
        if (!dims || dims > 8192 || data.some(({ index, embedding: v }, i) =>
          index !== i || !Array.isArray(v) || v.length !== dims || !v.every(Number.isFinite)
          || !v.some(n => n !== 0) || v.some(n => !Number.isFinite(Math.fround(n))))) return null;
        this.health = 'online';
        if (current && (!current() || this.getConfig()?.model !== cfg.model)) return 0;
        if (!current && !needle) needle = data.shift().embedding;
        // One SQLite commit per response, not one synchronous disk flush
        // per sticker. Never hold a SQLite write transaction over the network.
        if (batch.length) {
          const values = batch.flatMap((doc, i) => {
            doc.vector = Float32Array.from(data[i].embedding);
            return [doc.digest, new Uint8Array(doc.vector.buffer)];
          });
          const placeholders = batch.map(() => '(?,?)').join(',');
          this.db.prepare('INSERT OR REPLACE INTO sticker_vectors VALUES ' + placeholders).run(...values);
        }
        if (current) { this.trim.run(); return batch.length; }
      } while (pending.length && !signal.aborted);
      if (docs.size > 0) this.trim.run();
      const scores = new Map();
      for (const { ids, vector } of docs.values()) {
        if (!vector) continue;
        const score = scoredCosine(needle, Array.from(vector));
        if (Number.isFinite(score)) for (const id of ids) scores.set(id, score);
      }
      return scores.size ? scores : null;
    } catch {
      return null;
    } finally {
      this.busy = false;
    }
  }
}
