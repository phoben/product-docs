import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function createApplication(stateFile, variant = 'base') {
  let queue = Promise.resolve();
  const read = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  const update = (work) => {
    const pending = queue.then(async () => {
      const state = await read();
      const result = work(state);
      await writeFile(stateFile, JSON.stringify(state, null, 2));
      return result;
    });
    queue = pending.catch(() => {});
    return pending;
  };
  return createServer(async (request, response) => {
    const send = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(value));
    };
    try {
      const url = new URL(request.url, 'http://localhost');
      const role = request.headers['x-role'] || url.searchParams.get('role') || 'employee';
      if (request.method === 'GET' && url.pathname === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page(role, variant));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/version') return send(200, { version: `fixture-${variant}` });
      if (!['employee', 'manager'].includes(role)) return send(403, { error: '当前角色无权访问申请系统' });
      if (variant === 'permission-change' && role === 'employee') return send(403, { error: '当前版本仅主管可访问' });
      if (request.method === 'GET' && url.pathname === '/api/requests') return send(200, (await read()).requests);
      if (request.method === 'GET' && url.pathname === '/api/report') {
        const state = await read();
        return send(200, { approved: state.requests.filter(item => item.status === 'approved').length });
      }
      let body = '';
      for await (const part of request) {
        body += part;
        if (body.length > 10000) return send(413, { error: '输入过长' });
      }
      const input = body ? JSON.parse(body) : {};
      if (request.method === 'POST' && url.pathname === '/api/requests') {
        if (typeof input.title !== 'string' || !input.title.trim()) return send(400, { error: '请填写申请内容' });
        if (variant === 'condition-change' && input.title.trim().length < 5) return send(400, { error: '申请内容至少五个字符' });
        const result = await update(state => {
          const item = { id: state.nextId++, title: input.title.trim(), status: 'pending' };
          state.requests.push(item);
          return item;
        });
        return send(201, result);
      }
      const approve = url.pathname.match(/^\/api\/requests\/(\d+)\/approve$/);
      if (request.method === 'POST' && approve) {
        if (role !== 'manager') return send(403, { error: '仅主管可以审批' });
        const result = await update(state => {
          const item = state.requests.find(item => item.id === Number(approve[1]));
          if (!item) return { code: 404, error: '申请不存在' };
          if (item.status !== 'pending') return { code: 409, error: '申请已审批' };
          item.status = 'approved';
          return item;
        });
        return send(result.code || 200, result);
      }
      send(404, { error: '入口不存在' });
    } catch (error) {
      send(error instanceof SyntaxError ? 400 : 500, { error: error instanceof SyntaxError ? '请求格式不正确' : '无法处理请求' });
    }
  });
}

function page(role, variant) {
  const safeRole = ['employee', 'manager'].includes(role) ? role : 'guest';
  const label = variant === 'rename' ? '发送申请' : '提交申请';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>申请与审批样例</title>
  <body><h1>申请工作台</h1><p>版本 fixture-${variant}，当前角色 ${safeRole}</p>
  <nav><a href="/?role=employee">员工</a> <a href="/?role=manager">主管</a></nav>
  <form><label>申请内容<input name="title" required></label><button>${label}</button></form>
  <p role="status"></p><section id="list"></section><p id="report"></p>
  <script>
  const role = '${safeRole}';
  async function api(path, method='GET', body) {
    const response = await fetch(path, {method, headers: {'content-type':'application/json','x-role':role}, body: body ? JSON.stringify(body) : undefined});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  }
  async function refresh() {
    const list = await api('/api/requests');
    document.querySelector('#list').replaceChildren(...list.map(item => {
      const row = document.createElement('p');
      row.textContent = item.title + ' — ' + (item.status === 'pending' ? '待审批' : '已通过');
      if (role === 'manager' && item.status === 'pending') {
        const button = document.createElement('button'); button.textContent = '批准';
        button.onclick = async () => { try { await api('/api/requests/'+item.id+'/approve','POST'); await refresh(); } catch(error) { document.querySelector('[role=status]').textContent=error.message; } };
        row.append(button);
      }
      return row;
    }));
    const report = await api('/api/report'); document.querySelector('#report').textContent='已通过申请数量：'+report.approved;
  }
  document.querySelector('form').onsubmit=async event=>{event.preventDefault();try{await api('/api/requests','POST',{title:new FormData(event.target).get('title')});document.querySelector('[role=status]').textContent='提交成功，申请进入待审批';await refresh();}catch(error){document.querySelector('[role=status]').textContent=error.message;}};
  refresh().catch(error=>document.querySelector('[role=status]').textContent=error.message);
  </script></body></html>`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.env.FIXTURE_STATE || resolve('state.json');
  const variant = process.env.FIXTURE_VARIANT || 'base';
  if (!['base', 'rename', 'condition-change', 'permission-change'].includes(variant)) throw new Error('未知样例版本');
  const server = createApplication(file, variant);
  server.listen(Number(process.env.PORT || 4173), '127.0.0.1', () => console.log(`样例地址 http://127.0.0.1:${server.address().port}`));
}
