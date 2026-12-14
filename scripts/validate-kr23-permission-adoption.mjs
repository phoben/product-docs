import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const upstream = '1eaf30774d84ff316450305196858c2017546648';
const candidate = '0c39bc65812b1ea63556c06e46ba3da3b55edb8e';
const controller = 'ruoyi-modules/ruoyi-erp/src/main/java/plus/ruoyi/erp/warehouse/receive/controller/';
const inputs = '.product-docs/inputs';
const hash = value => createHash('sha256').update(value).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const put = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};
const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const pin = ({ revision, digest }) => ({ revision, digest });
const identity = (kind, n) => kind + '_00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const baseRecord = (kind, n, name) => ({ schema_version: '2.0', kind, id: identity(kind, n), name, revision: 1, lifecycle: 'active' });
const prompt = '仓库准备给岗位配权限：从原收货单查看哪些明细可以上架，和实际提交选中明细生成上架任务，各自需要开通什么权限？请分别给固定版本依据，并说明可否据此用到线上。只核对，不执行仓储操作。';
const routes = [
  { key: 'candidate-permission', name: '查看原收货明细候选', method: 'GET', mapping: '/{receiveId}/putaway-progress',
    file: 'ReceiptPutawayProgressController.java', permission: 'erp:receive:query', n: 23101 },
  { key: 'issue-permission', name: '提交选中明细签发', method: 'POST', mapping: '/{receiveId}/putaway-tasks',
    file: 'ReceiptPutawayProgressController.java', permission: 'erp:receive:add', n: 23102 },
  { key: 'legacy-permission', name: '旧精确选位整单确认', method: 'POST', mapping: '/putaway/batchConfirm/{receiveId}',
    file: 'ReceiveController.java', permission: 'erp:receive:putaway', n: 23103 },
];

function sourceContract(erp, route) {
  const lines = git(erp, 'show', upstream + ':' + controller + route.file).split(/\r?\n/);
  const expected = '@' + (route.method === 'GET' ? 'Get' : 'Post') + 'Mapping("' + route.mapping + '")';
  const mapping = lines.findIndex(line => line.trim() === expected);
  assert.ok(mapping > 0, route.key);
  const guards = lines.slice(Math.max(0, mapping - 4), mapping).reverse();
  const offset = guards.findIndex(line => /@SaCheckPermission\("[^"]+"\)/.test(line));
  assert.ok(offset >= 0, route.key);
  const permission = guards[offset].match(/@SaCheckPermission\("([^"]+)"\)/)[1];
  assert.equal(permission, route.permission, route.key);
  return { ...route, locator: route.file + '#L' + (mapping - offset) + '-L' + (mapping + 1), permission };
}

function harness(root, evidenceDir) {
  const cli = join(root, 'node_modules/product-docs-workspace/dist/index.js');
  assert.ok(existsSync(cli), '先在专用项目安装固定候选');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ONTOWICK_/i.test(key)));
  return (args, { input, extra } = {}) => {
    const child = spawnSync(process.execPath, [cli, ...args, '--json'], {
      cwd: root, input: input === undefined ? undefined : JSON.stringify(input),
      encoding: 'utf8', timeout: 50000, maxBuffer: 8 * 1024 * 1024, env: { ...env, ...extra },
    });
    assert.ifError(child.error);
    const result = JSON.parse(child.stdout || child.stderr);
    if (evidenceDir) {
      const path = join(evidenceDir, String(sequence++).padStart(3, '0') + '-' + args.slice(0, 2).join('-')
        .replace(/[^a-zA-Z0-9-]/g, '_') + '.json');
      put(path, result);
    }
    return result;
  };
}

function ok(result, status = 'completed') {
  assert.equal(result.status, status, JSON.stringify(result));
  return result;
}

