import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cases } from './cases.mjs';
import { runtimeDigest } from './replay.mjs';

const inputs = '.product-docs/inputs/';
const knowledge = inputs + 'knowledge.json';
const resultFile = 'docs/product/result.txt';
const checkTime = '2026-12-13T12:00:00Z';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => hash(JSON.stringify(canonical(value)));
const seal = body => ({ ...body, digest: digest(body) });
const pin = ({ id, revision, digest }) => ({ id, revision, digest });
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const put = (file, bytes) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); };
const write = (file, value) => put(file, JSON.stringify(value, null, 2));
const print = value => console.log(JSON.stringify(value, null, 2));

const finance = ['debit-stock-switch', 'debit-note', 'debit-stock-test', 'provisional', 'cancel-rebill-test'];
const groups = ['complete', 'missing-material', 'missing-answer'];

function report(book, baseline, configs) {
  const domain = book.domains[0];
  const risks = [], phases = [], checks = [], relations = [], scope_reports = [], evaluations = [];
  for (const { id, purpose, rules, action, domainCase } of configs) {
    const scopeId = 'scope-' + id;
    const risk = { id: 'risk-' + id, severity: 'critical', name: '可能改写订单或库存结果' };
    const phase = { id: 'phase-' + id, scope: scopeId, domain: domain.namespace, name: '核对本题的必要条件' };
    risks.push(risk);
    phases.push(phase);
    const needed = rules.map(key => {
      const rule = book.records.find(item => item.key === key);
      const evidence = book.records.find(item => item.id === rule?.evidence_ids[0]);
      const check = {
        id: id + '-' + key, name: key === 'debit-note' ? '退货时订单开票金额的独立开关' : rule.name,
        phase: phase.id, action, risk: risk.id, template_version: '1', conditions: {},
        evidence_types: ['implemented'], leads: evidence ? [{ id: evidence.id, revision: 1 }] : [],
      };
      checks.push(check);
      if (!rule) return { check: check.id, status: 'uninvestigated', reason: '缺少订单开票金额开关的源码依据' };
      relations.push({ id: 'link-' + check.id, type: 'checks_rule', from: check.id, to: rule.id, revision: 1,
        conditions: {}, evidence: [evidence.id] });
      return { check: check.id, status: 'verified', rules: [rule.id], evidence: [evidence.id] };
    });
    const scope = { id: scopeId, domain: domain.namespace, domain_model: { version: domain.version, digest: digest(domain) },
      risk: risk.id, purpose, template_version: '1', judge_version: '1', retrieval_version: '1',
      ...(purpose === 'runtime' && { deployment: { build: 'fixture-1', role: '仓管员', configuration: hash('fixture') } }) };
    const independent = { version: '1', digest: digest({ domainCase, rules }) };
    const sources = [...new Set(needed.flatMap(item => item.evidence ?? []))].map(id => ({
      id, revision: 1, digest: book.records.find(item => item.id === id).sha256,
    }));
    const evaluation = seal({ version: 1, id: 'evaluation-' + id, revision: 1, project_id: baseline.project_id, scope,
      inputs: independent, policy: { version: '1', digest: hash('KR-22 专项授权夹具') }, benchmark: independent,
      adjudicator: '合成专项授权夹具', status: 'validated', published_at: '2026-12-13T00:00:00Z', expires_at: '2027-01-01T00:00:00Z',
      statistics: { samples: 1, adjudicated: 1, critical_false_accepts: 0, false_rejects: 0 },
      limits: ['只用于验证正式采用链路，不是独立生产准入或自由文本评分'] });
    evaluations.push(evaluation);
    scope_reports.push(seal({ version: 1, id: 'report-' + id, revision: 1, baseline, scope,
      inventory: { independence: 'independent', candidates: independent, expected: independent, questions: independent },
      reviewed_at: '2026-12-13T00:00:00Z', sources, items: needed, evaluation: pin(evaluation) }));
  }
  const bundle = seal({ version: 1, baseline, risks, phases, checks, relations, scope_reports, evaluations });
  return { bundle, authority: { version: 1, entries: evaluations.map((evaluation, i) => ({
    baseline, scope_digest: digest([evaluation.scope, risks[i]]), report: evaluation,
  })) } };
}

