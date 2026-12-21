# Remotion 视频接入

本次接入用于用户已确认的个人研究。按 [v4.0.549 许可原文](https://github.com/remotion-dev/remotion/blob/v4.0.549/LICENSE.md)的个人资格条款，可免费使用该版本制作视频。官方 [许可 FAQ](https://www.remotion.dev/docs/license/faq)同时说明符合免费资格的个人无需注册账号或联系 Remotion。组织使用及未来版本需按对应条款重新核对。

Product Docs 只提供适配代码。Remotion 的软件许可独立于本仓库 MIT 许可，运行时和官方技能全文均不纳入本仓库发行包。

## 独立环境

`prepareRemotion(project, { licenseUse })` 通过独立代际管理器准备环境。执行 `pdocs deps inspect video` 获取 `current.project_root`，以下 SDK 与技能位置均相对此实际根目录，不能固定指向业务项目根目录。

使用情境可明确指定 individual-research 或 commercial-licensed。前者用于个人研究，后者仅记录用户已获商业许可的声明，工具不验证商业许可，也不读取或输出商业密钥。省略参数时沿用该项目既有的明确记录。新项目没有记录时保存 unconfirmed，允许准备依赖，但构建前提示声明使用情境。本会话已确认的个人用途保留在本机准备记录中，不成为其他项目的默认值。

| 位置 | 用途 |
| --- | --- |
| `.product-docs/tools/remotion/` | 独立 package.json、完整 package-lock.json、node_modules 和实际版本记录 |
| `.product-docs/remotion-host/` | 旧版隔离验收留下的技能目录及 skills-lock.json |
| 业务项目 `.product-docs/render-jobs/remotion/<编号>/` | 当前使用者的 React composition、参数、打包缓存和渲染脚本；不写进借用的 SDK |

Remotion、@remotion/bundler、@remotion/renderer 固定为 4.0.549，React 与 react-dom 固定为 19.0.0。third-party/locks 保存版本清单和不含本机路径的完整依赖锁，准备时使用 npm ci 并检查实际版本。兼容环境直接复用，保留已下载的浏览器。运行时依赖按 npm 安全审计默认行为处理，安装脚本通过 ignore-scripts 禁用。

历史试验采用 remotion-dev/skills 的提交 `95b307d6c8b2de01548b5c8f8a1e396c18c83bbd`。已通过 skills 1.10.1 的 help 和 list 确认 GitHub tree 地址可固定提交。以下是当次在隔离目录执行的安装命令。当前 `deps prepare video` 只准备运行环境，用户需要编写分镜技能时可独立安装。

```powershell
npx --yes skills@1.10.1 add https://github.com/remotion-dev/skills/tree/95b307d6c8b2de01548b5c8f8a1e396c18c83bbd -s remotion-best-practices -a codex -y --json
```

保留默认技能审计，没有使用 bypass-audit。此次安装器返回的 security 为 null，因此仅记录“未返回安全结论”。技能已经安装不代表宿主已自动加载。官方路由技能自身包含 markup、render、captions 等按需参考，本次实现读取了与 React 标记和渲染有关的说明。

## 视频构建

`buildRemotionVideo(project, packageDirectory, storyboard)` 接受现有分镜格式。每个场景必须引用同一步骤的正文块和已通过核验的 PNG/JPEG 素材。输入资料包、受众和双向素材关联先经过校验。

React composition 使用 Series.Sequence 按 30 fps 确定场景边界，并把步骤正文作为画面字幕。渲染通过官方 bundle、selectComposition 和 renderMedia 接口完成，输出 H.264 MP4。准备时探测已有 Playwright Chromium，记录路径和实际版本，渲染通过公开 browserExecutable 参数复用。包探测不代表渲染通过。没有可复用浏览器时，构建明确报错，不在借用环境自动下载；先准备配套 Playwright 浏览器，再使用 `deps repair video` 重建记录，或在 API 中明确指定既有浏览器路径。当前不生成旁白，字幕按实际帧数同步输出 VTT，模板 1.2 保留完整字幕条目和代码字面值。

成品保存到 `build/product-docs/remotion/<编号>/`，包括 MP4、字幕、分镜和 publication.json。清单登记正文、步骤、素材、运行时锁摘要及实际视频摘要。历史运行记录有官方技能提交时，旧成品仍可带上该引用。分镜和资料变动后可沿这些输入追踪过期场景。

## 真实渲染验证

完成环境准备后运行以下测试。普通测试不会自行下载 Remotion 或启动耗时渲染。

```powershell
$env:RUN_REMOTION_TEST = '1'
node --test tests/remotion.test.ts
```

测试使用 `examples/generated-web` 的真实核验截图，生成一秒、30 帧视频，随后在浏览器加载视频，核对一秒时长与 1280×720 画面，并保存播放截图。缺少独立环境时返回准备提示，不能把依赖安装或资料格式通过当作视频已经完成。

已验证组合还包含历史 Remotion 4.0.548 的升级及回退；共享版本锁可移交，机器路径与许可声明仍留在本机。Codex 受限环境的首帧 FFmpeg 退出仍列为未通过，默认 WebM 可用，详见[兼容矩阵](候选发行与兼容矩阵.md)。
