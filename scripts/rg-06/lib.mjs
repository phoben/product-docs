import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../..', import.meta.url));
export const catalogPath = join(root, 'fixtures/rg-06/catalog.json');
export const freezePath = join(root, 'fixtures/rg-06/freeze.json');
export const retrieveBudget = {
  page_size: 5,
  vector_similarity_weight: 0.4,
  keyword: true,
  include_knowledge_compilation: false,
};
export const baseline = 'd62d37c87ff7162af45c4c1c09fae831b78aba7c';
export const freezeDigest = '7d2055f1f3bdadd8b5e54be120dc5ed447d90f173fce732721daf1ab6a8fcfc7';

export const sha = value => createHash('sha256').update(value).digest('hex');
export const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
export const writeJson = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};
export const catalog = () => readJson(catalogPath);
export const normalize = text => text.replace(/\s+/g, '');
const hex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function overlap(left, right) {
  const seen = new Set(right.map(normalize));
  return left.filter(item => seen.has(normalize(item)));
}

export function publicQuestions(data = catalog()) {
  return data.public_regression.map(item => item.question);
}

export function indexQuestions(data = catalog()) {
  return [...data.index_questions.warehouse, ...data.index_questions.erpnext];
}

export function outsideRoot(file) {
  const target = resolve(file);
  const fromRoot = relative(resolve(root), target);
  return fromRoot === '..' || fromRoot.startsWith('..\\') || fromRoot.startsWith('../') || isAbsolute(fromRoot);
}

export function loadHoldout(file = process.env.RG06_HOLDOUT_FILE) {
  if (!file) return undefined;
  if (!isAbsolute(file) || !outsideRoot(file) || !existsSync(file)) {
    throw new Error('RG06_HOLDOUT_FILE 须为项目外绝对路径');
  }
  const raw = readJson(file);
  if (!raw || !Array.isArray(raw.holdout) || raw.holdout.length !== 13) {
    throw new Error('留出题文件须为 {holdout:[原题对象]} 且保持 13 题');
  }
  for (const item of raw.holdout) {
    if (!item?.id || !item.role || !item.kind || !item.scene || typeof item.question !== 'string' || !item.question.trim()) {
      throw new Error('留出题对象缺少编号、岗位、场景或问法');
    }
  }
  return raw.holdout;
}

export function holdoutQuestions(holdout = loadHoldout()) {
  return (holdout ?? []).map(item => item.question);
}

export function freezeRecord(holdout) {
  if (!holdout) throw new Error('重算冻结摘要须提供项目外留出题');
  const questions = holdout.map(item => ({
    id: item.id, role: item.role, kind: item.kind, scene: item.scene,
    question_sha256: sha(item.question),
  }));
  return {
    version: 1,
    baseline,
    frozen_at: 'unknown',
    holdout_count: questions.length,
    questions,
    digest: sha(JSON.stringify(questions)),
  };
}

export function readFreeze(file = process.env.RG06_FREEZE_FILE) {
  if (file && (!isAbsolute(file) || !outsideRoot(file))) throw new Error('复验冻结文件须为项目外绝对路径');
  const frozen = readJson(file || freezePath);
  if (frozen?.version !== 1 || frozen.baseline !== baseline || !Array.isArray(frozen.questions)
      || frozen.holdout_count !== 13 || frozen.questions.length !== frozen.holdout_count
      || frozen.digest !== sha(JSON.stringify(frozen.questions)) || (!file && frozen.digest !== freezeDigest)) {
    throw new Error('冻结记录结构或摘要不一致');
  }
  return frozen;
}

export function assertFreezeMatch(holdout, frozen = readFreeze()) {
  const record = freezeRecord(holdout);
  if (record.digest !== frozen.digest) {
    throw new Error('留出题摘要与固定冻结摘要不一致');
  }
  if (record.questions.length !== frozen.questions.length) throw new Error('留出题数量已变化');
  for (const [index, item] of record.questions.entries()) {
    const expected = frozen.questions[index];
    if (item.id !== expected.id || item.question_sha256 !== expected.question_sha256
        || item.role !== expected.role || item.kind !== expected.kind || item.scene !== expected.scene) {
      throw new Error('留出题编号或逐题摘要与 freeze.json 不一致');
    }
  }
  return record;
}

export function readIndexDigest(file = join(root, 'build/rg-06/index-summary.json')) {
  if (!existsSync(file)) return undefined;
  return sha(readFileSync(file));
}

