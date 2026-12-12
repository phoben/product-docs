import { readdir } from 'node:fs/promises';
import { digest, object } from '../../schema/knowledge.ts';
import { readOptional, writeJsonOnce } from '../knowledge/transaction.ts';
import { canonicalProjectPath } from '../paths.ts';

export type Reference = { id: string; page?: number; chapter?: string; scene?: number; name: string; revision: number; digest: string; knowledge_revision: number };
export type FilePin = { path: string; sha256: string };
export type Proposal = FilePin & {
  title: string;
  references: Reference[];
  current_references: string[];
  artifact_id?: string;
  expected_revision: number;
  independent: boolean;
};
export type Revision = Omit<Proposal, 'current_references' | 'expected_revision' | 'artifact_id' | 'independent'> & {
  id: string;
  revision: number;
  authorization: 'explicit' | 'project_auto' | 'existing';
  authorized_ids: string[];
  quality: 'unknown';
  verification: 'unknown';
  registered_at: string;
};
export type Refusal = FilePin & { artifact_id?: string };
export type Item = { key: string; title: string; status: 'ask' | 'manual' | 'preview' | 'refused' |
  'registered' | 'existing' | 'rejected' | 'skipped' | 'stale'; proposal?: Proposal; receipt?: Revision };
export type Batch = { id: string; request_digest: string; items: Item[] };
type Change = { batch: Batch; revisions: Revision[]; refused: Refusal[]; cleared: Refusal[] };
type Event = Change & { version: 1; previous: string | null };
const directory = '.product-docs/artifacts';
const eventPath = (sequence: number) => directory + '/' + String(sequence).padStart(12, '0') + '.json';

export async function readRegistry(root: string) {
  const batches = new Map<string, Batch>();
  const artifacts = new Map<string, Revision[]>();
  const refusals = new Map<string, Refusal>();
  const names = await readdir(await canonicalProjectPath(root, directory)).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  const events = names.filter(name => /^\d{12}\.json$/.test(name)).sort();
  let previous: string | null = null;
  for (const [index, name] of events.entries()) {
    const path = eventPath(index + 1);
    if (!path.endsWith('/' + name)) throw new Error('制品登记历史缺少事务，停止写入');
    const envelope: unknown = JSON.parse((await readOptional(root, path))!);
    if (!object(envelope) || !object(envelope.event) || envelope.event.version !== 1 ||
        envelope.event.previous !== previous || envelope.digest !== digest(envelope.event)) throw new Error('制品登记历史摘要不符，停止写入');
    const event = envelope.event as unknown as Event;
    batches.set(event.batch.id, event.batch);
    for (const revision of event.revisions) {
      const history = artifacts.get(revision.id) ?? [];
      history.push(revision);
      artifacts.set(revision.id, history);
    }
    for (const refusal of event.cleared) refusals.delete(digest(refusal));
    for (const refusal of event.refused) refusals.set(digest(refusal), refusal);
    previous = envelope.digest as string;
  }
  return { batches, artifacts, refusals, previous, sequence: events.length };
}

export type Registry = Awaited<ReturnType<typeof readRegistry>>;

// 每次用同一个顺序文件名竞争提交。落盘前中断只留下临时文件，落盘后重试可读回收据。
export async function changeRegistry<T>(root: string, apply: (state: Registry) => Promise<{ result: T; change?: Change }>) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const state = await readRegistry(root);
    const { result, change } = await apply(state);
    if (!change) return result;
    const event: Event = { version: 1, previous: state.previous, ...change };
    if (await writeJsonOnce(root, eventPath(state.sequence + 1), { event, digest: digest(event) })) return result;
  }
  throw new Error('制品登记并发繁忙，请按原批次读取收据后重试');
}
