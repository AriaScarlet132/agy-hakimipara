import { assessTiming } from './companion-rhythm.js';
import { validatePolicy } from './companion-policy.js';

export function shouldReviewAlias(controls, { collision, thirdParty, selfDeclared }) {
  return Boolean(controls?.reviewAllAliases || collision || thirdParty || !selfDeclared);
}

export const repeatWindow = settings => settings.repeatDays ? settings.repeatDays * 86400_000 : 1800_000;

// These fixtures use the same decisions as production, without requesting
// replies from a model or replaying user conversations.
export function evaluatePolicy(before, patch) {
  const after = validatePolicy(before, patch);
  const base = {
    muted: false, hour: 14, human: true, short: 0, long: 0, unanswered: 0,
    elapsed: 86400_000, repeated: false,
  };
  const cases = [
    ['开会前说过勿扰', 'quiet', c => assessTiming(c, { ...base, muted: true }, 'proactive')],
    ['凌晨两点没有新消息', 'outside_hours', c => assessTiming(c, { ...base, hour: 2 }, 'proactive')],
    ['连续两次主动聊天没有回应', 'unanswered', c => assessTiming(c, { ...base, unanswered: 2 }, 'proactive')],
    ['今天已经主动聊过两次', 'daily_limit', c => assessTiming(c, { ...base, long: 2 }, 'proactive')],
    ['对方十分钟前才收到关心', 'cooldown', c => assessTiming(c, { ...base, elapsed: 600000 }, 'concern')],
    ['白天首次有聊天机会', 'allow', c => assessTiming(c, base, 'proactive')],
    ['两小时前用过同一张表情', 'demote', c => repeatWindow(c) > 7200_000 ? 'demote' : 'allow'],
    ['两个人都被叫作小王', 'review', c => shouldReviewAlias(c, { collision: true, selfDeclared: true }) ? 'review' : 'save'],
    ['本人主动说明外号且无重名', 'save', c => shouldReviewAlias(c, { selfDeclared: true }) ? 'review' : 'save'],
  ];
  return cases.map(([name, target, run]) => ({ name, target, before: run(before) || 'allow', after: run(after) || 'allow' }));
}

export function suggestPolicy(config, entries) {
  const categories = [
    ['interrupt', /插话|太频繁|别打扰|打断|冒泡太多|太主动/],
    ['sticker', /同一张|重复.*(表情|发图)|总发.*图/],
    ['alias', /外号|叫错|认错人|同名/],
  ];
  const counts = Object.fromEntries(categories.map(([kind, pattern]) =>
    [kind, entries.filter(item => pattern.test(String(item.message || '').slice(0, 800))).length]));
  const patch = {};
  if (counts.interrupt) {
    patch.proactivePerDay = Math.min(config.proactivePerDay, 2);
    patch.cooldownMinutes = Math.max(120, config.cooldownMinutes);
  }
  if (counts.sticker) patch.repeatDays = Math.max(1, config.repeatDays);
  if (counts.alias) patch.reviewAllAliases = true;
  return { counts, patch, cases: evaluatePolicy(config, patch) };
}
