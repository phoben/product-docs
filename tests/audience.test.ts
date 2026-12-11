import test from 'node:test';
import assert from 'node:assert/strict';
import { access, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { buildSite } from '../src/adapters/renderers/site.ts';
import { activeRuntimeProject } from '../src/dependencies/runtime.ts';
import { sitePython } from '../src/dependencies/site.ts';
import { buildPdf } from '../src/adapters/renderers/pdf.ts';
import { buildSlides } from '../src/adapters/renderers/slides.ts';

const employee = 'role_00000000-0000-4000-8000-000000000001';
const manager = 'role_00000000-0000-4000-8000-000000000002';
const managerStep = 'step_00000000-0000-4000-8000-000000000002';
const managerJourney = 'journey_00000000-0000-4000-8000-000000000002';
const managerAsset = 'asset_00000000-0000-4000-8000-000000000002';
const ref = (block_id: string) => ({ file: 'README.md', block_id });
async function json(root: string, path: string, edit: (value: any) => void) {
  const value = JSON.parse(await readFile(join(root, path), 'utf8')); edit(value);
  await writeFile(join(root, path), JSON.stringify(value, null, 2));
}
async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'pdocs audience '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('../examples/generated-web/', import.meta.url), root, { recursive: true });
  await json(root, 'catalog.json', value => { value.roles.push({ id: manager, name: '主管' }); value.journey_ids.push(managerJourney); });
  await json(root, 'manifest.json', value => { value.environments[0].role_ids.push(manager); });
  await json(root, 'features/requests/feature.json', value => { value.role_ids.push(manager); value.journey_ids.push(managerJourney); });
  const existing = JSON.parse(await readFile(join(root, 'features/requests/journeys/submit.json'), 'utf8'));
  const journey = { ...existing, id: managerJourney, role_ids: [manager], precondition_refs: [ref('manager_precondition')], result_refs: [ref('manager_result')], steps: [{ ...existing.steps[0], id: managerStep, text_ref: ref('manager_step'), asset_refs: [managerAsset], result_refs: [ref('manager_result')], execution_ref: { file: 'features/requests/runbooks/approve.json', action_id: 'approve' }, check_refs: ['approved'] }] };
  await writeFile(join(root, 'features/requests/journeys/approve.json'), JSON.stringify(journey));
  await writeFile(join(root, 'features/requests/runbooks/approve.json'), JSON.stringify({ schema_version: '1.0', kind: 'runbook', runner: 'web', actions: [{ id: 'approve', operation: '主管审批', assertions: [{ id: 'approved', text_ref: ref('manager_result'), expected: '已通过' }] }] }));
  const image = '<svg xmlns="http://www.w3.org/2000/svg"><text>Manager-private-illustration</text></svg>';
  await writeFile(join(root, 'media/manager-private.svg'), image);
  await json(root, 'media/assets.json', value => value.items.push({ ...value.items[0], id: managerAsset, file: 'media/manager-private.svg', sha256: createHash('sha256').update(image).digest('hex'), step_ids: [managerStep], verification: 'not_run' }));
  await writeFile(join(root, 'README.md'), await readFile(join(root, 'README.md'), 'utf8') + `\n<!-- product-docs:begin manager_precondition -->\n## 主管准备\n主管专属范围示例，不是已实测流程。\n<!-- product-docs:end manager_precondition -->\n<!-- product-docs:begin manager_step -->\n## 主管审批\n主管独有审批说明 XYZMANAGERONLY。\n![主管专属示意图](media/manager-private.svg)\n<!-- product-docs:end manager_step -->\n<!-- product-docs:begin manager_result -->\n预期审批后进入已通过。\n<!-- product-docs:end manager_result -->\n`);
  return root;
}
async function requireMkDocs(t: any) {
  try { await access(sitePython(await activeRuntimeProject(process.cwd(), 'site'))); return true; }
  catch { t.skip('需要先准备 MkDocs 环境'); return false; }
}

test('实际MkDocs受众筛选同文件正文、图片、索引，默认全量保留两角色', async t => {
  if (!await requireMkDocs(t)) return;
  const root = await fixture(t);
  const result = await buildSite(process.cwd(), root, 'html', { audience: [employee] });
  const html = await readFile(join(result.output, 'index.html'), 'utf8');
  const search = await readFile(join(result.output, 'search/search_index.json'), 'utf8');
  assert.match(html, /采购办公用品/);
  assert.equal(html.includes('XYZMANAGERONLY'), false);
  assert.equal(search.includes('XYZMANAGERONLY'), false);
  await assert.rejects(access(join(result.output, 'media/manager-private.svg')));
  for (const id of [managerJourney, managerStep, managerAsset, 'manager_step', 'manager_result']) assert.equal(result.publication.input_ids.includes(id), false);
  const sourceHash = createHash('sha256').update(await readFile(join(root, 'README.md'))).digest('hex');
  assert.equal(result.publication.input_hashes['README.md'], sourceHash);
  const whole = await buildSite(process.cwd(), root);
  assert.match(await readFile(join(whole.output, 'index.html'), 'utf8'), /XYZMANAGERONLY/);
  await access(join(whole.output, 'media/manager-private.svg'));
});

test('只修改主管正文时员工实际引用范围不变，PDF继承同一受众范围', async t => {
  if (!await requireMkDocs(t)) return;
  const root = await fixture(t);
  const before = await buildSite(process.cwd(), root, 'html', { audience: [employee] });
  await writeFile(join(root, 'README.md'), (await readFile(join(root, 'README.md'), 'utf8')).replace('XYZMANAGERONLY', 'XYZMANAGERCHANGED'));
  const after = await buildSite(process.cwd(), root, 'html', { audience: [employee] });
  assert.deepEqual([...after.publication.input_ids].sort(), [...before.publication.input_ids].sort());
  assert.equal((await readFile(join(after.output, 'index.html'), 'utf8')).includes('XYZMANAGERCHANGED'), false);
  const pdf = await buildPdf(process.cwd(), root, after.output, { audience: [employee] });
  assert.deepEqual(pdf.publication.input_ids, after.publication.input_ids);
  assert.deepEqual(pdf.publication.audience, [employee]);
  await assert.rejects(buildPdf(process.cwd(), root, after.output, { audience: [manager] }), /受众/);
});

test('PPT课程不能给不存在所选功能流程支持的受众，并且只引用员工流程', async t => {
  const root = await fixture(t);
  const feature = 'feature_00000000-0000-4000-8000-000000000001';
  const course = { title: '员工申请课程', audience: [employee], duration_minutes: 10, learning_goals: ['提交申请'], feature_ids: [feature] };
  const result = await buildSlides(process.cwd(), root, course);
  assert.equal(result.publication.input_ids.includes(managerStep), false);
  assert.equal(result.publication.input_ids.includes(managerAsset), false);
  assert.equal(result.publication.input_ids.includes('manager_step'), false);
  await json(root, 'features/requests/feature.json', value => { value.role_ids = [employee]; });
  await assert.rejects(buildSlides(process.cwd(), root, { ...course, audience: [employee, manager] }), /每个受众/);
});
