import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { httpPlan, startExportFixture, targetFor, webPlan } from './export-server.mjs';

const entry = process.argv[2] ?? fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), 'ow-14 run '));
const fixture = await startExportFixture(root);
const inputFile = join(root, '.product-docs', 'inputs', 'verify.json');

async function verify(target, request, expectedStatus) {
  await writeFile(inputFile, JSON.stringify({ target, ...request }));
  const args = [entry, 'verify', '--runner', target.runner, '--json'];
  const stdout = await run(process.execPath, args, { cwd: root }).then(result => {
    assert.equal(expectedStatus, 'passed');
    return result.stdout;
  }, error => {
    assert.equal(error.code, 1);
    return error.stdout;
  });
  const result = JSON.parse(stdout);
  assert.equal(result.status, expectedStatus);
  return result;
}

try {
  await mkdir(join(root, '.product-docs', 'inputs'), { recursive: true });
  const receipts = [];
  for (const [runner, createPlan] of [['web', webPlan], ['http', httpPlan]]) {
    const target = await targetFor(runner);
    const result = await verify(target, { plan: createPlan(fixture.base, target) }, 'passed');
    assert.deepEqual(await fixture.exported(), { scope: 'single-project', rows: [{ project: 'demo-project', units: 110 }] });
    const saved = await readFile(join(root, result.file), 'utf8');
    for (const privateValue of [fixture.base, 'private-demo-token', 'demo-project']) assert.ok(!saved.includes(privateValue));
    const ref = { observation_id: result.observation.id };
    const stale = await verify({ ...target, sources: { ...target.sources, policy: 'policy-next' } }, ref, 'blocked');
    const wrongScope = await verify({ ...target, scope: 'group' }, ref, 'blocked');
    assert.equal(stale.code, 'STALE_EVIDENCE');
    assert.equal(wrongScope.code, 'OBSERVATION_SCOPE_MISMATCH');
    assert.equal(await readFile(join(root, result.file), 'utf8'), saved);
    await fixture.reset();
    await assert.rejects(fixture.exported, { code: 'ENOENT' });
    receipts.push({ observation: result.observation, source_recheck: stale.code, group_recheck: wrongScope.code, reset: 'passed' });
  }
  console.log(JSON.stringify(receipts, null, 2));
} finally {
  await fixture.close();
  await rm(root, { recursive: true, force: true });
}
