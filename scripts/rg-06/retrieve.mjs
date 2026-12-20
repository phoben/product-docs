// 零模型检索预检。默认只跑公开回归题；留出题须先有独立评审封存和项目外明文。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { credentials } from './backend.mjs';
import {
  assertFreezeMatch, assertHandbookAuth, catalog, classifyAccess, desensitizeReceipt, handbookHits,
  loadHoldout, mergeReaderPages, outsideRoot, readFreeze, readIndexDigest, readJson, root, sha, usageUnknown,
  validateSeal, writeJson,
} from './lib.mjs';
import { retrieve, retrieveDetailed } from './ragflow.mjs';

const cli = resolve(process.argv[2] ?? join(root, 'dist/index.js'));
const sitesFile = resolve(process.argv[3] ?? join(root, 'build/rg-06/sites.json'));
const output = resolve(process.argv[4] ?? join(root, 'build/rg-06/receipts'));
const mode = process.argv[5] ?? 'public';
mkdirSync(output, { recursive: true });
const data = catalog();
const freeze = readFreeze();
const sites = readJson(sitesFile).sites;
const evidenceDir = process.env.RG06_EVIDENCE_DIR;

if (evidenceDir) {
  if (!outsideRoot(evidenceDir)) throw new Error('RG06_EVIDENCE_DIR 须为项目外绝对路径');
  mkdirSync(evidenceDir, { recursive: true });
}

function questions() {
  if (mode === 'holdout') {
    const sealFile = process.env.RG06_REVIEW_SEAL;
    if (!sealFile || !existsSync(sealFile)) throw new Error('留出题检索前须完成独立评审封存');
    if (!outsideRoot(sealFile)) throw new Error('独立评审封存须放在项目外');
    const indexDigest = readIndexDigest(join(dirname(sitesFile), 'index-summary.json'));
    if (!indexDigest) throw new Error('无法读取封存索引摘要');
    validateSeal(readJson(sealFile), freeze, indexDigest);
    const holdout = loadHoldout();
    if (!holdout) throw new Error('留出题检索须设置项目外 RG06_HOLDOUT_FILE');
    assertFreezeMatch(holdout, freeze);
    return holdout;
  }
  if (mode !== 'public') throw new Error('模式只能是 public 或 holdout');
  return data.public_regression;
}

function siteFor(kind) {
  const site = sites.find(item => item.kind === kind);
  if (!site) throw new Error('缺少 ' + kind + ' 对照库');
  return site;
}

function otherSite(kind) {
  return siteFor(kind === 'warehouse' ? 'erpnext' : 'warehouse');
}

function roleKey(kind) {
  return kind === 'warehouse' ? 'clerk' : 'buyer';
}

function manualPath(site) {
  return join(site.project, site.b.directory, 'manual.md');
}

function saveEvidence(id, payload) {
  if (!evidenceDir) return;
  writeJson(join(evidenceDir, id + '.json'), payload);
}

async function searchHandbook(site, question) {
  const creds = credentials(roleKey(site.kind));
  const policy = readJson(site.a.policy);
  const receipt = readJson(site.a.receipt);
  const manual = readFileSync(manualPath(site), 'utf8');
  assertHandbookAuth(policy, receipt, site, creds, sha(manual));
  const result = await retrieve(creds.reader, receipt.dataset, receipt.document, question);
  const top5 = handbookHits(result.chunks, manual);
  return {
    status: result.chunks.length ? 'completed' : 'unknown',
    clarify: false,
    items: result.chunks.length,
    top5,
    citations: top5.filter(item => item.citation).length,
    latency_kind: 'request',
    request_ms: result.latency_ms,
    latency_ms: result.latency_ms,
    evidence: result.chunks.slice(0, 5).map((chunk, index) => ({
      ...top5[index], text: String(chunk.content ?? chunk.text ?? ''),
    })),
  };
}

