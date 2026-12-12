import { chromium, type Page } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { checkRuntimeBuild, runtimeContextMismatch, type ObservationBlock, type ObservationExecution } from './observation-context.ts';

export interface WebTextReference { file: string; block_id: string }
export type WebAction = { type: 'goto'; path: string } | { type: 'fill'; selector: string; value: string } | { type: 'click'; selector: string };
export interface WebStep {
  id: string;
  text_ref: WebTextReference;
  action_id: string;
  actions: WebAction[];
  checks: { id: string; text_ref: WebTextReference; selector: string; expected_text: string }[];
}
export interface WebJourneyPlan {
  id: string;
  role: string;
  environment: {
    id: string;
    base_url: string;
    expected_build_version: string;
    source_versions: Record<string, string>;
    version_path: string;
    version_field: string;
  };
  target_sources: Record<string, string>;
  steps: WebStep[];
}
export interface WebAsset {
  id: string;
  file: string;
  sha256: string;
  step_ids: string[];
  environment_id: string;
  version: string;
  verification: 'passed' | 'failed';
}
export interface WebStepResult {
  step_id: string;
  status: 'passed' | 'failed' | 'not_run';
  assertions: { id: string; text_ref: WebTextReference; passed: boolean; message?: string; observed_scope?: string }[];
  asset_id?: string;
  message?: string;
}
export interface WebJourneyResult {
  run_id: string;
  journey_id: string;
  status: 'passed' | 'failed' | 'blocked';
  role: string;
  environment_id: string;
  source_versions: Record<string, string>;
  observed_build_version: string | null;
  collected_at: string;
  steps: WebStepResult[];
  assets: WebAsset[];
  reason?: string;
  observation_block?: ObservationBlock;
}

export async function detectWebRunner(): Promise<{ status: 'ready' | 'missing'; reason?: string }> {
  let browser;
  try {
    // headless shell 和完整 Chromium 是两种有效安装，实际启动同时能发现系统库缺失。
    browser = await chromium.launch({ headless: true, timeout: 15000 });
    return { status: 'ready' };
  } catch (error) {
    return { status: 'missing', reason: `Chromium 无法启动，请核对浏览器安装及系统库。${error instanceof Error ? error.message : '未知启动错误'}` };
  } finally { await browser?.close(); }
}

function environmentURL(path: string, base: string): string {
  const target = new URL(path, base);
  if (!['http:', 'https:'].includes(target.protocol) || target.origin !== new URL(base).origin) {
    throw new Error('操作地址必须属于当前配置的环境。');
  }
  if (target.username || target.password) throw new Error('环境地址不能包含凭据。');
  return target.href;
}

async function perform(page: Page, action: WebAction, base: string) {
  if (action.type === 'goto') await page.goto(environmentURL(action.path, base), { waitUntil: 'domcontentloaded' });
  else if (action.type === 'fill') await page.locator(action.selector).fill(action.value);
  else if (action.type === 'click') await page.locator(action.selector).click();
  else throw new Error('未支持的网页操作类型。');
}

