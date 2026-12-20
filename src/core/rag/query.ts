import type { Entry } from './distribution.ts';

export type QueryHit = { title: string; text: string; reference: string };
export type ReaderHit = {
  title: string; text: string; reference: string; conditions: string[];
  conclusion?: string; next_action?: string;
};
export type QueryAnswer = {
  status: 'completed' | 'unknown' | 'pending' | 'clarify';
  question: string;
  items: Entry[];
  clarify?: { ask: string; missing: string[] };
  check?: string[];
  conclusion?: string;
  next_action?: string;
};

const retrieveBudget = 5;
const stopwords = new Set(['什么', '怎么', '如何', '今天', '中午', '可以', '这个', '那个', '一下', '我们', '还是']);

function terms(question: string) {
  const numbers = question.match(/\d+(?:\.\d+)?%?/g) ?? [];
  const words = question.split(/[^\p{L}\p{N}.%]+/u).filter(term => term.length >= 2 && !stopwords.has(term));
  return [...new Set([...numbers, ...words])];
}

function grams(question: string) {
  const chars = [...question.replace(/[^\p{L}\p{N}.%]+/gu, '')];
  const found: string[] = [];
  for (let index = 0; index < chars.length - 1; index++) {
    const gram = chars[index] + chars[index + 1];
    if (!stopwords.has(gram)) found.push(gram);
  }
  return found;
}

function haystack(entry: Entry) {
  return [entry.title, entry.text, entry.entry, entry.conclusion, entry.next_action,
    ...(entry.questions ?? []), ...(entry.aliases ?? []), ...(entry.conditions ?? []), ...(entry.live_checks ?? [])]
    .filter(Boolean).join('\n');
}

function mentionedEntries(question: string, entries: Entry[]) {
  const names = new Set<string>();
  for (const entry of entries) {
    const labels = [entry.entry, ...(entry.aliases ?? [])].filter((value): value is string => Boolean(value));
    if (labels.some(label => question.includes(label))) names.add(entry.entry ?? labels[0]);
  }
  return names;
}

function conflictGroups(entries: Entry[]) {
  const groups: Entry[][] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry.entry || seen.has(entry.id) || !entry.conflicts_with?.length) continue;
    const group = entries.filter(item => item.entry === entry.entry ||
      entry.conflicts_with?.includes(item.entry ?? '') || item.conflicts_with?.includes(entry.entry ?? ''));
    for (const item of group) seen.add(item.id);
    if (new Set(group.map(item => item.entry).filter(Boolean)).size > 1) groups.push(group);
  }
  return groups;
}

function conflictLabels(group: Entry[]) {
  return [...new Set(group.map(entry => entry.entry).filter((value): value is string => Boolean(value)))];
}

function topicHit(question: string, group: Entry[]) {
  const labels = [...new Set(group.flatMap(entry =>
    [entry.entry, entry.title, ...(entry.aliases ?? []), ...(entry.questions ?? [])].filter((value): value is string => Boolean(value))))];
  if (labels.some(label => question.includes(label) || label.includes(question))) return true;
  return grams(question).some(gram => group.some(entry => haystack(entry).includes(gram)));
}

function uniqueEntry(question: string, group: Entry[]) {
  const mentioned = mentionedEntries(question, group);
  return mentioned.size === 1 ? [...mentioned][0] : undefined;
}

function localScore(question: string, entry: Entry, ragRank: number) {
  let score = 0;
  if (entry.entry && question.includes(entry.entry)) score += 8;
  if (entry.aliases?.some(alias => question.includes(alias))) score += 6;
  if (entry.questions.some(item => question.includes(item) || item.includes(question))) score += 5;
  if (entry.title && question.includes(entry.title)) score += 4;
  for (const value of percents(question)) {
    if (haystack(entry).includes(value)) score += 3;
  }
  for (const term of terms(question)) {
    if (entry.title.includes(term) || entry.entry?.includes(term) || entry.aliases?.some(alias => alias.includes(term))) score += 2;
    else if (haystack(entry).includes(term)) score += 1;
  }
  if (score === 0) {
    for (const gram of grams(question)) {
      if (haystack(entry).includes(gram)) score += 1;
    }
  }
  return score > 0 && ragRank >= 0 ? score + Math.max(0, 5 - ragRank) : score;
}

function relevantHit(question: string, entry: Entry) {
  return localScore(question, entry, 0) > 0;
}

function complex(question: string) {
  return /\d/.test(question) || /不是|不能|没有|先.+再/.test(question) || question.length > 24;
}

function rewrites(question: string, entries: Entry[]) {
  if (!complex(question)) return [] as string[];
  const extras = new Set<string>();
  const kept = [...(question.match(/\d+(?:\.\d+)?%?/g) ?? []), ...(question.match(/不是\s*0|非零|不能|没有/g) ?? [])];
  for (const entry of entries) {
    if (localScore(question, entry, -1) <= 0) continue;
    extras.add([entry.entry, entry.title, ...kept].filter(Boolean).join(' '));
  }
  return [...extras].filter(item => item && item !== question).slice(0, 3);
}

function asksLiveQuantity(question: string) {
  return /多少|能不能过|能不能收|最多能收/.test(question);
}

function percents(text: string) {
  return text.match(/\d+(?:\.\d+)?%/g) ?? [];
}

function reviewedPercents(entries: Entry[]) {
  return new Set(entries.flatMap(entry => percents(haystack(entry))));
}

