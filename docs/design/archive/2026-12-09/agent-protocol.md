# Filo agent 协议与线程模式

状态：设计。本文描述**解耦和线程化都完成后**的目标形态，作为实现依据。实现协议的 agent 是用 Rust 自研的 `filo-agent`，方案见 `rust-agent.md`；切换前后怎么过渡见「切换方式」一节。

## 目标

1. **解耦**：Filo 定义自己的 agent 协议，app 只依赖这个协议。自研的 `filo-agent` 是它的实现；以后再接别的 agent（例如 Codex 执行 agent），只需实现同一个协议，界面和产品逻辑不改。
2. **线程模式**：一个会话就是一个线程。线程互相独立，切走后继续运行，中控在后台也能马上处理项目回报。不再有「主界面只有一个进程」的限制。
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
- 启动后第一条必须是 `initialize`，双方交换协议版本和能力。版本不兼容时 app 显示错误，不继续。

## 命令（app → agent）

左列是协议方法，右列是现在对应的 pi RPC 命令或 Rust 代码，方便迁移时对照。

### 连接与模型

| 方法 | 参数 → 结果 | 现在 |
|---|---|---|
| `initialize` | `{ protocolVersion, client, dataDir, sessionsDir }` → `{ agent, version, capabilities }` | 无 |
| `providers/set` | `{ providers: [{ id, api, baseUrl, token, headers, models: [{ id, name, contextWindow, maxTokens, input, cost, thinkingLevelMap }] }] }`：整份替换 | Rust `providers.rs` + pi 扩展 `providers.js` |
| `model/list` | `{}` → `[{ provider, id, name, contextWindow, maxTokens, thinkingLevels }]`：按 `providers/set` 的目录算出，只列这个 agent 能用的 | `get_available_models`、`get_available_thinking_levels` |
| `skill/list` | `{ cwd }` → `[{ name, path, source }]` | `get_commands`（source 为 skill 的部分） |

### 线程

| 方法 | 参数 → 结果 | 现在 |
|---|---|---|
| `thread/start` | 见下方 → `{ threadId, sessionRef, model, thinking }` | 启动 pi 进程 + `new_session` + `set_model` 等 |
| `thread/resume` | `{ threadId, sessionRef, ...同 start 的可选项 }` → 同上 | `--session` / `switch_session` |
| `thread/close` | `{ threadId }`：结束线程，释放资源，会话保留 | `pi_stop` |
| `thread/list` | `{ cwd?, cwds?, sources? }` → `[{ sessionRef, source, cwd, name, preview, created, modified, messageCount }]` | Rust `sessions.rs` 解析 pi JSONL |
| `thread/read` | `{ sessionRef, includeItems }` → `{ name, items }` | Rust `read_session_view`、`get_messages` |
| `thread/search` | `{ query, cwds?, sources? }` → `[{ sessionRef, source, matchedText }]` | Rust `search_sessions` |
| `thread/usage` | `{ since }` → 按天、按模型的 token 统计 | Rust `usage.rs` |
| `thread/rename` | `{ threadId \| sessionRef, name }` | `set_session_name`、Rust `rename_session` |
| `thread/delete` | `{ sessionRef }`：移到废纸篓 | Rust `trash_session` |
| `thread/forkPoints` | `{ threadId }` → 可以分支的条目列表 | `get_fork_messages` |
| `thread/fork` | `{ threadId, itemId, newThreadId }` → 新线程 | `fork` |
| `thread/compact` | `{ threadId, instructions? }` | `compact` |
| `thread/export` | `{ threadId, format: "html" \| "markdown" }` → 文件路径或文本 | `export_html`、Rust `export_markdown` |
| `thread/stats` | `{ threadId }` → token、费用、上下文占用 | `get_session_stats` |
| `thread/configure` | `{ threadId, model?, thinking?, contextWindow?, autoCompaction?, tools?, permissionKinds? }` | `set_model`、`set_thinking_level`、`set_auto_compaction`、`pi-desktop-context-window` 命令 |

`thread/start` 的参数：

