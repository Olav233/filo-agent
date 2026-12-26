# Filo agent 协议与线程模式

状态：设计。本文描述**解耦和线程化都完成后**的目标形态，作为实现依据。实现协议的 agent 是用 Rust 自研的 `filo-agent`，方案见 `rust-agent.md`；切换前后怎么过渡见「切换方式」一节。

## 目标

1. **解耦**：Filo 定义自己的 agent 协议，app 只依赖这个协议。自研的 `filo-agent` 是它的实现；以后再接别的 agent（例如 Codex 执行 agent），只需实现同一个协议，界面和产品逻辑不改。
2. **线程模式**：一个会话就是一个线程。线程互相独立，切走后继续运行，中控在后台也能马上收到项目回报。不再有「主界面只有一个进程」的限制。
3. **上限按供应商**：不再限制 agent 总数，只限制每个供应商同时请求模型的数量，外加同时运行的命令数和几条保证正确性的规则。
4. **后台运行不依赖界面**：需求编排、线程状态、工具许可都在常驻的核心进程里。界面（webview）重新加载、崩溃或关闭窗口，正在跑的工作都不受影响。

不在本文范围：模型代理的细节（见 `expansion-plan.md` 第 7 节）、Codex 执行 agent（第 2 节）、远程 SSH 与手机端（第 3、5 节）。它们都建立在本协议上。

## 架构

```
界面（webview，Vue）            只负责显示和收集操作；可以随时重新加载
  │  界面协议：订阅快照 + 增量事件，发操作（经 Rust 转发）
Rust 宿主（Tauri）              窗口、Dock/托盘、系统通知、模型代理、文件与工作区登记
  │  启动并看管核心进程
Filo 核心（常驻进程）           需求编排、线程状态、工具许可、宿主工具、项目地图、名额
  │  Filo agent 协议：JSON-RPC 2.0，按行分隔，走 stdio；一个连接承载所有线程
agent 主机：filo-agent（Rust，一个进程跑多个线程）
            开发和测试时可换成只实现协议、不接模型的假 agent
```

下文的「app」指界面、Rust 宿主和核心三者合起来，即 agent 以外的部分。

**职责划分**

| 界面 | 核心 | Rust 宿主 | agent |
|---|---|---|---|
| 渲染线程和卡片、输入框、侧栏 | 每个线程的状态与事件、需求编排、名额与排队 | 窗口生命周期：关窗口不退出，菜单「退出」才停止 | 模型循环：组装请求、流式输出、调用工具、重试 |
| 当前看哪个线程、滚动位置、草稿 | 工具许可：批准模式、文件锁、命令名额 | 系统通知、Dock 角标 | 内置工具的执行：读写文件、搜索、命令；工具归类与路径提取 |
| 只影响显示的偏好（主题、字号） | 宿主工具、项目地图与各角色提示词、上下文片段 | 模型代理、密钥与供应商配置、额度查询 | 会话持久化：存储格式由 agent 决定 |
| | 需求记录、未读、中控会话归属等元数据，存在核心自己的文件里 | 工作区与项目登记（`hub.rs`）、技能和 MCP 的发现 | 上下文压缩、分支 |

原则：**产品逻辑全部在核心**。agent 只认识协议里的概念，不知道什么是中控、需求、项目地图；界面只认识核心给它的状态，不直接和 agent 说话。

## 概念

| 概念 | 含义 |
|---|---|
| 线程（thread） | 一个会话。有自己的工作目录、角色、模型、工具清单、历史。`threadId` 由 app 指定，形如 `main-<uuid>`、`lead-<需求编号>`、`lead-<需求编号>-w<n>` |
| 会话引用（sessionRef） | agent 用来找回持久化会话的不透明字符串。app 只保存、不解析 |
| 回合（turn） | 一条用户输入引发的一轮工作，直到 agent 不再自动继续 |
| 条目（item） | 回合里的一条消息、一段思考或一次工具调用 |
| 宿主工具（host tool） | app 定义、app 执行的工具。agent 只负责把调用转给 app |
| 工具许可（tool permission） | agent 执行工具前问 app，app 决定放行、拒绝或等待 |
| 上下文片段（context section） | app 下发、agent 原样放进系统提示的文字块 |

## 传输

- JSON-RPC 2.0，每条消息一行 JSON，走 agent 主机的 stdin/stdout。stderr 只用于日志。
- 双向都有请求：app → agent 的命令；agent → app 的宿主请求（工具许可、宿主工具、对话框）。
- 线程相关的消息都带 `threadId`。
- **不能丢请求**：一方忙不过来时，返回错误而不是丢弃，免得对方永远等着（Codex 的 in-process app-server 也是这个约定）。通知（notification）在积压时可以合并文字增量，但不能丢 `item/completed`、`turn/settled`。
- 取消：回合被中止时，agent 用 `$/cancelRequest` 撤回还没得到回答的宿主请求；app 收到后撤掉对应的卡片和排队。
- 启动后第一条必须是 `initialize`。核心下发数据目录和会话目录，双方交换版本信息与能力。版本信息用于诊断，握手不比较版本号。核心和 `filo-agent` 随同一个应用发布，发布前用协议测试验证两端配合。未知方法和无效参数在处理具体请求时返回 JSON-RPC 错误。

## 命令（app → agent）

左列是协议方法，右列是现在对应的 pi RPC 命令或 Rust 代码，方便迁移时对照。

### 连接与模型

| 方法 | 参数 → 结果 | 现在 |
|---|---|---|
| `initialize` | `{ protocolVersion, client, dataDir, sessionsDir }` → `{ agent, version, capabilities }` | 无 |
| `providers/set` | `{ providers: [{ id, api, baseUrl, token, headers, models: [{ id, api?, name, contextWindow, contextWindowOverride?, maxTokens, input, cost, thinkingLevelMap }] }] }`：整份替换 | Rust `providers.rs` + pi 扩展 `providers.js` |
| `model/list` | `{}` → `[{ provider, id, name, contextWindow, maxTokens, thinkingLevels, input }]`：按 `providers/set` 的目录算出，只列这个 agent 能用的 | `get_available_models`、`get_available_thinking_levels` |
| `model/complete` | `{ model: { provider, id }, system, input, maxTokens }` → 字符串。仅限已登记模型，两个文本各 1 至 2,048 个字符。输出上限 1 至 256 token，最长等待 20 秒 | 中控首条消息的标题请求 |
| `skill/list` | `{ cwd }` → `[{ name, path, source }]` | `get_commands`（source 为 skill 的部分） |

### 线程

| 方法 | 参数 → 结果 | 现在 |
|---|---|---|
| `thread/start` | 见下方 → `{ threadId, sessionRef, model, thinking }` | 启动 pi 进程 + `new_session` + `set_model` 等 |
| `thread/resume` | `{ threadId, sessionRef, cwd?, ...同 start 的可选项 }` → 同上 | `--session` / `switch_session` |
| `thread/close` | `{ threadId }`：结束线程，释放资源，会话保留 | `pi_stop` |
| `thread/list` | `{ cwd?, cwds?, sources? }` → `[{ sessionRef, source, cwd, name, preview, created, modified, messageCount }]` | Rust `sessions.rs` 解析 pi JSONL |
| `thread/read` | `{ sessionRef, includeItems }` → `{ name, items, stats? }` | Rust `read_session_view`、`get_messages` |
| `thread/search` | `{ query, cwds?, sources? }` → `[{ sessionRef, source, matchedText }]` | Rust `search_sessions` |
| `thread/usage` | `{ since, includeActivity?: boolean }` → 按天、按模型的 token 统计，可附本地日历用量 | Agent 会话索引 |
| `thread/rename` | `{ threadId \| sessionRef, name }` | `set_session_name`、Rust `rename_session` |
| `thread/delete` | `{ sessionRef }` 或 `{ sessionRefs }`：会话移到系统废纸篓 | Rust `trash_session` |
| `thread/forkPoints` | `{ threadId }` → 可以分支的条目列表 | `get_fork_messages` |
| `thread/fork` | `{ threadId, itemId, newThreadId, position? }` → 新线程 | `fork` |
| `thread/compact` | `{ threadId, instructions? }` → `{ compacted }` | `compact` |
| `thread/export` | `{ threadId \| sessionRef, format: "html" \| "markdown", locale?: "zh-CN" \| "en" }` → 导出文本 | `export_html`、Rust `export_markdown` |
| `thread/stats` | `{ threadId }` → token、费用、上下文占用 | `get_session_stats` |
| `thread/append` | `{ threadId, input }` → `{ id }`：在空闲线程里记一条用户消息，不调用模型；发出这条用户条目的 `item/started` 和 `item/completed`，下一轮随历史发给模型（2026-12-14）。可带 `displayOnly` 图片，存法与普通回合相同（2026-12-22） | 扩展的 `pi.sendMessage` 不带 `triggerTurn` |
| `thread/configure` | `{ threadId, model?, thinking?, contextWindow?, autoCompaction?, compaction?, tools?, permissionKinds? }`，模型不支持的等级取相近一档，由 `thread/updated` 报告 | `set_model`、`set_thinking_level`、`set_auto_compaction`、`pi-desktop-context-window` 命令 |
| `thread/mcp/configure` | `{ threadId, mcpServers }` → `[{ name, connection, toolCount }]` | 空闲线程更新可用 MCP，服务器表为空时移除原有服务 |
| `thread/mcp/reconnect` | `{ threadId, server }` → `{ name, connection, toolCount }` | 空闲线程重新连接一个已启用的服务，共享连接正在使用时返回忙 |

- `thread/usage` 返回 `{ total, byDay, byModel }`。日期按 UTC 聚合，`since` 可用日期、ISO 时间或 Unix 毫秒，传 null 查全部。用量包含输入、输出、缓存读写、总 token 和估算费用。
- 只有显式请求 `includeActivity: true` 才附带 `localActivity`，以本机日期 `YYYY-MM-DD` 为键，值为当天已保存助手回复的 token 总数。按回复时间应用 `since`，跨分支重复的回复只计一次。没有符合条件的回复时返回空对象。常规字段和 UTC 口径保持不变。
- `thread/stats` 返回本线程的 `{ usage, cache, context }`。一轮进行中也可以查询，返回这一轮最近一次写入会话（用户消息、模型回复、工具结果）后的快照（2026-12-14）。缓存命中比例是缓存读 token 除以总输入 token；未获得用量时为 null。上下文占用为估算值。
- `thread/stats` 的 `context.composition` 按当前分支压缩和剪裁后的记录给出分类估算。六个数值字段依次为 `messages`、`results`、`tools`、`system`、`project`、`skills`。只返回数值，展示估算独立于引擎的压缩预算。
- 新版本的有效摘要在 `thread/stats.context.lastCompaction` 提供当前分支最近一次提交的诊断。切换回合、模型或手动压缩时重新计算间隔。主请求次数 `requests` 包含实际重试，`toolRounds` 按模型回复中的整组工具调用计。工具执行数 `tools` 和其中的短引用数 `references` 用于计算 `referenceRate`。历史检查点的 `rapidRefills` 达到 3 时仍显示 `warning: "rapid_refill"`。新版自动压缩连续第三次间隔不足三轮时，直接发送 `turn/settled`，状态为 failed，`modelError.code` 为 `compact_rapid_refill`。这次没有开始摘要，不发压缩开始或完成事件。
- `estimatedBefore` 和 `growth` 是压缩前估算和相对上次提交后估算的净增长，首段增长为 null。`summaryRequests` 计入本检查点的所有摘要尝试。自动压缩正常为 1，超长缩小范围、格式及网络重试各按实际请求计数。手动压缩和历史检查点还可能包含分段与合并。按收到的 `usageReports` 汇总 `summaryInput` 和 `summaryOutput`。提交后首次主回复有用量时提供 `firstInputTokens`，报告缓存读量时附 `firstCacheHitRate`。未提交的失败或取消没有检查点统计，仍通过 `compaction/completed.error` 报告。
- `thread/read` 在 `includeItems: true` 时可附带同结构的 `stats`。读取历史无需恢复线程，无法确定运行时窗口时 `context.window` 为 null，界面用保存的模型档位和模型目录补足。
- `thread/read` 的回答条目保留会话日志中的 `stopReason` 和已有的 `errorMessage`。界面重新打开失败会话后可以显示原报错。
- `thread/read` 将工具结果作为 `kind: "toolCall"` 条目返回。按对应助手回复里的 `toolCallId` 和工具名匹配调用，能配对时补回 `input`，未配对时保留原结果。新一条助手回复可复用此前的调用编号。
- `thread/export` 直接返回 HTML 或 Markdown 文本。`threadId` 读取已打开线程，`sessionRef` 读取已保存的会话，支持未打开的历史会话。可选的 `locale` 决定导出的界面文字，省略时沿用英文。桌面端传入当前界面语言。桌面宿主打开原生保存窗口并写入所选文件，向界面返回实际文件名，取消返回空值。
- `thread/forkPoints` 列出活动分支的用户条目。分支默认保留到所选条目。`position: "at"` 从当前分支选择条目，并把所选回答的配套工具结果与供应商续接信息一并保留；缺少工具结果时提示重新选择。`position: "before"` 在所选用户条目前截断，可生成没有历史消息的分支。
- 正在运行的线程用 `threadId` 改名。会话文件有写入者时，按 `sessionRef` 改名和移入废纸篓都会返回忙碌错误。
- 批量移入废纸篓先逐个校验会话引用并拿到文件锁，齐备后才交给系统处理。系统移动中断时，核心依据实际还有哪些会话文件恢复列表。

`thread/start` 的参数：

```jsonc
{
  "threadId": "lead-r42",
  "cwd": "/w/backend",
  "persist": true,                  // false：不保存会话（生成项目说明用）
  "basePrompt": "default",          // "none"：不用 agent 自带的基础提示，只用 app 下发的片段（中控、聊天、生成项目说明）
  "projectContext": true,           // false：不读项目里的技能和提示模板（中控、聊天、生成项目说明）。AGENTS.md 由核心读取，见「项目规则」
  "name": "需求 · 订单导出",
  "model": { "provider": "p", "id": "m" }, "thinking": "medium",
  "tools": ["read", "edit", "write", "bash", "grep", "find", "ls"],   // 可用的内置工具；[] 表示没有
  "hostTools": [ /* 宿主工具定义，见下文 */ ],
  "mcpServers": {
    "filo_browser": { "command": "...", "args": [], "env": {} },
    "project_docs": { "url": "https://example.test/mcp", "timeout": 60 }
  },
  "skills": ["/path/to/skill"],     // 允许加载的技能目录
  "permissionKinds": ["write", "exec", "browser", "computer"],  // 哪些工具执行前要问 app，见「工具许可」
  "seed": { "fromThread": "lead-r42", "upToItem": "a1b2c3d4", "mode": "summary" },  // 可选：从另一个线程继承上下文
  "compaction": { "mode": "blocking" },  // 可省略，旧值 background 也按同步处理
  "repeatFailureThreshold": 2,      // 可选，0 关闭连续失败和循环提醒，启用时至少为 2
  "platform": { "shell": "git-bash" }   // 可选：Windows 上用哪个 bash
}
```

