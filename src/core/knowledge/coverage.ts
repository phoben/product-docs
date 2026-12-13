import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Ajv } from 'ajv';
import { digest, object } from '../../schema/knowledge.ts';
import { readInventory } from '../inventory.ts';
import { inspectRun } from '../runs.ts';
import { qualityCheckPin } from './quality.ts';
import { readOptional, worktreePin, writeJsonOnce } from './transaction.ts';
import type { ReviewedRecord } from './investigation-review.ts';
import type { RelationGraph } from '../../schema/reliability.ts';

type Pin = { revision: number; digest: string };
export type CoverageReview = {
  status: 'published'; scope: string; plan_id: string; run_id: string;
  inventory_scope: string; inventory: { candidates: Pin; expected: Pin; questions: Pin };
  inventory_digest: string; questions_digest: string; candidate_digest: string; answer_digest: string;
  records: ReviewedRecord[]; sources: Record<string, string>; source_vector: unknown[];
  quality: { receipt: string; check_set: { version: string; stage: string; digest: string } };
  applicable: string[]; verified: string[]; unresolved: { id: string; code: string }[];
  requires: Record<string, string>;
  graph?: RelationGraph;
  metrics: { questions: { passed: number; total: number; checks_passed: number; checks_total: number };
    modeled: { passed: number; total: number }; verified: { passed: number; total: number } };
  reviewed_at: string;
};
type ModelPin = { namespace: string; version: string; digest: string };
export type CoverageReport = CoverageReview & { models: { core: ModelPin; domains: ModelPin[]; workflow?: ModelPin } };
export type Coverage = {
  version: 1; worktree: string; checkout: string | null; reports: CoverageReport[];
};
type CoveragePacket = { knowledge_digest: string; body: Coverage };

const git = promisify(execFile);
let coverageValidator: Promise<import('ajv').ValidateFunction<CoveragePacket>> | undefined;
function validateCoveragePacket() {
  return coverageValidator ??= readFile(new URL('../../../schemas/knowledge/scope-coverage.schema.json', import.meta.url), 'utf8')
    .then(schema => new Ajv({ ownProperties: true, strictRequired: false }).compile<CoveragePacket>(JSON.parse(schema)));
}

export async function coverageCheckout(root: string) {
  for (let directory = resolve(root); ; directory = dirname(directory)) {
    try { await lstat(join(directory, '.git')); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (directory === dirname(directory)) return null;
    }
  }
  const pin = (args: string[]) => git('git', args, { cwd: root }).then(result => result.stdout.trim()).catch(error => {
    if (error.code === 1) return null;
    throw error;
  });
  const [branch, commit] = await Promise.all([
    pin(['symbolic-ref', '--quiet', 'HEAD']),
    pin(['rev-parse', '--verify', '--quiet', 'HEAD']),
  ]);
  return digest([branch, commit]);
}

const packetPath = (knowledge: string) => 'docs/knowledge/scope-reports/' + knowledge + '.json';
const sha256 = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export async function writeCoverage(root: string, knowledge: string, body: Coverage) {
  const path = packetPath(knowledge);
  const packet = { knowledge_digest: knowledge, body };
  if (!(await validateCoveragePacket())(packet)) throw new Error('暂存的覆盖报告不符合格式约定');
  if (!await writeJsonOnce(root, path, packet)) {
    const saved = await readOptional(root, path);
    if (!saved || digest(JSON.parse(saved)) !== digest(packet)) throw new Error('覆盖报告的暂存内容与固定修订不一致');
  }
}

// 只有通过正式知识修订引用的报告才生效。暂存成功但尚未切换的报告对读者不可见。
export async function readCoverage(root: string, revision: { raw: Record<string, unknown>; digest: string }) {
  const required = revision.raw.coverage_digest;
  if (required === undefined) return;
  if (!sha256(required) || !sha256(revision.digest)) throw new Error('覆盖报告引用摘要无效');
  const content = await readOptional(root, packetPath(revision.digest));
  const raw: unknown = content === undefined ? null : JSON.parse(content);
  const validate = await validateCoveragePacket();
  if (!validate(raw) || raw.knowledge_digest !== revision.digest || digest(raw.body) !== required) {
    throw new Error('覆盖报告缺失、版本未知或摘要不一致');
  }
  return raw.body;
}

export async function currentCoverage(root: string, revision: { raw: Record<string, unknown>; digest: string }) {
  const data = await readCoverage(root, revision);
  if (!data || data.worktree !== await worktreePin(root) || data.checkout !== await coverageCheckout(root)) return;
  return data;
}

export async function activeCoverageReports(root: string, revision: { raw: Record<string, unknown>; digest: string }) {
  const coverage = await currentCoverage(root, revision);
  if (!coverage?.reports.length) return [];
  const checkSet = await qualityCheckPin(root, 'delivery').catch(() => undefined);
  const plans = new Map<string, Promise<boolean>>();
  function inputsMatch(report: CoverageReport) {
    const key = digest([report.run_id, report.inventory_scope, report.inventory, report.sources]);
    let result = plans.get(key);
    if (!result) {
      result = Promise.all([inspectRun(root, report.run_id), ...(['candidates', 'expected', 'questions', 'entry', 'write'] as const)
        .map(kind => readInventory(root, kind, report.inventory_scope))]).then(([run, candidates, expected, questions, entry, write]) =>
        !run.source_drift?.length && run.content_status === 'available' && digest(run.task.source_versions) === digest(report.sources) &&
        candidates.digest === report.inventory.candidates.digest && expected.digest === report.inventory.expected.digest &&
        questions.digest === report.inventory.questions.digest && object(candidates.routes) &&
        object(candidates.routes.entry) && candidates.routes.entry.digest === entry.digest &&
        object(candidates.routes.write) && candidates.routes.write.digest === write.digest).catch(() => false);
      plans.set(key, result);
    }
    return result;
  }
  const reports = await Promise.all(coverage.reports.map(async report =>
    report.quality.check_set.digest === checkSet?.digest && await inputsMatch(report) ? {
      ...report, knowledge_digest: revision.digest, knowledge_revision: revision.raw.revision,
    } : undefined));
  return reports.filter(report => report !== undefined);
}

export async function pinCoverageReview(root: string, base: string | null, review: Omit<CoverageReview, 'reviewed_at'>) {
  const key = digest({ base, review });
  const path = '.product-docs/knowledge-transactions/scope-' + key + '.review.json';
  const value = { key, reviewed_at: new Date().toISOString() };
  if (await writeJsonOnce(root, path, value)) return { ...review, reviewed_at: value.reviewed_at };
  const read = await readOptional(root, path);
  const pinned: unknown = read && JSON.parse(read);
  if (!object(pinned) || pinned.key !== key || typeof pinned.reviewed_at !== 'string' || !Number.isFinite(Date.parse(pinned.reviewed_at))) {
    throw new Error('覆盖报告的发布日志不可恢复');
  }
  return { ...review, reviewed_at: pinned.reviewed_at };
}
