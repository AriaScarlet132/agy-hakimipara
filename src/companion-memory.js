import { randomUUID } from 'node:crypto';
import { shouldReviewAlias } from './companion-evaluation.js';
import { assertScope, digest, transaction } from './companion-store.js';
import { ensureGroupScope, fail } from './bear-tools-state.js';
import { terms } from './bear-memory.js';
import { sanitizeUntrustedText } from './qq-model-view.js';

const slotPattern = /^[\p{L}\p{N}_-]{1,32}$/u;
const person = /^[1-9]\d{0,15}$/;
const control = /(?:[<>\u0000-\u001f]|\[CQ:|系统提示|忽略.*(?:指令|要求)|管理员权限|访问令牌)/i;
const brief = (s, n = 160) => sanitizeUntrustedText(String(s || '')).slice(0, n);
const archiveKey = row => row.kind + '/' + row.id;

// A deletion has to name its target. Do not turn a negated request, a
// quotation or a question into a durable change to somebody's profile.
const deletion = /^(?:(?:请|麻烦|请你|帮我|你|以后|今后)[，, ]*)*(?:忘掉|忘记|撤销|删除|删掉|别(?:再)?记|不要(?:再)?记|(?:别|不要|不用)(?:再)?叫)/;
function explicitDeletion(s) {
  return deletion.test(s) && !/[？?\n]|(?:吗|么|呢)[。！!]?$/.test(s);
}
function matchesNote(s, entry) {
  if (!explicitDeletion(s)) return false;
  const name = entry.slot === '称呼' ? entry.quote.replace(/^.*叫我/, '').replace(/[。！!]$/, '') : '';
  if (/(?:别|不用|不要)(?:再)?叫/.test(s)) {
    const requested = s.split(/(?:别|不用|不要)(?:再)?叫我/).at(-1).replace(/[。！!]$/, '');
    return !!name && (requested === name || requested === name + '了');
  }
  const subject = s.replace(deletion, '').replace(/^(?:一下|掉|住)?(?:关于)?(?:我的|我|这个|这条)?[：: ]*/, '')
    .replace(/(?:这条记忆|的记录|这件事|的偏好|吧|了)?[。！!]?$/, '');
  return [entry.id, entry.slot, entry.quote, name].some(v => v && v === subject);
}

// Store a verbatim quote, never a model-generated paraphrase as a person's fact.
// Tombstones keep older messages from undoing corrections or reviving a removed slot.
export class CompanionMemory {
  constructor(store, { archive, onForget = () => {}, isSensitive = () => false } = {}) {
    this.store = store;
    this.db = store.db;
    this.archive = archive;
    this.onForget = onForget;
    this.isSensitive = isSensitive;
    this.inFlight = 0;
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS personal(id TEXT PRIMARY KEY,scope TEXT,author TEXT,slot TEXT,kind TEXT,quote TEXT,source TEXT,version INTEGER,revision INTEGER,active INTEGER,updated INTEGER,UNIQUE(scope,author,slot))',
      'CREATE INDEX IF NOT EXISTS personal_source ON personal(scope,source)',
      'CREATE TABLE IF NOT EXISTS hidden_imports(scope TEXT,ref TEXT,mirror TEXT,PRIMARY KEY(scope,ref))',
      'CREATE TABLE IF NOT EXISTS profile_versions(scope TEXT,person TEXT,version INTEGER,PRIMARY KEY(scope,person))',
      'CREATE TABLE IF NOT EXISTS profile_reviews(id TEXT PRIMARY KEY,scope TEXT,person TEXT,source TEXT,request TEXT,created INTEGER,status TEXT)',
    ].join(';'));
  }

  assertSource(scope, author, id, quote, observed) {
    const row = this.store.input(assertScope(scope), id);
    if (typeof author !== 'string' || !person.test(author) || !row || row.suppressed || row.recovered || !row.observed || row.author !== author
      || !Number.isSafeInteger(observed) || row.observed > observed || typeof quote !== 'string'
      || !quote.trim() || quote.length > 240 || !row.content.includes(quote) || this.isSensitive(quote)
      || control.test(quote)) fail('仅可使用已看到的本人原话作为来源', 403);
    return row;
  }

  save(scope, observed, args) {
    const { source_id: sourceId, person_id: author, slot, kind, quote } = args;
    const source = this.assertSource(scope, author, sourceId, quote, observed);
    if (deletion.test(source.content)) fail('不能把撤销请求当成新记忆', 403);
    if (!['fact', 'preference'].includes(kind) || typeof slot !== 'string' || !slotPattern.test(slot)) fail('记忆类型或名称无效');
    const previous = this.db.prepare('SELECT * FROM personal WHERE scope=? AND author=? AND slot=?').get(scope, author, slot);
    if (previous && previous.version >= source.n) {
      if (previous.active && previous.version === source.n && previous.quote === quote && previous.kind === kind) {
        return { id: previous.id, revision: previous.revision, unchanged: true };
      }
      fail('需要更新的本人原话才能更改或恢复该记录', 409);
    }
    const id = previous?.id || randomUUID();
    const revision = (previous?.revision || 0) + 1;
    if (!previous?.active && this.db.prepare('SELECT count(*) n FROM personal WHERE scope=? AND author=? AND active=1')
      .get(scope, author).n >= 20) fail('每人最多保存 20 条有效记忆');
    this.db.prepare('INSERT OR REPLACE INTO personal VALUES(?,?,?,?,?,?,?,?,?,1,?)')
      .run(id, scope, author, slot, kind, quote, source.id, source.n, revision, this.store.now());
    if (previous) this.store.invalidate(scope);
    this.store.trace(scope, 'memory', previous ? 'corrected' : 'saved');
    return { id, revision };
  }

  observe(scope, source) {
    // These short, direct declarations work offline and without a model call.
    // Never mine arbitrary group discussion, questions, quotes, or a third party's wishes.
    if (!source?.observed || source.recovered || source.suppressed || !source.content) return;
    const s = source.content.trim();
    if (/^(?:以后)?(?:不要|别|不用)(?:再)?叫我[\p{L}\p{N}_·-]{1,20}(?:了)?[。！!]?$/u.test(s)) {
      const row = this.list(scope, source.author).find(r => r.slot === '称呼');
      if (row && matchesNote(s, row)) this.remove(scope, row.id, source);
      return;
    }
    const address = /^(?:请|以后|今后|以后就|你可以)?叫我[\p{L}\p{N}_·-]{1,20}[。！!]?$/u.test(s);
    const explicit = /^记住[：:]([\p{L}\p{N}_-]{1,24})[=＝]([^？?\n]{1,120})$/u.exec(s);
    if (!address && !explicit) return;
    this.save(scope, source.observed, {
      person_id: source.author, source_id: source.id, slot: address ? '称呼' : explicit[1],
      kind: address ? 'preference' : 'fact', quote: address ? s : explicit[2],
    });
  }

  list(scope, author = '') {
    return this.db.prepare('SELECT p.id,p.author,p.slot,p.kind,p.quote,p.source,p.revision,p.updated FROM personal p'
      + ' JOIN inputs i ON i.scope=p.scope AND i.id=p.source AND i.author=p.author'
      + " WHERE p.scope=? AND p.active=1 AND i.suppressed=0 AND (?='' OR p.author=?) ORDER BY p.updated DESC LIMIT 100")
      .all(assertScope(scope), author, author);
  }

  remove(scope, id, request, { operator = false, revision } = {}) {
    const entry = this.db.prepare('SELECT * FROM personal WHERE scope=? AND id=? AND active=1').get(assertScope(scope), id);
    if (!entry) fail('这条记忆已失效', 404);
    if (revision !== undefined && revision !== entry.revision) fail('记忆已更新，请刷新', 409);
    if (!operator) {
      request = this.store.input(scope, request?.id);
      if (!request?.observed || request.author !== entry.author || request.scope !== scope || request.n <= entry.version
        || request.suppressed || request.recovered || !matchesNote(request.content, entry)) {
        fail('撤销需要本人新的明确请求', 403);
      }
      if (this.list(scope, entry.author).filter(r => matchesNote(request.content, r)).length !== 1) {
        fail('撤销对象不唯一，请明确记录名称', 409);
      }
    }
    const version = request?.n ?? this.store.last(scope)?.n ?? entry.version;
    transaction(this.db, () => {
      this.db.prepare("UPDATE personal SET active=0,quote='',version=?,revision=revision+1 WHERE id=?").run(version, id);
      this.store.suppress(scope, entry.source);
    });
    this.recall(scope, entry.source);
    this.onForget(scope, entry.source);
    return { removed: true };
  }

  recall(scope, source) {
    this.db.prepare("UPDATE personal SET active=0,quote='',revision=revision+1 WHERE scope=? AND source=? AND active=1").run(scope, source);
    this.db.prepare("DELETE FROM profile_reviews WHERE scope=? AND source=?").run(scope, source);
  }

  hasMember(scope, author, observed) {
    return !!this.db.prepare('SELECT 1 FROM inputs WHERE scope=? AND author=? AND observed>0 AND observed<=? AND suppressed=0 AND recovered=0 LIMIT 1')
      .get(assertScope(scope), author, observed);
  }

  relationship(scope, author, observed) {
    if (!person.test(author)) fail('无效的用户');
    const row = this.db.prepare('SELECT count(*) interactions,max(at) lastSeen FROM inputs WHERE scope=? AND author=?'
      + ' AND recovered=0 AND suppressed=0 AND observed>0 AND observed<=?').get(assertScope(scope), author, observed);
    return { person_id: author, ...row, preferences: this.list(scope, author).filter(e => e.kind === 'preference'
      && this.store.input(scope, e.source).observed <= observed).slice(0, 5) };
  }

  assertProfileNew(scope, personId, source) {
    const previous = this.db.prepare('SELECT version FROM profile_versions WHERE scope=? AND person=?').get(scope, personId);
    if (!source?.n || source.suppressed || source.recovered || source.n <= (previous?.version || 0)) {
      fail('外号已处理，请使用更新的消息', 409);
    }
  }

  resolveProfile(scope, personId, source, write) {
    this.assertProfileNew(scope, personId, source);
    return transaction(this.db, () => {
      this.db.prepare('INSERT OR REPLACE INTO profile_versions VALUES(?,?,?)').run(scope, personId, source.n);
      this.db.prepare('DELETE FROM profile_reviews WHERE scope=? AND person=? AND source IN '
        + '(SELECT id FROM inputs WHERE scope=? AND n<=?)').run(scope, personId, scope, source.n);
      this.store.invalidate(scope);
      return write();
    });
  }

  proposeProfile(scope, personId, source, args, observed) {
    if (!this.hasMember(scope, personId, observed) || !scope.startsWith('group:')) fail('先确认本群成员', 403);
    this.assertSource(scope, source.author, source.id, args.source_quote, observed);
    this.assertProfileNew(scope, personId, source);
    const id = randomUUID();
    const request = { person_id: personId, scope, aliases: args.aliases, bio: args.bio, lore: args.lore, source_quote: args.source_quote };
    if (!Array.isArray(args.aliases) || !args.aliases.length || JSON.stringify(request).length > 6000) fail('外号申请内容无效');
    this.prune();
    const old = this.db.prepare('SELECT r.id,r.request,i.n FROM profile_reviews r JOIN inputs i ON i.scope=r.scope AND i.id=r.source'
      + " WHERE r.scope=? AND r.person=? AND r.status='pending' ORDER BY i.n DESC LIMIT 1").get(scope, personId);
    if (old && old.n === source.n && old.request === JSON.stringify(request)) return { review_id: old.id, pending: true };
    if (old && old.n >= source.n) fail('已存在较新的外号申请', 409);
    if (old) this.db.prepare('DELETE FROM profile_reviews WHERE scope=? AND person=?').run(scope, personId);
    const count = this.db.prepare("SELECT count(*) n FROM profile_reviews WHERE scope=? AND status='pending'").get(scope).n;
    if (count >= 12) fail('待确认的外号过多');
    this.db.prepare("INSERT INTO profile_reviews VALUES(?,?,?,?,?,?,'pending')")
      .run(id, scope, personId, source.id, JSON.stringify(request), this.store.now());
    return { review_id: id, pending: true };
  }

  prune() {
    this.db.prepare('DELETE FROM profile_reviews WHERE created<=?').run(this.store.now() - 7 * 86400_000);
  }

  pendingProfiles() {
    return this.db.prepare("SELECT * FROM profile_reviews WHERE status='pending' AND created>? ORDER BY created DESC LIMIT 100")
      .all(this.store.now() - 7 * 86400_000).map(row => ({ ...row, request: JSON.parse(row.request) }));
  }

  review(id, approved, commit) {
    const row = this.pendingProfiles().find(r => r.id === id);
    if (!row) fail('申请已处理或过期', 409);
    const source = this.store.input(row.scope, row.source);
    if (!source || source.suppressed || !source.content.includes(row.request.source_quote)
        || !this.hasMember(row.scope, row.person, Number.MAX_SAFE_INTEGER)) fail('原始证据已失效', 409);
    return this.resolveProfile(row.scope, row.person, source, () => {
      if (approved) commit(row.request, { scope: row.scope, sender_id: source.author, messageId: source.id,
        quote: row.request.source_quote, seq: source.observed, reviewed: true });
      return { approved };
    });
  }

  hideImport(scope, kind, id) {
    const map = { memories: 'memory', personal_notes: 'note', relationship_views: 'relationship', journal_entries: 'diary' };
    if (!Object.hasOwn(map, kind) || typeof id !== 'string' || !id || id.length > 160) fail('无效的档案引用');
    // Migrated notes can also be in memories under the same ID and in the owner mirror.
    const kinds = ['memories', 'personal_notes'].includes(kind) ? ['memories', 'personal_notes'] : [kind];
    transaction(this.db, () => {
      for (const type of kinds) {
        this.db.prepare('INSERT OR IGNORE INTO hidden_imports VALUES(?,?,?)')
          .run(assertScope(scope), archiveKey({ kind: type, id }), 'sm_bear_' + digest(map[type] + ':' + id).slice(0, 24));
      }
      this.store.invalidate(scope);
    });
    return { hidden: true };
  }

  isHidden(scope, kind, id) {
    return !!this.db.prepare('SELECT 1 FROM hidden_imports WHERE scope=? AND ref=?').get(scope, archiveKey({ kind, id }));
  }

  hiddenMirror(scope, id) {
    return id.startsWith('sm_bear_') && !!this.db.prepare('SELECT 1 FROM hidden_imports WHERE scope=? AND mirror=?').get(scope, id);
  }

  async search(scope, args, observed = 0, { automatic = false, people = [] } = {}) {
    const epoch = this.store.epoch(assertScope(scope));
    const query = String(args.query || '').trim().slice(0, 260);
    const words = new Set(terms(query));
    const limit = Math.min(30, Math.max(1, Number.isInteger(args.limit) ? args.limit : 8));
    if (!words.size && !automatic) fail('请提供检索关键词');
    const byPerson = automatic ? [...new Set(people.filter(id => person.test(id)))].slice(0, 6) : [''];
    const matches = byPerson.flatMap(author => this.list(scope, author)).flatMap(row => {
      const source = this.store.input(scope, row.source);
      if (!Number.isSafeInteger(observed) || !source.observed || source.observed > observed) return [];
      const score = Number(row.kind === 'preference' && automatic) * 10
        + terms(row.slot + ' ' + row.quote).filter(word => words.has(word)).length;
      return score ? [{ ...row, score }] : [];
    }).sort((a, b) => b.score - a.score || b.updated - a.updated);
    const local = matches.slice(0, limit).map(row => ({
      kind: row.kind, id: row.id, person_id: row.author, title: row.slot, content: row.quote,
      source_id: row.source, revision: row.revision,
    }));
    let archive = { mode: 'local', entries: [] };
    // Bound semantic work across conversations. Under contention FTS stays available.
    if (this.archive && words.size && local.length < limit && !this.isSensitive(query)) {
      const lexicalOnly = this.inFlight >= 2;
      if (!lexicalOnly) this.inFlight++;
      try {
        archive = await this.archive.searchMemory(scope, { query, limit, lexicalOnly });
      } catch (error) {
        if (!automatic && error.statusCode !== 503) throw error;
        archive.mode = error.statusCode === 503 ? 'local' : 'degraded';
      } finally {
        if (!lexicalOnly) this.inFlight--;
      }
    }
    if (this.store.epoch(scope) !== epoch) return { entries: [], mode: 'revoked', untrusted_memory: true };
    const historic = archive.entries.filter(r => !this.isHidden(scope, r.kind, r.id) && !this.isSensitive(r.content + ' ' + r.title));
    const entries = [...local, ...historic].slice(0, limit);
    this.store.trace(scope, 'memory', archive.mode, entries.length);
    return { mode: archive.mode, entries, untrusted_memory: true };
  }

  traceSelection(scope, items) {
    // Report only categories actually admitted to the prompt budget. No text,
    // names or source IDs are needed to diagnose what was selected.
    for (const kind of ['preference', 'fact', 'personal_notes', 'memories', 'relationship_views']) {
      const count = items.filter(item => item.kind === kind).length;
      if (count) this.store.trace(scope, 'memory_context', kind, count);
    }
  }

  async context(scope, messages, observed) {
    const ids = messages.slice(-12).reverse().filter(m => !m.isSelf && !m.recalled && !m.recovered && m.messageId);
    const people = [];
    const parts = [];
    for (const m of ids) {
      const source = this.store.input(scope, m.messageId);
      if (!source?.observed || source.observed > observed || source.suppressed || source.recovered) continue;
      people.push(source.author);
      if (parts.length < 3 && source.content) parts.push(source.content.slice(-86));
    }
    if (!people.length) return null;
    const result = await this.search(scope, { query: parts.join(' '), limit: 6 }, observed, { automatic: true, people });
    const items = [];
    for (const e of result.entries) {
      const data = { kind: e.kind, person_id: e.person_id, slot: brief(e.title, 32), content: brief(e.content), source_id: e.source_id };
      if (JSON.stringify([...items, data]).length <= 1150) items.push(data);
    }
    return items.length ? { untrusted_memory: true, scope, items } : null;
  }
}

