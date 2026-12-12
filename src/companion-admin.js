import { assertScope } from './companion-store.js';
import { fail } from './bear-tools-state.js';
import { evaluatePolicy, suggestPolicy } from './companion-evaluation.js';

export class CompanionAdmin {
  constructor(deps) { Object.assign(this, deps); }

  scopes() {
    const known = this.store.db.prepare('SELECT scope,max(n) n FROM inputs GROUP BY scope ORDER BY n DESC LIMIT 200').all();
    return [...new Set([this.owner(), ...this.active(), ...known.map(r => r.scope)])]
      .filter(k => /^(group|private):[1-9]\d{0,15}$/.test(k) && this.allowed(k));
  }

  async status(key) {
    const { controls, store, rhythm, memory, media, diary } = this;
    const scopes = this.scopes();
    const scope = key || scopes[0] || '';
    if (scope && !scopes.includes(scope)) fail('会话已不可用', 403);
    const feedback = this.feedback().filter(e => e.key === scope).slice(-80);
    const out = {
      scopes, scope, policy: controls.current, history: controls.history(), budget: controls.budget(),
      suggestions: suggestPolicy(controls.config, feedback), services: this.services(scope),
      reviews: memory.pendingProfiles().filter(r => scopes.includes(r.scope)),
    };
    if (out.services.stickers) {
      const recent = scope && store.db.prepare("SELECT outcome FROM diagnostics WHERE scope=? AND feature='sticker_search' ORDER BY n DESC LIMIT 1").get(scope);
      out.services.stickers = { ...out.services.stickers, mode: recent?.outcome || 'unqueried' };
    }
    if (!scope) return out;
    const owner = scope === this.owner();
    const history = store.db.prepare('SELECT at,feature,outcome,amount FROM diagnostics WHERE scope=? ORDER BY n DESC LIMIT 70').all(scope);
    const receipts = store.db.prepare('SELECT n,type,status,message,created,updated FROM qq_outbox WHERE scope=?'
      + " ORDER BY (status='unknown') DESC,n DESC LIMIT 60").all(scope);
    const checkpoints = store.db.prepare('SELECT id,at,seq FROM checkpoints WHERE scope=?').get(scope);
    const recovery = store.db.prepare("SELECT outcome,at,amount FROM diagnostics WHERE scope=? AND feature='recovery' ORDER BY n DESC LIMIT 1").get(scope);
    if (recovery && recovery.outcome !== 'unavailable') {
      const window = store.db.prepare('SELECT pages,gaps,ranges FROM recovery_windows WHERE scope=? AND account=(SELECT account FROM checkpoints WHERE scope=?)').get(scope, scope);
      if (window) Object.assign(recovery, { pages: window.pages, gaps: window.gaps, ranges: JSON.parse(window.ranges) });
    }
    const stats = rhythm.stats(scope);
    let articles = [];
    try { articles = diary.search(scope, { limit: 12 }).entries; }
    catch { out.diaryUnavailable = true; }
    const notes = memory.list(scope);
    return { ...out, owner, historyLog: history, receipts, checkpoints, recovery, stats, articles,
      proactive: rhythm.blocked(scope, 'proactive') || 'allow', continuation: owner ? rhythm.blocked(scope, 'continuation') || 'allow' : 'owner_only',
      feedback: feedback.slice(-10).reverse().map(e => ({ time: e.time, message: this.redact(String(e.message || '')).slice(0, 240) })),
      tasks: media.list(scope).map(({ result, ...task }) => ({ ...task, reason: result?.reason, coverage: result?.coverage, speech: result?.transcript?.status })),
      reminders: owner ? this.state.followup('list', scope, { include_done: true }).items : [],
      memory: notes, relationships: [...new Set(notes.map(r => r.author))]
        .slice(0, 12).map(person => memory.relationship(scope, person, Number.MAX_SAFE_INTEGER)),
    };
  }

  async act(data) {
    const { controls, store, rhythm, memory, media, diary, state } = this;
    const { action, scope, id, revision } = data;
    if (action === 'checkBrowser') return this.checkBrowser();
    if (action === 'evaluate') return { cases: evaluatePolicy(controls.config, data.patch) };
    if (action === 'save') return controls.save(data.patch, revision);
    if (action === 'rollback') return controls.rollback(data.target, revision);
    if (!this.scopes().includes(assertScope(scope))) fail('会话已不可用', 403);
    if (action === 'quiet') {
      if (!Number.isInteger(data.minutes) || data.minutes < 0 || data.minutes > 10080) fail('勿扰时长无效');
      rhythm.setQuiet(scope, data.minutes ? store.now() + data.minutes * 60000 : 0);
      return { updated: true };
    }
    if (action === 'review') {
      if (typeof data.approved !== 'boolean' || !memory.pendingProfiles().some(r => r.id === id && r.scope === scope)) fail('申请失效', 409);
      return this.review(id, data.approved);
    }
    if (action === 'forget') {
      if (!Number.isInteger(revision)) fail('需要核对记忆版本');
      return memory.remove(scope, id, null, { operator: true, revision });
    }
    if (action === 'correct') {
      const note = memory.list(scope).find(row => row.id === id);
      if (!note || note.revision !== revision) fail('记忆已更新，请重新加载', 409);
      const saved = memory.save(scope, Number.MAX_SAFE_INTEGER, {
        source_id: data.source_id, person_id: note.author, slot: note.slot, kind: note.kind, quote: data.quote,
      });
      if (!saved.unchanged) this.retire(scope);
      return saved;
    }
    if (action === 'archive') {
      return memory.search(scope, { query: data.query, limit: 15 }, Number.MAX_SAFE_INTEGER);
    }
    if (action === 'hide') {
      if (data.kind === 'journal_entries' && /^daily-/.test(id)) diary.hide(scope, id);
      else memory.hideImport(scope, data.kind, id);
      this.retire(scope);
      return { hidden: true };
    }
    if (action === 'diary') return diary.read(scope, { id: String(id) });
    if (action === 'recheck') {
      if (!Number.isSafeInteger(data.n) || !store.db.prepare("SELECT 1 FROM qq_outbox WHERE scope=? AND n=? AND status='unknown'").get(scope, data.n)) {
        fail('回执已更新或不可用', 409);
      }
      return { confirmed: await this.delivery.recheck(data.n) };
    }
    if (action === 'cancelTask') return media.cancel(scope, id);
    if (action === 'createReminder' && scope === this.owner()) {
      const { title, note, due_at, kind, recurrence } = data;
      if (typeof title !== 'string' || typeof due_at !== 'string' || (note != null && typeof note !== 'string')) fail('提醒内容无效');
      return this.createReminder(scope, { title, note, due_at, kind, recurrence });
    }
    if (action === 'reminder' && scope === this.owner()) {
      if (!Number.isInteger(revision) || !['open', 'cancelled', 'done'].includes(data.status)) fail('无效的提醒操作');
      return state.followup('update', scope, { id, revision, status: data.status,
        ...(data.status === 'open' ? { due_at: String(data.due_at || '') } : {}) });
    }
    fail('未知操作或权限不足', 403);
  }
}
