---
name: manual-video
description: 从已核验步骤、真实截图及明确分镜制作字幕讲解视频，保留输入版本和场景关系。
---

所有命令在当前项目目录执行；来源和资料位置由配置提供，请求文件名见 `.product-docs/inputs/README.md`。不传项目或输入文件路径。

# 制作操作讲解视频

1. 读取目标资料包，执行 validate。按受众选择步骤与素材，核对截图已经通过运行核验。
2. 建立分镜JSON，包含 schema_version 为 1.0、title、audience角色编号，以及 scenes。每个场景列 step_id、该步骤的 text_ref、asset_id 和 duration_seconds（1至60秒）。讲解取自对应正文，新增业务事实先确认。
3. 默认执行 `pdocs build --format video`（分镜保存为 `.product-docs/inputs/storyboard.json`），输出字幕 WebM。选择 Remotion MP4 时，先执行 `pdocs deps inspect video`，从返回的 `current.project_root` 读取 `.product-docs/tools/remotion/prepared.json`，再读取其中 `official_skill.skill_file` 指向的锁定官方技能及本次用到的规则；不可从其他版本推断渲染行为。缺少环境时执行 `pdocs deps prepare video --license-use <已声明用途>`，本轮用户已声明个人研究时使用 individual-research。共享版本锁不替新项目确认许可资格。
4. Remotion 使用 `pdocs build --format video --renderer remotion`。确认返回的实际渲染器版本、帧数、官方技能提交和素材引用。没有外部音频时交付纯字幕，不编造旁白。
5. 打开成品检查画面、中文字幕和播放时长，复核独立VTT字幕对齐。保留分镜、素材引用、版本和检查结果。安装探测成功不等于视频已渲染或播放。
6. 步骤或素材发生变化时复核相关场景，复用仍有效素材。新视频按需重做，会话结束事件只保存状态。
