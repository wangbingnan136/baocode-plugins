# DioCode 的 AGY 与 Codex 内核升级方案

本轮只改 baocode-plugins。目标是让用户在同一项工作中切换终端与 DioCode 后，得到相同的执行结果、权限边界和可恢复状态。是否通过，取决于实际调用、持久化结果、错误回执以及用户能否继续操作。

## 版本与边界

| 项目 | 基线 | 本地候选 | 验证依据 |
| --- | --- | --- | --- |
| 插件仓库 | v0.1.4 · 26e516c | PR #21–25 加本轮修复 | #24 包含 #21 和 #22，#25 包含 #23 |
| Antigravity | 0.1.10 | 0.1.14 | agy 1.6.5，真实 ACP 会话、隔离配置、本地模拟 Gemini 服务 |
| Codex | 0.2.16 | 0.2.19 | codex-cli 0.180.0-alpha.5.1，真实 app-server、隔离配置、本地模拟模型 |
| 宿主接口 | v0.11.0 | DioCode PR #45 · 6ff5031d | 保留旧版运行兼容性，同时核对新版 SDK、随包 runner 与桌面会话 |

版本号是本地候选标识。仓库标签、正式 Release 与主程序版本在本轮保持不变。宿主可能提前接管斜杠操作，因此插件层结果与桌面验收分别记录。

## 宿主联调

两种内核的 `/goal` 都向桌面声明暂停和恢复动作。Codex 通过 `session/steer` 追加消息，AGY 通过原有的 `claude-stream` 通道接收。AGY 的命令清单按会话保存，收到空清单后清除旧的动态命令。

- **追加与撤回**。同一消息 ID 在排队中、执行中和已写入对话时都只处理一次。已撤回的排队消息可以重新发送。同一句话用新 ID 发送仍是正常的新消息。
- **停止与重试**。AGY 子代理和协作成员的取消请求只表示请求已交给连接。桌面根据后续任务或成员状态显示结果。任务已结束、主控或无有效连接时拒绝请求。单个后台命令仍按第 07 项核对实际回执。
- **复测范围**。使用隔离目录安装两个候选包，启动真实 Codex 与 AGY，模型请求交给本机测试服务。核对 Plan 和 Agent 权限、审批拒绝、问答卡、MCP 开关、重复追加、撤回、断线及 Codex → AGY → Codex 的历史与暂停目标。控件截图来自 Flutter 测试。企业账号、真实麦克风、Windows 和 WSL 仍需实机验收。

### MCP 开关与项目隔离

| 场景 | 修复方式 | 验收标准 |
| --- | --- | --- |
| Codex 切换宿主服务 | 在本地个人会话空闲时，按宿主名称和 CLI 别名切换当前连接。保持 `config.toml`、`.mcp.json`、远程桥和 SDK 工具不变。 | 关闭后连续请求两次都不执行，重新开启后两次各执行一次。别名被原生配置占用时拒绝旧操作。 |
| AGY 同名服务 | 面板按当前进程查询项目工具。忽略按服务名共用的磁盘清单。 | A、B 使用相同服务名时，依次启动、延后查看、同时启动都各自显示正确工具。坏服务先启动或后启动均不显示已连接。 |
| AGY 首次调用 | 仅在本地交互会话给进程准备独立启动配置，保留用户禁用项。启动和恢复时最多等待 5 秒。 | 重新启用后第一次请求即可调用。每个进程只握手一次，开关操作不发送模型消息，拒绝审批时服务端调用数为零。 |

超过等待上限的服务可能稍后才就绪，面板按实际状态更新。进程退出后清理临时配置。宿主的 `.mcp.json` 与 AGY 的 `.agents/mcp_config.json` 分开验收。

## 15 项修复及放行要求

