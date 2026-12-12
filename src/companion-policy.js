import { randomUUID } from 'node:crypto';
import { dayInChina, digest, transaction } from './companion-store.js';
import { fail } from './bear-tools-state.js';

export const defaults = Object.freeze({
  dayStart: 8, dayEnd: 23, cooldownMinutes: 90, proactivePerDay: 3, maxUnanswered: 2,
  continuationsPerDay: 0, continuationSeconds: 45, concerns: true, dailyDiary: true,
  dailyCalls: 60, dailyCost: 0, reserveCost: 0.1, recall: true, stickerWarmup: true,
  repeatDays: 0, reviewAllAliases: false,
});
const limits = {
  dayStart: [0, 23], dayEnd: [1, 24], cooldownMinutes: [1, 1440], proactivePerDay: [0, 20],
  maxUnanswered: [1, 5], continuationsPerDay: [0, 10], continuationSeconds: [15, 180],
  dailyCalls: [0, 2000], dailyCost: [0, 10000], reserveCost: [0.001, 1000], repeatDays: [0, 30],
};

export function validatePolicy(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('设置需要对象');
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(defaults, k)) fail('未知的设置');
    const range = limits[k];
    if (typeof v !== typeof defaults[k] || (range && (!Number.isFinite(v) || v < range[0] || v > range[1]
      || (!['dailyCost', 'reserveCost'].includes(k) && !Number.isInteger(v))))) fail('设置值无效 ' + k);
  }
  const next = { ...base, ...patch };
  if (next.dayStart >= next.dayEnd) fail('允许主动聊天的开始时间要早于结束时间');
  return next;
}

// Counts are a hard cap on optional background starts. Dollar amounts use the
// configured price table and are an estimate, not an API-side spending limit.
export class CompanionPolicy {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.sessions = new Map();
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS companion_settings(revision INTEGER PRIMARY KEY, settings TEXT, changed INTEGER, origin TEXT)',
      'CREATE TABLE IF NOT EXISTS background_calls(id TEXT PRIMARY KEY, scope TEXT, day TEXT, kind TEXT, started INTEGER, reserved REAL, finished INTEGER)',
      'CREATE INDEX IF NOT EXISTS calls_day ON background_calls(day)',
      'CREATE TABLE IF NOT EXISTS background_usage(sample TEXT PRIMARY KEY, id TEXT, tokens INTEGER, cost REAL)',
      'CREATE INDEX IF NOT EXISTS usage_call ON background_usage(id)',
    ].join(';'));
    this.current = this.history(1)[0] || { revision: 0, settings: { ...defaults } };
    const cutoff = store.now() - 90 * 86400_000;
    this.db.prepare('DELETE FROM background_usage WHERE id IN (SELECT id FROM background_calls WHERE started<?)').run(cutoff);
    this.db.prepare('DELETE FROM background_calls WHERE started<?').run(cutoff);
  }

  get config() { return this.current.settings; }

  history(limit = 10) {
    return this.db.prepare('SELECT * FROM companion_settings ORDER BY revision DESC LIMIT ?').all(limit)
      .map(r => ({ ...r, settings: validatePolicy(defaults, JSON.parse(r.settings)) }));
  }

  save(patch, expected, origin = 'console') {
    if (this.current.revision !== expected) fail('设置已变化，请刷新', 409);
    const settings = validatePolicy(this.config, patch);
    const changed = this.store.now();
    const revision = expected + 1;
    this.db.prepare('INSERT INTO companion_settings VALUES(?,?,?,?)').run(revision, JSON.stringify(settings), changed, origin);
    this.current = { settings, revision, changed, origin };
    return this.current;
  }

  rollback(revision, expected) {
    const prior = revision === 0 ? defaults : this.history(50).find(r => r.revision === revision)?.settings;
    if (!prior) fail('找不到此设置版本', 404);
    return this.save(prior, expected, 'rollback');
  }

  budget(day = dayInChina(this.store.now())) {
    const rows = this.db.prepare(
      'SELECT c.kind,c.finished,c.reserved,coalesce(sum(u.cost),0) cost,coalesce(sum(u.tokens),0) tokens,max(u.cost IS NULL) unpriced'
      + ' FROM background_calls c LEFT JOIN background_usage u ON u.id=c.id WHERE c.day=? GROUP BY c.id').all(day);
    const byKind = {};
    let cost = 0, reserved = 0, tokens = 0, estimated = 0;
    for (const row of rows) {
      byKind[row.kind] = (byKind[row.kind] || 0) + 1;
      cost += row.cost;
      tokens += row.tokens;
      if (!row.finished || !row.tokens || row.unpriced) {
        reserved += Math.max(0, row.reserved - row.cost);
        estimated++;
      }
    }
    return { day, calls: rows.length, cost, reserved, tokens, estimated, byKind };
  }

  reserve(scope, kind, session = '') {
    const id = transaction(this.db, () => {
      const { dailyCalls, dailyCost, reserveCost } = this.config;
      const budget = this.budget();
      if (budget.calls >= dailyCalls || (dailyCost && budget.reserved + budget.cost + reserveCost > dailyCost + 1e-9)) {
        this.store.trace(scope, kind, 'budget_exhausted');
        return null;
      }
      const id = randomUUID();
      this.db.prepare('INSERT INTO background_calls VALUES(?,?,?,?,?,?,NULL)')
        .run(id, scope, budget.day, kind, this.store.now(), reserveCost);
      return id;
    });
    if (session && id) this.bind(session, id);
    return id;
  }

  bind(session, id) {
    if (session && id) this.sessions.set(session, id);
  }

  unpriced(id, usage) {
    const tokens = usage?.total_tokens ?? ((usage?.input_tokens || 0) + (usage?.output_tokens || 0));
    if (!id || !Number.isSafeInteger(tokens) || tokens < 1) return;
    this.db.prepare('INSERT OR REPLACE INTO background_usage VALUES(?,?,?,NULL)').run(digest('unpriced/' + id), id, tokens);
  }

  usage(session, sample, tokens, cost) {
    const id = this.sessions.get(session);
    if (!id || !Number.isFinite(cost) || cost < 0 || !Number.isFinite(tokens) || tokens < 0) return;
    this.db.prepare('INSERT INTO background_usage VALUES(?,?,?,?) ON CONFLICT(sample) DO UPDATE SET tokens=excluded.tokens,cost=excluded.cost')
      .run(digest(sample), id, tokens, cost);
  }

  finish(id) {
    if (!id) return;
    this.db.prepare('UPDATE background_calls SET finished=? WHERE id=? AND finished IS NULL').run(this.store.now(), id);
    for (const [session, value] of this.sessions) if (value === id) this.sessions.delete(session);
  }
}
