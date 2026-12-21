import assert from 'node:assert/strict';
import { reviewImages } from './helpers/image-review.ts';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const skill = fileURLToPath(new URL('../renderers/manual-slides/make.mjs', import.meta.url));
const setup = fileURLToPath(new URL('../fixtures/ow-22/prepare.mjs', import.meta.url));
const image = fileURLToPath(new URL('../fixtures/ow-22/receipt.png', import.meta.url));
const rule = '提交后进入待审核，审核通过后才增加库存。';

function run(cwd: string, file: string, ...args: string[]) {
  return spawnSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8', timeout: 25000 });
}

function workspace(t: TestContext, project?: string) {
  const cwd = project ?? mkdtempSync(join(tmpdir(), '岗位 课件-'));
  t.after(() => rmSync(project ? dirname(project) : cwd, { force: true, recursive: true }));
  const write = (path: string, value: string | Buffer | object) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  const cli = (...args: string[]) => {
    const result = run(cwd, entry, ...args, '--json');
    assert.ok(result.stdout.startsWith('{'), result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  return { cwd, write, cli, read: (path: string) => readFileSync(join(cwd, path)) };
}

test('独立技能用普通材料制作可编辑课程和讲者备注', async t => {
  const { cwd, write, read } = workspace(t);
  write('材料/收货.txt', rule);
  write('材料/订单.png', readFileSync(image));
  const title = '新入职仓管员采购到货与入库审核确认实操培训';
  write('course.json', { title, text: '材料/收货.txt', images: [{ path: '材料/订单.png', label: '收货界面' }] });
  const result = run(cwd, skill, 'course.json', '课件.pptx');
  assert.equal(result.status, 0, result.stderr);
  const deck = await JSZip.loadAsync(read('课件.pptx'));
  const xml = (part: string) => deck.file(part)!.async('string');
  assert.match(await xml('ppt/slides/slide1.xml'), new RegExp(title));
  assert.match(await xml('ppt/slides/slide2.xml'), new RegExp(rule));
  assert.match(await xml('ppt/slides/slide2.xml'), /<p:sp[ >]/);
  assert.match(await xml('ppt/slides/slide3.xml'), /<p:pic>/);
  assert.match(await xml('ppt/slides/slide4.xml'), /判断练习/);
  assert.match(await xml('ppt/notesSlides/notesSlide4.xml'), /学员回答/);
  assert.doesNotMatch(await xml('ppt/slides/slide4.xml'), new RegExp(rule));
  assert.equal(existsSync(join(cwd, '.product-docs')), false);

  write('受限课程.json', { title, text: '材料/收货.txt', restricted: ['主管审批专用'],
    teaching: { speaker_notes: '主管审批专用，请学员稍候。' } });
  const rejected = run(cwd, skill, '受限课程.json', '受限课件.pptx');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /RESTRICTED_TERM.*ppt\/notesSlides\/notesSlide3.xml/);
  assert.equal(existsSync(join(cwd, '受限课件.pptx')), false);
});

test('仓管员选集保留授权规则、排除失效图片并按实际页处理登记决定', async t => {
  const result = run(tmpdir(), setup, entry, image);
  assert.equal(result.status, 0, result.stderr);
  const { project } = JSON.parse(result.stdout);
  const { cli, write, read } = workspace(t, project);
  const selection = JSON.parse(read('.product-docs/inputs/select.json').toString());
  const prepare = (id: string) => write(`.product-docs/inputs/production/${id}.json`, {
    format: 'pptx', title: '新员工采购入库培训', source: { type: 'selection' },
    slides: { business_name: '普通 A 仓采购收货' }, restricted: ['主管审批专用'],
  });
  prepare('approved');
  assert.ok(cli('produce', 'install').formats.includes('pptx'));
  write('.product-docs/inputs/select.json', { ...selection, role: '主管' });
  assert.equal(cli('produce', 'preview', 'approved').code, 'SELECTION_UNAVAILABLE_FOR_PRODUCTION');
  write('.product-docs/inputs/select.json', { ...selection, product_version: '2026.11' });
  assert.equal(cli('produce', 'preview', 'approved').code, 'SELECTION_UNAVAILABLE_FOR_PRODUCTION');
  write('.product-docs/inputs/select.json', selection);
  const p = cli('produce', 'preview', 'approved');
  assert.equal(p.status, 'completed', JSON.stringify(p));
  reviewImages(project, 'approved', p);
  const published = cli('produce', 'publish', 'approved');
  assert.equal(published.status, 'completed', JSON.stringify(published));
  assert.equal(published.registration.question.items[0], 'work');
  assert.equal(cli('artifact', 'plan', 'approved').question, null);
  const accepted = cli('artifact', 'decide', 'approved', 'approve', 'work').items[0].receipt;
  assert.equal(accepted.references[0].page, 2);
  const deck = await JSZip.loadAsync(read(published.entry));
  assert.match(await deck.file('ppt/slides/slide2.xml')!.async('string'), /最多超收 5%/);
  assert.equal(deck.file(/^ppt\/media\/.+/).length, 1);

  write('docs/knowledge/media/receipt.png', '图片版本已失效');
  prepare('skipped');
  const partial = cli('produce', 'preview', 'skipped');
  assert.equal(partial.status, 'completed', JSON.stringify(partial));
  assert.equal(partial.diagnostics[0].code, 'IMAGE_UNAVAILABLE');
  const skipped = cli('produce', 'publish', 'skipped');
  assert.equal(skipped.status, 'completed', JSON.stringify(skipped));
  const textOnly = await JSZip.loadAsync(read(skipped.entry));
  assert.equal(textOnly.file(/^ppt\/media\/.+/).length, 0);
  assert.match(await textOnly.file('ppt/slides/slide2.xml')!.async('string'), /最多超收 5%/);
  assert.equal(cli('artifact', 'decide', 'skipped', 'skip', 'work').items[0].status, 'skipped');
  assert.equal(cli('artifact', 'list').artifacts.length, 1);
});

test('同名作品按业务消歧，更新实际引用页并保留讲师手工设计', async t => {
  const initialized = run(tmpdir(), setup, entry, image);
  assert.equal(initialized.status, 0, initialized.stderr);
  const { project, digest } = JSON.parse(initialized.stdout);
  const { cli, write, read } = workspace(t, project);
  const title = '新员工入库培训';
  const business = '普通 A 仓采购收货';
  const prepare = (id: string, businessName: string, extra = {}) => write(`.product-docs/inputs/production/${id}.json`, {
    format: 'pptx', title, source: { type: 'selection' }, restricted: ['主管审批专用'],
    slides: { business_name: businessName }, ...extra,
  });
  const approve = (id: string) => {
    const preview = cli('produce', 'preview', id);
    assert.equal(preview.status, 'completed', JSON.stringify(preview));
    reviewImages(project, id, preview);
    const release = cli('produce', 'publish', id);
    assert.equal(release.status, 'completed', JSON.stringify(release));
    const receipt = cli('artifact', 'decide', id, 'approve', 'work').items[0].receipt;
    assert.ok(receipt);
    return { release, receipt };
  };
  cli('produce', 'install');
  prepare('first', business);
  const { release, receipt } = approve('first');
  prepare('other', '退货入库');
  const other = approve('other');
  assert.notEqual(other.receipt.id, receipt.id);
  assert.equal(cli('produce', 'slides-find', title).code, 'SLIDES_TITLE_AMBIGUOUS');
  assert.equal(cli('produce', 'slides-find', title, business).work.id, receipt.id);

  const original = read(release.entry);
  const edited = await JSZip.loadAsync(original);
  const xml = (part: string) => edited.file(part)!.async('string');
  const coverName = 'ppt/slides/slide1.xml';
  const ruleName = 'ppt/slides/slide2.xml';
  const orderName = 'ppt/presentation.xml';
  const cover = (await xml(coverName)).replace('岗位实操课', '讲师手工页眉');
  edited.file(coverName, cover);
  edited.file(ruleName, (await xml(ruleName)).replaceAll('143149', '254132'));
  // 讲师把规则页移到画面之后，登记应使用新的实际幻灯片顺序。
  const order = await xml(orderName);
  const ids = [...order.matchAll(/<p:sldId [^>]+\/>/g)].map(match => match[0]);
  edited.file(orderName, order.replace(ids.join(''), [ids[0], ids[2], ids[1], ids[3]].join('')));
  const draft = '设计/讲师版.pptx';
  const draftBytes = await edited.generateAsync({ type: 'nodebuffer' });
  write(draft, draftBytes);

  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const inputPath = '.product-docs/inputs/knowledge.json';
  const input = JSON.parse(read(inputPath).toString());
  const evidence = input.records[1];
  const claim = input.records[2];
  const agreement = read('agreement.md').toString().replace('5%', '8%');
  write('agreement.md', agreement);
  Object.assign(evidence, { revision: 2, source_version: '3', sha256: hash(agreement) });
  claim.revision = 2;
  claim.value.amount = '8';
  input.scopes[0].sources[evidence.source_id] = '3';
  input.documents[0].id = 'training-next';
  input.documents[0].proposed = input.documents[0].proposed.replace('5%', '8%');
  const trainedText = input.documents[0].proposed;
  write(inputPath, { ...input, base_digest: digest, submission_id: 'receiving-next' });
  const submitted = cli('knowledge', 'submit');
  assert.equal(submitted.status, 'prepared', JSON.stringify(submitted));
  const accepted = cli('knowledge', 'publish', 'receiving-next');
  assert.equal(accepted.revision, 2, JSON.stringify(accepted));
  const selectPath = '.product-docs/inputs/select.json';
  const grantPath = '.product-docs/selection-grants.json';
  const select = JSON.parse(read(selectPath).toString());
  const { grants: [grant] } = JSON.parse(read(grantPath).toString());
  write(selectPath, { ...select, revision: 2 });
  write(grantPath, { grants: [{ ...grant, revision: 2, digest: accepted.digest,
    records: input.records.map(({ id, revision }: { id: string; revision: number }) => ({ id, revision })),
    items: [{ ...grant.items[0], document: 'training-next', sha256: hash(trainedText) }],
  }] });
  prepare('refresh', business, { artifact_id: receipt.id, slides: { business_name: business, previous_revision: 1, design: draft } });
  const hiddenName = 'ppt/slides/slide4.xml';
  const exercise = await xml(hiddenName);
  edited.file(hiddenName, exercise.replace('<p:sld ', '<p:sld show="0" ').replace('判断练习', '主管审批专用'));
  write(draft, await edited.generateAsync({ type: 'nodebuffer' }));
  const rejected = cli('produce', 'preview', 'refresh');
  assert.equal(rejected.code, 'READER_CHECK_FAILED');
  assert.ok(rejected.diagnostics.some(({ code, reference }: { code: string; reference: string }) =>
    code === 'HIDDEN_SLIDE' && reference === hiddenName));
  assert.ok(rejected.diagnostics.some(({ code, reference }: { code: string; reference: string }) =>
    code === 'RESTRICTED_TERM' && reference === hiddenName));
  write(draft, draftBytes);
  const preview = cli('produce', 'preview', 'refresh');
  assert.equal(preview.status, 'completed', JSON.stringify(preview));
  write(draft, '修改了设计稿');
  assert.equal(cli('produce', 'publish', 'refresh').code, 'INPUT_CHANGED');
  write(draft, draftBytes);
  reviewImages(project, 'refresh', preview);
  const refreshed = cli('produce', 'publish', 'refresh');
  assert.equal(refreshed.status, 'completed', JSON.stringify(refreshed));
  assert.equal(refreshed.registration.question, null);
  const updated = refreshed.registration.items[0].receipt;
  assert.equal(updated.revision, 2);
  assert.equal(updated.references[0].page, 3);
  assert.equal(updated.references[0].knowledge_revision, 2);
  const final = await JSZip.loadAsync(read(refreshed.entry));
  assert.equal(await final.file(coverName)!.async('string'), cover);
  assert.equal(await final.file(hiddenName)!.async('string'), exercise);
  assert.match(await final.file(ruleName)!.async('string'), /最多超收 8%/);
  assert.match(await final.file(ruleName)!.async('string'), /254132/);
  assert.deepEqual(read(release.entry), original);
  assert.deepEqual(read(draft), draftBytes);
  assert.equal(cli('produce', 'publish', 'refresh').registration.items[0].receipt.revision, 2);
});
