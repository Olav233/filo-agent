# Rust agent：用 Rust 自研 Filo 的 agent 引擎

状态：设计，待评审。本文是 `agent-protocol.md` 里 agent 一侧的实现方案，回答了语言、会话格式和旧会话迁移三个问题。协议以 `agent-protocol.md` 为准，本文用到的协议内容（`providers/set`、`seed`、`sources`、`initialize` 的目录参数）已经写进协议文档。

## 目标

1. **替换 pi**：Filo 不再内置 pi 的 Bun 运行时，所有 agent 线程由一个 Rust 进程（下称 `filo-agent`）承载，对上只说 Filo 协议。
2. **多 agent 原生支持**：一个进程跑任意多个线程。线程很便宜，彼此隔离，共享连接池和 MCP 子进程。编排（中控、项目主控、派发）以及批准、文件锁、命令名额都在 app 的核心进程里。
3. **会话与上下文管理**：沿用 pi 的会话格式，保证旧会话和 pi 命令行都能直接用；在这个格式上加上分段的提示缓存、先剪后压的压缩和线程间的上下文继承。
4. **性能与资源占用**：去掉每个 agent 一个 Bun 进程（每个 80～200 MB）的开销。

不做：在 agent 里内嵌用来运行扩展的 JS 运行时（程序化工具调用的沙箱是唯一例外，见「程序化工具调用（PTC）」）、兼容 pi 的扩展 API、TUI、pi 的打印模式和 JSON 模式。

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

### 模型请求格式

