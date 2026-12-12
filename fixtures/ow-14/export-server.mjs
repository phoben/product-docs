import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const build = 'export-fixture-v1';
const configuration = 'export-config-v1';
const role = 'operator';
const project = 'demo-project';
const ref = { file: 'guide.md', block_id: 'single_project_export' };
const policy = '每次项目导出只保留选定项目的明细。';

async function sourceVersions() {
  return {
    application: createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex'),
    policy: createHash('sha256').update(policy).digest('hex'),
  };
}

export async function targetFor(runner) {
  return {
    conclusion: { id: 'export-result', revision: 1 },
    scope: 'single-project',
    input: { id: `project-export-${runner}`, revision: 1 },
    runner, journey: 'export-project', environment: 'local-export-fixture',
    role, build, configuration, sources: await sourceVersions(),
    assertions: runner === 'web'
      ? [{ step_id: 'export', assertion_id: 'project-result' }]
      : [{ step_id: 'read-export', assertion_id: 'project-rows' }],
  };
}

function planBase(base, target) {
  return {
    id: target.journey,
    observation_for: { scope: 'single-project', conclusion: target.conclusion, input: target.input },
    role: target.role,
    target_sources: target.sources,
    environment: {
      id: target.environment, base_url: base, expected_build_version: target.build,
      source_versions: target.sources, version_path: '/version', version_field: 'version',
    },
  };
}

export function webPlan(base, target) {
  return {
    ...planBase(base, target),
    steps: [{
      id: 'export', text_ref: ref, action_id: 'export-project',
      actions: [{ type: 'goto', path: '/' }, { type: 'click', selector: '#export' }],
      checks: [{ id: 'project-result', text_ref: ref, selector: '[role=status]', expected_text: '项目导出完成：1 行，合计 110' }],
    }],
  };
}

export function httpPlan(base, target) {
  const basePlan = planBase(base, target);
  return {
    ...basePlan,
    environment: { ...basePlan.environment, headers: { authorization: 'Bearer private-demo-token' } },
    steps: [{
      id: 'export', text_ref: ref, path: '/export/project', method: 'POST', body: { project },
      expected_status: 201, checks: [{ id: 'created', text_ref: ref, type: 'json', path: ['scope'], expected: 'single-project' }],
    }, {
      id: 'read-export', text_ref: ref, path: '/export/project', method: 'GET',
      expected_status: 200, checks: [{ id: 'project-rows', text_ref: ref, type: 'json', path: ['rows'], expected: [{ project, units: 110 }] }],
    }],
  };
}

const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>导出样例</title>
<h1>项目导出</h1><button id="export">导出项目</button><p role="status"></p>
<script>
document.querySelector('#export').onclick = async () => {
  const request = await fetch('/export/project', {method: 'POST', body: JSON.stringify({project: '${project}'})});
  const response = await fetch('/export/project');
  if (!request.ok || !response.ok) return;
  const result = await response.json();
  const status = document.querySelector('[role=status]');
  status.dataset.observationScope = result.scope;
  status.textContent = '项目导出完成：' + result.rows.length + ' 行，合计 ' + result.rows.reduce((sum, row) => sum + row.units, 0);
};
</script></html>`;

export async function startExportFixture(root, options = {}) {
  const sources = await sourceVersions();
  if (options.omitPolicy) delete sources.policy;
  const actualRole = options.role ?? role;
  const output = join(root, 'project-export.json');
  const dataset = [{ project, units: options.units ?? 110 }, { project: 'other-project', units: 250 }];
  let count = 0;
  const server = createServer(async (request, response) => {
    const send = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(value));
    };
    try {
      if (request.url === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page);
      } else if (request.url === '/version') {
        send(200, { version: options.build ?? build, observation_context: {
          role: actualRole, configuration: options.configuration ?? configuration, sources,
        } });
      } else if (request.url !== '/export/project') send(404, {});
      else if (actualRole !== role) send(403, {});
      else if (request.method === 'POST') {
        let body = '';
        for await (const part of request) body += part;
        const input = JSON.parse(body);
        const rows = dataset.filter(row => row.project === input.project);
        await writeFile(output, JSON.stringify({ scope: 'single-project', rows }));
        count++;
        send(201, { scope: 'single-project' });
      } else if (request.method === 'GET') send(200, JSON.parse(await readFile(output, 'utf8')));
      else send(405, {});
    } catch { send(500, {}); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    count: () => count,
    exported: async () => JSON.parse(await readFile(output, 'utf8')),
    reset: async () => { await rm(output, { force: true }); count = 0; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
