import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';

const execute = promisify(execFile);
const reporter = new URL(import.meta.url.endsWith('.ts') ? './task-test-reporter.ts' : './task-test-reporter.js', import.meta.url).href;
const text = (value: unknown): value is string => typeof value === 'string' && value.length <= 512 && !!value.trim();
const fields = (value: Record<string, unknown>, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
const list = (value: unknown, limit: number): value is unknown[] => Array.isArray(value) && value.length > 0 && value.length <= limit;
type FilePins = Record<string, string | null>;
type PinFiles = (root: string, paths: string[]) => Promise<FilePins>;
type Case = { path: string; name: string; kind: 'positive' | 'negative' };
type Rule = {
  id: string; required: boolean; paths: string[]; intent: 'preserve' | 'change' | 'review'; risk: 'high' | 'normal';
  approval?: { reference: string; reason: string }; tests: Case[]; runtime_required?: boolean;
};
export type VerificationPlan = { version: 1; authorization: string; rules: Rule[] };
export type RuleSnapshot = {
  files: FilePins;
  changed: string[];
  git_status: string;
};
type TestActual = 'pass' | 'fail' | 'skipped' | 'todo' | 'missing' | 'ambiguous' | 'unavailable';
type TestRun = { exit_code: number | null; events: { name: string; actual: TestActual }[] };

export function isVerificationPlan(value: unknown, validPath: (path: unknown) => path is string): value is VerificationPlan {
  if (!object(value) || !fields(value, ['version', 'authorization', 'rules'])
    || value.version !== 1 || !text(value.authorization) || !list(value.rules, 32)) return false;
  const ruleIds = new Set<string>();
  let required = false;
  for (const rule of value.rules) {
    if (!object(rule) || !fields(rule, ['id', 'required', 'paths', 'intent', 'risk', 'approval', 'tests', 'runtime_required'])
      || typeof rule.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(rule.id) || ruleIds.has(rule.id)
      || typeof rule.required !== 'boolean' || !list(rule.paths, 32) || !rule.paths.every(validPath)
      || (rule.intent !== 'preserve' && rule.intent !== 'change' && rule.intent !== 'review')
      || (rule.risk !== 'normal' && rule.risk !== 'high')
      || (rule.runtime_required !== undefined && typeof rule.runtime_required !== 'boolean')
      || !Array.isArray(rule.tests) || rule.tests.length > 8) return false;
    if (rule.intent === 'change'
      ? !object(rule.approval) || !fields(rule.approval, ['reference', 'reason']) || !text(rule.approval.reference) || !text(rule.approval.reason)
      : rule.approval !== undefined) return false;
    const cases = new Set<string>();
    for (const test of rule.tests) {
      if (!object(test) || !fields(test, ['path', 'name', 'kind']) || !validPath(test.path) || !/\.(?:m?js|cjs|m?ts|cts)$/.test(test.path)
        || test.path.startsWith('.product-docs/') || !text(test.name) || (test.kind !== 'positive' && test.kind !== 'negative')) return false;
      const key = JSON.stringify([test.path.toLowerCase(), test.name]);
      if (cases.has(key)) return false;
      cases.add(key);
    }
    ruleIds.add(rule.id);
    required ||= rule.required;
  }
  return required;
}

export async function snapshotRuleFiles(root: string, plan: VerificationPlan, pinFiles: PinFiles, baseline?: RuleSnapshot) {
  const options = { cwd: root, timeout: 15000, maxBuffer: 4 * 1024 * 1024 };
  const [{ stdout }, { stdout: staged }] = await Promise.all([
    execute('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none'], options),
    execute('git', ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z'], options),
  ]);
  const rows = stdout.split('\0').filter(row => row.length > 0).filter(row =>
    !(row.startsWith('?? ') && /^\.product-docs\/(?:inputs\/task-|tasks\/)/.test(row.slice(3))))
    .sort();
  const changed = rows.map(row => row.slice(3)).sort();
  const mapped = plan.rules.flatMap(rule => [...rule.paths, ...rule.tests.map(test => test.path)]);
  const files = await pinFiles(root, [...new Set([...mapped, ...changed, ...(baseline?.changed ?? [])])].sort());
  return { files, changed, git_status: digest({ rows, staged }) };
}

async function runFile(root: string, path: string): Promise<TestRun> {
  const file = await canonicalProjectPath(root, path);
  const args = ['--test', '--test-reporter=' + reporter, '--', file];
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  let exit_code: number | null = 0;
  let output: string;
  try {
    ({ stdout: output } = await execute(process.execPath, args, { cwd: root, env, timeout: 30000, maxBuffer: 1024 * 1024 }));
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; killed?: boolean };
    exit_code = typeof failure.code === 'number' && !failure.killed ? failure.code : null;
    output = failure.stdout ?? '';
  }
  try {
    const events = output.split('\n').filter(Boolean).map(line => JSON.parse(line) as TestRun['events'][number]);
    return { exit_code, events };
  } catch {
    return { exit_code: null, events: [] };
  }
}

