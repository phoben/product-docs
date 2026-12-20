import { digest, object } from '../../schema/knowledge.ts';
import { readKnowledge } from '../knowledge/store.ts';
import { blocked, exportRag, prepareRelease } from './distribution.ts';
import { inspectCurrentRelease, publishRag, ragStatus } from './ragflow.ts';
import { distributionPaused, readProjectJson, setDistributionPaused, writeProjectJson } from './distribution-state.ts';
import { ragPolicyConfigured, readRagReaderPolicy } from './reader-policy.ts';
import { canonicalProjectPath } from '../paths.ts';

const impactFile = '.product-docs/rag-impact.json';
const configFile = '.product-docs/rag-distribution.json';

type Destination = { project: string; endpoint: string; dataset: string; knowledge_digest: string; items: { target: string }[]; withdrawn: string[] };
type FormalRelease = {
  version: 1; phase: 'intended' | 'confirmed'; project: string; endpoint: string; dataset: string; scope: string; role: string;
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
  try {
    const value = await readProjectJson(root, releasePath(destination.endpoint, destination.dataset));
    if (!object(value) || value.version !== 1 || value.endpoint !== destination.endpoint || value.dataset !== destination.dataset ||
        value.project !== destination.project || typeof value.manifest_digest !== 'string' || typeof value.directory !== 'string' ||
        typeof value.knowledge_digest !== 'string' || typeof value.seal !== 'string' ||
        !Number.isSafeInteger(value.knowledge_revision)) return;
    const phase = value.phase === 'intended' || value.phase === 'confirmed' ? value.phase : 'confirmed';
    return { ...value, phase } as FormalRelease;
  } catch {
    return undefined;
  }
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

export async function reconcileRag(root: string, published?: Record<string, unknown>) {
  const started = Date.now();
  const destination = await readDestination(root);
  if (!destination) return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
  const preview = await prepareRelease(root);
  if (preview.status !== 'ready') {
    return {
      status: 'blocked' as const, code: preview.code, confirmed: false, scope: null, role: null,
      adopted: 0, indexed: 0, queryable: 0, withdrawn: 0, pending: 0, elapsed_ms: Date.now() - started,
      gaps: [{ reason: '无法确认当前授权范围，不扩大结果' }],
      recovery: { reason: preview.code, action: '重新核对正式知识和分发授权后再发布' },
    };
  }
  const adopted = preview.entries.length;
  const plannedWithdrawn = preview.manifest.withdrawn.length;
  const formal = await readFormal(root, destination);
  const gaps: { id?: string; reason: string }[] = [];
  let recovery: { reason: string; action: string } | null = null;
  const fail = (reason: string, action: string, code: string) => {
    gaps.push({ reason });
    recovery = { reason: code, action };
    return {
      status: 'pending' as const, confirmed: false, project: destination.project, scope: preview.manifest.scope,
      role: preview.manifest.role, product_version: preview.manifest.product_version,
      knowledge_revision: preview.manifest.knowledge_revision, adopted, indexed: 0, queryable: 0,
      withdrawn: 0, pending: adopted + plannedWithdrawn, elapsed_ms: Date.now() - started,
      gaps, recovery, paused: false,
    };
  };

  if (!formal || formal.seal !== preview.seal || formal.manifest_digest !== digest(preview.manifest) ||
      formal.knowledge_revision !== preview.manifest.knowledge_revision || formal.knowledge_digest !== destination.knowledge_digest) {
    const report = fail('当前对账范围与正式发布意图不一致，不把旧版结果标成新版可查',
      '完成当前清单的正式发布或按原意图恢复后再对账', formal ? 'RAG_RELEASE_MANIFEST_CHANGED' : 'RAG_RELEASE_REQUIRED');
    report.paused = await distributionPaused(root);
    await writeProjectJson(root, reportPath(destination.endpoint, destination.dataset), { ...report, recorded_at: new Date().toISOString() });
    return report;
  }

  if (ragPolicyConfigured()) {
    try {
      const policy = await readRagReaderPolicy(await canonicalProjectPath(root, formal.directory));
      if (policy.project !== preview.manifest.project || policy.scope !== preview.manifest.scope ||
          policy.role !== preview.manifest.role || policy.knowledge_revision !== preview.manifest.knowledge_revision) {
        const report = fail('当前读者授权与正式发布范围不一致，不扩大可查询结果',
          '按当前授权重新核对后再对账', 'RAG_QUERY_UNAUTHORIZED');
        report.paused = await distributionPaused(root);
        await writeProjectJson(root, reportPath(destination.endpoint, destination.dataset), { ...report, recorded_at: new Date().toISOString() });
        return report;
      }
    } catch {
      const report = fail('当前授权无法确认，不扩大可查询结果', '恢复读者授权后再对账', 'RAG_QUERY_UNAUTHORIZED');
      report.paused = await distributionPaused(root);
      await writeProjectJson(root, reportPath(destination.endpoint, destination.dataset), { ...report, recorded_at: new Date().toISOString() });
      return report;
    }
  }

  const inspected = await inspectCurrentRelease(root);
  if (inspected.status !== 'completed' || inspected.seal !== preview.seal ||
      inspected.manifest_digest !== digest(preview.manifest) || inspected.project !== destination.project ||
      inspected.dataset !== destination.dataset || inspected.knowledge_revision !== preview.manifest.knowledge_revision) {
    const code = inspected.status !== 'completed' ? inspected.code : 'RAGFLOW_RECEIPT_MISMATCH';
    const report = fail('无法确认当前回执、索引或检索与正式发布一致，不扩大可查询结果',
      '按同一正式发布清单执行 rag recover 后再对账', code);
    report.paused = await distributionPaused(root);
    await writeProjectJson(root, reportPath(destination.endpoint, destination.dataset), { ...report, recorded_at: new Date().toISOString() });
    return report;
  }

  const indexed = inspected.items.filter(item => item.index === 'confirmed').length;
  const queryable = inspected.items.filter(item => item.retrieve === 'confirmed').length;
  const withdrawn = inspected.withdrawnConfirmed.length;
  const pending = inspected.items.filter(item => item.retrieve !== 'confirmed').length + inspected.withdrawnPending.length;
  const confirmed = queryable === adopted && indexed === adopted && withdrawn === plannedWithdrawn && pending === 0;
  if (!confirmed) {
    gaps.push({ reason: '索引、检索或撤回尚未全部确认，不把待核条目计为可查询或已撤回' });
    recovery = { reason: String(published?.code ?? 'RAGFLOW_NOT_CONFIRMED'), action: '按同一发布清单重跑 rag recover 或 rag release' };
  }
  if (preview.manifest.partial) gaps.push({ reason: '当前导出存在缺口，未返回条目保持待核' });
  const report = {
    status: confirmed ? (preview.manifest.partial ? 'partial' as const : 'completed' as const) : 'pending' as const,
    confirmed, project: destination.project, scope: preview.manifest.scope, role: preview.manifest.role,
    product_version: preview.manifest.product_version, knowledge_revision: preview.manifest.knowledge_revision,
    adopted, indexed, queryable: confirmed ? queryable : 0, withdrawn, pending: confirmed ? pending : Math.max(pending, adopted),
    elapsed_ms: Date.now() - started, gaps, recovery, paused: await distributionPaused(root),
  };
  await writeProjectJson(root, reportPath(destination.endpoint, destination.dataset), { ...report, recorded_at: new Date().toISOString() });
  return report;
}

async function rememberFormal(root: string, destination: Destination, preview: Extract<Awaited<ReturnType<typeof prepareRelease>>, { status: 'ready' }>,
  directory: string, phase: FormalRelease['phase'], published?: Record<string, unknown>) {
  const previous = await readFormal(root, destination);
  if (previous && previous.knowledge_revision > preview.manifest.knowledge_revision) {
    return blocked('RAG_RELEASE_MANIFEST_CHANGED');
  }
  const record: FormalRelease = {
    version: 1, phase, project: destination.project, endpoint: destination.endpoint, dataset: destination.dataset,
    scope: preview.manifest.scope, role: preview.manifest.role, knowledge_revision: preview.manifest.knowledge_revision,
    knowledge_digest: destination.knowledge_digest, manifest_digest: digest(preview.manifest), seal: preview.seal,
    directory, released_at: previous?.released_at ?? new Date().toISOString(),
    ...(typeof published?.receipt === 'string' ? { receipt: published.receipt } : previous?.receipt ? { receipt: previous.receipt } : {}),
  };
  await writeProjectJson(root, releasePath(destination.endpoint, destination.dataset), record);
  return record;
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
  const intended = await rememberFormal(root, destination, preview, exported.directory, 'intended');
  if ('status' in intended && intended.status === 'blocked') return intended;
  const published = await publishRag(root, { seal: preview.seal, manifest_digest: digest(preview.manifest) }) as Record<string, unknown>;
  if (published.status === 'blocked') return published;
  if (published.status === 'completed' || published.status === 'partial') {
    await rememberFormal(root, destination, preview, exported.directory, 'confirmed', published);
  }
  const report = await reconcileRag(root, published);
  return { ...published, report };
}

export async function recoverRagRelease(root: string) {
  if (await distributionPaused(root)) return blocked('RAG_DISTRIBUTION_PAUSED');
  const destination = await readDestination(root);
  if (!destination) return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
  const knowledge = await currentKnowledge(root);
  if (!knowledge || knowledge.digest !== destination.knowledge_digest) return blocked('RAG_KNOWLEDGE_NOT_APPROVED');
  const formal = await readFormal(root, destination);
  if (!formal) return blocked('RAG_RELEASE_REQUIRED');
  const preview = await prepareRelease(root);
  if (preview.status !== 'ready') return preview;
  if (digest(preview.manifest) !== formal.manifest_digest || preview.seal !== formal.seal) {
    return blocked('RAG_RELEASE_MANIFEST_CHANGED');
  }
  const published = await publishRag(root, { seal: formal.seal, manifest_digest: formal.manifest_digest }) as Record<string, unknown>;
  if (published.status === 'blocked') return published;
  if (published.status === 'completed' || published.status === 'partial') {
    await rememberFormal(root, destination, preview, formal.directory, 'confirmed', published);
  }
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
    return { ...base, report: { ...'code' in report ? report : report, queryable: 0, confirmed: false } };
  }
  const report = await reconcileRag(root);
  if (base.access !== 'authorized' && ragPolicyConfigured()) {
    return { ...base, report: { ...report, queryable: 0, confirmed: false,
      recovery: { reason: 'RAG_QUERY_UNAUTHORIZED', action: '按当前读者授权重新核对后再对账' } } };
  }
  return { ...base, report };
}