```jsonc
{
  "threadId": "lead-r42",
  "cwd": "/w/backend",
  "persist": true,                  // false：不保存会话（生成项目说明用）
  "basePrompt": "default",          // "none"：不用 agent 自带的基础提示，只用 app 下发的片段（中控、聊天、生成项目说明）
  "projectContext": true,           // false：不读项目里的 AGENTS.md 等上下文文件、技能和提示模板（中控、聊天、生成项目说明）
  "name": "需求 · 订单导出",
  "model": { "provider": "p", "id": "m" }, "thinking": "medium",
  "tools": ["read", "edit", "write", "bash", "grep", "find", "ls"],   // 可用的内置工具；[] 表示没有
  "hostTools": [ /* 宿主工具定义，见下文 */ ],
  "mcpServers": { "filo_browser": { "command": "...", "args": [], "env": {} } },
  "skills": ["/path/to/skill"],     // 允许加载的技能目录
  "permissionKinds": ["write", "exec", "browser", "computer"],  // 哪些工具执行前要问 app，见「工具许可」
  "seed": { "fromThread": "lead-r42", "upToItem": "a1b2c3d4", "mode": "summary" },  // 可选：从另一个线程继承上下文
  "platform": { "shell": "git-bash" }   // 可选：Windows 上用哪个 bash
}
```

- `permissionKinds`：项目主控和执行 agent 的线程还要加上 `read`，核心才能在读到被别的需求锁住的文件时附上提醒（`annotate`）；其他线程不加，读文件不用往返。
- `providers/set` 里的 `baseUrl` 指向 app 的模型代理，`token` 是代理发的短期令牌，不是真实密钥。核心在启动 agent 后、以及供应商设置变化时发送。
- `initialize` 的 `dataDir` 是 agent 放自己数据（索引等）的目录，`sessionsDir` 是会话目录；agent 不自己决定路径，方便远程运行时换位置。
- `sources`：`filo`（默认）、`claude-code`、`codex`。后两种只读列出；继续这类会话时 agent 把它转换成一个新的 Filo 会话，原文件不动。
- `seed.mode`：`full` 复制来源线程到该条目为止的分支（等同分支）；`summary` 由 agent 用来源线程的模型生成交接摘要，作为新线程的第一条隐藏上下文；`none` 不继承。用于项目主控派执行 agent、中控转交动手等场景。

### 回合

| 方法 | 参数 → 结果 | 现在 |
|---|---|---|
| `turn/start` | `{ threadId, input, context, behavior? }` → `{ turnId }`；立即返回，进度走事件 | `prompt` |
| `turn/abort` | `{ threadId }`：中止当前回合，等它停下再返回 | `abort` |
| `queue/clear` | `{ threadId }` → 被清掉的排队输入 | `clear_queue` |
| `shell/run` | `{ threadId, command }`：用户自己执行的命令，结果记入会话 | `bash` |
| `shell/abort` | `{ threadId }` | `abort_bash` |

- `input`：`[{ type: "text", text } | { type: "image", data, mimeType } | { type: "file", path }]`。
- `behavior`：线程正在运行时必填。`"steer"` 在当前工具调用后插入；`"followUp"` 等当前回合做完再处理。
- `context`：上下文片段，见下文。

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
| `turn/settled` | `{ status: "done" \| "aborted" \| "failed", error?, modelError? }`：agent 不会再自动继续 | `agent_settled` |
| `queue/updated` | `{ steering: [], followUp: [] }` | `queue_update` |
| `thread/updated` | `{ name?, model?, thinking? }` | `session_info_changed`、`thinking_level_changed` |
| `compaction/started`、`compaction/completed` | `{ reason, error? }` | `compaction_start`、`compaction_end` |
| `retry/started`、`retry/ended` | `{ attempt, delayMs, error }` | `auto_retry_start`、`auto_retry_end` |
| `model/fallback` | `{ model }` | `__fallback_model`（Filo 自己的） |
| `shell/output` | `{ chunk }` | `bash_execution_update` |
| `thread/error` | `{ message }`：agent 内部错误，线程仍可用 | `extension_error`、`__stderr` |
| `thread/exited` | `{ reason }`：线程意外结束，不能再用 | `__exit`（进程退出） |

