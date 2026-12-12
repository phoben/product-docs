import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repository = resolve(here, '../..');
const inventory = readJson(join(here, 'baseline.json'));

function git(directory, args, env = process.env) {
  const result = spawnSync('git', args, { cwd: directory, env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Git 执行失败：${result.stderr.toString('utf8').trim()}`);
  return result.stdout;
}

function save(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function legacyFile(path) {
  return git(repository, ['show', `${inventory.legacy_commit}:${path}`]);
}

function exportLegacyTree(path, destination, redact) {
  const files = git(repository, ['ls-tree', '-rz', '--name-only', inventory.legacy_commit, '--', path])
    .toString('utf8').split('\0').filter(Boolean);
  if (!files.length) throw new Error(`固定版本没有目录：${path}`);
  for (const file of files) {
    const relative = file.slice(path.length + 1);
    const original = legacyFile(file);
    save(join(destination, relative), redact ? redact(relative, original) : original);
  }
}

function redactPublication(path, original) {
  if (path !== 'provenance/publications/publication_19d75649-cb5d-40f4-973e-484030fd1dee.json') return original;
  const record = JSON.parse(original.toString('utf8'));
  // 旧发布记录中的浏览器路径含本机用户名，保留可公开的软件标识。
  record.browser.executable = 'chrome.exe';
  return JSON.stringify(record, null, 2) + '\n';
}

function makeGitBaseline(directory) {
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'OW-01 Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-12-12T00:00:00Z',
    GIT_COMMITTER_NAME: 'OW-01 Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_DATE: '2026-12-12T00:00:00Z',
  };
  git(directory, ['init', '--object-format=sha1', '--initial-branch=baseline', '--template='], gitEnv);
  git(directory, ['-c', 'core.autocrlf=false', 'add', '--', '.gitignore', 'server.mjs', 'reset.mjs'], gitEnv);
  git(directory, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'OW-01 fixed web sample'], gitEnv);
  return git(directory, ['rev-parse', 'HEAD'], gitEnv).toString('utf8').trim();
}

function prepare(target) {
  // 先核对旧提交，浅克隆缺少历史时给出可恢复的入口。
  git(repository, ['cat-file', '-e', `${inventory.legacy_commit}^{commit}`]);
  mkdirSync(target);
  const { web, cli, warehouse } = inventory.sources;
  const webRoot = join(target, web.path);
  exportLegacyTree('fixtures/node-web', webRoot);
  if (makeGitBaseline(webRoot) !== web.version) throw new Error('网页样例的 Git 提交与冻结版本不一致');
  exportLegacyTree('fixtures/python-cli', join(target, cli.path));
  cpSync(join(here, 'warehouse'), join(target, warehouse.path), { recursive: true });
  writeJson(join(target, 'product-docs.config.json'), {
    schema_version: '1.0', sources: Object.values(inventory.sources).map(({ path }) => ({ path })),
  });
  for (const sample of ['minimal', 'generated-web', 'generated-cli']) {
    exportLegacyTree(`examples/${sample}`, join(target, 'legacy', sample), redactPublication);
  }
  const edited = join(target, 'legacy', 'manual-web');
  cpSync(join(target, 'legacy', 'generated-web'), edited, { recursive: true });
  const readme = join(edited, 'README.md');
  const marker = '<!-- product-docs:end submit_step -->';
  const generated = readFileSync(readme, 'utf8');
  if (!generated.includes(marker)) throw new Error('旧正文缺少提交步骤标记');
  save(readme, generated.replace(marker, `提交前请核对申请内容。\n${marker}`));
  for (const [file, hash] of Object.entries(inventory.artifacts)) {
    const bytes = legacyFile(file);
    if (createHash('sha256').update(bytes).digest('hex') !== hash) {
      throw new Error(`历史素材摘要不符：${file}`);
    }
    if (file.startsWith('docs/validation/remaining/')) {
      save(join(target, 'legacy', 'outputs', file.split('/').at(-1)), bytes);
    }
  }
  writeJson(join(target, 'baseline.json'), inventory);
  console.log(JSON.stringify({ status: 'prepared', legacy_commit: inventory.legacy_commit }));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, data) {
  save(path, JSON.stringify(data, null, 2) + '\n');
}

function exportQuestion(id, target) {
  const [name, variant, ...extra] = id.split('/');
  const cases = readJson(join(here, 'questions.json'));
  const question = Object.hasOwn(cases, name) ? cases[name] : undefined;
  const selected = variant === undefined ? question :
    (question && Object.hasOwn(question.variants, variant) ? question.variants[variant] : undefined);
  if (!selected || extra.length) throw new Error(`未知能力问题：${id}`);
  mkdirSync(target);
  for (const file of selected.files) {
    const baseFile = join(here, 'warehouse', file);
    const source = existsSync(baseFile) ? baseFile : join(here, 'variants', file);
    save(join(target, 'evidence', file), readFileSync(source));
  }
  writeJson(join(target, 'question.json'), { id: name, prompt: selected.prompt });
}

function validationCase(file, id) {
  const cases = readJson(join(here, file));
  if (!Object.hasOwn(cases, id)) throw new Error(`未知检查样例：${id}`);
  return cases[id];
}

function exportSample(id, target) {
  const input = validationCase('validation-inputs.json', id);
  mkdirSync(target);
  writeJson(join(target, 'input.json'), input);
}

function compare(id, path) {
  const { required_targets: required } = validationCase('validation-expected.json', id);
  const { targets } = readJson(path);
  if (!Array.isArray(targets) || targets.some(target => typeof target?.key !== 'string' || !target.key.trim())) {
    throw new Error('观察输入须包含 targets 数组，每项有非空业务键 key');
  }
  const observed = new Set(targets.map(target => target.key));
  const diagnostics = required.filter(key => !observed.has(key))
    .map(key => ({ code: 'MISSING_TARGET', target: key }));
  console.log(JSON.stringify({
    case: id, present: required.length - diagnostics.length, expected: required.length, diagnostics,
  }));
  if (diagnostics.length) process.exitCode = 2;
}

try {
  const [command, argument, ...extra] = process.argv.slice(2);
  if (command === 'prepare' && argument && !extra.length) {
    prepare(resolve(argument));
  } else if (command === 'question' && argument && extra.length === 1) {
    exportQuestion(argument, resolve(extra[0]));
  } else if (command === 'sample' && argument && extra.length === 1) {
    exportSample(argument, resolve(extra[0]));
  } else if (command === 'compare' && argument && extra.length === 1) {
    compare(argument, resolve(extra[0]));
  } else {
    throw new Error('用法：node fixtures/ow-01/run.mjs <prepare 新目录 | question 问题编号[/变体] 新目录 | sample 样例编号 新目录 | compare 样例编号 观察文件>');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