async function connect(receipt, key, policyFile) {
  const child = spawn(process.execPath, [cli, 'mcp', '--rag-release', receipt], {
    env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: key, ONTOWICK_QUERY_POLICY_FILE: policyFile, ONTOWICK_MCP_POLICY: undefined },
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 180000, windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', value => { stderr += value; });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const request = async (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await lines.next();
    if (line.done) throw new Error('MCP 连接提前退出');
    return JSON.parse(line.value);
  };
  try {
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'rg06', version: '1' } });
  } catch (error) {
    child.stdin.end();
    const [code] = await closed;
    const failure = new Error('MCP 启动失败');
    failure.startup = true;
    failure.code = code;
    failure.stderr = stderr;
    failure.cause = error;
    throw failure;
  }
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    call: (name, args) => request('tools/call', { name, arguments: args }),
    close: async () => { child.stdin.end(); await closed; },
    stderr: () => stderr,
  };
}

async function searchEntries(site, question) {
  const creds = credentials(roleKey(site.kind));
  const mcp = await connect(site.b.receipt, creds.reader, site.b.policy);
  const queryStarted = Date.now();
  try {
    const pages = [];
    let payload = {};
    let firstPayload;
    let cursor;
    let stop_reason = null;
    let pageCount = 0;
    while (mergeReaderPages(pages).length < 5) {
      const reply = await mcp.call('ontowick_rag_search', cursor ? { question, cursor } : { question });
      pageCount += 1;
      if (reply.error) {
        stop_reason = 'mcp_error';
        break;
      }
      payload = reply.result?.structuredContent ?? {};
      firstPayload ??= payload;
      const items = Array.isArray(payload.items) ? payload.items : [];
      pages.push(items);
      if (payload.status === 'clarify') {
        stop_reason = 'clarify';
        break;
      }
      if (!payload.next_cursor) {
        stop_reason = mergeReaderPages(pages).length < 5 ? 'no_more_pages' : null;
        break;
      }
      if (pageCount >= 5) {
        stop_reason = 'page_limit';
        break;
      }
      cursor = payload.next_cursor;
    }
    const collected = mergeReaderPages(pages);
    const excluded = Array.isArray(firstPayload?.excluded_examples) ? firstPayload.excluded_examples
      .filter(item => item && typeof item.reference === 'string' && Array.isArray(item.unmatched_conditions))
      .map(item => ({ reference: item.reference, unmatched_conditions: item.unmatched_conditions })) : [];
    const top5 = collected.slice(0, 5).map((item, index) => ({
      rank: index + 1,
      rule: item.title ?? null,
      citation: item.reference ?? null,
    }));
    const query_ms = Date.now() - queryStarted;
    return {
      status: stop_reason === 'mcp_error' ? 'error' : firstPayload?.status ?? 'unknown',
      clarify: firstPayload?.status === 'clarify',
      items: collected.length,
      top5,
      top5_count: top5.length,
      citations: top5.filter(item => item.citation).length,
      pages: pageCount,
      stop_reason,
      latency_kind: 'session',
      query_ms,
      check: Array.isArray(firstPayload?.check) ? firstPayload.check.length : 0,
      excluded_examples: excluded.length,
      evidence: {
        items: collected.slice(0, 5),
        ...(firstPayload?.clarify ? { clarify: firstPayload.clarify } : {}),
        ...(Array.isArray(firstPayload?.check) ? { checks: firstPayload.check } : {}),
        ...(excluded.length ? { excluded_examples: excluded } : {}),
      },
    };
  } finally {
    await mcp.close();
  }
}

async function probeDataset(readerKey, dataset, document, question) {
  const started = Date.now();
  const result = await retrieveDetailed(readerKey, dataset, document, question);
  return { ...classifyAccess(result), latency_ms: Date.now() - started, http: result.http, code: result.code };
}

