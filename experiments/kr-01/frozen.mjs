import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const baseline = 'b7117d99d5cb800a0e8e4f563e25709e534443f3';
export const digests = Object.freeze({
  '../../fixtures/kr-01/questions.json': '1970c585426448f8792bf3f27be063c4f74e3195b468d5639a011ab3afc35967',
  '../../fixtures/kr-01/legacy-book.json': 'b749fe8165cc2e5e553c9df26213fe5edf97f932ee4b2d04b212ced778a40b3d',
  './reference.md': '7c890e3bfaea7a3c804fbd782671f5ba46c6923602e7fa8f9cf609a034590be9',
  './rubric.json': 'f84d48dde91a3f034a4ba8c14b46152a22640fe17c3480f5681d5ba92141318e',
});

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readFrozen(path) {
  const bytes = readFileSync(new URL(path, import.meta.url));
  assert.equal(sha256(bytes), digests[path], '基准文件与冻结摘要不一致：' + path);
  return bytes;
}
