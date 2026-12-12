---
name: manual-video
description: 用用户提供的录屏和截图制作可以跟着操作的字幕视频，也能在授权项目选集中制作和登记。
---

# 制作操作教学视频

先确认学习岗位和目标。每段围绕一个要完成的动作，先交代入口，再展示动作，最后留出时间看结果和下一位处理人。优先采用真实操作素材，来源、取景、用词及证据由宿主和用户核对。分镜可以调整构图、时长和表达，业务事实须有依据。

## 用手头材料制作

1. 将这个技能完整目录安装到宿主的技能目录，或放在本地可读位置。运行需要 Node.js 24、PATH 中的 FFmpeg、ffprobe 和支持中文的字体。FFmpeg 需要 libass、libvpx VP9 编码器和 PNG、JPEG、WebP 及对应录屏格式的解码支持。在 Windows 可用 Microsoft YaHei，在 Linux 可用 Noto Sans CJK SC。使用本机已允许的构建，不随技能分发二进制、不联网上传素材。
2. 在材料目录放置实际录屏和截图。参考 [分镜示例](storyboard.example.json) 写 `storyboard.json`，使用素材相对路径。每幕写稳定的 `step`、入口/动作/结果、媒体类型和时长。截图使用 `screenshot`，实际连续录屏使用 `recording`，可用 `start_seconds` 取原片片段。缺少录屏时，用按步骤采集的截图讲解。
3. 从材料目录运行 `node "<技能目录>/make-video.mjs"`。到 `video-output/<版本>/` 打开 `training.webm`，同时保留可访问的 `captions.vtt`。画面已内嵌字幕，默认静音。`review.json` 记录解码和帧时间，播放检查按 [复核清单](review.md) 实际完成。交给读者时提供视频和字幕。
4. 修改某一步前，用 `node "<技能目录>/make-video.mjs" locate v1 submit` 找到原版本中步骤 `submit` 的镜头和时间段。修订分镜后换一个版本号，旧版仍能打开。

## 用项目选集制作

在当前项目目录执行。先通过 `pdocs select` 核对岗位、可用正文和截图，按选集实际内容写分镜。项目模式采用选集截图。每幕的 `target` 是获准业务结论编号，`step` 是对应的操作编号，`media` 是该结论授权的截图编号。从选集的内部只读结果查看对应编号，避免手输猜测。角色必须与授权绑定一致。

1. 用 `pdocs produce install` 启用可选连接层。把工作单保存到 `.product-docs/inputs/production/<批次>.json`。工作单使用 `format: "video"`、`title`、`source: {"type":"selection"}`、`video`（完整分镜对象）和可选的 `restricted`（不应出现在本岗位作品的词）。两处标题须相同。
2. 跑 `pdocs produce preview <批次> --json`。从返回的 `entry` 打开预览，查看 `review.scenes` 里的步骤、截图和实际时间段。按复核清单检查，再保存对应哈希的播放复核。
3. 跑 `pdocs produce publish <批次> --json`。打开交付视频，按需展开归档，确认只有视频和字幕。登记按项目既有授权执行，收据中的 `scene` 是从 1 开始的镜头编号。

## 既有项目视频与 MP4

既有资料包仍可使用 `pdocs build --format video` 及原版 `.product-docs/inputs/storyboard.json`。如用户选择 Remotion MP4 且已确认本次用途授权，先用 `pdocs deps inspect video` 核对受管环境，从其当前根目录中的 `.product-docs/tools/remotion/prepared.json` 查阅已锁定的官方技能。必要时按已确认用途执行 `pdocs deps prepare video --license-use <已声明用途>`，再运行 `pdocs build --format video --renderer remotion`。按实际 MP4 重做解码与播放检查，记录使用的版本、许可用途和路线结果。
