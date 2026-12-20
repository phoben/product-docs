import { digest, object } from '../../schema/knowledge.ts';
import { readKnowledge } from '../knowledge/store.ts';
import { blocked, exportRag, prepareRelease } from './distribution.ts';
import { currentPointerPath, publishRag, ragStatus } from './ragflow.ts';
import { distributionPaused, readProjectJson, setDistributionPaused, writeProjectJson } from './distribution-state.ts';
import { readOptional } from '../knowledge/transaction.ts';

const impactFile = '.product-docs/rag-impact.json';
const configFile = '.product-docs/rag-distribution.json';

type Destination = { project: string; endpoint: string; dataset: string; knowledge_digest: string; items: { target: string }[]; withdrawn: string[] };
type FormalRelease = {
  version: 1; project: string; endpoint: string; dataset: string; scope: string; role: string;
  knowledge_revision: number; knowledge_digest: string; manifest_digest: string; seal: string;
  directory: string; released_at: string; receipt?: string;
};
type ImpactRecord = {
  version: 1; recorded_at: string; session_id?: string; event?: string;
  knowledge_revision: number | null; knowledge_digest: string | null;
  distributed_revision: number | null; affected: { target: string; reason: string }[];
  distributed: false;
};

const destKey = (endpoint: string, dataset: string) => digest([endpoint, dataset]).slice(0, 24);
const releasePath = (endpoint: string, dataset: string) =>
  '.product-docs/exports/rag-formal-' + destKey(endpoint, dataset) + '.json';
const reportPath = (endpoint: string, dataset: string) =>
  '.product-docs/exports/rag-report-' + destKey(endpoint, dataset) + '.json';

async function readDestination(root: string): Promise<Destination | undefined> {
  try {
    const raw = await readProjectJson(root, configFile);
    if (!object(raw) || typeof raw.project !== 'string' || typeof raw.endpoint !== 'string' ||
        typeof raw.dataset !== 'string' || typeof raw.knowledge_digest !== 'string' || !Array.isArray(raw.items)) return;
    const withdrawn = Array.isArray(raw.withdrawn) ? raw.withdrawn.filter((item): item is string => typeof item === 'string') : [];
    const items = raw.items.flatMap(item => object(item) && typeof item.target === 'string' ? [{ target: item.target }] : []);
    return { project: raw.project, endpoint: raw.endpoint, dataset: raw.dataset, knowledge_digest: raw.knowledge_digest, items, withdrawn };
  } catch {
    return undefined;
  }
}

async function readFormal(root: string, destination: Destination): Promise<FormalRelease | undefined> {
  const value = await readProjectJson(root, releasePath(destination.endpoint, destination.dataset));
  if (!object(value) || value.version !== 1 || value.endpoint !== destination.endpoint || value.dataset !== destination.dataset ||
      typeof value.manifest_digest !== 'string' || typeof value.directory !== 'string' ||
      typeof value.knowledge_digest !== 'string' || !Number.isSafeInteger(value.knowledge_revision)) return;
  return value as FormalRelease;
}

async function currentKnowledge(root: string) {
  const current = await readKnowledge(root);
  if (!object(current) || current.status !== 'completed' || !('digest' in current) || !('revision' in current) ||
      typeof current.digest !== 'string' || !Number.isSafeInteger(current.revision)) return undefined;
  return { digest: current.digest, revision: current.revision as number };
}

export async function recordRagImpact(root: string, event?: { session_id?: string; kind?: string }) {
  const destination = await readDestination(root);
  if (!destination) return { status: 'ignored' as const, reason: 'RAG_DISTRIBUTION_ABSENT' };
  const knowledge = await currentKnowledge(root);
  const formal = await readFormal(root, destination);
  const affected = destination.items.map(item => ({
    target: item.target,
    reason: !formal ? '尚未正式发布'
      : knowledge && knowledge.digest !== formal.knowledge_digest ? '正式知识修订已变化，待批准发布'
      : destination.knowledge_digest !== formal.knowledge_digest ? '分发授权摘要已变化，待正式发布'
      : '会话结束时复核分发范围',
  }));
  const record: ImpactRecord = {
    version: 1, recorded_at: new Date().toISOString(),
    ...(event?.session_id ? { session_id: event.session_id } : {}),
    ...(event?.kind ? { event: event.kind } : {}),
    knowledge_revision: knowledge?.revision ?? null,
    knowledge_digest: knowledge?.digest ?? null,
    distributed_revision: formal?.knowledge_revision ?? null,
    affected, distributed: false,
  };
  await writeProjectJson(root, impactFile, record);
  return { status: 'completed' as const, distributed: false, affected: affected.length, record };
}