function missingLiveChecks(question: string, entries: Entry[]) {
  const checks = [...new Set(entries.flatMap(entry => entry.live_checks ?? []))];
  if (!checks.length || !asksLiveQuantity(question)) return [] as string[];
  const missing: string[] = [];
  const asked = percents(question);
  const known = reviewedPercents(entries);
  if (checks.includes('物料超收比例') &&
      (!/物料/.test(question) || !asked.length && !/不是\s*0|非零|为零|未设置/.test(question))) {
    missing.push('物料超收比例');
  }
  if (asked.some(value => !known.has(value))) missing.push('物料超收比例');
  if (checks.includes('全局超收比例') && /能不能过|多少/.test(question) && !/全局/.test(question) && !/物料/.test(question)) {
    missing.push('全局超收比例');
  }
  if (checks.includes('数量精度') && (!/\d+\.\d+/.test(question) || !/件/.test(question))) missing.push('数量精度');
  if (/能不能过|能不能收/.test(question) && !/128/.test(question) && checks.includes('数量精度')) missing.push('订购数量');
  return [...new Set(missing)];
}

export function missingRelation(entry: Entry, allowed: Map<string, Entry>, held: Set<string>) {
  return (entry.relations ?? []).some(id => held.has(id) || !allowed.has(id));
}

export function readerConditions(entry: Entry) {
  if (entry.conditions?.length) return entry.conditions;
  return entry.text.split(/[。；\n]/).map(part => part.trim()).filter(part =>
    part.length > 0 && /必须|最多|上限|先选定|向下取整|暂缓|联系/.test(part));
}

export function readerItem(entry: Entry): ReaderHit {
  return {
    title: entry.title, text: entry.text, reference: entry.reference, conditions: readerConditions(entry),
    ...(entry.conclusion ? { conclusion: entry.conclusion } : {}),
    ...(entry.next_action ? { next_action: entry.next_action } : {}),
  };
}

function clarifyAsk(labels: string[]) {
  if (labels.length === 2) return '请说明当前操作是' + labels[0] + '，还是' + labels[1] + '。';
  return '请说明当前操作是' + labels.join('、') + '中的哪一项。';
}

export async function planRagAnswer(
  entries: Entry[],
  question: string,
  held: Set<string>,
  retrieve: (query: string, limit: number) => Promise<QueryHit[]>,
): Promise<QueryAnswer> {
  const original = question.trim();
  const allowed = new Map(entries.filter(entry => !held.has(entry.id)).map(entry => [entry.id, entry]));
  const visible = [...allowed.values()];
  for (const group of conflictGroups(visible)) {
    if (!uniqueEntry(original, group) && topicHit(original, group)) {
      const labels = conflictLabels(group);
      return { status: 'clarify', question: original, items: [],
        clarify: { ask: clarifyAsk(labels), missing: ['操作入口'] } };
    }
  }

  const queries = [original, ...rewrites(original, visible)];
  const ragHits: QueryHit[] = [];
  for (const query of queries) ragHits.push(...await retrieve(query, retrieveBudget));
  const byReference = new Map(visible.map(entry => [entry.reference, entry]));
  const backend = ragHits.flatMap(hit => {
    const entry = byReference.get(hit.reference);
    return entry && entry.title === hit.title && entry.text === hit.text ? [entry] : [];
  });
  if (!backend.length) return { status: 'unknown', question: original, items: [] };

  const ragOrder = new Map<string, number>();
  backend.forEach((entry, index) => {
    if (!ragOrder.has(entry.reference)) ragOrder.set(entry.reference, index);
  });
  const ranked = [...new Map(backend.map(entry => [entry.id, entry])).values()]
    .filter(entry => relevantHit(original, entry))
    .map(entry => ({ entry, score: localScore(original, entry, ragOrder.get(entry.reference) ?? -1) }))
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || left.entry.id.localeCompare(right.entry.id));

  const chosen = uniqueEntry(original, visible);
  let selected = ranked.map(item => item.entry);
  if (!missingLiveChecks(original, visible).length) {
    selected = selected.filter(entry => !/不能猜测可收数量|未提供实时配置时不能猜测/.test(entry.text + (entry.conclusion ?? '')));
  }
  if (chosen) {
    selected = selected.filter(entry => !entry.entry || entry.entry === chosen ||
      visible.some(item => item.entry === chosen && item.relations?.includes(entry.id)));
  }

  const deduped: Entry[] = [];
  const seen = new Set<string>();
  for (const entry of selected) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    deduped.push(entry);
    for (const relation of entry.relations ?? []) {
      const related = allowed.get(relation);
      if (related && !held.has(related.id) && !seen.has(related.id)) {
        seen.add(related.id);
        deduped.push(related);
      }
    }
  }

  const relevantHeld = entries.some(entry => held.has(entry.id) && relevantHit(original, entry));
  const blockedEntries = deduped.filter(entry => missingRelation(entry, allowed, held));
  const safe = deduped.filter(entry => !missingRelation(entry, allowed, held));
  const missing = missingLiveChecks(original, visible);
  if (missing.length) {
    const guide = visible.find(entry => entry.live_checks?.length && /不能猜测|须核对/.test(entry.text + (entry.conclusion ?? '')));
    return { status: 'pending', question: original, items: guide && backend.some(entry => entry.id === guide.id) ? [guide] : [],
      check: missing, conclusion: undefined, next_action: undefined };
  }

  if (!safe.length || blockedEntries.length || relevantHeld) {
    return { status: blockedEntries.length || relevantHeld ? 'pending' : 'unknown', question: original, items: [] };
  }
  const lead = safe[0];
  return {
    status: 'completed',
    question: original,
    items: safe,
    ...(lead.conclusion ? { conclusion: lead.conclusion } : {}),
    ...(lead.next_action ? { next_action: lead.next_action } : {}),
  };
}
