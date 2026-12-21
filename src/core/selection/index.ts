import { digest as knowledgeDigest, knowledgeInstant, object, validateKnowledge, type Claim, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import { isWorkflowKind } from '../../schema/workflow.ts';
import type { ScopeProgress } from '../knowledge/declarations.ts';
import { readDocuments, type DocumentPin } from '../knowledge/markdown.ts';
import { checkKnowledgeQuality, currentQualityVersion } from '../knowledge/quality.ts';
import { queryRevisions } from '../knowledge/store.ts';
import { describeClaims, sourceLocation } from '../query/answer.ts';
import { projectKnowledge, traceProjection } from '../query/projection.ts';
import { reconcileSources } from '../query/reconcile.ts';
import { exportReader, readImage, readerText, type ReaderImage } from './material.ts';
import { readSelectionGrant, readSelectionJson, selectionRequest, selectInput, type ImagePin } from './request.ts';
import { needsDeliveryDecision, selectionDecisions } from './decision.ts';

const blocked = (code: string) => ({ status: 'blocked', code });
const contains = (period: unknown, at: number) => object(period) && typeof period.from === 'string' &&
  knowledgeInstant(period.from) <= at && (period.to === null || typeof period.to === 'string' && at < knowledgeInstant(period.to));
const internalKinds = new Set(['model', 'evidence', 'authorization', 'operation_event']);
type SelectedItem = {
  target: string; document: string; sha256: string;
  action?: string;
  sources: ReturnType<typeof sourceLocation>[];
  images: { id: string; sha256: string; path: string }[];
};
type Mode = { export: boolean; sections?: boolean; production?: boolean; allowMissingImages?: boolean; rag?: boolean } | { media: string };

export async function runSelection(root: string, mode: Mode) {
  try {
    return await select(root, mode);
  } catch {
    return blocked('SELECTION_UNAVAILABLE');
  }
}

async function select(root: string, mode: Mode) {
  const request = selectionRequest(await readSelectionJson(root, selectInput).catch(() => undefined));
  if (!request) return blocked('INVALID_SELECTION_REQUEST');
  if ('rag' in mode && mode.rag && request.binding.purpose !== 'rag') return blocked('RAG_SELECTION_NOT_AUTHORIZED');
  const authorized = await readSelectionGrant(root, request.binding);
  if (!authorized) return blocked('SELECTION_NOT_AUTHORIZED');
  const { grant, controlled } = authorized;
  const selectionItems = new Map(grant.items.flatMap(item => [item.target, ...item.questions ?? []].map(id => [id, item] as const)));
  const targets = new Set(request.targets.map(id => selectionItems.get(id)?.target ?? id));
  const permissions = new Map(grant.records.map(pin => [pin.id, pin.revision]));
  const history = await queryRevisions(root, true);
  const snapshot = history.snapshots?.find(item => item.raw.revision === request.binding.revision);
  if (!snapshot || snapshot.digest !== grant.digest) return blocked('SELECTION_VERSION_UNAVAILABLE');
  const latest = history.snapshots!.at(-1)!;
  if (!controlled && await needsDeliveryDecision(root, snapshot, latest)) return blocked('SELECTION_NOT_AUTHORIZED');
  const decision = controlled ? await selectionDecisions(root, grant, snapshot, latest) : undefined;
  const { raw, digest } = snapshot;
  const scope = (raw.scopes as ScopeProgress[] | undefined)?.find(item => item.id === request.binding.scope);
  if (!scope) return blocked('SELECTION_SCOPE_UNAVAILABLE');
  const validAt = knowledgeInstant(request.binding.valid_at);
  const knownAt = knowledgeInstant(request.binding.known_at);
  const validation = await validateKnowledge(root, raw, { verifyEvidenceFiles: false });
  if (validation.diagnostics.length) return blocked('SELECTION_VERSION_UNAVAILABLE');
  const projection = projectKnowledge(snapshot, []);
  const graph = traceProjection({ ...projection, edges: projection.edges.filter(edge => !edge.valid_time || contains(edge.valid_time, validAt)) });
  const eligibleClaim = (record: KnowledgeRecord) => contains(record.valid_time, validAt) && contains(record.record_time, knownAt);
  const activeClaims = new Map([...graph.records].filter(([, record]) => record.kind === 'claim' && eligibleClaim(record)));
  const describe = describeClaims(activeClaims, validAt);
  // 检查集覆盖限定条件交叠又不完全相同的收货规则。仅按受影响的结论阻断。
  const quality = await checkKnowledgeQuality(root, raw, 'delivery', { version: currentQualityVersion, evidenceFiles: false });
  if (!('diagnostics' in quality)) return blocked('SELECTION_VERSION_UNAVAILABLE');
  const applicableKeys = new Set([...activeClaims.values()].map(item => item.key));
  const overlapping = new Set(quality.diagnostics.flatMap(({ code, related }) => {
    if (code !== 'RULE_CONFLICT' || !object(related) || !Array.isArray(related.claims) || !object(related.intersection) ||
        !contains(related.intersection.time, validAt)) return [];
    const keys = related.claims.flatMap(item => object(item) && typeof item.id === 'string' ? [item.id] : []);
    return keys.length === 2 && keys.every(key => applicableKeys.has(key)) ? keys : [];
  }));
  const documents = new Map(((raw.documents ?? []) as DocumentPin[]).map(pin => [pin.id, pin]));
  type DependencyPin = { id: string; revision: number; digest: string };
  const declarations = (raw.dependencies ?? []) as { kind: string; owner: DependencyPin; valid_time: unknown;
    target?: DependencyPin; results?: DependencyPin[]; scope_id?: string; completeness?: string; sources?: Record<string, string> }[];
  const matchingPin = (pin: DependencyPin) => {
    const record = graph.records.get(pin.id);
    return record && record.revision === pin.revision && knowledgeDigest(record) === pin.digest;
  };
  const diagnostics: { target?: string; code: string; location?: string }[] = [];
  const recordDiagnostic = (entry: typeof diagnostics[number]) => {
    if (!decision) diagnostics.push(entry);
    else if (entry.code === 'IMAGE_UNAVAILABLE') diagnostics.push({ code: entry.code });
    else if (!diagnostics.some(item => item.code === 'CONTENT_UNAVAILABLE')) diagnostics.push({ code: 'CONTENT_UNAVAILABLE' });
  };
  const items: SelectedItem[] = [];
  const decisionSeals: string[] = [];
  const materials: string[] = [];
  const ragItems: { target: string; text: string }[] = [];
  const sections: { text: string; images: { path: string; sourcePath: string }[] }[] = [];
  const useSections = 'sections' in mode && mode.sections;
  const modeAllowsMissingImages = 'allowMissingImages' in mode && mode.allowMissingImages;
  const referenceTexts: string[] = [];
  const images = new Map<string, ReaderImage>();
  const approved = (record: KnowledgeRecord) => permissions.get(record.id) === record.revision;
  const modelNamespaces = new Set<string>();
  const imageCache = new Map<string, Promise<ReaderImage | undefined>>();
  for (const target of targets) {
    const item = selectionItems.get(target);
    const record = graph.records.get(target);
    if (!item || !record || !approved(record) || internalKinds.has(record.kind)) {
      recordDiagnostic({ code: 'CONTENT_UNAVAILABLE' });
      continue;
    }
    const decisionSeal = await decision?.decision(item);
    if (decision && !decisionSeal) {
      recordDiagnostic({ code: 'CONTENT_UNAVAILABLE' });
      continue;
    }
    const dependencyRecords = [record, ...graph.walk(target, 'upstream').map(item => graph.records.get(item.id)!)];
    const sources = new Map<string, Evidence>();
    const models = new Set<string>();
    let dependencyBlocked = false;
    for (const dependency of dependencyRecords) {
      if (dependency.kind === 'model') {
        if (typeof dependency.domain === 'string') models.add(dependency.domain);
        continue;
      }
      if (!approved(dependency)) dependencyBlocked = true;
      if (isWorkflowKind(dependency.kind)) models.add('workflow');
      if (dependency.kind === 'evidence') {
        const evidence = dependency as Evidence;
        if (knowledgeInstant(evidence.collected_at) > knownAt ||
            !Object.hasOwn(scope.sources, evidence.source_id) || scope.sources[evidence.source_id] !== evidence.source_version) dependencyBlocked = true;
        sources.set(evidence.id, evidence);
      }
      if (dependency.kind !== 'claim') continue;
      const claim = dependency as Claim;
      const trace = validation.evidenceTraces.get(claim.id);
      if (claim.perspective !== 'required' || !eligibleClaim(claim) || !graph.records.has(claim.subject) || !trace?.links.some(link =>
        link.relation === 'supports' && link.perspective === 'required') ||
        trace.links.some(link => link.relation === 'refutes') || overlapping.has(claim.key) ||
        describe(claim).conflicting_claims?.some(other => activeClaims.get(other.id)?.perspective !== 'observed')) dependencyBlocked = true;
      for (const namespace of Object.keys(claim.model_versions)) models.add(namespace);
    }
    const dependencyIds = new Set(dependencyRecords.map(item => item.id));
    for (const edge of declarations) {
      if (!dependencyIds.has(edge.owner.id) || !contains(edge.valid_time, validAt)) continue;
      if (!matchingPin(edge.owner)) dependencyBlocked = true;
      if (edge.kind === 'direct' && (!edge.target || !matchingPin(edge.target))) dependencyBlocked = true;
      if (edge.kind === 'collection' && (edge.scope_id !== scope.id || edge.completeness !== 'complete' ||
          edge.results?.some(pin => !matchingPin(pin)) ||
          Object.entries(edge.sources ?? {}).some(([id, version]) => !Object.hasOwn(scope.sources, id) || scope.sources[id] !== version))) {
        dependencyBlocked = true;
      }
    }
    if (dependencyBlocked) {
      recordDiagnostic({ target, code: 'DEPENDENCY_UNAVAILABLE' });
      continue;
    }
    const current = await reconcileSources(root, [...sources.values()], scope.sources);
    if (current.changes.length) {
      for (const change of current.changes) recordDiagnostic({ target, code: change.code, location: change.path + '#' + change.locator });
      continue;
    }
    const pin = documents.get(item.document);
    const selected = pin?.markdown_digest === item.sha256 ? await readDocuments(root, [pin]).catch(() => []) : [];
    // Markdown 制作需要在已授权正文中识别作者块。一般选集仍只返回普通文本。
    const text = selected[0] && (useSections && !modeAllowsMissingImages ? selected[0].markdown : readerText(selected[0].markdown));
    if (!text) {
      recordDiagnostic({ target, code: 'READER_TEXT_UNAVAILABLE', location: item.document });
      continue;
    }
    const read = (pin: ImagePin) => {
      let pending = imageCache.get(pin.id);
      if (!pending) { pending = readImage(root, pin); imageCache.set(pin.id, pending); }
      return pending;
    };
    const attached = await Promise.all(item.images.map(async pin => ({ pin, image: await read(pin) })));
    const attachments = attached.flatMap(({ pin, image }) => {
      if (image) return [{ pin, image }];
      recordDiagnostic({
        target, code: 'IMAGE_UNAVAILABLE', location: item.document + '/images/' + pin.id,
      });
      return [];
    });
    if (attachments.length !== attached.length && !modeAllowsMissingImages) continue;
    if ('rag' in mode && mode.rag) {
      if (attachments.length) {
        recordDiagnostic({ target, code: 'RAG_TEXT_ONLY' });
        continue;
      }
      ragItems.push({ target, text });
    }
    if (decisionSeal) decisionSeals.push(decisionSeal);
    if (useSections) sections.push({ text, images: attachments.map(({ image, pin }) => ({ path: image.path, sourcePath: pin.path })) });
    if (!useSections || modeAllowsMissingImages) materials.push([text, ...attachments.map(({ image }) => image.label + '（' + image.path + '）')].join('\n'));
    if ('production' in mode && mode.production && record.kind === 'claim') referenceTexts.push(text);
    for (const { pin, image } of attachments) images.set(pin.id, image);
    for (const namespace of models) modelNamespaces.add(namespace);
    const subject = record.kind === 'claim' ? graph.records.get((record as Claim).subject) : record;
    const action = subject?.kind === 'action' && approved(subject) ? subject.id : undefined;
    items.push({ target, document: item.document, sha256: item.sha256, ...(action && { action }), sources: [...sources.values()].map(sourceLocation),
      images: attachments.map(({ pin, image }) => ({ id: pin.id, sha256: pin.sha256, path: image.path })) });
  }
  const grantAfter = await readSelectionGrant(root, request.binding);
  if (!grantAfter || knowledgeDigest(grantAfter) !== knowledgeDigest(authorized)) return blocked('SELECTION_NOT_AUTHORIZED');
  if (decision && (!await decision.stillAuthorized() ||
      (await queryRevisions(root, false)).snapshots?.[0].digest !== latest.digest)) return blocked('SELECTION_UNAVAILABLE');
  if ('media' in mode) {
    const image = images.get(mode.media);
    return image ? { status: 'completed', image } : blocked('MEDIA_UNAVAILABLE');
  }
  if (!items.length) return { ...blocked('SELECTION_EMPTY'), diagnostics };
  const text = materials.join('\n\n') + '\n';
  const readerImages = [...new Map([...images.values()].map(image => [image.path, image])).values()];
  const modelPins = raw.models as { core: unknown; workflow?: unknown; domains: { namespace: string }[] };
  const models = { core: modelPins.core, ...(modelPins.workflow && modelNamespaces.has('workflow') ? { workflow: modelPins.workflow } : {}),
    domains: modelPins.domains.filter(item => modelNamespaces.has(item.namespace)) };
  const reader = mode.export ? { reader_directory: await exportReader(root, text, readerImages) } :
    { reader: { text, images: readerImages, ...(mode.sections ? { sections } : {}) } };
  return { status: diagnostics.length ? 'partial' : 'completed', ...reader,
    ...(mode.rag ? { ragItems, ragProject: raw.project_id } : {}),
    ...(mode.production ? { referenceTexts } : {}),
    ...('production' in mode ? { authorizationSeal: knowledgeDigest(authorized) } : {}),
    internal: { ...request.binding, digest, inventory_revision: scope.inventory_revision, models, items, diagnostics,
      ...('production' in mode && decisionSeals.length ? { decision_seal: knowledgeDigest(decisionSeals) } : {}) } };
}
