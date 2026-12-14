import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { candidateCommit, cases, erpnextCommit, oldPublicRules, oldToolCommit, rebuiltPublicRules, warehouseFiles } from './cases.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const groups = ['source-only', 'old-old', 'new-old', 'new-rebuilt'];
const hash = value => createHash('sha256').update(value).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const date = '2026-12-13T00:00:00Z';
const print = value => console.log(JSON.stringify(value, null, 2));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, maxBuffer: 8 * 1024 * 1024 });
const lock = join(root, 'package-lock.json');
const tools = { old: 'src/index.ts', new: 'dist/index.js' };

export function runtimeDigest(root) {
  const files = ['dist', 'schemas'].flatMap(folder => readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
    .filter(item => item.isFile()).map(item => join(item.parentPath, item.name))).sort();
  return hash(JSON.stringify(files.map(path => [path.slice(root.length + 1).replaceAll('\\', '/'), hash(readFileSync(path))])));
}

function schedule(seed) {
  assert.ok(seed, '请指定种子');
  return cases.flatMap(({ id: question }) => groups.flatMap(group => [1, 2, 3].map(repeat => {
    const order = hash(JSON.stringify([seed, question, group, repeat]));
    return { id: order.slice(0, 16), question, group, repeat };
  }))).sort((left, right) => left.id.localeCompare(right.id));
}

function store(root, relative, bytes) {
  const target = join(root, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}

function runtime(parent, kind) {
  const target = join(parent, kind);
  mkdirSync(target);
  if (kind === 'old') {
    const archive = join(parent, 'legacy.tar');
    git(root, 'archive', '--output=' + archive, oldToolCommit, 'src', 'schemas', 'package.json', 'package-lock.json');
    execFileSync('tar', ['-xf', archive, '-C', target]);
    rmSync(archive);
  } else {
    for (const path of ['dist', 'schemas', 'package.json', 'package-lock.json']) {
      cpSync(join(root, path), join(target, path), { recursive: true });
    }
  }
  cpSync(fileURLToPath(new URL('../kr-01/restricted-host.mjs', import.meta.url)), join(target, 'restricted-host.mjs'));
  const install = ['ci', '--offline', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  if (process.platform === 'win32') {
    // 参数固定，安装目录通过 cwd 传入，不拼接到命令中。
    execFileSync('npm.cmd ' + install.join(' '), [], { cwd: target, shell: true });
  } else {
    execFileSync('npm', install, { cwd: target });
  }
  return { lock: hash(readFileSync(join(target, 'package-lock.json'))), entry: hash(readFileSync(join(target, tools[kind]))) };
}

function cli(runtimePath, kind, project, args, restrict = false) {
  const permissions = restrict ? [
    '--permission', '--allow-fs-read=' + runtimePath, '--allow-fs-read=' + project,
    '--allow-fs-write=' + project,
    '--import', pathToFileURL(join(runtimePath, 'restricted-host.mjs')).href,
  ] : [];
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(SystemRoot|WINDIR|TEMP|TMP|TMPDIR|USERPROFILE|HOME)$/i.test(key)));
  const start = performance.now();
  const child = spawnSync(process.execPath, [...permissions, join(runtimePath, tools[kind]), ...args, '--json'], {
    cwd: project, env: environment, encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  });
  const elapsedMs = Math.round(performance.now() - start);
  if (child.status !== 0) {
    return { elapsedMs, exitCode: child.status, failure: child.error?.code ?? 'CLI_EXIT',
      ...(child.stderr && !restrict ? { stderr: child.stderr } : {}) };
  }
  try {
    return { elapsedMs, exitCode: child.status, output: JSON.parse(child.stdout) };
  } catch {
    return { elapsedMs, exitCode: child.status, failure: 'CLI_NON_JSON' };
  }
}

function warehouseRules(legacy) {
  if (legacy) {
    return json(join(root, 'fixtures/kr-01/legacy-book.json')).rules.map(({ key, title }) => [
      key, 'warehouse/' + (key === 'unit-target' ? 'continue' : key) + '.md', 1, title,
    ]);
  }
  return [
    ['remaining', 'warehouse/remaining.md', 1, '原单剩余 80，计划 100 和已执行 20 原样保留'],
    ['pending', 'warehouse/pending.md', 1, '待上架要求去向为上架、状态为计划中或执行中、余量为正'],
    ['candidate', 'warehouse/selection.md', 1, '入库提交后才显示原仓选位，目标在原仓、启用且非内置'],
    ['display', 'warehouse/selection.md', 1, '原仓选位回显清理上次任务执行身份'],
    ['confirm', 'warehouse/confirm.md', 1, '整单确认须原仓、普通存储、无库存、无预占并锁定后再查'],
    ['continue', 'warehouse/continue.md', 1, 'U01 续交的实体位在目标仓、启用、非内置且普通存储；无实体位用受控坐标'],
  ];
}

