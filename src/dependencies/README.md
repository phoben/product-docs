# 依赖管理实现边界

catalog 定义按能力选择的依赖，resolveCapability 去重，probeDependencies 分别读取 Node、Python、MkDocs、Playwright 包和浏览器文件的实际状态。浏览器文件存在只表示 compatible，实际启动由执行器完成。技能文件存在时返回 installed，未核对来源或实际加载前不能提升为 compatible 或 ready。

createDependencyLock 保存请求版本与实际探测版本。缺失的版本保留 null，外部环境的完整性暂为 null，不能伪造内容哈希。只有本工具管理的文件型依赖有完整内容哈希及版本备份。

managed 实现的所有文件都位于项目的 .product-docs/dependencies/managed 内。首次安装拒绝覆盖归属未知的同名文件，升级和卸载前核对哈希，用户改动会使操作受阻。缺失的受管文件可以从已校验备份修复。每次变更保留独立备份与事务日志。recoverManaged 在明确调用后回滚中断事务，活进程锁或未知锁不能抢占。恢复操作本身中断遗留的 recovery 文件需要先核实。

这套通用生命周期目前管理文件型依赖，未接管外部 Python 环境、浏览器应用或 npm 包的卸载。网页运行环境仍由 prepareSite 按已锁定的 Python 依赖清单准备。复用的外部环境保持外部归属。

doctor 优先探测本项目已准备的网页 Python 环境，尚未准备时探测系统 Python，分别列出工具包和浏览器文件的状态。项目卸载仅移除哈希仍匹配的受管入口，会保留 Node.js、Python、共享浏览器、用户级官方技能、项目工具缓存与历史备份，并在结果 retained_external 中说明这些残留。需要清理缓存时应按单独的归属及共享使用情况处理。

能力目录将 pdf、slides、video-subtitles 和 video-remotion 分开解析。video 默认指当前 Playwright 字幕录制路径，使用 Node、Playwright 和配套浏览器。Remotion 模式单独登记官方技能与运行时，不能把字幕模式成功视为 Remotion 已准备。doctor 的 ego 诊断只读取技能与 CLI 指南，不自动创建浏览器任务空间。

officialSkillCommand 仅为已登记官方仓库生成项目级 npx skills 命令，调用方必须给定固定提交和宿主。prepareOfficialSkill 才会实际执行安装，保留 skills 默认审计。当前测试只验证参数构造，没有下载安装第三方技能，也未验证安装后的宿主加载。
