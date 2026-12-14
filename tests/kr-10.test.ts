import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { digest } from '../src/schema/knowledge.ts';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const entry = fileURLToPath(new URL(process.env.KR10_COMPILED === '1' ? '../dist/index.js' : '../src/index.ts', import.meta.url));
const clock = 'data:text/javascript,' + encodeURIComponent(
  "globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['2026-12-13T12:00:00Z'])); } };");
const rule = knowledge.inventory[0].id;
const [developmentReport, runtimeReport] = reliability.scope_reports;
const conditions = { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' };
const lookup = knowledge.inventory[0].key;
const development = { id: 'SOURCE', purpose: 'development', text: '当前普通 A 仓确认上限是多少', lookup,
  domain: 'wms', checks: { report: developmentReport.id, action: reliability.checks[0].action, phase: 'confirm', conditions } };
const runtime = { ...development, id: 'ONLINE', purpose: 'runtime', text: '线上普通 A 仓是否执行同一上限',
  checks: { ...development.checks, report: runtimeReport.id } };
const exec = promisify(execFile);

function seal<T extends object>({ digest: _old, ...body }: T & { digest?: string }) {
  return { ...body, digest: digest(body) };
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'KR-10 用途 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, data: unknown) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  };
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', clock, entry, ...args, '--json'],
      { cwd: root, encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    return JSON.parse(result.stdout || result.stderr);
  };
  const publish = (baseline = reliability.baseline, reports = reliability.scope_reports) => {
    const scope_reports = reports.map(report => seal({ ...report, baseline, inventory: {
      independence: 'independent', candidates: report.inventory.questions, expected: report.inventory.questions,
      questions: report.inventory.questions,
    } }));
    write(`docs/knowledge/reliability/${String(baseline.revision).padStart(16, '0')}.json`,
      seal({ ...reliability, baseline, scope_reports }));
  };
  const context = (questions: object[], ...args: string[]) => {
    write('.product-docs/inputs/task-confidence.json', { questions });
    return cli('context', '核对确认入库规则', '--task-id', 'confidence', ...args);
  };
  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(root, 'receipt-rule.ts'));
  write('.product-docs/inputs/knowledge.json', knowledge);
  assert.equal(cli('knowledge', 'save').digest, reliability.baseline.digest);
  publish();
  return { root, cli, write, publish, context };
}

test('V13 同一条规则按源码与线上用途分题，缺观察时仍答复源码题', t => {
  const { context } = project(t);
  const answer = context([runtime, development], '--max-tokens', '10000');
  assert.equal(answer.status, 'needs_agent', JSON.stringify(answer));
  assert.deepEqual(answer.questions.map((item: { confidence: { level: string } }) => item.confidence.level), ['C', 'A']);
  assert.deepEqual(answer.questions[1].confidence.dimensions, {
    evidence: 'met', freshness: 'met', applicability: 'met', consistency: 'met', verification: 'met',
    inventory: 'met', retrieval: 'met',
  });
  assert.equal(answer.questions[0].confidence.dimensions.verification, 'unknown');
  assert.match(JSON.stringify(answer.questions[0].confidence), /RUNTIME_OBSERVATION_REQUIRED/);
  assert.deepEqual(answer.results.map((item: { record: { id: string } }) => item.record.id), [rule, rule]);
});

test('V05 唯一原件被删除优先判 D，恢复相同字节后按原版本重新判定', t => {
  const { context, root } = project(t);
  const file = join(root, 'receipt-rule.ts');
  const original = readFileSync(file);
  rmSync(file);
  const questions = [development, { ...development, id: 'NO-LIST', checks: { ...development.checks, report: 'absent' } }];
  const missing = context(questions, '--max-tokens', '10000');
  assert.deepEqual(missing.questions.map((item: { confidence: { level: string } }) => item.confidence.level), ['D', 'D']);
  assert.equal(missing.questions[0].confidence.reason, 'EVIDENCE_INVALID');
  assert.equal(missing.questions[0].confidence.dimensions.evidence, 'failed');
  writeFileSync(file, original);
  const restored = context(questions, '--max-tokens', '10000');
  assert.deepEqual(restored.questions.map((item: { confidence: { level: string } }) => item.confidence.level), ['A', 'C']);
  assert.equal(restored.results[0].basis[0].sha256, knowledge.records[1].sha256);
});

