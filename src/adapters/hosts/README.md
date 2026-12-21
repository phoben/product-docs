# 宿主接入依据

当前适配器生成 Codex 与 Claude Code 的规则入口和角色定义，保留旧技能路径供安装记录识别。版本探测只证明命令可执行，返回的 loading 和 roles 保持 not_verified，原生事件保持 not_registered。实际加载必须在对应宿主中另行调用后记录。

可选技能采用 SKILL.md，由用户通过仓库分发入口安装。Codex 的项目技能入口使用 .agents/skills，角色候选使用 .codex/agents 下的 TOML。Claude Code 的技能与角色候选分别使用 .claude/skills 和 .claude/agents。角色转换保留输入范围、固定版本、依据及交付结果的共同约定，未指定模型或放宽权限。

事件处理器只消费已计算的变化指纹、业务建议及未完成任务编号，不读取完整源码、不调用模型、不制作成品。当前通过规则约定和显式命令接入，尚未修改任何宿主 Hook 配置。

## 官方依据

- [Codex 技能目录和格式](https://learn.chatgpt.com/docs/build-skills)
- [Codex 自定义角色](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- [Codex 事件、结束和重入约束](https://learn.chatgpt.com/docs/hooks)
- [Claude Code 技能目录和格式](https://code.claude.com/docs/en/skills)
- [Claude Code 自定义角色](https://code.claude.com/docs/en/sub-agents)
- [Claude Code 事件和 Stop 重入标记](https://code.claude.com/docs/en/hooks)

以上资料在本轮开发时查阅。实际宿主及配置仍可能限制可用能力，应分别记录加载、事件注册和真实任务结果。