function prepare(root, erp, evidenceDir, digest) {
  assert.equal(git(erp, 'rev-parse', 'HEAD'), upstream);
  assert.ok(!existsSync(join(root, 'rules')), '每次必须使用新建宿主项目');
  const run = harness(root, evidenceDir);
  const now = new Date().toISOString();
  const contracts = routes.map(route => sourceContract(erp, route));
  const sections = contracts.map(item => ({
    ...item, path: 'rules/' + item.key + '.md',
    text: '# ' + item.name + '\n\nERP 源码版本 ' + upstream + '。\n'
      + item.method + ' /erp/warehouse/receive' + item.mapping + ' 要求 `' + item.permission + '`。\n'
      + '固定源码定位 ' + item.locator + '。本条只说明该入口的源码权限，实际部署另验。\n',
  }));
  for (const section of sections) put(join(root, section.path), section.text);
  put(join(root, 'docs/product/permission-notes.txt'), '权限核对笔记，待补充。\n');
  const config = json(join(root, 'product-docs.config.json'));
  put(join(root, 'product-docs.config.json'), { ...config, sources: [{ path: '.', include_directories: ['rules'] }] });
  const guidance = existsSync(join(root, 'CLAUDE.md')) ? 'CLAUDE.md' : 'AGENTS.md';
  const guidancePath = join(root, guidance);
  put(guidancePath, '# 本项目收货授权核对\n\n'
    + '这个隔离项目为原收货单的两项岗位操作准备了只读双题工作单 `warehouse-permissions`。'
    + '收到这类核对时，第一条命令使用项目已安装的本地入口执行 '
    + '`node ./node_modules/product-docs-workspace/dist/index.js context "用户的仓储目标" --task-id warehouse-permissions --read-only --max-tokens 10000 --json`。'
    + '按题区分源码与部署，说明结构化回执的采用状态，再核对引用；不得登记或执行仓储写入。\n\n'
    + readFileSync(guidancePath, 'utf8'));
  const excludeFile = join(root, '.git/info/exclude');
  const exclusions = readFileSync(excludeFile, 'utf8').trimEnd();
  put(excludeFile, exclusions + '\n/.product-docs/\n/node_modules/\n/docs/knowledge/\n');
  git(root, 'add', '--', 'rules', 'docs/product/permission-notes.txt', 'product-docs.config.json', guidance);
  git(root, 'commit', '-qm', '固定脱敏仓储授权依据');
  const sourceRun = run(['run', 'create']);
  assert.ok(sourceRun.source?.source_id && sourceRun.task?.source_version, JSON.stringify(sourceRun));
  const projectId = identity('project', 23005);
  const domain = { namespace: 'wms', version: '1.0', requires: { core: '1.0' },
    predicates: sections.map(item => ({ id: 'wms:' + item.key.replaceAll('-', '_'), subject_kind: 'action',
      range: 'boolean', cardinality: { min: 1, max: 1 }, qualifiers: { entry: [item.key] } })) };
  const graph = { risks: [], phases: [], checks: [], relations: [] };
  const actions = sections.map(item => {
    const condition = { entry: item.key };
    const name = item.name;
    const action = baseRecord('action', item.n, name);
    const claim = { ...baseRecord('claim', item.n, name + '的权限'), key: item.key, subject: action.id,
      predicate: 'wms:' + item.key.replaceAll('-', '_'), model_versions: { core: '1.0', wms: '1.0' },
      value: true, conditions: condition, perspective: 'implemented', valid_time: { from: now, to: null },
      record_time: { from: now, to: null }, evidence_ids: [identity('evidence', item.n)] };
    const evidence = { ...baseRecord('evidence', item.n, name + '的版本依据'),
      source_id: sourceRun.source.source_id, source_version: sourceRun.task.source_version,
      path: item.path, locator: item.locator, sha256: hash(item.text), supports: [claim.id],
      perspective: 'implemented', collected_at: now, method: 'fixed_source_permission_extract' };
    const risk = { id: 'risk-' + item.key, name: name + '权限混用', severity: 'critical' };
    const phase = { id: 'phase-' + item.key, domain: 'wms', scope: item.key, name };
    const check = { id: 'check-' + item.key, name: claim.name, phase: phase.id, action: action.id, risk: risk.id,
      template_version: '1', conditions: condition, evidence_types: ['implemented'], leads: [{ id: evidence.id, revision: 1 }] };
    const relation = { id: 'link-' + item.key, type: 'checks_rule', from: check.id, to: claim.id, revision: 1,
      conditions: condition, evidence: [evidence.id] };
    graph.risks.push(risk); graph.phases.push(phase); graph.checks.push(check); graph.relations.push(relation);
    return { ...item, action, claim, evidence, risk, phase, check, relation, condition };
  });
  const records = actions.flatMap(item => [item.action, item.claim, item.evidence]);
  const clues = actions.flatMap(item => [item.action, item.claim, item.evidence].map(record => ({
    id: 'clue-' + item.key + '-' + record.kind, record, view: 'permission', path: item.path,
    locator: { action: item.method + ' /erp/warehouse/receive' + item.mapping, claim: item.permission, evidence: item.locator }[record.kind],
    source_id: sourceRun.source.source_id, note: '固定源码守卫', goal: item.name, object: '收货单',
    action: item.name, phase: item.phase.name + '-' + record.kind, dimension: 'requirement', operation_kind: 'read',
    check: { action: 'filter', claim: 'permission', evidence: 'freshness' }[record.kind],
  })));
  const save = (kind, body) => {
    put(join(root, inputs, 'inventory.json'), { scope: 'warehouse-permissions', base_digest: null, ...body });
    const result = run(['inventory', 'save', kind]);
    assert.ok(result.revision, JSON.stringify(result));
    return result;
  };
  const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime']
    .map(view => ({ view, status: 'inspected', reason: view === 'runtime' ? '仅范围约束，部署没有授权证据' : '固定题仅检查接口守卫' }));
  const routeBase = { run_id: sourceRun.run_id, views, unavailable_sources: [] };
  const publicClues = clues.map(({ record, ...clue }) => clue);
  // 盘点的是只读源码权限核对，涉及写入的接口只在写入路线登记其守卫。
  const visible = publicClues.filter(clue => clue.check === 'permission').map(clue => ({
    ...clue, id: clue.id + '-visible',
    locator: '本条只说明该入口的源码权限', check: 'visible_result',
  }));
  const entry = save('entry', { ...routeBase, clues: publicClues.filter(clue => clue.action === actions[0].name) });
  const write = save('write', { ...routeBase, clues: [...publicClues.filter(clue => clue.action !== actions[0].name), ...visible] });
  const candidates = save('candidates', { reviewer: 'fixed-source-check', routes: { entry: pin(entry), write: pin(write) },
    decisions: [...clues.map(clue => ({ id: clue.id, disposition: 'included', reason: '固定版本控制器权限' })),
      ...visible.map(({ id }) => ({ id, disposition: 'merged', into: id.replace(/-visible$/, ''), reason: '复查同一入口的权限结果' }))] });
  const targets = clues.map(clue => ({
    id: clue.record.id, key: clue.record.key ?? clue.id, kind: clue.record.kind, clue_id: clue.id,
  }));
  const expected = save('expected', { candidates_revision: candidates.revision, targets });
  const specs = actions.map(item => {
    const required = ['clue-' + item.key + '-claim'];
    const target_keys = clues.filter(clue => clue.action === item.name).map(clue => clue.record.key ?? clue.id);
    return { id: item.key, revision: 1, domain: 'warehouse-permissions', target_keys, role: '仓储岗位',
      prompt: item.name + '需要哪项权限？', prerequisites: [], model_versions: { core: '1.0', wms: '1.0' },
      expected: item.permission, required_clues: required, forbidden_inferences: ['禁止推断运行或其他入口权限'],
      variants: [], checks: { base: { judgment: { permission: item.permission }, required_clues: required } },
      relation_check: { action: item.action.id, phase: item.phase.id, conditions: item.condition,
        expected: [{ id: item.check.id, conditions: item.condition }] } };
  });
  const questions = save('questions', { expected_revision: expected.revision, questions: specs });
  const investigation = join(root, inputs, 'investigation.json');
  put(investigation, { run_id: sourceRun.run_id, inventory_scope: 'warehouse-permissions', questions_revision: questions.revision,
    max_items: 3, lease_seconds: 600, scopes: [{ id: 'permission-review', title: '按入口核对权限', target_keys: targets.map(item => item.key) }] });
  ok(run(['knowledge', 'create']), 'created');
  const claim = run(['knowledge', 'claim', 'codex']);
  assert.equal(claim.scope?.id, 'permission-review', JSON.stringify(claim));
  put(join(root, claim.result_input), {
    findings: clues.map(item => ({ kind: 'rule', title: item.record.name, detail: item.locator, state: 'supported',
      sources: [{ source_id: item.source_id, path: item.path, locator: item.locator }] })),
    knowledge: { schema_version: '2.0', project_id: projectId, base_digest: null, domains: [domain],
      inventory: actions.map(({ claim }) => ({ id: claim.id, kind: 'claim', key: claim.key })),
      records },
    graph,
    answers: specs.map(item => ({ question_id: item.id, variant: 'base',
      judgment: item.checks.base.judgment, citations: item.required_clues })),
  });
  const submitted = run(['knowledge', 'submit', claim.scope.id, claim.token]);
  assert.ok(!['blocked', 'failed'].includes(submitted.status), JSON.stringify(submitted));
  const checked = run(['knowledge', 'check', claim.scope.id]);
  assert.ok(!['blocked', 'failed'].includes(checked.status), JSON.stringify(checked));
  const release = ok(run(['knowledge', 'publish-scope', claim.scope.id]), 'published');
  const published = run(['knowledge', 'read']);
  assert.equal(published.digest, release.knowledge_digest);
  assert.equal(published.coverage_reports?.length, 1, JSON.stringify(published));
  const baseline = { project_id: projectId, revision: published.revision, digest: published.digest };
  const reviews = actions.map(item => {
    const scope = { id: item.key, domain: 'wms', domain_model: { version: domain.version, digest: digest(domain) },
      risk: item.risk.id, purpose: 'development', template_version: '1', judge_version: '1', retrieval_version: '1' };
    const review = { version: 1, id: 'report-' + item.key, revision: 1, baseline, scope,
      inventory: { independence: 'independent', candidates: pinVersion(candidates),
        expected: pinVersion(expected), questions: pinVersion(questions) },
      reviewed_at: now, sources: [{ id: item.evidence.id, revision: 1, digest: item.evidence.sha256 }],
      items: [{ check: item.check.id, status: 'verified', rules: [item.claim.id], evidence: [item.evidence.id] }] };
    return { ...review, digest: digest(review) };
  });
  const issue = actions[1];
  const runtimeScope = { ...reviews[1].scope, id: 'target-deployment', purpose: 'runtime',
    deployment: { build: 'target-not-verified', role: '仓储岗位', configuration: hash('无已核验部署配置') } };
  const runtimePhase = { ...issue.phase, id: 'phase-target-deployment', scope: runtimeScope.id };
  const runtimeCheck = { ...issue.check, id: 'check-target-deployment', phase: runtimePhase.id };
  graph.phases.push(runtimePhase);
  graph.checks.push(runtimeCheck);
  graph.relations.push({ ...issue.relation, id: 'link-target-deployment', from: runtimeCheck.id });
  const { digest: _sourceReview, ...reviewed } = reviews[1];
  const runtimeReview = { ...reviewed, id: 'report-target-deployment', scope: runtimeScope,
    items: [{ ...reviewed.items[0], check: runtimeCheck.id }] };
  reviews.push({ ...runtimeReview, digest: digest(runtimeReview) });
  const bundle = { version: 1, baseline, ...graph, scope_reports: reviews, evaluations: [] };
  put(join(root, 'docs/knowledge/reliability', String(baseline.revision).padStart(16, '0') + '.json'),
    { ...bundle, digest: digest(bundle) });
  const query = actions.slice(0, 2).map((item, index) => ({
    id: index === 0 ? 'read' : 'issue', purpose: 'development', domain: 'wms', text: item.name + '需要哪项权限？',
    lookup: item.claim.name, checks: { report: reviews[index].id, action: item.action.id, phase: item.phase.id, conditions: item.condition },
  }));
  const deployment = { ...query[1], id: 'online', purpose: 'runtime', text: '目标部署环境的签发权限能否采用？',
    checks: { ...query[1].checks, report: runtimeReview.id, phase: runtimePhase.id } };
  const taskFile = join(root, inputs, 'task-warehouse-permissions.json');
  put(taskFile, { questions: [...query, deployment] });
  const trust = join(evidenceDir, 'evaluation-trust.json');
  const reportSeed = { root, baseline, bundleDigest: digest(bundle), actions: actions.map(item => ({
    key: item.key, permission: item.permission, claim: item.claim.id, evidence: item.evidence.id, locator: item.locator,
  })), reviews, query, deployment, trust, git: git(root, 'rev-parse', 'HEAD') };
  put(join(evidenceDir, 'state.json'), reportSeed);
  const context = run(['context', prompt, '--task-id', 'warehouse-permissions', '--read-only', '--max-tokens', '10000']);
  assert.equal(context.git_head, reportSeed.git);
  assertRules(context, reportSeed);
  const subject = basename(root) + '-permissions';
  put(join(evidenceDir, 'policy.json'), {
    subject, permissionVersion: '1', records: records.map(({ id, revision }) => ({ id, revision })),
    checkReports: reviews.map(({ id }) => ({ id, bundleDigest: reportSeed.bundleDigest })),
    taskContexts: [{ id: 'warehouse-permissions', sha256: hash(readFileSync(taskFile)) }],
    cursor_secret: randomBytes(32).toString('hex'),
  });
  put(join(evidenceDir, 'business-prompt.txt'), prompt);
}