- `fileChange`：可选。编辑、写入类工具附上 `{ path, add, del }`。核心在工具许可时已记下原内容，能自己算出时以核心为准，agent 给的只在核心没有快照时使用。
- `turn/settled` 是 app 判断「一轮做完」的唯一依据：需求完成、执行 agent 汇报、未读标记都看它。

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
- 「本会话内都允许」记在核心里，按线程生效。
- app 可以**不马上回答**：等用户批准、等文件锁、等命令名额时都是这样。没有超时，取消走 `$/cancelRequest`。等待的原因由核心直接显示在卡片上（「等待文件锁：需求 r41「首页」」「等待命令名额」），agent 不需要知道。
- `annotate`：有值时，agent 把这段文字放在工具结果最前面。读到被别的需求锁住的文件时就用它。
- `reason`：拒绝时原样作为工具结果返回给模型，标为错误。
- app 在放行 `write` 类之前记下文件原内容，用来算改动行数，不再依赖 agent 提供 `fileChange`。

这一个请求取代了现在的批准模式扩展（`approval.js`、`scope.js`）、文件锁扩展（`file-locks.js`）和改动统计里「改之前拍快照」的部分（`file-changes.js`）。

### `hostTool/call`

```jsonc
// 请求
{ "threadId": "lead-r42", "toolCallId": "c9", "name": "run_worker", "args": { "task": "...", "kind": "readonly" } }
// 回答
{ "content": [{ "type": "text", "text": "执行 agent 的汇报……" }], "isError": false }
```

同样没有超时（`run_worker` 要等执行 agent 做完）。

### `user/input`

agent 自己需要用户输入时用，比如 MCP 服务器要求登录、技能要求确认。

```jsonc
{ "threadId": "...", "kind": "select" | "confirm" | "input" | "editor", "title": "...", "message": "...", "options": [], "placeholder": "" }
// 回答：{ "value": ... } 或 { "cancelled": true }
```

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

### 各角色的宿主工具

| 角色 | 宿主工具 | 内置工具（`tools`） | 现在 |
|---|---|---|---|
| 中控 | `ask_user`、`propose_requirement`、`follow_up_requirement`、`propose_new_project`；开联网搜索时加 `web_search`、`web_fetch` | 无 | `hub.js`、`web-search.js` |
| 项目主控 | `update_plan`、`run_worker`、`ask_user`、`update_project_map` | 全部 | `lead.js`、`project-map.js` |
| 执行 agent（修改） | 无 | 全部 | — |
| 执行 agent（只读） | 无 | 只读工具：`read`、`grep`、`find`、`ls`，`bash` 只放行只读命令（由工具许可判断） | 批准模式 `plan` |
| 动手会话 | 开联网搜索时加 `web_search`、`web_fetch` | 全部 | — |
| 聊天 | 开联网搜索时加 `web_search`、`web_fetch` | 无 | `chat-guard.js` |
| 生成项目说明 | 无 | 无，`persist: false` | `note` 模式 |

只读规划、对话模式这类限制，靠 `tools` 清单 + 工具许可两层保证：清单里没有的工具模型看不到；万一调用了，工具许可也会拒绝。

### 中控会话标题

现在由中控扩展在第一条消息时另外请求模型生成（`installHubTitle`）。改为 app 在收到中控线程的第一个 `turn/started` 后，自己用中控的模型发一次请求，再用 `thread/rename` 设置。

## 上下文片段

`turn/start` 的 `context`：

```jsonc
{ "sections": { "role": "……", "project-map": "……", "workspace-projects": "……", "date": "今天是 2026-12-09。" },
  "hidden": "……" }   // 可选：附在这次用户输入后、界面不显示的说明，如附件归属、指定的技能
```

- agent 把 `sections` 放进发给模型的系统指令，放在自己的基础提示之后，各段顺序固定。具体怎么放由 agent 决定（filo-agent 写成会话里的分段 `system` 消息，见 `rust-agent.md`）。
- **只在内容变化时才算变化**：同一个 id 的文字没变，agent 不得改动已经发给模型的前缀，保证提示缓存继续有效。缺少的 id 表示删掉那一段。
- 各角色的片段由 app 生成：

