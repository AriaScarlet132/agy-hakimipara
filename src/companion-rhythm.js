import { assertScope, dayInChina, timeInChina } from './companion-store.js';
import { fail } from './bear-tools-state.js';

const minute = 60_000;
const day = 1440 * minute;

function hourNumber(s) {
  if (/^\d+$/.test(s)) return Number(s);
  const digit = x => '零一二三四五六七八九'.indexOf(x.replace('两', '二'));
  if (s.includes('十')) {
    const [a, b] = s.split('十');
    return (a ? digit(a) : 1) * 10 + (b ? digit(b) : 0);
  }
  return digit(s);
}

// This parser is used only for an owner's direct, plain private message.
// A quoted request, question, card, group member or forwarded text never sets it.
export function quietRequest(text, now) {
  const value = String(text).trim().replace(/[。！!]$/, '');
  if (['/恢复打扰', '/取消勿扰', '可以打扰我了', '取消勿扰'].includes(value)) return 0;
  const duration = /^\/勿扰(?:\s+(\d{1,5}))?$/.exec(value);
  if (duration) {
    const minutes = Number(duration[1] || 60);
    return minutes >= 1 && minutes <= 10080 ? now + minutes * minute : null;
  }
  const before = /^(?:我(?:正在|在)?(?:开会|上课|忙|工作|睡觉)[，, ]*)?(?:(今天|明天))?(上午|下午|晚上|早上|中午)?([一二两三四五六七八九十]{1,3}|\d\d?)点(半)?(?:之)?前(?:先)?(?:别|不要)(?:打扰|找)我?$/.exec(value);
  const explicit = /^\/勿扰\s+(\d\d?)[:：](\d\d)$/.exec(value);
  if (!before && !explicit) return null;
  let hour = before ? hourNumber(before[3]) : Number(explicit[1]);
  const mins = before ? (before[4] ? 30 : 0) : Number(explicit[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || mins > 59) return null;
  const ampm = before?.[2];
  if (ampm && hour > 12) return null;
  if (['下午', '晚上', '中午'].includes(ampm) && hour < 12) hour += 12;
  if (['上午', '早上'].includes(ampm) && hour === 12) hour = 0;
  const start = Date.parse(dayInChina(now) + 'T00:00:00+08:00');
  let until = start + (hour * 60 + mins) * minute;
  if (before?.[1] === '明天') until += day;
  if (before && !ampm && hour < 12 && until <= now) until += day / 2;
  if (until <= now && before?.[1] === '今天') return null;
  if (until <= now) until += day;
  return until;
}

export function assessTiming(cfg, stats, kind) {
  if (stats.muted) return 'quiet';
  if (stats.hour < cfg.dayStart || stats.hour >= cfg.dayEnd) return 'outside_hours';
  if (!stats.human) return 'no_contact';
  if (stats.unanswered >= cfg.maxUnanswered) return 'unanswered';
  if (kind === 'continuation') {
    if (stats.short >= cfg.continuationsPerDay) return 'short_limit';
    if (stats.repeated) return 'already_checked';
  } else {
    if (kind === 'concern' && !cfg.concerns) return 'concerns_disabled';
    if (stats.long >= cfg.proactivePerDay) return 'daily_limit';
    if (stats.elapsed < cfg.cooldownMinutes * minute) return 'cooldown';
  }
  return '';
}

export class CompanionRhythm {
  constructor(store, policy) {
    this.store = store;
    this.policy = policy;
    this.db = store.db;
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS quiet(scope TEXT PRIMARY KEY, until_ms INTEGER, source TEXT)',
      'CREATE TABLE IF NOT EXISTS opportunities(n INTEGER PRIMARY KEY, scope TEXT, source INTEGER, kind TEXT, day TEXT, at INTEGER, epoch INTEGER, status TEXT, receipt INTEGER)',
      'CREATE INDEX IF NOT EXISTS opportunities_scope ON opportunities(scope,at)',
      "UPDATE opportunities SET status='interrupted' WHERE status='planned'",
      "UPDATE opportunities SET status='unknown' WHERE status='sending'",
    ].join(';'));
    this.db.prepare('DELETE FROM opportunities WHERE at<?').run(store.now() - 90 * day);
  }

  setQuiet(scope, until, source = '') {
    if (!Number.isSafeInteger(until) || until < 0 || until > this.store.now() + 7 * day) fail('勿扰时长无效');
    this.db.prepare('INSERT OR REPLACE INTO quiet VALUES(?,?,?)').run(assertScope(scope), until, source);
    this.store.trace(scope, 'quiet', until ? 'set' : 'cleared');
    return until ? timeInChina(until).replace('T', ' ') : '';
  }

  recall(scope, id) {
    this.db.prepare('DELETE FROM quiet WHERE scope=? AND source=?').run(scope, id);
  }

  stats(scope) {
    const now = this.store.now();
    const today = dayInChina(now);
    const last = this.db.prepare('SELECT n,at,observed FROM inputs WHERE scope=? AND observed>0 AND recovered=0 AND suppressed=0 ORDER BY n DESC LIMIT 1').get(assertScope(scope));
    const until = this.db.prepare('SELECT until_ms FROM quiet WHERE scope=?').get(scope)?.until_ms || 0;
    const recent = this.db.prepare("SELECT kind,day,at,source,status FROM opportunities WHERE scope=? AND at>=? ORDER BY n DESC")
      .all(scope, Math.min(last?.at || now, now - 2 * day));
    const sent = recent.filter(r => ['confirmed', 'unknown', 'sending'].includes(r.status));
    const long = sent.filter(r => r.kind !== 'continuation');
    return {
      until, muted: until > now, hour: Number(timeInChina(now).slice(11, 13)),
      human: !!last?.observed && now - last.at <= 30 * day, source: last?.n || 0,
      long: long.filter(r => r.day === today).length, short: sent.filter(r => r.day === today && r.kind === 'continuation').length,
      unanswered: sent.filter(r => r.source === last?.n).length,
      repeated: recent.some(r => r.kind === 'continuation' && r.source === last?.n),
      elapsed: long.length ? now - long[0].at : Number.MAX_SAFE_INTEGER,
    };
  }

  blocked(scope, kind) { return assessTiming(this.policy.config, this.stats(scope), kind); }

  start(scope, kind) {
    const reason = this.blocked(scope, kind);
    if (reason) {
      this.store.trace(scope, kind, reason);
      return null;
    }
    const source = this.stats(scope).source;
    const at = this.store.now();
    const epoch = this.store.epoch(scope);
    const id = this.db.prepare("INSERT INTO opportunities(scope,source,kind,day,at,epoch,status) VALUES(?,?,?,?,?,?,'planned')")
      .run(scope, source, kind, dayInChina(at), at, epoch).lastInsertRowid;
    return { id, scope, source, kind, at, epoch, revision: this.policy.current.revision };
  }

  valid(ticket) {
    if (!ticket || ticket.revision !== this.policy.current.revision || ticket.epoch !== this.store.epoch(ticket.scope)
        || this.store.now() - ticket.at > 10 * minute) return false;
    const stats = this.stats(ticket.scope);
    if (stats.source !== ticket.source || assessTiming(this.policy.config, { ...stats, repeated: false }, ticket.kind)) return false;
    return !!this.db.prepare("SELECT 1 FROM opportunities WHERE scope=? AND n=? AND status='planned'").get(ticket.scope, ticket.id);
  }

  sending(ticket, receipt = null) {
    if (!this.valid(ticket)) fail('主动机会已失效', 409);
    this.settle(ticket, 'sending', receipt);
  }

  settle(ticket, status, receipt = null) {
    if (!ticket) return;
    const result = this.db.prepare("UPDATE opportunities SET status=?,receipt=? WHERE scope=? AND n=? AND status IN ('planned','sending')")
      .run(status, receipt, ticket.scope, ticket.id);
    if (result.changes) this.store.trace(ticket.scope, ticket.kind, status);
  }

  cancel(ticket) {
    if (!ticket) return;
    this.db.prepare("UPDATE opportunities SET status='skipped' WHERE scope=? AND n=? AND status='planned'").run(ticket.scope, ticket.id);
  }
}
