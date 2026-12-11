import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const target = process.env.FIXTURE_STATE || resolve('state.json');
await writeFile(target, JSON.stringify({ nextId: 1, requests: [] }, null, 2));
console.log('演示数据已重置');
