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

function topicHit(question: string, group: Entry[]) {
  return group.some(entry => terms(question).some(term => haystack(entry).includes(term))) ||
    /上架|确认|签发|派/.test(question);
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
  if (/被占|占用/.test(question) && /被占|占用/.test(haystack(entry))) score += 4;
  if (/预占/.test(question) && /预占/.test(haystack(entry))) score += 4;
  if (/只读|写入权限|看进度/.test(question) && entry.permission === 'read') score += 6;
  for (const term of terms(question)) {
    if (entry.title.includes(term) || entry.entry?.includes(term) || entry.aliases?.some(alias => alias.includes(term))) score += 2;
    else if (haystack(entry).includes(term)) score += 1;
    else if ([...term].length >= 4) {
      for (let index = 0; index < term.length - 1; index++) {
        const gram = term.slice(index, index + 2);
        if (!stopwords.has(gram) && haystack(entry).includes(gram)) score += 1;
      }
    }
  }
  return score > 0 && ragRank >= 0 ? score + Math.max(0, 5 - ragRank) : score;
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

function hasLiveConfig(question: string) {
  return /物料超收|全局|%|比例为零|不是\s*0|非零/.test(question);
}

function missingRelation(entry: Entry, allowed: Map<string, Entry>, held: Set<string>) {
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
      return { status: 'clarify', question: original, items: [],
        clarify: { ask: '请说明当前操作是整单确认，还是按收货明细签发。', missing: ['操作入口'] } };
    }
  }

  const queries = [original, ...rewrites(original, visible)];
  const ragHits: QueryHit[] = [];
  for (const query of queries) ragHits.push(...await retrieve(query, retrieveBudget));
  const ragOrder = new Map<string, number>();
  ragHits.forEach((hit, index) => {
    if (!ragOrder.has(hit.reference)) ragOrder.set(hit.reference, index);
  });

  const ranked = visible
    .map(entry => ({ entry, score: localScore(original, entry, ragOrder.get(entry.reference) ?? -1) }))
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || left.entry.id.localeCompare(right.entry.id));

  const chosen = uniqueEntry(original, visible);
  let selected = ranked.map(item => item.entry);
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
      if (related && !seen.has(related.id)) {
        seen.add(related.id);
        deduped.push(related);
      }
    }
  }

  const withheldHit = ragHits.some(hit => {
    const entry = entries.find(item => item.reference === hit.reference);
    return Boolean(entry && held.has(entry.id));
  });
  const blocked = withheldHit || deduped.some(entry => missingRelation(entry, allowed, held));

  if (asksLiveQuantity(original) && !hasLiveConfig(original)) {
    const checks = [...new Set(visible.flatMap(entry => entry.live_checks ?? []))];
    if (checks.length) {
      const guide = visible.find(entry => entry.live_checks?.length && /不能猜测|须核对/.test(entry.text + (entry.conclusion ?? '')))
        ?? visible.find(entry => entry.live_checks?.length);
      return { status: 'pending', question: original, items: guide ? [guide] : [], check: checks,
        conclusion: '未提供实时配置，不能猜测可收数量。', next_action: '先核对' + checks.join('、') + '。' };
    }
  }

  if (!deduped.length) {
    return { status: blocked ? 'pending' : 'unknown', question: original, items: [] };
  }
  const lead = deduped[0];
  return {
    status: blocked ? 'pending' : 'completed',
    question: original,
    items: blocked ? deduped.filter(entry => !missingRelation(entry, allowed, held) || allowed.has(entry.id)) : deduped,
    ...(lead.conclusion ? { conclusion: lead.conclusion } : {}),
    ...(lead.next_action ? { next_action: lead.next_action } : {}),
  };
}