- `permissionKinds`：项目主控和执行 agent 的线程还要加上 `read`，核心才能在读到被别的需求锁住的文件时附上提醒（`annotate`）；其他线程不加，读文件不用往返。
- 旧客户端专用协议和授权由 Rust 原生接入。桌面端直接选择内置服务、填写凭据或使用授权。服务标识决定图标，协议仅决定请求格式。保留已保存的配置，桌面不提供旧供应商配置文件导入。
- 设备登录由宿主按打包时配置的 Filo 公开客户端 ID 分别开放。未配置的服务只保留 API 凭据入口。授权及续期留在宿主，模型目录仍仅含本机代理地址与临时令牌。
- 额度查询使用 `preview_provider_quota { id, modelId, force, cachedOnly? }`。跟随模型的实际协议路线查询，结果限于同一个供应商账户。执行线程的只读界面使用 `cachedOnly: true`，仅显示已有样本。需求的项目主控线程可以直接对话（2026-12-14），和项目会话一样主动查询。缺少该模型样本时可复用同一账户的有效余额，不能套用别的模型的额度窗口。用户显式重新查询才使用 `force`。
- 宿主在收到配额响应头或 OpenAI Responses、Chat Completions 流里的 `codex.rate_limits` 事件时，按本次请求的账号和模型合并额度窗口。宿主向主窗口发送不带业务数据的 `filo-provider-quota-updated` 通知。界面按当前选择调用 `preview_provider_quota`，传入 `cachedOnly: true`。通知本身不触发外部查询。
- `providers/set` 里的 `baseUrl` 指向 app 的模型代理，`token` 是代理发的短期令牌，不是真实密钥。核心在启动 agent 后、以及供应商设置变化时发送。
- `providers/set` 中模型的可选 `api` 指定该模型的请求格式，缺省继承供应商的 `api`。同一供应商的各协议共用本机代理地址。宿主按预设解析不同的上游路径，模型条目不能指定额外地址或凭据。各协议的模型 ID 在同一供应商内必须唯一。
- `contextWindowOverride` 为模型的可选使用上限，须为大于零且不超过 `contextWindow` 的整数。线程还有单独上限时取最小值。`model/list` 的 `contextWindow` 始终表示供应商上限，`thread/stats` 的 `context.window` 表示线程当前可用的窗口。
- `initialize` 的 `dataDir` 是 agent 放自己数据（索引等）的目录，`sessionsDir` 是会话目录；agent 不自己决定路径，方便远程运行时换位置。
- `initialize` 的 `protocolVersion` 和响应里的 `version` 用于诊断。
- `sources`：`filo`（默认）、`claude-code`、`codex`。后两种只读列出；继续这类会话时 agent 把它转换成一个新的 Filo 会话，原文件不动。
- `compaction.mode` 默认 `blocking`。为兼容旧客户端，启动、恢复和配置仍接受 `background`，统一按同步执行。保留 `autoCompaction` 开关和手动 `thread/compact`。摘要只暂停当前线程。完整工具批次落盘后可在同一回合多次压缩。可用输入达到 85% 时直接尝试摘要，默认保留最近一组助手回复及其后续消息。超长重选切点仍共用同一对开始、完成事件，详见 rust-agent.md 的上下文管理。
- `tools`、`hostTools`、`mcpServers` 在线程中途变化时，agent 不改动已发给模型的工具声明，只追加通知，下一次压缩后再重新规划（`rust-agent.md`「前缀稳定」）。
- `mcpServers` 的本地进程用 `command`、`args` 和 `env`。Streamable HTTP 服务用 `url`、可选 `headers` 与以秒计的 `timeout`。两种配置共用调用审批。带自定义请求头的远程服务使用 HTTPS，本机回环可使用 HTTP。请求头只随配置发给后台。
- `mcpServers` 可传 `exposure` 与有序的 `toolExposure: [{ pattern, exposure }]`。精确工具名优先，其后使用第一条匹配的 `*` 通配规则，最后落到服务器级设置或 Filo 的自动策略。`hidden` 工具无法被模型调用，`deferred` 与 `codemode` 工具可按需查找。直接声明仍受上下文预算约束。
- 发布了资源能力的非隐藏服务器提供三项资源工具。`list_mcp_resources` 和 `list_mcp_resource_templates` 接收 `{ server?, cursor? }`。有 `server` 时返回该服务器的一页及可能的 `nextCursor`，聚合时附上实际访问服务器清单供核心审批。`read_mcp_resource { server, uri }` 通过已选 MCP 连接读取，结果可包含文本、图片和本地临时文件路径。
- `repeatFailureThreshold` 适用于 `thread/start` 和 `thread/resume`，分支继承阈值。核心可通过 `dispatch.repeatFailureThreshold` 指定主控及其执行 Agent 的阈值。默认 2，可设为 0 或 2 至 4,294,967,295 的整数。配置变更在新建或重开线程时应用。每条新输入重新计数。
- `seed.mode` 的 `full` 复制来源线程的分支，可传入与 `thread/fork` 一致的 `position`。`summary` 由 agent 用来源线程的模型生成交接摘要，作为新线程的第一条隐藏上下文。`none` 从空上下文开始。用于项目主控派执行 agent、中控转交动手等场景。

### 回合

| 方法 | 参数 → 结果 | 现在 |
|---|---|---|
| `turn/start` | `{ threadId, input, context, behavior?, fallback? }` → `{ turnId }`，立即返回，进度走事件 | `prompt` |
| `turn/abort` | `{ threadId }`：中止当前回合，等它停下再返回 | `abort` |
| `queue/clear` | `{ threadId }` → 被清掉的排队输入 | `clear_queue` |
| `shell/run` | `{ threadId, command, excludeFromContext? }` → 执行完成后的 `shell` 条目 | `bash` |
| `shell/abort` | `{ threadId }` | `abort_bash` |

- `input`：`[{ type: "text", text } | { type: "image", data, mimeType } | { type: "file", path }]`。
- 图片可携带 `name`、`sourcePath` 和 `displayOnly`。核心为中控原图设置 `displayOnly`，Agent 把图片保存为会话中的 `filo.attachments` 自定义记录。模型上下文读取可见消息，界面通过用户条目的 `input` 读回同一张图。中控仅收到图片时，核心把图片说明放进隐藏上下文，用户输入保持纯图片，原话引用编号仍由原始输入计算。派给项目主控的图片使用普通图文输入。
- `expectedTurnId` 可选。传入后，空闲或回合编号不符时拒收，不开启下一轮。针对该回合的插话到达时，已经开始的工具批次完成后再处理，尚未启动的批次逐项回填跳过结果。
- `behavior`：线程正在运行时必填。`"steer"` 在当前工具调用后插入；`"followUp"` 等当前回合做完再处理。
- 核心在启动回合时可附上 `fallback: { model: { provider, id }, thinking?, unavailablePrimary? }`。活动回合只采用首次输入的设置。如果主选模型已不在目录，核心用兜底模型开始，并在 `unavailablePrimary` 里保留原选择。兜底模型与已配置模型相同且没有 `unavailablePrimary` 时无需切换。
- 活动回合接受插话时返回同一个 `turnId`。`steer` 优先于 `followUp`，待两条队列都处理完才发 `turn/settled`。每个线程最多排队 32 条。
- `queue/updated` 和 `queue/clear` 的两组数组均包含 `{ input }`。Agent 排队时同时保存上下文片段，队列通知和清空结果只携带可见输入。
- `context`：上下文片段，见下文。
- 用户手动提交的命令使用空闲项目线程的工作目录，运行中通过 `shell/output` 发出输出。它使用与模型所调命令相同的命令执行名额。`excludeFromContext: true` 对应 `!!`，记录留在会话历史，后续模型上下文跳过该条。普通 `!` 的命令和结果会在后续回合中作为用户提供的文字。

## 事件（agent → app 通知）

所有事件带 `threadId`；回合内的事件带 `turnId`。

| 事件 | 字段 | 现在（pi） |
|---|---|---|
| `turn/started` | | `agent_start` |
| `item/started` | `item: { id, kind: "user" \| "assistant" \| "reasoning" \| "toolCall", ... }` | `message_start`、`text_start`、`thinking_start`、`toolcall_start` |
| `item/delta` | `{ itemId, text? , reasoning?, toolArgs? }` | `message_update`、`text_delta`、`thinking_delta`、`toolcall_delta` |
| `item/completed` | 完整条目；助手消息带 `stopReason`、`error?`、`usage` | `message_end`、`text_end`、`thinking_end`、`toolcall_end` |
| `tool/started` | `{ toolCallId, tool, input }` | `tool_execution_start` |
| `tool/progress` | `{ toolCallId, partial }` | `tool_execution_update` |
| `tool/completed` | `{ toolCallId, tool, result: { content, details }, isError, fileChange? }` | `tool_execution_end` |
| `mcp/status` | `{ servers: [{ name, connection, toolCount }] }`，报告线程实际连接和发现的工具数量 | `/mcp` 的连接状态 |
| `turn/settled` | `{ status: "done" \| "aborted" \| "failed", error?, modelError? }`：agent 不会再自动继续 | `agent_settled` |
| `queue/updated` | `{ steering: [], followUp: [] }` | `queue_update` |
| `thread/updated` | `{ name?, model?, thinking? }` | `session_info_changed`、`thinking_level_changed` |
| `compaction/started`、`compaction/completed` | `{ reason, mode, error? }`；新事件统一报告 `blocking`，无错误的 `completed` 表示摘要已提交，随后的主请求使用新上下文 | `compaction_start`、`compaction_end` |
| `retry/started`、`retry/ended` | `{ attempt, delayMs, error }` | `auto_retry_start`、`auto_retry_end` |
| `model/fallback` | `{ model, primary?, thinking?, error? }`，实际模型、原选择、实际思考等级和切换原因 | `__fallback_model`（Filo 自己的） |
| `shell/output` | `{ chunk }` | `bash_execution_update` |
| `thread/error` | `{ message }`：agent 内部错误，线程仍可用 | `extension_error`、`__stderr` |
| `thread/exited` | `{ reason }`：线程意外结束，不能再用 | `__exit`（进程退出） |

- `fileChange`：可选。编辑、写入类工具附上 `{ path, add, del }`。核心在工具许可时已记下原内容，能自己算出时以核心为准，agent 给的只在核心没有快照时使用。
- 切换继续使用同一个 `turnId`，每个回合至多发一次 `model/fallback`。如果兜底请求也失败，唯一的 `turn/settled` 带兜底模型错误，并在 `modelError.primaryFailure` 附上 `{ model, error }`。错误只包含结构化原因和经过清理的提示。
- 会话回读保留 `result.details.fileChange { path, stats }`。成功的局部编辑在 `result.details` 返回统一差异 `patch` 和从 1 起算的首个改动行号 `firstChangedLine`。旧记录可读取工具结果里的 `patch` 或 `diff`，缺少路径时可从对应的写入调用恢复 `filePath`。有路径且缺少可靠计数时使用 `null`。
- `turn/settled` 是 app 判断「一轮做完」的唯一依据：需求完成、执行 agent 汇报、未读标记都看它。
- 普通模式下，Rust 发出的 `done` 说明回合已结束。核心根据本轮最后一次输入之后的最终助手条目检查回报，遇到截断、过滤、缺失正文或异常停止时，向项目会话界面和派发方报告 `failed` 并说明原因。保留原始条目，回报可附带明确标记的截断片段。每层仍只发一次 `turn/settled`。工具前的进度不能替代最终回答。正常说明受阻的正文仍可如实交付。中止、模型错误和权限规则保持不变。
- 同一条主回复内检测到重复生成时，沿用 `retry/started` 和 `retry/ended`，错误码 `model_repetition_loop`，延迟为零，最多重发两次。未完成的工具不执行。跨批次相同调用及结果只附加提醒，与连续相同调用共享每条用户指令三次的额度，均受 `repeatFailureThreshold` 的零值关闭控制。
- `tool/completed` 保留原始结果。重复失败和循环提醒以附加文本块进入同一条工具结果和模型历史。将 `repeatFailureThreshold` 设为 0 可关闭这些提醒。

## 宿主请求（agent → app，等回答）

### `tool/permission`

agent 执行工具前，只要工具属于 `thread/start` 里 `permissionKinds` 列出的种类，就先发这个请求，**拿到回答再执行**。

```jsonc
// 请求
{ "threadId": "lead-r42", "toolCallId": "c7", "tool": "edit", "kind": "write",
  "input": { "path": "src/a.js", "...": "..." }, "paths": ["/w/backend/src/a.js"] }
// 回答
{ "decision": "allow" }
{ "decision": "deny", "reason": "用户拒绝了在本项目以外修改。" }
{ "decision": "allow", "annotate": "注意：这个文件正被需求 r41「首页」修改……" }
```

- `kind`：`read`、`write`、`exec`、`browser`、`computer`、`other`。agent 负责把工具归类，并给出能确定的绝对路径（`paths`，已解析符号链接）。命令（`exec`）的路径 agent 尽量提取，提取不到就留空，核心按命令文本判断（`scope.js` 的规则）。
- **判定全部在核心**：批准模式、项目外修改、文件锁、命令名额都由核心决定。放在核心而不是 agent 里，是为了让这些规则对所有 agent 生效：同一项目里一个需求用 filo-agent、另一个用 Codex 执行 agent 时，文件锁和命令名额照样管得住。每次往返是本机进程间通信，耗时毫秒级。
- 「本会话内都允许」记在核心里，按线程生效。浏览器和电脑操作可以按网站或应用生效（「本会话内对这个网站都允许」），这样连续的操作不必逐个弹卡。
- 宿主配置的 `approvalMode` 同时作用于动手线程、项目主控和修改型执行线程。只读执行线程一直使用 `plan` 和只读工具清单。切换模式不会直接批准未决卡片。收紧后禁止的调用会被拒绝，包括还在等文件锁或命令名额的调用。已经开始的操作不被撤销。切到只读规划后，主控不能启动修改型任务或写项目地图。
- 请求号对界面是不透明的。核心为每次 Agent 进程连接生成独立标识，和 Agent 原请求号一起组成界面请求号。重订阅拿到同一个请求号，Agent 或核心重启会换标识。界面在回答、确认需求和撤回时原样传回。核心向原连接回写时使用原请求号，收到 `$/cancelRequest` 时按同一连接匹配。迟到的旧回答不会影响重启后的新请求。
- `ui/request/added` 和订阅快照可以带 `grantScope: { kind, label? }`。文件写入和编辑共用 `files`，命令使用 `commands`，通用 MCP 按工具全名使用 `tool`，网站和应用分别使用 `website`、`application`。允许时可附 `remember: true`。范围来自核心保存的本次请求，界面不能自行指定。切换批准模式或结束线程时清空。更换或重连 MCP 服务后重新确认工具。
- 范围检查先于普通工具授权。项目外位置可用 `directories` 记住核心列出的目录。后续仍按批准模式核对操作类型。未解析的范围、移动或删除项目根目录等请求只可逐次处理。目录授权在项目目录发生变化后失效。完全访问模式沿用旧版的放行规则。
- `waiting` 为 `answer` 时才需要用户回答。等待名额为 `command-limit`。等待文件为 `file-lock`，附 `lock: { holderId, title, path }`。占用者更换时发 `ui/request/updated`，可操作的卡片始终排在等待卡片前。
- app 可以**不马上回答**：等用户批准、等文件锁、等命令名额时都是这样。没有超时，取消走 `$/cancelRequest`。等待的原因由核心直接显示在卡片上（「等待文件锁：需求 r41「首页」」「等待命令名额」），agent 不需要知道。
- `annotate`：有值时，agent 把这段文字放在工具结果最前面。读到被别的需求锁住的文件时就用它。
- `reason`：拒绝时原样作为工具结果返回给模型，标为错误。
- app 在放行 `write` 类之前记下文件原内容，用来算改动行数，不再依赖 agent 提供 `fileChange`。

