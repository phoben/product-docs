import { digest, object, type KnowledgeRecord } from '../../schema/knowledge.ts';
import { queryRevisions, type PublishedRevision } from '../knowledge/store.ts';
import { readRegistry, type Reference } from './store.ts';

export type ReferenceInput = { id: string; page?: number; knowledge_revision?: number };
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function validReferences(value: unknown): value is ReferenceInput[] {
  return Array.isArray(value) && value.every(item => object(item) &&
    Object.keys(item).every(key => ['id', 'page', 'knowledge_revision'].includes(key)) &&
    typeof item.id === 'string' && item.id.trim() && (item.page === undefined || positive(item.page)) &&
    (item.knowledge_revision === undefined || positive(item.knowledge_revision)));
}

function claims(snapshot: PublishedRevision) {
  return new Map((snapshot.raw.records as KnowledgeRecord[])
    .filter(item => item.kind === 'claim' && item.lifecycle === 'active').map(item => [item.id, item]));
}

export async function pinReferences(root: string, inputs: ReferenceInput[]) {
  if (!inputs.length) return { references: [], current: [] };
  const { snapshots } = await queryRevisions(root, inputs.some(item => item.knowledge_revision !== undefined));
  if (!snapshots?.length) throw new Error('无法读取已采纳知识，请核对后再登记业务引用');
  const versions = new Map(snapshots.map(snapshot => [snapshot.raw.revision as number, claims(snapshot)]));
  const latest = snapshots.at(-1)!.raw.revision as number;
  const references: Reference[] = [];
  const current: string[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const knowledge_revision = input.knowledge_revision ?? latest;
    const claim = versions.get(knowledge_revision)?.get(input.id);
    if (!claim) throw new Error('指定知识修订中没有可引用的结论：' + input.id);
    const slot = JSON.stringify([input.id, input.page ?? null]);
    if (seen.has(slot)) throw new Error('同一制品位置的同一业务引用重复');
    seen.add(slot);
    const reference = { id: claim.id, name: claim.name, revision: claim.revision, digest: digest(claim),
      knowledge_revision, ...(input.page === undefined ? {} : { page: input.page }) };
    references.push(reference);
    if (input.knowledge_revision === undefined) current.push(reference.digest);
  }
  return { references, current };
}

export async function referencesStillCurrent(root: string, pins: Reference[], current: string[]) {
  if (!current.length) return true;
  const { snapshots } = await queryRevisions(root, false);
  if (!snapshots?.length) return false;
  const selected = claims(snapshots[0]);
  return pins.every(pin => !current.includes(pin.digest) || digest(selected.get(pin.id) ?? null) === pin.digest);
}

export async function artifactImpact(root: string) {
  const { artifacts } = await readRegistry(root);
  const linked = [...artifacts.values()].map(history => history.at(-1)!).filter(item => item.references.length);
  if (!linked.length) return { status: 'completed', reminders: [] };
  const { snapshots, failure } = await queryRevisions(root, false);
  if (!snapshots?.length) return failure;
  const selected = claims(snapshots[0]);
  const reminders = linked.flatMap(({ id, path, title, revision, references }) => {
    const causes = references.flatMap(reference => {
      const current = selected.get(reference.id);
      if (current && digest(current) === reference.digest) return [];
      return [{ ...reference, current_revision: current?.revision ?? null,
        reason: current ? '所引用的业务规则已更新' : '所引用的业务规则已退出当前知识' }];
    });
    return causes.length ? [{ id, path, title, revision, causes }] : [];
  });
  return { status: 'completed', reminders };
}