| 编号 | 已做的处理 | 放行前复验 |
| --- | --- | --- |
| 01 | AGY 只按受管清单清理。空清单也保存，损坏时保留目录。同名个人插件不接管。升级先校验暂存副本，再替换与回滚。 | 个人插件安装、列表、重启、并发更新和异常版本后都在。 |
| 02 | Codex 批准编号只接受正整数或空参数，绑定当前线程和拒绝记录。 | 非数字、零、重复编号、外部线程均不发授权。 |
| 03 | AGY 只解析明确的媒体引用。机器人不自动附加，工作区外的真实路径先请求读取许可。 | 邮件样式文字不带文件，明确附件只出现一次。 |
| 04 | Codex 对会写个人配置的命令统一检查会话来源。 | 机器人、自动放行及远程上下文均不写用户配置。 |
| 05 | 两个内核在本地操作前检查工作区工具、宿主位置和远程桥。 | 省略工具字段也不能把远程命令或附件带到本机。 |
| 06 | 共享目标保留暂停状态。Codex 在恢复时比较时间与目标。AGY 暂停后通过新分支与旧目标隔离。 | 暂停后普通提问不继续旧工作，显式恢复只启动一次。 |
| 07 | AGY 严格匹配程序和参数。多个任务依赖任务 ID，未收到结束事件时允许重试。 | 无回执两次都返回 false。第二次确实结束时返回 true，并只有目标发结束事件。 |
| 08 | 问答卡拒绝插话时把答案带到下一轮，未知投递保持可见失败。 | 用拒收、正常送达、回答较晚和取消四条路径检查无丢失或重复。 |
| 09 | Codex 的立即发送与直接插话使用同一套命令判断。 | 排队中的 ! 命令按独立回合执行，不进普通模型文本。 |
| 10 | 两内核为本地命令、协议命令、宿主操作和终端专属操作分别路由。 | 让只读菜单指令通过真实 CLI，核对本地模型请求数。 |
| 11 | AGY 按当前类型校验配置并回读，失败显示错误。 | 错误布尔值不落盘。合法值写入并由 agy 重新读取。 |
| 12 | 每个 JSON 文件串行完成读、改、写。用户级开关优先于项目默认值。 | 对照显式开、显式关与缺省的九种组合，检查模型实际能看到的工具。 |
| 13 | 中文、带空格的媒体逐个处理，跳过无法读取的文件。 | 有效文件不受同条消息中坏附件影响。 |
| 14 | 异常版本号只影响对应更新提示。 | 状态面板仍可用，其他组件可继续检测。 |
| 15 | 在插件边界兼容可选的 autoApprove 与 steer 接口。工作流加上类型检查。 | TypeScript、原生用例和已发布 runner 分别通过。界面实际是否提供按钮由宿主决定。 |

## 已接入的常用能力

### Codex

- `/help`、`/model`、`/effort`、`/fast`、`/permissions`、`/plan [任务]` 和 `/plan off`。退出计划恢复原来的 Ask 或 Agent 模式。
- `/goal edit` 打开宿主输入框并暂停保存。显式 `/goal edit 新内容` 会启动新目标。可用 `/goal --budget 20000 任务` 设置原生预算，`/goal budget off` 清除预算。
- `/diff [--staged | --stat]` 直接读取工作区，不调用模型。未跟踪文件仅展示名称。每段最多 64 KiB，变更较大时分段查看。`/cd` 限制在会话原始项目下。
- `/agents`、`/subagents [线程 ID]`、`/fork [名称]`、`/btw 问题`、`/recap` 和 `/export`。导出的是可见对话文本，不含图片原始字节。旁问和回顾均使用模型。
- `/presets set 1 提示词`、`/presets run 1`、`/presets remove 1` 使用插件私有目录，仅允许普通文本。`/worktree list` 查看已有工作树，`/worktree new confirm` 从 HEAD 新建独立检出。原目录的未提交改动不会自动复制，打开或清理由用户明确操作。
- `/usage daily`、`/usage weekly`、`/usage cumulative`、`/apps [应用 ID | installed]`、`/mcp`、`/plugins search 关键词`、`/plugins show 完整ID`、`/memories show`、`/experimental`、`/warnings`、`/debug-config`。额度、连接器、服务等级和插件市场随账号及 CLI 版本变化。
- `/usage reset` 先说明将消耗一次额度，随后在同一会话确认。`/import` 预览当前项目的候选项，`/import confirm 编号` 只提交所选项目。安装和卸载插件需要完整 ID 及明确确认。
- `/voice` 读取支持的音色，`/voice set 名称` 校验账号支持后设置。实时语音必须由宿主显式传入同意状态和音频帧。

### AGY

- `/help`、`/model [名称]`、`/effort [档位]`、`/permissions`、`/context`、`/usage`、`/tasks`、`/agents`、`/mcp`、`/diff`、`/resume`、`/artifact` 和 `/open 文件` 在插件或 CLI 侧处理。模型与档位以该账号返回的清单为准。
- `/goal pause`、`/goal resume`、`/goal edit` 与 `/goal clear`。AGY 通过分叉放弃旧目标，下一轮可能重建进程。存在长任务时先核对任务状态。多个任务独立停止时，如需模型代为调用 manage_task，会产生一次请求。
- `/config`、`/skills reload`、`/plugin`、`/hooks`、`/credits` 和 `/changelog` 使用插件自己的配置。个人目录与托管组件分开管理。`/btw` 通过短生命周期的辅助会话回答，不写入主模型上下文。
- 在插件设置指定 `agent` 和 `terminalSandbox` 可以分别传递 ACP 支持的 `--agent` 与 `--sandbox`。`/remote-control` 只查询状态，不注册、不生成配对码。