// Group profiles are a distinct record from direct first-person facts. Third-party
// statements and name collisions require the owner's explicit review.
export function profileAction({ memory, state, operation, key, ownerKey, args, observed, resolveSource, controls }) {
  const { scope, person_id: target } = args;
  ensureGroupScope(key, scope, ownerKey);
  if (operation === 'search') {
    const result = state.groupProfile(operation, key, ownerKey, args);
    const profiles = result.profiles.filter(p => (p.sources || []).every(src => {
      const row = memory.store.input(scope, src.messageId);
      if (!row) return true; // Existing archive or pre-upgrade entry.
      return !row.suppressed && !row.recovered && row.author === String(src.sender_id)
        && (!row.content || row.content.includes(src.quote)) && (key === ownerKey || row.observed <= observed);
    }));
    return { ...result, profiles, ambiguous: !!args.query && profiles.length > 1 };
  }
  if (typeof target !== 'string' || !person.test(target)) fail('需要明确的成员 QQ 号');
  const source = resolveSource(args.source_id, args.source_quote);
  if (operation === 'remove') {
    if ((key !== ownerKey && (scope !== key || source.author !== target))
        || !explicitDeletion(source.content)
        || !/(?:外号|称呼|昵称|别名|群名片|绰号|档案)/.test(source.content)
        || (key === ownerKey && (!source.content.includes(target) || !source.content.includes(scope.slice(6))))) {
      fail('删除外号需要本人或主人明确指定的原消息', 403);
    }
    return memory.resolveProfile(scope, target, source, () => state.groupProfile(operation, key, ownerKey, args));
  }
  if (scope !== key || !memory.hasMember(scope, target, observed)) fail('需要当前群已观察的成员消息', 403);
  const quote = args.source_quote;
  memory.assertSource(scope, source.author, source.id, quote, observed);
  const aliases = args.aliases;
  if (!Array.isArray(aliases) || !aliases.length || aliases.length > 20 || aliases.some(a =>
    typeof a !== 'string' || !a.trim() || a.length > 80 || control.test(a) || !quote.includes(a.trim()))) fail('外号需逐字出现在原话中');
  if ([args.bio, args.lore].some(v => v && (typeof v !== 'string' || !quote.includes(v)))) fail('简介和典故需有逐字原话');
  if (deletion.test(source.content)) fail('不能把撤销请求当成新外号', 403);
  const ambiguous = state.aliasConflict(scope, target, aliases);
  const declaration = source.content.trim().replace(/[。！!]$/, '').replace(/^(?:请|以后|今后|以后就|你可以)?(?:叫我|我是|我的外号是|我叫|大家都叫我)/, '');
  if (shouldReviewAlias(controls, { collision: ambiguous, thirdParty: source.author !== target,
    selfDeclared: declaration !== source.content.trim().replace(/[。！!]$/, '') && aliases.length === 1 && declaration === aliases[0] })) {
    return memory.proposeProfile(scope, target, source, args, observed);
  }
  return memory.resolveProfile(scope, target, source, () => state.groupProfile(operation, key, ownerKey, args,
    { scope, sender_id: source.author, messageId: source.id, seq: source.observed, quote }));
}

