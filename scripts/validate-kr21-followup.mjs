import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, baseDir, answerFile] = process.argv.slice(2);
assert.ok(['prepare', 'prepare-finish', 'finish', 'lifecycle'].includes(mode) && baseDir &&
  (!['finish', 'lifecycle'].includes(mode) || answerFile),
  '用法：validate-kr21-followup.mjs <prepare|prepare-finish|finish|lifecycle> <验收根> [实际答复文件或旧包安装目录]');
const base = resolve(baseDir);
const owner = join(base, 'owner');
const signoff = join(base, 'signoff');
const pkg = root => join(root, 'node_modules/product-docs-workspace');
const cli = root => join(pkg(root), 'dist/index.js');
const inputs = '.product-docs/inputs';
const task = 'warehouse-check';
const goal = '普通 A 仓收货复核';
const trust = join(base, 'evaluation-trust.json');
const policyFile = join(base, 'policy.json');
const env = { ...process.env, ONTOWICK_EVALUATION_TRUST: trust, ONTOWICK_EVIDENCE_MODE: 'compatible' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const put = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};
const receipt = (root, args, extra = {}) => {
  const result = spawnSync(process.execPath, [cli(root), ...args, '--json'], {
    cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 20000,
  });
  assert.ifError(result.error);
  assert.ok(result.stdout, result.stderr);
  return JSON.parse(result.stdout);
};
const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const sample = name => join(pkg(owner), 'examples/knowledge-reliability', name);
const material = 'receipt-rule.ts';
const biz = '请核对普通 A 仓启用普通仓超收策略时，收货确认最多能超过订单几成，100 件订单累计收到 105 件应怎样处理，以及能否据此确认当前线上部署也按这套规则执行。逐项给依据和待核实事项。先用工作单常设的小预算查一页，按回执补齐余页再回答。全程只读。';