| 片段 | 给谁 | 现在 |
|---|---|---|
| `role` | 各角色的提示词，加上联网搜索开或关的说明 | `*-system-prompt.md`：中控、聊天、生成项目说明由 Rust 用 `--system-prompt` 整个替换 pi 的基础提示（对应 `basePrompt: "none"`）；项目主控、执行 agent 用 `--append-system-prompt` 追加 |
| `project-map` | 项目主控、执行 agent（不含最近任务）、动手会话 | `project-map.js` 的 `buildMap` |
| `workspace-projects` | 中控 | `hub.js` 的 `indexSection` |
| `windows-file-inspection` | Windows 上非「完全访问」的会话 | `approval.js` |

`hidden` 取代现在中控扩展在 `before_agent_start` 里追加的隐藏消息（附件归属、指定技能和 MCP）和只读规划模式的提示。

## 产品逻辑的去向

| 现在（pi 扩展，`src-tauri/desktop/`） | 之后（核心，`core/`） |
|---|---|
| `approval.js`、`scope.js`、`windows-scope.js`：批准模式、项目外修改、只读命令识别 | 工具许可的处理函数，`core/permissions.js`（判断逻辑原样搬过来） |
| `file-locks.js` | 工具许可：`write` 类先拿锁，`read` 类返回 `annotate` |
| `file-changes.js` | 工具许可放行前记原内容，`tool/completed` 后计算增删行 |
| `hub.js`、`lead.js`、`pins.js` | 宿主工具 + 上下文片段 + `hidden` |
| `project-map.js` | app 生成 `project-map` 片段；`update_project_map` 是宿主工具 |
| `chat-guard.js` | `tools: []` + 工具许可兜底 |
| `web-search.js` | 宿主工具，核心调 Exa |
| `browser.js`、`computer-use.js` | 仍是 MCP；由核心在 `thread/start` 的 `mcpServers` 里传入。标签页和窗口的归属从「pi 进程」改成「线程」：`FILO_BROWSER_OWNER` 等取 `threadId`，所以每个用到它们的线程各起一个外壳进程（`browser-control.md`） |
| `providers.js`、`account.js`、`quota.js` | 供应商配置、登录、额度查询归 Rust 宿主；agent 经模型代理用模型 |
| `desktop-actions.js` 里的命令（分支、上下文长度等） | 对应的协议命令 |

完成后删除 `src-tauri/desktop/` 和打包进来的 pi 运行时，agent 不需要任何扩展。

## 数据与配置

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
| **每个供应商同时请求模型的数量** | 7，可按供应商设置；本地模型（llama.cpp、Ollama 等）默认 1 | 模型代理 | 等于「同一供应商最多 7 个 agent 同时在和模型说话」。按请求计而不是按线程计：等工具、等用户、等执行 agent 的线程不占名额，所以项目主控和执行 agent 之间不会互相卡死，不再需要「项目主控不能占满名额」这条规则。供应商返回限速（429）时，代理按 `retry-after` 暂停这个供应商的队列 |
| **同时运行的命令** | CPU 核数的一半，至少 2 | 工具许可（`exec` 类） | 构建、测试、开发服务器是真实子进程，真正消耗本机资源。放行前占一个名额，`tool/completed` 后释放；排队时卡片显示「等待命令名额」 |
| 每条需求的执行 agent | 1～6，沿用现有设置 | 核心（编排） | 控制单个需求的花费和任务粒度 |
| 同一项目的修改型执行 agent | 1 | 核心（编排） | 正确性 |
| 文件锁 | — | 工具许可 | 正确性，规则同 `dispatcher.md` 第 8 节 |
| 同时进行的需求（项目主控） | 不限，可在设置里填上限 | 核心（编排） | 只是体验问题：需求太多时提问和批准会挤在一起 |

前台会话（中控、动手会话、聊天）不设上限：空闲的线程只占一点内存，在跑的受供应商名额约束。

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

界面只和核心说话，经 Rust 转发（webview 不能直接起进程）。消息格式同样是 JSON-RPC。

| 方向 | 内容 |
|---|---|
| 界面 → 核心 | `ui/subscribe` → 当前快照：线程列表摘要、需求、待回答的请求和卡片、设置。之后核心推送增量事件 |
| | `ui/thread/open { threadId }` → 这个线程的完整条目；之后推送它的事件。切走时 `ui/thread/close`，线程本身照常运行 |
| | 操作：新建或打开会话、发消息、中止、回答请求（批准、提问、中控卡片）、开始或停止需求、追问、改设置……一项操作一个方法 |
| 核心 → 界面 | 线程事件（原样带上 Filo agent 协议的事件和 `threadId`）、需求更新、请求增减、设置变化、提示（toast） |

