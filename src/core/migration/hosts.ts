import { isDeepStrictEqual } from 'node:util';
import { managedFiles, managedRuleBlock } from '../install.ts';
import { digest, inventoryText, jsonObject, object, sha256, type Inventory, type Report } from './inventory.ts';

function legacyHandler(handler: unknown) {
  if (!object(handler)) return false;
  if (typeof handler.command === 'string' && /\bhook\b[^\r\n]*--owner\s+product-docs\b/.test(handler.command)) return true;
  const args = handler.args;
  return Array.isArray(args) && args.includes('hook') && args[args.indexOf('--owner') + 1] === 'product-docs' && args.includes('--owner');
}

export async function inspectHosts(original: Inventory, report: Report) {
  const path = '.product-docs/install-manifest.json';
  const manifest = await jsonObject(original, path, report);
  const owned = new Map<string, string>();
  let rules: Record<string, unknown> | undefined;
  if (manifest) {
    if (manifest.schema_version !== '1.0' || !Array.isArray(manifest.files) || !sha256(manifest.block_hash)
      || manifest.rules_hashes !== undefined && (!object(manifest.rules_hashes) || !Object.entries(manifest.rules_hashes).every(([file, hash]) => ['AGENTS.md', 'CLAUDE.md'].includes(file) && sha256(hash)))
      || manifest.hosts !== undefined && (!Array.isArray(manifest.hosts) || !manifest.hosts.length || manifest.hosts.some(host => !['codex', 'claude'].includes(host)) || new Set(manifest.hosts).size !== manifest.hosts.length)) {
      report('unknown_format', path, '旧安装归属格式不受支持');
    } else {
      rules = (manifest.rules_hashes as Record<string, unknown> | undefined) ?? { 'AGENTS.md': manifest.block_hash };
      for (const item of manifest.files) {
        if (!object(item) || typeof item.path !== 'string' || !managedFiles.includes(item.path) || !sha256(item.hash) || owned.has(item.path)) {
          report('unknown_format', path, '旧安装清单包含未知、重复或不安全的受管项，保留原记录');
          continue;
        }
        owned.set(item.path, item.hash);
      }
    }
  }
  const assets: Array<{ path: string; ownership: 'managed' | 'takeover' | 'user' | 'unconfirmed' | 'missing' }> = [];
  for (const file of managedFiles.filter(file => file !== 'product-docs.lock.json')) {
    const expected = owned.get(file), actual = original.files.get(file);
    if (!expected && !actual) continue;
    // 配置允许由项目负责人维护，变动单列供复核；配置格式另行校验。
    if (file === 'product-docs.config.json') {
      const ownership = !actual ? 'missing' : !expected ? 'user' : actual.sha256 === expected ? 'managed' : 'takeover';
      assets.push({ path: file, ownership });
      if (ownership === 'takeover') report('user_takeover', file, '项目配置有人工修订，沿用当前配置并保留原件', false);
      if (ownership === 'missing') report('host_ownership_conflict', file, '旧安装记录登记的项目配置已缺失');
      continue;
    }
    const ownership = !expected ? 'unconfirmed' : !actual ? 'missing' : actual.sha256 === expected ? 'managed' : 'takeover';
    assets.push({ path: file, ownership });
    if (ownership === 'takeover') report('user_takeover', file, '旧受管资产已有人工修改，保留现有内容');
    if (ownership === 'missing' || ownership === 'unconfirmed') report('host_ownership_conflict', file, '安装归属与现有宿主资产无法对应');
  }
  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    const text = await inventoryText(original, file, report);
    if (text === null && !rules?.[file]) continue;
    try {
      const block = managedRuleBlock(text ?? '');
      const expected = rules?.[file];
      const ownership = !block ? expected ? 'missing' : 'user' : !expected ? 'unconfirmed' : digest(block.value) === expected ? 'managed' : 'takeover';
      assets.push({ path: file, ownership });
      if (ownership === 'takeover') report('user_takeover', file, '旧受管规则段有人工修改，规则文件全文保留');
      if (ownership === 'missing' || ownership === 'unconfirmed') report('host_ownership_conflict', file, '旧受管规则段与安装归属无法对应');
    } catch {
      report('unknown_format', file, '旧受管规则标记不完整或重复，规则文件全文保留');
    }
  }
  const legacyHooks: string[] = [];
  for (const [host, file] of [['codex', '.codex/hooks.json'], ['claude', '.claude/settings.json']]) {
    const ownerPath = '.product-docs/' + host + '-hooks.json';
    const owner = await jsonObject(original, ownerPath, report);
    const actual = await jsonObject(original, file, report);
    if (!owner && !actual) continue;
    const actualGroups = actual?.hooks;
    if (actualGroups !== undefined && !object(actualGroups)) report('unknown_format', file, '宿主 Hook 不是可识别的事件配置');
    if (owner && (owner.schema_version !== '1.0' || typeof owner.cli_entry !== 'string' || typeof owner.node_executable !== 'string' || !object(owner.owned))) {
      report('unknown_format', ownerPath, '旧 Hook 归属格式不受支持');
      assets.push({ path: file, ownership: 'unconfirmed' });
      continue;
    }
    const ownedHooks = owner && object(owner.owned) ? owner.owned : {};
    let matches = true, found = false, unowned = false;
    const handlers = new Map<string, unknown[]>();
    if (object(actualGroups)) for (const [event, groups] of Object.entries(actualGroups)) {
      if (!Array.isArray(groups) || groups.some(group => !object(group) || !Array.isArray(group.hooks))) {
        report('unknown_format', file, '宿主 Hook 分组无法识别，保留原定义');
        continue;
      }
      const list = groups.flatMap(group => group.hooks.map((handler: unknown) => ({ handler, matcher: group.matcher })));
      handlers.set(event, list.filter(item => item.matcher === undefined).map(item => item.handler));
      for (const { handler, matcher } of list) {
        if (!legacyHandler(handler)) continue;
        found = true;
        if (matcher !== undefined || !Object.hasOwn(ownedHooks, event) || !isDeepStrictEqual(handler, ownedHooks[event])) unowned = true;
      }
    }
    for (const [event, expected] of Object.entries(ownedHooks)) {
      if (handlers.get(event)?.filter(handler => isDeepStrictEqual(handler, expected)).length !== 1) matches = false;
    }
    if (found || owner) legacyHooks.push(file);
    const ownership = !actual ? 'missing' : !matches ? 'takeover' : unowned ? 'unconfirmed' : owner ? 'managed' : 'user';
    assets.push({ path: file, ownership });
    if (ownership === 'takeover') report('user_takeover', file, '旧 Hook 与登记定义不同，保留现有宿主设置');
    if (ownership === 'missing' || ownership === 'unconfirmed') report('host_ownership_conflict', file, '旧 Hook 尚未证明与安装归属一致');
  }
  return { assets, legacyHooks };
}
