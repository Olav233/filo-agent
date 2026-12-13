# Rust agent：用 Rust 自研 Filo 的 agent 引擎

状态：设计，待评审。本文是 `agent-protocol.md` 里 agent 一侧的实现方案，回答了语言、会话格式和旧会话迁移三个问题。协议以 `agent-protocol.md` 为准，本文用到的协议内容（`providers/set`、`seed`、`sources`、`initialize` 的目录参数）已经写进协议文档。

## 目标

1. **替换 pi**：Filo 不再内置 pi 的 Bun 运行时，所有 agent 线程由一个 Rust 进程（下称 `filo-agent`）承载，对上只说 Filo 协议。
2. **多 agent 原生支持**：一个进程跑任意多个线程。线程很便宜，彼此隔离，共享连接池和 MCP 子进程。编排（中控、项目主控、派发）以及批准、文件锁、命令名额都在 app 的核心进程里。
3. **会话与上下文管理**：沿用 pi 的会话格式，保证旧会话和 pi 命令行都能直接用；在这个格式上加上分段的提示缓存、先剪后压的压缩和线程间的上下文继承。
4. **性能与资源占用**：去掉每个 agent 一个 Bun 进程（每个 80～200 MB）的开销。

不做：在 agent 里内嵌 JS 运行时、兼容 pi 的扩展 API、TUI、pi 的打印模式和 JSON 模式。

## 职责划分

完全按 `agent-protocol.md`：agent 只管模型循环、执行工具和会话，**产品逻辑都在核心**。

| 归 app（核心或 Rust 宿主） | 归 agent |
|---|---|
| 中控、项目主控、需求编排、派发和排队（宿主工具 + 上下文片段） | 模型循环：组装请求、流式输出、调用工具、重试 |
| 批准模式的设置与判定、项目外修改的判断、用户的批准决定 | 工具归类（`kind`）和路径提取，执行前按 `permissionKinds` 发 `tool/permission`，按回答执行或拒绝 |
| 文件锁、命令名额、改动统计 | 内置工具、MCP 客户端、技能加载 |
| 密钥、供应商、OAuth 登录、模型代理、额度查询 | 按 `providers/set` 的目录调用模型（经代理） |
| 会话元数据：归档、未读、需求记录 | 会话持久化、索引、压缩、分支、导出 |

批准、文件锁和命令名额不放进 agent，是为了让它们对所有 agent 生效：同一项目里一个需求用 filo-agent、另一个用 Codex 执行 agent 时，锁和名额照样管得住。代价是每次修改类或命令类的工具调用多一次本机往返，耗时毫秒级。

agent 不知道什么是中控、需求、项目地图或批准模式，只知道线程、工具许可和宿主工具。

## 进程与并发模型

```
filo-agent（一个进程，tokio 多线程运行时）
  ├─ rpc：读 stdin、写 stdout，按 threadId 分发；宿主请求（工具许可、宿主工具、用户输入）按 id 等回答
  ├─ 线程 actor × N：每个线程一个异步任务 + 一个命令通道，独占自己的会话文件
  └─ 共享服务
       ├─ providers：`providers/set` 下发的供应商与模型目录
       ├─ llm：HTTP 连接池、三种请求格式、重试
       ├─ sessions：会话索引（只读查询走这里）
       └─ mcp：MCP 子进程，按配置去重共享
```

- **线程即 actor**：线程状态（历史、工具清单、排队的输入）只被自己的任务修改，不用锁。线程之间只通过共享服务交互。
- **故障隔离**：线程任务里的 panic 由 tokio 捕获为 `JoinError`，只结束这个线程并发出 `thread/exited`；进程继续服务其他线程。
- **没有进程级的线程状态**：工作目录、环境变量、shell 都按线程传，不调用 `set_current_dir`，不改进程环境。
- **子进程**：bash 命令在独立的进程组里运行（macOS/Linux 用 `setsid`，Windows 用 Job Object），中止回合时整组结束，不留孤儿进程。
- **背压**：stdout 写出走一个有界队列；积压时合并同一条目的文字增量，`item/completed`、`turn/settled` 等不能丢的事件不参与合并（协议文档的约定）。

## 模块与代码组织

仓库根目录新建 `agent/`，作为独立的 Cargo workspace（不并进 `src-tauri`，避免 Tauri 的依赖拖进 agent，也方便以后单独交叉编译成远程 Linux 版本）。

