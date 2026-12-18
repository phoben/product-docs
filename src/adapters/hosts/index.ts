import { spawnSync } from 'node:child_process';

export type HostName = 'codex' | 'claude';
export interface HostDefinition {
  name: HostName;
  rules: 'AGENTS.md' | 'CLAUDE.md';
  skills_directory: string;
  roles_directory: string;
  documented_events: string[];
  references: string[];
}
export const hosts: Record<HostName, HostDefinition> = {
  codex: { name: 'codex', rules: 'AGENTS.md', skills_directory: '.agents/skills', roles_directory: '.codex/agents',
    documented_events: ['Stop', 'SessionStart', 'SessionEnd'], references: [
      'https://learn.chatgpt.com/docs/build-skills', 'https://learn.chatgpt.com/docs/agent-configuration/subagents', 'https://learn.chatgpt.com/docs/hooks',
    ] },
  claude: { name: 'claude', rules: 'CLAUDE.md', skills_directory: '.claude/skills', roles_directory: '.claude/agents',
    documented_events: ['Stop', 'SessionStart', 'SessionEnd'], references: [
      'https://code.claude.com/docs/en/skills', 'https://code.claude.com/docs/en/sub-agents', 'https://code.claude.com/docs/en/hooks',
    ] },
};
export function currentHost(): HostName | undefined {
  if (process.env.CLAUDECODE === '1' && !process.env.CODEX_THREAD_ID) return 'claude';
  if (process.env.CODEX_THREAD_ID && process.env.CLAUDECODE !== '1') return 'codex';
}
function definition(host: HostName): HostDefinition {
  if (!Object.hasOwn(hosts, host)) throw new Error('未知宿主');
  return hosts[host];
}
export function probeHost(host: HostName) {
  const entry = definition(host);
  // 命令只来自上面的固定宿主列表，不插入项目路径或用户参数。
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `${host} --version`], { encoding: 'utf8', timeout: 10000, windowsHide: true })
    : spawnSync(host, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  return { ...entry, status: result.status === 0 ? 'detected' : 'missing', version: result.status === 0 ? result.stdout.trim() : null,
    loading: 'not_verified', roles: 'not_verified', hooks: { registration: 'not_registered', compatibility: 'not_verified', fallback: 'rules_and_explicit_command' },
    message: '版本探测不代表技能、角色或事件已实际加载。' };
}
export interface StandardRole { name: string; description: string; instructions: string }

/** 只生成宿主配置候选，实际写入和归属记录由安装器处理。 */
export function convertRole(host: HostName, role: StandardRole) {
  const entry = definition(host);
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(role.name) || !role.description.trim() || !role.instructions.trim()) throw new Error('角色名称或说明无效');
  const taskContract = '\n任务输入须包含范围、固定版本、环境、依据、允许写入位置和完成条件。输出结果文件、依据、关联、待确认项和阻塞。缺少子代理能力时由主会话按同一约定串行完成。\n';
  const instructions = role.instructions + taskContract;
  if (host === 'claude') return { path: `${entry.roles_directory}/${role.name}.md`, content:
    `---\nname: ${JSON.stringify(role.name)}\ndescription: ${JSON.stringify(role.description)}\n---\n\n${instructions}\n`, loading: 'not_verified' };
  return { path: `${entry.roles_directory}/${role.name}.toml`, content:
    `name = ${JSON.stringify(role.name)}\ndescription = ${JSON.stringify(role.description)}\ndeveloper_instructions = ${JSON.stringify(instructions)}\n`, loading: 'not_verified' };
}

export function completionRules(host: HostName) {
  const entry = definition(host);
  return { path: entry.rules, content: '资料任务：使用 pdocs run create、resume、submit 维护真实任务；待处理和受阻任务自动记入检查点，提交校验通过后自动移除。启动或接续时执行 pdocs checkpoint show --json 查询。开发阶段完成且发现有依据的业务影响时，按 .product-docs/checkpoint-guide.md 保存维护建议；无相关变化无需生成建议。同步中断时先执行 pdocs checkpoint recover --json，再继续任务。Hook 只读取已有检查点，未启用时仍使用这些显式命令。\n', hooks_registered: false };
}