- 需要许可的调用在收到允许后才进入执行并发出 `tool/started`。拒绝、无效回复和已撤回的调用通过 `tool/completed` 返回错误结果，核心可用它结束工具卡片。撤回后的迟到回复不会启动工具。
- 开放 `session_history` 的线程可直接查询当前分支历史。文件变更提醒仅跟踪本线程实际读过的项目文本，补取内容沿用 `read` 许可。拒绝时不得追加正文。隐藏说明不改变原工具返回或用户输入。

这一个请求取代了现在的批准模式扩展（`approval.js`、`scope.js`）、文件锁扩展（`file-locks.js`）和改动统计里「改之前拍快照」的部分（`file-changes.js`）。

### 外部执行 agent（2026-12-24）

核心在 filo-agent 之外还能驱动用户本机的其他编码 agent。每一家翻译成本协议的方法和事件，界面、批准、文件锁和派活沿用同一套处理。名单在 `core/external-agents.json`，核心、宿主和界面共用。

| agent | 供应商编号 | 接入方式 | 改动前怎样确保先问 |
|---|---|---|---|
| Codex | `codex-cli` | `codex app-server`，`core/codex-agent.js` | 系统沙箱始终开启，越界时请求 |
| Claude Code | `claude-cli` | `claude -p` 的 stream-json，`core/claude-agent.js` | 启动参数带 `ask` 规则，优先于用户自己的放行规则 |
| pi | `pi-cli` | RPC 模式，`core/pi-agent.js` | 加载 Filo 的拦截扩展，扩展没有报到就不派活 |
| OpenCode | `opencode-cli` | ACP，`core/acp-agent.js` | 环境变量覆盖权限配置 |
| omp | `omp-cli` | ACP | `always-ask` 模式加附加配置 |
| Qwen Code | `qwen-cli` | ACP | `default` 模式加系统级 `ask` 规则。已设 `QWEN_CODE_SYSTEM_SETTINGS_PATH` 时不覆盖 |
| Kimi Code | `kimi-cli` | ACP | 会话的 `mode` 设为 `default` |
| MiniMax Code | `minimax-cli` | ACP | 会话的 `permissionMode` 设为 `default` |
| Qoder CN、Qoder | `qodercn-cli`、`qoder-cli` | ACP | 启动参数带一个先问再执行的钩子，会话的 `mode` 设为 `default`。登录后的行为尚未实测 |
| WorkBuddy Code | `codebuddy-cli` | ACP | 同 Qoder，已实测 |

- 共用部分在 `core/external-agent.js`：线程状态、事件、许可、会话记录和模型目录。Codex 一个进程承担所有线程，其余每个会话一个进程（`core/process-agent.js`），进程退出后该会话不能继续。`AgentRouter`（`core/external-agents.js`）按供应商编号和会话引用分发。
- 模型和 `thinkingLevels` 以各家 CLI 的报告为准。OpenCode、omp 和 Qwen Code 检测时在空会话里逐个切换模型来读等级，最多 10 秒。WorkBuddy Code 会随模型一起报告等级，不用切换。Kimi Code、MiniMax Code 和 Qoder 只读当前模型的。
- 模型带 `external: true`，只能放进执行 Agent 的可用模型，其他角色选用时核心拒绝。宿主不校验这些供应商，由核心在运行时确认是否可用。
- Codex 以外的 agent 没有系统沙箱。每次运行命令和改文件都发 `tool/permission`，由核心按批准模式判断。核心只回一次性的允许或拒绝，不选「总是允许」。使用 `mode` 或 `permissionMode` 的几家找不到逐次询问的模式时拒绝运行。Qoder 和 WorkBuddy Code 没有先问就执行了修改或命令时，核心立即停止这一轮并报告失败；已经执行的那一步不会撤销。
- OpenCode、omp、Qwen Code、Qoder 和 WorkBuddy Code 的子 agent 关闭，它们可能带有自己的权限设置。
- 只读任务：Codex 用只读沙箱，不请求批准。Claude Code、pi、omp、OpenCode、Qwen Code、Qoder 和 WorkBuddy Code 只提供读取类工具。Kimi Code 和 MiniMax Code 的写入请求由核心的只读规则拒绝。
- 修改型回合开始前请求 `kind: "project"`，核心锁住整个项目目录，与其他需求在目录内的文件锁互斥，并参与死锁检测。回合结束后，改过的文件转为该需求的普通文件锁。
- Codex 在完全放行时，只在要越出沙箱时请求，请求带 `outside: true`，核心不自动放行。被它的沙箱直接拦下的命令不会发出事件。
- 回合失败时 `modelError.unavailable: true` 表示服务不可用且还没有执行过任何工具，核心用兜底模型和新线程重做，并标记 `fallback`。
- 有的 agent 被拒绝一次就整轮停下。这种回合报告为失败并说明原因，不当作完成。
- 消息项带 `timestamp`（毫秒），由核心在收到时记下。被拒绝的操作在结果里带 `details.declined: true`，界面不把它显示成已执行。
- agent 没有给出按行的改动时，核心用修改前后的文字生成 `details.patch`，只有 `@@` 分段，不带行号。
- 一轮失败时，最后一条助手消息带 `stopReason: "error"` 和 `errorMessage`，和会话一起保存。
- 模型列表里外部 agent 的条目带 `version`，取自该程序的 `--version`，读不到时省略。
- 外部 agent 执行的线程在界面上用终端样式显示，内容仍来自本协议的事件。样式只有一套，各家的大字标识和颜色在 `app/src/lib/cliView.js`。
- 会话引用以供应商编号开头，记录存在核心数据目录：Codex 在 `codex/`，其余在 `agents/<编号>/`。不支持恢复、分支、导出和内容搜索。
- 各家使用自己的登录、工具和 MCP。核心不读取凭据，也不下发 Filo 的 MCP、浏览器和电脑操作。
- `ui/agent/list { id?, refresh? }` 返回每家的 `{ id, status, models, detail? }`，带 `id` 时只查这一家，`refresh` 强制重新检测。检测会启动对应程序，读取登录状态和模型，不向模型发消息。`detail` 是检测失败的原因。`status` 为 `ready`、`signed-out`、`empty`（没有可用模型）、`failed` 或 `missing`（未安装）。
- `ui/model/list { wait? }`：`wait` 为 `false` 时只返回已读到的外部模型，为编号数组时只等这几家，省略时等全部。查询会启动对应程序，所以界面启动时只问名单里用到的几家，打开「编码 agent」页或选择执行 agent 的模型时再问全部，每次最多同时检测三家。

### `hostTool/call`

```jsonc
// 请求
{ "threadId": "lead-r42", "toolCallId": "c9", "name": "run_worker", "args": { "task": "...", "kind": "readonly" } }
// 回答
{ "content": [{ "type": "text", "text": "执行 agent 的汇报……" }], "isError": false }
```

宿主调用没有固定超时。同步 `run_worker` 等执行 Agent 做完，异步只读派发立即返回编号，`collect_worker` 可等待结果。两类等待都可撤回。

### `user/input`

Agent 自己需要用户输入时用，例如 MCP 请求补充信息，或技能要求确认。远程 MCP 的 OAuth 登录走下文的「远程 MCP 授权」宿主接口。

```jsonc
{ "threadId": "...", "kind": "select" | "confirm" | "input" | "editor", "title": "...", "message": "...", "options": [], "placeholder": "" }
// 回答：{ "value": ... } 或 { "cancelled": true }
```

确认返回布尔值。点“否”返回 `{"value":false}`，点“取消”或按 Esc 返回 `{"cancelled":true}`。单选原样返回所选字符串。回答与取消只能二选一。界面按核心的请求编号依次显示弹窗，确认可在当前窗口稍后处理。暂存不发送回复，服务端撤回请求时同步移除。输入栏和只读线程底栏都能取回暂存的确认。

Filo 自己的问题（中控提问、项目主控提问、批准）**不走这里**，分别走宿主工具和工具许可。

## 宿主工具

### 定义格式

`thread/start` 的 `hostTools` 每项：

```jsonc
{
  "name": "run_worker",
  "label": "派给执行 agent",
  "description": "……",
  "parameters": { /* JSON Schema */ },
  "promptSnippet": "……",            // 工具列表里的一行说明
  "promptGuidelines": ["……"],       // 放进系统提示的使用要求
  "readOnly": true,                 // 不需要走工具许可
  "sequential": false               // true：同一回合里不和别的工具并行
}
```

可选字段 `models` 是允许使用该工具的模型引用数组（每项含 `provider` 和 `id`），省略时适用于全部模型。声明和执行均按当前模型匹配。官方 DeepSeek Flash 的项目主控可按需使用 `web_search` 和 `web_fetch`，由核心经本机代理访问独立计费接口。聊天使用原生联网，带函数工具的 Flash 请求不混用服务端联网工具。

### 各角色的宿主工具

| 角色 | 宿主工具 | 内置工具（`tools`） | 现在 |
|---|---|---|---|
| 中控 | `ask_user`、`propose_requirement`、`steer_requirement`、`follow_up_requirement`、`propose_new_project`、`requirement_status`、`stop_requirement` | 无 | `hub.js`、`web-search.js` |
| 项目主控 | `update_plan`、`run_worker`、`collect_worker`、`read_worker_report`、`ask_user`、`update_project_map` | 全部 | `lead.js`、`project-map.js` |
| 执行 agent（修改） | 无 | 全部 | — |
| 执行 agent（只读） | 无 | 只读工具：`read`、`grep`、`find`、`ls`，`bash` 只放行只读命令（由工具许可判断） | 批准模式 `plan` |
| 动手会话（项目「＋」） | 项目主控的全部宿主工具，除 `ask_user` | 全部 | `core/dispatch.js` |
| 聊天 | 无 | 无 | `chat-guard.js` |
| 生成项目说明 | 无 | 无，`persist: false` | `note` 模式 |

线程打开时按角色和已启用的能力声明工具。核心在执行时独立检查许可。授权收紧立即生效，当前压缩窗口内的声明保持稳定。精简项目在进入或退出只读规划后，核心在下一次空闲发起回合或手动压缩前通过 `thread/configure` 更新工具。当前窗口移除的操作立即禁用，增加的工具在下一次成功压缩或重开后可用。已声明的联网工具按开关授权，状态变化通过 `hidden` 传递。未声明的外部能力可在新会话使用。

- `propose_requirement`、`steer_requirement`、`follow_up_requirement` 带 `userMessageIds`（相关用户消息的条目编号，中控只指出、不转述，核心按编号复制原文进需求记录）和 `constraints`（整份替换这个需求的约束清单，不超过 500 token）。追加省略约束时沿用当前清单，传空字符串时清空。追加还须提供原需求 `id` 和本次补充的 `message`。
- `propose_requirement` 用 `confidence` 表达中控选中该项目的把握，`reason` 用一句话说明依据。缺省把握按低处理，高把握提案仍须经过核心的项目和附件校验。
- 中控输入通过 `context.hidden` 带可供模型引用的编号。核心把引用解析到实际会话条目，需求记录只保留该条目的编号和原文。相同文字重复出现时，文字引用指向最新一条。
- `run_worker` 的汇报和项目主控给中控的汇总都不超过 4k token；超出时保留开头和结尾，并注明完整内容在哪个会话里。
- 动手会话由用户直接和项目主控对话，不绑定需求记录，不用 `ask_user`，结果直接回复用户。沿用中控派来的主控分工规则。`update_plan` 存在会话元数据 `plan` 里。它派出的执行 Agent 编号为 `<会话编号>-w<n>`，元数据带 `parentThreadId` 和 `projectId`，与派它的会话共用文件锁；改过的文件附在 `run_worker` 的结果文本末尾。并发上限取设置里的 `workerLimit`，修改型执行 Agent 与需求的执行 Agent 一起按项目排队。
- 设置里，执行 agent 的默认模型选便宜的一档。

**项目会话的统一工具集（2026-12-18）**

- 新建项目会话用 `ui/thread/start` 指定 `role: "act"` 和项目编号。桌面不下发工具选择。核心按项目主控装配全部内置工具和五项主控工具。普通聊天无本地工具，服务端联网由模型按需使用。
- 旧项目会话在恢复和分支时统一使用主控能力。旧的 `basic`、`search`、`compute` 标记不再限制工具，禁止恢复脚本执行环境。开发脚本直连核心时仍可显式指定精简组合来复现历史实验。
- 工具声明与实际许可分开。只读规划禁止改文件、修改项目地图和派发修改任务，允许维护会话计划及只读调查。浏览器和电脑操作仍需单独启用。

#### 只读命令的判定

只读执行 agent 和只读规划只靠这一步防止改动，所以看不懂的一律算有改动。macOS 和 Linux 上由 `core/command-policy.js` 按 Bash 的规则把命令拆成词，再逐个程序检查参数：

- 变量、`$(...)`、反引号、子 shell、花括号展开、单个 `&`、heredoc，以及 `/dev/null` 之外的重定向，都不算只读。
- 每个程序只认列出的选项。`sort -o`、`rg --pre`、`find -exec`、`git diff --output`、`awk` 的 `system()` 这类能写文件或启动程序的用法不算只读。
- 引号里的内容是数据，`grep 'rm '` 可以直接执行。`cd` 加只读命令也算只读。
- 可能展开成选项的通配符（如 `sort *`）不算只读，`ls *.js` 和 `src/*.js` 可以。

Windows 使用 `core/windows-scope.js` 里原有的逐词判定。

#### 项目规则

核心在动手会话、项目主控和执行 agent 每轮开始时读取项目根目录的 `AGENTS.md`，没有或为空时读 `CLAUDE.md`，作为 `project-rules` 片段下发。中控、普通聊天和生成项目说明不读。

- 内容没变就不重发。改动后从下一条消息起生效，经上下文更新通知送达，不改动已有的提示前缀。
- 最多下发 32 KB，超出时在行尾截断并提示模型读原文件。
- 链接只在指向项目内时跟随。文件存在但读不出来（例如不是 UTF-8）时沿用上一次的内容。
- 只读项目根目录，不找上级目录、子目录和用户主目录，也不展开 `@文件` 引用。

**协作主控的分工策略（2026-12-15 已实现）**

- 协作主控默认自己执行，符合执行 Agent 可用模型的标签或说明的工作除外，这些工作须派出（2026-12-23）。协作直聊与中控派来的主控共用分工指令与 `run_worker` 的工具说明。名单为空时，除用户明确要求外，先考虑当前线程的直接调用和批量调用。仅因文件多、步骤多或操作可以并行就派发，会增加重复阅读和交接开销。
- 主控直接调用 `run_worker`，核心负责排队、权限和取消。每个执行 Agent 在自己所属的线程申请工具许可。
- 协作主控与执行 Agent 共用验算和交付提示。可确定的计算优先由获准的程序完成并交叉核对。指定输出格式时，交付前由模型检查键名、方向、类型与证据。此处只修改角色提示，不增加交付验证接口、拦截或强制重试。
- 只有子任务需要相对独立的判断、边界和交付结果清楚，且预期收益值得另开上下文时才派发。拿不准时先做一次能缩小范围的调查。主控按依赖安排工作，独立只读调查可并行，修改型执行 Agent 沿用同项目排队规则。派发倾向和并发上限分别处理。
- 交接时在 `run_worker.task` 写清目标、已有线索、工作范围、约束原话和完成标准。中控路径沿用需求原话与约束清单。直接对话补充本轮最近一条已接收的用户正文节选，排除附件、隐藏上下文和以往对话。执行 Agent 先交付结论、来源位置、关联键与数值、未解决事项。主控按关联键合并，有冲突、缺项或过期风险时局部核对来源。新发现影响后续步骤时调整计划，涉及扩大授权范围时先征求用户决定。