export function ruleSnapshotDigest(snapshot: RuleSnapshot) {
  return digest(snapshot);
}

export async function verifyRules(root: string, plan: VerificationPlan, baseline: RuleSnapshot, snapshot: RuleSnapshot) {
  const after = (path: string) => snapshot.files[path] ?? null;
  const paths = Object.keys(snapshot.files).filter(path => (baseline.files[path] ?? null) !== after(path)
    || snapshot.changed.includes(path) && !baseline.changed.includes(path));
  const mapped = new Set(plan.rules.flatMap(rule => [...rule.paths, ...rule.tests.map(test => test.path)]));
  const unmapped_paths = paths.filter(path => !mapped.has(path));
  const required = plan.rules.filter(rule => rule.required
    || paths.some(path => rule.paths.includes(path) || rule.tests.some(test => test.path === path)));
  const testPaths = [...new Set(required.flatMap(rule => rule.tests.map(test => test.path)))];
  const runs = new Map<string, TestRun>();
  for (const path of testPaths) {
    if (after(path)) runs.set(path, await runFile(root, path));
  }
  const unexpected_test_failures = [...runs].filter(([path, run]) => {
    if (run.exit_code === 0) return false;
    const failed = run.events.filter(event => event.actual === 'fail');
    return !failed.length || failed.some(event => !required.some(rule =>
      rule.tests.some(test => test.path === path && test.name === event.name)));
  }).map(([path]) => path);
  const rules = required.map(rule => {
    const tests = rule.tests.map(test => {
      const run = runs.get(test.path);
      const matches = run?.events.filter(event => event.name === test.name) ?? [];
      const actual: TestActual = !after(test.path) ? 'missing' : run?.exit_code === null ? 'unavailable'
        : matches.length === 1 ? matches[0].actual : matches.length ? 'ambiguous' : 'missing';
      return { ...test, expected: 'pass' as const, actual, exit_code: run?.exit_code ?? null, test_sha256: after(test.path) };
    });
    const missing = !tests.length || tests.some(test => test.actual !== 'pass')
      || rule.risk === 'high' && !(['positive', 'negative'] as const).every(kind => tests.some(test => test.kind === kind))
      || (rule.intent === 'preserve' && rule.paths.every(path => after(path) === null));
    const outcome = tests.some(test => test.actual === 'fail') ? 'regression'
      : rule.intent === 'review' || tests.some(test => test.actual === 'ambiguous') ? 'conflict'
      : missing || rule.runtime_required ? 'insufficient' : rule.intent === 'change' ? 'approved_change' : 'preserved';
    return { id: rule.id, intent: rule.intent, outcome, tests, ...(rule.approval ? { approval: rule.approval } : {}),
      native_host: 'pending' as const, business_runtime: rule.runtime_required ? 'required_pending' as const : 'pending' as const };
  });
  return {
    version: 1 as const, receipt_state: 'current' as const, snapshot_digest: ruleSnapshotDigest(snapshot),
    node_version: process.version, unmapped_paths, unexpected_test_failures, rules, changes: paths.map(path => ({
      path, before: baseline.files[path] ?? null, after: after(path),
    })),
  };
}
