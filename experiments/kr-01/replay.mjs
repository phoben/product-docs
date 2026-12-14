import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { score } from './score.mjs';
import { baseline, digests, readFrozen, sha256 } from './frozen.mjs';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const subjectEnvironment = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => /^(SystemRoot|WINDIR|TEMP|TMP|TMPDIR|USERPROFILE|HOME)$/i.test(name)));
const book = JSON.parse(readFrozen('../../fixtures/kr-01/legacy-book.json'));
const questionBytes = readFrozen('../../fixtures/kr-01/questions.json');
const questions = JSON.parse(questionBytes);

function execute(command, args, cwd, options = {}) {
  const child = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 30_000, ...options });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr + child.stdout);
  return child.stdout;
}

function seed(project, book) {
  const predicates = [];
  const inventory = [];
  const records = [];
  const time = '2020-01-01T00:00:00Z';
  for (const [index, rule] of book.rules.entries()) {
    const id = kind => kind + '_00000000-0000-4000-a000-' + String(index + 1).padStart(12, '0');
    const record = (kind, name) => ({ schema_version: '2.0', kind, id: id(kind), name, revision: 1, lifecycle: 'active' });
    const path = rule.key + '.md';
    const bytes = rule.title + '\n';
    writeFileSync(join(project, path), bytes);
    const predicate = 'warehouse:' + rule.key.replaceAll('-', '_');
    predicates.push({ id: predicate, subject_kind: 'action', range: 'boolean',
      cardinality: { min: 1, max: 1 }, qualifiers: {} });
    inventory.push({ key: rule.key, id: id('claim'), kind: 'claim' });
    records.push(
      record('action', '脱敏动作 ' + rule.key),
      { ...record('evidence', '脱敏依据 ' + rule.key), source_id: rule.key, source_version: book.version,
        path, locator: '全文', sha256: sha256(bytes), supports: [id('claim')], collected_at: time, method: 'fixture' },
      { ...record('claim', rule.title), key: rule.key, subject: id('action'), predicate, value: true,
        model_versions: { core: '1.0', warehouse: book.version }, conditions: {}, perspective: 'required',
        valid_time: { from: time, to: null }, record_time: { from: time, to: null }, evidence_ids: [id('evidence')] },
    );
  }
  mkdirSync(join(project, '.product-docs/inputs'), { recursive: true });
  writeFileSync(join(project, '.product-docs/inputs/knowledge.json'), JSON.stringify({
    schema_version: '2.0', project_id: 'project_00000000-0000-4000-a000-000000000001', base_digest: null,
    domains: [{ namespace: 'warehouse', version: book.version, requires: { core: '1.0' }, predicates }],
    inventory, records,
  }));
}

function claims(hits, book) {
  return hits.filter(({ record, basis }) => record.kind === 'claim' && book.rules.some(rule =>
    rule.key === record.key && rule.title === record.name && basis?.some(source =>
      source.path === rule.key + '.md' && source.source_version === book.version
      && source.sha256 === sha256(rule.title + '\n')))).map(({ record }) => record.key);
}

// 独立裁定认领旧回执中实际交付的事实。选位概述中的用途不计为确认规则。
const legacyStatements = {
  remaining: [['Q1', 'remaining', 'R01-remaining', ['剩余量为80', '保留原计划和原执行量']]],
  pending: [['Q2', 'pending', 'R01-pending', ['物理去向必须为上架', '状态为planned或doing', '待上架余量大于零']]],
  selection: [
    ['V02-candidate', 'candidate', 'R01-candidate', ['已提交入库才能选位', '候选库位属于原仓', '候选库位已启用']],
    ['V02-display', 'display', 'R01-display', ['回显清理上次任务执行身份']],
  ],
  'unit-target': [['Q4', 'continue', 'R01-continue', ['续交实体位属于目标仓', '续交实体位已启用',
    '续交实体位非内置', '续交实体位用于普通存储', '无实体位沿用受控坐标']]],
};

function statements(keys, questions) {
  return keys.flatMap(key => legacyStatements[key]
    .filter(([question]) => questions.includes(question))
    .flatMap(([question, phase, source, facts]) => facts.map(fact => ({ question, phase, source, fact }))));
}