function countsFromTargets(targets: { id: string; send?: string; index?: string; retrieve?: string }[], withdrawn: number) {
  const adopted = targets.filter(item => item.send !== 'withdrawn' && item.send !== 'paused').length;
  const indexed = targets.filter(item => item.index === 'confirmed' && item.send !== 'withdrawn').length;
  const queryable = targets.filter(item => item.retrieve === 'confirmed').length;
  const pending = targets.filter(item => item.send !== 'withdrawn' && item.retrieve !== 'confirmed' && item.index !== 'removed').length;
  return { adopted, indexed, queryable, withdrawn, pending };
}

export async function reconcileRag(root: string, published?: Record<string, unknown>) {
  const started = Date.now();
  const destination = await readDestination(root);
  if (!destination) return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
  const preview = await prepareRelease(root);
  const scope = preview.status === 'ready' ? preview.manifest.scope : null;
  const role = preview.status === 'ready' ? preview.manifest.role : null;
  const knowledgeRevision = preview.status === 'ready' ? preview.manifest.knowledge_revision : null;
  if (preview.status !== 'ready') {
    return {
      status: 'blocked' as const, code: preview.code, confirmed: false, scope, role,
      adopted: 0, indexed: 0, queryable: 0, withdrawn: 0, pending: 0, elapsed_ms: Date.now() - started,
      gaps: [{ reason: '无法确认当前授权范围，不扩大结果' }],
      recovery: { reason: preview.code, action: '重新核对正式知识和分发授权后再发布' },
    };
  }
  const withdrawn = preview.manifest.withdrawn.length;
  const adopted = preview.entries.length;
  let confirmed = false;
  let indexed = 0;
  let queryable = 0;
  let pending = adopted;
  const gaps: { id?: string; reason: string }[] = [];
  let recovery: { reason: string; action: string } | null = null;
  const targets = Array.isArray(published?.targets) ? published!.targets as { id: string; send?: string; index?: string; retrieve?: string }[] : [];
  if (published && (published.status === 'completed' || published.status === 'partial' || published.status === 'pending')) {
    const counted = countsFromTargets(targets, withdrawn);
    indexed = counted.indexed;
    queryable = published.status === 'pending' ? 0 : counted.queryable;
    pending = published.status === 'pending' ? Math.max(counted.pending, adopted - counted.queryable) : counted.pending;
    confirmed = published.status !== 'pending' && queryable === adopted;
    if (!confirmed) {
      gaps.push({ reason: '索引或检索尚未全部确认，不把待核条目计为可查询' });
      recovery = { reason: String(published.code ?? published.status), action: '按同一发布清单重跑 rag recover 或 rag release' };
    }
  } else {
    try {
      const pointerText = await readOptional(root, currentPointerPath({ endpoint: destination.endpoint, dataset: destination.dataset }));
      if (!pointerText) {
        gaps.push({ reason: '尚无已确认的当前发布指针' });
        recovery = { reason: 'RAG_RELEASE_REQUIRED', action: '完成正式发布后再对账' };
      } else {
        const pointer: unknown = JSON.parse(pointerText);
        if (!object(pointer) || !Array.isArray(pointer.items)) throw new Error('当前发布指针不可用');
        const counted = countsFromTargets(pointer.items as { id: string; send?: string; index?: string; retrieve?: string }[], withdrawn);
        indexed = counted.indexed;
        queryable = counted.queryable;
        pending = counted.pending;
        confirmed = queryable === adopted && indexed === adopted;
        if (!confirmed) {
          queryable = 0;
          gaps.push({ reason: '无法确认索引或有效范围，不扩大可查询结果' });
          recovery = { reason: 'RAGFLOW_NOT_CONFIRMED', action: '按同一发布清单恢复后再对账' };
        }
      }
    } catch {
      confirmed = false;
      indexed = 0;
      queryable = 0;
      pending = adopted;
      gaps.push({ reason: '无法确认索引或有效范围，不扩大可查询结果' });
      recovery = { reason: 'RAGFLOW_NOT_CONFIRMED', action: '恢复本机检索服务后按同一清单对账' };
    }
  }
  if (preview.manifest.partial) gaps.push({ reason: '当前导出存在缺口，未返回条目保持待核' });
  const elapsed = typeof published?.started_at === 'string' ? Date.now() - Date.parse(published.started_at) : Date.now() - started;
  const report = {
    status: confirmed ? (preview.manifest.partial ? 'partial' as const : 'completed' as const) : 'pending' as const,
    confirmed, project: destination.project, scope: preview.manifest.scope, role: preview.manifest.role,
    product_version: preview.manifest.product_version, knowledge_revision: knowledgeRevision,
    adopted, indexed: confirmed ? indexed : Math.min(indexed, adopted), queryable: confirmed ? queryable : 0,
    withdrawn, pending: confirmed ? pending : Math.max(pending, adopted),
    elapsed_ms: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : Date.now() - started,
    gaps, recovery, paused: await distributionPaused(root),
  };
  await writeProjectJson(root, reportPath(destination.endpoint, destination.dataset), { ...report, recorded_at: new Date().toISOString() });
  return report;
}

