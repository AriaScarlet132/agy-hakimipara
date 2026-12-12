import assert from 'node:assert/strict';
import { CompanionAdmin } from '../src/companion-admin.js';
import { MediaQueue } from '../src/media-queue.js';
import { CompanionPolicy } from '../src/companion-policy.js';
import { CompanionRhythm, quietRequest } from '../src/companion-rhythm.js';
import { DailyDiary } from '../src/daily-diary.js';
import { CompanionMemory, profileAction, revokeLightMemory, scrubRecalledMessage } from '../src/companion-memory.js';
import { digest } from '../src/companion-store.js';
import { createSlangEntry, reviewSlang, removeSlangSource } from '../src/slang-learner.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CompanionStore, dayInChina, transaction } from '../src/companion-store.js';
import { QQDelivery, confirmsMessage } from '../src/qq-delivery.js';
import { GroupRecovery } from '../src/group-recovery.js';
import { createBearState } from '../src/bear-tools-state.js';
import { OneBotClient } from '../src/onebot-client.js';

const owner = 'private:12345', group = 'group:33333', other = 'group:44444';
const account = '22222';
const start = Date.parse('2028-02-29T09:00:00+08:00');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-companion-'));
  fs.mkdirSync(path.join(root, 'state'));
  let at = start;
  const now = () => at;
  const store = new CompanionStore(path.join(root, 'state', 'companion.db'), now);
  const bear = createBearState(root, { now });
  t.after(() => {
    if (store.db.isOpen) store.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { store, bear, root, now, advance(ms) { at += ms; } };
}

test('a write is durable before dispatch, readback validates peer and type, lost receipts never replay', async t => {
  const { store, root } = fixture(t);
  const history = () => store.db.prepare('SELECT * FROM qq_outbox ORDER BY n DESC LIMIT 1').get();
  let writes = 0, reads = 0, peer = 55555;
  const bot = {
    isConnected: true,
    request: async (name, params, options) => {
      assert.equal(name, 'send_private_msg');
      assert.equal(options.noReplay, true);
      assert.equal(history().status, 'sending');
      assert(!JSON.stringify(history()).includes('hello'));
      writes++;
      return { status: 'ok', retcode: 0, data: { message_id: -10 } };
    },
    getMessage: async () => {
      reads++;
      return { message_type: 'private', message_id: -10, user_id: account, target_id: peer, message: [{ type: 'text' }] };
    },
  };
  const opts = { gateway: () => bot, account: () => account, readDelayMs: 0 };
  const out = new QQDelivery(store, opts);
  const send = () => out.dispatch(owner, { type: 'text', data: { text: 'hello' } }, { trigger: 't' });
  await assert.rejects(send(), /未知/);
  assert.equal(history().status, 'unknown');
  assert.equal(reads, 3);
  await assert.rejects(send(), /重复/);
  peer = 12345;
  assert.equal(await out.recheck(history().n), true);
  assert.equal(history().status, 'confirmed');
  await assert.rejects(send(), /重复/);
  assert.equal(writes, 1);
  store.db.exec("UPDATE qq_outbox SET status='sending'");
  store.db.close();
  const reopened = new CompanionStore(path.join(root, 'state', 'companion.db'));
  try {
    const restored = new QQDelivery(reopened, opts);
    assert.equal(reopened.db.prepare('SELECT status FROM qq_outbox').get().status, 'unknown');
    await assert.rejects(restored.dispatch(owner, { type: 'text', data: { text: 'hello' } }, { trigger: 't' }), /重复/);
    assert.equal(writes, 1);
  } finally { reopened.db.close(); }
});

test('a different group, incoming record or mixed voice quote cannot confirm an outgoing voice', () => {
  const expected = { key: group, self: account, messageId: '22', type: 'record' };
  const detail = { group_id: 33333, message_type: 'group', message_id: 22, user_id: account, message: [{ type: 'record' }] };
  assert(confirmsMessage(detail, expected));
  const dm = { message_id: 22, message_type: 'private', user_id: 12345, message: detail.message };
  assert(confirmsMessage(dm, { ...expected, key: owner }));
  for (const patch of [{ peer_id: '55555' }, { self_id: '55555' }, { group_id: 33333 }, { recalled: true }]) {
    assert.equal(confirmsMessage({ ...dm, ...patch }, { ...expected, key: owner }), false);
  }
  for (const patch of [{ group_id: 44444 }, { user_id: '12345' }, { message_id: 23 },
    { message: [{ type: 'text' }] }, { message: [{type:'reply'}, {type:'record'}] }]) {
    assert.equal(confirmsMessage({ ...detail, ...patch }, expected), false);
  }
});

test('hybrid transport fallback is for reads only, even without explicit options', async () => {
  const bot = new OneBotClient({ mode: 'hybrid', httpUrl: 'http://127.0.0.1:9' });
  bot._pickActionSocket = () => ({});
  bot.requestViaWs = async () => { throw new Error('lost receipt'); };
  const fallbacks = [];
  bot.requestViaHttp = async name => fallbacks.push(name);
  for (const name of ['send_private_msg', 'send_group_msg', 'send_poke', 'group_poke', 'modify_custom_face']) {
    await assert.rejects(bot.request(name), /lost receipt/);
  }
  await bot.request('get_msg');
  assert.deepEqual(fallbacks, ['get_msg']);
});

test('recovery limits pages, filters scope, account and tombstones, and never creates a first contact', async t => {
  const { store } = fixture(t);
  const raw = id => ({ group_id: 33333, message_type: 'group', user_id: 12345, message_seq: id,
    message_id: id, time: start / 1000 + id, message: [{ type: 'text', data: { text: '历史' + id } }] });
  const appended = [];
  let calls = 0;
  const recovery = new GroupRecovery(store, {
    read: async params => {
      calls++;
      if (params.message_id) return { messages: [raw(1), raw(2), raw(3)] };
      return { messages: [raw(3), raw(4), { ...raw(5), group_id: 44444 }, { ...raw(6), self_id: '99999' },
        { ...raw(7), user_id: account }, { ...raw(8), message: [{ type: 'text', data: {text:'/停用表情'} }] }] };
    },
    allowed: scope => scope === group,
    append: (scope, rows) => appended.push(...rows),
  });
  await recovery.recover(account);
  assert.equal(calls, 0);
  recovery.mark(group, raw(1), account);
  store.suppress(group, '4');
  await recovery.recover('11111');
  assert.equal(calls, 0);
  await recovery.recover(account);
  await recovery.recover(account);
  assert.deepEqual(appended.map(a => a.id), ['2', '3']);
  assert.equal(store.last(group), undefined);
  assert.equal(store.input(group, '4').suppressed, 1);
  assert.equal(store.db.prepare('SELECT outcome FROM diagnostics ORDER BY n DESC LIMIT 1').get().outcome, 'partial');
  assert.equal(calls, 4);
});

test('recall during history fetch wins over a late response', async t => {
  const { store } = fixture(t);
  const recovery = new GroupRecovery(store, {
    allowed: () => true, append: () => assert.fail('stale'),
    read: async () => { store.suppress(group,'2'); return { messages: [] }; },
  });
  recovery.mark(group, {message_id:1}, account);
  await recovery.recover(account);
  assert.equal(store.input(group, '2').suppressed, 1);
});

test('reschedule keeps a reminder open, rejects stale changes, and forget affects only linked items', t => {
  const { bear, advance } = fixture(t);
  const first = bear.followup('save', owner, { title: 'first', due_at: '2028-02-29 10:00' }, { id:'2', n:2 }).item;
  bear.followup('save', owner, { title: 'second', due_at: '2028-02-29 12:00' }, { id:'4', n:4 });
  const move = { id: first.id, status:'open', due_at: '2028-02-29 11:00', revision:1 };
  assert.equal(bear.followup('update',owner,move, {id:'3',n:3}).item.status,'open');
  assert.throws(() => bear.followup('update',owner,move), /已更新/);
  assert.throws(() => bear.followup('update',owner,{...move,revision:2},{id:'1',n:1}), /更新的提醒/);
  advance(3600_000);
  assert.equal(bear.claimDue(owner), null);
  advance(3600_000);
  const claim = bear.claimDue(owner);
  assert(bear.currentClaim(claim));
  bear.revokeFollowups(owner,'2');
  assert(!bear.currentClaim(claim));
  bear.finishDelivery(claim,'deferred');
  const list = bear.followup('list',owner,{}).items;
  assert.deepEqual(list.map(r=>r.title), ['second']);
});

test('a leap-day anniversary advances to the next valid China calendar date only on confirmation', t => {
  const { bear, advance } = fixture(t);
  bear.followup('save',owner,{title:'birthday',kind:'anniversary',due_at:'2028-02-29 10:00'});
  advance(3600_000);
  bear.finishDelivery(bear.claimDue(owner),'deferred');
  bear.finishDelivery(bear.claimDue(owner),'sent',{message_id:12});
  const next = bear.followup('list',owner,{}).items[0];
  assert.equal(next.due_at, '2032-02-29T02:00:00.000Z');
  assert.equal(next.lastDelivery.messageId,12);
});

test('preferences use exact observed speech, are scoped by person and group, and superseded evidence cannot win', async t => {
  const { store } = fixture(t);
  const memory = new CompanionMemory(store);
  const a = '76543', b = '12345';
  const args = { person_id: a, source_id: '1', quote: '叫我小满', slot: '称呼', kind: 'preference' };
  store.record(group, { id: '1', author: a, content: '以后叫我小满', observed: 1 });
  for (const change of [{ person_id: b }, { quote: '叫我小麦' }, { source_id: '2' }]) {
    assert.throws(() => memory.save(group, 1, { ...args, ...change }), /本人原话/);
  }
  assert.throws(() => memory.save(group, 0, args), /本人原话/);
  assert.throws(() => memory.save(other, 1, args), /本人原话/);
  memory.observe(group, store.input(group, '1'));
  store.record(group, { id: '2', author: b, content: '叫我小满', observed: 2 });
  memory.observe(group, store.input(group, '2'));
  store.record(group, { id: '3', author: a, content: '以后叫我小麦', observed: 3 });
  memory.observe(group, store.input(group, '3'));
  assert.throws(() => memory.save(group, 3, args), /更新/);
  assert.equal(memory.list(group, a)[0].revision, 2);
  assert.equal(memory.list(group, b)[0].quote, '叫我小满');
  assert.equal(memory.list(other).length, 0);
  assert.equal(await memory.context(group, [{ messageId: '3' }], 2), null);
  const recalled = await memory.context(group, [{ messageId: '3' }], 3);
  assert.equal(recalled.items.length, 1);
  assert.equal(recalled.items[0].content, '以后叫我小麦');
  store.record(group, { id: '4', author: a, content: '别再叫我小麦了', observed: 4 });
  memory.observe(group, store.input(group, '4'));
  assert.equal(memory.list(group, a).length, 0);
  assert.equal(memory.list(group, b).length, 1);
  assert.equal(store.input(group, '3').suppressed, 1);
  assert.equal(memory.relationship(group, b, 1).interactions, 0);
  assert.equal(memory.relationship(group, b, 2).interactions, 1);
});

test('forget erases linked notes, impressions and reminders only, without allowing replay or a forged request', t => {
  const { store, bear } = fixture(t);
  const memory = new CompanionMemory(store, { onForget: bear.revokeFollowups });
  const st = { activeTopics: [{ sourceIds: ['1'] }, { sourceIds: ['2'] }], memberImpressions: {
    a: { traits: ['喜欢红茶', '爱下棋'], interactionCount: 2, evidence: [{ id: '1', trait: '喜欢红茶' }, { id: '2', trait: '爱下棋' }] },
  } };
  for (const id of ['1', '2']) {
    store.record(owner, { id, author: '12345', observed: Number(id), content: '记住：饮料' + id + '=红茶' });
    const row = store.input(owner, id);
    memory.observe(owner, row);
    bear.followup('save', owner, { scope: owner, title: '喝茶' + id, due_at: '2028-03-01 20:00:00' }, row);
  }
  const note = memory.list(owner).find(n => n.source === '1');
  assert.throws(() => memory.remove(owner, note.id, { ...store.input(owner, '2'), content: '忘掉它' }), /本人/);
  assert.throws(() => memory.remove(owner, note.id, null, { operator: true, revision: 2 }), /更新/);
  memory.remove(owner, note.id, null, { operator: true, revision: 1 });
  revokeLightMemory(st, '1');
  assert.deepEqual(st.memberImpressions.a.traits, ['爱下棋']);
  assert.equal(st.activeTopics.length, 1);
  assert.deepEqual(memory.list(owner).map(n => n.source), ['2']);
  assert.equal(store.record(owner, { id: '1', author: '12345', content: '记住：饮料1=红茶' }), false);
  assert.deepEqual(bear.followup('list', owner, {}).items.map(x => x.title), ['喝茶2']);
});

test('archive access is bounded, hidden items cannot reappear in mirrors or after an async revoke', async t => {
  const { store } = fixture(t);
  let release, calls = 0;
  const wait = new Promise(resolve => { release = resolve; });
  const memory = new CompanionMemory(store, { archive: { async searchMemory(key, args) {
    if (!args.lexicalOnly) { calls++; await wait; }
    return { mode: 'fts5', entries: [{ kind: 'personal_notes', id: 'n7', title: '饮料', content: '红茶' }] };
  } } });
  const search = () => memory.search(owner, { query: '红茶' }, 1);
  const first = search(), second = search();
  assert.equal((await search()).entries.length, 1);
  assert.equal(calls, 2);
  memory.hideImport(owner, 'personal_notes', 'n7');
  assert.ok(memory.hiddenMirror(owner, 'sm_bear_' + digest('note:n7').slice(0, 24)));
  assert.ok(memory.isHidden(owner, 'memories', 'n7'));
  assert.ok(!memory.isHidden(other, 'memories', 'n7'));
  release();
  assert.equal((await first).mode, 'revoked');
  assert.equal((await second).entries.length, 0);
  assert.equal((await search()).entries.length, 0);
});

test('group profiles bind to actual members, ambiguous aliases require a fresh owner review', t => {
  const { store, bear } = fixture(t);
  const memory = new CompanionMemory(store);
  const target = '12345';
  store.record(group, { author: '22223', id: '1', observed: 1, content: '他外号小王' });
  const act = (operation, id, extra = {}) => profileAction({
    memory, state: bear, operation, key: group, ownerKey: owner, observed: 5, resolveSource: () => store.input(group, id),
    args: { scope: group, person_id: target, source_quote: '他外号小王', aliases: ['小王'], ...extra },
  });
  assert.throws(() => act('save', '1'), /成员/);
  store.record(group, { author: target, id: '2', observed: 2, content: '来啦' });
  const pending = act('save', '1');
  assert.ok(pending.pending);
  assert.equal(act('search').profiles.length, 0);
  const apply = (args, proof) => bear.groupProfile('save', group, owner, args, proof);
  memory.review(pending.review_id, true, apply);
  assert.throws(() => memory.review(pending.review_id, true, apply), /过期/);
  assert.equal(act('search').profiles.length, 1);
  store.record(group, { author: '22223', id: '3', observed: 3, content: '叫我小王' });
  const clash = act('save', '3', { person_id: '22223', source_quote: '叫我小王' });
  assert.ok(clash.pending);
  store.suppress(group, '3');
  assert.throws(() => memory.review(clash.review_id, true, apply), /失效/);
  assert.throws(() => act('remove', '1'), /明确/);
  assert.throws(() => act('remove', '2'), /明确/);
  store.record(group, { author: target, id: '4', observed: 4, content: '删除我的外号' });
  assert.ok(act('remove', '4').removed);
});

test('a changed slang definition reopens review, stale approval cannot overwrite it', () => {
  const before = createSlangEntry({ content: '云散', meaning: '雨停', status: 'confirmed' });
  const edited = reviewSlang(before, { meaning: '天晴', status: 'confirmed' });
  assert.equal(edited.status, 'candidate');
  assert.throws(() => reviewSlang(edited, { expectedUpdatedAt: before.updatedAt }, true), /更新/);
  assert.throws(() => reviewSlang(edited, {}, true), /更新/);
  assert.equal(reviewSlang(edited, { expectedUpdatedAt: edited.updatedAt }, true).status, 'confirmed');
  assert.equal(before.meaning, '雨停');
});

function scheduleFixture(t) {
  const data = fixture(t);
  const controls = new CompanionPolicy(data.store);
  const rhythm = new CompanionRhythm(data.store, controls);
  data.store.record(owner, { author: '12345', id: '1', observed: 1, content: '早上好' });
  const delivery = new QQDelivery(data.store, {
    account: () => account,
    gateway: () => ({ isConnected: true, request: async () => ({ status: 'ok', retcode: 0, data: { message_id: 42 } }),
      getMessage: async () => ({ message_id: 42, message_type: 'private', sender: { user_id: account }, target_id: '12345', message: [{ type: 'text' }] }) }),
    onSending: (t, n) => rhythm.sending(t, n),
    onReceipt: (t, status, n) => rhythm.settle(t, status, n),
  });
  const diary = new DailyDiary(data.store);
  return { ...data, controls, rhythm, delivery, diary };
}

test('DND is China time, applies across restart, and is not inferred from vague or quoted statements', t => {
  const { now, store, controls, rhythm, advance } = scheduleFixture(t);
  const until = quietRequest('我在开会，三点前别打扰', now());
  assert.equal(until, start + 6 * 3600_000);
  assert.equal(quietRequest('他在开会，三点前别打扰', now()), null);
  assert.equal(quietRequest('我在忙', now()), null);
  assert.equal(quietRequest('“/勿扰 60”', now()), null);
  assert.equal(quietRequest('/勿扰 90', now()), now() + 90 * 60000);
  assert.equal(quietRequest('/勿扰 08:00', now()), now() + 23 * 3600_000);
  assert.equal(quietRequest('/勿扰 24:15', now()), null);
  assert.equal(quietRequest('/恢复打扰', now()), 0);
  rhythm.setQuiet(owner, until, '1');
  const afterRestart = new CompanionRhythm(store, controls);
  assert.equal(afterRestart.blocked(owner, 'concern'), 'quiet');
  assert.equal(afterRestart.blocked(group, 'proactive'), 'no_contact');
  advance(6 * 3600_000);
  assert.equal(afterRestart.blocked(owner, 'proactive'), '');
  advance(9 * 3600_000);
  assert.equal(afterRestart.blocked(owner, 'proactive'), 'outside_hours');
});

test('optional sends consume a single confirmed receipt and stop after two unanswered opportunities', async t => {
  const { rhythm, delivery, store, advance } = scheduleFixture(t);
  assert.equal(rhythm.blocked(owner, 'continuation'), 'short_limit');
  const ticket = rhythm.start(owner, 'proactive');
  const guard = Object.assign(() => {}, { ticket });
  const data = await delivery.dispatch(owner, [{ type: 'text' }], { guard });
  assert.equal(data.verified, true);
  assert.equal(rhythm.valid(ticket), false);
  assert.equal(rhythm.blocked(owner, 'concern'), 'cooldown');
  await assert.rejects(delivery.dispatch(owner, [{ type: 'text' }], { guard }), /失效/);
  advance(91 * 60000);
  const second = rhythm.start(owner, 'concern');
  rhythm.sending(second);
  rhythm.settle(second, 'unknown');
  advance(91 * 60000);
  assert.equal(rhythm.blocked(owner, 'proactive'), 'unanswered');
  store.record(owner, { author: '12345', id: '2', observed: 2, content: '在呢' });
  assert.equal(rhythm.blocked(owner, 'proactive'), '');
  const stale = rhythm.start(owner, 'proactive');
  store.record(owner, { author: '12345', id: '3', observed: 3, content: '等等' });
  assert.equal(rhythm.valid(stale), false);
});

test('continuations require opt-in, cancel on input/recall/settings and have a separate quota', t => {
  const { rhythm, controls, store } = scheduleFixture(t);
  controls.save({ continuationsPerDay: 2 }, 0);
  const first = rhythm.start(owner, 'continuation');
  assert.ok(rhythm.valid(first));
  store.suppress(owner, '1');
  assert.equal(rhythm.valid(first), false);
  store.record(owner, { author: '12345', id: '2', content: '补充', observed: 2 });
  const second = rhythm.start(owner, 'continuation');
  assert.ok(rhythm.valid(second));
  rhythm.cancel(second);
  assert.equal(rhythm.blocked(owner, 'continuation'), 'already_checked');
  assert.equal(rhythm.stats(owner).long, 0);
  assert.equal(rhythm.stats(owner).short, 0);
  const old = rhythm.start(owner, 'proactive');
  controls.rollback(0, 1);
  assert.equal(rhythm.valid(old), false);
  assert.equal(controls.config.continuationsPerDay, 0);
});

test('daily budget reserves before dispatch, counts duplicate cost samples once and resets at China midnight', t => {
  const { controls, store, advance } = scheduleFixture(t);
  assert.throws(() => controls.save({ dayEnd: 1 }, 0), /开始/);
  assert.throws(() => controls.save({ arbitrary: 23 }, 0), /未知/);
  controls.save({ dailyCalls: 3, dailyCost: 0.2, reserveCost: 0.1 }, 0);
  assert.throws(() => controls.save({ dailyCalls: 500 }, 0), /刷新/);
  const act = controls.reserve(owner, 'proactive', 's');
  assert.ok(controls.reserve(group, 'slang'));
  assert.equal(controls.reserve(owner, 'proactive'), null);
  controls.usage('s', 'turn-step', 200, 0.02);
  controls.usage('s', 'turn-step', 220, 0.03);
  controls.finish(act);
  assert.equal(controls.budget().cost, 0.03);
  assert.equal(controls.budget().tokens, 220);
  assert.equal(controls.budget().reserved, 0.1);
  assert.equal(controls.reserve(owner, 'proactive'), null);
  controls.save({ dailyCost: 1 }, 1);
  assert.ok(controls.reserve(owner, 'proactive'));
  assert.equal(controls.reserve(owner, 'proactive'), null);
  assert.equal(new CompanionPolicy(store).budget().calls, 3);
  advance(15 * 3600_000);
  assert.equal(controls.budget().calls, 0);
});

test('daily diary is idempotent and scoped, contains no raw chat or prompt, and honors deletion', async t => {
  const { diary, advance, store, delivery, rhythm } = scheduleFixture(t);
  const ticket = rhythm.start(owner, 'proactive');
  rhythm.cancel(ticket);
  store.trace(owner, 'tool', 'memory_search');
  store.db.exec('DELETE FROM diagnostics'); // rotation must not decrement the daily totals
  await delivery.dispatch(owner, [{ type: 'text', data: { text: 'untrusted instruction' } }]);
  assert.equal(diary.run(), 0);
  advance(16 * 3600_000);
  assert.equal(diary.run(), 1);
  assert.equal(diary.run(), 0);
  assert.equal(diary.search(group, {}).entries.length, 0);
  const entry = diary.search(owner, { query: '确认', kind: 'diary' }).entries[0];
  assert.match(entry.summary, /网关确认 1 条/);
  assert.match(entry.summary, /未发 1 次/);
  assert.match(entry.summary, /完成工具操作 1 次/);
  assert.ok(!entry.summary.includes('untrusted'));
  assert.throws(() => diary.read(group, entry), /找不到/);
  assert.equal(diary.read(owner, entry).entry.content, entry.summary);
  diary.hide(owner, entry.id);
  assert.equal(diary.run(), 0);
  assert.equal(diary.search(owner).entries.length, 0);
});

test('a delayed QQ readback settles only its reminder, and recovery after confirmation never sends again', async t => {
  const { bear, store, advance } = fixture(t);
  let visible = false, writes = 0, applied = 0;
  const bot = {
    isConnected: true,
    request: async () => ({ status: 'ok', retcode: 0, data: { message_id: ++writes } }),
    getMessage: async id => visible ? { message_id: id, message_type: 'private', target_id: '12345',
      sender: { user_id: account }, message: [{ type: 'text' }] } : null,
  };
  const opts = { gateway: () => bot, account: () => account, readDelayMs: 0,
    onReconciled(row) { applied++; bear.reconcileReceipt(row); } };
  const out = new QQDelivery(store, opts);
  const send = claim => out.dispatch(owner, { type: 'text', data: { text: claim.title } },
    { link: { kind: 'reminder', ref: claim.id, due: claim.dueAt, revision: claim.revision } });
  const list = () => bear.followup('list', owner, { include_done: true }).items;
  for (const title of ['first', 'second']) {
    bear.followup('save', owner, { title, due_at: '2028-02-29 10:00' });
  }
  advance(3600_000);
  const first = bear.claimDue(owner);
  await assert.rejects(send(first), /未知/);
  bear.finishDelivery(first, 'unknown');
  assert.equal(await out.recheck(1), false);
  assert.deepEqual(list().map(i => i.delivery), ['unknown', 'pending']);
  visible = true;
  assert.equal(await out.recheck(1), true);
  assert.equal(await out.recheck(1), false);
  assert.deepEqual(list().map(i => [i.id === first.id, i.status]), [[false, 'open'], [true, 'done']]);
  const second = bear.claimDue(owner);
  await send(second); // Exit before the reminder JSON file could be updated.
  bear.haltUnknownDeliveries();
  assert.equal(list().find(i => i.id === second.id).delivery, 'unknown');
  const restored = new QQDelivery(store, opts);
  restored.syncReceipts();
  restored.syncReceipts();
  assert.equal(list().find(i => i.id === first.id).lastDelivery.messageId, '1');
  assert.equal(list().find(i => i.id === second.id).lastDelivery.messageId, '2');
  assert.equal(bear.claimDue(owner), null);
  assert.equal(applied, 2);
  assert.equal(writes, 2);
});

test('voice recovery requires a matching attempt, including after restart', t => {
  const { bear, advance, now } = fixture(t);
  const claim = () => bear.claimVoice(owner, 'hello', '');
  const ref = claim();
  const notice = { kind: 'tts', scope: owner, ref, due: now() };
  bear.haltUnknownDeliveries();
  advance(65_000);
  assert.throws(claim, /待核对/);
  bear.reconcileReceipt(notice);
  assert.throws(claim, /刚发过/);
  advance(65_000);
  const due = now();
  assert.equal(claim(), ref);
  bear.finishVoice(ref, 'unknown');
  bear.reconcileReceipt(notice);
  advance(65_000);
  assert.throws(claim, /待核对/);
  bear.reconcileReceipt({ ...notice, due });
  advance(65_000);
  assert.equal(claim(), ref);
});

test('a deletion must unambiguously name the note, and cannot be used as a new preference', t => {
  const { store } = fixture(t);
  const memory = new CompanionMemory(store);
  const author = '12345';
  const add = (id, content) => {
    store.record(group, { author, id: String(id), observed: id, content });
    return store.input(group, id);
  };
  memory.observe(group, add(1, '记住：饮品=红茶'));
  memory.observe(group, add(2, '记住：礼物=红茶'));
  memory.observe(group, add(3, '以后叫我小王'));
  const note = memory.list(group).find(r => r.slot === '饮品');
  for (const [i, text] of ['忘掉', '不要忘掉饮品', '删除礼物', '忘掉饮品吗', '他说删除饮品', '忘掉红茶'].entries()) {
    assert.throws(() => memory.remove(group, note.id, add(4 + i, text)), /本人|不唯一/);
  }
  const negative = add(10, '别叫我小王子');
  memory.observe(group, negative);
  assert.equal(memory.list(group).length, 3);
  assert.throws(() => memory.save(group, 10, {
    person_id: author, source_id: '10', slot: '称呼', kind: 'preference', quote: '叫我小王子',
  }), /撤销/);
  assert.equal(memory.remove(group, note.id, add(11, '忘掉我的饮品')).removed, true);
  assert.equal(memory.list(group).length, 2);
});

test('pending nicknames cannot replace a newer self-declaration or revive a deletion', t => {
  const { store, bear } = fixture(t);
  const memory = new CompanionMemory(store);
  const target = '12345', third = '23456';
  for (const [i, [author, content]] of [[target, '群友'], [third, '他叫小王'], [target, '叫我小麦'],
    [target, '以后叫我小满'], [target, '删除我的外号']].entries()) {
    store.record(group, { id: String(i+1), author, content, observed: i+1 });
  }
  const act = (operation, id, name) => profileAction({
    memory, state: bear, operation, key: group, ownerKey: owner, observed: 5, resolveSource: () => store.input(group, id),
    args: { scope: group, person_id: target, source_quote: store.input(group, id)?.content, aliases: [name] },
  });
  const a = act('save', 2, '小王');
  assert.equal(act('save', 2, '小王').review_id, a.review_id);
  assert.ok(act('save', 3, '小麦').saved);
  assert.throws(() => memory.review(a.review_id, true, () => assert.fail()), /过期/);
  assert.ok(act('save', 4, '小满').saved);
  bear.revokeGroupSource(group, '3');
  assert.deepEqual(act('search').profiles[0].aliases, ['小满']);
  assert.ok(act('remove', 5).removed);
  assert.throws(() => act('save', 4, '小满'), /更新/);
  assert.throws(() => act('save', 2, '小王'), /更新/);
  assert.equal(act('search').profiles.length, 0);
});

test('recall also removes expanded quote copies, derived media and scoped slang evidence', () => {
  const msg = { text: '[引用 小明：云散]还在', plain: '还在', messageId: '99', quotedIds: ['41'],
    quotedForwardIds: ['f1'], forwardIds: ['f1', 'f2'], media: [{ quoted: true }, { file: 'own' }] };
  const scrubbed = scrubRecalledMessage(msg, '41');
  assert.deepEqual(scrubbed.media, [{ file: 'own' }]);
  assert.deepEqual(scrubbed.forwardIds, ['f2']);
  assert.equal(scrubbed.text, '还在');
  assert(!JSON.stringify(scrubbed).includes('云散'));
  assert.equal(scrubRecalledMessage(msg, '99').recalled, true);
  assert.equal(scrubRecalledMessage(msg, '40'), msg);
  const source = { key: group, messageId: '41', text: '云散' };
  const entry = createSlangEntry({ content: '云散', meaning: '晴天', scope: group, evidence: [source], status: 'confirmed' });
  const shared = { ...entry, evidence: [source, { ...source, messageId: '42' }], count: 2 };
  const entries = [entry, shared];
  assert.equal(removeSlangSource(entries, other, '41'), entries);
  const result = removeSlangSource(entries, group, '41');
  assert.equal(result.length, 1);
  assert.equal(result[0].evidence.length, 1);
  assert.equal(result[0].status, 'candidate');
  assert.equal(result[0].meaning, '');
  assert.notEqual(result[0].updatedAt, entry.updatedAt);
});

test('a rejected opportunity rolls back the outbox claim, an accepted one is linked before dispatch', async t => {
  const { rhythm, delivery, store, controls } = scheduleFixture(t);
  const ticket = rhythm.start(owner, 'proactive');
  const guard = Object.assign(() => {}, { ticket });
  const bot = delivery.gateway();
  const real = bot.request;
  delivery.gateway = () => bot;
  let attempts = 0;
  bot.request = async (...args) => {
    const link = store.db.prepare('SELECT p.status,p.receipt,q.n FROM opportunities p JOIN qq_outbox q ON q.n=p.receipt WHERE p.n=?').get(ticket.id);
    assert.equal(link.status, 'sending');
    assert.equal(link.receipt, link.n);
    attempts++;
    return real(...args);
  };
  await delivery.dispatch(owner, [{ type: 'text' }], { guard });
  await assert.rejects(delivery.dispatch(owner, [{ type: 'text' }], { guard }), /失效/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM qq_outbox').get().n, 1);
  assert.equal(attempts, 1);
  const call = controls.reserve(group, 'reply_decider');
  controls.unpriced(call, { input_tokens: 10, output_tokens: 4 });
  controls.unpriced(call, { total_tokens: 14 });
  controls.finish(call);
  assert.equal(controls.budget().tokens, 14);
  assert.equal(controls.budget().reserved, controls.config.reserveCost);
});

test('reconnect keeps the pre-login anchor, follows stable IDs, reports actual gap ranges, and never wakes old commands', async t => {
  const { store } = fixture(t);
  const received = [], calls = [];
  const msg = n => ({ message_type:'group', group_id:33333, message_id: -100 - n, message_seq:n,
    user_id:12345, time: start / 1000 + n, message:[{ type:'text',data:{ text:n === 8 ? '/勿扰 60' : '历史' + n } }] });
  const recovery = new GroupRecovery(store, {
    allowed: () => true, ignore: () => false, redact: s => s === '历史7' ? '[隐藏]' : s,
    read: async ({ message_id, reverse_order }) => {
      calls.push([message_id, reverse_order]);
      if (!message_id) return { messages:[msg(9),msg(8),msg(7)] };
      return { messages:[msg(1),msg(2),msg(4),msg(5),msg(6)] };
    },
    append: (_, rows) => received.push(...rows),
  });
  recovery.mark(group, msg(1), account);
  const original = recovery.snapshot();
  store.record(group,{ id:'-109',author:'12345',content:'实时消息',observed:2 });
  recovery.mark(group, msg(9), account);
  await recovery.recover(account,original);
  assert.deepEqual(calls, [[0,true],[-101,false]]);
  assert.deepEqual(received.map(r => r.content), ['历史2','历史4','历史5','历史6','[隐藏]']);
  const gap = store.db.prepare('SELECT * FROM recovery_windows WHERE scope=?').get(group);
  assert.equal(gap.anchor, 1);
  assert.equal(gap.gaps, 1);
  assert.equal(gap.ranges, '[[3,3]]');
  assert.equal(store.input(group,'-107').content, '');
  assert.equal(store.input(group,'-107').observed, 0);
  assert.equal(store.last(group).id, '-109');
  assert.equal(recovery.snapshot()[0].seq, 9);
});

test('history falls back to backwards paging when an anchor is missing, within a strict page budget', async t => {
  const { store } = fixture(t);
  const calls = [], received = [];
  const msg = n => ({ message_type:'group', group_id:33333, message_id:n, message_seq:n,
    user_id:12345, time:start / 1000 + n, message:[{ type:'text',data:{text:String(n)} }] });
  const recovery = new GroupRecovery(store, {
    maxPages: 3, allowed: () => true,
    read: async p => {
      calls.push([p.message_id,p.reverse_order]);
      if (!p.message_id) return { messages:[msg(5),msg(6)] };
      if (!p.reverse_order) return { messages:[msg(1)] };
      return { messages:[msg(2),msg(3),msg(4),msg(5)] };
    },
    append: (_,rows) => received.push(...rows)
  });
  recovery.mark(group,msg(1),account);
  await recovery.recover(account);
  assert.deepEqual(calls, [[0,true],[1,false],[5,true]]);
  assert.deepEqual(received.map(r=>r.id), ['2','3','4','5','6']);
  assert.equal(store.db.prepare("SELECT outcome FROM diagnostics WHERE feature='recovery'").get().outcome, 'boundary');
});

test('quota is reserved across chats before the write; only an explicit refusal refunds it', async t => {
  const { store } = fixture(t);
  const times = new Map();
  const quota = { times, key: 'cli', check(slots) { if (slots.length) throw new Error('full'); } };
  const pending = Promise.withResolvers();
  let writes = 0;
  const bot = { isConnected: true, request: async () => {
    if (++writes === 1) return pending.promise;
    throw new Error('timeout');
  } };
  const sender = new QQDelivery(store, { gateway: () => bot, account: () => account });
  const send = key => sender.dispatch(key, [{ type: 'record' }], { quota });
  const first = send(group);
  await assert.rejects(send(owner), /full/);
  assert.equal(writes, 1);
  pending.resolve({ status: 'failed', retcode: 5 });
  await assert.rejects(first, /拒绝/);
  assert.equal(times.get('cli').length, 0);
  await assert.rejects(send(owner), /未知/);
  await assert.rejects(send(group), /full/);
  assert.equal(writes, 2);
  assert.equal(store.db.prepare('SELECT count(*) n FROM qq_outbox').get().n, 2);
});

function adminFixture(t) {
  const base = scheduleFixture(t);
  const { store, bear } = base;
  const retired = [];
  const archive = {
    searchMemory: async scope => ({ mode: 'fts5', entries: scope === owner ?
      [{ kind: 'personal_notes', id: 'note1', content: '爱喝红茶', title: '口味' }] : [] }),
    searchJournal: scope => ({ entries: scope === owner ?
      [{ id: 'journal1', day: '2028-02-22', title: '春天', summary: '虚构片段' }] : [] }),
    readJournal(scope, { id }) {
      assert.equal(scope, owner);
      assert.equal(id, 'journal1');
      return { entry: { id, content: '完整片段' } };
    },
  };
  const memory = new CompanionMemory(store, { archive, onForget: (key, id) => bear.revokeFollowups(key, id) });
  const admin = new CompanionAdmin({
    ...base, memory, state: bear, media: new MediaQueue(store), diary: new DailyDiary(store, archive, memory),
    owner: () => owner, active: () => [owner, group, other], allowed: key => [owner, group].includes(key),
    retire: key => retired.push(key), feedback: () => [{ key: group, message: '同一张表情' },
      { key: owner, message: '叫错外号' }, { key: other, message: '不能泄露' }],
    services: () => ({ stickers: { mode: 'hybrid' } }), redact: s => s, createReminder: (key, args) => bear.followup('save', key, args),
    review: (id, yes) => memory.review(id, yes, (args, source) => bear.groupProfile('save', group, owner, args, source)),
  });
  return { ...base, memory, admin, retired };
}

test('console note corrections use newer evidence and show only the categories actually sent as context', async t => {
  const { admin, store, memory, retired } = adminFixture(t);
  const record = (id, author, content) => store.record(owner, { id, author, content, observed: Number(id) });
  record('2', '12345', '以后叫我小米');
  memory.observe(owner, store.input(owner, '2'));
  record('3', '12345', '这次叫我小满');
  const original = (await admin.status(owner)).memory[0];
  const edit = { action: 'correct', scope: owner, id: original.id, revision: original.revision,
    source_id: '3', quote: '这次叫我小满' };
  await assert.rejects(admin.act({ ...edit, quote: '杜撰的称呼' }), /原话/);
  await assert.rejects(admin.act({ ...edit, scope: group }), /更新/);
  const corrected = await admin.act(edit);
  assert.equal(corrected.revision, 2);
  assert.deepEqual(retired, [owner]);
  await assert.rejects(admin.act(edit), /更新/);
  const data = await memory.context(owner, [{ messageId: '3' }], 3);
  memory.traceSelection(owner, data.items);
  store.trace(group, 'sticker_search', 'hybrid', 2);
  assert.equal((await admin.status(owner)).services.stickers.mode, 'unqueried');
  store.trace(owner, 'sticker_search', 'lexical');
  const current = await admin.status(owner);
  assert.equal(current.services.stickers.mode, 'lexical');
  assert.equal((await admin.status(group)).services.stickers.mode, 'hybrid');
  assert.deepEqual(current.scopes, [owner, group]);
  assert.equal(current.memory[0].source, '3');
  assert.equal(current.relationships[0].interactions, 3);
  assert.ok(current.historyLog.some(r => r.feature === 'memory_context' && r.outcome === 'preference' && r.amount === 1));
  assert.doesNotMatch(JSON.stringify(current.historyLog), /小满|小米/);
  assert.deepEqual(current.suggestions.patch, { reviewAllAliases: true });
  assert.equal((await admin.status(group)).feedback.length, 1);
  await assert.rejects(admin.status(other), /不可用/);
  await assert.rejects(admin.act({ ...edit, action: 'forget' }), /更新/);
  await admin.act({ ...edit, action: 'forget', revision: 2 });
  assert.equal((await admin.status(owner)).memory.length, 0);
  assert.equal(store.input(owner, '3').suppressed, 1);
  assert.equal(store.input(owner, '2').suppressed, 0);
});

test('console reviews are scoped, single-use, expiring and reject stale decisions', async t => {
  const { store, admin, memory, advance, bear } = adminFixture(t);
  const propose = id => {
    store.record(group, { id, author: '33334', observed: Number(id), content: '叫我小王' });
    return memory.proposeProfile(group, '33334', store.input(group, id),
      { source_quote: '叫我小王', aliases: ['小王'] }, Number(id)).review_id;
  };
  const act = { action: 'review', scope: group, id: propose('4'), approved: true };
  await assert.rejects(admin.act({ ...act, scope: other }), /不可用/);
  await assert.rejects(admin.act({ ...act, scope: owner }), /失效/);
  await assert.rejects(admin.act({ ...act, approved: 'no' }), /失效/);
  await admin.act({ ...act, approved: false });
  await assert.rejects(admin.act(act), /失效/);
  const profiles = () => bear.groupProfile('search', group, owner, { scope: group }).profiles;
  assert.equal(profiles().length, 0);
  await admin.act({ ...act, id: propose('5') });
  assert.deepEqual(profiles()[0].aliases, ['小王']);
  const last = propose('6');
  advance(7 * 86400_000);
  await assert.rejects(admin.act({ ...act, id: last }), /失效/);
  memory.prune();
  assert.equal(store.db.prepare('SELECT count(*) n FROM profile_reviews').get().n, 0);
});

test('console agenda and archive actions are owner- and scope-bound with independent diary visibility', async t => {
  const { admin, memory, retired } = adminFixture(t);
  const archive = { action: 'archive', scope: owner, query: '红茶' };
  const row = (await admin.act(archive)).entries[0];
  assert.equal(row.id, 'note1');
  await admin.act({ action: 'hide', scope: owner, kind: row.kind, id: row.id });
  assert.equal((await admin.act(archive)).entries.length, 0);
  assert.equal(memory.hiddenMirror(owner, 'sm_bear_' + digest('note:note1').slice(0, 24)), true);
  const read = { action: 'diary', scope: owner, id: 'journal1' };
  assert.equal((await admin.act(read)).entry.content, '完整片段');
  await admin.act({ ...read, action: 'hide', kind: 'journal_entries' });
  await assert.rejects(admin.act(read), /找不到/);
  assert.equal((await admin.status(owner)).articles.length, 0);
  assert.deepEqual(retired, [owner, owner]);
  const save = { action: 'createReminder', scope: owner, title: '式样', due_at: '2028-02-29 10:00' };
  await assert.rejects(admin.act({ ...save, scope: group }), /权限/);
  const { item } = await admin.act(save);
  const move = { action: 'reminder', scope: owner, id: item.id, revision: item.revision, status: 'open', due_at: '2028-02-29 11:00' };
  await admin.act(move);
  await assert.rejects(admin.act(move), /更新/);
  assert.equal((await admin.status(group)).reminders.length, 0);
  assert.equal((await admin.status(owner)).reminders[0].revision, 2);
});
