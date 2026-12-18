import type { DatabaseSync } from 'node:sqlite';
import { claimConclusionField, compareText, type Projection } from './projection.ts';

const han = /\p{Script=Han}+/gu;
const words = /[\p{L}\p{N}]+/gu;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

// 词典来自当前可见资料的正式名称和已确认别名。按首二字限定查找范围。
export function domainTerms(fields: Projection['fields']) {
  const terms = new Map<string, Set<string>>();
  for (const field of fields) {
    if (field.rank !== 1 && field.rank !== 2) continue;
    for (const word of [...field.text.matchAll(han)].flatMap(([run]) =>
      [run, ...Array.from(segmenter.segment(run), part => part.segment)])) {
      if ([...word].length < 2) continue;
      const key = [...word].slice(0, 2).join('');
      const bucket = terms.get(key) ?? new Set<string>();
      bucket.add(word);
      terms.set(key, bucket);
    }
  }
  return terms;
}

export function textTokens(text: string, dictionary: ReturnType<typeof domainTerms>) {
  const tokens = new Set(text.replace(han, ' ').match(words) ?? []);
  for (const [run] of text.matchAll(han)) {
    tokens.add(run);
    const chars = [...run];
    let offset = 0;
    for (let i = 0; i + 1 < chars.length; i++) {
      const pair = chars[i] + chars[i + 1];
      tokens.add(pair);
      for (const term of dictionary.get(pair) ?? []) {
        if (run.startsWith(term, offset)) tokens.add(term);
      }
      offset += chars[i].length;
    }
  }
  return tokens;
}

export function textDocuments(fields: Projection['fields']) {
  const documents = new Map<string, string[]>();
  for (const { id, rank, text } of fields) {
    if (rank !== 4 && rank !== claimConclusionField) continue;
    const parts = documents.get(id) ?? [];
    parts.push(text);
    documents.set(id, parts);
  }
  return documents;
}

export function createFullText(db: DatabaseSync, table: string) {
  try {
    db.exec(`CREATE VIRTUAL TABLE ${table} USING fts5(id UNINDEXED, tokens, tokenize = 'unicode61 remove_diacritics 0')`);
  } catch (error) {
    if (error instanceof Error && /no such module: fts5/i.test(error.message)) return false;
    throw error;
  }
  return true;
}

export function fillFullText(db: DatabaseSync, table: string, fields: Projection['fields'], checkBudget?: () => void) {
  const dictionary = domainTerms(fields);
  const insert = db.prepare(`INSERT INTO ${table}(id, tokens) VALUES (?, ?)`);
  for (const [id, texts] of textDocuments(fields)) {
    checkBudget?.();
    const tokens = new Set(texts.flatMap(text => [...textTokens(text, dictionary)]));
    insert.run(id, [...tokens].join(' '));
  }
}

export function searchFullText(db: DatabaseSync, table: string, tokens: string[]) {
  const expression = tokens.map(token => `"${token}"`).join(' OR ');
  return db.prepare(`SELECT id, bm25(${table}) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score, id`)
    .all(expression).map(row => String(row.id));
}

export function fullTextCandidates(fields: Projection['fields'], query: string, limit: number, fuzzy: boolean,
  indexed?: (tokens: string[]) => string[] | undefined) {
  const documents = textDocuments(fields);
  const literal = [...documents].filter(([, texts]) => texts.some(text => text.includes(query)))
    .map(([id]) => id).sort(compareText);
  if (!fuzzy || literal.length >= limit) return literal.slice(0, limit);
  const dictionary = domainTerms(fields);
  // 结构化编号、路径等由精确和来源通道处理，避免按公共前缀扩散。
  if (!/\p{Script=Han}/u.test(query) && /[^\p{L}\p{N}\s]/u.test(query)) return literal;
  const tokens = [...textTokens(query.slice(0, 1024), dictionary)]
    .filter(token => !/^\p{Script=Han}$/u.test(token)).slice(0, 128);
  if (!tokens.length) return literal;
  const literalIds = new Set(literal);
  const ranked = indexed?.(tokens);
  const candidates = ranked ?? documents.keys();
  const accepted = [];
  for (const id of candidates) {
    if (literalIds.has(id)) continue;
    const texts = documents.get(id);
    if (!texts) continue;
    const seen = new Set(texts.flatMap(text => [...textTokens(text, dictionary)]));
    const overlap = tokens.filter(token => seen.has(token)).length;
    if (overlap >= Math.min(2, tokens.length)) accepted.push({ id, overlap });
    if (ranked && literal.length + accepted.length >= limit) break;
  }
  if (!ranked) accepted.sort((a, b) => b.overlap - a.overlap || compareText(a.id, b.id));
  return [...literal, ...accepted.map(item => item.id)].slice(0, limit);
}