| crate | 内容 |
|---|---|
| `filo-protocol` | 协议的消息类型（serde）、JSON Schema 导出。核心（JS）用导出的 Schema 校验收发的消息，测试里两端共用，保证不漂移 |
| `filo-llm` | 三种请求格式的编码和流式解析、统一的流事件、用量与费用、重试、token 估算 |
| `filo-session` | pi JSONL v3 的读写和 v1/v2 迁移、会话树、上下文投影、压缩、索引、其他 CLI 的导入 |
| `filo-agent`（bin） | rpc、线程 actor、模型循环、内置工具、工具归类与路径提取、MCP 客户端、技能 |

依赖候选（开工时核对版本和 API）：`tokio`、`reqwest`（流式响应）、`serde_json`、`eventsource-stream`（SSE 解析）、`rmcp`（MCP 官方 Rust SDK）、`ignore` 和 `grep-searcher`（ripgrep 的库，用于 `find` 和 `grep` 工具，不再依赖外部 `rg`/`fd`）、`similar`（行级 diff）、`rusqlite`（会话索引）。

## 模型层

### 三种请求格式

| `api` | 用于 | 说明 |
|---|---|---|
| `openai-completions` | OpenAI 兼容的 Chat Completions 服务（DeepSeek、本地 llama.cpp/Ollama 等） | 名称沿用 pi，旧会话里的 `api` 字段可以直接对上 |
| `openai-responses` | OpenAI Responses，包括用 ChatGPT 套餐登录的账号 | 套餐账号走正式的 `https://api.openai.com/v1/responses`，见「ChatGPT 套餐登录」 |
| `anthropic-messages` | Anthropic Messages 及兼容服务 | |

三种格式统一解析成同一组流事件（文字、思考、工具调用参数增量、用量、停止原因），模型循环只认这组事件。

### 请求走模型代理

按协议文档，agent 不读密钥。核心用 `providers/set` 下发供应商与模型目录，每个供应商的地址指向 app 的模型代理，附一个短期令牌。代理负责：

- 补上 API Key 或 OAuth 访问令牌，刷新过期的 OAuth 令牌；
- 每个供应商的并发名额和 429 暂停（协议文档「并发与上限」）；
- 记录用量。

因此 **OAuth 的实现在 app（代理 + `accounts.rs`）里，不在 agent 里**。agent 只需要知道某个供应商用哪种请求格式、要带哪些额外请求头。首批 OAuth 供应商：ChatGPT 套餐（见下一节）；其余按实际使用情况再加，见「待定」。

模型代理是 `expansion-plan.md` 第 7.5 节的内容，本方案依赖它。代理就绪前，开发期可以用一个只在调试构建里生效的开关，让 agent 直接从环境变量读测试密钥。

### ChatGPT 套餐登录

