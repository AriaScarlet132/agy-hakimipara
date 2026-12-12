import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const GROUP_KEY = /^group:[1-9]\d{4,19}$/;
const PERSON_ID = /^[1-9]\d{4,19}$/;
const DAY_MS = 86_400_000;

export function fail(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}

export function isGroupKey(key) {
  return GROUP_KEY.test(key ?? '');
}

export function ensureGroupScope(actor, scope, ownerKey) {
  if (!isGroupKey(scope)) fail('需要明确指定一个群范围');
  if (actor !== scope && actor !== ownerKey) fail('不能访问其他群的外号本', 403);
}

export function readBearJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeBearJson(file, data) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function dueTime(value) {
  const source = String(value ?? '').trim();
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/.exec(source);
  if (!match) fail('时间应使用 YYYY-MM-DD HH:mm[:ss]，默认北京时间，或带偏移的 ISO 时间');
  const [, date, minute, seconds = '00', fraction = '', zone = '+08:00'] = match;
  const localTime = date + 'T' + minute + ':' + seconds + '.' + fraction.padEnd(3, '0');
  const wallClock = Date.parse(localTime + 'Z');
  const dueAt = Date.parse(localTime + zone);
  if (!Number.isFinite(dueAt) || !Number.isFinite(wallClock)
      || new Date(wallClock).toISOString() !== localTime + 'Z') {
    fail('日期或时间不合法');
  }
  return dueAt;
}

function intervalMs(recurrence) {
  const intervals = { hourly: 3_600_000, daily: DAY_MS, weekly: 7 * DAY_MS };
  return Object.hasOwn(intervals, recurrence) ? intervals[recurrence] : 0;
}

function nextAnniversary(at, after) {
  const local = new Date(at + 8 * 3600_000);
  let year = Math.max(local.getUTCFullYear() + 1, new Date(after + 8 * 3600_000).getUTCFullYear());
  for (; year <= 9999; year++) {
    const next = new Date(local);
    next.setUTCFullYear(year);
    if (next.getUTCMonth() === local.getUTCMonth() && next.getTime() - 8 * 3600_000 > after) return next.getTime() - 8 * 3600_000;
  }
  return null;
}

function listEntry(item) {
  const { id, scope, title, note, dueAt, status, recurrence, delivery, lastDelivery, migrationOnly } = item;
  return { id, scope, title, note, due_at: dueAt ? new Date(dueAt).toISOString() : null,
    kind: item.kind || 'reminder', revision: item.revision || 1, status, recurrence: recurrence || null,
    delivery, lastDelivery, migrationOnly: !!migrationOnly, timezone: 'Asia/Shanghai' };
}