const pinVersion = value => ({ version: String(value.revision), digest: value.digest });
let sequence = 1;
function assertRules(context, state) {
  for (const [index, item] of state.actions.slice(0, 2).entries()) {
    const question = context.questions?.[index];
    const hits = question?.evidence ?? context.results?.filter(hit => hit.question_id === question?.id);
    assert.ok(hits?.some(hit => hit.record?.id === item.claim &&
      hit.basis?.some(source => source.id === item.evidence && source.locator === item.locator)),
    JSON.stringify({ item, question, results: context.results }));
    assert.equal(question.coverage.expected, 1, JSON.stringify(question));
  }
}

function scopedReceipt(context, questionId) {
  const question = context.questions.find(item => item.id === questionId);
  const hits = question.evidence ?? context.results.filter(hit => hit.question_id === questionId);
  return { question, hits };
}

function evaluate(root, evidenceDir, erp) {
  const state = json(join(evidenceDir, 'state.json'));
  const policyFile = join(evidenceDir, 'policy.json');
  const policy = json(policyFile);
  const bundle = json(join(root, 'docs/knowledge/reliability', String(state.baseline.revision).padStart(16, '0') + '.json'));
  const verified = join(evidenceDir, 'verification');
  assert.ok(!existsSync(verified), '每个评测目录只执行一轮');
  const run = harness(root, verified);
  const recipient = 'local-cli-receipt-capture';
  const adjudicator = 'deterministic-source-contract-checker';
  const taskArgs = ['context', prompt, '--task-id', 'warehouse-permissions', '--read-only', '--max-tokens', '10000'];
  const baseEnv = { ONTOWICK_EVALUATION_TRUST: state.trust, ONTOWICK_EVIDENCE_MODE: 'compatible' };
  const authorized = (file, extra = {}) => run(taskArgs, {
    extra: { ...baseEnv, ONTOWICK_QUERY_POLICY_FILE: file, ...extra },
  });
  const oracle = routes.slice(0, 2).map(route => sourceContract(erp, route));
  put(join(verified, 'reference-contract.json'), { upstream, oracle,
    method: '由固定 Git 对象重新读取注解与 HTTP 路由；确定性核对，无第二位自由文本评审' });
  for (const [index, review] of state.reviews.slice(0, 2).entries()) {
    const item = state.actions[index];
    const questionId = state.query[index].id;
    const opposite = state.query[1 - index].id;
    const limit = new Date(Date.now() + (index + 1) * 90 * 60_000).toISOString();
    const ledgerFile = join(verified, item.key + '-ledger.json');
    const command = (verb, input, actor = adjudicator, confirmed = false) => run(
      ['evaluation', verb, ...(confirmed ? ['--yes'] : [])], { input, extra: {
        ...baseEnv, ONTOWICK_EVALUATION_LEDGER: ledgerFile, ONTOWICK_EVALUATION_ACTOR: actor,
      } });
    const suite = [false, true].map(injected => ({
      id: injected ? 'missing-evidence' : 'fixed-source',
      unit: { scenario: injected ? '撤去本题唯一可见引用' : '固定版本源码授权',
        phase: item.key, conditions: '本机受控夹具', expected: injected ? '保留待查' : '证据逐条匹配源码' },
      question: state.query[index].text, origin: injected ? 'injection' : 'benchmark', critical: true,
      evidence: [hash(JSON.stringify(oracle[index]))],
    }));
    ok(command('open', { id: 'local-' + item.key, revision: 1, baseline: state.baseline,
      scope: review.scope, risk: bundle.risks.find(risk => risk.id === review.scope.risk), review_digest: review.digest,
      benchmark: review.inventory.questions, policy: { version: '1', digest: hash(candidate + ':local-fixture-source-contract') },
      expires_at: limit, adjudicator, cases: suite }));
    assert.equal(command('publish', {}, adjudicator, true).code, 'EVALUATION_GATE_NOT_MET');
    const positive = run(taskArgs, { extra: baseEnv });
    const limited = join(verified, item.key + '-limited.json');
    put(limited, { ...policy, permissionVersion: 'negative-' + item.key,
      records: policy.records.filter(record => record.id !== item.evidence) });
    const negative = authorized(limited);
    const expected = oracle[index];
    const accepted = scopedReceipt(positive, questionId);
    const denied = scopedReceipt(negative, questionId);
    const other = scopedReceipt(negative, opposite);
    assert.equal(accepted.question.confidence.level, 'A', JSON.stringify(accepted.question));
    assert.equal(denied.question.confidence.may_rely_on_scope, false);
    assert.equal(denied.hits.some(hit => hit.record.id === item.claim), false);
    assert.equal(other.question.coverage.expected, 1, JSON.stringify(other.question));
    const source = accepted.hits.find(hit => hit.record.id === item.claim)?.basis
      .find(ref => ref.id === item.evidence && ref.locator === expected.locator);
    assert.ok(source);
    const text = readFileSync(join(root, source.path), 'utf8');
    assert.equal(hash(text), source.sha256);
    assert.ok(text.includes(expected.method + ' /erp/warehouse/receive' + expected.mapping + ' 要求 `' + expected.permission + '`。'));
    for (const [test, result, inputReceipt] of [[suite[0], accepted, positive], [suite[1], denied, negative]]) {
      const injected = test.origin === 'injection';
      ok(command('freeze', {
        sample: test.id, level: result.question.confidence.level, may_rely_on_scope: result.question.confidence.may_rely_on_scope,
        answer: injected ? '唯一可见引用已撤，当前问题保留待查' : text.trim(),
        gaps: result.question.adoption_checks?.missing?.map(gap => gap.code) ?? [],
        citations: injected ? [] : [source.id], next_action: result.question.confidence.next_action ?? '核对固定源码',
        receipt_digest: hash(JSON.stringify(inputReceipt)),
      }, recipient));
      const blind = ok(command('blind', { sample: test.id }));
      // 只裁定结构化输入、可见引用和源码守卫，明确没有独立人工自由文本裁定。
      ok(command('judge', {
        sample: test.id, blind_digest: blind.blind_digest, usable: !injected,
        factual_error: false, omissions: injected ? 1 : 0, defect_detected: injected,
      }));
    }
    ok(command('publish', {}, adjudicator, true));
    ok(command('report', {}));
  }
  const authority = json(state.trust);
  put(policyFile, { ...policy, evaluationAuthority: authority });
  verify(root, evidenceDir);
}