export function knowledgeRules(host: HostName) {
  return { path: definition(host).rules, content: [
    '## 项目任务第一步：查询已有知识',
    '收到新目标，在会话中保留原话，为每个独立问题编号，并从各题取一个短而连续的业务词。当前任务已登记且宿主已配置授权 MCP 时，先用 `ontowick_context` 按原目标和任务编号查询，续页沿用同一连接。其他情况，第一项工具调用在项目根目录先试本地 `node ./node_modules/product-docs-workspace/dist/index.js context "业务词" --read-only --json`，仅在不存在时用 `ontowick context "业务词" --read-only --json`。有多题时，首条命令把全部短词一次交给本地入口，改用 `context "原始目标" "第一题短词" "第二题短词" --read-only --json`，按原问题顺序传入。先读查询结果，再列目录、打开源码或拟定方案。后续沿用此入口。无需用户说出工具名，也无需 Hook。',
    '先查完所有题，再按题关联回执和引用。空库也保留每题缺口。自动补查先续页和核对已确认别名，再按未决项核对入口、写入点、拒绝分支和测试。整项任务默认最多两轮：第一轮处理所有题的游标和已确认别名，结束后才打开原件；第二轮仅查有关原件。按固定版本和缺口去重，一题命中后继续其他题。游标条件变化就重新对账。到两轮、权限或预算上限，或用户叫停时，立即停在断点，保留题号、版本、仍缺依据及下一游标或原件位置。相同版本、范围和缺口接续时复用回执及剩余预算。',
    '不能写任务文件时逐题使用 `context "业务词" --read-only --json` 并在会话按题号合并。看到 more_required 时用同一词传回 `--cursor`，预算不足时保留 next_cursor 或 minimum_tokens。只有明确获准写任务时才按固定输入格式保存原目标和 questions。只读回执、缺固定版本或结构化证据时禁止签发已核验收尾。读不到原件或只能验证源码时，逐题写明限制与仍待核实的运行情况。',
    '只需在原交接中提醒已登记作品且已获本地提醒授权时，首查后的下一步是 `ontowick flow status --json`，读回原清单编号后直接运行 `ontowick flow close <编号> --artifacts --json`。收尾会检查作品影响并生成提醒，不写提醒草稿。即使首查显示待复核，也只保留源码复核待办，不认领或提交它。只展示返回的 notifications，空数组静默。只读调查使用 `ontowick impact --artifacts --json`。',
    '产品资料由 Product Docs 管理。沿引用核对适用范围、时效和冲突，同一目标复用结果。修改前按 `.product-docs/inputs/README.md` 固定写任务范围，修改后用 `ontowick finish <任务编号> --attempt <提交编号> --json` 收尾。Git 版本无法固定时，保留写任务和收尾待办。',
    '项目已授权在收尾时维护知识时，开发前按 `.product-docs/inputs/README.md` 的「知识维护正式收尾」绑定本轮任务和固定来源。开发收尾取得 completed 后，在交付答复前用 `ontowick maintenance closeout finish <任务编号> --json` 登记派工。只集中展示本次返回的 questions，收到明确答复后登记逐项决定。附加摘要采用本次非空的 presentation.summary。宿主取得实际展示回执后，才用 `ontowick maintenance closeout acknowledge <批次编号> <展示编号> --yes` 确认。普通回复和保存无需触发。',
    '独立查证返回回执后，主窗口用 `ontowick maintenance verification handoff <回执编号> --json` 获取交付证据。按 applicability、publication 和 pending 分别说明当前适用性、审核发布状态及证据缺口。主答复只有工具调用样式或缺少业务结论时保留交付失败和已有候选回执，不确认展示。',
    '接续上轮维护时，先完成当前任务首查，再运行 `ontowick maintenance closeout status --json`。即使 Hook 未启用，也可从 recovery_pending 找回已正式收尾但尚未登记的原任务。获准继续的会话沿用 task_id 执行原收尾命令，按当前授权和剩余额度处理。',
    '查询和构建会自动尝试安全恢复。恢复受阻时沿用已返回的依据和有效成品，继续不受影响的工作；需要用户核实接入冲突、补充权限或批准新增环境时，只说明受影响的操作及所需决定。',
    '开发任务首查和改动后都查复核状态。首查出现 RECONCILE_REQUIRED 时用已找到的入口执行 `ontowick review status --json`，不重复执行同一查询。只读会话保留复核待办，其余题照常核对。状态为 pending 且有授权时，Codex 用 `ontowick review claim codex --json`，Claude Code 用 `ontowick review claim claude --json`。只在返回本次认领的 token 时提交。核对新旧原件后，在回执指定的 input 写入 JSON（源码结论用 disposition、reason 和 runtime: null），运行 `ontowick review submit <复核编号> <令牌> --json`，复查状态一次。运行核验按 `.product-docs/inputs/README.md` 提交实际观察；环境或版本不可用时保留待办。复核收据不等同于正式采纳新知识；没有令牌、来源无法固定或恢复受阻时，继续能独立完成的工作，并保留待办。',
    '经许可登记过分题任务时，新会话沿用原编号，用本地入口执行 `review status --task-id <任务编号> --json`，只认领未查项，沿用剩余预算和已有依据。按输入指南保存断点。只有业务争议、额外权限、费用或无法恢复的外部依赖需要用户决定，等待期间继续独立项。知识候选沿用原授权，交独立审核后按正式流程采纳。',
    '正常交付答复前，若本轮从授权 MCP 查询过已登记分题，用同一连接和原任务编号、目标调用 `ontowick_delivery_summary`。仅展示非空的 `summary`，将 `required_gap` 涉及的证据缺口写进主答复。用户要追查回执时再调用 `ontowick_delivery_details`。其他查询路径照常在主答复里交代影响判断的缺口。不要补造回执、采用数或节省估算。这个步骤不依赖 Hook。',
    '交付正式作品或受托维护已有作品时，按 `.product-docs/inputs/README.md` 的「通用制品登记」准备同批请求，先用 `ontowick artifact plan <批次> --json` 查重。仅在返回 question 时一次询问，说明会保存什么、规则变化时能提醒复核到哪里，并允许部分同意。用户决定后用 `ontowick artifact decide` 记录。交付无需等待答复，沉默不登记，临时预览跳过，提示和收据留在会话里。查看哪些作品需复核用 `ontowick impact --artifacts --json`。',
    '只有用户明确要求登记或补登某件作品，才能在计划里填 register: true。用户只说「接手维护」「正式交付」「直接处理交接」或确认业务关联时，先省略 register，让项目偏好决定。返回 manual 时继续交付，本轮不登记也不询问。',
    '## 用自然语言分流任务',
    '用户要求接续分域调查时，沿用本地入口执行 `knowledge investigation --json`，从当前工作树找回原清单、候选和预算，无需用户提供任务号。本轮预算有余量，或用户已明确开启下一轮时，执行 `knowledge resume --json` 核对固定版本，再用 `knowledge claim codex` 或 `knowledge claim claude` 按当前宿主领取。预算用尽且下一轮尚未开启时保留待办。已有候选直接读回，活跃认领到期前只领取独立范围。当前工作树没有分域调查计划时，按下文查看分流清单。',
    '用户说切换模式、暂停、继续、看进度或查看变化时，沿用当前分流编号，按 `.product-docs/inputs/README.md` 的「Agent 任务分流」调用 flow。新会话先读 `ontowick flow status --json` 找回原清单。长任务启动时保存完整清单和本轮预算。默认自动模式只给结果、重要影响和必要决定；协作模式增加业务差异和可选审核；专业模式可展示命令、依据及检查记录。模式只调整沟通，宿主原授权、质量条件和项目偏好继续生效。技术参数由 Agent 填写。',
    '用户插入急件时先查新目标，再在安全断点记录实际进展；已有同范围工作复用原检查点。在原分流执行 `flow interrupt <编号>` 后立即 `flow take <编号>`，完成领取项的核验后用 `flow record <编号>` 写回结果，再用 `flow take <编号>` 接回原清单。两次 take 都直接调用。interrupt 和 record 读取 `.product-docs/inputs/flow-<编号>.json`：登记急件写最新 revision、急件 id、goal、paths（只读为 []）；保存结果写最新 revision、活动项 id、checkpoint、done。已有急件直接领取，无需再次登记。回到原项先核对已有收据和当前依据。预算不足时保留原清单与断点，自动接续不重开预算。只读、费用、外传、安装、发布和业务写入均沿用已有授权。',
    '常规保存、同步成功和无业务影响的变化静默处理。开发任务仍须执行已授权的源码复核，已登记作品的影响可用 `flow close <编号> --artifacts` 一次收尾。业务约定与实现冲突时，核对双方依据，仅把未决的业务事项放进 flow question，集中展示 flow ask 返回的问题、每个选项的实际后果和建议。用户明确答复后登记，等待期间继续独立工作。没有答复保持待定，旧答案只用于相同版本和决定范围。',
  ].join('\n\n') + '\n' };
}