- 界面重新加载或崩溃后，重新 `ui/subscribe`，拿到快照就恢复原样；正在跑的工作不受影响。
- 系统通知和 Dock 角标由核心经 Rust 发出（现在在 `notify.js`，跑在 webview 里），窗口不在前台时也能收到。

## 界面

- 不再持有会话状态：`store.js` 变成核心状态的镜像，组件照旧读它，写操作都发给核心。
- 每个线程一份状态（在核心里），界面通过 `current` 指向正在看的线程。
- 批准卡、问题卡、中控卡片按线程排队，在任何页面都能看到，并标明来源（现在项目主控的提问已经这样做了）。
- 去掉「正在回复时不能切换会话」（`navigationBusy` 里与 agent 忙碌相关的部分）。
- 侧栏的运行中、待确认、未读标记对所有线程一视同仁，不再区分「主界面」和「后台 agent」。
- 界面里不出现任何 pi 的命令名或事件名，也不直接说 Filo agent 协议的命令，只调用核心的操作。

## Rust 宿主

- 启动并看管核心进程，在界面和核心之间转发消息，不理解业务内容。
- **关窗口不退出**：关闭主窗口只是隐藏，app 留在 Dock（macOS）或系统托盘（Windows）里，核心和所有线程照常运行；点 Dock 图标或托盘重新打开窗口。菜单「退出」或 ⌘Q 才真正停止；有正在进行的需求时先确认一次。
- 系统通知、Dock 角标：核心发来请求，Rust 调用系统接口。
- 模型代理、密钥、供应商、额度查询、工作区与项目登记、技能和 MCP 的发现留在 Rust。
- 去掉 `MAX_PROCS` 和按 `procId` 管 pi 进程的代码，改由核心管 agent 主机。Rust 不解析 agent 协议。
- 供应商设置变化时通知核心，由核心重新发 `providers/set`。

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
- 回退：装回上一个版本。filo-agent 沿用 pi 的会话格式和目录，新旧版本读的是同一批会话，回退不丢记录。

## 验收

- `src/` 和 `src-tauri/src/` 里没有 pi 的命令名、事件名，也不读 `~/.pi`。
- `src-tauri/desktop/` 和 pi 运行时已删除；批准、文件锁、命令名额、项目地图、中控和项目主控的工具都在核心里，现有测试搬过去后全部通过。
- 动手会话 A 在回复时切到聊天提问，A 在后台做完，侧栏标红点，切回去能看到完整内容。
- 中控派出需求后切走，项目回报到达时中控马上处理；有依赖的下一张卡在自动派发模式下直接派出。
- 同一供应商同时请求模型的数量不超过设置值，第 8 个请求排队；遇到 429 时这个供应商暂停、其他供应商不受影响。
- 同时运行的命令不超过设置值，排队的在卡片上显示等待原因。
- 杀掉 agent 主机进程：核心自动重启它，未结束的需求标为中断，会话都还在。
- 杀掉核心进程：Rust 自动重启它，结果同上。
- 需求进行中重新加载界面（开发时热更新或手动刷新）：需求继续跑，界面恢复后进度、提问、卡片都在。
- 需求进行中关闭窗口：需求继续跑，完成时收到系统通知；重新打开窗口能看到回报。菜单「退出」才停止。
- 用一个最小的假 agent（只实现协议、不接模型）跑通界面的主要流程，证明 app 只依赖协议。
- `src/` 里没有编排逻辑：`dispatch.js`、工具许可、宿主工具都在 `core/` 下。

## 待定

- 核心用 Bun 还是 Rust：本文按 Bun 写，理由是现有编排逻辑都是 JS，可以原样搬。改用 Rust 的话要重写这部分，好处是少一个运行时、和宿主合成一个程序。
- agent 的语言、会话格式和旧会话迁移已由 `rust-agent.md` 回答（Rust；沿用 pi 的 JSONL v3；不需要迁移）。会话目录是否从 `~/.pi` 迁走，见那里的「待定」。
