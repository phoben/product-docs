import { createHash, randomUUID } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { readOptional, validSubmissionId } from '../knowledge/transaction.ts';
import { changeRegistry, readRegistry, type Batch, type FilePin, type Item, type Proposal, type Refusal, type Registry, type Revision } from './store.ts';
import { pinReferences, referencesStillCurrent, validReferences, type ReferenceInput } from './references.ts';

type Candidate = { key: string; title: string; path: string; stage: 'formal' | 'preview'; register?: boolean;
  artifact_id?: string; independent?: boolean; expected_revision?: number; references?: ReferenceInput[] };
type Preference = 'ask' | 'auto' | 'manual';
type Decision = 'approve' | 'reject' | 'skip';

async function preference(root: string): Promise<Preference> {
  const text = await readOptional(root, 'product-docs.config.json');
  const config: unknown = text === undefined ? {} : JSON.parse(text);
  if (!object(config)) throw new Error('项目配置无效');
  const value = config.artifact_registration === undefined ? 'ask' : config.artifact_registration;
  if (value !== 'ask' && value !== 'auto' && value !== 'manual') throw new Error('制品登记偏好须为 ask、auto 或 manual');
  return value;
}

async function pinFile(root: string, path: string): Promise<FilePin> {
  if (isAbsolute(path) || /[:\x00-\x1f]/.test(path)) throw new Error('制品位置须为项目相对文件路径');
  const base = await canonicalProjectPath(root, '.');
  const file = await canonicalProjectPath(base, path);
  const location = relative(base, file).split(sep).join('/');
  if (!location || /^(?:\.product-docs|\.git)(?:\/|$)/i.test(location)) throw new Error('制品位置不能使用项目内部记录');
  if (!(await lstat(file)).isFile()) throw new Error('制品位置须为普通文件');
  const handle = await open(file, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error('制品位置须为普通文件');
    const hash = createHash('sha256');
    for await (const block of handle.createReadStream({ autoClose: false })) hash.update(block);
    const after = await lstat(file, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || before.size !== after.size) {
      throw new Error('制品在读取期间发生变化，请核对后重试');
    }
    return { path: location, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

function candidates(raw: unknown): Candidate[] {
  if (!object(raw) || !Array.isArray(raw.items) || !raw.items.length || Object.keys(raw).some(key => key !== 'items')) {
    throw new Error('制品批次需要非空 items 列表');
  }
  const keys = new Set<string>();
  return raw.items.map(value => {
    if (!object(value) || Object.keys(value).some(key => !['key', 'title', 'path', 'stage', 'register', 'artifact_id', 'independent', 'expected_revision', 'references'].includes(key)) ||
        !validSubmissionId(value.key) || keys.has(value.key) || typeof value.title !== 'string' || !value.title.trim() ||
        typeof value.path !== 'string' || !value.path.trim() || value.stage !== 'formal' && value.stage !== 'preview' ||
        value.register !== undefined && typeof value.register !== 'boolean' ||
        value.independent !== undefined && typeof value.independent !== 'boolean' ||
        value.expected_revision !== undefined && (!isArtifactId(value.artifact_id) || typeof value.expected_revision !== 'number' ||
          !Number.isSafeInteger(value.expected_revision) || value.expected_revision < 1) ||
        value.references !== undefined && !validReferences(value.references) ||
        value.artifact_id !== undefined && (!isArtifactId(value.artifact_id) || value.independent)) throw new Error('制品条目字段无效或编号重复');
    keys.add(value.key);
    return value as Candidate;
  });
}

const matches = (file: FilePin, other: FilePin) => file.path === other.path || file.sha256 === other.sha256;
const latest = (state: Registry) => [...state.artifacts.values()].map(history => history.at(-1)!);
const isArtifactId = (id: unknown): id is string =>
  typeof id === 'string' && /^artifact_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);

function findArtifact(state: Registry, file: FilePin, selection: { artifact_id?: string; independent?: boolean }) {
  const records = latest(state);
  const location = records.find(item => item.path === file.path);
  if (selection.independent) {
    if (location) throw new Error('该位置已有登记，独立作品须使用另一位置');
    return;
  }
  if (selection.artifact_id) {
    const chosen = state.artifacts.get(selection.artifact_id)?.at(-1);
    if (!chosen || location && location.id !== chosen.id) throw new Error('作品编号与当前登记位置冲突，请核对身份');
    return chosen;
  }
  if (location) return location;
  const matched = records.filter(item => item.sha256 === file.sha256);
  if (matched.length > 1) throw new Error('同摘要对应多份制品，请指定作品编号');
  return matched[0];
}

function register(proposal: Proposal, previous: Revision | undefined, authorization: Revision['authorization']): Revision {
  const { title, path, sha256, references } = proposal;
  const authorized_ids = [...new Set([...(previous?.authorized_ids ?? []), ...references.map(item => item.id)])].sort();
  return { id: previous?.id ?? `artifact_${randomUUID()}`, revision: (previous?.revision ?? 0) + 1,
    title, path, sha256, references, authorization, authorized_ids, quality: 'unknown', verification: 'unknown', registered_at: new Date().toISOString() };
}

function sameRevision(current: Revision, proposal: Proposal) {
  if (current.path !== proposal.path || current.sha256 !== proposal.sha256 || current.title !== proposal.title) return false;
  const pins = (references: Proposal['references']) => references.map(item => JSON.stringify([item.id, item.page, item.chapter, item.scene, item.digest])).sort();
  return digest(pins(current.references)) === digest(pins(proposal.references));
}

function reply(batch: Batch, ask = false) {
  const result = { status: 'completed', batch_id: batch.id, items: batch.items };
  const pending = ask ? batch.items.filter(item => item.status === 'ask') : [];
  if (!pending.length) return { ...result, question: null };
  const linked = pending.filter(item => item.proposal?.references.length);
  const message = ['登记后可以查找文件。项目会保存文件位置、版本摘要和已有的业务引用。'];
  if (linked.length) {
    const titles = linked.map(item => '《' + item.title + '》').join('、');
    message.push(titles + '关联的规则变化时会提醒复核。');
  }
  if (linked.length < pending.length) message.push('没有业务引用的作品不会触发规则变更提醒。');
  message.push('原文件仍由你管理。');
  return { ...result, question: { items: pending.map(item => item.key), message: message.join('') } };
}

async function plan(root: string, id: string) {
  const text = await readOptional(root, `.product-docs/inputs/artifacts/${id}.json`);
  if (text === undefined) throw new Error('请先准备当前批次的 .product-docs/inputs/artifacts/<批次>.json');
  const input = candidates(JSON.parse(text));
  const request_digest = digest(input);
  return changeRegistry(root, async state => {
    const saved = state.batches.get(id);
    if (saved) {
      if (saved.request_digest !== request_digest) throw new Error('批次已固定，请使用新批次核对变动');
      return { result: reply(saved) };
    }
    const mode = await preference(root);
    const batch: Batch = { id, request_digest, items: [] };
    const change = { batch, revisions: [] as Revision[], refused: [], cleared: [] as Refusal[] };
    const files: Array<FilePin & { id?: string; independent?: boolean }> = [];
    for (const candidate of input) {
      const { key, title } = candidate;
      if (candidate.stage === 'preview') {
        batch.items.push({ key, title, status: 'preview' });
        continue;
      }
      const file = await pinFile(root, candidate.path);
      const previous = findArtifact(state, file, candidate);
      if (candidate.expected_revision !== undefined && previous?.revision !== candidate.expected_revision) {
        throw new Error('作品已有较新登记，请核对最新版本后另开批次');
      }
      if (files.some(item => item.path === file.path || previous && item.id === previous.id ||
          !item.independent && !candidate.independent && item.sha256 === file.sha256)) throw new Error('同批作品重复，请合并条目');
      files.push({ ...file, id: previous?.id, independent: candidate.independent });
      const refused = [...state.refusals.values()].filter(item => matches(item, file) || previous && item.artifact_id === previous.id);
      const { references, current } = candidate.references !== undefined ? await pinReferences(root, candidate.references)
        : { references: previous?.sha256 === file.sha256 ? previous.references : [], current: [] };
      const covered = previous && references.every(item => previous.authorized_ids.includes(item.id));
      const proposal: Proposal = { ...file, title, references, current_references: current, independent: candidate.independent === true,
        ...(previous ? { artifact_id: previous.id } : {}), expected_revision: previous?.revision ?? 0 };
      let item: Item;
      if (refused.length && !candidate.register) item = { key, title, status: 'refused' };
      else if (previous && sameRevision(previous, proposal)) {
        item = { key, title, status: 'existing', receipt: previous };
        if (candidate.register) change.cleared.push(...refused);
      } else if (candidate.register || mode === 'auto' || covered && mode !== 'manual') {
        const receipt = register(proposal, previous, candidate.register ? 'explicit' : covered ? 'existing' : 'project_auto');
        change.revisions.push(receipt);
        change.cleared.push(...refused);
        item = { key, title, status: 'registered', receipt };
      } else item = { key, title, status: mode, ...(mode === 'ask' ? { proposal } : {}) };
      batch.items.push(item);
    }
    return { change, result: reply(batch, true) };
  });
}

async function decide(root: string, id: string, decision: Decision, keys: string[]) {
  return changeRegistry(root, async state => {
    const saved = state.batches.get(id);
    if (!saved) throw new Error('找不到制品批次，先执行 artifact plan');
    const batch = structuredClone(saved);
    const change = { batch, revisions: [] as Revision[], refused: [] as Refusal[], cleared: [] as Refusal[] };
    let changed = false;
    for (const key of keys) {
      const item = batch.items.find(item => item.key === key);
      if (!item) throw new Error('批次中没有指定的作品');
      if (item.status !== 'ask' || !item.proposal) continue;
      changed = true;
      const proposal = item.proposal;
      delete item.proposal;
      if (decision === 'skip') {
        item.status = 'skipped';
      } else if (decision === 'reject') {
        const { path, sha256, artifact_id } = proposal;
        change.refused.push({ path, sha256, ...(artifact_id ? { artifact_id } : {}) });
        item.status = 'rejected';
      } else {
        const file = await pinFile(root, proposal.path).catch(() => undefined);
        if (!file || file.sha256 !== proposal.sha256 || file.path !== proposal.path ||
            !await referencesStillCurrent(root, proposal.references, proposal.current_references)) {
          item.status = 'stale';
          continue;
        }
        let previous: Revision | undefined;
        try { previous = findArtifact(state, file, proposal); }
        catch {
          item.status = 'stale';
          continue;
        }
        if (previous && sameRevision(previous, proposal)) {
          item.receipt = previous;
          item.status = 'existing';
        } else if ((previous?.revision ?? 0) !== proposal.expected_revision || previous?.id !== proposal.artifact_id) {
          item.status = 'stale';
        } else {
          item.receipt = register(proposal, previous, 'explicit');
          change.revisions.push(item.receipt);
          item.status = 'registered';
        }
        if (item.receipt) change.cleared.push(...[...state.refusals.values()].filter(refusal =>
          matches(refusal, proposal) || refusal.artifact_id === item.receipt!.id));
      }
    }
    return { ...(changed ? { change } : {}), result: reply(batch) };
  });
}

export async function artifactCommand(root: string, args: string[]) {
  const [command, id, decision, ...keys] = args;
  if (command === 'plan' && args.length === 2 && validSubmissionId(id)) return plan(root, id);
  if (command === 'decide' && validSubmissionId(id) && (decision === 'approve' || decision === 'reject' || decision === 'skip') &&
      keys.length && keys.every(validSubmissionId) && new Set(keys).size === keys.length) return decide(root, id, decision, keys);
  if (command === 'list' && args.length === 1) return { status: 'completed', artifacts: latest(await readRegistry(root)) };
  if (command === 'history' && args.length === 2 && isArtifactId(id)) {
    const revisions = (await readRegistry(root)).artifacts.get(id);
    if (!revisions) throw new Error('找不到指定制品登记');
    return { status: 'completed', revisions };
  }
  if (command === 'read' && args.length === 2 && validSubmissionId(id)) {
    const batch = (await readRegistry(root)).batches.get(id);
    if (!batch) throw new Error('找不到指定制品批次');
    return reply(batch);
  }
  throw new Error('请使用 artifact plan、decide、read、list 或 history，详见 --help');
}
