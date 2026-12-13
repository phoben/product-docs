import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import { sourceIdentityContext } from '../source-identity.ts';
import { canonicalPath } from '../paths.ts';
import { digest, jsonObject, missing, object, type Inventory, type Report, type Scope } from './inventory.ts';

const sourceId = (value: unknown): value is string => typeof value === 'string' && /^source_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const slash = (value: string) => value.split(sep).join('/');
const localKey = (root: string) => 'local:' + root;
const inside = (path: string) => !isAbsolute(path) && path !== '..' && !path.startsWith('../');

function remoteLabel(origin: string) {
  if (/^git@[A-Za-z0-9.-]+:[A-Za-z0-9_./-]+$/.test(origin)) return 'remote:' + origin;
  try {
    const url = new URL(origin);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return 'remote:' + origin;
  } catch { /* 本机路径或不受支持的远程地址仅按摘要引用。 */ }
  return 'remote-sha256:' + digest(origin);
}

export async function inspectSourceLocations(root: string, config: Record<string, unknown> | undefined, report: Report) {
  const configured = config?.sources ?? [{ path: '.' }];
  const scopes: Scope[] = [];
  const sources: Array<{ key: string; portableKey: string; root?: string; git?: { scope: string; registry: string } }> = [];
  if (!Array.isArray(configured) || !configured.length) {
    report('unknown_format', 'product-docs.config.json', '旧项目来源配置须为非空路径列表');
    return { scopes, sources };
  }
  for (const [index, source] of configured.entries()) {
    if (!object(source) || typeof source.path !== 'string' || !source.path) {
      report('unknown_format', 'product-docs.config.json', '旧项目来源条目缺少有效路径');
      continue;
    }
    if (Object.keys(source).some(key => key !== 'path')) report('unknown_format', 'product-docs.config.json', '旧项目来源含当前转换器无法识别的字段');
    const absolute = resolve(root, source.path);
    const portable = slash(relative(root, absolute)) || '.';
    try {
      const context = await sourceIdentityContext(absolute);
      if (!(await stat(context.sourceRoot)).isDirectory()) throw new Error('来源须为目录');
      const physical = slash(relative(root, context.sourceRoot)) || '.';
      const portableKey = 'project-source:' + physical;
      const slot: (typeof sources)[number] = { key: inside(physical) ? portableKey : 'external-source:' + (index + 1), portableKey, root: context.sourceRoot };
      if (context.commonDirectory && context.scope) {
        const registry = 'git-common/' + (index + 1) + '/source-identities.json';
        const path = join(context.commonDirectory, '.product-docs', 'source-identities.json');
        slot.git = { scope: context.scope, registry };
        scopes.push({ path, label: registry }, { path: path + '.lock', label: registry + '.lock' });
        let linked: string[];
        try { linked = await readdir(join(context.commonDirectory, 'worktrees')); }
        catch (error) { if (!missing(error)) throw error; linked = []; }
        if (linked.length) report('shared_source_worktrees', slot.key,
          'Git 来源仍登记其他工作树，当前入口无法约束其中的旧写入，请先解除共享或隔离旧客户端', false);
      }
      sources.push(slot);
    } catch {
      const portableKey = 'project-source:' + portable;
      const key = inside(portable) ? portableKey : 'external-source:' + (index + 1);
      sources.push({ key, portableKey });
      report('source_unavailable', key, '来源位置不存在、不可读取或经过链接，请核对移动后的实际位置');
    }
  }
  return { scopes, sources };
}

