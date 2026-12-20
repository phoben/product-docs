// 为本机 RAGFlow 建立 RG-06 独立合成租户。凭据只写入项目外受控目录。
import { constants, publicEncrypt, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.RG06_RAGFLOW_HOME ?? 'E:/OntoWick-RAGFlow';
const privateDir = process.env.RG06_PRIVATE_DIR ?? join(home, 'private/rg06-synthetic-tenants');
const endpoint = 'http://127.0.0.1:19380/api/v1';
const model = 'bge-small-zh-v1.5';
const provider = 'OpenAI-API-Compatible';
const roles = [
  { slug: 'clerk', role: '仓管员', kind: 'warehouse' },
  { slug: 'buyer', role: '采购员', kind: 'erpnext' },
];
mkdirSync(privateDir, { recursive: true });
const put = (file, value, flag = 'w') => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag });
const raw = file => JSON.parse(readFileSync(file, 'utf8'));
const pem = readFileSync(join(home, 'upstream/conf/public.pem'));

async function request(method, path, body, authorization) {
  const headers = { 'Content-Type': 'application/json' };
  if (authorization) headers.Authorization = authorization;
  const response = await fetch(endpoint + path, {
    method, headers, redirect: 'error', signal: AbortSignal.timeout(30000),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok || data.code !== 0) {
    throw new Error(method + ' ' + path + ' ' + response.status);
  }
  return { data: data.data, token: response.headers.get('authorization') };
}

async function setup(spec) {
  const profile = join(privateDir, spec.slug + '.json');
  const fresh = !existsSync(profile);
  if (fresh) {
    put(profile, {
      email: 'ontowick-rg06-' + spec.slug + '-' + randomBytes(3).toString('hex') + '@local.test',
      password: randomBytes(22).toString('hex') + 'Qx8!',
    }, 'wx');
  }
  const record = raw(profile);
  const password = publicEncrypt({ key: pem, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(Buffer.from(record.password).toString('base64'))).toString('base64');
  const body = { email: record.email, password };
  let login;
  try { login = await request('POST', '/auth/login', body); }
  catch (error) {
    if (!fresh) throw error;
    login = await request('POST', '/users', { ...body, nickname: 'RG06 ' + spec.slug });
  }
  if (!login.token) throw new Error('测试身份未取得会话');
  const bearer = login.token;
  const provs = (await request('GET', '/providers', undefined, bearer)).data;
  if (!Array.isArray(provs)) throw new Error('无法核对模型宿主');
  if (!provs.some(item => (item.provider_name ?? item.name) === provider)) {
    await request('PUT', '/providers', { provider_name: provider }, bearer);
  }
  let models = (await request('GET', '/models?model_type=embedding', undefined, bearer)).data;
  if (!models.some(item => item.name === model && item.instance_name === 'OntoWick')) {
    await request('POST', '/providers/' + provider + '/instances', {
      instance_name: 'OntoWick', base_url: 'http://embedding:80/v1', api_key: 'local-only',
      model_info: [{ model_name: model, model_type: ['embedding'], max_tokens: 512 }],
    }, bearer);
    models = (await request('GET', '/models?model_type=embedding', undefined, bearer)).data;
  }
  const active = models.find(item => item.name === model && item.instance_name === 'OntoWick');
  if (!active?.model_id) throw new Error('测试模型未就绪');
  await request('PATCH', '/models/default', {
    model_type: 'embedding', model_provider: active.provider_name,
    model_instance: active.instance_name, model_name: active.name, model_id: active.model_id,
  }, bearer);
  for (const name of ['publish', 'reader']) {
    if (record[name]) continue;
    const created = await request('POST', '/system/tokens', { name: 'RG06 ' + name }, bearer);
    if (!created.data?.token) throw new Error('测试账户凭据未签发');
    record[name] = created.data.token;
    put(profile, record);
  }
  record.tenant = active.tenant_id;
  record.role = spec.role;
  record.kind = spec.kind;
  put(profile, record);
  return { tenant: record.tenant, slug: spec.slug, role: spec.role };
}

export function credentials(slug) {
  const record = raw(join(privateDir, slug + '.json'));
  if (!record.publish || !record.reader || !record.tenant) throw new Error('测试身份未完成配置');
  return { publish: record.publish, reader: record.reader, tenant: record.tenant, role: record.role, kind: record.kind };
}

export { roles, privateDir };

if (process.argv[2] === 'setup') {
  const results = [];
  try {
    for (const item of roles) results.push(await setup(item));
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', message: error.message }));
    process.exit(1);
  }
  if (new Set(results.map(row => row.tenant)).size !== roles.length) throw new Error('隔离租户身份不唯一');
  console.log(JSON.stringify({
    status: 'ready', accounts: results.length, independentTenantScopes: true,
    embedding: model, rerank: 'unset',
  }));
}