async function rememberFormal(root: string, destination: Destination, preview: Extract<Awaited<ReturnType<typeof prepareRelease>>, { status: 'ready' }>,
  published: Record<string, unknown>, directory: string) {
  const record: FormalRelease = {
    version: 1, project: destination.project, endpoint: destination.endpoint, dataset: destination.dataset,
    scope: preview.manifest.scope, role: preview.manifest.role, knowledge_revision: preview.manifest.knowledge_revision,
    knowledge_digest: destination.knowledge_digest, manifest_digest: digest(preview.manifest), seal: preview.seal,
    directory, released_at: new Date().toISOString(),
    ...(typeof published.receipt === 'string' ? { receipt: published.receipt } : {}),
  };
  await writeProjectJson(root, releasePath(destination.endpoint, destination.dataset), record);
}

export async function releaseRag(root: string) {
  if (await distributionPaused(root)) return blocked('RAG_DISTRIBUTION_PAUSED');
  const destination = await readDestination(root);
  if (!destination) return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
  const knowledge = await currentKnowledge(root);
  if (!knowledge || knowledge.digest !== destination.knowledge_digest) return blocked('RAG_KNOWLEDGE_NOT_APPROVED');
  const preview = await prepareRelease(root);
  if (preview.status !== 'ready') return preview;
  const exported = await exportRag(root);
  if (exported.status !== 'completed' && exported.status !== 'partial') return exported;
  const published = await publishRag(root) as Record<string, unknown>;
  if (published.status === 'blocked') return published;
  await rememberFormal(root, destination, preview, published, exported.directory);
  const report = await reconcileRag(root, published);
  return { ...published, report };
}

export async function recoverRagRelease(root: string) {
  if (await distributionPaused(root)) return blocked('RAG_DISTRIBUTION_PAUSED');
  const destination = await readDestination(root);
  if (!destination) return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
  const formal = await readFormal(root, destination);
  if (!formal) return blocked('RAG_RELEASE_REQUIRED');
  const preview = await prepareRelease(root);
  if (preview.status !== 'ready') return preview;
  if (digest(preview.manifest) !== formal.manifest_digest || preview.seal !== formal.seal) {
    return blocked('RAG_RELEASE_MANIFEST_CHANGED');
  }
  const published = await publishRag(root) as Record<string, unknown>;
  if (published.status === 'blocked') return published;
  const report = await reconcileRag(root, published);
  return { ...published, recovered: true, report };
}

export async function pauseRagDistribution(root: string) {
  await setDistributionPaused(root, true);
  return { status: 'completed' as const, paused: true };
}

export async function resumeRagDistribution(root: string) {
  const preview = await prepareRelease(root);
  if (preview.status !== 'ready') return preview;
  await setDistributionPaused(root, false);
  return { status: 'completed' as const, paused: false };
}

export async function ragReleaseStatus(root: string) {
  const base = await ragStatus(root);
  if (base.status !== 'completed') {
    const report = await reconcileRag(root);
    return { ...base, report: { ...report, queryable: 0, confirmed: false } };
  }
  const report = await reconcileRag(root);
  return { ...base, report };
}
