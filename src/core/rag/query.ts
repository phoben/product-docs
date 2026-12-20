import { appliesMatch, unmatchedApplies, type Entry } from './distribution.ts';

export type QueryHit = { title: string; text: string; reference: string };
export type ReaderHit = {
  title: string; text: string; reference: string; conditions: string[];
  conclusion?: string; next_action?: string;
};
export type ExcludedExample = { reference: string; unmatched_conditions: string[] };
export type QueryAnswer = {
  status: 'completed' | 'unknown' | 'pending' | 'clarify';
  question: string;
  items: Entry[];
  clarify?: { ask: string; missing: string[] };
  check?: string[];
  conclusion?: string;
  next_action?: string;
  excluded_examples?: ExcludedExample[];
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
    ...(entry.questions ?? []), ...(entry.aliases ?? []), ...(entry.conditions ?? []),
    ...(entry.live_checks ?? []), ...(entry.applies ?? [])]
    .filter(Boolean).join('\n');
}

function entryNameCovered(question: string, name: string) {
  if (question.includes(name)) return true;
  if (name.length >= 4 && name.length % 2 === 0) {
    const parts = Array.from({ length: name.length / 2 }, (_, index) => name.slice(index * 2, index * 2 + 2));
    return parts.every(part => part.length === 2 && question.includes(part));
  }
  return false;
}

function asksAfterAction(question: string) {
  return /以后|之后|完了|结束后|完成后|做完|发完/.test(question);
}

function asksIssuedCargoStatus(question: string) {
  const issued = asksAfterAction(question) ||
    /已经.{0,8}(派|发出|签发|下发)|((派|签发).{0,6}(出去了|发出了|派完|发完))|任务已经(派|发|签发)/.test(question);
  const cargo = /(货|实物).{0,16}(上架|落位|架子|放到|在哪)|(是不是|有没有|了吗|了没).{0,10}(上架|落位|放到)/.test(question);
  return issued && cargo;
}

function reviewedStatusEntry(entries: Entry[]) {
  const matched = entries.filter(entry =>
    /待领取|尚未落位|现场落位/.test([entry.text, entry.conclusion, entry.next_action].filter(Boolean).join('\n')));
  return matched.length === 1 ? matched[0] : undefined;
}

function compactText(value: string) {
  return value.replace(/[^\p{L}\p{N}]+/gu, '');
}

function labelGrams(label: string, size: number) {
  const compact = compactText(label);
  const found = new Set<string>();
  for (let index = 0; index <= compact.length - size; index++) found.add(compact.slice(index, index + size));
  return found;
}

function uniqueLabelGrams(label: string, entry: Entry, group: Entry[], size: number) {
  const mine = labelGrams(label, size);
  const others = new Set(group.filter(item => item.id !== entry.id)
    .flatMap(item => [item.entry, ...(item.aliases ?? [])].filter((value): value is string => Boolean(value))
      .flatMap(item => [...labelGrams(item, size)])));
  return [...mine].filter(gram => !others.has(gram));
}

function aliasCovered(question: string, alias: string, entry: Entry, group: Entry[]) {
  if (!alias) return false;
  if (question.includes(alias) || entryNameCovered(question, alias)) return true;
  const compactQuestion = compactText(question);
  const compactAlias = compactText(alias);
  const uniqueFour = uniqueLabelGrams(alias, entry, group, 4).filter(gram => compactQuestion.includes(gram));
  if (uniqueFour.length >= 2) return true;
  const uniqueTwo = new Set(uniqueLabelGrams(alias, entry, group, 2).filter(gram => compactQuestion.includes(gram)));
  const covered = new Set<number>();
  for (let index = 0; index <= compactAlias.length - 2; index++) {
    if (!uniqueTwo.has(compactAlias.slice(index, index + 2))) continue;
    covered.add(index);
    covered.add(index + 1);
  }
  return covered.size >= 4 && covered.size / compactAlias.length >= 0.5;
}