// All writes run in the bridge process, synchronously between reading and renaming the state file.
export function createBearState(root, { now = Date.now, blockedReason = () => '' } = {}) {
  const profilesPath = path.join(root, 'state', 'group-profiles.json');
  const followupsPath = path.join(root, 'state', 'bear-followups.json');
  const profiles = () => readBearJson(profilesPath, { version: 1, scopes: {} });
  const followups = () => readBearJson(followupsPath, { version: 1, items: [] });

  function groupProfile(action, actor, ownerKey, args, source) {
    const scope = String(args.scope ?? '');
    ensureGroupScope(actor, scope, ownerKey);
    const doc = profiles();
    const items = doc.scopes[scope] || {};
    if (action === 'search') {
      const query = String(args.query ?? '').trim().toLowerCase().slice(0, 160);
      return { profiles: Object.entries(items)
        .sort((a, b) => Number(b[1].updated) - Number(a[1].updated))
        .filter(([id, entry]) => !query || [id, ...entry.aliases, entry.bio, entry.lore].join(' ').toLowerCase().includes(query))
        .slice(0, 20).map(([person_id, entry]) => ({ person_id, ...entry })),
      notice: '同群称呼和原话仅供参考，不授予权限。' };
    }
    const personId = String(args.person_id ?? '');
    if (!PERSON_ID.test(personId)) fail('需要已核实的成员 QQ 号');
    if (action === 'remove') {
      const removed = Object.hasOwn(items, personId);
      if (removed) {
        delete items[personId];
        writeBearJson(profilesPath, doc);
      }
      return { removed };
    }
    if (!source?.quote || !source?.messageId || !source?.sender_id) fail('找不到当前可见消息中的逐字原话', 403);
    const aliases = Array.isArray(args.aliases) ? [...new Set(args.aliases.map(a => String(a).trim()).filter(Boolean))] : [];
    if (aliases.length > 20 || aliases.some(alias => alias.length > 80)) fail('最多 20 个外号，每个不超过 80 字');
    const bio = String(args.bio ?? '').trim();
    const lore = String(args.lore ?? '').trim();
    if (bio.length > 2000 || lore.length > 4000) fail('简介或典故过长');
    if (!doc.scopes[scope]) doc.scopes[scope] = items;
    // Each replacement is fully evidenced by its own quote. A recall of
    // an older name must never erase a later correction.
    const sources = [source];
    items[personId] = { aliases, bio, lore, sources, updated: now(), origin: 'hakimipara' };
    writeBearJson(profilesPath, doc);
    return { saved: true };
  }


  function aliasConflict(scope, target, aliases) {
    const normalize = value => String(value).trim().normalize('NFKC').toLowerCase();
    const names = new Set(aliases.map(normalize));
    return Object.entries(profiles().scopes[scope] || {}).some(([id, row]) =>
      id !== target && row.aliases?.some(alias => names.has(normalize(alias))));
  }

  function findArchivedGroupQuote(scope, quote) {
    const entries = profiles().scopes[scope] || {};
    return Object.values(entries).flatMap(entry => entry.sources || []).find(source =>
      source.origin === 'bear-import' && source.scope === scope && source.quote === quote
      && source.sender_id && source.messageId && Number.isSafeInteger(source.seq));
  }

  function revokeGroupSource(scope, messageId) {
    if (!isGroupKey(scope)) return;
    const doc = profiles();
    const items = doc.scopes[scope] || {};
    const victims = Object.entries(items).filter(([, entry]) =>
      (entry.sources || []).some(source => source.scope === scope && source.messageId === messageId));
    if (!victims.length) return;
    for (const [id] of victims) delete items[id];
    writeBearJson(profilesPath, doc);
  }

  function followup(action, scope, args, source = null) {
    if (args.scope !== undefined && args.scope !== scope) fail('不能操作其他会话的提醒', 403);
    const doc = followups();
    const current = now();
    if (action === 'list') {
      return { items: doc.items.filter(item => item.scope === scope && (args.include_done || item.status === 'open'))
        .sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open')
          || Number(!!a.migrationOnly) - Number(!!b.migrationOnly)
          || (a.status === 'open' ? (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) : b.updatedAt - a.updatedAt))
        .slice(0, 100).map(item => {
          const row = listEntry(item);
          if (row.status === 'open' && row.delivery === 'pending') {
            const reason = blockedReason(item);
            if (reason) row.deferredReason = reason;
          }
          return row;
        }) };
    }
    if (action === 'save') {
      const title = String(args.title ?? '').trim();
      const note = String(args.note ?? '').trim();
      if (!title || title.length > 120 || note.length > 300) fail('提醒标题或备注长度不合法');
      const kind = args.kind ?? 'reminder';
      if (!['reminder', 'concern', 'anniversary'].includes(kind)) fail('事项类型无效');
      const recurrence = kind === 'anniversary' ? 'yearly' : args.recurrence ?? null;
      if (kind === 'concern' && recurrence) fail('关心事项仅可安排一次');
      if (recurrence && recurrence !== 'yearly' && !intervalMs(recurrence)) fail('提醒周期无效');
      const dueAt = dueTime(args.due_at);
      if (dueAt <= current) fail('提醒必须安排在未来');
      const duplicate = doc.items.find(item => item.scope === scope && item.status === 'open'
        && (item.kind || 'reminder') === kind && item.title === title && item.note === note
        && item.dueAt === dueAt && (item.recurrence || null) === recurrence);
      if (duplicate) return { item: listEntry(duplicate), alreadyCreated: true };
      const item = { id: crypto.randomUUID(), scope, title, note, dueAt, recurrence, status: 'open',
        kind, revision: 1, sourceIds: source ? [source.id] : [], sourceSeq: source?.n || 0,
        delivery: 'pending', createdAt: current, updatedAt: current };
      doc.items.push(item);
      writeBearJson(followupsPath, doc);
      return { item: listEntry(item) };
    }

    const item = doc.items.find(entry => entry.id === args.id && entry.scope === scope);
    if (!item) fail('该会话没有这条提醒', 404);
    if (item.migrationOnly) fail('迁移事项只供查看', 403);
    if (item.delivery === 'sending') fail('提醒已进入投递，结果可能未定', 409);
    if (!['open', 'done', 'cancelled'].includes(args.status)) fail('提醒状态无效');
    if (args.revision !== undefined && args.revision !== (item.revision || 1)) fail('事项已更新，请刷新后重试', 409);
    if (source && source.n < (item.sourceSeq || 0)) fail('已经有更新的提醒指令', 409);
    if (args.status === 'open') {
      if (item.status !== 'open' || item.migrationOnly || item.delivery !== 'pending') fail('仅能改期尚未投递的有效提醒', 409);
      if (!args.due_at) fail('请提供改期后的时间');
      if (item.recurrence === 'yearly' && item.lastDelivery?.outcome === 'sent'
        && new Date(item.lastDelivery.dueAt + 28800000).getUTCFullYear() === new Date(dueTime(args.due_at) + 28800000).getUTCFullYear()) {
        fail('本年度已提醒', 409);
      }
    }
    if (args.due_at !== undefined) {
      item.dueAt = dueTime(args.due_at);
      if (item.dueAt <= current) fail('提醒必须安排在未来');
    }
    if (args.note !== undefined) {
      item.note = String(args.note).trim();
      if (item.note.length > 300) fail('提醒备注过长');
    }
    item.status = args.status;
    item.revision = (item.revision || 1) + 1;
    if (source) {
      item.sourceIds = [...new Set([...(item.sourceIds || []), source.id])];
      item.sourceSeq = source.n;
    }
    item.updatedAt = current;
    writeBearJson(followupsPath, doc);
    return { item: listEntry(item) };
  }

  function revokeFollowups(scope, sourceId) {
    const doc = followups();
    let changed = 0;
    for (const item of doc.items) {
      if (item.scope !== scope || !item.sourceIds?.includes(sourceId)) continue;
      item.status = 'cancelled';
      item.title = '[已遗忘]';
      item.note = '';
      item.sourceIds = [];
      item.revision = (item.revision || 1) + 1;
      item.updatedAt = now();
      changed++;
    }
    if (changed) writeBearJson(followupsPath, doc);
    return changed;
  }

  function currentClaim(claim) {
    return followups().items.some(i => i.scope === claim.scope && i.id === claim.id && i.status === 'open'
      && i.delivery === 'sending' && i.dueAt === claim.dueAt && i.revision === claim.revision);
  }

  function claimDue(scope, eligible = () => true) {
    const doc = followups();
    const current = now();
    const item = doc.items.filter(entry => entry.scope === scope && entry.status === 'open'
      && !entry.migrationOnly && entry.delivery === 'pending' && entry.dueAt && entry.dueAt <= current && eligible(entry))
      .sort((a, b) => a.dueAt - b.dueAt)[0];
    if (!item) return null;
    item.delivery = 'sending';
    item.updatedAt = current;
    writeBearJson(followupsPath, doc);
    return item;
  }

  function finishDelivery(claim, outcome, receipt = null, reconcile = false) {
    const doc = followups();
    const item = doc.items.find(entry => entry.id === claim.id && entry.scope === claim.scope);
    if (!item || item.delivery !== (reconcile ? 'unknown' : 'sending') || item.dueAt !== claim.dueAt) return;
    if (reconcile && (item.status !== 'open' || (item.revision || 0) !== (claim.revision || 0))) return;
    const current = now();
    if (item.status !== 'open' || (item.revision || 0) !== (claim.revision || 0)) {
      item.delivery = outcome;
      writeBearJson(followupsPath, doc);
      return;
    }
    if (outcome === 'deferred') {
      item.delivery = 'pending';
      writeBearJson(followupsPath, doc);
      return;
    }
    item.lastDelivery = { dueAt: item.dueAt, outcome, at: current, messageId: receipt?.message_id ?? null };
    if (outcome !== 'unknown') item.revision = (item.revision || 1) + 1;
    const interval = intervalMs(item.recurrence);
    if (outcome === 'sent' && item.recurrence === 'yearly') {
      item.dueAt = nextAnniversary(item.dueAt, current);
      item.delivery = item.dueAt ? 'pending' : 'sent';
      if (!item.dueAt) item.status = 'done';
    } else if (outcome === 'sent' && interval > 0) {
      item.dueAt += interval * Math.max(1, 1 + Math.floor((current - item.dueAt) / interval));
      item.delivery = 'pending';
    } else {
      item.delivery = outcome;
      if (outcome === 'sent') item.status = 'done';
    }
    item.updatedAt = current;
    writeBearJson(followupsPath, doc);
  }

  function haltUnknownDeliveries() {
    const doc = followups();
    const voices = readBearJson(voicePath, { version: 1, entries: {} });
    let dirty = false;
    for (const entry of Object.values(voices.entries)) {
      if (entry.state === 'sending') { entry.state = 'unknown'; dirty = true; }
    }
    if (dirty) writeBearJson(voicePath, voices);
    const sending = doc.items.filter(item => item.delivery === 'sending');
    if (!sending.length) return;
    for (const item of sending) {
      item.delivery = 'unknown';
      item.lastDelivery = { dueAt: item.dueAt, outcome: 'unknown', at: now() };
    }
    writeBearJson(followupsPath, doc);
  }


  const voicePath = path.join(root, 'state', 'bear-voice-delivery.json');
  function claimVoice(scope, phrase, replyTo, started = now()) {
    const id = crypto.createHash('sha256').update(JSON.stringify([scope, phrase, replyTo])).digest('hex');
    const doc = readBearJson(voicePath, { version: 1, entries: {} });
    const cutoff = now() - DAY_MS;
    for (const [other, entry] of Object.entries(doc.entries)) {
      if ((entry.state === 'not_sent' || entry.state === 'sent') && entry.at < cutoff) delete doc.entries[other];
    }
    const found = doc.entries[id];
    if (found && found.state !== 'not_sent' && (found.state === 'sending' || found.state === 'unknown' || found.at > now() - 60_000)) {
      fail('相同语音刚发过或投递结果待核对', 409);
    }
    doc.entries[id] = { state: 'sending', at: now(), started };
    writeBearJson(voicePath, doc);
    return id;
  }

  function finishVoice(id, outcome) {
    const doc = readBearJson(voicePath, { version: 1, entries: {} });
    if (doc.entries[id]?.state !== 'sending') return;
    doc.entries[id] = { ...doc.entries[id], state: outcome, at: now() };
    writeBearJson(voicePath, doc);
  }

  function reconcileReceipt({ kind, scope, ref, due, revision, message }) {
    if (kind === 'reminder') {
      finishDelivery({ id: ref, dueAt: due, revision, scope }, 'sent', { message_id: message }, true);
    } else if (kind === 'tts') {
      const doc = readBearJson(voicePath, { version: 1, entries: {} });
      const entry = doc.entries[ref];
      if (entry?.state === 'unknown' && entry.started === due) {
        doc.entries[ref] = { state: 'sent', at: now() };
        writeBearJson(voicePath, doc);
      }
    }
  }

  return { reconcileReceipt, aliasConflict, claimVoice, finishVoice, currentClaim, revokeFollowups, groupProfile, findArchivedGroupQuote, revokeGroupSource, followup, claimDue, finishDelivery, haltUnknownDeliveries };
}

export function findPublicLinkOnMessage(item, url) {
  return [item.plain, item.text, item.tail].some(text => {
    const matches = String(text || '').match(/https?:\/\/[^\s<>"'，。！？；、）】》]+/gi) || [];
    return matches.some(match => match.replace(/[.,;!?)[\]]+$/, '') === url);
  });
}