用户用自己的 ChatGPT 账号登录，模型请求花他的套餐额度，不用 API key。依据是 OpenAI 的「Sign in with ChatGPT」里面向**开源、本机运行的 app** 的通道（[概览](https://developers.openai.com/siwc/token-sharing-open-source)、[注册与登录](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)、[模型与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)）。Filo 开源、只在本机运行，**不用申请**，第一次登录时自助注册；收费或托管的 app 才要填 OpenAI 的意向表。

**和现在的区别**：现在经 pi 登录，借用的是 Codex 命令行工具的客户端 id（`app_EMoamEEZ…`），请求发到非公开的 `chatgpt.com/backend-api`。OpenAI 的文档没有提到这种做法，新方案不再沿用。

| | 现在（pi） | 新方案 |
|---|---|---|
| 客户端身份 | Codex 命令行工具的客户端 id，授权页显示 Codex | Filo 自己的 `oaiapp_…` 客户端 id，授权页显示 Filo |
| 请求地址 | `chatgpt.com/backend-api` | `https://api.openai.com/v1/responses` |
| 用户的管控 | 和 Codex 混在一起 | ChatGPT 设置里单独列出 Filo，可以单独设每周用量上限、单独断开 |

**登录流程**（Rust 宿主 `accounts.rs`）

1. **主机标识**：每台机器第一次登录前生成一次并保存，推荐 `urn:ietf:params:oauth:jwk-thumbprint:…` 形式（也接受 `urn:uuid:…`、`did:key:…`）。它只用来区分机器，不是凭证。
2. **首次注册并授权**：打开浏览器访问 `https://auth.openai.com/api/accounts/authorize`，参数：
   - `client_id=dynamic_agent_client`（只用于首次注册，不要保存它）、主机标识 `ext_agent_host_id`、`agent_name_hint=Filo`；
   - PKCE（S256）；
   - 回调地址 `http://127.0.0.1:<随机端口>/<固定路径>`，**不能写成 `localhost`**；
   - 权限：`openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`，resource 为 `https://api.openai.com/v1`。
3. **保存**：回调返回这个账号专属的 `oaiapp_…` 客户端 id，和令牌一起存在 Filo 自己的密钥存储里（不再写 `~/.pi/agent/auth.json`）。以后换令牌、重新登录都用这个 id。
4. **检查授权结果**：换到的令牌里必须有 `chatgpt.tokens.use.direct`。用户在授权页选了「只登录、不共享套餐」时就没有它，这时界面提示「这个账号没有允许 Filo 使用套餐」，不把它当成可用的供应商。
5. **续期**：用刷新令牌在 `https://auth.openai.com/api/accounts/oauth/token` 换新的访问令牌，由模型代理在过期前处理。
6. **断开**：Filo 里删除账号时清掉本地令牌，并提示用户可以在 ChatGPT 的「设置 → 安全与登录 → 登录连接」里彻底移除授权。

**请求**（模型代理补令牌，agent 不碰）

- 供应商的请求格式是 `openai-responses`，代理把请求转到 `https://api.openai.com/v1/responses`，带 `Authorization: Bearer <访问令牌>`。
- 请求必须带 `store: false` 和 `stream: true`；流没有以 `response.completed` 结束就算失败。
- 模型列表：用同一个令牌请求 `GET https://api.openai.com/v1/models`，只保留 `visibility` 为 `list` 的模型。列表因账号而异，登录后和每次启动时刷新，经 `providers/set` 下发给 agent。

**额度与报错**

- 额度用完返回 `subscription_sharing_usage_limit_exceeded`，套餐不可用返回 `subscription_sharing_usage_unavailable`。这两种**不重试**，直接让回合失败，提示用户「ChatGPT 套餐额度已用完」或「这个账号的套餐不能用于 Filo」，并附「管理用量」链接（`https://chatgpt.com/settings/usage`）。如果设置了兜底模型，照常切换。
- 用户在 ChatGPT 设置里给 Filo 设的每周上限，是从同一份套餐额度里划出来的，不是额外额度。
- Business 套餐需要管理员在后台允许「使用 ChatGPT 套餐」，否则会返回不可用。

**界面**（按 OpenAI 的界面建议）

- 供应商设置里加「用 ChatGPT 登录」按钮。
- 第一次用套餐登录成功后，说明一次：请求会消耗 ChatGPT 套餐额度，可以在 ChatGPT 设置里管理。
- 模型选择处，套餐账号的模型标出「ChatGPT 套餐」，旁边放「管理用量」链接。

**迁移**：现在经 pi 登录 ChatGPT 的用户，切到新架构后要用新流程重新登录一次。旧的 `auth.json` 里的 Codex 令牌不迁移，也不删除（pi 命令行可能还在用）。

### 思考等级、缓存、重试

- **思考等级**：沿用 pi 的等级名（off、minimal、low、medium、high、xhigh、max），每种格式各自映射（Chat Completions 和 Responses 的 `reasoning_effort`，Anthropic 的思考预算）；按模型的映射表沿用 pi `models.json` 里的 `thinkingLevelMap` 写法，xhigh 和 max 只在映射表给出取值时才提供。模型不支持的等级不出现在 `model/list` 里。
- **提示缓存**：Anthropic 在系统提示末尾和历史的最后一条上打缓存断点；OpenAI 两种格式带稳定的缓存键（线程的会话 id）。上下文片段只在文字变化时才改系统提示（协议文档的约定），这是缓存命中的前提。
- **重试**：可重试的错误（429、5xx、连接中断）按退避重试，发 `retry/started`、`retry/ended`；ChatGPT 套餐的额度错误（`subscription_sharing_*`）除外，不重试；上下文超长时先压缩再重试一次，规则同 pi（见「上下文管理」）。

## 会话与上下文管理

### 会话格式：沿用 pi 的 JSONL v3

本机三种 CLI 的会话格式各不相同（在本机的会话文件上核对过）：

| | 结构 | 主要条目 |
|---|---|---|
| pi | JSONL，`id`/`parentId` 构成的树，一个文件内可以有多个分支 | `session` 头、`message`（user、assistant、toolResult、system）、`model_change`、`thinking_level_change`、`compaction`、`branch_summary`、`context_edit`、`custom`、`custom_message`、`label` |
| Claude Code | JSONL，`uuid`/`parentUuid` 构成的树 | `user`、`assistant`，以及大量簿记条目：`attachment`、`file-history-snapshot`、`custom-title`、`api-request` 等 |
| Codex | 按日期分目录的 `rollout-*.jsonl`，线性 | `session_meta`、`turn_context`、`response_item`（message、reasoning、函数调用及输出）、`event_msg` |

三者没有共同标准，任何选择都要靠转换器才能和别的 CLI 互通。在这个前提下沿用 pi 格式最划算：

- **旧会话零迁移**：Filo 现有的全部会话都是这个格式，换引擎后直接接着用。
- **和 pi 命令行双向互通**：在 Filo 里开的会话，用户仍然可以用 `pi --session <文件>` 在终端接着聊，反之亦然。前提是 Filo 只写 pi 认识的条目类型，自己的数据放在 `customType` 以 `filo.` 开头的 `custom` 条目里（pi 不会把 `custom` 条目放进模型上下文）。
- **表达能力是超集**：树结构能装下 Claude Code 的树和 Codex 的线性记录，导入时不丢结构。
- **自带上下文编辑的条目**：`system` 消息按名字增删提示片段（正好对应协议的上下文片段），`context_edit` 能在不改原始记录的情况下从后续上下文里删掉或替换某条内容，下面的「先剪后压」直接用它。

会话文件继续放在 pi 的会话目录（`~/.pi/agent/sessions/`，遵守 `PI_CODING_AGENT_DIR`），路径和命名规则与 pi 相同。目录由核心通过 `initialize` 的 `sessionsDir` 告诉 agent，agent 不写死。

### 与其他 CLI 互通：只导入

- **导入**：`thread/list` 的 `sources` 参数（`filo`、`claude-code`、`codex`）把 Claude Code 和 Codex 的会话也列出来，只读展示。用户在 Filo 里「继续」这类会话时，agent 把它转换成一个新的 pi 格式会话（头部记下来源路径），之后在新会话里继续。原文件不动。
- **不写回**：Claude Code 和 Codex 的会话格式是它们各自的内部格式，没有公开的兼容承诺，而且夹带大量只有它们自己理解的簿记条目（例如 Claude Code 的 `api-request`、`file-history-snapshot`），写回容易损坏对方的会话，不做。
- 导出仍然是 HTML 和 Markdown。

### 索引

列表、搜索和用量统计（现在 Rust 的 `sessions.rs`、`usage.rs` 每次都扫描全部 JSONL）改为查一个 SQLite 索引（`initialize` 下发的 `dataDir` 下的 `index.sqlite`，默认在 app 数据目录的 `agent/` 里）。索引只是缓存：按文件大小和修改时间增量更新，删掉后可以从 JSONL 完整重建，会话的唯一真实来源仍是 JSONL。

### 上下文管理

- **分段系统提示**：基础提示、上下文片段、工具说明、技能清单各占一个 section，写成 pi 的 `system` 消息；片段变化时只追加一条修改那一段的 `system` 消息。
- **先剪后压**：上下文接近上限时，先用 `context_edit` 剪掉低价值的内容，再考虑整段压缩：
  1. 后来被改写或重新读过的文件，旧的读取结果替换成一行说明（「此处的 `a.js` 内容已过时，见后文」）；
  2. 超大的命令输出只保留头尾，全文落盘，结果里给出路径（截断上限沿用 pi：2000 行或 50 KB，先到先算）。
  剪完仍超过阈值才做摘要压缩。原始记录始终完整，界面和导出看到的都是原文。
- **摘要压缩**：触发条件、切分点和摘要格式沿用 pi（`contextTokens > contextWindow - reserveTokens`，默认保留最近约 2 万 token；结构化摘要：目标、约束、进展、关键决定、下一步），写成 pi 的 `compaction` 条目，旧会话里 pi 生成的压缩条目照常生效。
- **线程间的上下文继承**：`thread/start` 的 `seed`，用于项目主控派执行 agent、中控转交动手等场景：

  ```jsonc
  "seed": { "fromThread": "lead-r42", "upToItem": "a1b2c3d4", "mode": "summary" }   // mode: summary | full | none
  ```

  `full` 把来源线程到该条目的分支复制进新会话（等同 pi 的 fork，头部记 `parentSession`）；`summary` 先用来源线程的模型生成一段交接摘要再作为新线程的第一条隐藏上下文。由 agent 做而不是由 app 拼文字，是因为 agent 手里有完整的投影后上下文和 token 估算，能控制交接内容的长度。

## 内置工具

工具名称和参数沿用 pi（`read`、`write`、`edit`、`bash`、`grep`、`find`、`ls`），旧会话里的工具调用和现有提示词不用改。

| 工具 | 实现要点 |
|---|---|
| `read` | 文本按行号分页，图片转成图片内容；截断规则同 pi |
| `write`、`edit` | `edit` 要求 `oldText` 在文件中唯一匹配，支持一次多处；执行前发 `tool/permission`（核心在那里判定批准、取锁、记原内容），完成后附上 `fileChange` |
| `bash` | macOS/Linux 用系统 bash，Windows 用 Git Bash；输出流式发 `tool/progress`；完整输出超出上限时落盘 |
| `grep`、`find`、`ls` | 用 ripgrep 的库在进程内实现，遵守 `.gitignore` |

### 工具归类与路径提取

agent 在每次工具调用前给出 `kind` 和 `paths`，供核心判定：

| 工具 | `kind` | `paths` |
|---|---|---|
| `read`、`grep`、`find`、`ls` | `read` | 目标文件或目录 |
| `write`、`edit` | `write` | 目标文件 |
| `bash` | `exec` | 尽量从命令里提取（重定向目标、`rm`/`mv`/`cp` 等的参数），提取不到留空 |
| 浏览器、电脑操作的 MCP 工具 | `browser`、`computer` | 无 |
| 其他 MCP 工具 | `other` | 无 |

路径一律转成绝对路径并解析符号链接（对还不存在的文件，解析它所在的目录）。命令的完整判定（只读命令识别、项目外修改、移动或删除项目文件夹）在核心里做，规则就是现在的 `approval.js`、`scope.js`、`windows-scope.js`，所以 agent 这里的路径提取只是辅助，提取不全不影响安全。

## 宿主工具、MCP 与技能

- **宿主工具**：按协议文档，定义随 `thread/start` 下发，调用转成 `hostTool/call` 等 app 回答，没有超时。
- **MCP**：agent 是 MCP 客户端，按 `thread/start` 的 `mcpServers` 启动 stdio 服务器。配置完全相同的服务器在多个线程间共享一个子进程；服务器需要用户输入时走 `user/input`。浏览器操控和电脑操作的外壳带着线程自己的 `FILO_BROWSER_OWNER` 等环境变量（取 `threadId`），配置因线程而异，所以每个用到它们的线程各起一个，标签页和窗口的归属按线程区分。
- **技能**：扫描下发的技能目录，读取 `SKILL.md` 的 frontmatter，把名称和描述列进系统提示，正文由模型按需用 `read` 读取，方式同 pi。

不内嵌 JS 运行时：现有桌面扩展的职责在本方案里分别去了核心（批准、锁、命令名额、改动统计、中控、项目主控、联网搜索、项目地图）和 MCP（浏览器、电脑操作），没有剩下需要在 agent 里跑 JS 的部分。以后如果要支持第三方扩展，走 MCP 或宿主工具，不在 agent 进程里执行第三方代码。

## 性能目标

以下是目标，M1 和 M5 各做一次实测，结果补进本文。

| 指标 | 现在（pi） | 目标 |
|---|---|---|
| 每个线程的常驻内存（不含历史） | 一个 pi 进程 80～200 MB | 1 MB 量级 |
| 新线程就绪 | 启动一个 Bun 进程并加载扩展 | 50 ms 以内 |
| 同时运行的线程 | 最多 8 个 pi 进程（主界面 1 个 + 后台 7 个） | 只受供应商名额和命令名额限制，100 个空闲线程无压力 |
| 安装包里的引擎 | 每个架构一份 pi 运行目录 | 一个 `filo-agent` 可执行文件，macOS 上为通用二进制 |
| 会话列表和搜索 | 每次扫描全部 JSONL | 查索引，增量更新 |

## 里程碑

每一步都能单独验证。在 M6 切换之前，现有的 app 继续直接用 pi，不动。

| 里程碑 | 内容 | 验证 |
|---|---|---|
| M1 骨架 | `agent/` workspace；rpc（`initialize`、`thread/start`、`thread/close`、`turn/start`、`turn/abort`）；单线程模型循环；`openai-completions` 流式；`read`、`write`、`edit`、`bash`、`grep`、`find`、`ls`；写 pi 格式会话 | 一个命令行测试脚本经 stdio 跑通「读文件、改文件、跑命令」；生成的会话能被 `pi --session` 打开并继续 |
| M2 模型 | `openai-responses`、`anthropic-messages`；思考等级；图片输入；重试；提示缓存；用量和费用；接入模型代理 | 三种格式各用录制的流式响应做回放测试；对真实服务各跑一次冒烟测试 |
| M3 会话 | `thread/resume`、`list`、`read`、`search`、`usage`、`rename`、`delete`、`fork`、`forkPoints`、`export`、`stats`；SQLite 索引；v1/v2 迁移；摘要压缩、先剪后压 | 用本机现有的 pi 会话做黄金测试：agent 投影出的上下文与 pi 的 `get_messages` 一致 |
| M4 工具许可 | `kind` 归类、路径提取（含 Windows 路径）、`tool/permission` 往返（允许、拒绝、迟迟不答、被 `$/cancelRequest` 撤回）、`fileChange` | 用一个模拟核心的测试脚本覆盖这几种回答；拒绝的理由原样回到模型；撤回后工具不执行 |
| M5 多线程 | 多线程并发、宿主工具、`user/input`、MCP 客户端、技能、steer/followUp 排队、`seed`、故障隔离 | 50 个线程并发的压力测试；单线程 panic 不影响其他线程；中止回合后无残留子进程 |
| M6 切换 | app 侧按协议文档改造完成（核心进程、界面协议、每个线程一份状态、核心看管 `filo-agent`），一次切过去；不保留「使用 pi 引擎」开关，回退靠装回上一个版本 | 协议文档「验收」一节全部通过 |
| M7 收尾 | 去掉 pi 路径、`prepare-pi.js` 和 `src-tauri/desktop/` 下的扩展；Claude Code、Codex 会话导入 | 安装包不含 pi；导入的会话能继续 |

M6 的 app 侧改造与 agent 无关，可以和 M1～M5 并行，期间用只实现协议、不接模型的假 agent 开发和测试。不做 pi 适配器（协议文档「切换方式」）：因为会话格式和目录不变，装回上一个版本就能回退，不丢记录。

## 待定

- **首批 OAuth 供应商**：除 ChatGPT 套餐外还要哪些。每加一家都是 app 侧（代理 + `accounts.rs`）的工作。
- **ChatGPT 套餐的几处细节，开工前对照 OpenAI 文档全文核实**：哪些套餐能用（帮助中心写 Go、Plus、Pro、Business，快速入门只写 Plus、Pro）；有没有撤销令牌的接口；有没有强制重新授权的参数；Plus 有没有 5 小时用量限制；额度用完时的 HTTP 状态码；哪些 Responses 功能不支持（有摘要提到图片生成、托管的 MCP 等不可用）。
- **pi 命令行互通要保持多久**：如果以后不再在意用 `pi` 打开 Filo 的会话，可以在 pi 格式上加 Filo 自己的条目类型，或换成自己的格式（旧会话由 `filo-session` 继续读取）。
- **会话目录**：继续放在 `~/.pi/agent/sessions/`，还是迁到 app 数据目录（和核心的 `core/`、agent 的索引放在一起）。前者保持与 pi 互通、回退到旧版本不丢记录；后者目录统一。迁走的话，由核心改 `initialize` 的 `sessionsDir`，agent 不用改。
- **远程 SSH 项目**：`filo-agent` 是单个静态链接的可执行文件，比 pi 更容易传到远端，`expansion-plan.md` 第 7.3 节可以改为上传它。是否把它列进 M7。
