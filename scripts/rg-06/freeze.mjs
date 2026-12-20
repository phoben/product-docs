// 冻结 #137 留出问法。明文只从项目外 RG06_HOLDOUT_FILE 读取，仓库只保留摘要。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertFreezeMatch, catalog, holdoutQuestions, indexQuestions,
  loadHoldout, overlap, publicQuestions, readFreeze, root, writeJson,
} from './lib.mjs';

const data = catalog();
const holdout = loadHoldout();
const output = process.argv[2];
const frozen = readFreeze();

if (!holdout) {

  console.log(JSON.stringify({
    status: 'frozen', digest: frozen.digest, holdout_count: frozen.holdout_count,
    frozen_at: frozen.frozen_at ?? 'unknown', recomputed: false,
  }));
  process.exit(0);
}

const questions = holdoutQuestions(holdout);
const blocked = [
  ...overlap(questions, publicQuestions(data)).map(() => 'public_regression'),
  ...overlap(questions, indexQuestions(data)).map(() => 'index_questions'),
];
const tuning = readFileSync(join(root, 'tests/rg-05.test.ts'), 'utf8')
  + readFileSync(join(root, 'docs/validation/RG-05.md'), 'utf8');
for (const question of questions) {
  if (tuning.includes(question)) blocked.push('rg05_tuning');
}
if (blocked.length) {
  console.error(JSON.stringify({ status: 'blocked', code: 'HOLDOUT_OVERLAP', blocked }));
  process.exit(1);
}
if (new Set(questions).size !== questions.length) {
  console.error(JSON.stringify({ status: 'blocked', code: 'HOLDOUT_DUPLICATE' }));
  process.exit(1);
}

const record = assertFreezeMatch(holdout, frozen);
if (output) writeJson(output, frozen);
console.log(JSON.stringify({
  status: 'frozen', digest: record.digest, holdout_count: record.holdout_count,
  frozen_at: frozen.frozen_at ?? 'unknown', recomputed: true, ...(output ? { output } : {}),
}));