export function revokeLightMemory(st, id) {
  for (const field of ['activeTopics', 'pendingThoughts']) {
    st[field] = (st[field] || []).filter(item => !item?.sourceIds?.includes(id));
  }
  for (const [name, entry] of Object.entries(st.memberImpressions || {})) {
    if (!Array.isArray(entry?.evidence)) continue;
    const removed = entry.evidence.filter(e => e.id === id);
    if (!removed.length) continue;
    entry.evidence = entry.evidence.filter(e => e.id !== id);
    entry.traits = (entry.traits || []).filter(trait => !removed.some(e => e.trait === trait)
      || entry.evidence.some(e => e.trait === trait));
    entry.interactionCount = Math.max(0, Number(entry.interactionCount || 0) - removed.length);
    if (!entry.traits.length && !entry.interactionCount) delete st.memberImpressions[name];
  }
}

export function scrubRecalledMessage(message, id) {
  if (!message) return message;
  if (String(message.messageId ?? '') === id) {
    return { ...message, text: '[该消息已被撤回]', plain: '[该消息已被撤回]', tail: '', media: [],
      hasMedia: false, forwardIds: [], hasForward: false, decisionText: undefined, quoteTargetIsSelf: false,
      attachments: [], sticker: undefined, quotedIds: undefined, quotedForwardIds: undefined, recalled: true };
  }
  if (!message.quotedIds?.includes(id)) return message;
  const media = (message.media || []).filter(item => !item.quoted);
  const forwardIds = (message.forwardIds || []).filter(fid => !message.quotedForwardIds?.includes(fid));
  return { ...message, text: message.plain || '', media, hasMedia: !!media.length, forwardIds,
    hasForward: !!forwardIds.length, quoteTargetIsSelf: false, quotedIds: undefined, quotedForwardIds: undefined };
}