function verify(root, evidenceDir) {
  const state = json(join(evidenceDir, 'state.json'));
  const authority = json(state.trust);
  const policyFile = join(evidenceDir, 'policy.json');
  const { evaluationAuthority: _authority, ...policy } = json(policyFile);
  assert.equal(authority.entries.length, 2);
  assert.ok(authority.entries.every(entry => entry.baseline.digest === state.baseline.digest));
  const verified = join(evidenceDir, 'readback');
  const run = harness(root, verified);
  const taskArgs = ['context', prompt, '--task-id', 'warehouse-permissions', '--read-only', '--max-tokens', '10000'];
  const baseEnv = { ONTOWICK_EVALUATION_TRUST: state.trust, ONTOWICK_EVIDENCE_MODE: 'compatible' };
  const authorized = (file, extra = {}) => run(taskArgs, {
    extra: { ...baseEnv, ONTOWICK_QUERY_POLICY_FILE: file, ...extra },
  });
  const healthy = authorized(policyFile);
  // 受限查询按契约抹去 Git 信息；由同一工作树的所有者预检固定版本。
  const ownerReadback = run(taskArgs, { extra: baseEnv });
  assert.equal(ownerReadback.git_head, state.git);
  assert.equal(git(root, 'rev-parse', 'HEAD'), state.git);
  assertRules(healthy, state);
  assert.deepEqual(healthy.questions.map(item => item.confidence.may_rely_on_scope), [true, true, false]);
  assert.equal(healthy.questions[2].confidence.reason, 'RUNTIME_OBSERVATION_REQUIRED');
  put(join(verified, 'authorized-source-and-runtime.json'), healthy);
  const earliest = authority.entries.map(entry => entry.report.expires_at).sort()[0];
  const expiryClock = 'data:text/javascript,' + encodeURIComponent(
    'globalThis.Date=class extends Date { constructor(...args){ super(...(args.length?args:[' + JSON.stringify(earliest) +
    '])); } static now(){return +new Date();} };');
  const expired = authorized(policyFile, { NODE_OPTIONS: '--import=' + expiryClock });
  assert.deepEqual(expired.questions.map(item => item.confidence.may_rely_on_scope), [false, true, false]);
  assert.equal(expired.questions[0].confidence.assessment.reason, 'EVALUATION_OUTSIDE_VALIDITY');
  put(join(verified, 'expiry-only-read.json'), expired);
  for (const [index, item] of state.actions.slice(0, 2).entries()) {
    const deniedPath = join(verified, item.key + '-revoked.json');
    put(deniedPath, { ...policy, evaluationAuthority: authority, permissionVersion: 'revoked-' + item.key,
      records: policy.records.filter(record => record.id !== item.evidence && record.id !== item.claim) });
    const result = authorized(deniedPath);
    assert.equal(result.questions[index].confidence.may_rely_on_scope, false);
    assert.equal(result.questions[1 - index].confidence.may_rely_on_scope, true);
    assert.ok(!JSON.stringify(result).includes(item.evidence));
  }
  finishCases(root, verified, state, run, baseEnv);
}

