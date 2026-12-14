import assert from 'node:assert/strict';

function cosine(left, right) {
  assert.ok(left.length > 0 && left.length === right.length, '向量维度不一致');
  let dot = 0, leftNorm = 0, rightNorm = 0;
  for (let i = 0; i < left.length; i++) {
    dot += left[i] * right[i];
    leftNorm += left[i] ** 2;
    rightNorm += right[i] ** 2;
  }
  const score = dot / Math.sqrt(leftNorm * rightNorm);
  assert.ok(Number.isFinite(score), '编码器返回了无效向量');
  return score;
}

async function hits(lookup, text) {
  const answer = await lookup(text);
  assert.ok(Array.isArray(answer.results), '当前授权范围无法读取');
  return answer.results;
}

// 每次对照由同一个固定授权视图查问和列举规则。只在本次调用中保存向量。
export async function compareVectorRecall(lookup, embed, queries) {
  const started = performance.now();
  const cpu = process.cpuUsage();
  const corpus = [];
  for (const hit of await hits(lookup, '')) {
    if (!hit.basis?.some(item => item.relation === 'supports')) continue;
    const vector = await embed(hit.record.name, 'passage');
    corpus.push({ hit, vector });
  }
  const index = {
    ms: performance.now() - started,
    cpuMicros: process.cpuUsage(cpu),
    bytes: corpus.reduce((size, item) => size + item.vector.byteLength, 0),
  };

  const samples = [];
  for (const text of queries) {
    const startHybrid = performance.now();
    const hybrid = await hits(lookup, text);
    const hybridMs = performance.now() - startHybrid;
    const startVector = performance.now();
    const additional = [];
    if (corpus.length) {
      const query = await embed(text, 'query');
      const matched = new Set(hybrid.map(item => item.record.id));
      const candidates = corpus.map(({ hit, vector }) => ({ hit, score: cosine(query, vector) }))
        .sort((a, b) => b.score - a.score || (a.hit.record.id < b.hit.record.id ? -1 : 1));
      // 试验只检查前三个语义候选的增量，保留已有候选和顺序。
      additional.push(...candidates.slice(0, 3).map(item => item.hit).filter(hit => !matched.has(hit.record.id)));
    }
    samples.push({ text, hybrid, additional, hybridMs, vectorMs: performance.now() - startVector });
  }
  return { index, samples };
}