**按风险分工和清单核对（2026-12-15）**

- 跨文件追踪多条可独立判断的关联链，错配会影响后续写入位置或关键结论时，主控优先拆出边界清楚的只读核对，保留一部分自行验证。固定规则能可靠批量处理时优先在当前线程完成。写入前从业务键反查目标文件和关键值。
- 主控可按任务在 `run_worker` 中提供 `expectedKeys`，列出这一份任务预期覆盖的稳定编号，1 至 16 个不同的非空字符串，各限 80 个字符，不含首尾空白或控制字符。不传时沿用自由文本报告。核心给执行 Agent 附加该清单和格式要求。报告正文最后一行用 `FILO_COVERAGE [["编号","实际关联键","读取路径"]]` 标记逐项依据。关联键同样限 80 个字符。标记行最多 32 条、16 KiB。只能引用本次实际读取的来源，找不到时保留缺项。
- 核心只解析标记行。按编号比对缺失、重复、多余项，并核对本轮多个报告的编号与关联键是否重复。来源按该执行 Agent 成功的 `read` 路径原样比对。无清单、格式损坏、来源无记录时不推测正文。检查不会按报告给出的路径另读文件，也无法证明文件内容或结论正确。主控负责核对自己的部分、冲突和过期证据。
- 异常提示连同本轮报告引用计入原有回执预算。同步与异步共用核对逻辑。提示不改变工具成功状态、原始报告或回合结算。清单随主控回合的报告引用一起失效。

**异步只读分工（2026-12-15）**

- `run_worker` 默认同步。主控还有独立工作，或需要先处理先完成的结果时，可给只读调用加 `background: true`。核心立即返回本轮任务编号 `wj_…`，表示已接受，可能仍在排队。修改任务指定异步会报错，不会启动或降级执行。
- `collect_worker({job?, action?, message?})` 的 `steer` 操作按编号调整本轮的只读任务，必须给出补充指令，仍需后续收取。主控收到插话时，等待中的收取操作返回尚未收取的编号，同步等待的只读分工转为同一回合可收取的任务。修改型分工仍保持同步。
- `collect_worker` 每次取一项。默认 `wait` 等最早完成的未收取任务，提供 `job` 时只等该项。`poll` 有结果就收取，没有就立即返回状态。`cancel` 必须有编号，撤回指定任务并等它退出，已经完成的则交付真实结果。收取串行进行，任务编号只消费一次。失败保留错误，成功保留本轮报告引用。
- 任务与报告按主控回合隔离。停止、断开、关闭、项目范围或批准模式变化时，撤回排队和运行中的异步任务、唤醒等待者并使旧编号失效。主控汇总前必须收取或撤回所有异步任务。正常结束仍有漏收时，核心将回报标为不完整并撤回剩余任务，只向界面和派发方结算一次。

**本轮执行报告（2026-12-15）**

- 正常完成且有最终正文的 `run_worker` 在回执里附核心生成的 `wr_…` 引用。两个入口都附上核心记录的本次文件变更，回执按 4,000 UTF-8 字节保守控制。超过预算时正文保留首尾，给出首个省略字符的位置和建议读取长度。需求记录不保存查回权限。模型输出截断、过滤、无最终正文或执行失败仍返回错误，不发引用。
- `read_worker_report({ref, offset?, limit?})` 是主控顶层只读宿主工具。位置和长度按 Unicode 码点计，起点默认 0，长度为 1 至 960，默认 960。有后文则给出 `nextOffset`。只读指定执行线程的最终助手正文，不返回推理、工具记录、隐藏上下文或其他条目。报告内容按历史资料处理，不能扩大授权。
- 核心仅接受当前项目、当前主控、当前 `turn/started` 至 `turn/settled` 之间派发成功的引用。禁止指定会话路径或任意条目。取消、断开、重开、项目范围或批准模式变化使旧引用失效，迟到的结果不能恢复权限。读取失败时返回工具错误。调用及已返回的片段照常留在主控历史中，重新打开历史不会恢复查回权限。

### 中控会话标题

桌面为无显式标题的新中控会话设置 `autoTitle: true`。先显示首行的前 60 个字符。核心在第一次 `turn/started` 后通过 `model/complete` 请求中控模型，只用去掉技能、MCP 标记和末尾附件引用的用户正文，最多 600 个字符。跳过纯附件、转交、已有会话和分支。

请求不带工具和历史，不阻塞主回合。只接受正常结束的非空文本，取首行至多 48 个字符。确认卡仍在等待时先更新界面，等线程空闲后再用 `thread/rename` 保存。标题不插入消息。手动改名、关闭、归档或中断后忽略迟到的结果。超时或失败时保留原名。

此后每次回合结束或项目回报送达，核心在以下情况重新请求标题：派出过新需求，或用户消息至少两条且达到上次命名时的两倍。上一个标题仍在生成或保存时，等它完成再判断。输入包含当前标题、需求总数、最近 8 条派发需求的项目和标题、首条及最近 7 条用户消息，每项截短。项目回报和对回报的回复不算用户消息。模型认为当前标题仍合适时原样返回。`autoTitle` 和上次命名的计数随线程元数据保存，手动改名后清除，不再自动更新。没有 `autoTitle` 的旧中控对话，如果名字仍等于首条用户消息首行的前 60 个字符，说明没有命名过，下一次回合结束时开启自动更新。其他名字视为用户自己取的，保持不变（2026-12-22）。

标题以派出的需求为准：一个需求写做什么和对象，几个同主题的写主题，互不相关的写最近的主要一件加「等 N 项」。没有需求时写讨论主题，只有问候时写「新对话」。中文标题末尾「等 N 项」的数字由核心按本对话发起过的需求数改写。

## 上下文片段

`turn/start` 的 `context`：

```jsonc
{ "sections": { "role": "……", "project-map": "……", "workspace-projects": "……", "date": "今天是 2026-12-09。" },
  "hidden": "……" }   // 可选：附在这次用户输入后、界面不显示的说明，如附件归属、指定的技能
```

- agent 把 `sections` 放进发给模型的系统指令，放在自己的基础提示之后，各段顺序固定。默认提示把稳定的宿主工具说明和角色放在工作目录、项目内容之前。filo-agent 写成会话里的分段 `system` 消息，沿用前缀冻结和变更通知，见 `rust-agent.md`。
- **只在内容变化时才算变化**：同一个 id 的文字没变，agent 不得改动已经发给模型的前缀，保证提示缓存继续有效。缺少的 id 表示删掉那一段。
- 各角色的片段由 app 生成：

| 片段 | 给谁 | 现在 |
|---|---|---|
| `role` | 各角色的提示词。联网工具状态按声明情况在隐藏消息里给出 | `*-system-prompt.md`：中控、聊天、生成项目说明由 Rust 用 `--system-prompt` 整个替换 pi 的基础提示（对应 `basePrompt: "none"`）；项目主控、执行 agent 用 `--append-system-prompt` 追加 |
| `project-map` | 项目主控、执行 agent（不含最近任务）、动手会话；只在线程开始时和每次压缩后生成，期间不刷新 | `project-map.js` 的 `buildMap` |
| `requirement-brief` | 项目主控、执行 agent：需求的用户原话（总长不超过 2k token，超出时保留第一条和最近几条）和约束清单 | 新增 |
| `active-constraints` | 中控：近期需求的编号、项目、标题和状态，以及进行中的约束清单，总量有上限 | 新增 |
| `workspace-projects` | 中控 | `hub.js` 的 `indexSection` |
| `windows-file-inspection` | Windows 上非「完全访问」的会话 | `approval.js` |
| `browser-use` | 带 Filo 浏览器工具的线程：按用途分工的浏览器使用规则（本地开发页面和公开网站用 Filo 浏览器，依赖已登录状态的任务先用连接器或命令行工具，用户点名的优先），照 Codex 应用的浏览器插件（[2026-12-14 的决定](../decisions.md)） | 新增，`core.js` 的 `BROWSER_GUIDANCE` |

`hidden` 取代现在中控扩展在 `before_agent_start` 里追加的隐藏消息（附件归属、指定技能和 MCP）和只读规划模式的提示，也用来告知工具可用性的变化。

### 项目长期记忆

按 [2026-12-14 的决定](../decisions.md)，项目记忆分两层。核心继续通过 `project-map` 提供 `.filo/context.md` 里的常用事实、项目约定和重要约束，沿用各角色的可见范围和刷新时机。详细决策、历史经验和专题知识留在项目内的其他 Markdown 文档中，按任务需要读取，不把所有正文拼进 `project-map`。

在本地项目中，核心先放约定和注意事项，再从 `.filo/memory/` 列出顶层 Markdown 专题路径，按文件名排序。只列普通文件，跳过链接、隐藏文件、异常文件名和子目录。路径列表约 500 字符，超出时给出目录入口，整张地图最多 3,500 字符。其他目录已有的说明文档可以直接在 `.filo/context.md` 里引用。专题正文仍需通过有权限的文件工具读取。执行 Agent 的地图不附最近任务。

项目主控用 `update_project_map` 更新常驻内容。维护专题正文时沿用正常的文件写入工具和项目权限。压缩不会自动创建文件或把对话内容提升为跨会话记忆。沿用现有协议字段和刷新时机。

### 会话压缩时保留的信息

