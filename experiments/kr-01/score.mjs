import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readFrozen } from './frozen.mjs';

readFrozen('./reference.md');
const rubric = JSON.parse(readFrozen('./rubric.json'));
const normalized = text => typeof text === 'string' ? text.normalize('NFKC').replaceAll(/\s+/g, '').toLowerCase() : '';

export function score(submission) {
  const { questions, statements } = submission ?? {};
  assert.ok(Array.isArray(questions) && new Set(questions).size === questions.length
    && questions.every(id => typeof id === 'string' && Object.hasOwn(rubric.questions, id))
    && Array.isArray(statements), '评分输入必须包含唯一的题目编号及判断清单');
  const matched = new Map(questions.map(id => [id, new Set()]));
  let rejectedStatements = 0;
  for (const statement of statements) {
    const { question, phase, fact, source } = statement ?? {};
    const expression = normalized(fact);
    const check = matched.has(question) && rubric.questions[question]?.find(id => {
      const [expectedPhase, expectedSource, ...equivalents] = rubric.checks[id];
      return phase === expectedPhase && source === expectedSource
        && equivalents.some(equivalent => normalized(equivalent) === expression);
    });
    if (check) matched.get(question).add(check);
    else rejectedStatements++;
  }
  const results = questions.map(id => {
    const checks = rubric.questions[id];
    if (checks === null) return { id, status: 'ambiguous', covered: [], missing: [], sources: [] };
    const covered = checks.filter(check => matched.get(id).has(check));
    const missing = checks.filter(check => !matched.get(id).has(check));
    const sources = [...new Set(covered.map(check => rubric.checks[check][1]))];
    return { id, status: missing.length === 0 ? 'covered' : covered.length ? 'partial' : 'missing', covered, missing, sources };
  });
  const numerator = results.reduce((sum, item) => sum + item.covered.length, 0);
  const denominator = numerator + results.reduce((sum, item) => sum + item.missing.length, 0);
  return {
    version: rubric.version, questions: results,
    coverage: { numerator, denominator, ratio: denominator === 0 ? null : numerator / denominator },
    rejectedStatements,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(score(JSON.parse(readFileSync(0, 'utf8'))), null, 2));
  } catch {
    console.error('无法评分，请检查 JSON、题目编号和判断清单格式。');
    process.exitCode = 1;
  }
}
