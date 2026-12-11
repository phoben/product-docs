# Remotion 视频接入

本次接入用于用户已确认的个人研究。按 [v4.0.549 许可原文](https://github.com/remotion-dev/remotion/blob/v4.0.549/LICENSE.md)的个人资格条款，可免费使用该版本制作视频。官方 [许可 FAQ](https://www.remotion.dev/docs/license/faq)同时说明符合免费资格的个人无需注册账号或联系 Remotion。组织使用及未来版本需按对应条款重新核对。

Product Docs 只提供适配代码。Remotion 的软件许可独立于本仓库 MIT 许可，运行时和官方技能全文均不纳入本仓库发行包。

## 独立环境

`prepareRemotion(project, { licenseUse })` 将以下环境准备到当前项目的 `.product-docs/`。

使用情境可明确指定 individual-research 或 commercial-licensed。前者用于个人研究，后者仅记录用户已获商业许可的声明，工具不验证商业许可，也不读取或输出商业密钥。省略参数时沿用该项目既有的明确记录。新项目没有记录时保存 unconfirmed，允许准备依赖，但构建前提示声明使用情境。本会话已确认的个人用途保留在本机准备记录中，不成为其他项目的默认值。

| 位置 | 用途 |
| --- | --- |
| `tools/remotion/` | 独立 package.json、完整 package-lock.json、node_modules 和实际版本记录 |
| `remotion-host/` | 通过 npx skills 安装的项目级 Codex 技能及 skills-lock.json |
| `tools/remotion/jobs/` | 本工具生成的 React composition、参数和渲染脚本 |

Remotion、@remotion/bundler、@remotion/renderer 固定为 4.0.549，React 与 react-dom 固定为 19.0.0。third-party/locks 保存版本清单和不含本机路径的完整依赖锁，准备时使用 npm ci 并检查实际版本。兼容环境直接复用，保留已下载的浏览器。运行时依赖按 npm 安全审计默认行为处理，安装脚本通过 ignore-scripts 禁用。

官方技能采用 remotion-dev/skills 的提交 `95b307d6c8b2de01548b5c8f8a1e396c18c83bbd`。已通过 skills 1.10.1 的 help 和 list 确认 GitHub tree 地址可固定提交。安装命令在隔离目录执行。

```powershell
npx --yes skills@1.10.1 add https://github.com/remotion-dev/skills/tree/95b307d6c8b2de01548b5c8f8a1e396c18c83bbd -s remotion-best-practices -a codex -y --json
```

保留默认技能审计，没有使用 bypass-audit。此次安装器返回的 security 为 null，因此仅记录“未返回安全结论”。技能已经安装不代表宿主已自动加载。官方路由技能自身包含 markup、render、captions 等按需参考，本次实现读取了与 React 标记和渲染有关的说明。

## 视频构建

`buildRemotionVideo(project, packageDirectory, storyboard)` 接受现有分镜格式。每个场景必须引用同一步骤的正文块和已通过核验的 PNG/JPEG 素材。输入资料包、受众和双向素材关联先经过校验。

React composition 使用 Series.Sequence 按 30 fps 确定场景边界，并把步骤正文作为画面字幕。渲染通过官方 bundle、selectComposition 和 renderMedia 接口完成，输出 H.264 MP4。准备时探测已有 Playwright Chromium，记录路径和实际版本，渲染通过公开 browserExecutable 参数复用。该组合实际渲染通过后才记为兼容。没有可复用浏览器时，Remotion 可准备自己的浏览器。当前不生成旁白，字幕按实际帧数同步输出 VTT。

成品保存到 `build/product-docs/remotion/<编号>/`，包括 MP4、字幕、分镜和 publication.json。清单登记正文、步骤、素材、依赖锁哈希、官方技能提交及实际视频哈希。分镜和资料变动后可沿这些输入追踪过期场景。

## 真实渲染验证

完成环境准备后运行以下测试。普通测试不会自行下载 Remotion 或启动耗时渲染。

```powershell
$env:RUN_REMOTION_TEST = '1'
node --test tests/remotion.test.ts
```

测试使用 `examples/generated-web` 的真实核验截图，生成一秒、30 帧视频，随后在浏览器加载视频，核对一秒时长与 1280×720 画面，并保存播放截图。缺少独立环境时返回准备提示，不能把依赖安装或资料格式通过当作视频已经完成。