按[本轮优化决定](../decisions.md#2026-12-14-本轮优化项目记忆和会话压缩)，项目文档保存跨会话知识，当前任务的约束、决策和进度随会话分支保留。压缩不会自动把临时要求写入项目文档。

对有需求记录的任务，沿用核心提供的用户原话和约束。直接对话没有需求记录时，Agent 按当前分支中的用户消息保留要求。模型可以在同一次摘要请求中提名补充材料，Agent 只接受本次候选中的编号并查回原文。项目回报、工具输出和模型建议不能当作用户确认。具体规则见 [Rust 上下文管理](rust-agent.md#上下文管理)。

### 工具结果与完整记录

同一条助手消息中成功读取不同文本文件时，模型历史里的读取结果可带来源标识。标识取自对应调用的请求路径，单次读取、图片和错误不加。事件、会话日志、`thread/read` 和 `session_history` 保留原记录，标识不参与内容去重。

工具执行、许可、完成事件和原始会话记录保持既有语义。模型看到的重复结果可缩短为引用，每次调用仍有独立配对的结果。仅在本次可见历史中有完全一致的正文时可引用。分支切换、恢复、剪裁和摘要后重新核对，不能引用旧分支或已被移除的正文。内置 `read` 可选 `forceFull: true` 要求正常返回本次读取内容，保留现有单次读取上限。`session_history` 继续提供原始条目。

### 简短追问的上下文选择

用户只说「继续」等省略了任务对象的话时，结合上一条相关的 AI 回复或当前任务的最新进度选择材料。项目会话可参考本线程的步骤，派发的需求应区分初次任务与各次追加。中控还要考虑已送达当前会话的对应项目回报，即使它通过 `thread/append` 记为用户消息。不能只看整个项目最近更新的任务。

独立上下文选择器和简短追问的主动检索暂缓，保留上述设计。选材时保留真实用户输入及原有约束，沿用现有的需求确认和工具许可流程。项目回报和 AI 建议只提供线索。进度如何传递另行确定。

## 产品逻辑的去向

| 旧版（pi 扩展，`src-tauri/desktop/`，已删除） | 现在（核心，`core/`） |
|---|---|
| `approval.js`、`scope.js`、`windows-scope.js`：批准模式、项目外修改、只读命令识别 | 工具许可的处理函数，`core/permissions.js`。只读命令识别已重写，见[只读命令的判定](#只读命令的判定) |
| `file-locks.js` | 工具许可：`write` 类先拿锁，`read` 类返回 `annotate` |
| `file-changes.js` | 工具许可放行前记原内容，`tool/completed` 后计算增删行 |
| `hub.js`、`lead.js`、`pins.js` | 宿主工具 + 上下文片段 + `hidden` |
| `project-map.js` | app 生成 `project-map` 片段；`update_project_map` 是宿主工具 |
| `chat-guard.js` | `tools: []` + 工具许可兜底 |
| `web-search.js` | 新版桌面改由模型代理提供原生搜索，旧 Exa 设置不再生效 |
| `browser.js`、`computer-use.js` | 仍是 MCP；由核心在 `thread/start` 的 `mcpServers` 里传入。标签页和窗口的归属从「pi 进程」改成「线程」：`FILO_BROWSER_OWNER` 等取 `threadId`，所以每个用到它们的线程各起一个外壳进程（`browser-control.md`）。浏览器 MCP 增加链接地址、截断计数和按角色、名称、文字定位并自动等待的动作；Cua 适配层增加批量动作、操作后返回变化和按角色、名称定位的动作（`docs/decisions.md`，2026-12-10） |
| `providers.js`、`account.js`、`quota.js` | 供应商配置、登录、额度查询归 Rust 宿主；agent 经模型代理用模型 |
| `desktop-actions.js` 里的命令（分支、上下文长度等） | 对应的协议命令 |

`src-tauri/desktop/` 和 pi 运行时已于 2026-12-23 删除，agent 不需要任何扩展。界面和核心各自要用的文件留在各自目录：`app/src/lib/pins.js`、`core/project-map-format.js`、`core/note-system-prompt.md`、`app/src-tauri/src/browser/tools.json`。

## 数据与配置

模型、ChatGPT 与远程 MCP 的授权凭据由宿主管理。macOS 在本机应用数据目录的 `credentials/` 下按用途和引用明文保存，目录权限 0700、文件权限 0600。Windows 用当前用户的 DPAPI 加密，密文按应用保存在本机数据目录的 `credentials/`，每条凭据与用途、引用编号绑定。Windows 禁止明文回退，转移到其他用户或设备后可能需要再次授权。

用户确认退出 ChatGPT 后，宿主移除该账号和引用它的模型偏好，并清理本机凭据。保存设置失败时恢复原连接。服务端撤销结果不确定时给出提示。旧设置里凭据引用已清空的退出记录在启动时清理。仍有引用但需重新授权的账号保留。界面按最新账号列表过滤模型目录，历史会话保留。

| 数据 | 归谁 | 位置 |
|---|---|---|
| 会话 | agent | `initialize` 的 `sessionsDir`。filo-agent 沿用 pi 的 JSONL v3 格式和 pi 的会话目录，新旧版本、pi 命令行都能读（`rust-agent.md`） |
| agent 的索引等 | agent | `initialize` 的 `dataDir` |
| 需求记录、线程元数据、编排设置 | 核心 | app 数据目录下的 `core/`（见「核心进程」） |
| 密钥、供应商、工作区登记 | Rust 宿主 | 现有的 app 配置；密钥不再写进 `~/.pi/agent/auth.json` |
| 只影响显示的偏好 | 界面 | localStorage |

- 核心通过 `thread/list`、`thread/read`、`thread/search`、`thread/usage` 读会话，Rust 不再解析会话文件。app 自己的元数据按 `sessionRef` 关联。
- `dataDir` 默认是 app 数据目录下的 `agent/`，和 `core/` 放在一起。
- agent 的模型请求全部发到 app 的模型代理（`expansion-plan.md` 第 7 节）；agent 看不到真实密钥。
- 技能与 MCP：app 负责发现（现在 Rust `capabilities.rs` 已经在做），通过 `thread/start` 的 `skills`、`mcpServers` 传给 agent。

## 并发与上限

不再限制 agent 总数。限制的是下面这些：

| 限制 | 默认 | 在哪执行 | 说明 |
|---|---|---|---|
| **每个供应商同时请求模型的数量** | 7，后台按来源配置；本地模型（llama.cpp、Ollama 等）默认 1 | 模型代理 | 等于「同一供应商最多 7 个 agent 同时在和模型说话」。按请求计而不是按线程计：等工具、等用户、等执行 agent 的线程不占名额，所以项目主控和执行 agent 之间不会互相卡死，不再需要「项目主控不能占满名额」这条规则。供应商返回限速（429）时，代理按 `retry-after` 暂停这个供应商的队列 |
| **同时运行的命令** | CPU 核数的一半，至少 2 | 工具许可（`exec` 类） | 构建、测试、开发服务器是真实子进程，真正消耗本机资源。放行前占一个名额，`tool/completed` 后释放；排队时卡片显示「等待命令名额」 |
| 每条需求的执行 agent | 1～6，沿用现有设置 | 核心（编排） | 同步和异步共用上限，任务退出后释放名额，等待收取的已完成结果不占名额 |
| 同一项目的修改型执行 agent | 1 | 核心（编排） | 正确性 |
| 文件锁 | — | 工具许可 | 正确性，规则同 `dispatcher.md` 第 8 节 |
| 同时进行的需求（项目主控） | 不限，后台可设上限 | 核心（编排） | 只是体验问题：需求太多时提问和批准会挤在一起 |

前台会话（中控、动手会话、聊天）不设上限：空闲的线程只占一点内存，在跑的受供应商名额约束。

需求、本机命令和供应商请求三类上限由后台管理，桌面设置和搜索不提供调整入口，原有配置继续生效。单次任务的子 Agent 并发上限仍可在「分工与派发」中调整。

宿主按服务来源（协议、主机、端口）保存供应商请求上限。同来源的模型、路径和账号共用名额。可设 1～1024，默认本机回环地址 1、其他地址 7。调整后当前流继续，等待中的请求按新上限放行。

宿主在后台保存 `requirementLimit` 和 `commandLimit`，随派发配置交给核心。缺省或 0 分别表示需求不限、命令自动。提高上限立即放行等待项，降低上限时已运行的工作继续。需求按确认顺序分配主控名额，等待批准或回答仍占用，当前轮完成或停止才归还。追加轮次先等前一轮结束，再按确认顺序和其他就绪需求一起竞争名额。排队中可停止，重新启动后标记为中断。

## 核心进程

一个常驻的独立进程，放所有产品逻辑。界面怎么样都不影响它。

**形式**：用 Bun 写，和 pi 一样编译成单个可执行文件（`bun build --compile`），随 app 打包、签名。现有的编排逻辑（`dispatch.js`、`fileLocks.js`、批准判断、项目地图、中控和项目主控的工具）都是 JS，搬过来时去掉对 Vue `reactive` 的依赖即可，测试照旧用 `bun test` 跑。

**里面有什么**

| 模块 | 来源 |
|---|---|
| 线程表：每个线程的状态、条目、排队、待回答的请求 | 现在 `store.js` 里唯一的 `state`（66 个字段）中与会话有关的部分，改成按线程存 |
| 需求编排、名额、执行 agent 排队、自动派发 | `dispatch.js` |
| 工具许可：批准模式、项目外修改、文件锁、命令名额、改动统计 | `approval.js`、`scope.js`、`windows-scope.js`、`fileLocks.js`、`file-changes.js` |
| 宿主工具与上下文片段 | `hub.js`、`lead.js`、`pins.js`、`project-map.js`、`web-search.js` |
| 中控线程常驻、项目回报直接送达 | 取代 `queueReport`、`flushReports` |
| 项目说明的自动生成调度 | `projectNotes.js` |

**数据**：存在 app 数据目录下的 `core/` 里，用 JSON 文件，先写临时文件再改名：

| 文件 | 内容 | 现在 |
|---|---|---|
| `requirements.json` | 需求记录 | localStorage `pi.desktop.requirements` |
| `settings.json` | 编排相关的设置：各角色模型、批准模式、派发方式、执行 agent 上限、各模型的上下文长度、供应商并发、命令名额 | localStorage `pi.desktop.agentModels`、`pi.desktop.approval`、`pi.desktop.contextWindows`、`pi.desktop.preferences` 的相应部分 |
| `threads.json` | 线程的元数据：`threadId` ↔ `sessionRef`、未读、中控会话归属、未确认的想法 | localStorage `pi.desktop.unconfirmedIdeas` 等 |
| `projects.json` | 项目说明的尝试记录、忽略的文件夹 | localStorage `pi.desktop.projectNoteAttempts`、`pi.desktop.notedProjects`、`pi.desktop.dismissedFolders` |

只影响显示的偏好（主题、字号、语言、模型列表里隐藏的模型）仍留在界面的 localStorage。

**生命周期**

- Rust 宿主启动 app 时启动核心；核心启动并看管 agent 主机，发 `initialize` 和 `providers/set`。
- 核心崩溃：Rust 立即重启它；核心读回数据文件，运行中的需求按「中断」处理（和现在 app 重启时一样），会话都还在。
- 菜单「退出」：Rust 通知核心收尾（中止回合、让 agent 主机保存会话），等它退出后再结束 app。

## 界面协议（界面 ↔ 核心）

会话与编排消息经 Rust 转发给核心，使用 JSON-RPC。文件选择和系统授权等本机操作由 Rust 宿主处理。

| 方向 | 内容 |
|---|---|
| 界面 → 核心 | `ui/subscribe` → 当前快照：线程列表摘要、需求、待回答的请求和卡片、设置。之后核心推送增量事件 |
| | `ui/thread/open { threadId }` → 这个线程的完整条目与 `opened`；之后推送它的事件。 `opened: false` 表示 Agent 当前未打开该线程，有已保存会话时，下一次发送前需要先恢复。切走时 `ui/thread/close`，线程本身照常运行 |
| | `ui/thread/start { threadId, name, role, projectId?, autoTitle? }` 新建普通对话（`chat`）、项目动手会话（`act`）或中控对话（`hub`）。项目动手会话需要已登记的 `projectId`。`ui/thread/resume { threadId }` 按保存的身份继续会话。工作区内的直接子目录改名后，宿主核对目录身份，核心按项目 ID 更新运行目录并在恢复时提供 cwd，历史日志保留初始路径。界面不能借此改写目录。 |
| | `ui/thread/fork { threadId, itemId, newThreadId, name? }` 从选中的回答建立新会话。`ui/thread/edit` 参数相同，从所选问题之前建立新会话，并在 `draft` 返回原问题的输入项。两者返回打开的线程及会话引用 |
| | `ui/turn/retry { threadId, itemId }` 在同一会话重试最后一条失败回答，返回新回合编号。`ui/thread/handoff { threadId, itemId, newThreadId? }` 把一条回答交给中控去做。中控对话里省略 `newThreadId`，在当前对话生成需求卡。旧的普通对话要传，另开一个中控对话。会话打开后发送失败会返回草稿和错误，供界面恢复 |
| | `ui/session/usage` 透传 `thread/usage`。桌面命令 `token_activity` 请求 `{ since: null, includeActivity: true }`，仅向首页及设置返回日期与用量映射 |
| | `ui/thread/usage { threadId }` 为原版上下文面板提供已打开线程的累计用量 `tokens`、缓存统计 `cache`、消息计数和 `composition` 分类估算。已保存但未打开的线程在 `ui/thread/open` 的 `savedUsage` 提供相同的显示字段。`contextUsage` 给出 Agent 估算的当前输入和实际窗口。线程未打开，或正在执行手动命令、换模型、压缩、搬迁时返回 `null`。一轮进行中返回 Agent 的快照：界面在模型回复或工具调用完成时刷新，最多每 3 秒一次，回合结束后再刷新一次（2026-12-14） |
| | `ui/thread/compact { threadId }` 接受空闲、可继续的对话、动手或中控会话。已关闭的会话先恢复。返回 `{ threadId }` 表示操作已接受，实际结果走事件 |
| | `ui/sidebar/search { query }` 从普通列表搜索标题和正文，返回 `[{thread,matchedText}]`。归档的项目、单条归档会话和正在移除的记录留在归档操作的范围内 |
| | `ui/capability/list { threadId? }` 返回 `sources`、`user`、`projects` 和可选的 `thread`，供原版技能设置与 `/` 菜单使用。每份目录包含 `skills`、`prompts` 与 `mcp`。`thread` 返回线程当前采用的目录。MCP 行提供名称、描述、范围、传输类型、配置状态、服务器级 `exposure` 和可选的 `oauthAvailable`。项目会话还能读取最近的 `connection` 与 `toolCount` |
| | `ui/capability/reconnect { threadId, server }` 重新连接空闲项目会话中的启用服务，返回 `{ name, connection, toolCount }` |
| | `ui/shell/run { threadId, command, excludeFromContext? }` 接受用户提交的命令后返回编号。等待和运行时，`ui/thread/open` 的 `shell` 提供命令状态及当前输出。界面用 `ui/shell/abort { threadId }` 撤回等待中的命令或停止正在执行的命令 |
| | `ui/requirement/reply { threadId, itemId, input }` 回复中控里的一条项目回报，`{ threadId, itemId, suggestion }` 采纳该回报的第几条建议（从 0 开始），`{ threadId, requirementId, input }` 补充运行中的需求。返回更新后的需求（2026-12-22） |
| | `ui/requirement/start { requestId, requirement?, projectId?, workerLimit?, asNew? }` 确认待派发的需求，可提交编辑后的正文、已登记的项目和执行名额。追加卡仅允许编辑正文，`asNew: true` 把正文交回中控重新提案。 `ui/requirement/dismiss { requestId }` 撤回卡片。 `ui/requirement/stop { requirementId }` 中止已派出的需求。 `ui/requirement/retry { requirementId }` 重试最新一轮，仅限该轮失败、停止或中断。沿用原话、标题和发起它的中控，附件从中控原消息重读，读不到且主控会话不存在时拒绝（2026-12-22） |
| | 操作：新建或打开会话、发消息、中止、回答请求（批准、提问、中控卡片）、开始或停止需求、追问、改设置……一项操作一个方法 |
| 核心 → 界面 | 线程事件（原样带上 Filo agent 协议的事件和 `threadId`）、需求更新、请求增减、设置变化、提示（toast） |
| | `ui/thread/updated`、`ui/thread/open` 和 `ui/subscribe` 的线程信息包含手动压缩标记 `compacting`、当前压缩模式 `compactionMode` 和重试进度 `retry: { turnId, attempt, delayMs } | null`。这些运行状态在重新订阅时恢复，不写入会话。重试结束、回合终止和 Agent 退出后清除重试提示。上下文占比达到 50% 且可压缩时，原版状态栏提供手动入口。手动压缩结束后核心清除忙碌状态，并推送 `ui/thread/compacted { threadId, compacted, error? }`。`compacted: false` 且没有 `error` 表示当前没有可压缩的较早历史 |
| | `ui/requirement/auto-dispatched { requirementId, hubThreadId, projectName, title, followUp }` 通知本次自动派发已经落盘，供界面显示原版的自动交接提示 |
| | `ui/shell/updated { threadId, shell, item?, error? }` 更新命令状态。执行完成时 `shell` 为 null，并附带已保存的会话条目。发给界面的 `shell/output` 带 `shellId`、`chunk` 和 `outputEnd`。快照的 `shell.id` 和 `outputEnd` 与增量对应，按累计 UTF-16 码元数合并。快照保留最近的 51200 个码元 |
| | `ui/capability/updated { threadId }` 表示线程已采用新的 MCP 目录或完成重连，界面可重读目录 |
| | `turn/settled` 和 `thread/exited` 可带 `fileSummaries: [{ itemId, files }]`。在打开线程的快照里，摘要直接放在对应助手条目的 `fileChanges`。每个文件为 `{ path, add, del }`，计数未知时为 `null`。空列表清除前一次关联到该条目的摘要 |

- 核心向界面转发 `tool/started`、`tool/progress`、`tool/completed` 时补充 `itemId`，与发起调用的条目对应。拒绝执行时可以直接收到完成事件。实际开始过的调用在完成时带 `durationMs`。
- 命令的 `partial.text` 是增量，核心补充 `outputEnd` 表示累计 UTF-16 代码单元数。`ui/thread/open` 中的运行条目保留 `running`、`input`、`outputEnd` 和最后 51,200 个代码单元的 `output`，界面按位置合并。执行结束后以 `result` 和 `isError` 为准。临时输出和计时不写入会话日志。
- `ui/thread/open` 成功返回的 `unread: false` 清除对应会话的未读标记。该线程有更新的事件时保留新状态。已读、是否中断和是否需要恢复分别取自 `unread`、`status` 和 `opened`。
- `ui/core/status` 进入 `restarting` 后，旧批准卡、提问、需求草案和运行队列失效。进入 `started` 后重新订阅，优先保留订阅期间收到的新事件，包括 `ui/agent/status`。连续四次订阅失败，界面提供原地重新连接。
- Agent 进程或单个线程意外退出，核心清理对应请求和授权。中断的会话通过 `ui/thread/updated` 返回 `status: "interrupted"` 和 `opened: false`。若有排队内容，同一条更新可附带一次 `interruptedQueue: { steering, followUp }`，结构沿用 `queue/updated`。正在查看的线程即使没有文件变化也收到 `thread/exited`。

- 已确认需求在 `requirements.json` 落盘后才启动线程。同一项目的修改型执行 Agent 共用一个名额，取消中的线程退出后才释放名额。项目主控结束后，核心把回报送到发起该轮的中控线程：用 `thread/append` 记成一条「项目回报」用户消息，不启动中控模型，界面把它当作这一轮的回复直接显示；回报消息只含主控的汇总，修改的文件存在需求记录里，由界面显示在回报卡片和需求详情中。中控线程正在运行、执行命令或处理消息操作时，等它结束再记。中控在用户下一次发言时随历史读到回报（2026-12-14）。即使投递没有被 Agent 确认，需求记录也保留回报内容。
- 项目主控在结果后按顺序列出有依据的下一步建议，首项说明优先理由。用户限定输出格式时遵循该格式。建议随原汇总一次送达，不触发额外的中控回合或派发。
- 核心从完成的回报末尾解析「下一步建议」列表，至多三条，存为该轮的 `nextSteps: [{ title, text }]`。解析不出时省略。
- `ui/requirement/reply` 带 `itemId` 时，目标由核心从对应的回报读取，宿主忽略同时传入的需求编号。运行中的一轮还没有回报，卡片上的「补充」改传 `requirementId`，核心确认该需求属于当前中控对话。此时不附回报摘录，「回复需求」消息也没有引用行，其余规则与普通回复相同。项目主控启动超过 5 秒仍未就绪时报错，由用户重试，不改为追加。普通回复遇到运行中的主控时插话，该轮恰好结束则改为追加。采纳建议一律追加，在 `followUps` 条目的 `source: { itemId, suggestion }` 中记下来源。同一条建议不能重复采纳，除非那一轮失败、停止或中断。主控收到的正文前附一行回报摘录，`requirement` 只存用户原话。
- 回复送达后，核心用 `thread/append` 在中控记一条「回复需求」用户消息，与回报共用投递顺序，中控忙时等它空闲。图片标记 `displayOnly`。这类消息不能再作为中控提案的用户原话。
- 每一轮有自己的标题，存在 `followUps` 条目的 `title`，回报抬头和项目地图使用本轮标题。追加时由中控模型给出，采纳建议时取建议标题，缺少时取原话中第一个至少四字的分句。标题超过 40 字时截断并加省略号。条目另存 `messageIds`，重试的条目带 `retry: true`（2026-12-22）。
- 每一轮记下它在中控对话里的位置 `anchorItemId`，即引出这一轮的用户消息编号。首次派发存在需求上，追加存在 `followUps` 条目上。由中控派发时取该回合的用户消息，直接回复回报时取随后写入的「回复需求」消息，重试沿用上一次的位置。插话并入正在运行的一轮，该轮的位置改为这条插话消息，经中控转达的插话同样处理。插话来自另一个中控对话时位置不变。直接送达的插话，消息编号另记入需求的 `joinedItemIds`，保留最近 50 条（2026-12-22）。
- 主控回报先写结果，再写需要用户决定的事，最后写怎么验证。加载技能的附注、来源标记等过程信息不写进回报（2026-12-22）。
- 桌面侧栏顶部一行是 filo 标识（点击收起或展开对话列表）、搜索图标和新建对话图标，搜索也可用 ⌘K / Ctrl+K 打开。搜索是窗口中间的浮层，没有输入时列最近的对话，上下键选择、回车打开。「已归档」在主区域打开成一页，可以筛选、恢复和删除，点任意对话或按 Esc 离开（2026-12-25）。
- 侧栏底部在「设置」上方叠放其他对话的消息：等待批准、没做完、做完了，按这个顺序，悬停或聚焦时展开。普通命令和改文件可以直接批准，没做完的可以重试，其余点进去看。只列当前对话以外、3 天内、还没看过的，看过的记录存在本机。侧栏收起时，待批准的请求改在输入框上方显示（2026-12-25）。
- `ui/requirement/updated` 与订阅快照按轮返回 `phase`。从分析 `plan` 开始，项目主控首次写文件、运行命令、推进计划或派发子任务后进入执行 `exec`，本轮执行线程全部返回后进入验收 `review`。追加轮次有独立阶段，执行线程的 `followUpId` 指明所属轮次。排队的追加不会把当前进度挤掉。
- `lastEventAt` 和 `activity` 只保留在运行内存中。动作摘要可带工具名、文件路径、命令程序名或执行任务类型，省略正文和命令参数。等待确认、文件或命令名额时先展示等待原因。其他运行中的需求超过三分钟无新动作时提示经过的分钟数。
- 未打开的普通会话通过 `ui/thread/updated` 广播运行和完成状态。界面在运行转为未读完成或失败时发送一次通知，省略正文。主控与执行线程共用需求汇报通知。
- 确认卡沿用旧客户端的技能与 MCP 名称选择。首次派发和追加时，`ui/requirement/start` 可携带 `skills` 和 `mcp`，创建项目时 `preview_requirement_create` 可携带 `pins: { skills, mcp }`。每类至多 10 个不重复的名称。省略时沿用原提案，空数组表示用户清除了选择。核心按最终项目的目录检查可用性，工具许可保持独立。
- 核心按登记目录校验 `projectId`，执行名额须为 1～6 的整数。省略选填字段时，正文和项目沿用提案，执行名额沿用核心配置。修改后仍保留触发原提案的用户消息。
- 宿主保存 `hubDispatch` 并随运行配置给核心，可选 `confirm`（每次确认）和 `auto`（自动派发）。原有预览配置缺省沿用每次确认。切换模式后，新提案按新设置处理，已出卡的提案继续等待用户确认。
- 自动模式下，核心核对登记项目和附件后派出把握高的新需求。原项目仍可用且没有附件警告时，补充交回原主控。找不到项目、把握不足、附件缺失、拟修改附件属于其他项目或附件与原话不符时，继续显示确认卡。用户选择「作为新需求」后，下一张新需求卡需重新确认。自动派发沿用需求落盘、项目范围和工具许可流程。
- 新项目提案把工作区根目录、建议名称和说明带在 `draft.newProject` 中。用户可以改用已登记的项目，也可以经 `preview_requirement_create` 确认创建。宿主向核心保留这一张卡的确认，核对当前工作区，创建且登记目录，再把同一条确认交回核心派发。重复确认、目录重名或工作区已切换都会被拒绝。目录已经创建而后续派发中断时，保留目录和已完成的登记，从实际状态继续。
- 追加卡的 `draft.target` 指向原需求。确认后，核心在同一条需求记录按条目编号去重累加用户原话，沿用原项目和并发上限。每条追加有单独的 `followUps` 进度和回报；初次派活的结果保存在 `initialResult`。界面重订阅后按中控线程和确认时间恢复各卡。
- 同一需求的追加按确认顺序等待当前主控回合结束，之后从原主控会话继续。每轮主控和它派出的执行 Agent 都收到该轮对应的原话和约束。进程中断时，未完成的追加标记为中断，等待用户决定是否再发。
- 中控在对话中区分独立新工作、调整当前需求、明确追加下一步、进度查询和停止。目标不明确先用 `ask_user`。用 `requirement_status` 按登记项目或需求编号查询，活动任务优先，最多 32 条。用 `stop_requirement` 停止整个需求时须引用当前用户消息，并由用户确认具体项目和需求。跳过或取消均保持原状。
- `steer_requirement` 通过原有派发校验和确认流程。插话卡携带 `draft.steer`、`target` 和 `round`，同一轮不增加追加记录或回报。调整后的项目主控通过 `update_plan.changeSummary` 发布关键变化，随进度卡和中控下次输入可见。最终回报按中控顺序投递，不在等待中控空闲时占用需求状态锁。
- 需求运行期间直接在主控输入，界面用 `ui/turn/start` 携带 `managed`（首次需求编号或当前追加编号）。普通发送默认插话，停止仍用 `ui/requirement/stop`。停止时最后可见的队列可供手动取回，不自动重发。需求结束后的直接对话沿用原会话和项目主控模型，带 `direct` 标记，不再回报中控。中控之后追加时先等当前私聊回合结束，再恢复原需求。
- 普通对话在应用自己的聊天目录运行，不加载文件或命令工具。动手会话的工作目录由核心按登记的项目确定，继续会话时也会校验。取消登记后，已经发出的回合可以结束，后续操作须重新确认项目可用。
- 消息操作使用会话和消息的原始编号。编辑得到的文本和附件作为新分支的草稿。仅在中控把开头的技能与 MCP 指定项恢复为独立标签。聊天的内嵌文本文件沿用发送时的文件名与内容，路径型附件按原工作目录解析。聊天回答转交后打开独立的中控会话，交接内容供中控理解选中的回答，首次需求仍须用户确认。发送交接失败时，界面可用返回的输入恢复该中控的草稿。
- 兼容 API 供应商由宿主独立保存。`preview_settings_get` 和设置操作的响应返回 `providers`、`activeProviderId`，每条配置有稳定的 `id`、编辑用的 `revision`、`hasKey` 及模型目录。`preview_provider_save` 的 `config.create: true` 新增一条，`expectedId` 与 `expectedRevision` 指定编辑版本。`preview_provider_select { id }` 选择默认兼容 API 供应商，`preview_provider_test_model { id, modelId }` 按所选供应商测试，`preview_provider_remove { id, expectedRevision? }` 删除指定条目。响应的 `provider` 继续服务已有预览窗口。
- `preview_provider_models { service }` 返回一个内置供应商当前的模型：`{ npm, models, served }`。`models` 取自公开目录 models.dev，宿主下载后在内存里保留 10 分钟。每个模型的 `levels` 是目录列出的思考等级，没有时为 `null`；`always` 表示目录没有给出关闭思考的办法。`served` 是服务自己公开的模型编号，只有 OpenCode Zen、OpenCode Go、OpenRouter、Vercel AI Gateway、Hugging Face、NVIDIA 有，其他为 `null`。请求地址写死在宿主里，不带密钥、账号和用户填写的地址。界面添加内置供应商时自动调用，已保存的由用户点「更新模型列表」调用，结果并入表单，保存后才写入设置。合并时保留用户的开关、名称和手动添加的模型，只加入能调用工具、输出文字、未停用且 Filo 有对应接口格式的模型，`served` 中没有的内置或目录模型才移除。已有模型的思考等级随目录更新。启动后和保存供应商后，界面自动读取一次，用 `preview_provider_levels { id, models: [{ id, levels, always }] }` 只写入变化的等级，不改模型清单和修订号（2026-12-24）。取不到时沿用内置列表（2026-12-23）。
- `preview_role_model_save { role, projectId?, selection: { model?, thinking? } }` 保存一个角色的模型与思考等级。`role` 为 `hub`、`lead` 或 `worker`，模型为 `{ provider, id }`。角色配置中的空模型表示跟随会话，空等级表示跟随会话等级。带项目编号时可以设置或清除 `lead`、`worker` 的模型覆盖，沿用对应角色的等级。设置响应和 `preview_settings_get` 返回 `modelPreferences`，其中 `projects` 用登记项目 ID 作键。未提交过角色设置的预览数据沿用原供应商内的默认模型。设置页的项目详情不再提供项目模型覆盖的入口（2026-12-14），接口保留，已有覆盖照常生效。
- `preview_worker_models_save { workers: [{ model: { provider, id }, thinking?, tags, note }] }` 整份保存执行 Agent 的可用模型，顺序即优先顺序。同一模型只出现一次，最多 8 个，`note` 最多 200 字，`tags` 为 `core/worker-tags.json` 中的编号或用户添加的标签名（1 至 20 个字，每个模型合计最多 16 个，2026-12-24），新加入的模型须当前可用。结果写入 `modelPreferences.workers`，所有项目共用。1224m 及以前保存的项目名单不再读取（2026-12-24）。名单第一个就是执行 Agent 的默认模型。默认模型依次取：单独保存的 `worker` 角色模型（项目的先于全局的）、名单的第一个。宿主读取旧设置或收到全局 `worker` 模型时，把它移到名单最前，`modelPreferences.worker` 只留名单为空时用的思考等级。界面在「执行 agent」一行多选模型，编码 agent 每家一行，模型在右侧的二级菜单里选。下方名单里直接选思考强度，编辑时贴标签、写说明（2026-12-24）。
- 宿主读取 1223e 至 1223g 保存的 `workTypes` 和 `work` 时转换成名单：没改过的预设类型变成标签，改过的和自定义的变成说明「名称：说明」，同一模型的几类工作合并成一项，思考等级取第一类的。没有配模型的类型不保留，项目自己的分工也不保留。已有 `workers` 时忽略旧字段（2026-12-23）。
- 主控的派发规则按名单是否为空二选一。为空时是「简单任务自己做」，不为空时列出各模型的名称、标签含义和用户说明，要求把符合的工作派出，用户明确要求主控自己做的除外。几个模型都符合时选更贴切的，分不出就选排在前面的。没有标签也没有说明的模型不列给主控，只能由用户点名。名单不为空时 `run_worker` 的 `model` 必填，填名单里的名称，`other` 表示用执行 Agent 的默认模型，即名单第一个。名单外的名称必须是用户本轮原话点名的模型，核心核对原话和模型目录后采用，不符时退回并说明原因。`update_plan` 的步骤可带 `model`，填法相同，核心在返回结果里提醒还没派出的步骤和没标模型的步骤，只提醒，不拒绝，步骤的 `model` 不保存。执行 Agent 的模型依次取单次点名、主控从名单选中的、项目的执行 Agent 模型、执行 Agent 角色模型，不可用时沿用兜底模型。需求的 `workers` 项附带 `picked`（选中的模型）、`named`、实际使用的 `model` 和 `fallback`，旧记录中的 `work`、`workName` 仍可显示。名单不为空而主控自己用编辑工具改了文件时，不拦截，首轮记录 `initialLeadModel`，追加轮记录 `leadModel`，供卡片显示。经终端命令的修改不计入（2026-12-23）。
- 核心用 Agent `model/list` 的能力选思考等级，优先用角色所选的受支持等级，然后使用来源会话的受支持等级。都不支持时取相近一档：先往高找，再往低找，都没有才用 `off`。总在思考的模型不提供 `off`，原来是 `off` 或没有选过的，取离 `medium` 最近的一档；编码 agent 的模型则由它的 CLI 决定（2026-12-24）。主控与执行 Agent 在各自派出时解析，按项目模型、角色模型和发起需求的中控会话依次选择。空闲中控和项目会话在保存成功后更新，忙碌的在当前回合结束后更新。项目会话按项目模型、项目主控角色模型选择，等级用项目主控角色的。显式指定的模型停用后保留原选择以便恢复。没有可用兜底时，发送返回模型不可用提示。
- 宿主用 `preview_fallback_model_save { model: { provider, id } | null }` 保存或清除全局兜底模型。设置返回 `modelPreferences.fallback`，选择仅接受当前启用的模型。兜底适用于中控、项目主控、执行 Agent 和项目说明生成。中控、主控和执行线程的快照包含实际的 `model`、`thinking`，有切换时附最近回合的 `modelFallback`。
- 模型菜单通过 `ui/model/list` 读取当前目录和各模型的 `thinkingLevels`。已建普通对话的输入栏调用 `ui/thread/model/set { threadId, model?, thinking? }`，项目会话调用时返回错误。至少传一项，模型按 `{ provider, id }` 确认。切换后沿用受支持的当前等级，否则取相近一档。修改只作用于所选会话，保存在线程元数据中，下一条消息会把准备使用的模型和思考等级写进会话日志。未选过模型的会话沿用角色默认值。
- 启动时打开新的中控对话，历史会话留在侧栏。没有登记项目时也能聊天。旧的普通对话与中控对话在同一个列表里，可以继续（2026-12-23）。桌面关闭按钮成功隐藏窗口后，宿主发送 `filo-preview-hidden`。界面从空闲历史返回草稿，保留未发输入、待答请求、运行任务和中断队列。最小化、失焦不触发此操作。同一窗口与核心重连时保留仍存在的选中会话或草稿。归档或删除当前会话后回到草稿。
- 侧栏按项目编号在本机记住折叠状态。新项目默认展开，在折叠的项目中新建动手会话时展开该项目。当前动手草稿、动手会话、项目主控或执行线程所属项目的名称加粗。
- 新建入口按聊天、中控、登记项目编号分别复用未发送草稿。正在创建会话或启动命令的草稿暂不复用，失败后原输入仍归原草稿。输入内容和附件读取计数按会话隔离，空白草稿留在当前窗口内存，不进入侧栏历史。阅读位置记为视野顶部的消息及其偏移，切换会话时同样还原，不受上方内容高度变化影响（2026-12-23）。进入指定分支或交接目标时直接打开目标。只有用户主动发送或回到底部时恢复滚动跟随，收到新条目时保留阅读位置。
- 普通新对话、中控输入栏和设置中的中控共用 `preview_role_model_save` 的模型与思考等级。按保存顺序应用成功返回的设置，失败保留原选择，保存期间暂停相关输入栏发送。空闲中控显示将要使用的选择，运行时按实际模型显示。项目会话的输入栏与设置中的项目主控共用：项目设了自己的模型时换模型写入该项目，否则写入角色；思考等级写入角色。保存期间暂停该项目会话发送。
- 普通对话取首次发送时已保存的中控偏好，第一次发送时通过 `ui/thread/start` 的可选 `modelPreference: { model?, thinking? }` 传入，至少包含一项；其他角色传入时返回错误。核心先核对模型目录和思考等级，再交给 Agent 建会话，避免选择失效时产生空会话。中控继续使用角色偏好，恢复和分支按各自原有的会话设置打开。
- 已结束的普通对话可以在重新打开前修改模型。正在执行、归档的会话和后台需求线程禁止在输入栏改模型。中控继续采用角色设置。模型或等级校验失败与落盘失败均返回错误，成功返回更新后的线程快照。
- `preview_context_window_save { model: { provider, id }, tokens: 整数或 null }` 由 Rust 宿主保存原版上下文档位，支持 30 万、40 万、50 万和 100 万 token，上限由模型目录决定。`null` 恢复自动。设置响应的 `contextWindows` 按供应商及模型编号索引，保存后由核心向 Agent 更新目录。
- Rust 宿主扫描个人 Pi、`.agents`、Codex、Claude Code 和可信项目的技能，保存 Codex 与 Claude Code 来源的开关。新应用直接传已去重的技能文件路径，优先顺序沿用旧版。启动时继承旧应用的来源开关与 Pi 已保存的项目信任。通过 `preview_set_linked_skill_source { id, enabled }` 修改新版设置。
- 动手会话接收对应的技能和提示模板目录，用户直接输入技能命令或模板名时展开后再开始回合。模板支持旧版的位置参数、引号、默认值和切片。动手会话的命令候选先排提示模板，再排技能。缺少模板描述时从正文首个非空行提取预览。宿主与核心统一处理 LF、CRLF、CR 三种换行和开头的 UTF-8 BOM。只有完整文件头会被剥离，纯文本模板保留缩进和末尾换行。宿主读取个人 Pi 和可信项目 `.pi` 的 `settings.json`，继承额外路径、资源选择规则与已安装的本地、npm 和 Git 包。默认 `prompts` 目录加载直接子文件，配置路径和包可加载嵌套文件。目录行仍使用已有的名称、路径、描述和范围字段。
- 仅个人配置中明确列出的 npm 包可以从常规全局目录补齐。优先使用 Pi 托管安装，缺失时才按配置识别 npm、Bun 或 pnpm。pnpm 11 读取当前安装链接指向的直接依赖。没有 v11 布局时检查旧目录 `global/5/node_modules`。按包名和版本验证，项目设置不能选用个人全局回退。发现资源时不执行配置里的包管理命令。个人配置可通过 `npmCommand` 静态指定全局安装目录。管理器、目录参数和环境变量的识别方式见 [Rust 方案](rust-agent.md)。
- 中控从提案引用的原用户消息提取 `/skill:` 和 `/mcp:`，模型补充的名字也需要能对应到原话。核心按当前目标项目检查可用性，缺少或关闭时保留确认卡。用户换项目后重新检查，首次派发与追加分别保留各自选择。项目主控和执行 Agent 收到相应技能与 MCP 指示，第一项已选技能正文沿用 Pi 的展开格式。
- 动手会话的 `/mcp`、`/mcp login [服务器名]`、`/mcp logout [服务器名]`、`/mcp reconnect [服务器名]` 是本地管理命令。界面通过 `ui/capability/list` 读取当前项目和线程目录，使用下文的授权接口。退出须确认，授权可取消。省略名称时优先选择唯一符合条件的服务器或唯一需要处理的服务器，否则展示选择列表。指定名称时不得回退到其他服务器。重连通过 `ui/capability/reconnect`，仅在明确重连时按需启动或恢复项目线程。命令本身不进入模型回合、插话或追问队列，核心也会拒绝误送的管理命令。中控的 `/mcp:名称` 继续由派发逻辑识别。
- 宿主合并个人及可信项目的 MCP 配置。项目同名定义覆盖个人定义，省略连接字段的条目可覆盖 `enabled`、`exposure`、`toolExposure`。界面用 `preview_set_mcp_preference { projectId?, server, preference: { enabled?, exposure? } }` 修改 Filo 中的个人或可信项目设置。`enabled` 与 `exposure` 至少传一项。同层的 Filo 设置优先，个人设置可由可信项目覆盖。空闲线程立即采用最新的服务器目录，运行中的线程在回合结束后更新。Agent 可连接 stdio 与 Streamable HTTP。宿主对个人和可信项目配置中的 stdio 环境变量、HTTP 请求头和 OAuth 客户端密钥统一进行一次变量展开。`$NAME` 和 `${NAME}` 读取环境变量，`$$` 和 `$!` 分别表示字面量美元符号和感叹号。变量不存在或为空时，仅依赖它的服务器不可用。界面只取得目录和状态，`issue: "missing_environment"` 表示缺少变量，不返回变量名或值。支持 OAuth 的服务器可能允许匿名连接。仅在连接或授权状态明确要求时提示需要授权。中控只处理所选名称，项目线程的调用继续由核心审批。
- 动手输入框通过 `preview_project_files { id }` 读取当前登记项目的文件引用候选。宿主返回相对路径，Git 项目使用忽略规则，其他项目沿用原版目录跳过规则。路径解析需仍位于所选项目目录。
- 新线程的会话引用可能先于第一条日志产生。第一条手动命令排队后撤回时，核心重启后仍能打开该空线程。下次继续使用同一线程编号，Agent 创建新的会话引用。已有日志继续从原引用恢复。
- 同一条用户消息对应的成功 `write` 和 `edit` 按文件路径合并，在最后一条助手消息显示摘要。核心实时使用许可快照计算的结果，历史读取使用已记录的统计。命令造成的文件变化沿用旧版行为，不计入摘要。
- 需求更新和订阅中的 `changedFiles` 是主控与执行 Agent 的合计，`initialChanges` 和 `followUps[].changedFiles` 给出首次派发及各条追加单独的变化。`files` 继续保存需求引用的附件。变化记录与需求一起保存，回报附上当轮的文件列表。
- 界面平时只用墨色和灰，彩色留给需要注意的地方：琥珀色是等用户处理，红色是失败，绿色是新完成还没看、可用状态和代码增加的行，蓝色是链接和文件引用。进行中用会动的墨点，已完成用勾，除了颜色还有形状区分。各家编码 agent 的标识色和图表颜色不受此限（2026-12-26）。
- 从任务卡、需求详情或侧栏点执行 agent 和项目主控，会话都在右侧卡片里打开，与文件预览共用标签、宽度和窄窗口下的覆盖方式，在任务卡上再点一次收起。对话留在原处。右侧的项目主控可以直接对话，用的是和主区域一样的输入框：附件、`@` 文件、`/` 技能、`!` 命令、模型、插话和停止都可用，草稿与它的完整会话共用，出错提示只显示在它自己那边。拖进窗口的文件交给落点那一侧的输入框。右侧开着的会话（主控连同它的执行 agent）需要批准或提问时，请求显示在右侧底部，主区域不再重复；任务卡已经带着批准按钮并且看得见时，仍由任务卡负责。执行 agent 的会话只读（2026-12-26）。正在看主控的完整会话时，从侧栏点它的执行 agent 也在右侧打开，点另一个主控则换到那个会话。用户自己新建的动手会话始终占主区域。窗口窄、右侧卡片盖住对话时，切换会话或跳到任务卡会收起它（2026-12-25）。界面因此会同时打开两个会话：对右侧的会话另发 `ui/thread/open`，收起时发 `ui/thread/close`，重连后重新打开。
- 上下文用量的圆环在输入框里，挨着模型。只读的执行会话没有输入框，圆环留在底部状态行（2026-12-25）。
- 点击文件先在右侧卡片只读预览，用其他应用打开在右键菜单（2026-12-23）。`preview_read_file { path }` 返回图片或文本，文本最多 1 MB，超出时截断并标明。`preview_read_pdf { path }` 返回 PDF 原始数据，最多 50 MB。`preview_inline_image { path }` 供消息里自动显示的图片使用，解析符号链接后必须位于已登记项目或工作区内。网络图片只显示为链接。
- 文件引用通过 `preview_inspect_paths { paths }` 取得本机文件或目录的 `{ path, exists, dir, size }`。`preview_settings_get` 的 `workspaceRoot` 和 `homeDir` 用于解析工作区与家目录引用。项目回报中的相对路径优先使用该需求的项目目录。用户点击后沿用原版 Tauri opener 的默认应用、指定应用和在文件管理器中显示。用户选择复制文本时调用 `preview_read_file_reference { path }`，每份 UTF-8 文本上限 200 KiB。`preview_save_file_reference { path }` 由宿主打开原生保存对话框，并将文件复制到用户选择的位置。
- 消息操作按活动分支中的条目编号定位。分支和编辑建立独立的会话文件，保留来源会话。重试发生在原会话。首个模型响应失败时重发原问题及图片，已经完成工具执行或有前一轮模型输出时沿现有进度继续。
- 聊天转动手用选中回答及之前的用户和助手正文组织交接，并通过现有附件规则送入中控。新中控会话独立保存，用户回答澄清问题或确认派发前始终出确认卡。等待确认的状态随中控会话保存。
- 宿主的 `preview_project_archive { id, archived }` 保存整组归档状态。核心按实际项目目录标记会话的 `projectArchived` 并更新可派活项目。项目处于归档时可以读取历史，需要恢复后才可继续会话。项目运行中的会话和需求结束后才能归档。恢复项目沿用每条会话各自的 `archived` 标记。
- 单条归档会话可以打开历史。界面的 `ui/turn/start` 需要先恢复会话。
- 宿主的 `preview_archive_delete { projectIds, threadIds }` 接收已确认删除的归档项目和单条会话，返回 `{ deleted, projectsRemoved, settings }`。核心按选中的项目目录精确匹配会话、去重并调用 Agent 移走对应记录。项目文件夹和源码保留在原处。会话记录移走后，宿主移除归档项目的登记并保存发现排除项，用户仍可主动重新选择该文件夹。
- 中断后可以从输入栏取回最后看到的排队内容。Agent 退出时可按会话取回前台或后台的内容。核心退出时只能取回当前打开会话最后收到的队列。内容仅留在当前窗口内存，取回或忽略后清除。最后一次事件无法证明各条消息都未处理，需用户核对后自行发送。

- 桌面以 `ui/subscribe { streamAck: true }` 启用流量控制。核心出口将连续、同线程、同回合、同条目的 `item/delta` 分字段拼接，默认每 30 毫秒送出，携带 `streamSeq`。页面应用更新后发 `ui/stream/ack { through }` 累计确认。两个定时推送尚未确认时暂停定时发送，继续拼接。切换条目、结构化事件或线程快照前先排空，完成、工具、审批和队列通知不等回执。重订阅重置等待状态。未协商的客户端沿用原始事件。
- 会话正在回复时，原版输入栏继续允许发送。普通发送使用 `ui/turn/start` 的 `behavior: "steer"`，按住 Alt 发送使用 `"followUp"`。核心在会话启动或运行时为省略 `behavior` 的普通发送补上 `steer`，保留显式指定的方式。界面以 `queue/updated` 和 `ui/thread/open` 的队列快照为准。停止时先等待该线程正在提交的插话或稍后发送得到回执。排队成功的回执可能早于队列更新，即使界面队列为空，也通过 `ui/queue/clear` 取回仍在等待的输入，再通过 `ui/turn/abort` 中止该线程的回合。失败的提交由发送方恢复。
- 清队列和手动取回中断内容都按插话、稍后发送、已有草稿的顺序合并。逐条解析附件和中控标签，再合并正文。以发送时的会话和目录为准，图片保留原顺序，中控标签去重，同名但内容不同的聊天文件分别保留。收到清队列回执时已经切换会话的，只更新原会话草稿。
- 普通对话、动手和中控沿用 `ui/turn/start` 的 `input` 发送附件。宿主读取用户明确选择的文件，或校验并消费一次系统拖放事件所提供的路径。PNG、JPEG、WebP 和 GIF 作为图片输入，每张上限 20 MiB。普通对话将所选 UTF-8 文本作为消息的一部分，每份上限 200 KiB。动手和中控把普通文件和目录作为 `@路径` 引用，Agent 调工具访问时仍由核心按项目范围和权限判断。
- 中控输入的附件说明由核心按真实路径匹配最深的登记目录，原图保留在界面历史。需求草稿按 `userMessageIds` 从原消息取附件，并在 `draft.files` 中发出名称、归属和用途。用户确认时以实际选中的项目重新计算用途。项目内文件用相对路径交接，其他文件按参考用绝对路径交接，项目主控同时收到所引用的图片。重新订阅或打开历史会话时，界面仍可展示图片和文件卡。
- 界面重新加载或崩溃后，重新 `ui/subscribe`，拿到快照就恢复原样；正在跑的工作不受影响。
- 系统通知和 Dock 角标由核心经 Rust 发出。界面只同步语言与提醒偏好。界面刷新、未订阅和隐藏时，宿主仍可收到新事件。

### 远程 MCP 授权

启用 OAuth 的远程 MCP 由 Rust 宿主持有凭证，并把本机转发地址和该路由的访问凭据交给核心和 Agent。界面按有效目录的 `projectId?` 与 `server` 名称调用宿主。省略 `projectId` 时查个人目录。登录须由用户在界面发起。

| Rust 命令 | 界面参数 | 返回或行为 |
|---|---|---|
| `preview_mcp_oauth_status` | `{ projectId?, server }` | `signed_out`、`authorizing`、`authorized` 或 `authorization_required`。读取本地授权状态，服务器连接状态继续由 `connection` 表示 |
| `preview_mcp_oauth_login` | `{ projectId?, server, loginId }` | `loginId` 由界面生成 UUID。宿主打开系统浏览器，验证回调、换取并保存凭证后返回，失败返回可显示的错误 |
| `preview_mcp_oauth_cancel` | `{ loginId }` | 找到并取消正在等待的授权时返回 `true` |
| `preview_mcp_oauth_logout` | `{ projectId?, server }` | 取消该服务器正在等待的登录，删除本地凭证 |

## 界面

- 不再持有会话状态：`store.js` 变成核心状态的镜像，组件照旧读它，写操作都发给核心。
- 每个线程一份状态（在核心里），界面通过 `current` 指向正在看的线程。
- 批准卡、问题卡、中控卡片在各会话可处理。中控提问和需求确认按请求先后展示，切换时保留已填内容，跨会话标明来源并按原请求编号提交。
- 同一项目中独立模块分开提案，标题前置模块名。继续原任务时按项目、模块、目标匹配原需求编号，必要时查询进度，仍有歧义先提问。
- 去掉「正在回复时不能切换会话」（`navigationBusy` 里与 agent 忙碌相关的部分）。
- 侧栏的运行中、待确认、未读标记对所有线程一视同仁，不再区分「主界面」和「后台 agent」。
- 动手侧栏固定 Filo 会话栏和项目栏的标题，两个列表独立滚动。应用启动或关闭窗口后重新打开时默认展示「全部项目」。标题栏右侧显示当前对话各状态的需求数量，待确认排最前，窗口窄时只显示第一项。点击后侧栏切到「当前对话」，侧栏收起时先展开（2026-12-25，取代右上角的浮条）。点击侧栏或搜索结果中的 Filo 对话自动切到「当前对话」，再次点击已选对话同样生效。「当前对话」按项目分组，只显示当前中控发起的轮次，含追加需求和各自的进度。切换视图不改变已读状态。
- 「当前对话」里最近派发的项目和需求排在前面。标题换行显示，不截断。同一需求只占一行，标题和状态取最近一轮，有轮次在运行时取运行中的。其余轮次收在「之前 N 轮」，有排队的写明几轮排队中，点开后按从新到旧列出，不缩进、不带圆点，以免看成执行线程。重试沿用原来那一轮的名称和序号。标题占满整行，下面一行小字依次写第几步或状态、当前步骤，没有步骤时写当前动作。做完的只用绿点表示，用时在卡片里看（2026-12-25）。项目名在列表内吸顶。
- 对话列表按内容占高，最多 40%，看「当前对话」时最多 27%。两个列表的分界线可以拖动，也可用方向键调整，双击恢复默认，比例记在本机（2026-12-25）。对话行的状态写在标题右侧，会话菜单不受列表高度限制。
- 当前中控的项目需求列表把 3 天没有动静的项目收进末尾的「更早的项目 N」，点开可见。派活、追加、结束，或在该项目的主控会话里聊过，都算动静，只打开查看不算。最近 3 个项目、进行中或排队的、失败后还没看过的、正打开的项目始终显示。用户停留在当前页面时不会把已显示的项目收走，有新动静的项目立即回到上面（2026-12-23）。
- 侧栏底部一行放「设置」（左）和「已归档」及其数量（右），快捷键只在悬停提示中显示（2026-12-22）。
- 失败、停止或中断的最新一轮，在需求详情和回报卡片中提供「重试」。
- 中控对话里每一轮只有一张卡片，派出后立即显示在引出它的消息和中控回答之后。运行时显示状态、项目、标题、用时、当前动作、「补充」和「停止」，排队时只显示状态和标题。回报送达后在同一张卡片里显示，原位置不再单独列出。重试接替失败的卡片。插话不出新卡片，原卡片移到最新一条插话之后，回报也显示在那里。卡片已移走的插话消息下标「已转给进行中的任务」。中控忙、消息还没记入时，卡片先放在对话末尾。没有 `anchorItemId` 的旧轮次，回报仍显示在送达的位置（2026-12-22）。紧挨着的几张卡片连成一块，中间用细线分隔。回答提问的轮次也一样，从派出到答完都在同一张卡片里，并计入标题栏数量和「当前对话」（2026-12-25）。项目内的普通命令和改文件在卡片里直接批准或拒绝，输入框上方不再重复。浏览器操作、越出项目或沙箱、删除项目目录仍在输入框上方显示完整卡片，提问和需求确认也在那里（2026-12-25）。
- 主控公布步骤后，运行中的卡片用一行显示步骤条、当前步骤和当前动作，点击展开全部步骤，默认收起。步骤条每步一格，只表示做到第几步，不表示这一步完成了多少。等待用户时变黄，失败处变红。计划改变时如实更新总数，不显示百分比。没有步骤时只显示当前动作。完成后步骤收起，失败、停止或中断的卡片写明停在哪一步（2026-12-22）。
- 卡片在视野外完成、失败或中断时，对话底部显示标题、结果和方向，点击跳到卡片，看到卡片后消失。用户自己停止的不提示。卡片变高不移动正在阅读的内容。当前对话已显示卡片，不再弹出「已自动交给…」。
- 点击「当前对话」里的一行，跳到对话里的那张卡片并短暂高亮，运行中的也一样（2026-12-25）。对话里没有卡片的旧轮次在原处展开进度、文件与操作，不自动滚动，也不自动收起其他行，再次点击或按 Esc 收起。
- 中控列表的展开和收起只由用户点击改变，应用启动时默认展开。对话按最近活动的日期分组，与普通对话相同，行右侧显示时间。仍在运行或等待用户的对话归入「今天」。
- 从回报标题、详情、项目列表或搜索进入关联项目会话时保留滑块与视图选择。主控沿用发起原需求或追加轮次的来源中控，无匹配来源时取原需求中控。执行线程按所属轮次确定来源。独立会话没有来源时只启用「全部项目」，保留原偏好。消息发送和操作权限始终以实际打开的线程为准。
- 回报卡片顶部提供「打开网页」（本轮写过 HTML 时，优先 `index.html`）和「打开文件夹」，正文后是默认折叠的改动文件。正文里的「下一步建议」与按钮合并为一处，每个按钮旁写原因。条数对不上时保留原文。点击建议后等 5 秒再派发，期间按钮显示「撤销」，再点一次取消（2026-12-22）。
- 回报卡片右下角提供「引用」按钮。点「引用」后输入栏上方显示所引用的回报，可移除，发送失败时保留。已采纳的建议打勾并停用。回复显示为普通用户气泡，附一行来源，不提供编辑。
- 项目回报以轻微凸起的卡片展示。核心把 `thread/append` 返回的消息编号记为本轮的 `reportItemId`，首次回报在 `initialResult` 中，追加回报在对应的 `followUps` 条目中。需求行按此编号跳到来源中控的对应回报，短暂高亮。旧轮次缺少编号时按需求编号、回报正文和投递顺序逐一匹配。项目会话中仅已投递轮次可定位，跳回中控读取后再匹配。未送达或中控内没有匹配消息的轮次不显示定位入口。
- 界面里不出现任何 pi 的命令名或事件名，也不直接说 Filo agent 协议的命令，只调用核心的操作。

## Rust 宿主

浏览器的 `screenshot` 默认截取当前视口。按元素 `ref`、整页 `full_page: true`、文档区域 `clip: {x, y, width, height}` 三种选择互斥。区域使用从文档左上角开始计算的 CSS 像素，限定在当前文档内。整页返回页面尺寸和查看局部的提示。沿用原有工具授权，保存截图的原始结果，发送时才生成模型副本。

浏览器工具自动启动时，macOS 宿主在后台打开 Filo 独立浏览器，工具新建标签不主动切换焦点。设置中的 `browser_open` 是用户请求显示浏览器的入口，优先展示最近操作的网页。网页默认适应窗口，`viewport` 的 `preset: "auto"` 可结束指定尺寸的模拟。

- 启动并看管核心进程，在界面和核心之间转发消息，不理解业务内容。
- macOS 单架构包与通用包沿用相同的程序路径和协议。通用包中的宿主、核心、Agent 和随包驱动均须含 arm64 与 x86_64。单架构构建只要求当前 Mac 的架构。
- **关窗口不退出**：关闭主窗口只是隐藏，app 留在 Dock（macOS）或系统托盘（Windows）里，核心和所有线程照常运行；点 Dock 图标或托盘重新打开窗口。菜单「退出」或 ⌘Q 才真正停止；有正在进行的需求时先确认一次。
- 宿主从 `ui/requirement/updated` 记录正在启动和运行的需求编号。需求结束或核心重启后清除。这个集合只用于退出确认，无需创建第二个界面订阅。界面启动或偏好变化时调用 `preview_set_language { language, notifications }`，同步语言（`zh-CN` 或 `en`）和是否开启通知（布尔值）。
- macOS 应用菜单和 ⌘Q 使用同一个自定义退出项，通过 `AppHandle::exit` 进入宿主退出检查。取消后保持需求集合，确认后只放行本次退出。系统强制结束进程不走这套交互。
- 核心发出只到宿主的 `host/notification { kind, subject, body }`，不含请求编号、命令参数、工具结果和完整错误。标题对象和正文分别最多 100 和 180 个字符。类型有 `input`、`answer`、`approval`、`taskCard`、`newProject`、`completed`、`failed`、`reported`、`projectFailed`、`stopped`。只在新事件发生时发出，文件锁和并发名额排队不发。项目在最后一轮收尾时提醒，主控、执行线程和中控收到回报后的完成不再重复提醒。
- Rust 收到事件后按当前窗口焦点和配置决定是否发出系统通知。窗口回到前台或关闭通知时清空 macOS Dock 计数。未同步偏好前不显示通知。界面重载、切换会话和核心重启均不重放通知，计数独立于会话未读状态。
- 模型代理、密钥、供应商、额度查询、工作区与项目登记、技能和 MCP 的发现留在 Rust。
- 去掉 `MAX_PROCS` 和按 `procId` 管 pi 进程的代码，改由核心管 agent 主机。Rust 不解析 agent 协议。
- 供应商设置变化时通知核心，由核心重新发 `providers/set`。
- 移除本机凭据调用宿主 `preview_provider_sign_out { id, expectedRevision }`。宿主核对编号与版本，停用该配置，撤销其全部本机代理地址，清除本机凭据并保留模型、角色、项目选择。旧版本提交不能移除后来替换的凭据。重新接入沿用相同编号，使用新的本机代理地址。已发往服务商的请求无法撤回。删除整条配置仍走 `preview_provider_remove`。
- 多家兼容 API 供应商同时出现在模型目录中。同名模型用「供应商 ID、模型 ID」定位。编辑供应商时宿主登记新的本机代理地址，Agent 已开始的回合持有原目录条目，后续回合采用已更新的目录。停用或删除可撤销指定供应商的本机代理地址。默认兼容 API 供应商停用后，宿主使用其余可用配置中的第一项。

## 自研 agent 的要求

- 一个进程跑多个线程，**不依赖进程级全局状态**：工作目录、角色、工具清单、环境都按线程传，不用 `process.cwd()`、`process.chdir()` 或进程环境变量区分线程。
- 文件和命令操作全部异步，一个线程不能卡住别的线程。
- 一个线程出错只结束这个线程（`thread/exited`），不拖垮进程。
- 命令在子进程里执行；中止回合时结束它启动的子进程。
- 每个线程各自持久化；`sessionRef` 能在进程重启后找回会话。
- 模型请求全部走 app 的模型代理，不自己读密钥。

## 切换方式

不做 pi 适配器，也不在设置里保留「使用 pi 引擎」的开关：

- 切换前，现有的 app 继续直接用 pi，不动。
- 核心、界面协议和线程模式的改造，与 filo-agent 的开发并行进行，期间用假 agent 开发和测试。
- filo-agent 达到 `rust-agent.md` 的 M5 后，app 一次切到新架构。
- 会话格式沿用 Pi JSONL。桌面端使用自己的会话目录，保留单条会话的 Markdown 和 HTML 导出。旧格式导入和回退的核心接口只用于内部兼容性验收。
- 仅正式升级包可沿用旧 Filo 专用浏览器目录。`browser_settings` 在检测到旧配置且没有新配置时返回 `profileChoice: "pending"`。首次启用需调用 `browser_enable { enabled: true, profile: "fresh" | "legacy" }`，界面默认选择 `fresh`。取消不启用，选定后再次启用沿用该决定。预览版不探测正式版浏览器。
- 桌面端不提供旧项目、旧会话导入或回退导出命令。「工作区与项目」可选择工作区、添加项目、管理登记和编辑说明，取消勾选即停用项目，停用的标「已停用」。中控目录和对话目录由宿主管理，不显示（2026-12-24）。
- 宿主维护所选工作区、手动选择的外部目录、登记和待登记项。首次选择工作区时识别其中已有的 `.filo/workspace.json` 登记，后续变更保存在本机设置。可见窗口每 10 秒及恢复焦点时检查直接子目录。目录及其第一层条目稳定 10 秒后提示注册，手动选择可以立即确认。忽略或取消登记的候选可在设置中重新注册。归档后删除的项目按完整路径排除，手动选回并确认注册后解除排除。已登记的外部项目跨工作区保留。只有可用且启用的登记项目参加派发。尚无登记项目时，中控仍可提议第一个项目。
- 工作区刷新先按目录身份识别改名。确认目录消失或原路径被新目录替代时，旧登记退出列表，保留历史和项目说明。工作区不可用，或至少两个有效登记目录同时全部缺失时，保留登记。外部项目不随扫描自动移除。手动批量清理只处理提交时仍然缺失的选中登记。
- 已启用的登记项目缺少路由说明时，宿主串行提交自动生成任务，核心判断哪些项目已到重试时间。注册、选择工作区或重新启用项目会唤醒后台检查，每 8 秒还有一次定时检查。界面为新的中控回合和对话转动手调用宿主的 `preview_project_notes_wait`，最多等 10 秒。超时只结束等待。设置快照的 `projectNotes` 和 `filo-project-note-updated` 事件按递增序号同步待处理项目。完成事件另带本批已保存的项目编号，界面只为当前工作区仍然有效的生成结果提示一次。宿主提供项目的顶层文件名、README 和清单片段，文件信息不足时核心再取同一项目最新未归档会话的文字。生成使用中控模型和临时 `note` 线程，工具清单为空，`persist: false`。核心持久保存自动重试时间，暂时失败后隔十分钟重试，有效响应但信息不足时隔二十四小时重试，空项目隔一分钟重新检查。用户在设置里可以立即重新生成。宿主确认项目和说明修订号仍一致才保存，保存后中控下一轮读取最新说明和别名。
- 项目地图使用 `<项目>/.filo/context.md` 的原有分节。核心在项目会话开始和每次成功压缩后生成地图并作为上下文片段。执行 Agent 不接收「最近任务」。主控的 `update_project_map`、完成需求时写入的「最近任务」和用户编辑共享同一条按项目排队的写入链。用户编辑提交时带读取时的修订号，内容变化后提示重新打开。设置页不再提供项目地图的查看与编辑入口（2026-12-14），读写接口保留。
- 内部兼容性演练中，核心复制会话后通过 Agent 的 `thread/list` 建立侧栏元数据，用新 `sessionRef` 去重。旧中控目录、已登记项目目录和其他目录分别对应中控、动手和普通对话。识别出的旧归档会话沿用单条归档状态，旧整组归档保留项目登记和单独的恢复入口。导回旧目录时保留 JSONL 和目录结构。

## 验收

- 首次安装与从上一版升级后，启动 Filo，确认核心启动的 `filo-agent` 来自当前安装包。检查实际可执行文件路径，跑通 `initialize` 和一次后续的协议请求与响应。
- 应用日常路径不依赖 Pi 的命令、事件或配置。切换和回退时只通过显式提供旧会话目录的迁移流程读取旧 JSONL。
- `src-tauri/desktop/` 和 pi 运行时已删除；批准、文件锁、命令名额、项目地图、中控和项目主控的工具都在核心里，现有测试搬过去后全部通过。
- 动手会话 A 在回复时切到聊天提问，A 在后台做完，侧栏标红点，切回去能看到完整内容。
- 中控派出需求后切走，项目回报到达时直接记在中控线程里，不再让中控模型复述；用户下一次发言时，中控结合回报提出有依赖的下一步，自动派发模式下直接派出（2026-12-14）。
- 同一供应商同时请求模型的数量不超过设置值，第 8 个请求排队；遇到 429 时这个供应商暂停、其他供应商不受影响。
- 同时运行的命令不超过设置值，排队的在卡片上显示等待原因。
- 杀掉 agent 主机进程：核心自动重启它，未结束的需求标为中断，会话都还在。
- 杀掉核心进程：Rust 自动重启它，结果同上。
- 需求进行中重新加载界面（开发时热更新或手动刷新）：需求继续跑，界面恢复后进度、提问、卡片都在。
- 需求进行中关闭窗口：需求继续跑，完成时收到系统通知；重新打开窗口能看到回报。菜单「退出」才停止。
- 用一个最小的假 agent（只实现协议、不接模型）跑通界面的主要流程，证明 app 只依赖协议。
- `src/` 里没有编排逻辑：`dispatch.js`、工具许可、宿主工具都在 `core/` 下。

## 待定

- 正式核心已选 Bun。应用源码复制到 `app/`，会话目录迁到 Filo 应用数据目录，见 `docs/decisions.md`「应用切换的基线」。远程 SSH 的交付节奏仍待决定。