export async function mapSources(root: string, docsPrefix: string, locations: Awaited<ReturnType<typeof inspectSourceLocations>>, original: Inventory, report: Report) {
  const persistentPath = docsPrefix + 'provenance/source-identities.json';
  const readRegistry = async (path: string, field: string) => {
    const value = await jsonObject(original, path, report);
    if (!value) return {};
    const entries = value[field];
    if (value.schema_version !== '1.0' || !object(entries) || !Object.values(entries).every(sourceId)) {
      report('unknown_format', path, '来源身份登记格式不受支持');
      return {};
    }
    return entries as Record<string, string>;
  };
  const persistent = new Map(Object.entries(await readRegistry(persistentPath, 'identities')));
  const remote = new Map<string, Set<string>>();
  const local = new Map<string, Set<string>>();
  const register = (map: Map<string, Set<string>>, key: string, id: string) => {
    const known = map.get(key) ?? new Set<string>();
    known.add(id);
    map.set(key, known);
  };
  for (const [key, id] of persistent) if (key.startsWith('remote:')) register(remote, key.slice(7), id);
  for (const { path } of original.entries) {
    const match = /^\.product-docs\/sources\/(remote-)?([0-9a-f]{64})\.json$/.exec(path);
    if (!match) continue;
    const cache = await jsonObject(original, path, report);
    if (!cache) continue;
    const locator = match[1] ? cache.origin : cache.root;
    if (!sourceId(cache.source_id) || typeof locator !== 'string' || !locator || digest(locator) !== match[2]) {
      report('unknown_format', path, '本机来源缓存的编号或定位摘要无效');
      continue;
    }
    register(match[1] ? remote : local, locator, cache.source_id);
  }

  const shortPath = new Map<string, string>();
  if (process.platform === 'win32') {
    const locators = new Set([...local.keys(), ...[...persistent.keys()].flatMap(key => key.startsWith('local:') ? [key.slice(6)] : [])]);
    for (const locator of locators) {
      if (!/^[a-z]:[\\/]/i.test(locator) || !slash(locator).split('/').some(part => /~\d+(?:\.|$)/.test(part))) continue;
      const physical = await canonicalPath(locator).catch(() => undefined);
      if (physical) shortPath.set(locator, physical);
    }
  }

  const resolved = new Map<string, string>();
  // 相对登记与同编号的旧绝对登记共同证明可移交路径。先由仍可确认的配对找出旧项目根。
  const oldRoots = new Set<string>();
  for (const [key, id] of persistent) {
    if (!key.startsWith('project-source:')) continue;
    const suffix = key.slice('project-source:'.length);
    if (!inside(suffix) || suffix.split('/').includes('..')) continue;
    for (const [legacy, oldId] of persistent) {
      if (oldId !== id || !legacy.startsWith('local:')) continue;
      const path = legacy.slice(6);
      if (!isAbsolute(path)) continue;
      const normalized = slash(path);
      if (suffix === '.') oldRoots.add(path);
      else if (normalized.endsWith('/' + suffix)) oldRoots.add(resolve(path, ...suffix.split('/').map(() => '..')));
    }
  }
  const rows: Array<{ key: string; kind: 'directory' | 'git' | 'remote'; old_id: string | null; new_id: string | null; status: 'preserve' | 'review'; evidence: Array<{ record: string; source_id: string }> }> = [];
  function add(key: string, kind: (typeof rows)[number]['kind'], ids: Map<string, string>, available: boolean) {
    const values = new Set(ids.values());
    const id = values.size === 1 ? [...values][0] : null;
    if (values.size > 1) report('source_identity_conflict', key, '旧来源登记中的编号互相冲突，保留全部原记录');
    if (!values.size) report('source_identity_unresolved', key, '缺少可证明旧编号与当前来源对应的记录');
    if (id) {
      const previousKey = resolved.get(id);
      if (previousKey && previousKey !== key) report('source_identity_conflict', key, '相同旧编号对应多个来源，请核对是否为同一逻辑来源');
      resolved.set(id, key);
    }
    rows.push({ key, kind, old_id: id, new_id: available ? id : null, status: available && id ? 'preserve' : 'review',
      evidence: [...ids].map(([record, source_id]) => ({ record, source_id })) });
  }
  for (const source of locations.sources) {
    const ids = new Map<string, string>();
    const record = (proof: string, id: string | undefined) => { if (id) ids.set(proof, id); };
    record('portable_registry', persistent.get(source.portableKey));
    if (source.root) {
      record('legacy_registry', persistent.get(localKey(source.root)));
      for (const id of local.get(source.root) ?? []) record('local_cache:' + id, id);
      for (const [locator, physical] of shortPath) {
        if (physical !== source.root || locator === physical) continue;
        record('legacy_alias:' + digest(locator), persistent.get(localKey(locator)));
        for (const id of local.get(locator) ?? []) record('local_cache:' + digest(locator) + ':' + id, id);
      }
    }
    if (source.key.startsWith('project-source:')) {
      const suffix = source.key.slice('project-source:'.length);
      for (const oldRoot of oldRoots) {
        if (oldRoot === root) continue;
        const path = resolve(oldRoot, suffix);
        record('moved_registry:' + digest(path), persistent.get(localKey(path)));
        for (const id of local.get(path) ?? []) record('moved_cache:' + digest(path), id);
      }
    }
    if (source.git) {
      const shared = await readRegistry(source.git.registry, 'scopes');
      if (Object.hasOwn(shared, source.git.scope)) record('git_common_registry', shared[source.git.scope]);
    }
    add(source.key, source.git ? 'git' : 'directory', ids, !!source.root);
  }
  for (const [origin, ids] of [...remote].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    const proofs = new Map([...ids].map((id, index) => ['legacy_remote_registry_or_cache_' + (index + 1), id]));
    add(remoteLabel(origin), 'remote', proofs, true);
  }
  const repeatedKeys = rows.filter((row, index) => rows.findIndex(item => item.key === row.key) !== index);
  for (const { key } of repeatedKeys) report('source_identity_conflict', key, '配置重复登记了同一来源位置');
  const counts = new Map<string, number>();
  for (const row of rows) if (row.old_id) counts.set(row.old_id, (counts.get(row.old_id) ?? 0) + 1);
  for (const row of rows) if (repeatedKeys.some(item => item.key === row.key) || row.old_id && counts.get(row.old_id)! > 1) {
    row.new_id = null;
    row.status = 'review';
  }
  const unresolved = new Set([...persistent.values(), ...[...local.values()].flatMap(ids => [...ids])]);
  for (const id of unresolved) {
    if (rows.some(row => row.old_id === id)) continue;
    report('source_identity_unresolved', id, '旧来源登记尚未与当前配置建立唯一对应关系');
  }
  return rows;
}
