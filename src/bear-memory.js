import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fail } from './bear-tools-state.js';

const MEMORY_TABLES = ['memories', 'personal_notes', 'relationship_views'];
const SHANGHAI = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function terms(text) {
  const words = String(text ?? '').toLowerCase().match(/[a-z0-9_]+|[\u3400-\u9fff]+/g) || [];
  return words.flatMap(word => {
    if (!/^[\u3400-\u9fff]/.test(word) || word.length < 2) return [word];
    return Array.from({ length: word.length - 1 }, (_, idx) => word.slice(idx, idx + 2));
  });
}

function expression(query) {
  return [...new Set(terms(query))].slice(0, 96).map(word => '"' + word + '"').join(' OR ');
}

function calendarDay(input) {
  if (!input) return SHANGHAI.format(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) fail('日期必须使用 YYYY-MM-DD');
  const date = Date.parse(input + 'T00:00:00Z');
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== input) fail('日期不合法');
  return input;
}

function selectLimit(value) {
  return Math.max(1, Math.min(30, Number.isInteger(value) ? value : 8));
}

function compact(text, max) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function loopbackServiceURL(value, port, servicePath) {
  let url;
  try { url = new URL(value); } catch {}
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== String(port)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  return new URL(servicePath, url);
}

export function scoredCosine(query, rerank) {
  if (!Array.isArray(rerank) || rerank.length !== query.length || rerank.some(x => !Number.isFinite(x))) return null;
  let dot = 0;
  let lhs = 0;
  let rhs = 0;
  for (let i = 0; i < query.length; i++) {
    dot += query[i] * rerank[i];
    lhs += query[i] * query[i];
    rhs += rerank[i] * rerank[i];
  }
  return lhs && rhs ? dot / Math.sqrt(lhs * rhs) : null;
}

async function embeddingQuery(config, query, fetchImpl) {
  const url = loopbackServiceURL(config?.url, 9881, '/v1/embeddings');
  if (!url || !config.model) return null;
  try {
    const res = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(500),
      headers: { 'content-type': 'application/json', ...(config.token ? { Authorization: 'Bearer ' + config.token } : {}) },
      body: JSON.stringify({ model: config.model, input: [query] }),
    });
    if (!res.ok) return null;
    const response = await res.json();
    const value = response.data?.[0]?.embedding;
    return Array.isArray(value) && value.length > 0 && value.length <= 8192 && value.every(Number.isFinite) ? value : null;
  } catch { return null; }
}

