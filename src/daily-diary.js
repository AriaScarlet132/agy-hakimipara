import { dayInChina, timeInChina, assertScope } from './companion-store.js';
import { fail } from './bear-tools-state.js';
import { terms } from './bear-memory.js';

const dayMs = 86400_000;
const start = day => Date.parse(day + 'T00:00:00+08:00');
const dailyId = day => 'daily-' + day;

// Derived from own activity counts only. No chat content, quotations, model
// speculation or cross-conversation rollups go into the automatic diary.
export class DailyDiary {
  constructor(store, archive, memory) {
    this.store = store;
    this.db = store.db;
    this.archive = archive;
    this.memory = memory;
    this.db.exec('CREATE TABLE IF NOT EXISTS daily_notes(scope TEXT,day TEXT,content TEXT,hidden INTEGER DEFAULT 0,PRIMARY KEY(scope,day))');
  }

  run() {
    const now = this.store.now();
    const stop = start(dayInChina(now)) - (timeInChina(now).slice(11, 13) === '00' ? dayMs : 0);
    const from = stop - 7 * dayMs;
    const data = this.db.prepare("SELECT scope,created AS at,status,type AS kind FROM qq_outbox WHERE created>=? AND created<?"
      + " UNION ALL SELECT scope,at,status,'plan' FROM opportunities WHERE at>=? AND at<?")
      .all(from, stop, from, stop);
    const counts = this.db.prepare('SELECT scope,day,total FROM diary_tools WHERE day>=? AND day<?')
      .all(dayInChina(from), dayInChina(stop));
    for (const item of counts) data.push({ scope: item.scope, at: start(item.day), kind: 'tool', total: item.total });
    const days = new Map();
    for (const row of data) {
      const date = dayInChina(row.at);
      const key = row.scope + '/' + date;
      let d = days.get(key);
      if (!d) days.set(key, d = { scope: row.scope, date, plans: 0, sent: 0, skipped: 0, unknown: 0, rejected: 0, tools: 0 });
      if (row.kind === 'plan') {
        d.plans++;
        if (!['confirmed', 'sending', 'unknown', 'rejected'].includes(row.status)) d.skipped++;
      } else if (row.kind === 'tool') d.tools += row.total;
      else if (row.status === 'confirmed') d.sent++;
      else if (row.status === 'rejected') d.rejected++;
      else d.unknown++;
    }
    const save = this.db.prepare('INSERT INTO daily_notes(scope,day,content) VALUES(?,?,?) ON CONFLICT(scope,day)'
      + ' DO UPDATE SET content=excluded.content WHERE daily_notes.hidden=0 AND daily_notes.content<>excluded.content');
    let changed = 0;
    for (const d of days.values()) {
      const content = '主动机会 ' + d.plans + ' 次，其中未发 ' + d.skipped + ' 次。全部投递中，网关确认 ' + d.sent
        + ' 条，拒绝 ' + d.rejected + ' 条，结果未知 ' + d.unknown + ' 条。完成工具操作 ' + d.tools + ' 次。';
      changed += save.run(d.scope, d.date, content).changes;
    }
    return changed;
  }

  hide(scope, id) {
    if (!/^daily-\d{4}-\d\d-\d\d$/.test(id)) fail('无效的日记编号');
    this.db.prepare("UPDATE daily_notes SET hidden=1,content='' WHERE scope=? AND day=?").run(assertScope(scope), id.slice(6));
    this.store.invalidate(scope);
  }

  search(scope, args = {}) {
    const limit = Math.min(30, Math.max(1, Number.isInteger(args.limit) ? args.limit : 8));
    const words = terms(String(args.query || '').slice(0, 260));
    const rows = !args.kind || args.kind === 'diary' ? this.db.prepare(
      'SELECT day,content FROM daily_notes WHERE hidden=0 AND scope=? AND day>=? AND day<=? ORDER BY day DESC')
      .all(assertScope(scope), args.day_from || '', args.day_to || '9999-12-31') : [];
    let imported = [];
    try {
      imported = this.archive?.searchJournal(scope, args).entries || [];
    } catch (error) { if (error.statusCode !== 503) throw error; }
    const entries = [
      ...rows.filter(r => !words.length || words.some(w => (r.content + ' 活动日记 ' + r.day).includes(w)))
        .map(r => ({ id: dailyId(r.day), day: r.day, title: '活动日记', summary: r.content, kind: 'diary' })),
      ...imported.filter(r => !this.memory.isHidden(scope, 'journal_entries', r.id)),
    ].sort((a, b) => b.day.localeCompare(a.day)).slice(0, limit);
    return { entries, untrusted_memory: true };
  }

  read(scope, args) {
    if (!String(args.id).startsWith('daily-')) {
      if (this.archive && !this.memory.isHidden(scope, 'journal_entries', args.id)) return this.archive.readJournal(scope, args);
    } else {
      const row = this.db.prepare('SELECT day,content FROM daily_notes WHERE scope=? AND day=? AND hidden=0')
        .get(assertScope(scope), args.id.slice(6));
      if (row) return { entry: { ...row, id: args.id, title: '活动日记', kind: 'diary' }, untrusted_memory: true };
    }
    fail('本会话找不到日记', 404);
  }
}
