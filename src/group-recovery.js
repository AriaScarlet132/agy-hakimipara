import { assertScope, transaction } from './companion-store.js';

const validId = s => /^-?[1-9]\d{0,19}$/.test(String(s ?? ''));
const sequence = x => Number.isSafeInteger(Number(x)) && Number(x) > 0 ? Number(x) : 0;
const compare = (a, b) => a.seq && b.seq ? a.seq - b.seq : a.at - b.at;

// Only a live, allowed message establishes a boundary. Do not backfill a
// newly added group, an old account's history or commands into handleIncoming.
export class GroupRecovery {
  constructor(store, { read, allowed, append, ignore = () => false, redact = s => s, maxPages = 4 }) {
    store.db.exec('CREATE TABLE IF NOT EXISTS recovery_windows(scope TEXT PRIMARY KEY,account TEXT,at INTEGER,pages INTEGER,anchor INTEGER,gaps INTEGER,ranges TEXT)');
    this.redact = redact;
    this.store = store;
    this.read = read;
    this.allowed = allowed;
    this.ignore = ignore;
    this.append = append;
    this.maxPages = Math.max(1, Math.min(maxPages, 6));
    this.generation = 0;
  }

  mark(key, event, account) {
    if (!key.startsWith('group:') || !account || !validId(event.message_id)) return;
    const at = Number(event.time) * 1000 || this.store.now();
    if (!Number.isSafeInteger(at) || at <= 0 || at > this.store.now() + 60_000) return;
    this.store.db.prepare('INSERT INTO checkpoints VALUES(?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET '
      + 'account=excluded.account,id=excluded.id,at=excluded.at,seq=excluded.seq '
      + 'WHERE account<>excluded.account OR (seq>0 AND excluded.seq>seq) OR (excluded.seq*seq=0 AND excluded.at>=at)')
      .run(assertScope(key), String(account), String(event.message_id), at, sequence(event.message_seq));
  }

  // Capture boundaries at connection time. Incoming live messages can arrive
  // while get_login_info is still pending and must not move the start point.
  snapshot() {
    return this.store.db.prepare('SELECT * FROM checkpoints ORDER BY at DESC').all();
  }

  cancel() { this.generation++; }

  async recover(account, snapshot = this.snapshot()) {
    const generation = ++this.generation;
    const rows = snapshot.filter(r => r.account === String(account) && this.allowed(r.scope, account)).slice(0, 100);
    for (const row of rows) {
      const valid = () => generation === this.generation && this.allowed(row.scope, account);
      if (!valid()) continue;
      const epoch = this.store.epoch(row.scope);
      try {
        await this.fill(row, () => valid() && this.store.epoch(row.scope) === epoch);
      } catch {
        if (valid()) this.store.trace(row.scope, 'recovery', 'unavailable');
      }
    }
  }

  async fill(anchor, valid) {
    const { scope, account } = anchor;
    const group = scope.split(':')[1];
    const found = new Map();
    const seen = new Set(anchor.seq ? [anchor.seq] : []);
    let pages = 0, closed = false, partial = false;
    const page = async (cursor, backwards) => {
      if (!valid() || pages >= this.maxPages || !Number.isSafeInteger(Number(cursor))) return [];
      pages++;
      let data;
      try {
        data = await this.read({ group_id: Number(group), message_id: Number(cursor), reverse_order: backwards, count: 80 });
      } catch { partial = true; return []; }
      if (!valid()) return [];
      if (!Array.isArray(data?.messages) || !data.messages.length) { partial = true; return []; }
      const window = [];
      if (data.messages.length > 100) partial = true;
      for (const raw of data.messages.slice(0, 100)) {
        const id = String(raw?.message_id ?? '');
        const author = String(raw?.user_id ?? raw?.sender?.user_id ?? '');
        const at = Number(raw?.time) * 1000;
        if (raw?.message_type !== 'group' || String(raw.group_id) !== group || !validId(id)
          || !/^[1-9]\d*$/.test(author) || (raw.sender?.user_id != null && String(raw.sender.user_id) !== author)
          || (raw.self_id != null && String(raw.self_id) !== account) || !Array.isArray(raw.message)
          || !Number.isSafeInteger(at) || at <= 0 || at > this.store.now() + 60_000) {
          partial = true;
          continue;
        }
        const item = { id, author, at, seq: sequence(raw.message_seq), recovered: true };
        window.push(item);
        if (anchor.seq && item.seq >= anchor.seq) seen.add(item.seq);
        if (id === anchor.id || compare(item, anchor) <= 0) continue;
        if (author === account || this.ignore(author) || raw.recalled || raw.is_recalled) continue;
        // Plain history only. No attachment grants, model tools or wake triggers.
        const content = raw.message.slice(0, 32).map(s => s?.type === 'text' ? String(s.data?.text || '').slice(0, 300) : '[附件]').join('').trim().slice(0, 300);
        if (!content || /^[/!！]/.test(content)) continue;
        item.content = this.redact(content);
        if (item.content) found.set(id, item);
      }
      return window.sort(compare);
    };
    const latest = await page(0, true);
    if (!valid()) return;
    let oldest = latest[0];
    closed = latest.some(r => r.id === anchor.id || compare(r, anchor) < 0);
    // SnowLuma accepts message IDs in both directions. Try to bridge from
    // the known anchor, then walk the recent window backwards if it stalled.
    let forward = anchor;
    while (!closed && pages < this.maxPages && forward.seq && oldest?.seq) {
      const next = (await page(forward.id, false)).filter(r => r.seq > forward.seq).at(-1);
      if (!next || !valid()) break;
      forward = next;
      closed = forward.seq >= oldest.seq - 1;
    }
    while (!closed && oldest && pages < this.maxPages && valid()) {
      const previous = await page(oldest.id, true);
      if (!previous.length || compare(previous[0], oldest) >= 0) break;
      oldest = previous[0];
      closed = oldest.id === anchor.id || compare(oldest, forward) <= 0
        || Boolean(oldest.seq && forward.seq && oldest.seq === forward.seq + 1);
    }
    if (!valid()) return;
    const sequences = [...seen].sort((a, b) => a - b);
    const gaps = [];
    for (let i = 1; i < sequences.length; i++) {
      if (sequences[i] > sequences[i - 1] + 1) gaps.push([sequences[i - 1] + 1, sequences[i] - 1]);
    }
    const rows = [...found.values()].sort(compare);
    const fresh = transaction(this.store.db, () => {
      const accepted = rows.filter(r => this.store.record(scope, { ...r, content: '' }));
      this.store.db.prepare('INSERT OR REPLACE INTO recovery_windows VALUES (?,?,?,?,?,?,?)')
        .run(scope, account, this.store.now(), pages, anchor.seq, gaps.length, JSON.stringify(gaps.slice(0, 12)));
      return accepted;
    });
    if (fresh.length) this.append(scope, fresh);
    this.store.trace(scope, 'recovery', partial || !closed || gaps.length ? 'partial' : 'boundary', fresh.length);
  }
}
