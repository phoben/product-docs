import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { digest, object } from '../../schema/knowledge.ts';
import { readOptional, validSubmissionId } from '../knowledge/transaction.ts';
import { canonicalPath, canonicalProjectPath } from '../paths.ts';
import { checkReceiptAssessment } from './task.ts';
import { isVerificationPlan, verifyRules, type RuleSnapshot } from './task-rule-verification.ts';

const execute = promisify(execFile);
const fullCommit = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fileHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const validPath = (value: unknown): value is string => typeof value === 'string' && value.length <= 240
  && !/^\.(?:git|product-docs)(?:\/|$)/i.test(value)
  && value.split('/').every(part => part && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));

type Verification = Awaited<ReturnType<typeof verifyRules>>;
type Authority = {
  version: 1; task_id: string; status: 'active' | 'revoked' | 'suspended';
  base_commit: string; tested_commit: string; scope_sha256: string; receipt_sha256: string; node_version: string;
  test_sha256: Record<string, string>;
};

function blocked(code: string, recovery: string) {
  return { status: 'blocked' as const, code, recovery, exit_code: 1 };
}

async function authority(root: string): Promise<Authority | undefined> {
  const file = process.env.ONTOWICK_RECEIPT_TRUST;
  if (!file || !isAbsolute(file)) return;
  try {
    const target = await canonicalPath(file);
    const fromRoot = relative(root, target);
    if (fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot)) return;
    const value: unknown = JSON.parse(await readFile(target, 'utf8'));
    if (object(value) && value.version === 1 && validSubmissionId(value.task_id)
      && (value.status === 'active' || value.status === 'revoked' || value.status === 'suspended')
      && fullCommit(value.base_commit) && fullCommit(value.tested_commit) && sha256(value.scope_sha256) && sha256(value.receipt_sha256)
      && typeof value.node_version === 'string' && object(value.test_sha256)
      && Object.entries(value.test_sha256).every(([path, hash]) => validPath(path) && sha256(hash))) return value as Authority;
  } catch {
    // 授权源不可读时关闭入口。
  }
}

// 便携收据复核实际内容，工作树专属的状态摘要仍留给本机 finish。
function portableEvidence(value: Record<string, unknown> | Verification) {
  const { version, receipt_state, node_version, rules, changes, unmapped_paths, unexpected_test_failures } = value;
  return { version, receipt_state, node_version, rules, changes, unmapped_paths, unexpected_test_failures };
}

