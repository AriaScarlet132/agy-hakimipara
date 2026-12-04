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
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?$/.exec(source);
  if (!match) fail('时间应使用 YYYY-MM-DD HH:mm[:ss]，默认北京时间，或带偏移的 ISO 时间');
  const [, date, minute, seconds = '00', zone = '+08:00'] = match;
  const localTime = date + 'T' + minute + ':' + seconds;
  const wallClock = Date.parse(localTime + 'Z');
  const dueAt = Date.parse(localTime + zone);
  if (!Number.isFinite(dueAt) || !Number.isFinite(wallClock)
      || new Date(wallClock).toISOString().slice(0, 19) !== localTime) {
    fail('日期或时间不合法');
  }
  return dueAt;
}

function intervalMs(recurrence) {
  const intervals = { hourly: 3_600_000, daily: DAY_MS, weekly: 7 * DAY_MS };
  return Object.hasOwn(intervals, recurrence) ? intervals[recurrence] : 0;
}

function listEntry(item) {
  const { id, scope, title, note, dueAt, status, recurrence, delivery, lastDelivery, migrationOnly } = item;
  return { id, scope, title, note, due_at: dueAt ? new Date(dueAt).toISOString() : null,
    status, recurrence: recurrence || null, delivery, lastDelivery, migrationOnly: !!migrationOnly, timezone: 'Asia/Shanghai' };
}

// All writes run in the bridge process, synchronously between reading and renaming the state file.
export function createBearState(root, { now = Date.now } = {}) {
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
    const previous = items[personId];
    const oldSources = previous?.sources || [];
    const sources = oldSources.some(item => item.messageId === source.messageId && item.quote === source.quote)
      ? oldSources : [...oldSources.slice(-19), source];
    items[personId] = { aliases, bio, lore, sources, updated: now(), origin: 'hakimipara' };
    writeBearJson(profilesPath, doc);
    return { saved: true };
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

  function followup(action, scope, args) {
    if (args.scope !== undefined && args.scope !== scope) fail('不能操作其他会话的提醒', 403);
    const doc = followups();
    const current = now();
    if (action === 'list') {
      return { items: doc.items.filter(item => item.scope === scope && (args.include_done || item.status === 'open'))
        .sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity)).slice(0, 100).map(listEntry) };
    }
    if (action === 'save') {
      const title = String(args.title ?? '').trim();
      const note = String(args.note ?? '').trim();
      if (!title || title.length > 120 || note.length > 300) fail('提醒标题或备注长度不合法');
      const recurrence = args.recurrence ?? null;
      if (recurrence && !intervalMs(recurrence)) fail('提醒周期只能是 hourly、daily 或 weekly');
      const dueAt = dueTime(args.due_at);
      if (dueAt <= current) fail('提醒必须安排在未来');
      const duplicate = doc.items.find(item => item.scope === scope && item.status === 'open'
        && item.title === title && item.note === note && item.dueAt === dueAt && (item.recurrence || null) === recurrence);
      if (duplicate) return { item: listEntry(duplicate), alreadyCreated: true };
      const item = { id: crypto.randomUUID(), scope, title, note, dueAt, recurrence, status: 'open',
        delivery: 'pending', createdAt: current, updatedAt: current };
      doc.items.push(item);
      writeBearJson(followupsPath, doc);
      return { item: listEntry(item) };
    }

    const item = doc.items.find(entry => entry.id === args.id && entry.scope === scope);
    if (!item) fail('该会话没有这条提醒', 404);
    if (item.delivery === 'sending') fail('提醒已进入投递，结果可能未定', 409);
    if (args.due_at !== undefined) {
      item.dueAt = dueTime(args.due_at);
      if (item.dueAt <= current) fail('提醒必须安排在未来');
    }
    if (args.note !== undefined) {
      item.note = String(args.note).trim();
      if (item.note.length > 300) fail('提醒备注过长');
    }
    item.status = args.status === 'done' ? 'done' : 'cancelled';
    item.updatedAt = current;
    writeBearJson(followupsPath, doc);
    return { item: listEntry(item) };
  }

  function claimDue(scope) {
    const doc = followups();
    const current = now();
    const item = doc.items.filter(entry => entry.scope === scope && entry.status === 'open'
      && !entry.migrationOnly && entry.delivery === 'pending' && entry.dueAt && entry.dueAt <= current)
      .sort((a, b) => a.dueAt - b.dueAt)[0];
    if (!item) return null;
    item.delivery = 'sending';
    item.updatedAt = current;
    writeBearJson(followupsPath, doc);
    return item;
  }

  function finishDelivery(claim, outcome) {
    const doc = followups();
    const item = doc.items.find(entry => entry.id === claim.id && entry.scope === claim.scope);
    if (!item || item.delivery !== 'sending' || item.dueAt !== claim.dueAt) return;
    const current = now();
    item.lastDelivery = { dueAt: item.dueAt, outcome, at: current };
    const interval = intervalMs(item.recurrence);
    if (outcome === 'sent' && interval > 0) {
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
    const sending = doc.items.filter(item => item.delivery === 'sending');
    if (!sending.length) return;
    for (const item of sending) {
      item.delivery = 'unknown';
      item.lastDelivery = { dueAt: item.dueAt, outcome: 'unknown', at: now() };
    }
    writeBearJson(followupsPath, doc);
  }


  const voicePath = path.join(root, 'state', 'bear-voice-delivery.json');
  function claimVoice(scope, phrase, replyTo) {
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
    doc.entries[id] = { state: 'sending', at: now() };
    writeBearJson(voicePath, doc);
    return id;
  }

  function finishVoice(id, outcome) {
    const doc = readBearJson(voicePath, { version: 1, entries: {} });
    if (doc.entries[id]?.state !== 'sending') return;
    doc.entries[id] = { state: outcome, at: now() };
    writeBearJson(voicePath, doc);
  }

  return { claimVoice, finishVoice, groupProfile, findArchivedGroupQuote, revokeGroupSource, followup, claimDue, finishDelivery, haltUnknownDeliveries };
}

export function findPublicLinkOnMessage(item, url) {
  return [item.plain, item.text, item.tail].some(text => {
    const matches = String(text || '').match(/https?:\/\/[^\s<>"'，。！？；、）】》]+/gi) || [];
    return matches.some(match => match.replace(/[.,;!?)[\]]+$/, '') === url);
  });
}