export function validateSeal(seal, frozen = readFreeze(), indexDigest = readIndexDigest()) {
  if (!seal || seal.version !== 1 || seal.status !== 'sealed') throw new Error('独立评审封存结构无效');
  if (seal.baseline !== baseline || seal.baseline !== frozen.baseline) throw new Error('封存业务基线不一致');
  if (seal.freeze_digest !== frozen.digest) throw new Error('封存问题摘要不一致');
  if (!Array.isArray(seal.question_digests) || seal.question_digests.length !== frozen.questions.length
      || seal.question_digests.some((item, index) => item !== frozen.questions[index].question_sha256)) {
    throw new Error('封存逐题摘要不一致');
  }
  if (typeof seal.reviewer !== 'string' || !seal.reviewer.trim()) throw new Error('封存缺少独立评审身份');
  if (typeof seal.sealed_at !== 'string' || !seal.sealed_at.trim() || seal.sealed_at === 'unknown') {
    throw new Error('封存缺少独立评审时间');
  }
  if (!hex64(seal.scoring_digest)) throw new Error('封存缺少独立评分文件摘要');
  if (!hex64(seal.index_digest) || (indexDigest && seal.index_digest !== indexDigest)) {
    throw new Error('封存索引摘要不一致');
  }
  return true;
}

export function usageUnknown() {
  return {
    answer_model: 'untested',
    cache_read: 'untested',
    input: 'untested',
    output: 'untested',
    duration_ms: 'untested',
  };
}

export function desensitizeReceipt(row) {
  const copy = { ...row };
  delete copy.question;
  delete copy.raw;
  delete copy.credential;
  delete copy.evidence;
  return copy;
}

export function classifyAccess(result) {
  if (result?.network) return { status: 'error', kind: 'network' };
  if (result?.denied) return { status: 'denied', kind: 'permission', http: result.http ?? null, code: result.code ?? null };
  if (!result?.ok) return { status: 'error', kind: 'backend', http: result?.http ?? null, code: result?.code ?? null };
  const items = Array.isArray(result.chunks) ? result.chunks.length
    : Array.isArray(result.items) ? result.items.length : 0;
  if (items > 0) return { status: 'leaked', items };
  return { status: 'empty', items: 0 };
}

export function handbookHits(chunks, manualText) {
  const sections = [...manualText.matchAll(/<a id="(rule-[a-f0-9]{32})"><\/a>\s*## ([^\n]+)/g)]
    .map(match => ({ id: match[1], title: match[2].trim() }));
  return chunks.slice(0, 5).map((chunk, index) => {
    const text = String(chunk.content ?? chunk.text ?? '');
    const heading = text.match(/^## (.+)$/m)?.[1]?.trim() ?? null;
    const section = heading ? sections.find(item => item.title === heading) : undefined;
    if (section) return { rank: index + 1, rule: heading, citation: 'manual.md#' + section.id };
    const anchors = [...text.matchAll(/<a id="(rule-[a-f0-9]{32})"><\/a>/g)].map(match => match[1]);
    const own = anchors.find(id => sections.some(item => item.id === id));
    if (own && !heading) return { rank: index + 1, rule: sections.find(item => item.id === own)?.title ?? null, citation: 'manual.md#' + own };
    if (heading && manualText.includes(heading)) return { rank: index + 1, rule: heading, citation: 'manual.md' };
    if (manualText && text.trim() && manualText.includes(text.replace(/<a id="rule-[a-f0-9]{32}"><\/a>\s*/g, '').trim().slice(0, 32))) {
      return { rank: index + 1, rule: heading, citation: 'manual.md' };
    }
    return { rank: index + 1, rule: heading, citation: null };
  });
}

export function assertHandbookAuth(policy, receipt, site, creds, manualDigest) {
  const pin = policy?.releases?.[0];
  if (!pin || policy.role !== site.role || policy.role !== creds.role) throw new Error('手册读者岗位与当前授权不一致');
  if (pin.dataset !== receipt.dataset || pin.document !== receipt.document) throw new Error('手册读者授权与回执库不一致');
  if (pin.seal !== receipt.seal || pin.manifest_digest !== receipt.manual_digest) throw new Error('手册读者授权与回执摘要不一致');
  if (policy.knowledge_revision !== receipt.knowledge_revision) throw new Error('手册读者授权与知识版本不一致');
  const expectedScope = site.kind === 'warehouse' ? 'receiving' : 'buying';
  if (policy.scope !== expectedScope) throw new Error('手册读者授权范围不一致');
  if (manualDigest !== receipt.manual_digest) throw new Error('手册正文与回执摘要不一致');
  return true;
}

export function mergeReaderPages(pages, limit = 5) {
  const seen = new Set();
  const items = [];
  for (const page of pages) {
    for (const item of page) {
      const key = item.reference ?? item.id ?? JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
      if (items.length >= limit) return items;
    }
  }
  return items;
}

export const sealFields = [
  'version', 'status', 'baseline', 'freeze_digest', 'question_digests',
  'reviewer', 'sealed_at', 'scoring_digest', 'index_digest',
];