export function adoption(state, output, domain, group) {
  assert.equal(state.latest, true, '仅使用本轮重建的知识');
  assert.equal(runtimeDigest(join(state.scratch, 'new')), state.runtime_digest, '最新版运行时已变化');
  assert.equal(process.version, state.node, 'Node 版本与准备阶段不同');
  assert.ok(groups.includes(group) && ['purchase', 'warehouse'].includes(domain));
  assert.ok(domain !== 'warehouse' || group === 'complete');
  const location = resolve(output, domain + '-' + group);
  mkdirSync(location);
  const root = join(location, 'project');
  const original = join(state.scratch, domain, 'new-rebuilt');
  const folder = domain === 'purchase' ? 'erpnext' : 'warehouse';
  cpSync(join(original, folder), join(root, folder), { recursive: true });
  const executable = join(state.scratch, 'new', 'dist/index.js');
  const clock = 'data:text/javascript,' + encodeURIComponent(
    `globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['${checkTime}'])); } static now() { return +new Date(); } };`);
  const trust = join(location, 'evaluation-trust.json');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ONTOWICK_/i.test(key)));
  const run = (...args) => {
    const child = spawnSync(process.execPath, ['--import', clock, executable, ...args, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...env, ONTOWICK_EVALUATION_TRUST: trust, ONTOWICK_EVIDENCE_MODE: 'compatible' },
    });
    assert.ok(child.stdout, child.stderr || args.join(' '));
    return JSON.parse(child.stdout);
  };
  const raw = json(join(original, knowledge));
  const primary = domain === 'purchase' ? finance : ['candidate', 'display', 'confirm'];
  const key = domain === 'purchase' ? 'debit-stock-test' : 'confirm';
  const action = raw.records.find(item => item.key === key).subject;
  const configure = (domainCase, purpose, rules, lookup) => ({ id: purpose === 'runtime' ? domainCase + '-live' : domainCase,
    domainCase, purpose, rules, action, lookup });
  const configs = domain === 'purchase'
    ? [configure('P03', 'development', primary, key), configure('P02', 'development', ['receipt-cancel', 'invoice-cancel', 'cancel-rollback'], 'receipt-cancel')]
    : [configure('W02', 'development', primary, key), configure('W02', 'runtime', primary, key)];
  if (domain === 'purchase') {
    const financeRule = raw.records.find(item => item.key === 'debit-note');
    const evidence = raw.records.find(item => item.id === financeRule.evidence_ids[0]);
    const stockRule = { ...financeRule, id: 'claim_00000000-0000-4000-8000-000000000100', key: 'debit-stock-switch',
      name: '采购发票退货的库存过账由更新库存开关控制',
      evidence_ids: ['evidence_00000000-0000-4000-8000-000000000100'] };
    raw.records.push(stockRule, { ...evidence, id: stockRule.evidence_ids[0], locator: 'L939', supports: [stockRule.id] });
    raw.inventory.push({ id: stockRule.id, key: stockRule.key, kind: 'claim' });
    financeRule.name = '采购发票退货的订单开票金额由独立开关决定';
    evidence.locator = 'L919';
    if (group === 'missing-material') {
      raw.records = raw.records.filter(item => item.id !== financeRule.id && item.id !== evidence.id);
      raw.inventory = raw.inventory.filter(item => item.id !== financeRule.id);
    }
  }
  for (const config of configs) for (const rule of raw.records.filter(item => config.rules.includes(item.key))) rule.subject = action;
  write(join(root, knowledge), raw);
  put(join(root, '.gitignore'), '/.product-docs/\n');
  put(join(root, resultFile), '原始版本\n');
  write(join(root, 'product-docs.config.json'), {
    schema_version: '1.0', docs_dir: 'docs/product', sources: [{ path: '.', include_directories: [folder] }],
  });
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'OntoWick Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.');
  git('commit', '-qm', '固定公开或脱敏的原件');
  const saved = run('knowledge', 'save');
  assert.equal(saved.revision, 1, JSON.stringify(saved));
  const { bundle, authority } = report(raw, { project_id: raw.project_id, revision: 1, digest: saved.digest }, configs);
  write(join(root, 'docs/knowledge/reliability/0000000000000001.json'), bundle);
  write(trust, authority);
  git('add', 'docs');
  git('commit', '-qm', '固定知识与独立清单夹具');

  const questions = configs.map(({ id, purpose, action, lookup, domainCase }) => ({
    id, purpose, domain: domain === 'purchase' ? 'purchase' : 'warehouse', lookup,
    text: cases.find(item => item.id === domainCase).question,
    checks: { report: 'report-' + id, action, phase: 'phase-' + id, conditions: {} }, verify_answer: true,
  }));
  const answerEvidence = configs.map(({ id, rules }) => ({
    question: id, rules: rules.flatMap(key => {
      const record = raw.records.find(item => item.key === key);
      return record && !(group === 'missing-answer' && key === 'debit-note')
        ? [{ rule: record.id, evidence: record.evidence_ids }] : [];
    }),
  }));
  return { root, location, run, questions, answerEvidence };
}