## 仍需宿主配合

| 场景 | 插件现在能做什么 | 下一步与验收条件 |
| --- | --- | --- |
| 实时语音 | Codex 提供语音控制接口和输出事件。AGY 可附音频文件。 | 宿主提供麦克风同意、采集、播放与停用。AGY 的实时语音需另行验证终端专用通道。用户停止后无新音频帧，断线后清空状态。 |
| 会话与子代理 | 列出会话、检查子代理、停止、分叉、导出。 | 宿主负责切换焦点、跨窗口打开、精确删除与撤销。切走再回来时保留原对话。 |
| Git 与编辑器 | 查看真实变更、文件提示、目录和工作树。 | 宿主接入原生差异窗口、编辑器选区、工作树所属聊天及清理入口。 |
| 远程与组织账号 | 远程桥限制本地操作，按 CLI 能力显示登录、额度与配置。 | 真机验证 SSH、WSL、账号切换、组织策略、外部 OAuth 和远程控制配对。个人 token 不能出现在日志。 |
| 终端界面 | 输入明确的终端专属命令会给出指引。 | 主题、Vim 键位、宠物、终端标题、全屏控制和退出由相应客户端提供。 |

### Codex 语音接口约定

宿主通过 `session/rawControl` 传入 `subtype` 和 `request`。先发送 `voice/start`，其中 `consent` 必须为 true，`outputModality` 可选 text 或 audio。返回的 threadId 仅能在当前会话使用。通过 `voice/audio` 发送 threadId、Base64 的 data、sampleRate 和 numChannels，或通过 `voice/text` 发送 threadId 与 text。最后调用 `voice/stop`。插件通过 `session/stream` 发出 type 为 codex_voice 的事件。当前只验证了插件侧帧校验、线程隔离、事件转发和释放逻辑。

## 验收与发布路线

1. **本地候选**。检查主命令清单、授权与权限、并发写入、失败重试。仓库测试、类型检查、打包后启动和真实 CLI 离线集成都要有记录。
2. **宿主联调**。在测试账号中验证两种内核切换、审批提示、目标状态、MCP 认证和音视频。区分桌面接管、终端专属与插件实际执行。保存结果和缺口，阻断会丢数据、误授权、串线程的问题。
3. **跨平台**。验证 macOS、Windows、Linux 和远程工作区。覆盖没有命令、老 CLI、不支持某模型或账号、离线、项目路径含中文以及服务端返回错误。记录实际使用的二进制版本。
4. **发布前**。保留插件目录与用户数据快照，确认安装来源指向自己的 baocode-plugins。核对待发布提交和审查清单，确认是否需要同步其他 PR。用户明确要求发版后才推送、合并、打标签和发布。
5. **回滚**。保留上一正式版和升级前的用户配置。出现异常时先停止受影响的内核，回退程序包，在隔离目录里验证旧版数据副本。不能用覆盖目录的方式丢掉升级后新增的用户插件、对话或工作树。

## 可重复验证

在 baocode-plugins 同级准备已发布宿主的 kernels、assets/kernel_host 和 packages/bao_remote/lib。用 Bun 1.4.2 与 TypeScript 5.9.3。真实 CLI 用例走临时配置和本地回复服务。

```sh
bun add --dev --no-save typescript@5.9.3 @types/bun@1.4.2
bun run tsc --noEmit
BAOCODE_CODEX_TEST_BINARY="$(command -v codex)" BAOCODE_AGY_TEST_BINARY="$(command -v agy)" bun test --timeout 25000
bun codex/test/live.ts --replay
bun codex/test/live.ts --codex "$(command -v codex)"
```

命令参考见 [Codex CLI](https://developers.openai.com/codex/cli/slash-commands/)、[Codex App Server](https://developers.openai.com/codex/app-server/) 和 [AGY CLI](https://antigravity.google/docs/cli/reference/)。在线资料可能先于本机版本。本机接口以 `codex app-server generate-json-schema --experimental`、`agy acp --help` 和会话返回的 available_commands_update 为准。