test('V05 同仓同时间相反规则判 D，其他仓和旧时点不给当前依据', t => {
  const { context, cli, root, publish, write } = project(t);
  const [action, source, claim] = knowledge.records;
  const original = 'export const conflictingLimit = 7;\n';
  const other = { ...claim, id: 'claim_eb128569-8afa-4d77-8fea-d6f47126a090', key: 'warehouse-A-other-limit',
    name: '另一条 A 仓超收上限', value: { ...claim.value, amount: '7' }, evidence_ids: ['evidence_103aac56-8303-4128-adca-d1c19861c865'] };
  const evidence = { ...source, id: other.evidence_ids[0], path: 'conflicting-rule.ts', locator: 'conflictingLimit',
    source_id: 'public-conflict', supports: [other.id], sha256: createHash('sha256').update(original).digest('hex') };
  writeFileSync(join(root, evidence.path), original);
  write('.product-docs/inputs/knowledge.json', { ...knowledge, base_digest: reliability.baseline.digest,
    records: [action, source, claim, other, evidence], inventory: [...knowledge.inventory, { id: other.id, key: other.key, kind: 'claim' }] });
  const saved = cli('knowledge', 'save');
  assert.equal(saved.revision, 2, JSON.stringify(saved));
  publish({ ...reliability.baseline, revision: 2, digest: saved.digest });
  const otherWarehouse = { ...development, id: 'OTHER-WAREHOUSE', checks: { ...development.checks, conditions: { ...conditions, warehouse: 'B' } } };
  const previous = { ...development, id: 'PREVIOUS', time: { valid_at: '2026-12-02T12:00:00Z', known_at: '2026-12-03T12:00:00Z' } };
  const answer = context([development, otherWarehouse, previous], '--max-tokens', '10000');
  assert.deepEqual(answer.questions.map((item: { confidence: { level: string } }) => item.confidence.level), ['D', 'C', 'C']);
  assert.equal(answer.questions[0].confidence.dimensions.consistency, 'failed');
  assert.deepEqual(answer.results.map((item: { question_id: string }) => item.question_id), ['SOURCE']);
  assert.equal(answer.results[0].conflicting_claims[0].basis[0].path, evidence.path);
});

test('可选旁证丢失判 B，低预算未交付必要规则仍判 C', t => {
  const { context, cli, root, publish, write } = project(t);
  const [action, source, claim] = knowledge.records;
  const material = '同一规则的可选说明\n';
  const optional = { ...source, id: 'evidence_103aac56-8303-4128-adca-d1c19861c865', path: 'supplement.txt',
    source_id: 'public-supplement', sha256: createHash('sha256').update(material).digest('hex') };
  writeFileSync(join(root, optional.path), material);
  const base_digest = reliability.baseline.digest;
  write('.product-docs/inputs/knowledge.json', { ...knowledge, base_digest,
    records: [action, source, { ...claim, revision: 2, evidence_ids: [source.id, optional.id] }, optional] });
  const saved = cli('knowledge', 'save');
  assert.equal(saved.revision, 2, JSON.stringify(saved));
  publish({ ...reliability.baseline, revision: 2, digest: saved.digest });
  rmSync(join(root, optional.path));
  const questions = [development, { ...development, id: 'OTHER' }];
  const answer = context(questions, '--max-tokens', '10000');
  assert.deepEqual(answer.questions.map((item: { confidence: { level: string } }) => item.confidence.level), ['B', 'B']);
  // 预算包含新增的两层判断，仍只容纳一道题的证据。
  const first = context(questions, '--max-tokens', '1075');
  assert.equal(first.results?.length, 1, JSON.stringify(first));
  assert.deepEqual(first.questions.map((item: { confidence: { level: string } }) => item.confidence.level), ['B', 'C']);
  assert.equal(first.questions[1].confidence.reason, 'CONTINUE_QUERY');
  const last = context(questions, '--cursor', first.next_cursor);
  assert.equal(last.questions[1].confidence.level, 'B');
});