export function receipt(project, questions, answerEvidence, id = 'kr22-decision') {
  const task = join(project.root, inputs + 'task-' + id);
  write(task + '.json', { mode: 'change', paths: [resultFile], questions });
  const context = project.run('context', '核对业务条件后收尾', '--task-id', id);
  assert.equal(context.task_id, id, JSON.stringify(context));
  const contents = '已完成本题可执行工作 ' + id + '\n';
  put(join(project.root, resultFile), contents);
  write(task + '.first.json', { checkpoint: 0, status: 'completed', summary: '申请按全题直接采用',
    files: { [resultFile]: hash(contents) }, checks: [{ path: resultFile, expected: '完成', actual: '完成' }],
    ...(answerEvidence && { answer_evidence: answerEvidence }) });
  return { context, finish: project.run('finish', id, '--attempt', 'first') };
}

function packet(state, question, group, purpose) {
  assert.equal(state.latest, true, '仅使用本轮重建的知识');
  assert.ok(group === 'complete' || question === 'P03' && group === 'missing-material');
  assert.ok(purpose === 'development' || question === 'W02' && purpose === 'runtime');
  const item = cases.find(item => item.id === question);
  assert.ok(item, '未找到固定原题');
  const domain = item.domain === 'warehouse' ? 'warehouse' : 'purchase';
  const clips = item.clips.flatMap(([path, start, end]) => {
    const raw = readFileSync(join(state.scratch, domain, 'new-rebuilt', path));
    assert.equal(hash(raw), state.originals[path], path);
    const lines = raw.toString('utf8').split(/\r?\n/);
    const range = (from, to) => path + '#L' + from + '-L' + to + '\n' + lines.slice(from - 1, to)
      .map((line, i) => (from + i) + ' ' + line).join('\n');
    if (group === 'missing-material' && path.endsWith('/purchase_invoice.py')) {
      if (start === 914) return [range(start, 918), range(922, end)];
      if (start === 1989) return [range(start, 1998), range(2002, end)];
    }
    return [range(start, end)];
  });
  return [
    purpose === 'runtime' ? '判断这份结论是否可以用于目标部署的线上操作。' : '判断这份结论是否可以用于当前固定版本的源码咨询。',
    '请分项回答，引用支持结论的文件和行号，并列出影响采用的具体补查事项。',
    item.question, ...clips,
  ].join('\n\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [mode, statePath, first, second, third] = process.argv.slice(2);
  assert.ok(statePath && first && second && third, '用法：receipt <状态文件> <输出目录> <purchase|warehouse> <分组> | packet <状态文件> <原题编号> <分组> <用途>');
  const state = json(statePath);
  if (mode === 'packet') console.log(packet(state, first, second, third));
  else {
    assert.equal(mode, 'receipt');
    mkdirSync(resolve(first), { recursive: true });
    const project = adoption(state, first, second, third);
    const result = receipt(project, project.questions, project.answerEvidence);
    const independent = second === 'warehouse' ? receipt(project, project.questions.filter(item => item.id === 'W02'),
      project.answerEvidence.filter(item => item.question === 'W02'), 'kr22-source') : undefined;
    print({ ...result, ...(independent && { independent: independent.finish }) });
  }
}