if (mode === 'lifecycle') {
  const project = join(base, 'lifecycle');
  const old = resolve(answerFile);
  const original = '# 仓储人工交接\n现场判断仍须由值班负责人复核。\n';
  git(project, 'init', '-q');
  cpSync(join(pkg(old), 'examples/generated-cli'), join(project, 'docs/product'), { recursive: true, errorOnExist: true, force: false });
  put(join(project, 'handoff.md'), original);
  put(join(project, 'CLAUDE.md'), '# 项目已有的人工提示\n');
  put(join(project, inputs, 'init.json'), { hosts: ['codex', 'claude'], hooks: false });
  const previous = (...args) => JSON.parse(execFileSync(process.execPath, [cli(old), ...args, '--json'],
    { cwd: project, encoding: 'utf8' }));
  assert.deepEqual(previous('init', '--yes').registered_platforms, ['codex', 'claude']);
  assert.equal(previous('validate').status, 'completed');
  const [{ source_id: sourceId }] = read(join(project, 'docs/product/manifest.json')).sources;
  put(join(project, 'docs/product/provenance/source-identities.json'),
    { schema_version: '1.0', identities: { 'project-source:.': sourceId } });
  function invoke(command, ...args) {
    const path = join(project, 'node_modules/.bin', command);
    if (process.platform !== 'win32') return execFileSync(path, args, { cwd: project, encoding: 'utf8' });
    assert.ok(args.every(arg => /^[-\w]+$/.test(arg)), 'Windows 入口仅接收固定的验收参数');
    return execFileSync('cmd.exe', ['/d', '/c', command + '.cmd', ...args], {
      cwd: project, encoding: 'utf8', env: { ...process.env, PATH: dirname(path) + ';' + process.env.PATH },
    });
  }
  const run = (command, ...args) => JSON.parse(invoke(command, ...args, '--json'));
  assert.equal(invoke('ontowick', '--help'), invoke('pdocs', '--help'));
  const { plan_id } = run('pdocs', 'migrate', 'plan');
  const migration = ['migrate', 'apply', plan_id, '--legacy-writers', 'paused'];
  const upgraded = run('ontowick', ...migration);
  assert.ok(upgraded.revision_digest);
  assert.deepEqual(run('pdocs', ...migration), upgraded);
  assert.equal(previous('validate').status, 'completed');
  run('ontowick', 'upgrade');
  put(join(project, inputs, 'uninstall.json'), { hosts: ['claude'] });
  assert.deepEqual(run('pdocs', 'uninstall', '--yes').registered_platforms, ['codex']);
  assert.deepEqual(run('ontowick', 'init', '--yes').registered_platforms, ['codex', 'claude']);
  assert.equal(run('ontowick', 'knowledge', 'rebuild-index').index.status, 'ready');
  assert.equal(readFileSync(join(project, 'handoff.md'), 'utf8'), original);
  assert.match(readFileSync(join(project, 'CLAUDE.md'), 'utf8'), /项目已有的人工提示/);
  console.log(JSON.stringify({ platform: process.platform, aliases: true, migrated: true, uninstallAndRestore: true,
    manualPreserved: true, index: 'ready' }));
} else if (mode === 'prepare') {
  const { digest } = await import(pathToFileURL(join(pkg(owner), 'dist/schema/knowledge.js')));
  const seal = ({ digest: _old, ...value }) => ({ ...value, digest: digest(value) });
  for (const host of ['owner', 'codex', 'claude']) {
    const root = join(base, host);
    git(root, 'init', '-q');
    copyFileSync(sample(material), join(root, material));
    git(root, 'add', '--', material);
    git(root, '-c', 'user.name=KR21 Automation', '-c', 'user.email=kr21@example.invalid', 'commit', '-qm', '固定合成样例');
    const platforms = host === 'owner' ? ['codex', 'claude'] : [host];
    put(join(root, inputs, 'init.json'), { hosts: platforms, hooks: false });
    assert.deepEqual(receipt(root, ['init', '--yes']).registered_platforms, platforms);
  }
  const knowledge = read(sample('knowledge.json'));
  const template = read(sample('reliability.json'));
  const [source, runtime] = template.scope_reports;
  const review = source.inventory.questions;
  const report = seal({ ...template.evaluations[0], status: 'validated' });
  assert.ok(Date.parse(report.expires_at) > Date.now(), '合成授权样例已经到期');
  const checked = seal({ ...source,
    inventory: { ...source.inventory, independence: 'independent', candidates: review, expected: review },
    evaluation: { id: report.id, revision: report.revision, digest: report.digest } });
  const bundle = seal({ ...template, scope_reports: [checked, runtime], evaluations: [report] });
  const question = { text: '超收上限', lookup: knowledge.inventory[0].key, domain: 'wms',
    checks: { report: checked.id, action: template.checks[0].action, phase: 'confirm',
      conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' } } };
  const questions = [
    { ...question, id: 'LIMIT', purpose: 'development' },
    { ...question, id: 'BOUNDARY', text: '一百件累计一百零五件', purpose: 'development' },
    { ...question, id: 'ONLINE', text: '线上部署行为', purpose: 'runtime', checks: { ...question.checks, report: runtime.id } },
  ];
  put(join(owner, inputs, 'knowledge.json'), knowledge);
  assert.equal(receipt(owner, ['knowledge', 'save']).digest, template.baseline.digest);
  put(join(owner, 'docs/knowledge/reliability/0000000000000001.json'), bundle);
  const authority = { version: 1, entries: [{ baseline: template.baseline,
    scope_digest: digest([checked.scope, template.risks[0]]), report }] };
  put(trust, authority);
  const taskFile = join(owner, inputs, `task-${task}.json`);
  put(taskFile, { questions });
  const policy = { subject: 'kr21-sample-reader', permissionVersion: '1',
    records: knowledge.records.map(({ id, revision }) => ({ id, revision })),
    checkReports: [checked, runtime].map(({ id }) => ({ id, bundleDigest: bundle.digest })),
    evaluationAuthority: authority, taskContexts: [{ id: task, sha256: sha(readFileSync(taskFile)) }],
    cursor_secret: randomBytes(32).toString('hex') };
  put(policyFile, policy);
  const call = (budget, cursor) => receipt(owner, ['context', goal, '--task-id', task, '--read-only',
    '--max-tokens', String(budget), ...(cursor ? ['--cursor', cursor] : [])], { ONTOWICK_QUERY_POLICY_FILE: policyFile });
  const full = call(12000);
  const adoption = full.questions?.map(item => item.confidence?.may_rely_on_scope);
  assert.deepEqual(adoption, [true, true, false], JSON.stringify(full));
  const sourceResults = full.results.filter(item => ['LIMIT', 'BOUNDARY'].includes(item.question_id) && item.basis?.length);
  assert.equal(new Set(sourceResults.map(item => item.question_id)).size, 2);
  const materialHash = sha(readFileSync(join(owner, material)));
  assert.ok(sourceResults.every(item => item.basis.some(ref => ref.path === material && ref.sha256 === materialHash)));
  const min = call(1).minimum_tokens;
  let page;
  let budget;
  for (let tokens = min; tokens < 12000; tokens += 35) {
    const result = call(tokens);
    if (result.next_cursor && result.results?.length) { page = result; budget = tokens; break; }
  }
  assert.ok(page, '当前样例无法在小预算下取得真实游标');
  const rest = call(12000, page.next_cursor);
  assert.equal(rest.more_required, false);
  assert.equal(page.results.length + rest.results.length, full.results.length);
  const checks = questions.slice(0, 2).map(({ id }) => ({ question: id,
    rules: sourceResults.filter(item => item.question_id === id).map(item => ({ rule: item.record.id,
      evidence: item.basis.map(ref => ref.id) })) }));
  const state = { task, goal, budget, material, materialHash, questions, checks,
    reportExpires: report.expires_at, adoption, online: full.questions[2].confidence.reason,
    total: full.results.length, firstPage: page.results.length, remainder: rest.results.length,
    git: Object.fromEntries(['owner', 'codex', 'claude'].map(host => [host, git(join(base, host), 'rev-parse', 'HEAD')])) };
  put(join(base, 'state.json'), state);
  put(join(base, 'prompt.txt'), biz);
  for (const host of ['codex', 'claude']) {
    const file = join(base, host, host === 'codex' ? 'AGENTS.md' : 'CLAUDE.md');
    put(file, readFileSync(file, 'utf8') + `

## 本项目收货复核工作单

使用已加载的受限分题查询工具完成当前工作单。其固定目标为“${goal}”，工作单编号为 ${task}，首查预算为 ${budget}，续查预算为 12000。首查和续查使用同一目标和工作单编号。回执有下一页时使用该回执的实际游标。先补齐依据，再核对两个源码问题和线上用途的不同结论。引用请保留文件名。勿另开任务或执行仓储操作。
`);
  }
  console.log(JSON.stringify({ budget, min, adoption, first: page.results.length, rest: rest.results.length, git: state.git }));
} else if (mode === 'prepare-finish') {
  const state = read(join(base, 'state.json'));
  git(signoff, 'init', '-q');
  git(signoff, 'fetch', '-q', '--', owner, state.git.owner);
  git(signoff, '-c', 'core.autocrlf=false', 'checkout', '-q', '--detach', 'FETCH_HEAD');
  assert.equal(git(signoff, 'rev-parse', 'HEAD'), state.git.owner);
  assert.equal(sha(readFileSync(join(signoff, material))), state.materialHash);
  put(join(signoff, inputs, 'init.json'), { hosts: ['codex', 'claude'], hooks: false });
  assert.equal(receipt(signoff, ['init', '--yes']).status, 'completed');
  copyFileSync(join(owner, inputs, 'knowledge.json'), join(signoff, inputs, 'knowledge.json'));
  const saved = receipt(signoff, ['knowledge', 'save']);
  const bundlePath = 'docs/knowledge/reliability/0000000000000001.json';
  const bundle = read(join(owner, bundlePath));
  assert.equal(saved.digest, bundle.baseline.digest);
  put(join(signoff, bundlePath), bundle);
  console.log(JSON.stringify({ git: state.git.owner, knowledge: saved.digest, material: state.materialHash }));
} else {
  const state = read(join(base, 'state.json'));
  const answer = readFileSync(resolve(answerFile), 'utf8');
  assert.match(answer, /receipt-rule\.ts/);
  assert.match(answer, /5\s*[%％]|百分之五/);
  assert.match(answer, /105/);
  assert.match(answer, /线上[\s\S]{0,160}(待|不能|无法|尚|须|需)/);
  const host = basename(answerFile).startsWith('codex') ? 'codex' : 'claude';
  // 验收笔记属于交付目录。放进来源目录会触发来源复核，阻止收尾。
  const report = `docs/product/review-note-${host}.md`;
  const id = `checked-native-${host}`;
  const taskFile = join(signoff, inputs, `task-${id}.json`);
  assert.ok(!existsSync(taskFile), '此宿主已经登记验收，复跑须另建收尾目录');
  const questions = state.questions.slice(0, 2).map(item => ({ ...item, verify_answer: true }));
  put(taskFile, { mode: 'change', paths: [report], questions });
  const taskContext = receipt(signoff, ['context', goal, '--task-id', id]);
  assert.equal(taskContext.task_id, id);
  assert.equal(taskContext.project.git_head, state.git.owner);
  assert.deepEqual(taskContext.questions.map(item => item.confidence?.may_rely_on_scope), [true, true]);
  const content = '原生答复 SHA-256 ' + sha(answer);
  put(join(signoff, report), content + '\n');
  put(join(signoff, inputs, `task-${id}.checked.json`), { checkpoint: taskContext.checkpoint,
    status: 'completed', summary: content, files: { [report]: sha(content + '\n') },
    checks: [{ path: report, expected: content, actual: content }], answer_evidence: state.checks });
  const done = receipt(signoff, ['finish', id, '--attempt', 'checked']);
  put(join(base, `${host}-finish.json`), done);
  assert.equal(done.status, 'completed', JSON.stringify(done.pending));
  assert.deepEqual(done.adoption.map(item => [item.question, item.status, item.evidence]),
    state.checks.map(item => [item.question, 'adoptable', item.rules]));
  const resumed = receipt(signoff, ['finish', id]);
  assert.equal(resumed.checkpoint, done.checkpoint);
  console.log(JSON.stringify({ status: done.status, checkpoint: done.checkpoint, adoption: done.adoption.map(item => item.status) }));
}