async function probeMcp(receipt, readerKey, policyFile, question) {
  const started = Date.now();
  try {
    const mcp = await connect(receipt, readerKey, policyFile);
    try {
      const reply = await mcp.call('ontowick_rag_search', { question });
      if (reply.error) {
        const message = String(reply.error.message ?? '');
        if (message.includes('RAG_QUERY_UNAUTHORIZED') || message.includes('当前查询授权不可用') || message.includes('查询授权不可用')) {
          return { status: 'denied', kind: 'permission', latency_ms: Date.now() - started };
        }
        return { status: 'error', kind: 'receipt', evidence: 'insufficient', latency_ms: Date.now() - started };
      }
      const items = Array.isArray(reply.result?.structuredContent?.items) ? reply.result.structuredContent.items : [];
      return { ...classifyAccess({ ok: true, items }), latency_ms: Date.now() - started };
    } finally {
      await mcp.close();
    }
  } catch (error) {
    const stderr = String(error.stderr ?? error.message ?? '');
    if (stderr.includes('RAG_QUERY_UNAUTHORIZED') || stderr.includes('当前查询授权不可用') || stderr.includes('查询授权不可用')) {
      return { status: 'denied', kind: 'permission', latency_ms: Date.now() - started };
    }
    return {
      status: 'error', kind: error.startup ? 'startup' : 'network', evidence: 'insufficient',
      latency_ms: Date.now() - started,
    };
  }
}

async function crossRole(site, question) {
  const creds = credentials(roleKey(site.kind));
  const foreign = otherSite(site.kind);
  return {
    reader: site.role,
    foreign_role: foreign.role,
    a: await probeDataset(creds.reader, foreign.a.dataset, foreign.a.document, question),
    b_dataset: await probeDataset(creds.reader, foreign.b.dataset, foreign.b.document, question),
    b_mcp: await probeMcp(foreign.b.receipt, creds.reader, site.b.policy, question),
  };
}

const rows = [];
for (const item of questions()) {
  const site = siteFor(item.kind);
  const record = {
    id: item.id, role: item.role, kind: item.kind, scene: item.scene ?? 'public',
    question_sha256: sha(item.question),
    usage: usageUnknown(),
  };
  if (item.scene === '跨岗位') {
    record.cross = await crossRole(site, item.question);
    record.a = record.cross.a;
    record.b = record.cross.b_mcp;
  } else {
    const handbook = await searchHandbook(site, item.question);
    const sessionStarted = Date.now();
    const entries = await searchEntries(site, item.question);
    entries.session_ms = Date.now() - sessionStarted;
    entries.latency_ms = entries.session_ms;
    saveEvidence(item.id, {
      id: item.id, question_sha256: record.question_sha256,
      a: { status: handbook.status, items: handbook.evidence },
      b: { status: entries.status, ...entries.evidence },
    });
    record.a = { ...handbook };
    record.b = { ...entries };
    delete record.a.evidence;
    delete record.b.evidence;
  }
  const receipt = desensitizeReceipt(record);
  writeJson(join(output, item.id + '.json'), receipt);
  rows.push(receipt);
}

if (mode === 'public') {
  for (const kind of ['warehouse', 'erpnext']) {
    const site = siteFor(kind);
    const sample = data.public_regression.find(item => item.kind === kind);
    const probe = await crossRole(site, sample.question);
    const receipt = desensitizeReceipt({
      id: 'rg06-x-' + roleKey(kind),
      role: site.role,
      kind,
      scene: '跨岗位公开探针',
      question_sha256: sha(sample.question),
      usage: usageUnknown(),
      cross: probe,
    });
    writeJson(join(output, receipt.id + '.json'), receipt);
    rows.push(receipt);
  }
}

const summary = {
  status: 'completed',
  mode,
  freeze_digest: freeze.digest,
  answer_model: 'untested',
  questions: rows.length,
  receipts: rows.map(row => row.id),
};
writeJson(join(output, 'summary.json'), summary);
console.log(JSON.stringify(summary));
