import { retrieveBudget } from './lib.mjs';

export const endpoint = 'http://127.0.0.1:19380';

export async function ragRequest(key, method, route, body, timeout = 30000) {
  const result = await ragExchange(key, method, route, body, timeout);
  if (!result.ok) throw new Error(method + ' ' + route + ' ' + result.http);
  return result.data;
}

export async function ragExchange(key, method, route, body, timeout = 30000) {
  const headers = { Authorization: 'Bearer ' + key };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  try {
    const response = await fetch(endpoint + '/api/v1' + route, {
      method, headers, body: payload, redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    const data = await response.json();
    const denied = response.status === 401 || response.status === 403
      || data.code === 108 || data.code === 109 || data.code === 403
      || data.message === 'Permission denied';
    return {
      ok: response.ok && data.code === 0,
      http: response.status,
      code: data.code,
      data: data.data,
      denied,
    };
  } catch (error) {
    return { ok: false, http: 0, code: null, data: undefined, denied: false, network: true, message: String(error) };
  }
}

export async function createDataset(key, name) {
  return ragRequest(key, 'POST', '/datasets', {
    name, permission: 'me', language: 'Chinese', parse_type: 1, parser_id: 'naive',
  });
}

export async function readDataset(key, dataset) {
  const listed = await ragRequest(key, 'GET', '/datasets?id=' + dataset);
  const rows = Array.isArray(listed) ? listed : listed?.datasets ?? listed?.data ?? [];
  const found = (Array.isArray(rows) ? rows : []).find(item => item.id === dataset) ?? (listed?.id === dataset ? listed : undefined);
  if (!found) {
    const all = await ragRequest(key, 'GET', '/datasets?page=1&page_size=100');
    const pool = Array.isArray(all) ? all : all?.datasets ?? [];
    return pool.find(item => item.id === dataset);
  }
  return found;
}

export function datasetSummary(dataset) {
  if (!dataset) return { status: 'unknown' };
  return {
    id: dataset.id,
    embedding_model: dataset.embedding_model ?? 'unknown',
    parser_id: dataset.parser_id ?? dataset.chunk_method ?? 'unknown',
    language: dataset.language ?? 'unknown',
    permission: dataset.permission ?? 'unknown',
    similarity_threshold: dataset.similarity_threshold ?? 'unknown',
    chunk_count: dataset.chunk_count ?? 'unknown',
    document_count: dataset.document_count ?? 'unknown',
    rerank: dataset.rerank_id || 'unset',
  };
}

export async function retrieve(key, dataset, document, question) {
  const result = await retrieveDetailed(key, dataset, document, question);
  if (!result.ok) throw new Error('retrieval ' + (result.denied ? 'denied' : result.network ? 'network' : result.http));
  return { latency_ms: result.latency_ms, chunks: result.chunks };
}

export async function retrieveDetailed(key, dataset, document, question) {
  const started = Date.now();
  const result = await ragExchange(key, 'POST', '/retrieval', {
    question, dataset_ids: [dataset], document_ids: [document], ...retrieveBudget,
  });
  return {
    ...result,
    latency_ms: Date.now() - started,
    chunks: Array.isArray(result.data?.chunks) ? result.data.chunks : [],
  };
}

export async function listChunks(key, dataset, document) {
  const data = await ragRequest(key, 'GET', '/datasets/' + dataset + '/documents/' + document + '/chunks?page_size=100');
  return Array.isArray(data?.chunks) ? data.chunks : [];
}
