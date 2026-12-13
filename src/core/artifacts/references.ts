import { digest, object, type KnowledgeRecord } from '../../schema/knowledge.ts';
import { queryRevisions, type PublishedRevision } from '../knowledge/store.ts';
import { projectKnowledge, traceProjection } from '../query/projection.ts';
import { reconcileSources } from '../query/reconcile.ts';
import { activeAt, compareKnowledgeImpact, impactPath } from '../query/semantic-impact.ts';
import { readRegistry, type Reference } from './store.ts';

export type ReferenceInput = { id: string; page?: number; chapter?: string; scene?: number; knowledge_revision?: number };
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function validReferences(value: unknown): value is ReferenceInput[] {
  return Array.isArray(value) && value.every(item => object(item) &&
    Object.keys(item).every(key => ['id', 'page', 'chapter', 'scene', 'knowledge_revision'].includes(key)) &&
    typeof item.id === 'string' && item.id.trim() && (item.page === undefined || positive(item.page)) &&
    (item.chapter === undefined || typeof item.chapter === 'string' && item.chapter.trim() &&
      item.chapter.length <= 240 && !/[\x00-\x1f\x7f]/.test(item.chapter)) &&
    (item.scene === undefined || positive(item.scene) && item.page === undefined && item.chapter === undefined) &&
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
    const slot = JSON.stringify([input.id, input.page ?? null, input.chapter ?? null, input.scene ?? null]);
    if (seen.has(slot)) throw new Error('同一制品位置的同一业务引用重复');
    seen.add(slot);
    const reference = { id: claim.id, name: claim.name, revision: claim.revision, digest: digest(claim),
      knowledge_revision, ...(input.page === undefined ? {} : { page: input.page }),
      ...(input.chapter === undefined ? {} : { chapter: input.chapter }),
      ...(input.scene === undefined ? {} : { scene: input.scene }) };
    references.push(reference);
    if (input.knowledge_revision === undefined) current.push(reference.digest);
  }
  return { references, current };
}

export async function referencesStillCurrent(root: string, pins: Reference[], current: string[]) {
  if (!current.length) return true;
  const { snapshots } = await queryRevisions(root, false);
  if (!snapshots?.length) return false;
  const recheck = pins.filter(pin => current.includes(pin.digest));
  const { inspect } = await referenceImpact(root, snapshots[0], recheck);
  return !!inspect && recheck.every(pin => !inspect(pin));
}

async function referenceImpact(root: string, current: PublishedRevision, references: Reference[]) {
  const selected = claims(current);
  const priorVersions = new Set(references.map(reference => reference.knowledge_revision));
  priorVersions.delete(Number(current.raw.revision));
  type Path = { path: string[]; reason: string; version: string };
  const semantic = new Map<number, Map<string, Path[]>>();
  const addPath = (paths: Map<string, Path[]>, id: string, detail: Path) => {
    const items = paths.get(id) ?? [];
    if (!items.some(item => digest(item) === digest(detail))) items.push(detail);
    paths.set(id, items);
  };
  if (priorVersions.size) {
    const { snapshots, failure } = await queryRevisions(root, true);
    if (!snapshots) return { failure };
    const currentPins = new Map((current.raw.records as KnowledgeRecord[]).map(record => [record.id, digest(record)]));
    for (const baseline of snapshots) {
      const version = Number(baseline.raw.revision);
      if (!priorVersions.has(version) || version >= Number(current.raw.revision)) continue;
      const paths = new Map<string, Path[]>();
      for (const cause of compareKnowledgeImpact(baseline, current).causes) {
        const version = currentPins.get(cause.changed) ?? current.digest;
        for (const { id, path } of cause.affected) addPath(paths, id, { path, reason: cause.reason, version });
      }
      semantic.set(version, paths);
    }
  }
  const projection = projectKnowledge(current, []);
  const { changes } = await reconcileSources(root, projection.records);
  const at = Date.now();
  const graph = traceProjection({ ...projection, edges: projection.edges.filter(edge => !edge.valid_time || activeAt(edge.valid_time, at)) });
  const sources = new Map<string, Path[]>();
  for (const change of changes) {
    const version = digest([change.code, change.current_sha256 ?? null]);
    for (const { id, path } of impactPath(graph, change.id, change.id)) {
      addPath(sources, id, { path, reason: '业务依据已变化或不可读，须复核', version });
    }
  }
  return { inspect(reference: Reference) {
    const claim = selected.get(reference.id);
    const unchanged = claim && digest(claim) === reference.digest;
    const impact = [...(semantic.get(reference.knowledge_revision)?.get(reference.id) ?? []), ...(sources.get(reference.id) ?? [])];
    if (unchanged && !impact.length) {
      return reference.knowledge_revision === Number(current.raw.revision) || semantic.has(reference.knowledge_revision) ? undefined
        : { ...reference, current_revision: claim.revision, reason: '旧引用的知识基线不可确认，须复核' };
    }
    return { ...reference, current_revision: claim?.revision ?? null, ...(impact.length ? { impact } : {}),
      reason: !claim ? '所引用的业务规则已退出当前知识' : unchanged ? '所引用的结论依赖已变化' : '所引用的业务规则已更新' };
  } };
}

export async function artifactImpact(root: string, snapshot?: PublishedRevision) {
  const { artifacts } = await readRegistry(root);
  const linked = [...artifacts.values()].map(history => history.at(-1)!).filter(item => item.references.length);
  if (!linked.length) return { status: 'completed', reminders: [] };
  if (!snapshot) {
    const { snapshots, failure } = await queryRevisions(root, false);
    if (!snapshots?.length) return failure;
    snapshot = snapshots[0];
  }
  const { inspect, failure } = await referenceImpact(root, snapshot, linked.flatMap(item => item.references));
  if (!inspect) return failure;
  const reminders = linked.flatMap(({ id, path, title, revision, references }) => {
    const causes = references.flatMap(reference => {
      const cause = inspect(reference);
      return cause ? [cause] : [];
    });
    return causes.length ? [{ id, path, title, revision, causes, version: digest([revision, causes]) }] : [];
  });
  return { status: 'completed', reminders };
}