/** 执行显式配置的演示流程；运行版本未知时在业务操作前停止。 */
export async function runWebJourney(plan: WebJourneyPlan, outputDir: string, expectedContext?: ObservationExecution): Promise<WebJourneyResult> {
  const result: WebJourneyResult = {
    run_id: `run_${randomUUID()}`, journey_id: plan.id, status: 'blocked', role: plan.role,
    environment_id: plan.environment.id, source_versions: plan.environment.source_versions,
    observed_build_version: null, collected_at: new Date().toISOString(),
    steps: plan.steps.map(step => ({ step_id: step.id, status: 'not_run', assertions: [] })), assets: [],
  };
  const targetKeys = Object.keys(plan.target_sources);
  if (!plan.environment.id || !plan.role || !plan.environment.expected_build_version
    || targetKeys.length === 0 || targetKeys.length !== Object.keys(plan.environment.source_versions).length
    || targetKeys.some(key => !plan.target_sources[key] || plan.target_sources[key] !== plan.environment.source_versions[key])) {
    result.reason = '运行环境的来源版本未知或与目标版本不一致。';
    return result;
  }
  if (plan.steps.length === 0 || new Set(plan.steps.map(step => step.id)).size !== plan.steps.length
    || plan.steps.some(step => !step.action_id || !step.text_ref?.block_id || step.actions.length === 0
      || step.checks.length === 0 || new Set(step.checks.map(check => check.id)).size !== step.checks.length
      || step.checks.some(check => !check.id || !check.text_ref?.block_id || !check.expected_text))) {
    result.reason = '每个步骤必须有唯一编号、正文引用、操作和关联结果正文的检查项。';
    return result;
  }
  const available = await detectWebRunner();
  if (available.status !== 'ready') { result.reason = available.reason; return result; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
    // 构建版本必须来自实际环境，不能只把计划中的版本抄入证据。
    async function probe() {
      const response = await context.request.get(environmentURL(plan.environment.version_path, plan.environment.base_url),
        expectedContext ? { maxRedirects: 0, timeout: 5000 } : undefined);
      if (!response.ok()) { result.reason = '无法读取实际运行环境版本。'; return false; }
      const value: unknown = await response.json();
      result.observed_build_version = checkRuntimeBuild(value, plan.environment.version_field);
      if (result.observed_build_version !== plan.environment.expected_build_version) {
        result.reason = '实际运行构建版本未知或与配置目标不一致。';
        if (expectedContext) result.observation_block = result.observed_build_version ? 'STALE_EVIDENCE' : 'RUNTIME_CONTEXT_UNAVAILABLE';
        return false;
      }
      if (expectedContext) {
        result.observation_block = runtimeContextMismatch(value, expectedContext);
        if (result.observation_block) return false;
      }
      return true;
    }
    if (!await probe()) return result;
    await mkdir(outputDir, { recursive: true });
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    result.status = 'passed';
    for (const [index, step] of plan.steps.entries()) {
      const state = result.steps[index];
      try {
        const outcomeLocators = step.checks.map(check => expectedContext
          ? page.locator(check.selector).and(page.getByText(check.expected_text, { exact: true })).first()
          : page.locator(check.selector).filter({ hasText: check.expected_text }).first());
        let preexisting = false;
        for (const [actionIndex, action] of step.actions.entries()) {
          if (expectedContext && actionIndex === step.actions.length - 1) {
            preexisting = (await Promise.all(outcomeLocators.map(locator => locator.isVisible()))).some(Boolean);
            if (preexisting) break;
          }
          await perform(page, action, plan.environment.base_url);
          if (expectedContext) environmentURL(page.url(), plan.environment.base_url);
        }
        for (const [index, check] of step.checks.entries()) {
          try {
            if (preexisting) throw new Error('动作之前已出现预期文字。');
            await outcomeLocators[index].waitFor({ state: 'visible' });
            const assertion = { id: check.id, text_ref: check.text_ref, passed: true };
            if (expectedContext?.assertions.some(item => item.step_id === step.id && item.assertion_id === check.id)) {
              const observed_scope = await outcomeLocators[index].getAttribute('data-observation-scope') ?? undefined;
              state.assertions.push({ ...assertion, observed_scope, passed: observed_scope === expectedContext.scope });
            } else state.assertions.push(assertion);
          } catch {
            state.assertions.push({ id: check.id, text_ref: check.text_ref, passed: false, message: `页面未出现预期结果：${check.expected_text}` });
          }
        }
        state.status = state.assertions.every(check => check.passed) ? 'passed' : 'failed';
      } catch {
        state.status = 'failed';
        state.message = '步骤执行失败，请核对操作定位和演示数据。';
      }
      const assetId = `asset_${randomUUID()}`;
      const file = `${assetId}.png`;
      try {
        await page.screenshot({ path: join(outputDir, file), fullPage: true });
        const sha256 = createHash('sha256').update(await readFile(join(outputDir, file))).digest('hex');
        result.assets.push({ id: assetId, file, sha256, step_ids: [step.id], environment_id: plan.environment.id,
          version: result.observed_build_version!, verification: state.status === 'passed' ? 'passed' : 'failed' });
        state.asset_id = assetId;
      } catch {
        state.status = 'failed';
        state.message = '无法保存步骤截图，不能完成图文核验。';
      }
      if (state.status === 'failed') { result.status = 'failed'; break; }
    }
    if (expectedContext && !await probe()) result.status = 'blocked';
    if (!expectedContext) await writeFile(join(outputDir, `${result.run_id}.json`), JSON.stringify(result, null, 2) + '\n');
  } catch {
    result.status = 'blocked';
    result.reason = '网页执行环境不可用或版本探测失败。';
  } finally {
    await browser?.close();
  }
  return result;
}