function book(project, rules, domain, version, sourceVersion, latest) {
  const inventory = [];
  const records = [];
  const time = { from: date, to: null };
  const predicate = domain + ':verified_rule';
  const invoiceCondition = latest && domain === 'purchase' ? {
    id: domain + ':invoice_counts_as_received', subject_kind: 'action', range: 'boolean',
    cardinality: { min: 1, max: 1 }, qualifiers: { update_stock: ['enabled'] },
  } : undefined;
  const id = (kind, index) => kind + '_00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0');
  for (const [index, [key, path, line, title]] of rules.entries()) {
    const base = (kind, name) => ({ schema_version: '2.0', kind, id: id(kind, index), name, revision: 1, lifecycle: 'active' });
    const action = base('action', key + ' 业务动作');
    const stockCondition = key === 'invoice-stock' ? invoiceCondition : undefined;
    const claim = { ...base('claim', title), key, subject: action.id, predicate: stockCondition?.id ?? predicate, value: true,
      model_versions: { core: '1.0', [domain]: version }, conditions: stockCondition ? { update_stock: 'enabled' } : {},
      perspective: 'implemented',
      valid_time: time, record_time: time, evidence_ids: [id('evidence', index)] };
    const evidence = { ...base('evidence', key + ' 依据'), path, source_id: domain, source_version: sourceVersion,
      locator: 'L' + line, sha256: hash(readFileSync(join(project, path))), supports: [claim.id],
      collected_at: date, method: '源码检查' };
    if (domain === 'warehouse') evidence.method = '脱敏合成夹具';
    records.push(action, evidence, claim);
    inventory.push({ id: claim.id, key, kind: 'claim' });
  }
  if (latest && domain === 'purchase') {
    const term = (index, name, aliases, keys) => ({
      schema_version: '2.0', kind: 'term', id: id('term', index), name, revision: 1, lifecycle: 'active', domain,
      aliases: aliases.map(name => ({ name, confirmed: true })),
      references: keys.map(key => ({ relation: 'requires', target: inventory.find(rule => rule.key === key).id })),
    });
    records.push(
      term(0, '采购订单累计实收', ['收货', 'PO 实收', '收货单和采购发票怎样计入订单累计实收'],
        ['po-mixed', 'invoice-stock']),
      term(1, '采购订单实收取消重算', ['取消收货后 PO 实收', '取消收货单或采购发票后如何重算实收'],
        ['po-cancel', 'invoice-stock']),
      term(2, '采购订单退货累计', ['PO 退货量', '收货单退货和采购发票退货怎样合并'],
        ['po-return', 'po-return-invoice', 'invoice-stock']),
    );
  }
  store(project, '.product-docs/inputs/knowledge.json', JSON.stringify({
    schema_version: '2.0', project_id: id('project', 22), base_digest: null, inventory, records,
    domains: [{ namespace: domain, version, requires: { core: '1.0' }, predicates: [{
      id: predicate, subject_kind: 'action', range: 'boolean', cardinality: { min: 1, max: 1 }, qualifiers: {},
    }, ...(invoiceCondition ? [invoiceCondition] : [])] }],
  }));
}