export function createBearArchive(root, { getEmbedding = () => null, fetchImpl = fetch } = {}) {
  const file = path.join(root, 'state', 'bear-memory.db');
  function withDb(write, operation) {
    if (!fs.existsSync(file)) fail('迁移记忆库尚未初始化', 503);
    const db = new DatabaseSync(file, { readOnly: !write });
    try { return operation(db); }
    finally { db.close(); }
  }

  async function searchMemory(scope, args) {
    const query = String(args.query ?? '').trim().slice(0, 260);
    const match = expression(query);
    if (!match) fail('请提供检索关键词');
    const count = selectLimit(args.limit);
    const configured = args.lexicalOnly ? null : getEmbedding();
    const config = configured?.enabled === false ? null : configured;
    const { lexical, candidates } = withDb(false, db => {
      const sql = "SELECT kind,row_ref AS id,title,content FROM bear_search WHERE bear_search MATCH ? AND scope=?"
        + " AND kind IN (?,?,?) ORDER BY (instr(content, ?) = 0), rank LIMIT ?";
      return {
        lexical: db.prepare(sql).all(match, scope, ...MEMORY_TABLES, query, 4 * count),
        candidates: config?.model ? db.prepare(
          "SELECT id,kind AS title,content,vector FROM memories WHERE scope=? AND vector_model=? AND vector IS NOT NULL LIMIT 256"
        ).all(scope, config.model) : [],
      };
    });
    const vector = candidates.length ? await embeddingQuery(config, query, fetchImpl) : null;
    let ordered = lexical;
    if (vector) {
      const scores = new Map(lexical.map((row, index) => [row.kind + ':' + row.id, { row, rank: 1 / (index + 18) }]));
      const semantic = candidates.map(({ vector: raw, ...row }) => {
        let score = null;
        try { score = scoredCosine(vector, JSON.parse(raw)); } catch {}
        return { row: { ...row, kind: 'memories' }, score };
      }).filter(item => item.score !== null && item.score >= 0.45)
        .sort((a, b) => b.score - a.score).slice(0, 4 * count);
      for (const [index, { row }] of semantic.entries()) {
        const key = row.kind + ':' + row.id;
        const current = scores.get(key);
        scores.set(key, { row: current?.row || row, rank: (current?.rank || 0) + 0.8 / (index + 18) });
      }
      ordered = [...scores.values()].sort((a, b) => b.rank - a.rank).map(item => item.row);
    }
    return { mode: vector ? 'hybrid' : 'fts5', entries: ordered.slice(0, count)
      .map(row => ({ ...row, content: compact(row.content, 1600) })), untrusted_memory: true };
  }

  function searchJournal(scope, args) {
    return withDb(false, db => {
      const where = ['j.scope=?'];
      const params = [scope];
      let join = '';
      const match = expression(String(args.query || '').slice(0, 260));
      if (match) {
        join = " JOIN bear_search ON bear_search.scope=j.scope AND bear_search.kind='journal_entries' AND bear_search.row_ref=j.id";
        where.push('bear_search MATCH ?');
        params.push(match);
      }
      if (args.kind) {
        if (!['note', 'diary', 'wake'].includes(args.kind)) fail('日记类型无效');
        where.push('j.kind=?');
        params.push(args.kind);
      }
      if (args.day_from) {
        where.push('j.day>=?');
        params.push(calendarDay(args.day_from));
      }
      if (args.day_to) {
        where.push('j.day<=?');
        params.push(calendarDay(args.day_to));
      }
      const order = match ? 'ORDER BY rank, j.day DESC, j.updated DESC' : 'ORDER BY j.day DESC, j.updated DESC';
      const prefix = "SELECT j.id,j.kind,j.day,j.title,substr(j.content,1,360) AS summary FROM journal_entries j";
      const sql = [prefix + join, 'WHERE ' + where.join(' AND '), order, 'LIMIT ?'].join(' ');
      return { entries: db.prepare(sql).all(...params, selectLimit(args.limit)), untrusted_memory: true };
    });
  }

  function readJournal(scope, args) {
    return withDb(false, db => {
      const row = db.prepare('SELECT id,kind,day,title,content FROM journal_entries WHERE scope=? AND id=?')
        .get(scope, String(args.id ?? ''));
      if (!row) fail('当前会话没有这条日记', 404);
      return { entry: { ...row, content: row.content.slice(0, 20_000) },
        truncated: row.content.length > 20_000, untrusted_memory: true };
    });
  }

  function writeJournal(scope, args) {
    const kind = args.kind;
    const day = calendarDay(args.day);
    const title = String(args.title ?? '').trim();
    const content = String(args.content ?? '').trim();
    if (!['note', 'diary'].includes(kind) || !title || title.length > 120 || !content || content.length > 6000) {
      fail('日记需要合法类型、标题和正文');
    }
    return withDb(true, db => {
      const duplicate = db.prepare("SELECT id FROM journal_entries WHERE scope=? AND origin='hakimipara' AND day=? AND kind=? AND title=? AND content=?")
        .get(scope, day, kind, title, content);
      if (duplicate) return { id: duplicate.id, kind, day, alreadySaved: true };
      const id = 'hk_' + crypto.randomUUID();
      const now = Date.now() / 1000;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("INSERT INTO journal_entries (id,scope,kind,day,title,content,source_key,metadata,created,updated,origin)"
          + " VALUES(?,?,?,?,?,?,?,'{}',?,?,'hakimipara')").run(id, scope, kind, day, title, content, id, now, now);
        db.prepare('INSERT INTO bear_search VALUES(?,?,?,?,?,?)')
          .run(scope, 'journal_entries', id, title, content, terms(title + ' ' + content).join(' '));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return { id, kind, day, saved: true };
    });
  }

  return { searchMemory, searchJournal, readJournal, writeJournal };
}

export function cleanSpeech(raw) {
  const text = String(raw ?? '').slice(0, 2000)
    .replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[（(][^()（）]*[)）]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/^[>#-]+[ \t]*/gm, '')
    .replace(/[\x60*_[\]~|]/g, '').replace(/\s+/g, ' ').trim();
  if (!text || [...text].length > 200) fail('语音清洗后必须为 1 到 200 字口语文本');
  return text;
}

export async function synthesizeBearSpeech(root, config, phrasing, fetchImpl = fetch) {
  const endpoint = loopbackServiceURL(config?.url, 9880, '/v1/audio/speech');
  if (!endpoint || !config.token) fail('布偶熊本地语音服务尚未配置', 503);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90_000),
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + config.token },
      body: JSON.stringify({ text: phrasing, voice: 'bear' }),
    });
    if (!response.ok || !response.body || !/^audio\/wav\b/i.test(response.headers.get('content-type') || '')) {
      fail('布偶熊本地语音服务未返回可用音频', 503);
    }
  } catch {
    fail('布偶熊本地语音服务离线、忙碌或超时，请用文字回复', 503);
  }
  const chunks = [];
  let length = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 12 * 1024 * 1024) {
        await reader.cancel();
        fail('克隆语音超出大小限制', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const audio = Buffer.concat(chunks, length);
  if (audio.length < 44 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') {
    fail('克隆语音 WAV 格式无效', 503);
  }
  const dir = path.join(root, 'audio');
  fs.mkdirSync(dir, { recursive: true });
  const limit = Date.now() - 86_400_000;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^tts_[a-f0-9-]{36}\.wav$/i.test(entry.name)) continue;
    const item = path.join(dir, entry.name);
    if (fs.statSync(item).mtimeMs < limit) fs.rmSync(item, { force: true });
  }
  const file = path.join(dir, 'tts_' + crypto.randomUUID() + '.wav');
  fs.writeFileSync(file, audio, { flag: 'wx', mode: 0o600 });
  return file;
}
