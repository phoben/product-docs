import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };
import inbound from '../fixtures/ow-04/inbound.json' with { type: 'json' };

const codex = process.argv[2] || 'codex';
const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const agreement = readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'ow40-host-'));
const results = [];
const settings = {};
const policy = { subject: 'fixture', permissionVersion: '1',
  records: warehouse.records.map(({ id, revision }) => ({ id, revision })) };
policy.delivery = policy.records;
policy.roles = { reader: policy.records, empty: [] };

function project(name, restricted = false) {
  const root = join(temp, name);
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  writeFileSync(join(root, 'agreement.md'), agreement);
  settings[name] = { command: process.execPath,
    args: [entry, 'mcp', '--project', root, ...(restricted ? [] : ['--local-owner'])],
    ...(restricted ? { env: { ONTOWICK_MCP_POLICY: JSON.stringify(policy) } } : {}) };
  return root;
}

function cli(root, ...args) {
  return JSON.parse(execFileSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'] }));
}

function writeInput(root, input) {
  writeFileSync(join(root, '.product-docs', 'inputs', 'knowledge.json'), JSON.stringify(input));
}

function save(root, input) {
  writeInput(root, input);
  const result = cli(root, 'knowledge', 'save');
  assert.equal(result.status, 'completed');
  cli(root, 'knowledge', 'rebuild-index');
  return result;
}

async function host() {
  const child = spawn(codex, ['app-server', '--disable', 'hooks', '--disable', 'plugins'],
    { cwd: temp, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(child, 'close');
  const pending = new Map();
  let next = 0;
  let observedTurns = 0;
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    if (message.method === 'turn/started' || message.method === 'thread/tokenUsage/updated') observedTurns++;
    pending.get(message.id)?.(message);
  });
  async function rpc(method, params) {
    const id = ++next;
    const reply = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(method + ' 超时')), 25000);
      pending.set(id, message => { clearTimeout(timeout); pending.delete(id); resolve(message); });
      send({ method, params, id });
    });
    if (reply.error) throw new Error(method + '：' + reply.error.message);
    return reply.result;
  }
  const close = async () => { if (!child.stdin.writableEnded) child.stdin.end(); await exited; };
  try {
    await rpc('initialize', { clientInfo: { name: 'ow40_validation', version: '1' },
      capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    const { thread } = await rpc('thread/start', { cwd: temp, ephemeral: true, config: { mcp_servers: settings } });
    const invoke = (server, args) => rpc('mcpServer/tool/call', {
      threadId: thread.id, server, tool: 'ontowick_query', arguments: args,
    });
    return { invoke, close, observedTurns: () => observedTurns };
  } catch (error) {
    await close();
    throw error;
  }
}

try {
  const version = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim();
  const owner = project('owner');
  const competing = project('competing');
  const authorization = project('authorization');
  const impact = project('impact');
  const reader = project('reader', true);
  const [, evidence, rule] = warehouse.records;
  const extra = (root, suffix, perspective, amount) => {
    const id = 'claim_00000000-0000-4000-8000-00000000000' + suffix;
    const basis = id.replace('claim_', 'evidence_');
    const path = perspective + suffix + '.md';
    const content = '样例上限 ' + amount;
    writeFileSync(join(root, path), content);
    return [{ ...rule, id, key: id, perspective, evidence_ids: [basis], value: { ...rule.value, amount } },
      { ...evidence, id: basis, path, perspective, supports: [id], sha256: createHash('sha256').update(content).digest('hex') }];
  };
  const implementation = extra(owner, '1', 'implemented', '10');
  const conflict = extra(competing, '2', 'required', '8');
  for (const [root, extraRecords] of [[owner, implementation], [competing, conflict]]) {
    const { id, key, kind } = extraRecords[0];
    save(root, { ...warehouse, inventory: [...warehouse.inventory, { id, key, kind }],
      records: [...warehouse.records, ...extraRecords] });
  }

  const wf = inbound.records.find(item => item.kind === 'workflow');
  const grant = inbound.records.find(item => item.kind === 'authorization');
  save(authorization, { ...inbound, records: inbound.records.filter(item => item.kind !== 'operation_event') });
  const operation = { actor: grant.subject, warehouse: 'B', case_id: '样例', state_id: wf.start_state,
    action_id: grant.action_ids[0], at: '2026-12-12T09:00:00+08:00', operation_key: '样例审核', fields: { quality: 'passed' } };

  const baseline = cli(impact, 'run', 'create');
  const downstream = ['收货提交', '累计边界验收', '超收处理正文', '收货培训课件', '收货手册 PDF'].map((name, i) =>
    ({ schema_version: '2.0', id: 'feature_00000000-0000-4000-8000-00000000000' + (i + 1),
      kind: 'feature', name, domain: 'wms', lifecycle: 'active', revision: 1 }));
  const upstream = [rule, downstream[0], downstream[0], downstream[2], downstream[2]];
  const pin = ({ id, revision }) => ({ id, revision });
  const source = { ...evidence, source_id: baseline.source.source_id, source_version: baseline.source.snapshot_id };
  const impactInput = { ...warehouse, records: [warehouse.records[0], source, rule, ...downstream] };
  const previous = save(impact, impactInput);
  writeInput(impact, { ...impactInput, base_digest: previous.digest, submission_id: 'dependency-map',
    scopes: [{ id: 'ordinary', inventory_revision: 'v1', completeness: 'complete', pending: [], sources: baseline.task.source_versions }],
    dependencies: downstream.map((item, index) => ({ owner: pin(item), target: pin(upstream[index]), kind: 'direct',
      reason: '样例依赖', valid_time: { from: '2026-12-01T00:00:00Z', to: null } })) });
  assert.equal(cli(impact, 'knowledge', 'submit').status, 'prepared');
  cli(impact, 'knowledge', 'publish', 'dependency-map');
  cli(impact, 'knowledge', 'rebuild-index');
  writeFileSync(join(impact, 'agreement.md'), '样例约定需要复核');

  const privateRecords = extra(reader, '1', 'implemented', '10');
  const readerInput = { ...warehouse, inventory: [...warehouse.inventory,
    { id: privateRecords[0].id, key: privateRecords[0].key, kind: 'claim' }],
    records: [...warehouse.records, ...privateRecords] };
  const accepted = save(reader, readerInput);
  const draft = '未采纳样例草稿';
  writeInput(reader, { ...readerInput, base_digest: accepted.digest, submission_id: 'draft',
    records: [warehouse.records[0], evidence, { ...rule, revision: 2, name: draft }, ...privateRecords], dependencies: [],
    scopes: [{ id: 'ordinary', inventory_revision: 'v1', completeness: 'complete', pending: [],
      sources: { [evidence.source_id]: evidence.source_version } }] });
  assert.equal(cli(reader, 'knowledge', 'submit').status, 'prepared');

  const session = await host();
  try {
    function comparable(answer) {
      const copy = structuredClone(answer);
      for (const section of [copy.impact, copy.source_check]) {
        if (!section?.checked_at) continue;
        assert.ok(Math.abs(Date.now() - Date.parse(section.checked_at)) < 30000, '检查时间须来自当前查询');
        delete section.checked_at;
      }
      return copy;
    }
    async function compare(label, server, root, args, argv, verify) {
      const expected = cli(root, ...argv);
      for (let i = 0; i < 2; i++) {
        const actual = await session.invoke(server, args);
        assert.equal(actual.isError, false);
        assert.deepEqual(comparable(actual.structuredContent), comparable(expected));
        verify(actual.structuredContent);
      }
      results.push({ case: label, identicalCalls: 2, revision: expected.revision });
    }
    const receipt = (incoming, received) => ({ ordered: '100', incoming, received, unit: 'piece',
      conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage' } });
    const receiptCase = (label, server, root, text, scenario, verify) => compare(label, server, root,
      { text, kind: 'claim', receipt: scenario, revision: 1 },
      ['rules', text, '--receipt', JSON.stringify(scenario), '--revision', '1'], verify);
    await receiptCase('CQ-01 需求拒绝、实现允许及引用', 'owner', owner, 'wms:max_overage', receipt('106', '0'), answer => {
      assert.equal(answer.comparison, 'deviation');
      assert.equal(answer.results.find(hit => hit.record.id === rule.id).decision.status, 'rejected');
      assert.equal(answer.results.find(hit => hit.record.id === implementation[0].id).basis[0].path, 'implemented1.md');
    });
    await receiptCase('CQ-02 累计跨界的同类规则冲突', 'competing', competing, rule.id, receipt('49', '57'), answer => {
      assert.equal(answer.results[0].decision.code, 'RULE_CONFLICT');
      assert.equal(answer.results[0].conflicting_claims[0].basis[0].path, 'required2.md');
    });
    await compare('CQ-03 B 仓授权范围不完整', 'authorization', authorization,
      { text: wf.id, kind: 'workflow', operation, revision: 1 },
      ['flows', wf.id, '--operation', JSON.stringify(operation), '--revision', '1'], answer => {
        assert.equal(answer.results[0].operation.reason, 'AUTHORIZATION_SCOPE_UNCONFIRMED');
      });
    await compare('CQ-04 来源变化与下游流程', 'impact', impact,
      { text: 'agreement.md', locate: true, impactFrom: baseline.run_id },
      ['locate', 'agreement.md', '--impact-from', baseline.run_id], answer => {
        assert.equal(answer.impact.status, 'review_required');
        const affected = answer.impact.files.find(file => file.path === 'agreement.md').affected;
        assert.ok(downstream.every(item => affected.some(hit => hit.id === item.id)));
      });
    const lookup = { text: rule.id, locate: true, revision: 1 };
    const replies = await Promise.all([
      { ...lookup, role: 'reader', purpose: 'delivery' }, { ...lookup, role: 'empty' },
      { ...lookup, role: 'unassigned' }, { ...lookup, project: '../owner' }, { text: draft }, { text: rule.id, revision: 2 },
      { text: privateRecords[0].id },
    ].map(args => session.invoke('reader', args)));
    assert.deepEqual(replies.map(reply => reply.structuredContent.code ?? reply.structuredContent.total),
      [1, 0, 'QUERY_ACCESS_DENIED', 'INVALID_MCP_QUERY', 0, 'QUERY_UNAVAILABLE', 0]);
    assert.doesNotMatch(JSON.stringify(replies), /未采纳样例草稿|implemented1/);
    const page = await session.invoke('reader', { ...lookup, role: 'reader', maxTokens: 1 });
    const cursor = page.structuredContent.next_cursor;
    assert.ok(cursor);
    rmSync(join(owner, '.product-docs/cache/knowledge.sqlite'));
    const recovered = await session.invoke('owner', lookup);
    assert.equal(recovered.structuredContent.index.recovery.status, 'recovered');
    assert.equal(recovered.structuredContent.results[0].record.id, rule.id);
    assert.equal(session.observedTurns(), 0);
    await session.close();
    const reconnect = await host();
    try {
      const expired = await reconnect.invoke('reader', { ...lookup, role: 'reader', cursor });
      assert.equal(expired.structuredContent.code, 'CURSOR_INVALID');
      const fresh = await reconnect.invoke('reader', { ...lookup, role: 'reader', purpose: 'delivery' });
      assert.deepEqual(fresh.structuredContent, replies[0].structuredContent);
      await new Promise(resolve => setTimeout(resolve, 1000));
      assert.equal(reconnect.observedTurns(), 0);
    } finally { await reconnect.close(); }
    assert.equal(cli(owner, 'locate', rule.id, '--revision', '1').results[0].record.id, rule.id);
    console.log(JSON.stringify({ codex: version, node: process.version, results, isolation: 'passed',
      reconnection: 'passed', recovery: 'recovered', cliAfterShutdown: 'passed', modelTurnNotifications: 0 }, null, 2));
  } finally { await session.close(); }
} finally { rmSync(temp, { recursive: true, force: true }); }