function mentionedEntries(question: string, entries: Entry[]) {
  const names = new Set<string>();
  for (const entry of entries) {
    const labels = [entry.entry, ...(entry.aliases ?? [])].filter((value): value is string => Boolean(value));
    if (labels.some(label => question.includes(label) || aliasCovered(question, label, entry, entries)) ||
        (entry.entry && entryNameCovered(question, entry.entry))) {
      names.add(entry.entry ?? labels[0]);
    }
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

function discussesCapability(question: string) {
  return /是否|能否|可否|允许|成立|能不能|可不可以|为什么不能|行不行/.test(question);
}

function readOnlyCapability(question: string) {
  return /只读|只能查阅|只能查看|只能打开|只能看|只有.{0,12}(查阅|查看|打开|浏览|权限)|仅(能|可).{0,8}(查阅|查看|打开|浏览)|只具备.{0,10}(浏览|查阅|查看|权限)/.test(question);
}

function readPermissionHit(question: string, entry: Entry, others: Entry[] = []) {
  if (entry.permission !== 'read') return false;
  const labels = [entry.title, ...(entry.questions ?? []), ...(entry.aliases ?? [])]
    .filter((value): value is string => Boolean(value));
  if (labels.some(label => question.includes(label))) return true;
  if ((/权限/.test(question) || readOnlyCapability(question)) &&
      [entry.title, entry.conclusion, ...(entry.conditions ?? [])].some(value => /权限|只读/.test(value ?? ''))) {
    return true;
  }
  const compact = compactText(question);
  const otherText = others.filter(item => item.id !== entry.id).map(item =>
    [item.entry, item.title, ...(item.aliases ?? [])].filter(Boolean).join('\n')).join('\n');
  const unique = [...(entry.aliases ?? []), entry.title].filter((value): value is string => Boolean(value))
    .flatMap(label => [...labelGrams(label, 4)])
    .filter(gram => compact.includes(gram) && !otherText.includes(gram));
  return unique.length >= 1 && (discussesCapability(question) || /权限|只读/.test(question) || readOnlyCapability(question));
}

function uniqueReadPermission(question: string, entries: Entry[]) {
  const matched = entries.filter(entry => readPermissionHit(question, entry, entries));
  return matched.length === 1 ? matched[0] : undefined;
}

function asksWriteAuthorization(question: string) {
  return /能不能|能否|为什么不能|可不可以|可否|写入|提交|执行/.test(question) || discussesCapability(question);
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

function hasCandidateQuantity(question: string) {
  return /\d+(?:\.\d+)?\s*件/.test(question);
}

function asksGeneralRule(question: string) {
  return !hasCandidateQuantity(question) &&
    /哪个|哪一个|哪条|什么时候|何时|优先|先看|默认|为空|未设置|没有配置|未配置/.test(question);
}

function asksExecutableQuantity(question: string) {
  if (asksLiveQuantity(question)) return true;
  if (asksGeneralRule(question) || !hasCandidateQuantity(question)) return false;
  return /判断|核对|是否|超出|上限|允许|范围|能不能|能否|可不可以|可否|行不行|入账|入库|记账|过账|通过|收/.test(question);
}

function percents(text: string) {
  return text.match(/\d+(?:\.\d+)?%/g) ?? [];
}

function gatedEntries(entries: Entry[]) {
  return entries.filter(entry => entry.applies?.length);
}

function missingLiveChecks(question: string, entries: Entry[]) {
  const gated = gatedEntries(entries);
  if (!gated.length || !asksExecutableQuantity(question)) return [] as string[];
  if (gated.some(entry => appliesMatch(question, entry))) return [] as string[];
  return [...new Set(gated.flatMap(entry => entry.live_checks?.length ? entry.live_checks : ['适用条件']))];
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

const excludedExampleLimit = 2;

export function excludedExamples(
  question: string,
  backend: Entry[],
  allowed: Map<string, Entry>,
  held: Set<string>,
): ExcludedExample[] {
  if (!asksExecutableQuantity(question) || !backend.length) return [];
  const found: ExcludedExample[] = [];
  const seen = new Set<string>();
  for (const entry of backend) {
    if (found.length >= excludedExampleLimit) break;
    if (seen.has(entry.id) || held.has(entry.id) || !allowed.has(entry.id)) continue;
    if (!entry.applies?.length || appliesMatch(question, entry) || missingRelation(entry, allowed, held)) continue;
    const unmatched = unmatchedApplies(question, entry);
    if (!unmatched.length) continue;
    seen.add(entry.id);
    found.push({ reference: entry.reference, unmatched_conditions: unmatched });
  }
  return found;
}

function withExcluded(answer: QueryAnswer, excluded: ExcludedExample[]): QueryAnswer {
  return excluded.length ? { ...answer, excluded_examples: excluded } : answer;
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

  const queries = [original, ...rewrites(original, visible)];
  const ragHits: QueryHit[] = [];
  for (const query of queries) ragHits.push(...await retrieve(query, retrieveBudget));
  const byReference = new Map(visible.map(entry => [entry.reference, entry]));
  const backend = ragHits.flatMap(hit => {
    const entry = byReference.get(hit.reference);
    return entry && entry.title === hit.title && entry.text === hit.text ? [entry] : [];
  });
  if (!backend.length) return { status: 'unknown', question: original, items: [] };
  const excluded = excludedExamples(original, backend, allowed, held);

  const candidates = [...new Map(backend.map(entry => [entry.id, entry])).values()];
  const clarifyConflict = () => {
    const group = conflictGroups(visible).find(item => topicHit(original, item) ||
      item.some(entry => candidates.some(candidate => candidate.id === entry.id)));
    if (!group) return undefined;
    const labels = conflictLabels(group);
    return { status: 'clarify' as const, question: original, items: [] as Entry[],
      clarify: { ask: clarifyAsk(labels), missing: ['操作入口'] } };
  };

  const readOnly = uniqueReadPermission(original, visible);
  const permissionAsk = Boolean(readOnly && asksWriteAuthorization(original) &&
    candidates.some(entry => entry.id === readOnly.id));
  const statusAsk = asksIssuedCargoStatus(original);
  const statusEntry = statusAsk ? reviewedStatusEntry(visible) : undefined;
  let chosen = uniqueEntry(original, visible);
  if (permissionAsk && readOnly) {
    if (!candidates.some(entry => entry.id === readOnly.id)) {
      return withExcluded(clarifyConflict() ?? { status: 'unknown', question: original, items: [] }, excluded);
    }
  } else if (statusAsk && statusEntry) {
    if (!candidates.some(entry => entry.id === statusEntry.id)) {
      return withExcluded(clarifyConflict() ?? { status: 'unknown', question: original, items: [] }, excluded);
    }
    chosen = statusEntry.entry ?? chosen;
  } else {
    for (const group of conflictGroups(visible)) {
      const unique = uniqueEntry(original, group);
      if (!unique && topicHit(original, group)) {
        const labels = conflictLabels(group);
        return withExcluded({ status: 'clarify', question: original, items: [],
          clarify: { ask: clarifyAsk(labels), missing: ['操作入口'] } }, excluded);
      }
      if (unique && !candidates.some(entry => entry.entry === unique)) {
        const labels = conflictLabels(group);
        return withExcluded({ status: 'clarify', question: original, items: [],
          clarify: { ask: clarifyAsk(labels), missing: ['操作入口'] } }, excluded);
      }
      if (unique) chosen = unique;
    }
  }

  const ragOrder = new Map<string, number>();
  backend.forEach((entry, index) => {
    if (!ragOrder.has(entry.reference)) ragOrder.set(entry.reference, index);
  });
  const ranked = candidates
    .filter(entry => relevantHit(original, entry) || (permissionAsk && entry.id === readOnly?.id) ||
      (statusAsk && entry.id === statusEntry?.id))
    .map(entry => ({ entry, score: localScore(original, entry, ragOrder.get(entry.reference) ?? -1) }))
    .filter(item => item.score > 0 || (permissionAsk && item.entry.id === readOnly?.id) ||
      (statusAsk && item.entry.id === statusEntry?.id))
    .sort((left, right) => right.score - left.score || left.entry.id.localeCompare(right.entry.id));

  let selected = ranked.map(item => item.entry).filter(entry => appliesMatch(original, entry));
  if (permissionAsk && readOnly) {
    selected = [readOnly, ...selected.filter(entry => entry.id !== readOnly.id && entry.permission !== 'read')];
  } else if (statusAsk && statusEntry) {
    selected = [statusEntry, ...selected.filter(entry => entry.id !== statusEntry.id &&
      (!entry.entry || entry.entry === statusEntry.entry))];
  }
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
      if (related && !held.has(related.id) && !seen.has(related.id) && appliesMatch(original, related)) {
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
    const general = ranked.map(item => item.entry).filter(entry =>
      appliesMatch(original, entry) && !entry.applies?.length &&
      !/不能猜测可收数量|未提供实时配置时不能猜测/.test(entry.text + (entry.conclusion ?? '')));
    const items: Entry[] = [];
    const seenPending = new Set<string>();
    for (const entry of [...(guide && backend.some(item => item.id === guide.id) ? [guide] : []), ...general]) {
      if (seenPending.has(entry.id)) continue;
      seenPending.add(entry.id);
      items.push(entry);
    }
    return withExcluded({ status: 'pending', question: original, items, check: missing, conclusion: undefined, next_action: undefined }, excluded);
  }

  if (!safe.length || blockedEntries.length || relevantHeld) {
    return withExcluded({ status: blockedEntries.length || relevantHeld ? 'pending' : 'unknown', question: original, items: [] }, excluded);
  }
  const lead = safe[0];
  return withExcluded({
    status: 'completed',
    question: original,
    items: safe,
    ...(lead.conclusion ? { conclusion: lead.conclusion } : {}),
    ...(lead.next_action ? { next_action: lead.next_action } : {}),
  }, excluded);
}