export async function checkTaskReceipt(root: string, id: string | undefined, expected: string | undefined) {
  if (!validSubmissionId(id) || !fullCommit(expected)) {
    return blocked('CI_RECEIPT_ARGUMENT_INVALID', '请指定任务编号和 CI 本次检出的完整 Git 提交号。');
  }
  const grant = await authority(root);
  if (!grant) return blocked('CI_RECEIPT_AUTHORITY_REQUIRED', '请由维护者配置项目目录之外的有效复核授权。');
  if (grant.task_id !== id || grant.status !== 'active') {
    return blocked('CI_RECEIPT_AUTHORITY_INACTIVE', '请保留旧收据，由维护者独立核查后为当前任务重新发布有效授权。');
  }
  if (grant.tested_commit !== expected) {
    return blocked('CI_RECEIPT_COMMIT_MISMATCH', '请核对 CI 提交号和授权的被测提交，改动后重新登记收据。');
  }
  if (grant.node_version !== process.version) {
    return blocked('CI_RECEIPT_VERSION_MISMATCH', '请切换到授权固定的 Node.js 版本后重试。');
  }
  const options = { cwd: root, timeout: 15000, maxBuffer: 16 * 1024 * 1024 };
  const git = async (...args: string[]) =>
    (await execute('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], options)).stdout;
  const checkout = async () => {
    const [head, status, files] = await Promise.all([
      git('rev-parse', '--verify', 'HEAD'),
      git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'),
      git('ls-files', '-v', '-z'),
    ]);
    return { head: head.trim(), clean: !status && files.split('\0').every(row => !row || row.startsWith('H ')) };
  };
  try {
    if ((await git('rev-parse', '--show-prefix')).trim()) {
      return blocked('CI_RECEIPT_CHECKOUT_REQUIRED', '请在 Git 工作树根目录复核。');
    }
    const initial = await checkout();
    if (initial.head !== expected) return blocked('CI_RECEIPT_COMMIT_MISMATCH', '请检出 CI 本次固定的提交后重试。');
    if (!initial.clean) return blocked('CI_RECEIPT_CHECKOUT_DIRTY', '请在干净检出中复核，收据通过本机忽略的固定输入位置提供。');
    const receiptPath = '.product-docs/inputs/task-' + id + '.ci.json';
    const raw = await readOptional(root, receiptPath);
    let record: unknown;
    try { if (raw !== undefined) record = JSON.parse(raw); }
    catch { return blocked('CI_RECEIPT_INVALID', '请使用完整的 UTF-8 无 BOM 收据 JSON 文件。'); }
    if (!object(record) || record.version !== 1 || !object(record.finish) || record.finish.task_id !== id
      || !object(record.finish.project) || !object(record.finish.scope) || !object(record.finish.rule_verification)) {
      return blocked('CI_RECEIPT_INVALID', '请提供由本机 finish 生成的完整开发收据及被测提交。');
    }
    const { finish } = record;
    if (record.tested_commit !== expected || !object(finish.project) || finish.project.git_head !== grant.base_commit) {
      return blocked('CI_RECEIPT_COMMIT_MISMATCH', '请在授权基线生成收据，并使用与当前检出匹配的被测提交。');
    }
    const scope = finish.scope;
    if (!object(scope) || digest(scope) !== grant.scope_sha256 || scope.mode !== 'change' || scope.purpose !== 'development'
      || !isVerificationPlan(scope.rule_verification, validPath)) {
      return blocked('CI_RECEIPT_SCOPE_MISMATCH', '请对照受控范围补齐必要规则，重新生成本机开发收据。');
    }
    const plan = scope.rule_verification;
    const currentAssessment = async () => {
      const code = await checkReceiptAssessment(root, id, scope, finish.evaluation_pins, finish.questions, finish.adoption);
      if (code) return blocked(code, '请按当前评测状态独立核查受影响范围，取得有效授权后重新复核。');
    };
    const assessment = await currentAssessment();
    if (assessment) return assessment;
    const mappedTests = [...new Set(plan.rules.flatMap(rule => rule.tests.map(test => test.path)))];
    if (mappedTests.some(path => !Object.hasOwn(grant.test_sha256, path))) {
      return blocked('CI_RECEIPT_TEST_NOT_AUTHORIZED', '请由维护者独立核对规则测试文件，并在授权中登记文件摘要。');
    }
    await git('merge-base', '--is-ancestor', grant.base_commit, expected);
    const [diff, baseTree, testedTree] = await Promise.all([
      git('diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', grant.base_commit, expected, '--'),
      git('ls-tree', '-r', '-z', '--full-tree', grant.base_commit),
      git('ls-tree', '-r', '-z', '--full-tree', expected),
    ]);
    const changed = diff.split('\0').filter(Boolean).sort();
    const paths = [...new Set([...plan.rules.flatMap(rule => rule.paths), ...mappedTests, ...changed])].sort();
    if (!paths.every(validPath)) return blocked('CI_RECEIPT_PATH_UNSUPPORTED', '请拆分不适用的项目路径与本次受控变更后重试。');
    const pins = async (tree: string, compareCheckout: boolean): Promise<RuleSnapshot['files']> => {
      const entries = new Map(tree.split('\0').filter(Boolean).map(row => {
        const tab = row.indexOf('\t');
        return [row.slice(tab + 1), row.slice(0, tab).split(' ')];
      }));
      const files: RuleSnapshot['files'] = Object.create(null);
      for (const path of paths) {
        const [mode, kind, oid] = entries.get(path) ?? [];
        if (oid && (kind !== 'blob' || (mode !== '100644' && mode !== '100755'))) throw new Error('unsupported path');
        files[path] = oid ? fileHash((await execute('git', ['cat-file', 'blob', oid], { ...options, encoding: 'buffer' })).stdout) : null;
        if (compareCheckout) {
          const bytes = await readFile(await canonicalProjectPath(root, path)).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
            throw error;
          });
          if (files[path] !== (bytes && fileHash(bytes))) throw new Error('checkout differs from blob');
        }
      }
      return files;
    };
    const [before, after] = await Promise.all([pins(baseTree, false), pins(testedTree, true)]);
    if (mappedTests.some(path => after[path] !== null && after[path] !== grant.test_sha256[path])) {
      return blocked('CI_RECEIPT_TEST_NOT_AUTHORIZED', '测试内容已变化，请恢复登记版本或经独立复核后更新授权。');
    }
    const verification = await verifyRules(root, plan, { files: before, changed: [], git_status: grant.base_commit },
      { files: after, changed, git_status: expected });
    const finalAssessment = await currentAssessment();
    if (finalAssessment) return finalAssessment;
    const final = await checkout();
    if (final.head !== expected || !final.clean || digest(await pins(testedTree, true)) !== digest(after)) {
      return blocked('CI_RECEIPT_CHECKOUT_CHANGED', '复核期间检出内容发生变化，请恢复到固定提交后重试。');
    }
    const currentGrant = await authority(root);
    if (!currentGrant || digest(currentGrant) !== digest(grant)) {
      return blocked('CI_RECEIPT_AUTHORITY_INACTIVE', '复核期间授权已变化，请核对最新授权后重试。');
    }
    if (await readOptional(root, receiptPath) !== raw) {
      return blocked('CI_RECEIPT_EVIDENCE_CHANGED', '复核期间收据输入已变化，请固定本次输入后重新执行。');
    }
    const evidence = { version: 1, task_id: id, base_commit: grant.base_commit, tested_commit: expected,
      scope_sha256: grant.scope_sha256, receipt_sha256: digest(record), verification };
    if (verification.unmapped_paths.length || verification.unexpected_test_failures.length
      || verification.rules.some(rule => rule.outcome !== 'preserved' && rule.outcome !== 'approved_change')) {
      return { ...blocked('CI_RECEIPT_CHECKS_FAILED', '按规则编号及测试退出状态修复回归或补齐观察，重新提交并复核。'), ...evidence };
    }
    if (evidence.receipt_sha256 !== grant.receipt_sha256 || finish.status !== 'completed'
      || !Number.isSafeInteger(finish.checkpoint) || Number(finish.checkpoint) < 1
      || !Array.isArray(finish.pending) || finish.pending.length || !object(finish.rule_verification)
      || digest(portableEvidence(finish.rule_verification)) !== digest(portableEvidence(verification))) {
      return { ...blocked('CI_RECEIPT_EVIDENCE_MISMATCH', '请重新运行本机 finish，并提供与复跑逐项一致的收据。'), ...evidence };
    }
    return { status: 'completed' as const, exit_code: 0, ...evidence };
  } catch {
    return blocked('CI_RECEIPT_ENVIRONMENT_BLOCKED', '请核对授权基线可读取、检出保留 Git 原始文件字节、收据 JSON 可读，再重试。');
  }
}