| `api` | 用于 | 说明 |
|---|---|---|
| `openai-completions` | OpenAI 兼容的 Chat Completions 服务（DeepSeek、本地 llama.cpp/Ollama 等） | 名称沿用 pi，旧会话里的 `api` 字段可以直接对上 |
| `openai-responses` | OpenAI Responses，包括用 ChatGPT 套餐登录的账号 | 套餐账号走正式的 `https://api.openai.com/v1/responses`，见「ChatGPT 套餐登录」 |
| `anthropic-messages` | Anthropic Messages 及兼容服务 | |
| `google-generative-ai` / `google-vertex` | [Gemini](https://ai.google.dev/api/generate-content) 与 [Vertex](https://cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1/projects.locations.publishers.models/streamGenerateContent) | 共用内容编码，保留原模型的[签名](https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures)。密钥或[服务账号短期授权](https://developers.google.com/identity/protocols/oauth2/service-account)由宿主处理 |
| `bedrock-converse-stream` | [Amazon Bedrock](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html) | 宿主支持 [API Key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys-use.html) 和 [SigV4](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html)。模型层解析 [Amazon EventStream](https://smithy.io/2.0/aws/amazon-eventstream.html) 二进制帧并检查校验码 |
| `azure-openai-responses` / `azure-openai-completions` | [Azure OpenAI](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses) | 宿主区分 Azure 认证头、部署名和地址，模型层复用已有格式 |
| `mistral-conversations` | [Mistral Chat Completions](https://docs.mistral.ai/api/endpoint/chat) | 沿用旧目录标识，转换工具调用编号、混合内容以及工具历史 |
| `pi-messages` | Radius | 专用请求编码与流式事件解析，按原始顺序恢复工具结果 |

旧客户端专用协议也采用 Rust 原生实现，范围包含 Google Gemini、Vertex AI、Amazon Bedrock、Azure OpenAI、Mistral 等。请求体相同但认证、地址或签名不同的服务共用模型格式，差异留在宿主的供应商路由。请求或响应格式不同的服务保留自己的转换和流式解码。各格式统一解析成同一组流事件（文字、思考、工具调用参数增量、用量、停止原因），模型循环只认这组事件。各项验收情况见迁移对照。

### 请求走模型代理

桌面内置供应商按服务分组，首次选择由静态目录中的默认模型定位协议、地址及整组模型。普通服务先填 API Key。云服务只额外收集必要的资源信息。多协议服务默认包括同一服务的所有协议。在高级设置中可以选择单一协议。自定义服务直接显示完整表单。替换密钥沿用供应商标识、已保存的模型和角色选择。

一条供应商配置只保管一份凭据。宿主按内置目录把其他协议限定到当前 HTTPS 来源和服务路径，云服务保留账号、网关及资源名。按协议选择不同的认证请求头，账号续期、并发限制和限流暂停由同一组请求共享。Agent 按供应商和模型 ID 解析一次请求格式，同一格式的模型复用同一个本机代理端点。没有协议覆盖时沿用供应商的主协议。

核心给新中控对话取标题时，可通过 `model/complete` 发起独立的短文本请求。请求复用目录中已注册的代理，不能指定外部地址。它不进入线程的消息队列，不使用工具或历史，不自动重试，不计入主回合的本地用量统计。

按协议文档，agent 不读密钥。核心用 `providers/set` 下发供应商与模型目录，每个供应商的地址指向 app 的模型代理，附一个短期令牌。代理负责：

- 补上 API Key 或 OAuth 访问令牌，刷新过期的 OAuth 令牌；
- 每个供应商的并发名额和 429 暂停（协议文档「并发与上限」）；
- 记录用量。

Agent 在回合开始时取得当前供应商条目，回合内的请求、重试与压缩沿用该条目。宿主编辑兼容 API 供应商时保留稳定的供应商 ID，给新版配置登记单独的本机代理地址。模型目录只发布当前配置的地址，旧地址供已取得条目的回合继续使用。停用或删除某家供应商时移除它的代理地址。

因此 **OAuth 的实现在 app（代理 + `accounts.rs`）里，不在 agent 里**。agent 只需要知道某个供应商用哪种请求格式、要带哪些额外请求头。ChatGPT 套餐见下一节。其余授权按旧客户端的供应商清单和官方允许的接入方式逐家迁移。

GitHub Copilot、Kimi、xAI、Meta 和 Radius 的设备授权按供应商分别读取打包时编入宿主的 Filo 公开客户端 ID。仅对已配置且地址、协议匹配的服务显示登录按钮。未配置时仍可填写 API 凭据。登录只由用户发起。宿主限制授权端点，等待用户确认并按服务器要求轮询，成功后把凭据存入系统安全存储。界面临时显示验证码，核心与 Agent 都不接触设备授权码和刷新令牌。

宿主在 macOS 上使用 Filo 本机数据目录中的明文文件，目录 0700、文件 0600。旧钥匙串项目保留，重新填写或登录后在本机保存。在 Windows 上，模型和联网搜索、ChatGPT 套餐、远程 MCP 凭据使用当前用户的 DPAPI。每条密文保存在 Filo 的本机应用数据目录，写入成功后原子替换，普通配置只引用凭据标识。解密失败时用户重新登录或填写凭据。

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
- **提示缓存**：Anthropic 在系统提示末尾和历史的最后一条上打缓存断点；OpenAI 两种格式带稳定的缓存键（线程的会话 id）。上下文片段只在文字变化时才改系统提示（协议文档的约定），这是缓存命中的前提。请求布局的规则见下面「前缀稳定」。
- **重试**：可重试的错误（429、5xx、连接中断）按退避重试，发 `retry/started`、`retry/ended`；ChatGPT 套餐的额度错误（`subscription_sharing_*`）除外，不重试；上下文超长时先压缩再重试一次，规则同 pi（见「上下文管理」）。
- **兜底模型**在当前模型最终失败时至多切换一次。供应商额度耗尽可直接切换，可重试错误用完重试次数后再切换。用户中止和会话落盘错误直接结束。Agent 保存模型变更，保留已完成的对话和工具结果，用兜底模型的上下文窗口继续原回合。失败流中未完成的工具调用不执行。核心收到唯一的 `turn/settled` 后完成需求与回报。

### 前缀稳定

缓存只能命中到第一个不同的字节为止。规则（`docs/decisions.md`，2026-12-10）：

- 会变的内容只能追加在不变的内容之后。工具声明、工具目录和技能目录在一个压缩窗口（两次压缩之间）内保持逐字节不变，窗口内的变化用追加在最新输入后的通知告知，下一次压缩后再重新规划（见「宿主工具、MCP 与技能」）。
- 发给模型的 JSON 字段顺序固定，不依赖 `HashMap` 的遍历顺序。
- 回放测试拼出相邻两轮的请求，断言前缀逐字节相同，失败时报告第一个不同字节的位置。覆盖片段不变、片段变化、开关工具、技能变更、MCP 增删。
- 每轮记录缓存读、缓存写和未缓存输入的 token 数，按线程累计命中率。长会话里缓存输入占比低于 90% 时作为问题排查。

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
- 会话导出共用同一份日志。Markdown 沿当前分支保留完整对话和压缩位置，工具调用仅列名称以及命令、路径或模式的首行摘要，最多 160 个字符。手动执行的命令保留输出。HTML 按日志中的父子关系生成离线会话树，保留标记、图片、思考、工具输出和分支，默认显示当前分支。两者都只提取展示字段，跳过隐藏输入、系统提示、请求头和供应商内部状态。HTML 对写入操作保留正文，对编辑结果只取展示用的补丁或旧格式差异。按同一分支最近的助手调用和编号关联结果，用条目序号和调用位置代替原始工具编号。
- 离线 HTML 的会话统计按所有可见记录计算，存在分支时另列当前路径的统计。缓存读写单列，费用优先使用每条记录的总额，缺失时回退到各分项之和。筛选和搜索只改变目录。HTML 模板和浏览器脚本由引擎内嵌，使用桌面端已有的 Marked 和 Highlight.js。脚本构建时附带两者的许可文本。页面把原始标签显示为文本，图片只接受内嵌的栅格数据，外部图片仅显示链接。

### 索引

列表、搜索和用量统计（现在 Rust 的 `sessions.rs`、`usage.rs` 每次都扫描全部 JSONL）改为查一个 SQLite 索引（`initialize` 下发的 `dataDir` 下的 `index.sqlite`，默认在 app 数据目录的 `agent/` 里）。索引只是缓存：按文件大小和修改时间增量更新，删掉后可以从 JSONL 完整重建，会话的唯一真实来源仍是 JSONL。

首页热图和设置中的使用统计共用会话索引。每个文件缓存助手回复的条目 ID、毫秒时间和非零用量。优先取消息时间，缺失时取条目时间。优先取总量，缺失或为零时累加输入、输出及缓存读写。旧索引缺少这些字段时，从对应日志重建该行。预览宿主通过核心读取聚合结果。

单个会话的新增用量排除继承的历史，日历则保留各副本中的回复，按毫秒时间与条目 ID 去重，再按查询时的本地时区分日。归档保留文件，删除最后一份副本才移除对应回复。独立用量条目只进常规统计。Agent 启用已有 chrono 的 `clock` 功能读取本地时区。

桌面分类估算沿用旧版口径。根据当前分支的会话投影，先应用压缩检查点、内容替换和删除，再计算六类文本长度。各类按每 4 个 UTF-16 代码单元估算 1 个 token，分别向上取整，每张图片折算为 4,800 个代码单元。工具结果只计内容，排除详情里的补丁、手动命令的 `!!` 输出和仅展示的图片。同名工具和提示片段保留最后生效的定义。项目地图和旧版项目指令归到项目类，技能目录归到技能类。界面分类仅用于展示，不影响压缩和重试。

成功的 `write` 和 `edit` 将目标路径与增删行统计保存在 `toolResult.details.fileChange`，沿用 Pi 旧版扩展的字段。`run_code` 的子调用在已保存的 `childCalls` 审计记录中保留同一统计。历史投影可以按实际分支重建摘要，文件快照由核心在批准后的执行期间暂存。

### 上下文管理

- **仅展示的附件**：标记 `displayOnly` 的图像写在用户消息前的 `filo.attachments` 自定义条目中，通过用户条目编号及内容序号定位。`thread/read` 把这些图像还原到用户项的 `input`，分支和重启沿用日志中的条目。HTML 导出复用相同的还原逻辑，仅内嵌允许显示的图片，不附加图片来源路径。明确标为隐藏的附件记录不参与还原。模型投影跳过此类自定义条目，普通图文仍使用 Pi 的用户消息格式。
- **分段系统提示**：基础提示、上下文片段、工具说明、技能清单各占一个 section，写成 pi 的 `system` 消息；片段变化时只追加一条修改那一段的 `system` 消息。
- **先剪后压**：上下文越过软线（见下面「何时压缩」）时，先用 `context_edit` 剪掉低价值的内容，再考虑整段压缩：
  1. 后来被改写或重新读过的文件，旧的读取结果替换成一行说明（「此处的 `a.js` 内容已过时，见后文」）；
  2. 超大的命令输出只保留头尾，全文落盘，结果里给出路径（截断上限沿用 pi：2000 行或 50 KB，先到先算）。
  剪完仍超过阈值才做摘要压缩。原始记录始终完整，界面和导出看到的都是原文。
- **何时压缩**：`Lmax = 上下文窗口 − min(最大输出, 窗口 / 4)`。所有角色的软线是 `0.6 × Lmax`，硬线是 `0.95 × Lmax`；硬线高于 3 万 token 时，间隔不足则提前软线。硬线不超过 3 万 token 时，沿用 60% 和 95%。（`docs/decisions.md`，2026-12-10）
- **实际窗口**：模型目录的上限、用户给该模型选择的档位，以及线程单独指定的上限取最小值。Agent 在请求前、兜底或超长恢复、生成检查点时按实际模型计算预算。在途的模型请求沿用启动时取得的模型配置。
- **两种模式**：`thread/start`、`thread/configure` 的 `compaction.mode`，默认 `background`。
  - `background`（无感）：越过软线后，在后台为切点之前的部分生成摘要，主对话照常使用未压缩的上下文；摘要完成后只在下一轮开始前替换。压缩期间新产生的对话位于保留起点和压缩条目之间，按 pi 的投影规则原样保留。
  - `blocking`（阻塞）：越过软线后，在下一次请求模型之前同步压缩，回合等压缩完成。
- **摘要压缩**：切点沿用 pi（保留最近约 2 万 token，不切在工具结果上，单个用户跨度超长时分两段摘要再合并）。摘要请求沿用主会话的请求前缀（同一模型），只在末尾追加生成检查点的指令，让历史部分命中缓存。摘要用 8 段格式：Goal、Constraints & Preferences、Completed Work、Current State、Blockers、Key Decisions、Pending User Asks、Critical Context & Relevant Files，保留实际跑通的命令和试过但失败的路径，写明「后面的历史优先」，摘要后原样附上最近几条用户输入，长度不超过 `min(0.2 × 软线, 25k)` token。摘要写成 pi 的 `compaction` 条目，pi 照常能打开，旧会话里 pi 生成的压缩条目照常生效。
- **查回原文**：agent 提供一个查回本会话原始记录的工具（搜索、按条目读取），弥补摘要的损失。
- **手动压缩**：核心代表空闲会话调用 `thread/compact`，Agent 尝试在最近保留段前写入摘要检查点。会话读取与导出继续使用完整的原始记录。核心在结果返回前占用该会话的写入操作，其他线程继续运行。
- **压缩失败**：一律不替换，原始记录不动，主对话不中断。
  - 模型调用失败：后台按退避重试，最多 2 次；仍失败就等下一轮再试，并发出带错误的 `compaction/completed`。
  - 摘要不合格（缺段、超长、格式不对）：重试一次，仍不合格就丢弃。
  - 压缩请求本身超出窗口：先剪，再分两段摘要后合并。
  - 到了硬线还没压完：先剪；仍超过就等压缩完成；压缩彻底失败时，用不调用模型的兜底：只保留系统提示、约束清单和最近一段原文，并在开头说明更早的内容可用查回工具检索。
  - 只有单条消息本身就超过窗口时，回合才失败。
- **线程间的上下文继承**：`thread/start` 的 `seed`，用于项目主控派执行 agent、中控转交动手等场景：

  ```jsonc
  "seed": { "fromThread": "lead-r42", "upToItem": "a1b2c3d4", "mode": "summary" }   // mode: summary | full | none
  ```

  `full` 把来源线程到该条目的分支复制进新会话（等同 pi 的 fork，头部记 `parentSession`）；`summary` 先用来源线程的模型生成一段交接摘要再作为新线程的第一条隐藏上下文。由 agent 做而不是由 app 拼文字，是因为 agent 手里有完整的投影后上下文和 token 估算，能控制交接内容的长度。

  桌面消息操作用 `full` 的 `position` 选择复制范围。`at` 把所选回答对应的完整工具结果一并复制。`before` 截在用户问题之前，原问题及其附件由核心交还输入框。分支保存独立的会话文件，头部的 `filo.inheritedCount` 标记继承记录，使累计使用量只记新调用。

## 内置工具

工具名称和参数沿用 pi（`read`、`write`、`edit`、`bash`、`grep`、`find`、`ls`），旧会话里的工具调用和现有提示词不用改。

`edit` 匹配时把换行统一为 LF，忽略文件开头的 UTF-8 BOM。每项替换均须唯一匹配原文，各项互不重叠。写回时保留 BOM 和替换范围外的原始字节，插入行跟随所在行的换行格式。全部替换未改变文本时返回错误。写入前用同一次行差异计算得到增删统计和带四行上下文的统一差异。差异放在工具结果的 `details` 中，供界面和历史回读使用。发送给模型的工具结果正文保留路径和增删数。`write` 沿用整份新内容预览。

用户的 `!` 和 `!!` 命令复用 Bash 工具的进程执行、输出收集和取消功能。线程按顺序记录 `bashExecution` 消息，沿用 Pi 会话格式。长输出保存首尾节选和截断状态，完整输出临时文件随线程关闭清理。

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
| `run_code` | 本身不归类；沙箱里的每次调用按各自的工具归类 | 同左 |

路径一律转成绝对路径并解析符号链接（对还不存在的文件，解析它所在的目录）。命令的完整判定（只读命令识别、项目外修改、移动或删除项目文件夹）在核心里做，规则就是现在的 `approval.js`、`scope.js`、`windows-scope.js`，所以 agent 这里的路径提取只是辅助，提取不全不影响安全。

## 宿主工具、MCP 与技能

- **宿主工具**：按协议文档，定义随 `thread/start` 下发，调用转成 `hostTool/call` 等 app 回答，没有超时。
- **MCP**：agent 用 RMCP 按 `thread/start` 的 `mcpServers` 启动 stdio 服务器，或连接 Streamable HTTP 端点。相同项目中配置相同的线程可以共享客户端。浏览器操控和电脑操作的外壳用各自的 `FILO_BROWSER_OWNER`，标签页和窗口归属到线程。服务器需要用户输入时走 `user/input`。单个布尔字段用确认，单个普通字符串用短文本，单个字符串枚举用选项，复杂表单用 JSON 编辑框。引擎按原字段名组装答案，再按服务器给出的模式校验。URL 确认中的否表示拒绝，表单中的否是有效的布尔答案。
- **HTTP 会话和失败**：远程配置使用 RMCP 的 JSON、SSE、会话编号和取消支持。Agent 对已失效的会话重新连接并重跑工具发现，工具调用交回原始结果或错误。中止时由 SDK 发送 `notifications/cancelled`。连接状态发布为已连接、待授权或不可用，通过核心更新设置目录。
- **启停与重连**：个人和可信项目的偏好保存在 Filo 设置。核心在空闲边界更新线程的服务绑定。最后一个使用线程移除绑定后释放共享连接。手动重连在连接空闲时关闭并重新发现工具。共享连接已有调用时，重连请求返回忙，当前调用按原许可继续。
- **MCP OAuth**：Rust 宿主为采用 OAuth 的服务器提供仅监听回环地址的 HTTP 转发。宿主验证本机路由凭据，在受信的远程地址上加上访问令牌并流式转发。Agent 仍用 Streamable HTTP 发现和调用工具，核心继续逐次审批。用户从设置启动 OAuth 授权码流程，宿主校验 `state`、发行方和 PKCE S256。本地账号对应配置中的服务器名称、地址和有效连接参数。凭证按上文平台规则独立存储，同一账号串行续期，先保存轮换令牌再发给服务端。退出删除本机账号凭证。
- **工具声明与按需加载**：内置工具和宿主工具沿用各角色的声明规则。MCP 尊重服务级和单工具的暴露设置。隐藏工具从可调用目录移除，`codemode` 与 `deferred` 进入 Filo 的按需目录。可直接声明的工具总量以 27.5k 估算 token、64 个和上下文窗口的 15% 为上限，优先保留预算能容纳的显式 `direct` 工具。按需目录按服务器分组，最多 2k 估算 token。模型用 `tool_search` 查找，用 `mcp_invoke` 调用，同样经过参数校验与核心审批。接收动态 MCP 配置的项目线程从首轮保留这两个入口，方便窗口内查找新启用的工具。
- **工具列表冻结**：工具声明和工具目录在压缩窗口内不变。窗口内新增的工具只能通过搜索使用，已移除的工具被调用时返回「不可用」，变化用追加通知告知；下一次压缩后按当时的工具重新规划。`thread/configure` 修改 `tools` 也按这个规则生效。（`docs/decisions.md`，2026-12-10）
- **MCP 资源**：Agent 从初始化响应读取资源能力，提供 `list_mcp_resources`、`list_mcp_resource_templates` 和 `read_mcp_resource`。指定服务器时保留原始分页游标，聚合时逐个服务器取完整页。它们遵守服务开关、暴露设置和工具冻结。读取按 URI 请求对应 MCP 服务，文本和图片进入工具结果，其他二进制内容保存到线程的临时目录。工具返回的资源链接携带服务器和 URI。只读 HTTP 请求遇到短暂服务器故障或失效会话可以重试一次。
- **技能**：扫描下发的技能目录，读取 `SKILL.md` 的 frontmatter，正文由模型按需用 `read` 读取，方式同 pi。系统提示里的技能目录有预算：所有技能都列出名称，描述按近 30 天、随时间衰减的使用频率排序，填入「上下文窗口的 2%」与「5000 token」中较小的预算；使用次数在模型读取 `SKILL.md` 时记入 agent 的索引。目录和工具列表一样在压缩窗口内冻结。
- 桌面宿主也可直接下发已发现的 Markdown 技能文件。沿用 Pi 的名称缺省规则，从技能文件所在目录取名。核心为用户显式选择的首个技能展开正文，Agent 继续使用原有的按需读取、模型可见性和频率统计。
- **Pi 的技能和模板来源**：桌面宿主解析个人和可信项目显式配置的资源路径，以及已有包中的 `pi.skills` 与 `pi.prompts`。项目配置、项目常规目录、个人配置、个人常规目录和包按 Pi 的同名优先级选一份。项目中的普通包声明可替换同一包的个人声明，`autoload: false` 则在个人包上应用项目选择。npm 缓存需满足声明的版本范围。个人配置明确声明的 npm 包若在托管目录不存在，可只读查找常规 [npm 全局目录](https://docs.npmjs.com/cli/v11/configuring-npm/folders/)或配置使用的 [Bun 全局目录](https://bun.sh/guides/install/from-npm-install-to-bun-install)。名称需匹配包清单。项目声明不回退到全局包。第三方扩展按已有的宿主工具与 MCP 方案交接。
- **自定义全局目录**　宿主只解析个人配置 `npmCommand` 中的参数。直接调用、`--` 后的命令或只有一个明确包管理器的包装命令均可识别。npm 的 `--prefix`、pnpm 的 `--global-dir` 或 `--config.global-dir` 优先于 `env` 指定的目录，再考虑进程环境和默认值。只识别 `npm_config_prefix`、`NPM_CONFIG_PREFIX`、`PNPM_HOME`、`BUN_INSTALL` 这几个安装位置。显式目录必须使用绝对路径。无法判断管理器、目录值缺失或相对路径均跳过全局回退。pnpm 11 只查当前链接指向的直接依赖。没有 v11 目录时查旧版 `5/node_modules`。不执行用户配置中的任何命令。

不内嵌用来运行扩展的 JS 运行时：现有桌面扩展的职责在本方案里分别去了核心（批准、锁、命令名额、改动统计、中控、项目主控、联网搜索、项目地图）和 MCP（浏览器、电脑操作），没有剩下需要在 agent 里跑扩展的部分。以后如果要支持第三方扩展，走 MCP 或宿主工具，不在 agent 进程里执行第三方代码。程序化工具调用的沙箱只运行模型写的代码，是唯一的例外（见下一节）。

## 程序化工具调用（PTC）

（`docs/decisions.md`，2026-12-10）

- **做什么**：`run_code` 工具让模型写一段 JavaScript，在沙箱里并发调用 `tools.*`，在沙箱里过滤和汇总中间结果，只把最终结果带回上下文。一次请求完成多步，减少请求次数，也减少进入历史的中间输出。
- **沙箱**：编译成 WebAssembly 的 QuickJS，不能访问文件、网络和进程，限制执行时间和内存。具体用哪个库，实现时核实；如果安装包增大太多，退回原生 QuickJS，并按决策点重新讨论。
- **工具在沙箱里的样子**：用紧凑的 TypeScript 类型签名描述，不发完整的 JSON Schema。每次调用照常校验，照常发 `tool/permission`，事件带 `parentToolCallId`。单次调用失败时，以结构化的错误值返回，不影响同批其他调用的结果。用户交互、技能加载、`tool_search` 和宿主工具留在顶层。
- **脚本中的 MCP**：开启 PTC 的 MCP 线程可通过 `tools.mcp_invoke` 调用已查到的通用工具，并通过三个资源工具列出或读取。适合沙箱结果预算的结构化数据出现在 `result.data`。每个远程子调用由核心单独审批，浏览器和电脑操作继续经过各自的脚本接口。
- **浏览器和电脑操作**：沙箱里提供 `page`（浏览器）和 `desktop`（电脑操作）两组接口，包装浏览器 MCP 和 Cua 适配层提供的「按角色、名称、文字定位并自动等待」的动作。每一步都对着当前的页面或界面重新查找，中间读到的数据留在沙箱里。
- **按任务开启**：`thread/start` 的 `ptc` 参数由核心按角色决定，线程开始时定好，中途不切换。先给只读调研的执行 agent、浏览器和电脑操作任务、文档类任务开启；修改代码的执行 agent 和中控先不开。

### 本机实现与回放（2026-12-11）

- QuickJS 2026-06-04 用 WASI SDK 34 编译成 Wasm，Agent 内嵌生成文件，用 Wasmi 2.0.5 解释执行。沙箱没有 WASI 文件描述符和主机环境，时钟桩固定返回零。Wasm 内存上限 16 MiB，其中 QuickJS 堆限制 8 MiB。另有 Wasm 指令数量上限、120 秒整段期限和 64 次子调用上限。
- 子调用只使用本线程已提供的内置工具，读取可并发，修改和命令按顺序执行。单个调用按 `{ok:true,text}` 或 `{ok:false,error}` 返回。最终结果进入模型历史，子调用的工具名、编号和是否出错保存在父调用的审计字段。传输过程可通过脱敏协议录像追溯。
- 本机合成模型按文件内容依次找出后续文件。两组读取同样的三份文件，汇总都是 21。常规调用发出 4 次模型请求、请求体共 5,176 字节，脚本组发出 2 次、共 4,026 字节。字节数取 HTTP 请求体的实际长度。真实模型 token、任务质量和发行包体积尚未测量。
- Bun 核心的受信任配置可以给只读执行线程打开 PTC，默认关闭。已演练子调用被拒、等批准时中止、迟到批准，以及沙箱不可直接访问主机、耗尽指令和超出内存。桌面没有启用这个设置，浏览器与电脑操作接口仍依赖对应 MCP 服务接入。

## 性能目标

以下是目标，M1 和 M5 各做一次实测，结果补进本文。

| 指标 | 现在（pi） | 目标 |
|---|---|---|
| 每个线程的常驻内存（不含历史） | 一个 pi 进程 80～200 MB | 1 MB 量级 |
| 新线程就绪 | 启动一个 Bun 进程并加载扩展 | 50 ms 以内 |
| 同时运行的线程 | 最多 8 个 pi 进程（主界面 1 个 + 后台 7 个） | 只受供应商名额和命令名额限制，100 个空闲线程无压力 |
| 安装包里的引擎 | 每个架构一份 pi 运行目录 | 一个 `filo-agent` 可执行文件，macOS 上为通用二进制 |
| 会话列表和搜索 | 每次扫描全部 JSONL | 查索引，增量更新 |

### M5 本机实测（2026-12-10）

在 macOS 27.2.1 arm64、Rust 1.100.1 的调试构建上，重启 Agent 独立跑三轮。每轮先测初始化后的进程 RSS，再顺序打开 50 个无持久化、空历史、无 MCP 和内置工具的模型线程，记录每次 `thread/start` 从发送到收到结果的耗时。随后同时提交 50 个回合，由本机 HTTP 夹具保持各请求约 300 毫秒，直到全部返回。常驻内存用 `ps -o rss=` 采样。

| 轮次 | 打开前 → 50 线程空闲 RSS（KiB） | 每线程平均增量（KiB） | 打开延迟 P95（ms） | 同时在途模型请求峰值 | 50 个回合全部完成（s） |
|---|---:|---:|---:|---:|---:|
| 1 | 14,112 → 17,456 | 66.9 | 0.229 | 50 | 0.336 |
| 2 | 14,112 → 17,520 | 68.2 | 0.243 | 50 | 0.338 |
| 3 | 14,144 → 17,456 | 66.2 | 0.230 | 50 | 0.345 |

三轮打开延迟中位数为 0.157～0.180 毫秒。内存增量包含进程分配器的影响，模型由合成响应代替。表中数据覆盖空会话和本机协议往返。真实模型、长历史、MCP 和正式核心代理会增加各自的耗时与资源开销。复现命令见 [README](../../README.md#多线程与宿主工具演示)。

## 里程碑

每一步都能单独验证。在 M6 切换之前，现有的 app 继续直接用 pi，不动。

| 里程碑 | 内容 | 验证 |
|---|---|---|
| M1 骨架 | `agent/` workspace；rpc（`initialize`、`thread/start`、`thread/close`、`turn/start`、`turn/abort`）；单线程模型循环；`openai-completions` 流式；`read`、`write`、`edit`、`bash`、`grep`、`find`、`ls`；写 pi 格式会话 | 一个命令行测试脚本经 stdio 跑通「读文件、改文件、跑命令」；生成的会话能被 `pi --session` 打开并继续 |
| M2 模型 | `openai-responses`、`anthropic-messages`；思考等级；图片输入；重试；提示缓存；用量和费用；接入模型代理 | 三种格式各用录制的流式响应做回放测试；对真实服务各跑一次冒烟测试 |
| M3 会话 | `thread/resume`、`list`、`read`、`search`、`usage`、`rename`、`delete`、`fork`、`forkPoints`、`export`、`stats`；SQLite 索引；v1/v2 迁移；摘要压缩、先剪后压；无感和阻塞两种压缩、压缩失败措施、查回原文的工具；前缀回放测试和缓存命中统计 | 用本机现有的 pi 会话做黄金测试：agent 投影出的上下文与 pi 的 `get_messages` 一致 |
| M4 工具许可 | `kind` 归类、路径提取（含 Windows 路径）、`tool/permission` 往返（允许、拒绝、迟迟不答、被 `$/cancelRequest` 撤回）、`fileChange` | 用一个模拟核心的测试脚本覆盖这几种回答；拒绝的理由原样回到模型；撤回后工具不执行 |
| M5 多线程 | 多线程并发、宿主工具、`user/input`、MCP 客户端（含按需加载和工具列表冻结）、技能（含目录预算）、steer/followUp 排队、`seed`、故障隔离 | 50 个线程并发的压力测试；单线程 panic 不影响其他线程；中止回合后无残留子进程 |
| M5+ 程序化调用 | `run_code` 沙箱、`tools.*` 类型签名、沙箱内调用的工具许可和 `parentToolCallId`、按任务开启；之后接浏览器的 `page` 和电脑操作的 `desktop` 接口（依赖浏览器 MCP 和 Cua 适配层搬进新工程） | 同一批任务开关 PTC 各跑一遍，对比 token、请求数和得分；沙箱逃逸、超时、超内存的测试 |
| M6 切换 | app 侧按协议文档改造完成（核心进程、界面协议、每个线程一份状态、核心看管 `filo-agent`），一次切过去；不保留「使用 pi 引擎」开关，回退靠装回上一个版本 | 协议文档「验收」一节全部通过 |
| M7 收尾 | 去掉 pi 路径、`prepare-pi.js` 和 `src-tauri/desktop/` 下的扩展；Claude Code、Codex 会话导入 | 安装包不含 pi；导入的会话能继续 |

M6 的 app 侧改造与 agent 无关，可以和 M1～M5 并行，期间用只实现协议、不接模型的假 agent 开发和测试。新旧版本沿用同一会话格式。目录切换时复制旧会话，回退时按引用导回需要继续的新版会话，再装回上一个版本（协议文档「切换方式」）。

## 待定

- **OAuth 供应商**：用户已确定按旧客户端清单原生补齐。独立客户端注册、授权和实测进展见迁移对照。
- **ChatGPT 套餐的几处细节，开工前对照 OpenAI 文档全文核实**：哪些套餐能用（帮助中心写 Go、Plus、Pro、Business，快速入门只写 Plus、Pro）；有没有撤销令牌的接口；有没有强制重新授权的参数；Plus 有没有 5 小时用量限制；额度用完时的 HTTP 状态码；哪些 Responses 功能不支持（有摘要提到图片生成、托管的 MCP 等不可用）。
- **pi 命令行互通要保持多久**：如果以后不再在意用 `pi` 打开 Filo 的会话，可以在 pi 格式上加 Filo 自己的条目类型，或换成自己的格式（旧会话由 `filo-session` 继续读取）。
- **会话目录**：已确认迁到应用数据目录的 `sessions/`。Agent 继续使用 `initialize.sessionsDir`，迁移与回退由应用提供。
- **远程 SSH 项目**：`filo-agent` 是单个静态链接的可执行文件，比 pi 更容易传到远端，`expansion-plan.md` 第 7.3 节可以改为上传它。是否把它列进 M7。
