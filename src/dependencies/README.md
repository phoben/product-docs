# 依赖管理实现边界

catalog 定义按能力选择的依赖，resolveCapability 去重，probeDependencies 分别读取 Node、Python、MkDocs、Playwright 包和浏览器文件的实际状态。浏览器文件存在只表示 compatible，实际启动由执行器完成。技能文件存在时返回 installed，未核对来源或实际加载前不能提升为 compatible 或 ready。

createDependencyLock 保存请求版本与实际探测版本。缺失的版本保留 null，外部环境不声明文件完整性。文件型依赖和新建的受管运行环境分别保留字节指纹与历史登记。

managed 实现的所有文件都位于项目的 .product-docs/dependencies/managed 内。首次安装拒绝覆盖归属未知的同名文件，升级和卸载前核对哈希，用户改动会使操作受阻。缺失的受管文件可以从已校验备份修复。每次变更保留独立备份与事务日志。recoverManaged 在明确调用后回滚中断事务，活进程锁或未知锁不能抢占。恢复操作本身中断遗留的 recovery 文件需要先核实。

environments 管理 site 与 Remotion 的独立代际。新代直接在最终路径准备，实际探测与指纹通过后才切换当前指针，避免移动 Python 虚拟环境。upgrade 使用当前工具已锁定的配方，不追随第三方最新版；repair 新建一代，保留已被用户修改的旧目录。

历史代依据自身保存的锁核验，当前适配器只接受已实测的 MkDocs 1.6.0/1.6.1、Remotion 4.0.548/4.0.549 和已验证的技能、React 组合。回退后成品记录实际使用版本。未知历史版本保持受阻，不能仅凭旧目录存在宣称兼容。

卸载前先保存可恢复的删除登记和原始清单，再解除当前选择，逐项复核后删除。中断后可重试，新增、修改、被接管或未登记的目录保留。内部链接只校验链接项，不遍历或删除借用目标。Python 缓存及明确的 Remotion 运行缓存不计入不可变内容，其余内容都参加校验。外部引用保持只读与未知文件完整性，Windows 跨盘绝对位置仅存在本机清单中。

本机控制文件仍放在 .product-docs，不代替项目共享依赖锁。共享锁联动、全部宿主入口和完整发行回归继续按 DEP-01 及后续任务验收。空锁无法确认拥有者时会要求核实，不抢占未知进程。

doctor 优先探测本项目已准备的网页 Python 环境，尚未准备时探测系统 Python，分别列出工具包和浏览器文件的状态。项目卸载仅移除哈希仍匹配的受管入口，会保留 Node.js、Python、共享浏览器、用户级官方技能、项目工具缓存与历史备份，并在结果 retained_external 中说明这些残留。需要清理缓存时应按单独的归属及共享使用情况处理。

能力目录将 pdf、slides、video-subtitles 和 video-remotion 分开解析。video 默认指当前 Playwright 字幕录制路径，使用 Node、Playwright 和配套浏览器。Remotion 模式单独登记官方技能与运行时，不能把字幕模式成功视为 Remotion 已准备。doctor 的 ego 诊断只读取技能与 CLI 指南，不自动创建浏览器任务空间。

officialSkillCommand 仅为已登记官方仓库生成项目级 npx skills 命令，调用方必须给定固定提交和宿主。prepareOfficialSkill 才会实际执行安装，保留 skills 默认审计。当前测试只验证参数构造，没有下载安装第三方技能，也未验证安装后的宿主加载。