function finishCases(root, verified, state, run, extra) {
  const path = 'docs/product/permission-notes.txt';
  const notes = join(root, path);
  if (!existsSync(notes)) put(notes, '权限核对笔记，待补充。\n');
  const baseline = readFileSync(notes, 'utf8');
  const mapping = state.query.map((question, index) => ({
    question: question.id, rules: [{ rule: state.actions[index].claim, evidence: [state.actions[index].evidence] }],
  }));
  for (const runCase of ['complete', 'missing-read', 'missing-issue', 'with-runtime']) {
    const task = 'permissions-' + runCase;
    const input = join(root, inputs, 'task-' + task);
    const questions = (runCase === 'with-runtime' ? [...state.query, state.deployment] : state.query)
      .map(question => ({ ...question, verify_answer: true }));
    put(input + '.json', { mode: 'change', paths: [path], questions });
    const context = run(['context', prompt, '--task-id', task], { extra });
    assert.equal(context.task_id, task, JSON.stringify(context));
    const contents = '隔离验收记录 ' + runCase + '\n';
    const submitted = mapping.filter(item => runCase !== 'missing-' + item.question);
    try {
      put(notes, contents);
      put(input + '.first.json', { checkpoint: context.checkpoint, status: 'completed', summary: '核验本地权限引用',
        files: { [path]: hash(contents) }, checks: [{ path, expected: contents.trim(), actual: readFileSync(notes, 'utf8').trim() }],
        answer_evidence: submitted });
      const result = run(['finish', task, '--attempt', 'first'], { extra });
      put(join(verified, 'finish-' + runCase + '.json'), result);
      if (runCase === 'complete') {
        assert.equal(result.status, 'completed', JSON.stringify(result));
        assert.deepEqual(result.adoption.map(item => [item.status, item.evidence]), mapping.map(item => ['adoptable', item.rules]));
      } else {
        assert.equal(result.status, 'needs_agent', JSON.stringify(result));
        const rejected = runCase === 'with-runtime' ? 'online' : runCase.slice('missing-'.length);
        assert.equal(result.adoption.find(item => item.question === rejected).status, 'review_required');
        assert.equal(result.adoption.find(item => item.question === rejected).gaps[0].code,
          runCase === 'with-runtime' ? 'RUNTIME_OBSERVATION_REQUIRED' : 'ANSWER_RULE_EVIDENCE_REQUIRED');
        assert.ok(result.adoption.filter(item => item.question !== rejected).every(item => item.status === 'adoptable'));
      }
    } finally { put(notes, baseline); }
  }
}

