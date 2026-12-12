// Text is already scoped here. Use neighbouring Han characters as well as
// individual characters, whole latin words and emoji. Never join across fields.
function terms(text) {
  const counts = new Map();
  const add = word => counts.set(word, (counts.get(word) || 0) + 1);
  for (const word of text.match(/\p{Script=Han}+|[a-z0-9_]+|\p{Extended_Pictographic}/gu) || []) {
    if (!/^\p{Script=Han}/u.test(word)) { add(word); continue; }
    const chars = [...word];
    for (let i = 0; i < chars.length; i++) {
      add(chars[i]);
      if (i) add(chars[i - 1] + chars[i]);
    }
  }
  return counts;
}

export function stickerDocument(entry) {
  return [entry.desc, entry.localNote, entry.ocr || '', entry.usage, ...(entry.tags || [])].filter(Boolean).join(' ');
}

// These fragments can occur anywhere in chat. Count them in the score but
// never retrieve a sticker solely because it shares a filler or sentence ending.
const weak = new Set(['真的', '非常', '特别', '就是', '这个', '那个', '这是', '什么', '意思',
  '今天', '好像', '我想', '想要', '有点', '可以', '了吧', '了吗', '了啊', '了呀', '了呢', '了嘛']);

function lexicalScore(entry, q, queryTerms, exactOnly) {
  const fields = [entry.desc, entry.localNote, entry.ocr || '', entry.usage, ...entry.tags].map(v => v.toLowerCase());
  const refs = [entry.id, entry.resId, entry.md5].map(v => v.toLowerCase());
  if (refs.includes(q)) return 1;
  if (fields[0] === q || fields[0].endsWith('：' + q) || fields[1] === q) return 0.99;
  const full = fields.some(v => v.includes(q));
  if (exactOnly || !queryTerms.size) return full || refs.some(v => v.includes(q)) ? 0.85 : 0;
  const doc = terms(fields.join(' '));
  let dot = 0, x = 0, y = 0, strong = false;
  for (const [term, n] of queryTerms) {
    const m = doc.get(term) || 0;
    if (m && !weak.has(term) && (term.length > 1 || !/^\p{Script=Han}$/u.test(term))) strong = true;
    dot += n * m;
    x += n * n;
  }
  for (const n of doc.values()) y += n * n;
  const cosine = dot && x && y ? dot / Math.sqrt(x * y) : 0;
  if (fields.includes(q)) return 0.86 + 0.12 * cosine;
  if (full) return 0.73 + 0.12 * cosine;
  // Single-character labels are useful when surrounded by intensifiers
  // and sentence particles, but arbitrary substrings create false positives.
  const core = q.replace(/^(?:真的|特别|非常|太|真|好|很|超)/u, '').replace(/[啦啊呀了嘛吧呢哦！!。]+$/u, '');
  if (core && core !== q && fields.includes(core)) return 0.68;
  if (refs.some(v => v.includes(q))) return 0.65;
  if (strong && fields.some(v => v.length >= 2 && !weak.has(v) && q.includes(v))) {
    return Math.min(0.72, 0.34 + cosine);
  }
  // A stray shared character (e.g. 开心 / 恶心) is insufficient evidence.
  return strong ? Math.min(0.72, 0.17 + cosine) : 0;
}

export function rankStickers(entries, query, { semantic, recent, exactOnly = false } = {}) {
  const raw = query.trim().toLowerCase().slice(0, 512);
  const q = exactOnly ? raw : raw.replace(/^[?？]+$/, '问号').replace(/^[!！]+$/, '感叹号').replace(/^(?:…+|[.。]{2,})$/, '省略号');
  const queryTerms = terms(q);
  const negations = exactOnly ? [] : [...q.matchAll(/(?:不是很|不太|不够|不|没有|没)([\p{Script=Han}]{2})/gu)];
  const ranked = [];
  for (const entry of entries) {
    const lexical = lexicalScore(entry, q, queryTerms, exactOnly);
    // A positive label inside 不开心 should not outrank a negative reaction
    // merely because it shares the two characters 开心.
    if (lexical < 0.73 && negations.some(([phrase, label]) =>
      (entry.tags.includes(label) || entry.desc.endsWith(label)) && !stickerDocument(entry).includes(phrase))) continue;
    const similarity = semantic?.get(entry.id);
    const hasVector = Number.isFinite(similarity);
    if (!lexical && (!hasVector || similarity < 0.45)) continue;
    // Preserve exact labels and ID lookups even while only some vectors are ready.
    const hybrid = hasVector ? 0.7 * Math.max(0, similarity) + 0.3 * lexical : lexical;
    const score = (lexical >= 0.73 ? Math.max(lexical, hybrid) : hybrid)
      * (lexical < 1 && recent?.has(entry.id) ? 0.72 : 1);
    if (score >= 0.1) ranked.push({ ...entry, score: +score.toFixed(5), semantic: hasVector });
  }
  // Stable ties preserve the existing order across packs.
  return ranked.sort((a, b) => b.score - a.score);
}