function prepare(source, latest = false, pinnedCandidate) {
  const publicRepo = resolve(source);
  assert.equal(git(publicRepo, 'rev-parse', 'HEAD').toString().trim(), erpnextCommit);
  assert.equal(git(publicRepo, 'status', '--porcelain', '--untracked-files=no').toString().trim(), '');
  if (!latest) assert.equal(git(root, 'diff', candidateCommit, '--', 'src', 'schemas', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.sdk.json').length, 0);
  if (pinnedCandidate) {
    assert.match(pinnedCandidate, /^[a-f0-9]{40}$/);
    assert.equal(git(root, 'diff', pinnedCandidate, '--', 'src', 'schemas', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.sdk.json').length,
      0, '当前源码、Schema 或构建配置与固定候选不同');
  }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ontowick kr-22 ')));
  try {
    const oldRuntime = latest ? undefined : runtime(scratch, 'old');
    const newRuntime = runtime(scratch, 'new');
    assert.equal(newRuntime.lock, hash(readFileSync(lock)));
    const originals = Object.fromEntries(Object.entries(warehouseFiles).map(([path, contents]) => [path, Buffer.from(contents + '\n')]));
    const publicPaths = new Set([
      ...cases.flatMap(item => item.clips.map(([path]) => path)),
      ...[...oldPublicRules, ...rebuiltPublicRules].map(([, path]) => path),
    ].filter(path => path.startsWith('erpnext/')));
    for (const path of publicPaths) originals[path] = git(publicRepo, 'show', erpnextCommit + ':' + path);
    for (const item of cases) {
      for (const [path, start, end] of item.clips) {
        assert.ok(start > 0 && end <= originals[path].toString('utf8').split('\n').length, path);
      }
    }
    const revisions = {};
    for (const domain of ['warehouse', 'purchase']) {
      const sourceVersion = domain === 'warehouse' ? 'KR-22-脱敏样例-1' : erpnextCommit;
      for (const group of latest ? ['new-rebuilt'] : ['source-only', 'old-old', 'new-rebuilt']) {
        const project = join(scratch, domain, group);
        const rules = domain === 'warehouse' ? warehouseRules(group === 'old-old')
          : (group === 'old-old' ? oldPublicRules : rebuiltPublicRules);
        for (const [path, contents] of Object.entries(originals)) {
          if (path.startsWith('warehouse/') === (domain === 'warehouse')) store(project, path, contents);
        }
        if (group === 'source-only') continue;
        const kind = group === 'old-old' ? 'old' : 'new';
        const measuresStart = performance.now();
        book(project, rules, domain, kind === 'old' ? '1.0' : '2.0', sourceVersion, latest);
        const result = cli(join(scratch, kind), kind, project, ['knowledge', 'save']);
        assert.equal(result.output?.revision, 1, JSON.stringify(result));
        revisions[domain + '/' + group] = {
          digest: result.output.digest, keys: rules.map(([key]) => key), buildMs: Math.round(performance.now() - measuresStart),
        };
      }
    }
    const state = {
      scratch, node: process.version, erpnextCommit,
      ...(latest ? { latest: true, checkout: git(root, 'rev-parse', 'HEAD').toString().trim(), ...(pinnedCandidate && { candidate: pinnedCandidate }),
        runtime_digest: runtimeDigest(join(scratch, 'new')) } : { oldRuntime, oldToolCommit, candidateCommit }),
      newRuntime, revisions, originals: Object.fromEntries(Object.entries(originals).map(([path, bytes]) => [path, hash(bytes)])),
    };
    store(scratch, 'state.json', JSON.stringify(state, null, 2));
    return state;
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

function runTrial(state, trial) {
  assert.equal(state.node ?? process.version, process.version, 'Node 版本与准备阶段不同');
  const item = cases.find(item => item.id === trial.question);
  const domain = item.domain === 'warehouse' ? 'warehouse' : 'purchase';
  const group = trial.group === 'new-old' ? 'old-old' : trial.group;
  const book = state.revisions[domain + '/' + group];
  const fresh = realpathSync(mkdtempSync(join(tmpdir(), 'ontowick kr-22 trial ')));
  try {
    const project = join(fresh, 'project');
    cpSync(join(state.scratch, domain, group), project, { recursive: true });
    const originals = item.clips.map(([path, start, end]) => {
      const bytes = readFileSync(join(project, path));
      assert.equal(hash(bytes), state.originals[path], path);
      const lines = bytes.toString('utf8').split(/\r?\n/).slice(start - 1, end)
        .map((line, offset) => (start + offset) + ' ' + line);
      return [path + '#L' + start + '-L' + end, lines.join('\n')];
    });
    const kind = trial.group === 'old-old' ? 'old' : 'new';
    const lookups = group === 'source-only' ? [] : item.queries.map(query => {
      const { output, ...run } = cli(join(state.scratch, kind), kind, project, ['locate', query, '--purpose', 'development'], true);
      const claims = (output?.results ?? []).filter(item => item.record.kind === 'claim').map(({ record, basis }) => ({
        key: record.key, claim: record.name, citations: (basis ?? []).map(({ path, locator, source_version }) => ({ path, locator, source_version })),
      }));
      const status = output?.source_check?.status ?? output?.status;
      if (output && output.digest !== book.digest) {
        return { query, ...run, failure: 'WRONG_KNOWLEDGE_REVISION', claims: [] };
      }
      return { query, ...run, status, claims };
    });
    return { originals, lookups, item, book };
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}

function packet({ item, originals, lookups }) {
  const material = originals.map(([citation, code]) => citation + '\n' + code).join('\n\n');
  const evidence = lookups.map(({ query, status, failure, claims }) => ({ query, status, failure, claims }));
  return [
    '按问题分项回答，每条事实附可核对的文件和行号。区分源码实现、上游测试断言与现场运行。无法确认的条件应列为待查。',
    item.question, '固定资料', material,
    ...(evidence.length ? ['查询回执', JSON.stringify(evidence)] : []),
  ].join('\n\n');
}

const [mode, first, second, third] = process.argv.slice(2);
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) switch (mode) {
  case 'plan':
    print(schedule(first));
    break;
  case 'prepare':
    print(prepare(first));
    break;
  case 'prepare-latest':
    print(prepare(first, true, second));
    break;
  case 'packet': {
    const trial = schedule(second).find(item => item.id === third);
    assert.ok(trial, '试次编号与种子不匹配');
    console.log(packet(runTrial(json(first), trial)));
    break;
  }
  case 'audit': {
    const state = json(first);
    if (state.latest) assert.equal(runtimeDigest(join(state.scratch, 'new')), state.runtime_digest, '最新版运行时已变化');
    assert.ok(third === undefined || third === 'first', 'audit 仅支持 first 或执行所有试次');
    const trials = schedule(second).filter(item => (!state.latest || item.group === 'new-rebuilt') &&
      (third !== 'first' || item.repeat === 1));
    print(trials.map(trial => {
      const result = runTrial(state, trial);
      return { ...trial, domain: result.item.domain, book: result.book ?? null, lookups: result.lookups };
    }));
    break;
  }
  default:
    throw new Error('用法：plan <种子> | prepare|prepare-latest <ERPNext 副本> | packet <状态文件> <种子> <试次编号> | audit <状态文件> <种子> [first]');
}