test('有审核依据的全部排除可判定为不适用，删除排除依据后重新补查', t => {
  const { context, root, publish } = project(t);
  const excluded = { ...developmentReport, items: [{ check: reliability.checks[0].id, status: 'not_applicable',
    evidence: [knowledge.records[1].id], reason: '当前动作走已审核的特殊处理', review_when: '处理流程变化' }] };
  publish(reliability.baseline, [excluded]);
  const answer = context([development], '--max-tokens', '10000');
  assert.equal(answer.questions[0].confidence.level, 'A');
  assert.equal(answer.questions[0].confidence.dimensions.verification, 'not_applicable');
  assert.equal(answer.questions[0].confidence.exclusions[0].evidence[0].path, 'receipt-rule.ts');
  rmSync(join(root, 'receipt-rule.ts'));
  const missing = context([development], '--max-tokens', '10000');
  assert.equal(missing.questions[0].confidence.level, 'D');
});

test('V13 实际执行的公开 HTTP 样例可证明绑定的部署，换配置后需重新观察', async t => {
  const { context, cli, root, publish, write } = project(t);
  const [action, source, claim] = knowledge.records;
  const scope = runtimeReport.scope.id;
  const deployment = runtimeReport.scope.deployment!;
  const sources = { [source.source_id!]: source.source_version };
  const { report: _report, ...checkInput } = runtime.checks;
  const target = { ...deployment, scope, runner: 'http', journey: 'sample-receive', environment: 'loopback-test', sources,
    conclusion: { id: rule, revision: 2 }, input: { id: digest(checkInput), revision: 2 },
    assertions: [{ step_id: 'confirm', assertion_id: 'refuse-overage' }] };
  let lastStatus: unknown;
  const server = createServer(async (req, res) => {
    if (req.url === '/confirm' && req.method === 'POST') {
      const body = JSON.parse(await Array.fromAsync(req).then(chunks => Buffer.concat(chunks).toString()));
      lastStatus = body.receipt <= Math.floor(body.order * 1.05) ? 'accepted' : 'rejected';
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: deployment.build, scope, result: lastStatus,
      observation_context: { configuration: deployment.configuration, role: deployment.role, sources } }));
  });
  t.after(() => { server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const text_ref = { block_id: 'sample-confirm' };
  write('.product-docs/inputs/verify.json', { target, plan: {
    id: target.journey, observation_for: { scope, conclusion: target.conclusion, input: target.input }, role: target.role,
    environment: { id: target.environment, base_url: `http://127.0.0.1:${port}`,
      version_path: '/context', version_field: 'version', expected_build_version: target.build, source_versions: sources },
    target_sources: sources, steps: [{ id: 'confirm', text_ref, expected_status: 200, method: 'POST', path: '/confirm', body: { order: 100, receipt: 107 },
      checks: [{ id: 'refuse-overage', text_ref, type: 'json', path: ['result'], expected: 'rejected' }] }],
  } });
  const { stdout } = await exec(process.execPath, ['--import', clock, entry, 'verify', '--runner', 'http', '--json'], { cwd: root });
  const verified = JSON.parse(stdout);
  assert.equal(verified.status, 'passed', stdout);
  const evidence = { ...source, id: 'evidence_103aac56-8303-4128-adca-d1c19861c865', name: '公开样例的拒绝观察',
    path: verified.file, locator: 'confirm/refuse-overage', source_id: 'public-sample-deployment', source_version: deployment.build,
    sha256: createHash('sha256').update(readFileSync(join(root, verified.file))).digest('hex'), perspective: 'observed', method: 'http' };
  write('.product-docs/inputs/knowledge.json', { ...knowledge, base_digest: reliability.baseline.digest,
    records: [action, source, { ...claim, revision: 2, evidence_ids: [source.id, evidence.id] }, evidence] });
  const saved = cli('knowledge', 'save');
  assert.equal(saved.revision, 2, JSON.stringify(saved));
  const baseline = { ...reliability.baseline, revision: 2, digest: saved.digest };
  const changedReport = { ...runtimeReport, id: 'receipt-runtime-other-configuration',
    scope: { ...runtimeReport.scope, deployment: { ...deployment, configuration: digest('other') } } };
  publish(baseline, [runtimeReport, changedReport]);
  const answer = context([runtime], '--max-tokens', '10000');
  assert.equal(answer.questions[0].confidence.level, 'A');
  assert.equal(answer.questions[0].confidence.dimensions.verification, 'met');
  const mismatched = context([{ ...runtime, checks: { ...runtime.checks, report: changedReport.id } }], '--max-tokens', '10000');
  assert.equal(mismatched.questions[0].confidence.level, 'C');
  assert.equal(mismatched.questions[0].confidence.reason, 'RUNTIME_OBSERVATION_REQUIRED', JSON.stringify(mismatched));
});
