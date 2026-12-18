import type { Evidence } from '../../schema/knowledge-evidence.ts';
import { businessKeyField, claimConclusionField, compareText, sourceSymbolField, type Match, type Projection } from './projection.ts';
import { fullTextCandidates } from './full-text.ts';

const candidateLimit = 30;
const rrfK = 60;
const reverseSourceRank = 8;
export type RetrievalLane = 'name' | 'alias' | 'key' | 'text' | 'source';
type FullText = (tokens: string[]) => string[] | undefined;
type RetrievalOptions = { fullText?: FullText; omitted?: RetrievalLane; historicalLookup?: boolean };

export function retrieve(projection: Projection, query: string, ids: ReadonlySet<string>,
  { fullText, omitted, historicalLookup }: RetrievalOptions = {}): Match[] {
  if (!query) return [...ids].sort(compareText).map(id => ({ id, rank: 5 }));
  const lanes: Record<RetrievalLane, Map<string, number>> = {
    name: new Map(), alias: new Map(), key: new Map(), text: new Map(), source: new Map(),
  };
  const add = (lane: RetrievalLane, id: string, rank: number) => {
    if (!ids.has(id)) return;
    lanes[lane].set(id, Math.min(lanes[lane].get(id) ?? rank, rank));
  };
  const sources = new Map(projection.records.filter(record => record.kind === 'evidence')
    .map(record => [record.id, record as Evidence]));
  for (const field of projection.fields) {
    if (field.rank === 4 || field.rank === claimConclusionField || field.text !== query) continue;
    if (field.rank === 3 || field.rank === sourceSymbolField) {
      const source = sources.get(field.id);
      add('source', field.id, 3);
      for (const id of source?.supports ?? []) add('source', id, reverseSourceRank);
    } else {
      if (field.rank === 2) add('alias', field.id, 2);
      else if (field.rank === businessKeyField) add('key', field.id, 0);
      else add('name', field.id, field.rank);
    }
  }
  if (omitted !== 'text') {
    const fields = projection.fields.filter(field => ids.has(field.id));
    const exact = (['name', 'alias', 'key', 'source'] as const).some(lane => lanes[lane].size > 0);
    for (const id of fullTextCandidates(fields, query, candidateLimit, !historicalLookup && !exact, fullText)) {
      add('text', id, 4);
    }
  }
  const matches = new Map<string, Match & { positions: number[] }>();
  for (const [lane, results] of Object.entries(lanes)) {
    if (lane === omitted) continue;
    const ranked = [...results];
    if (lane !== 'text') ranked.sort(([a, aRank], [b, bRank]) => aRank - bRank || compareText(a, b));
    ranked.slice(0, candidateLimit).forEach(([id, laneRank], position) => {
      const rank = laneRank === reverseSourceRank ? 3 : laneRank;
      const match = matches.get(id) ?? { id, rank, positions: [] };
      match.rank = Math.min(match.rank, rank);
      match.positions.push(position + 1);
      matches.set(id, match);
    });
  }
  return [...matches.values()].map(({ id, rank, positions }) => ({
    id, rank, score: positions.sort((a, b) => a - b).reduce((score, position) => score + 1 / (rrfK + position), 0),
  })).sort((a, b) => b.score - a.score || compareText(a.id, b.id));
}