function isolatedReads(project, permission, scratch) {
  const peerLog = join(scratch, 'other-group.log');
  writeFileSync(peerLog, '模拟另一组会话的留出材料\n');
  const probe = `
    const { readFileSync } = require('node:fs');
    const [input, rubric, peerLog] = process.argv.slice(1);
    function denied(path) {
      try { readFileSync(path); return false; }
      catch (error) { if (error.code === 'ERR_ACCESS_DENIED') return true; throw error; }
    }
    console.log(JSON.stringify({
      readableInput: JSON.parse(readFileSync(input, 'utf8')).firstQuery === '收货上架',
      rubricDenied: denied(rubric),
      peerLogDenied: denied(peerLog),
    }));
  `;
  return JSON.parse(execute(process.execPath, [...permission, '-e', probe, join(project, 'questions.json'),
    fileURLToPath(new URL('./rubric.json', import.meta.url)), peerLog], project, { env: subjectEnvironment }));
}

// 权限模型按 Windows 原生路径核对，白名单与 cwd 都使用同一份长路径。
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'ontowick kr-01 ')));
try {
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'subject');
  const archive = join(scratch, 'legacy.tar');
  mkdirSync(runtime);
  mkdirSync(project);
  execute('git', ['archive', '--output=' + archive, baseline, 'src', 'schemas', 'package.json', 'package-lock.json'], repository);
  execute('tar', ['-xf', archive, '-C', runtime], repository);
  const install = ['ci', '--offline', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  if (process.platform === 'win32') execute('npm.cmd ' + install.join(' '), [], runtime, { shell: true });
  else execute('npm', install, runtime);
  seed(project, book);
  const cli = (args, flags = [], options = {}) => JSON.parse(execute(process.execPath,
    [...flags, join(runtime, 'src/index.ts'), ...args, '--json'], project, options));
  const saved = cli(['knowledge', 'save'], [], { env: subjectEnvironment });
  assert.equal(saved.status, 'completed', JSON.stringify(saved));
  const input = join(project, 'questions.json');
  writeFileSync(input, questionBytes);
  const permission = ['--permission', '--allow-fs-read=' + runtime, '--allow-fs-read=' + project,
    '--allow-fs-write=' + project];
  const restrictedHost = join(runtime, 'restricted-host.mjs');
  copyFileSync(new URL('./restricted-host.mjs', import.meta.url), restrictedHost);
  const subject = (...args) => cli(args, [...permission, '--import', pathToFileURL(restrictedHost).href],
    { env: subjectEnvironment });
  const first = subject('context', questions.firstQuery);
  assert.ok(Array.isArray(first.evidence), JSON.stringify(first));
  const firstClaims = claims(first.evidence, book);
  const oldIds = questions.oldQuestions.map(item => item.id);
  const oldScore = score({ questions: oldIds, statements: statements(firstClaims, oldIds) });
  const lookup = text => subject('locate', text, '--purpose', 'development');
  const [selection, ...confirmationProbes] = questions.probes.map(text => ({ text, claims: claims(lookup(text).results, book) }));
  const phaseIds = questions.phaseQuestions.map(item => item.id);
  const phaseScore = score({ questions: phaseIds, statements: statements(
    [...new Set([selection, ...confirmationProbes].flatMap(probe => probe.claims))], phaseIds,
  ) });
  const explicitQueries = questions.phaseQuestions.map(({ id, text }) => ({
    id, claims: claims(lookup(text).results, book),
  }));
  // 恢复由有 Git 权限的夹具维护者验证，受测查询继续保持只读降级。
  const inspectSource = () => cli(['locate', questions.firstQuery, '--purpose', 'development']);
  const firstSource = join(project, 'remaining.md');
  const sourceBytes = readFileSync(firstSource);
  writeFileSync(firstSource, Buffer.concat([sourceBytes, Buffer.from('变更后的脱敏依据\n')]));
  const changed = inspectSource();
  writeFileSync(firstSource, sourceBytes);
  const restored = inspectSource();
  console.log(JSON.stringify({
    baseline, revision: saved.revision, revisionDigest: saved.digest, bookVersion: book.version,
    rubricVersion: oldScore.version, digests,
    firstQuery: { text: questions.firstQuery, status: first.status, claims: firstClaims },
    oldQuestions: oldScore.questions, oldCoverage: oldScore.coverage,
    selectionProbe: selection, confirmationProbes, explicitQueries, phaseQuestions: phaseScore.questions,
    confirmationMissing: phaseScore.questions.find(question => question.id === 'V02-confirm').missing,
    isolation: isolatedReads(project, permission, scratch),
    sourceRecovery: {
      changed: changed.source_check.status, restored: restored.source_check.status,
      changeCodes: changed.reconciliation.changes.map(change => change.code),
      restoredClaims: claims(restored.results, book),
      sameRevision: changed.digest === restored.digest && restored.digest === saved.digest,
    },
  }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