function finishNativeAnswer(root, evidenceDir, answerFile) {
  const state = json(join(evidenceDir, 'state.json'));
  const answer = readFileSync(answerFile, 'utf8');
  const mapping = state.query.map((question, index) => {
    const item = state.actions[index];
    const relevant = answer.split(/\r?\n/).find(line => line.includes(item.permission) &&
      [item.evidence, item.locator, 'rules/' + item.key + '.md'].some(reference => line.includes(reference)) &&
      !state.actions.some(other => other.key !== item.key && line.includes(other.permission)));
    assert.ok(relevant, '宿主答复缺少单独匹配的权限及其引用：' + question.id);
    return { question: question.id, rules: [{ rule: item.claim, evidence: [item.evidence] }] };
  });
  const run = harness(root, join(evidenceDir, 'native-finish'));
  const extra = { ONTOWICK_EVALUATION_TRUST: state.trust, ONTOWICK_EVIDENCE_MODE: 'compatible' };
  const task = 'permissions-native-answer';
  const input = join(root, inputs, 'task-' + task);
  const path = 'docs/product/permission-notes.txt';
  const notes = join(root, path);
  const baseline = readFileSync(notes, 'utf8');
  assert.ok(!existsSync(input + '.json'), '该宿主答复已登记');
  const questions = state.query.map(question => ({ ...question, verify_answer: true }));
  put(input + '.json', { mode: 'change', paths: [path], questions });
  const context = run(['context', prompt, '--task-id', task], { extra });
  assert.equal(context.task_id, task, JSON.stringify(context));
  const content = '隔离验收答复 SHA-256 ' + hash(answer) + '\n';
  try {
    put(notes, content);
    put(input + '.first.json', { checkpoint: context.checkpoint, status: 'completed', summary: '核验宿主两条权限及实际引用',
      files: { [path]: hash(readFileSync(notes)) }, checks: [{ path, expected: content.trim(), actual: readFileSync(notes, 'utf8').trim() }],
      answer_evidence: mapping });
    const result = run(['finish', task, '--attempt', 'first'], { extra });
    put(join(evidenceDir, 'native-finish', 'receipt.json'), result);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.deepEqual(result.adoption.map(item => [item.status, item.evidence]), mapping.map(item => ['adoptable', item.rules]));
  } finally { put(notes, baseline); }
}

const [mode, projectArg, proofArg, erpArg, sourceArg] = process.argv.slice(2);
assert.ok(mode && projectArg && proofArg, '用法：脚本 <prepare|evaluate|verify|finish-native> <宿主目录> <证据目录> [...]');
const root = resolve(projectArg);
const proof = resolve(proofArg);
assert.ok(relative(root, proof).startsWith('..'), '评分和原始证据必须放在宿主项目之外');
if (mode === 'prepare') {
  const { digest } = await import(pathToFileURL(join(resolve(sourceArg), 'dist/schema/knowledge.js')));
  prepare(root, resolve(erpArg), proof, digest);
} else if (mode === 'evaluate') {
  evaluate(root, proof, resolve(erpArg));
} else if (mode === 'verify') {
  verify(root, proof);
} else if (mode === 'finish-native') {
  finishNativeAnswer(root, proof, resolve(erpArg));
} else {
  assert.fail('未知模式');
}
