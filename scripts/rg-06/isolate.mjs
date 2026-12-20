// 核对照出题明文没有进入仓库公开材料。无私有文件时只检查公开目录不含问法字段。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  catalog, holdoutQuestions, indexQuestions, loadHoldout, publicQuestions, root,
} from './lib.mjs';

const data = catalog();
const holdout = loadHoldout();
const questions = holdoutQuestions(holdout);
const leaks = [];

function scan(label, text) {
  for (const question of questions) {
    if (text.includes(question)) leaks.push({ label });
  }
}

if (Array.isArray(data.holdout) || (Array.isArray(data.holdout_index) && data.holdout_index.some(item => item.question))) {
  leaks.push({ label: 'catalog_holdout_plaintext' });
}
scan('index_questions', indexQuestions(data).join('\n'));
scan('public_regression', publicQuestions(data).join('\n'));
scan('rg05_test', readFileSync(join(root, 'tests/rg-05.test.ts'), 'utf8'));
scan('rg05_fixture', readFileSync(join(root, 'fixtures/rg-05/prepare.mjs'), 'utf8'));
scan('rg05_validation', readFileSync(join(root, 'docs/validation/RG-05.md'), 'utf8'));
scan('catalog', readFileSync(join(root, 'fixtures/rg-06/catalog.json'), 'utf8'));
scan('review_packet', readFileSync(join(root, 'fixtures/rg-06/review-packet.md'), 'utf8'));
scan('rg06_validation', readFileSync(join(root, 'docs/validation/RG-06.md'), 'utf8'));

const retrieve = readFileSync(join(root, 'scripts/rg-06/retrieve.mjs'), 'utf8');
if (retrieve.includes('review-packet') || retrieve.includes('draft-expected') || retrieve.includes('sealed-expected')
    || retrieve.includes('scoring.json') || retrieve.includes('scoring_file')) {
  leaks.push({ label: 'retrieve_reads_expected' });
}

const extra = process.argv[2];
if (extra) {
  const holdoutFile = process.env.RG06_HOLDOUT_FILE ? resolve(process.env.RG06_HOLDOUT_FILE) : '';
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(json|jsonl|md|txt)$/.test(name) && resolve(path) !== holdoutFile) {
        scan(path, readFileSync(path, 'utf8'));
      }
    }
  };
  walk(extra);
}

if (leaks.length) {
  console.error(JSON.stringify({ status: 'blocked', code: 'HOLDOUT_LEAK', leaks: leaks.map(item => item.label) }));
  process.exit(1);
}
console.log(JSON.stringify({
  status: 'isolated', holdout_loaded: Boolean(holdout), holdout_count: questions.length, scanned_index: extra ?? null,
}));
