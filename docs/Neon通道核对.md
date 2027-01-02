# 两条 Neon 通道，哪些地方真的不同

2027 年 1 月 2 日 · agy 1.6.7 · Neon XHigh · AIStudio2API 0.4.4

**三道新题，两边都是 38/38。** 目前没有证据显示 AI Studio 的 Neon 推理更弱。两条通道确实会让模型收到不同的内容，尤其要留意粘贴旧会话或交接任务时丢失的要求。Google 公开资料不足以确认两边使用完全相同的模型权重、服务版本和推理预算。

## 最值得处理的差异

这次在本机复现了一个可能影响任务准确性的问题。测试用插件的[交接格式](https://github.com/wangbingnan136/baocode-plugins/blob/648e6ba70fb2ad559ceb669190f9b3e892e4d791/antigravity/src/transport.ts#L891-L944)生成虚构历史，要求提取四项信息。两份历史只替换一句旧日志引文。全部四项在发送给本机转接服务时都存在。

| AI Studio 实测 | 进入转接服务 | 源码重放后 | 真实回答 |
| --- | ---: | ---: | ---: |
| 普通日志引文 | 4/4 | 4/4 | 4/4 |
| 包含特定 Codex 身份句 | 4/4 | 2/4 | 2/4 |

丢失的两项是唯一允许编辑的文件名和审计编号。两次请求均返回 HTTP 200，均只调用一次 Neon，模型没有使用工具。真实模型按要求把缺失的两项填成了 null。另一个独立的合成交接样例还出现了 JSON 行受损。上述结果不表示所有 Codex 历史都会被改写，也没有证据表明用户的既有记录已经受影响。

原因在本机转接程序。[文本处理规则](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/client_prompt.go#L38-L52)命中某些客户端身份短语后会[按整句删除](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/client_prompt.go#L161-L238)。这条逻辑在[会话预处理](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/turns.go#L223-L246)中直接调用，和设置里的用户消息改写开关是两回事。本机该开关已经关闭。另一次离线重放中，agy 自带的身份介绍缩短了 91 字节，应用规则和普通用户要求保持完整。未观察到强制串行工具调用。

**对照限制**　官方 agy 在引文题上返回 HTTP 429 / RESOURCE_EXHAUSTED，已停止官方侧测试，未切换账号。它没有得到分数。引文题用于定位转接层问题，不并入三道双侧成绩。

## 真实推理对照

两侧使用同一份 Google 签名的 agy 1.6.7，直接通过 ACP 调用。官方侧使用现有官方登录的临时副本，AI Studio 侧通过本机转接服务的原生 Gemini 接口。每题使用同一份题面和应用指令，清空工作目录与会话，关闭额外 MCP，设置相同的三份项目规则，交替更换先测侧。全部六次均确认 Neon 和 XHigh，均未调用工具。记录中两侧工具名称集合一致，内置系统提示及工具占用量存在差异。这里测到的是实际通道表现，无法控制云端内部提示、采样随机性和服务负载。

| 任务 | 两边得分 | 官方 agy | AI Studio |
| --- | ---: | ---: | ---: |
| 双工位依赖调度 | 13/13 | 36.3 秒 | 50.6 秒 |
| 带过期时间的 LRU 缓存 | 23/23 | 44.2 秒 | 62.1 秒 |
| 互斥与覆盖约束枚举 | 2/2 | 82.7 秒 | 68.9 秒 |
| 合计 | 38/38 | 163.2 秒 | 181.6 秒 |

每题各跑一次，38 项是三个数组中的结果字段。逐题核对返回值、长度、顺序和去除首尾空白后的文本摘要，三组完全相同。两套独立程序从题面推导并验证了标准答案。用时从提交任务到本轮结束，不含进程启动。三题合计 AI Studio 多用 18.4 秒，约 11.3%，其中约束枚举反而更快。样本不足以外推成功率或稳定的速度差。

| 每次上报的 token | 官方输入 | 转接输入 | 官方思考 | 转接思考 |
| --- | ---: | ---: | ---: | ---: |
| 调度 | 12,605 | 17,236 | 6,797 | 7,458 |
| 缓存 | 12,636 | 17,259 | 8,600 | 12,057 |
| 枚举 | 12,564 | 17,200 | 15,075 | 12,126 |
| 合计 | 37,805 | 51,695 | 30,472 | 31,641 |

AI Studio 三条主请求均记录为 Playground、Gemini 协议、Neon、单次上游调用。每条的输入、思考和输出计数与 agy 回报相符。缓存读取均为零。思考有时更多有时更少，不能用消耗判断哪边更聪明，也不能用输入计数直接推算费用。

## 为何每次多出约 4,630 个输入 token

1. 用本机真 agy 产生一次只含合成项目的请求，重放到与本机一致的 0.4.4 代码。Gemini 请求解析阶段保留了 15 个工具的名称、说明和参数定义。
2. [Playground 编码器](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/tools.go#L435-L484)会把难以直接表达的参数约束作为 JSON 追加到说明中。实测 14 个工具追加了共 20,834 字节。转接层[计数请求](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/request.go#L21-L56)和[生成请求](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/generate.go#L52-L81)的工具编码在本例中一致。
3. 对照时只在计数样本里移除 24 处禁止额外字段的声明。逐项核对后，转成 Playground 格式的工具名和结构化参数部分相同，差别集中在 14 段附加说明。用同一段校准文字调用 countTokens，原定义 12,701，精简对照 7,901，无工具 38。两组工具差额为 4,800，接近真实三题的 4,623–4,636。

重复说明很可能解释了大部分差额，尚未直接取得官方服务端的分词明细。**不要据此删除所有参数约束。** 它们还承担限制工具参数的作用。这里没有更改实际执行定义。后续可在保留等价参数校验的前提下，对照验证工具成功率、长上下文占用和延迟。

## 同一型号与实际限制

- **型号和思考**　[Google Antigravity 模型页](https://antigravity.google/docs/models/)和[Google AI Studio 的 Neon 页面](https://aistudio.google.com/docs/whats-new-gemini-4-neon)均列出 Neon 的四档思考。官方 CLI 实际确认四档，AI Studio 一侧的真实 agy 测试请求也分别发出 LOW、MEDIUM、HIGH、XHIGH。本机没有 Neon 重映射、模型分组或强制降档设置。[Google 的思考说明](https://aistudio.google.com/docs/thinking)描述了动态分配，档位相同不代表每题使用相同 token 数。
- **编码复查**　版本固定到 [AIStudio2API v0.4.4](https://github.com/Mag1cFall/AIStudio2API/releases/tag/v0.4.4)，已校验本机安装包与发布摘要。本机目录包含 EXTRA_HIGH。用实机请求重放，[GenerateContent](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/generate.go#L415-L425) 中 High 与 XHigh 分别为 3 和 6，[Interactions](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/interaction.go#L1031-L1049) 分别为 4 和 5。两者都区分了两个档位。版本内的[文字说明](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/docs/protocol.md#L831-L837)对 Interactions 有出入。另用缺少 Extra 的模拟目录再测，能复现转接层选用 [High](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/generate.go#L473-L489)。没有证据显示本机这次发生了这种降档。
- **版本的证据边界**　[Google 响应参考](https://ai.google.dev/api/generate-content)将 modelVersion 描述为生成回答所用的版本。转接服务[可用目录 ID 填充](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/generate.go#L940-L968)，[输出时也有回退](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/api/gemini.go#L2335-L2352)。本机返回的 gemini-4-neon 无法证明服务端使用同一份权重。没有找到跨产品权重一致的公开保证。
- **上下文**　[Antigravity](https://antigravity.google/docs/models/)公开写最高 512K。[Gemini API](https://aistudio.google.com/docs/models/gemini-4-neon)公开写输入输出共用 1,048,576，默认同步输出 65,536。本机两条路径的 agy 均回报原始容量 1,048,576，实际测试均指定 512,000 的压缩阈值。这三个数含义不同。没有实际填满 900K 或 1M。
- **长输出**　实机客户端申请最多 65,536，本机转接配置每段 32,768。用同版[续写编码](https://github.com/Mag1cFall/AIStudio2API/blob/511fab610164955e1b58edfd63586c893fb49ae2/internal/aistudio/generate.go#L166-L190)重放，首段累计上限 32,768，下一段 65,536。没有实际生成满两段，无法保证超长输出永不中断。
- **既有长任务**　先前同一份约 22.7 万字节的合成库存题经过压缩和重启，两次实测双方均为 23/23。较慢一次的 AI Studio 压缩请求，转接记录总计 69.493 秒、至首个事件 51.956 秒、排队 8 毫秒。不能由此把总等待全部归到插件或模型推理。可复查[原有对照程序](https://github.com/wangbingnan136/baocode-plugins/blob/648e6ba70fb2ad559ceb669190f9b3e892e4d791/ai-studio/test/neon-live.ts)和[同题数据](https://github.com/wangbingnan136/baocode-plugins/blob/648e6ba70fb2ad559ceb669190f9b3e892e4d791/ai-studio/test/ledger.ts)。

## 结论的使用范围

日常编程可以把两边当作同一型号使用。涉及跨模型交接、严格文件范围或不可重复的操作时，优先核对模型实际收到的要求与原始记录。首先值得修复的是转接层整句删除引起的数据损失，其次才是工具说明膨胀。没有更改正在运行的插件、模型选择或账号配置，也没有合并或更新此前的 PR。AIStudio2API 是独立项目，使用网页登录仍有账号受限风险。
