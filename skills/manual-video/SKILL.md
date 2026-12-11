---
name: manual-video
description: 从已核验步骤、真实截图及明确分镜制作字幕讲解视频，保留输入版本和场景关系。
---

# 制作操作讲解视频

1. 读取目标资料包，执行 validate。按受众选择步骤与素材，核对截图已经通过运行核验。
2. 建立分镜JSON，包含 schema_version 为 1.0、title、audience角色编号，以及 scenes。每个场景列 step_id、该步骤的 text_ref、asset_id 和 duration_seconds（1至60秒）。讲解取自对应正文，新增业务事实先确认。
3. 执行 `pdocs build --package <资料目录> --format video --storyboard <分镜JSON>`。当前提供字幕模式的 WebM，不含语音。Remotion 属于可选后续渲染适配，不能声称已经接入。
4. 打开成品检查画面、中文字幕和播放时长，复核独立VTT字幕对齐。保留分镜、素材引用、版本和检查结果。
5. 步骤或素材发生变化时复核相关场景，复用仍有效素材。新视频按需重做，会话结束事件只保存状态。
