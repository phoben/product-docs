import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [entryArg, courseRootArg, seed] = process.argv.slice(2);
assert.ok(entryArg && courseRootArg, '请提供构建后的 CLI 和本轮隔离课件项目。');
assert.ok(seed === undefined || seed === '--seed-registration');
const root = resolve(courseRootArg);
const input = join(root, '.product-docs/inputs/knowledge.json');
const oldRule = '导出前核对选择范围';
const nextRule = '导出前核对日期和选择范围';
const actionId = 'action_3c6cb761-984c-4693-b143-9fc5f592c34d';
const ruleId = 'claim_619e4d96-b414-4bea-9e34-b0e409d65634';
const predicate = 'training:check_date_before_export';

function cli(...args) {
  const result = spawnSync(process.execPath, [resolve(entryArg), ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

let current = cli('knowledge', 'read');
let source = JSON.parse(readFileSync(input, 'utf8'));
const observationFile = join(root, '桌面操作观察.md');
const observation = readFileSync(observationFile, 'utf8');
assert.match(observation, new RegExp(oldRule));
assert.ok(current.revision === 2 || current.revision === 3, '请从 OW-45 交付副本或已准备首版规则的课件继续。');

function submit(ruleVersion, base, recordTime, text, value) {
  const evidenceId = 'evidence_44561e3b-6c11-4fc3-aa09-6a46c756e2d2';
  const file = `training-rule-${ruleVersion}.md`;
  const content = `# 隔离验收培训规则\n\n${text}。\n`;
  writeFileSync(join(root, file), content);
  const evidence = {
    schema_version: '2.0', kind: 'evidence', id: evidenceId, revision: ruleVersion,
    name: `培训规则样本第 ${ruleVersion} 版`, lifecycle: 'active',
    source_id: 'ow48-training-rule', source_version: String(ruleVersion), path: file,
    locator: text, sha256: createHash('sha256').update(content).digest('hex'),
    supports: [ruleId], collected_at: recordTime, method: 'fixture',
  };
  const rule = {
    schema_version: '2.0', kind: 'claim', id: ruleId, revision: ruleVersion,
    name: text, lifecycle: 'active', key: 'training-export-date', subject: actionId, predicate,
    model_versions: { core: '1.0', training: '1.0' },
    value, conditions: {}, perspective: 'required', valid_time: { state: 'unknown' },
    record_time: { from: recordTime, to: null }, evidence_ids: [evidenceId],
  };
  const request = {
    ...source,
    base_digest: base,
    submission_id: `ow48-export-check-rule-${ruleVersion}`,
    domains: [{ namespace: 'training', version: '1.0', requires: { core: '1.0' },
      predicates: [{ id: predicate, subject_kind: 'action', range: 'boolean', cardinality: { min: 1, max: 1 }, qualifiers: {} }] }],
    inventory: [{ id: ruleId, key: 'training-export-date', kind: 'claim' }],
    records: [...source.records.filter(record => record.id !== ruleId && record.source_id !== 'ow48-training-rule'), rule, evidence],
  };
  writeFileSync(input, JSON.stringify(request));
  assert.equal(cli('knowledge', 'submit').status, 'prepared');
  return cli('knowledge', 'publish', request.submission_id);
}

if (current.revision === 2) {
  current = submit(1, current.digest, '2026-12-12T16:00:00Z', oldRule, false);
  source = JSON.parse(readFileSync(input, 'utf8'));
}
if (seed) {
  const directory = join(root, '.product-docs/inputs/artifacts');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'ow48-course-seed.json'), JSON.stringify({
    items: [{
      key: 'course', path: '新员工账本课件.pptx', title: '新员工账本课件', stage: 'formal', register: true,
      references: [{ id: ruleId, page: 2 }],
    }],
  }));
  const planned = cli('artifact', 'plan', 'ow48-course-seed');
  assert.equal(planned.items[0].status, 'registered');
  assert.equal(planned.items[0].receipt.references[0].page, 2);
  assert.deepEqual(cli('impact', '--artifacts').reminders, []);
}
const saved = submit(2, current.digest, '2026-12-12T16:01:00Z', nextRule, true);
writeFileSync(observationFile, observation + `\n本轮隔离培训规则已批准修改：${nextRule}。桌面程序和实际观察保持原版本。\n`);
const impact = cli('impact', '--artifacts');
if (seed) assert.equal(impact.reminders[0]?.causes[0]?.page, 2);
console.log(JSON.stringify({ revision: saved.revision, digest: saved.digest, impact }));
