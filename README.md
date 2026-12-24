# Filo agent（重构中）

用 Rust 自研 Filo 的 agent 引擎 `filo-agent`，实现 Filo agent 协议。旧工程在 `../filo agent_backup/`，只作参考。

| 路径 | 内容 |
|---|---|
| `AGENTS.md` | Codex 的工作规则：每阶段怎么带我学（简报、决策、实现、演示、要点问答）、安全约定 |
| `docs/design/` | 设计文档的工作副本（实现以此为准） |
| `docs/design/archive/2026-12-09/` | 设计文档原件备份，只读 |
| `docs/learning/roadmap.md` | 学习路线：12 个阶段，每阶段要搞懂的设计问题、关键决定、核心算法与解法、实验、要点问答 |
| `docs/learning/progress.md` | 进度、设计笔记、待我决定的事 |
| `docs/decisions.md` | 偏离设计的决定记录 |
| `agent/` | Cargo workspace（阶段 0 创建） |
| `core/` | Bun 核心。处理线程状态、会话导入和工具许可 |
| `app/` | 桌面应用：Vue 界面和 Rust 宿主，见 [app/README.md](app/README.md) |
| `artifacts/Filo Unified 1218.app` | Apple Silicon 本地预览，项目会话统一使用完整工具，模型按需联网 |
| `artifacts/Filo Preview 1218.app` | 历史预览，提供基础、检索和协作三种工具组合 |
| `artifacts/Filo Lean Preview 1215b.app` | 历史预览，[查看当时的离线对照](docs/learning/lean-results.html) |
| `artifacts/Filo Migration Preview 1213af.app` | 上一版 Apple Silicon 预览，保留供对照 |
| `artifacts/Filo Upgrade Candidate 1212.app` | 历史 Apple Silicon 升级候选，沿用 0.1.0 的应用标识和数据目录。本机临时签名，不用于日常隔离测试 |
| `artifacts/Filo Universal Candidate 1213o.app` | macOS 通用升级候选，沿用 0.1.0 数据目录。已验证 Apple Silicon，Intel 仅验证构建和签名。日常试用请打开 Unified 1218 预览 |
| `artifacts/Filo Windows Preview 1213o x64.zip` | Windows x64 便携预览，已交叉构建并检查压缩包，待 Windows 运行验收 |
| [原生供应商与桌面验收](docs/learning/native-providers.md) | 凭据类型、设备登录打包参数和本轮验证边界 |
| `artifacts/Filo Dispatch Preview.app` | 可在本机双击打开的 Apple Silicon macOS 派活预览 |
| `artifacts/Filo Session Management Preview.app` | Apple Silicon macOS 会话管理预览，沿用原版界面 |
| `artifacts/Filo Attachments Preview.app` | Apple Silicon macOS 附件预览，支持普通对话和项目动手 |
| `artifacts/Filo Hub Attachments Preview.app` | Apple Silicon macOS 中控附件预览，支持确认后随需求交接 |
| `artifacts/Filo Follow-up Preview.app` | Apple Silicon macOS 中控追问预览，支持追加到原需求和原主控会话 |
| `artifacts/Filo Auto Dispatch Preview.app` | Apple Silicon macOS 中控自动派发预览 |

继续开发前先看[当前进度](docs/learning/progress.md)。本机试用请从[原版界面预览](#打开原版界面的桌面预览)开始。

## 通信演示

在调试构建中，用真 agent 核对握手，再用测试对端演示撤回尚未回答的工具许可。

```sh
cd agent
cargo build -p filo-agent --bin filo-agent --example transport_fixture
python3 tools/fake_core.py
trace_dir=$(mktemp -d)
python3 tools/fake_core.py --scenario cancel --trace "$trace_dir/cancel.jsonl"
python3 tools/render_rpc_trace.py "$trace_dir/cancel.jsonl"
```

调试构建在 `FILO_RPC_TRACE` 指定的新文件中写入时间、方向、方法、错误码和脱敏后的请求、线程、回合编号。录像队列写满时会记录遗漏条数，保持通信继续运行。

在同一目录用 `python3 tools/fake_core.py --scenario threads` 演示两个临时线程的回声和故障隔离。加 `--trace` 可以录制消息，加 `--rss` 可以在支持 `ps` 的环境测量 100 个空闲线程。回声模型按原样输出文本，附件只显示路径或类型。故障注入开关 `FILO_DEBUG_PANIC_THREAD` 仅在调试构建生效。

## 模型流演示

本机 Ollama 运行并加载 `qwen3:0.6b` 后，可用调试示例验证模型返回的工具调用。示例只检查模型生成的调用内容。

```sh
cd agent
cargo run -p filo-llm --example completions_smoke -- local http://127.0.0.1:11434/v1 qwen3:0.6b
```

已有这条演示请求的原始 SSE 响应时，可以用 `cargo run -p filo-llm --example completions_smoke -- replay 响应文件路径` 分块重放，并查看工具调用、用量和结束原因。

## 回合与工具演示

在 macOS 或 Linux 上，脚本用本机 HTTP 回放模型响应，通过 stdio 驱动真 agent。读写文件、执行命令和清理子进程都在临时工作区实测。回放里的 token 数为脚本预设。

```sh
cd agent
cargo build -p filo-agent --bin filo-agent
trace_dir=$(mktemp -d)
python3 tools/tool_loop_demo.py target/debug/filo-agent --trace "$trace_dir/tools.jsonl"
python3 tools/render_rpc_trace.py "$trace_dir/tools.jsonl"
```

回放依次验证并行只读工具的回填顺序、改文件后运行命令、回合中止、模型流中断、需要批准的工具以及大输出的落盘和清理。

## 工具许可演示

用本机 HTTP 回放模型响应，通过 stdio 让真 agent 向假核心申请许可。脚本创建两个线程，在临时目录中争用同一个文件，并验证拒绝、附注、命令重定向、中止和迟到的批准。

```sh
cd agent
cargo build -p filo-agent --bin filo-agent
trace_dir=$(mktemp -d)
python3 tools/permission_demo.py target/debug/filo-agent --trace "$trace_dir/permission.jsonl"
python3 tools/render_rpc_trace.py "$trace_dir/permission.jsonl"
```

## 会话保存和 Pi 互通

用本机 Pi 1.7.0 测试 Filo 创建会话、Pi 继续、Filo 重启后读回。同一份 Pi JSONL v3 文件依次由两个程序打开。脚本使用临时会话、独立的 Pi 配置和本机模型回放。

```sh
cd agent
cargo build -p filo-agent --bin filo-agent
trace_dir=$(mktemp -d)
python3 tools/session_demo.py target/debug/filo-agent --pi "$(command -v pi)" --trace-dir "$trace_dir"
python3 tools/render_rpc_trace.py "$trace_dir/create.jsonl"
python3 tools/render_rpc_trace.py "$trace_dir/resume.jsonl"
```

持久化线程在收到第一条用户消息时创建文件。核心在 `initialize` 中提供会话目录，再用 `thread/start` 返回的 `sessionRef` 读取或恢复会话。两个 Filo 线程申请写同一文件时，先打开的线程持有写锁，后打开的线程收到错误。

## 项目记忆与会话压缩

本地项目的通用约定和重要限制写在 `.filo/context.md` 的「约定」「注意事项」两节。较长的决策或经验可以放进 `.filo/memory/冷启动验收.md` 这类专题文件，已有说明文档也可以直接在常驻内容中引用。项目地图只列出专题路径，Agent 需要时再按权限读取。地图在线程开始和压缩成功后重新生成。

会话压缩会把能识别的用户要求和来源附在摘要里，保留已应用的计划状态和最近失败的工具记录。临时限制留在当前会话。详见[前后对照和实际用量](docs/learning/context-comparison.md)。

工具照常执行。完整的大段结果重复出现时，Agent 可以给模型一条短引用，界面和会话记录仍有原文。读取工具支持 `forceFull: true`。已展示的原文仍然可见时可以持续引用。按可用输入预算，60% 起评估剪裁收益，85% 起按需同步摘要，95% 为安全线。见[同步压缩与离线验证](docs/learning/sync-compaction.md)。见[重复读取实验与缓存数据](docs/learning/dedup-comparison.md)。

开放 `session_history` 的线程可查询当前分支的历史工具结果。已读项目文本发生变化时，引擎会在下一次模型请求前合并提醒，并标明受影响的旧结果。

以下回放只用本机模拟服务，所有会话都在临时目录。覆盖连续压缩、重复读取、恢复、原文查回、价格判断和失败兜底。

```sh
bun test core/tests/project-map.test.js app/tests/projectMap.test.js
cd agent
cargo build --locked -p filo-agent
python3 -B tools/context_demo.py target/debug/filo-agent
python3 -B tools/dedup_demo.py target/debug/filo-agent
```

另有 [Pi 与 Filo 的五轮读取对照](docs/learning/pi-filo-comparison.md)，包含同一模型的实际扣费记录。已安装 Pi 1.7.0 时，可在 `agent/` 下运行离线回放，核对每轮请求里的工具结果和摘要输入长度。回放使用本地固定回答，不产生模型费用。

```sh
nd="$(fnm exec --using=24.19.0 node -p 'process.execPath')"
pi_root="$(fnm exec --using=24.19.0 npm root -g)/@earendil-works/pi-coding-agent"
python3 -B tools/pi_filo_demo.py target/debug/filo-agent --node "$nd" --pi-root "$pi_root"
```

## 三种模型协议演示

模型代理可在 `providers/set` 中登记 `openai-completions`、`openai-responses` 和 `anthropic-messages`。回放脚本经 agent 的真实 HTTP 与 stdio 入口验证三种请求、图片输入和工具回填、思考等级、缓存字段、退避及上下文超限恢复。

```sh
cd agent
cargo build -p filo-agent --bin filo-agent
trace_dir=$(mktemp -d)
python3 tools/model_layer_demo.py target/debug/filo-agent --trace "$trace_dir/model.jsonl"
python3 tools/render_rpc_trace.py "$trace_dir/model.jsonl"
cargo test -p filo-llm --test provider_streams
```

回放中的缓存用量、费率和供应商错误由测试服务设定。`provider_streams` 也重放 Ollama 0.40.14 和本地 `qwen3:0.6b` 的三份真实响应体。录制只包含模型响应正文，使用的都是测试文本。


## 多线程与宿主工具演示

假核心调度主控和执行线程，经真实 Agent 检查摘要交接、两条插话队列、MCP 共享与隔离、技能用量、工具权限及撤回。演示只使用回环地址、合成响应和临时会话。

```sh
cd agent
cargo build -p filo-agent --bin filo-agent
trace_dir=$(mktemp -d)
python3 tools/resources_demo.py target/debug/filo-agent --trace "$trace_dir/resources.jsonl"
python3 tools/render_rpc_trace.py "$trace_dir/resources.jsonl"
python3 tools/resources_demo.py target/debug/filo-agent --benchmark 50
```

## 执行能力评测

项目主控可以用 `read_worker_report` 查回自己本轮派出的执行 Agent 的最终正文。长回报的节选会提示读取位置和长度。主控仍需判断来源是否有效。查看[两种入口和三种处理方式的本地对照](docs/learning/worker-reports.md)。

派发默认同步。主控还有独立工作时，可以用 `run_worker` 的 `background: true` 异步派发只读调查，用 `collect_worker` 先收取最早完成的一项、等指定编号或撤回任务。修改任务只支持同步。见[只读异步派发实测](docs/learning/async-workers.md)。

跨文件调查中，主控可用 `run_worker.expectedKeys` 指定每份任务的核对清单。核心按本轮报告和实际读取记录提示重复、缺项和来源问题。金额等计算优先分批验算。重复读取、重复写回或失败命令输出不变时，Rust 在原工具结果后提醒，主控仍可继续。见[长任务四项改进和本地验证](docs/learning/collaboration-feedback.md)。

独立读取可以同批提交，有依赖的操作等前一步返回结果。旧项目会话重开后沿用完整主控工具，历史脚本不会恢复执行。重复失败默认第二次提醒，第三次建议换思路，仍允许继续调用。可将核心的 `dispatch.repeatFailureThreshold` 设为 0 关闭提醒，新建或重开线程时生效。

开发工具 `execution_eval.mjs` 默认使用 `--toolset team`，与当前桌面项目会话一致。`basic` 和 `search` 仅用于显式复现旧实验。[离线回放方法](docs/learning/lean-results.md)包括同题计时与验证范围。

在工程根目录运行。默认只用本地脚本模型和临时项目，调用真实核心及 Rust Agent。输出为 JSON，有任务未达标时进程返回非零。任务范围、真实模型入口与实测限制见[执行能力评测](docs/learning/execution-comparison.md)。

```sh
cargo build --manifest-path agent/Cargo.toml --locked -p filo-agent
bun agent/tools/execution_eval.mjs --repeat 2
bun agent/tools/execution_eval.mjs --case retry,reread --threshold 0
bun agent/tools/execution_eval.mjs --worker-reports --repeat 2
bun agent/tools/execution_eval.mjs --async-workers --repeat 5
```

[Filo 与 Pi 的自主执行对照](docs/learning/execution-vs-pi.md)让同一模型自行选择工具。两边共用任务和判分函数。下面的命令只回放预设回答，适合复核权限、工具事件、文件内容和评分，不能复现云端选工具的行为或费用。需要本机已安装 Pi 1.7.0。

```sh
nd="$(fnm exec --using=24.19.0 node -p 'process.execPath')"
pi_root="$(fnm exec --using=24.19.0 npm root -g)/@earendil-works/pi-coding-agent"
common=single,small,large,chain,retry,denied,reread,optional,required,edit,long
bun agent/tools/execution_eval.mjs --case "$common" --repeat 2
"$nd" agent/tools/pi_execution_eval.mjs --pi-root "$pi_root" --case "$common" --repeat 2
```

任一命令加 `--announce-no-bash` 可在题目前说明禁用命令行。两种条件都拦截 `bash`，标志只改变模型看到的任务说明。

#### 订单项目长任务

[长任务对照](docs/learning/long-execution-vs-pi.md)使用由 36 个 SQLite 视图组成的临时项目。三个独立任务分别调查依赖、开发退款报表、修复 6 个错误。`journey` 在同一会话依次做调查、修复、开发。评测只放行指定的测试命令，使用 macOS 的 `/usr/bin/python3` 和标准库 SQLite。运行脚本不需要服务商凭据。

在仓库根目录先构建调试版 Agent，再执行离线回放。两套驱动都能用 `--case survey`、`--case feature`、`--case repair` 或 `--case journey` 单独选题。

```sh
cargo build --manifest-path agent/Cargo.toml --locked -p filo-agent
nd="$(fnm exec --using=24.19.0 node -p 'process.execPath')"
pi_root="$(fnm exec --using=24.19.0 npm root -g)/@earendil-works/pi-coding-agent"
bun agent/tools/execution_eval.mjs --project --window 131072 --max-tokens 4096 --max-requests 96
"$nd" agent/tools/pi_execution_eval.mjs --pi-root "$pi_root" --project --window 131072 --max-tokens 4096 --max-requests 96
```

回放使用预设调用和参考答案，能检查文件读写、权限与评分。真实模型自主执行需要显式指定本机模型通道，条件见对照报告。

两条回放命令都可以加上 `--quality` 逐次验收。`runs[].quality` 记录调查题的缺项、错项、字段命中数和 JSON 格式，代码题则在每次交付后独立运行隐藏检查。结果只给评测器，原有会话评分不变。Filo 在此模式下可按原有权限查询隔离主线程的历史。见[加入结果复用后的完成度与准确度对照](docs/learning/reuse-execution-vs-pi.md)和[脱敏记录](docs/learning/reuse-execution-vs-pi.json)。

[调优后的自主对照](docs/learning/long-execution-retest.md)沿用同一批长任务，分别记录首次请求缓存、工具调用、代码验收、渠道规则和余额差。可在仓库根目录离线检查两次调查回答中的依赖冲突，原始成绩保持不变。

```sh
node agent/tools/check_project_links.mjs docs/learning/long-execution-vs-pi.json docs/learning/long-execution-retest.json docs/learning/reuse-execution-vs-pi.json
```

#### 多 Agent 与 pi 的八步长任务对照

[实测报告](docs/learning/collaboration-vs-pi.md)对比 Filo 自主、pi 自主，以及 Filo 只在第二步指定同步或异步分工。四套订单项目分别变换了视图编号、渠道归属、最低金额和佣金。接着上面的六步任务，最后两步修改两个渠道的合同并核对六笔结算。每次交付立即判分。

用以下命令复算[脱敏记录](docs/learning/collaboration-vs-pi.json)里的调查结果、统计与费用，或沿用上节的 `nd` 和 `pi_root` 离线回放第一套项目。四套题的编号为 1 到 4。

```sh
node agent/tools/check_collaboration.mjs
bun agent/tools/execution_eval.mjs --collaboration 1
"$nd" agent/tools/pi_execution_eval.mjs --pi-root "$pi_root" --collaboration 1
```

离线回放使用已知答案检查评分和 SQL 验收流程。真实模型对照需显式指定本地模型通道，Filo 可另加 `--delegate sync` 或 `--delegate async`，仅改变第二问的分工要求。工具由模型选择，所有执行 Agent 的请求与主控共用额度。

#### 十六步连续交付与回滚

[实测报告](docs/learning/horizon-vs-pi.md) · [离线逐步对照](docs/learning/horizon-vs-pi.html) · [脱敏记录](docs/learning/horizon-vs-pi.json)

四套订单项目各在同一会话内连续执行 16 步，包含两批合同变更、逐单取整和部分回滚。先在仓库根目录复算已保存的答案和用量。后两条沿用上文的 `nd`、`pi_root` 和调试版 Agent，在临时目录离线回放第一套。编号可换为 1 至 4。

```sh
node agent/tools/check_horizon.mjs
bun agent/tools/execution_eval.mjs --horizon --collaboration 1 --max-requests 160
"$nd" agent/tools/pi_execution_eval.mjs --pi-root "$pi_root" --horizon --collaboration 1 --max-requests 160
```

离线回放用预设应答验证题目、权限和隐藏验收，不产生模型费用。复算脚本读取交付时保存的 SQL 验收结果。真实测试须显式配置本机模型通道，默认由模型自主选择工具，主控和执行 Agent 共用会话请求额度。

#### DeepSeek V4.1 Flash 跨任务对照

[分层评测方案](docs/learning/full-eval-plan.md) · [分层结果](docs/learning/full-eval.md) · [按轮次逐题核对](docs/learning/full-eval.html) · [脱敏记录](docs/learning/full-eval.json)

新评测按方案第 9 节执行。用 Node 24 在仓库根目录运行 `node agent/tools/check_full.mjs` 离线复算，附加 `--runtime` 可检查本机调试版二进制与核心源码哈希。`node agent/tools/render_full.mjs` 从已有记录重新生成逐题页面。这些命令均不调用模型。下方保留历史单轮结果和回放入口。

[1215b 基础模式与 pi 实测](docs/learning/lean-efficiency.md) · [逐题对照](docs/learning/lean-efficiency.html) · [脱敏记录](docs/learning/lean-efficiency.json)

在仓库根目录执行 `node agent/tools/check_mixed.mjs --lean` 可离线复算两边的严格正确率、缓存命中、整组费用和每答对一步的成本。加 `--json` 可查看分题明细。下面保留减重前的对照与回放方法。

[实测报告](docs/learning/mixed-vs-pi.md) · [离线逐题对照](docs/learning/mixed-vs-pi.html) · [脱敏记录](docs/learning/mixed-vs-pi.json)

每侧 24 个会话、34 步，覆盖 SQL、JavaScript、中文写作与抽取、表格核算、排程、多轮修订和故障恢复。首条命令根据保存的答案和用量复算分数、缓存和费用。其余命令使用固定应答离线回放，沿用上文的 `nd`、`pi_root` 和调试版 Agent，在仓库根目录执行。

```sh
node agent/tools/check_mixed.mjs
bun agent/tools/execution_eval.mjs --mixed --window 131072 --max-tokens 4096
"$nd" agent/tools/pi_execution_eval.mjs --pi-root "$pi_root" --mixed --window 131072 --max-tokens 4096
bun agent/tools/execution_eval.mjs --project --quality --case feature,repair --window 131072 --max-tokens 4096 --max-requests 48
"$nd" agent/tools/pi_execution_eval.mjs --pi-root "$pi_root" --project --quality --case feature,repair --window 131072 --max-tokens 4096 --max-requests 48
```

回放一次包含 20 个新会话与 2 个 SQL 会话。实测将两个 SQL 会话各重复了一次。复算时，SQL 和 JavaScript 沿用交付时记录的文件验收结果。以上命令不请求付费模型。

[Filo 复测报告](docs/learning/mixed-retest.md) · [优化前后逐题比较](docs/learning/mixed-retest.html) · [复测记录](docs/learning/mixed-retest.json)

执行 `node agent/tools/check_mixed.mjs --retest` 对比两次 Filo 实测，保留超出请求额度的失败会话和压缩费用。加入大批量循环提醒与脚本短引用后的 [SQL 单题补测](docs/learning/mixed-retest-sql.json)独立计分。按复测报告中的命令还可离线回放 43 批脚本，每批读取 30 个文件，分别检查授权次数、原始结果、模型接收的正文与提醒。

#### GPT-6.2 Sol High 三套框架同题对照

[速度与准确度排查](docs/learning/sol-harness.md) · [逐题回答与请求记录](docs/learning/sol-harness.html) · [脱敏数据](docs/learning/sol-harness.json)

每套均按 34 步执行，三套统一剔除系统睡眠影响的 2 步。运行 `node agent/tools/check_sol.mjs` 从快照重建 SQL 项目，复核 32 步的答案、文件、计时和模型请求次数。加 `--json` 输出分组数据和 Filo 逐轮工具记录。复算不连接模型服务。

#### 跨文件追踪和工具开销

[执行调优与回放结果](docs/learning/execution-tuning.md)分开比较相同行为的前后开销、分段脚本和工具按需提供。先按上节构建调试版，再从仓库根目录运行。以下命令只使用本机固定响应。

```sh
bun agent/tools/execution_eval.mjs --case single --repeat 2 --tool-study
python3 -B agent/tools/context_demo.py agent/target/debug/filo-agent --large-batch
```

单文件实验的 `runs[].toolStudy` 只模拟替换低频工具后的报文大小。

### 浏览器表单对比

从工程根目录运行。两个可执行文件分别来自 Agent workspace 和桌面端。桌面端构建可跳过正式发行资源。macOS 的无头测试使用独立的 [Headless Shell](https://developer.chrome.com/blog/chrome-headless-shell) 与临时浏览器配置，缺少程序时会停止并给出提示。将 `FILO_TEST_HEADLESS_SHELL` 设为解压后 `chrome-headless-shell` 的绝对路径。此次使用 mac-arm64 158.0.8127.107。测试专用参数不会影响桌面端的用户浏览器配置。

```sh
cargo build --manifest-path agent/Cargo.toml --locked --bin filo-agent
TAURI_CONFIG='{"bundle":{"resources":null}}' CARGO_TARGET_DIR="$PWD/app/src-tauri/target" \
  cargo build --manifest-path app/src-tauri/Cargo.toml --locked --features desktop-preview \
  --bin filo-preview --example browser_service
if [ "$(uname -s)" = Darwin ]; then
  : "${FILO_TEST_HEADLESS_SHELL:?Set the path to chrome-headless-shell}"
  export FILO_TEST_HEADLESS_SHELL
fi
trace_dir=$(mktemp -d)
FILO_RPC_TRACE="$trace_dir/browser-replay.jsonl" \
  FILO_TEST_AGENT="$PWD/agent/target/debug/filo-agent" \
  FILO_TEST_BROWSER_SERVICE="$PWD/app/src-tauri/target/debug/examples/browser_service" \
  bun test ./core/tests/browser.test.js
```

核心命令行的第四个参数可传桌面可执行文件的绝对路径，启用动手线程的独立浏览器服务。桌面预览由宿主管理开关及独立浏览器配置，服务根据线程身份区分标签页。见 [浏览器操控](app/docs/browser-control.md)。

### 电脑操作与批量执行

沿用上面的两个可执行文件，从工程根目录运行。下面的回放使用合成的 Cua 窗口和本机模型。真实桌面联调使用已启用的 Cua Driver 0.73.1，由宿主提供可执行文件、设置文件、私有通道和选定窗口文件。

```sh
trace_dir=$(mktemp -d)
FILO_RPC_TRACE="$trace_dir/cua-replay.jsonl" \
  FILO_TEST_AGENT="$PWD/agent/target/debug/filo-agent" \
  FILO_TEST_CUA_ADAPTER="$PWD/app/src-tauri/target/debug/filo-preview" \
  bun test core/tests/cua.test.js
```

可信的核心启动环境可以传 `FILO_CUA_ADAPTER`、`FILO_CUA_DRIVER`、`FILO_CUA_SETTING`、`FILO_CUA_SOCKET` 及 `FILO_CUA_SELECTION` 的绝对路径。动手线程启动时，核心把 Cua 服务作为电脑操作工具登记。

使用 `get_window_state` 观察窗口，再带上快照编号调用 `run_steps`，按角色和名称定位控件。核心按应用范围判断许可。
当控件缺少角色或名称时，模型可依次调用窗口截图、`zoom` 和 `click`。放大图坐标配合 `from_zoom: true`，并带原 PNG 截图的 `capture_id`。适配层核对当前窗口和截图后才交给驱动。

## 阶段 11 桌面联调

从工程根目录运行。测试使用临时数据目录。模型测试需要能监听本机回环地址，模型响应和凭证由测试构造。

```sh
cutover_dir=$(mktemp -d)
CARGO_TARGET_DIR="$cutover_dir/agent" cargo build --manifest-path agent/Cargo.toml --locked -p filo-agent --bin filo-agent
bun build ./core/main.js --compile --no-compile-autoload-dotenv --outfile "$cutover_dir/filo-core"
FILO_TEST_AGENT="$cutover_dir/agent/debug/filo-agent" bun test core/tests

# 当桌面运行时资源尚未安装时，本机宿主测试可省略打包资源。
FILO_TEST_CORE="$cutover_dir/filo-core" FILO_TEST_AGENT="$cutover_dir/agent/debug/filo-agent" \
  CARGO_TARGET_DIR="$cutover_dir/host" TAURI_CONFIG='{"bundle":{"resources":null}}' \
  cargo test --manifest-path app/src-tauri/Cargo.toml --locked --features desktop-preview --lib --bin filo-preview
```

Bun 测试覆盖会话重订阅、Agent 重启、会话复制和回退，以及许可排队和取消。Rust 测试实测宿主重启核心、按供应商限制模型请求，并通过真正的 Agent 跑一轮文件写入审批。桌面调试桥使用 `FILO_PREVIEW_CORE`、`FILO_PREVIEW_AGENT` 和 `FILO_PREVIEW_DATA`，其中数据目录须为专用临时目录。

已用真实 Pi 与预览包内的核心、Agent 在临时数据目录演练迁移和回退。Pi 生成的会话经核心导入后可以继续，导回旧目录后可再由 Pi 接续。这部分演练保留为内部测试。当前桌面版没有旧数据导入入口。

用上面构建的 Agent 演练核心派活：

```sh
FILO_DISPATCH_DEMO=1 FILO_TEST_AGENT="$cutover_dir/agent/debug/filo-agent" bun test core/tests/dispatch.test.js
```

演练在临时项目中使用合成模型，确认中控提案后断开界面订阅。核心把执行结果交给项目主控，并向发起确认的中控投递回报。开启自动派发后，主控仍等文件写入批准。第一项回报到达时，中控在后台继续派发用户要求的下一项。测试也演练在主控运行时先后确认两条补充，以及核心重启后用同一个主控会话追问已回报的需求。

### 边改边看（热更新）

在工程根目录运行，打开原版界面、Rust 宿主、Bun 核心与 Rust Agent 组成的开发窗口。保存 `app/src/` 下的 Vue 或 CSS 后，窗口约两秒内自动刷新，不必重新打包。改了 `core/`、`agent/` 或 `app/src-tauri/` 需要重新运行脚本，只会增量编译改动的部分。关闭窗口或按 Ctrl-C 结束。

```sh
app/scripts/dev-preview-macos.sh
```

默认使用预览自己的配置和会话，能看到已登记的项目和已有会话。它和 `Filo Migration Preview` 共用 `com.olav.filo.dispatch-preview` 的数据，同一时间只能开一个，先按 ⌘Q 退出其他预览。加 `--isolated` 时改用一次性的临时目录，退出后删除，需要重新添加供应商和项目。第一次运行要完整编译宿主，约一分钟；编译缓存在 `app/src-tauri/target-dev-preview/` 和 `agent/target/`。

### 打开原版界面的桌面预览

在访达双击 `artifacts/Filo Unified 1218.app`。启动时沿用上次的模式，进入空白对话或新中控。关闭窗口再打开时，已经结束的历史会话回到侧栏，未发完的输入和进行中的任务仍保留在当前窗口。要继续旧会话，请从侧栏打开。如果另一个派活预览已打开，先按 ⌘Q 退出。派活预览共用 `~/Library/Application Support/com.olav.filo.dispatch-preview/` 下的预览配置和会话，同一时间只打开一个。

从项目旁的「＋」新建动手会话即可开始。主控可按需使用文件、命令、检索、历史查询、计划、分工和项目地图。重开旧会话或创建分支时也能使用这些工具。只读规划下禁止写文件、修改项目地图和派发修改任务。角色模型和并发上限在「设置 → 分工与派发」。

1. 在「设置 → 模型供应商」点「添加供应商」。选 DeepSeek、OpenAI、Google 等内置供应商，粘贴 API Key，按回车保存。地址、协议和模型参数放在「高级设置」。换 Key 可直接填写新值保存。「移除凭据」会停用该条目并保留模型设置，点开同一条「未连接」记录即可重新填写。需要使用自己的接口地址时选「兼容 API 服务」。ChatGPT 套餐有两个入口。选「ChatGPT」走官方授权。选「ChatGPT · Codex」再点「用 Codex 登录」可查询额度，使用非官方接口，需要本机 1455 端口空闲。[查看实际菜单](artifacts/stage-11/codex-login-1213z.png)。Codex 账号会在登录和启动时同步目录，也可点「添加供应商」左侧的刷新按钮。无法同步时，账号行会标明「缓存目录」或「内置目录」。可在下方「模型菜单」搜索 `6.3`。确认退出后，该账号和对应模型从列表移除，按 Esc 可返回工作区。升级时自动清理已退出记录。授权过期的账号可重新登录。保存后可在同页选择各角色的默认模型。在「工作区与项目」登记本地项目。
2. 点「新建对话」和中控说需求，或者直接提问，没有登记项目时也能聊天。项目旁的加号会在该项目中打开项目主控，你直接和它对话。主控默认自己执行。用户要求分工，或有边界清楚、值得独立调查的子任务时，可以派执行 Agent。执行线程挂在这个会话下面，步骤清单显示在输入框上方。它的模型和思考等级就是设置里的「项目主控」，在任一处修改，另一处同步。项目的展开状态会保存在本机，当前动手会话所属项目以粗体显示。新中控会话的第一条文字消息会额外请求一次短标题，使用付费模型时可能计费。切换会话后，在后台执行的会话会继续运行。本机的 Codex、Claude Code、OpenCode、pi、omp、Qwen Code、Kimi Code 和 MiniMax Code 也可以当执行 agent，用的是你自己在各家的账号和额度。先在终端里安装并登录，到「设置 → 编码 agent」点「检测」，显示可用后点「去选模型」，在「分工与派发 → 执行 agent」里勾选。
3. 中控生成需求卡后，可以修改正文、选择项目并确认。「会话操作 → 重新加载界面」后可继续审批。允许写入后，进度卡和中控对话都会收到项目回报。
4. 在「浏览器与电脑操作」启用浏览器或 Computer Use。浏览器用预览自己的配置目录保持登录，电脑操作的 macOS 授权沿用原设置卡。对明确的本机应用批次或网站操作，可从批准卡选择仅在当前运行会话内允许。
5. 已保存的会话可用侧栏的「⋯」或右键改名、归档和删除。在侧栏「已归档」搜索并恢复会话。标题栏「会话操作」可导出 HTML 和 Markdown。点「删除」及「确认删除」后，会话移到 macOS 废纸篓。
6. 在普通对话、项目动手和中控中，可用「＋」或拖入文件添加附件，也可粘贴图片。普通对话支持图片和 UTF-8 文本。项目动手支持图片、文件和目录引用，模型按原有权限读取所引用的内容。中控的需求卡显示附件归属，确认后由核心把附件交给所选项目的主控。
7. 在中控补充已经派出的需求，核对「追加到需求」卡片的项目和正文，再点「发送」。原主控正在工作时，补充会按确认顺序排队。需求已回报时，从原主控会话接着做。点「作为新需求」会交回中控重新提案，等确认新的需求卡后再派发。
8. 在「设置 → 分工与派发 → 派发需求」或中控输入栏切换「自动派发」与「每次确认」。自动模式只直接派发把握高、项目有效、附件无警告的需求，以及仍可继续的补充。预览首次沿用「每次确认」。

**工具调用**　展开工具卡可以查看命令、文件名或其他参数，以及执行结果。运行中的命令会逐段更新输出。回复结束后，点击“已处理”查看折叠的步骤和失败原因。重启后仍能查看保存的参数和结果，执行耗时仅在当前运行期间显示。

编辑文件时，批准前可展开卡片查看计划替换的文本。成功后，红色标出删除的行，绿色标出新增的行。早期会话没有保存差异时，根据成功调用的参数显示替换前后的文本。读取图片可以展开预览，超过 160 行的文本可点“显示全部”。

**编辑后重新发送**　在问题下方点铅笔，新分支会恢复正文和附件。中控的技能与 MCP 可单独移除。只发图片时，编辑后正文保持空白。旧会话中已保存的文字照原样保留。[查看带图的分支导出示例](artifacts/stage-11/message-edit-1213l-example.html)。

**导出会话**　在标题栏打开「会话操作」。Markdown 保留当前分支的对话、工具名和简短参数、图片占位、失败原因、压缩提示，以及手动运行的命令和输出。[HTML 示例](artifacts/stage-11/session-viewer-1213j-example.html)包含离线会话树、搜索、分支统计、Markdown 排版和代码高亮。按 T 展开思考，按 O 展开工具输出。HTML 保留同一会话文件内的分支、图片、思考、写入正文和编辑差异。分享前请检查文件内容、路径和命令。界面语言决定导出标题和控件语言。取消保存不会写入文件。

开发时修改 `app/scripts/export-viewer/` 或共享高亮模块后，在 `app/` 下执行 `bun run build:export-viewer` 更新内嵌脚本，再执行 `bun run build:export-viewer --check` 检查一致性。生成的脚本随 Rust 工程保存，独立 Cargo 构建无需安装前端依赖。

**使用统计**　在动手首页点击热图查看完整日历，可切换年份或按日、周、月查看。日历按本机日期汇总已保存的回复。分支共用的回复只计算一次，归档仍会保留用量。删除会话后，仍保存在其他分支的回复会继续计入。

**上下文构成**　右栏按对话、工具结果、工具定义、系统指令、项目指令和技能说明分组。构成占比按各类记录的长度估算。顶部占用使用引擎对当前历史的估算，会话累计用量汇总模型返回的用量。重新打开历史会话即可查看已有统计。

**会话内查找**　按 ⌘F（Windows 用 Ctrl+F）搜索当前会话，回车定位下一处，Shift+回车定位上一处，Esc 关闭。收到新文字时更新数量，命中折叠的思考或过程说明会展开对应步骤。最多高亮前 2,000 处，超过时可缩小搜索范围。

**MCP 管理**　在项目动手会话中输入 `/mcp` 查看服务器、工具数量和提供方式。使用 `/mcp login`、`/mcp logout`、`/mcp reconnect` 进行授权、退出和重连。可在命令末尾加服务器名，如 `/mcp reconnect docs`。重连需要会话空闲，从空白草稿重连会在侧栏打开一条以服务器命名的会话。中控继续使用 `/mcp:名称` 给需求指定服务器。

**MCP 环境变量**　stdio 的环境变量、HTTP 的请求头和 OAuth 的客户端密钥支持 `$NAME` 和 `${NAME}`，`$$` 表示美元符号，`$!` 表示感叹号。变量未设置或为空时，对应服务器显示「缺少环境变量」。配置中的 `!命令` 不会执行。

**技能和提示模板**　在动手会话里输入 `/` 查看可用命令。提示模板排在技能前，输入名称可筛选。按 Tab 补全，再填写参数。带空格的参数用引号括起，例如 `/brief "Filo Agent"`。个人 Pi 配置的已安装包可沿用 npm、Bun 和 pnpm 常规目录，以及 `npmCommand` 中明确指定的绝对安装目录。应用不会执行这条命令或自动安装包。详见[迁移对照](docs/learning/legacy-parity.md)。

**插话和稍后发送**　回复中按发送键插话，按住 ⌥（Windows 用 Alt）再发送会排到本轮结束。按 Esc 或点「停止」，还在排队的内容按插话、稍后发送、原草稿的顺序回到输入框。可单独移除文件、图片和中控标签，确认后再发送。

**断线后继续**　连接失败时点「重新连接」可保留当前窗口的输入。若任务显示「中断」，先核对消息和实际文件，再选「取回到草稿」或「忽略」。取回只合并排队消息与原草稿，不自动发送。若核心进程退出，只能找回当前打开会话最后显示的队列。刷新或退出会清掉这些临时内容。

**关窗与退出**　关闭主窗口后需求在后台继续。macOS 点程序坞图标重新打开，按 ⌘Q 退出。Windows 点托盘图标重新打开，右键选择「退出 Filo」。已有中控需求启动或运行时，退出需确认一次。Windows 托盘交互仍待实机验收。详见[验收数据](artifacts/stage-11/desktop-migration-checks.json)。

**本机凭据**　macOS 把密钥与授权令牌明文保存到当前应用的数据目录。目录权限 0700，文件权限 0600。旧钥匙串保留，改用本机文件后需重新填入凭据或登录。不要分享或同步 `credentials/` 目录。Windows 使用当前用户的 DPAPI。详见[存储与升级选择](docs/learning/native-providers.md#本机凭据)。

在「设置 → 对话与输入 → 系统通知」中切换后台提醒。窗口隐藏时，批准、提问、项目回报和任务结束由宿主处理。回到前台或关闭提醒会清空 macOS 程序坞计数。侧栏的未读标记仍保留到对应会话打开。Windows 托盘提示的计数待实机验证。

「设置 → 分工与派发 → 中控」、中控输入框和普通新对话共用模型与思考等级，以最后一次保存成功的选择为准。已有普通对话和项目动手会话可以单独改模型。

新建按钮与 ⌘N（Windows 为 Ctrl+N）会回到相应的草稿。聊天、中控和各项目分别保留当前窗口里未发送的内容。重复新建不会在侧栏留下空白条目。发送中的草稿会单独处理，以免发送失败时覆盖其他输入。退出应用后，未发送草稿不会保留。

向上翻阅对话时，新回复不会把页面拉到底部。点击「回到最新消息」或自己发送消息即可跟随最新内容。

设置还支持多供应商、角色和项目覆盖、技能、提示模板、MCP、模型窗口、提前压缩、通知和用量。macOS 早期预览已实测 ChatGPT 套餐授权、普通聊天、写入批准和中控派活回报。本轮新增的授权、额度和搜索通过本地服务或测试替身验收。正式账号和实机范围见[旧客户端迁移对照](docs/learning/legacy-parity.md)。

新版桌面默认允许模型按需联网。聊天、中控和项目任务无需手动开启搜索或配置 Exa。已适配 DeepSeek 官方预设的 [Flash 搜索和链接阅读](https://api-docs.deepseek.com/zh-cn/guides/web_tools/)、[Pro 的 Responses 搜索](https://api-docs.deepseek.com/zh-cn/guides/responses_api/)和[百炼官方兼容接口的部分千问模型](https://help.aliyun.com/zh/model-studio/web-search/)。模型可自行决定是否检索，查询词和链接由当前供应商处理，费用按其计费规则执行。连接测试、标题生成和压缩摘要不启用搜索。其他地址和模型沿用原请求，不会自动切换到第三方搜索。浏览器和电脑操作仍单独授权。

Windows x64 预览请完整解压后运行 `Filo.exe`，保留旁边的两个子程序、加载库和资源目录。运行环境需要 WebView2，使用命令工具需 Git Bash。此包由 macOS 交叉构建，尚未在 Windows 实机运行，勿作为正式升级包使用。

从工程根目录重新打包。已存在同名预览时，可在 `--original-ui` 后指定新的输出路径。macOS 包一律用发布版编译，需要 `FILO_RPC_TRACE` 或调试时用 `app/scripts/dev-preview-macos.sh`。

```sh
# macOS
sh app/scripts/build-preview-macos.sh --original-ui "$PWD/artifacts/Filo Local Preview.app"
# Windows x64，在项目根目录运行
bun app/scripts/build-preview-windows.mjs "artifacts/Filo Windows Local Preview"
```

### macOS 升级候选

**试用请打开 `Filo Unified 1218.app`。** `Filo Upgrade Candidate 1212.app` 和 `Filo Universal Candidate 1213o.app` 都会访问正式版的应用数据目录。旧版存在专用浏览器配置时，首次启用会提示选择，默认使用新配置。只有明确选择沿用时才会使用旧版登录状态。隔离预览不显示这个选择。

用 `sh app/scripts/build-preview-macos.sh --cutover "$PWD/artifacts/Filo Local Upgrade.app"` 构建当前 Mac 架构的升级候选应用。其应用标识与 0.1.0 一致，包内含 Rust 宿主、Bun 核心和 Rust Agent。脚本使用本机临时签名。

通用构建需要两个 Rust 目标 `aarch64-apple-darwin` 和 `x86_64-apple-darwin`，以及 Xcode 命令行工具。Bun 首次跨架构编译可能下载相应的运行时。在工程根目录运行下列命令。脚本逐个核对宿主、核心、Agent 和驱动的架构，最后校验整个应用签名。

```sh
sh app/scripts/build-preview-macos.sh --cutover --universal "$PWD/artifacts/Filo Local Universal.app"
```

将 `--cutover` 换成 `--original-ui` 可以构建使用预览数据目录的通用测试包。实测范围见[1213o 构建与验收](artifacts/stage-11/offline-math-1213o.json)。

### 扫描和注册项目

- 在「设置 → 工作区与项目」选工作区。启动、切回窗口和窗口可见时每 10 秒检查一次。新出现的非隐藏直接子目录会列在动手侧栏。目录和里面的第一层条目停止变化满 10 秒后，下次检查会提示注册。只有确认注册并启用的项目才参加派发。
- 注册后，已启用但缺少说明的项目会排队生成说明和别名。设置显示[生成进度](artifacts/stage-11/project-notes-1212f.png)，每批完成后提示一次。发给中控或从对话转到动手时，最多等 10 秒获取新说明。超时会先发送，说明继续在后台生成。普通对话和直接发给项目的消息无需等待。
- 在动手侧栏「项目」右侧点文件夹加号，或在设置点「添加项目」，工作区内外的目录均可立即确认。外部项目切换工作区后仍保留，可点「从列表移除」取消登记，原文件保留。
- 忽略或取消登记的工作区目录可以从「已忽略」重新注册。归档后删除项目会移除项目登记及相关会话，保留磁盘上的项目文件夹，并排除该路径。要加回，手动选择文件夹再点「注册」。
- 在访达直接移走工作区的一个项目时，扫描先识别改名，确认目录消失后将其从列表隐藏，保留历史。如果工作区离线，或至少两个已登记目录同时全部消失，保留登记。可在设置中逐项或批量清理找不到的项目。
- 供应商直接在「模型供应商」接入。当前桌面端已撤下旧版数据导入与回退导出。已有的本机设置和会话继续保留。普通会话仍可导出 Markdown 和 HTML。

### 打开独立派活预览

在访达双击 `artifacts/Filo Dispatch Preview.app`。旧的 `Filo Preview.app` 仍可单独打开。新预览的数据目录是 `~/Library/Application Support/com.olav.filo.dispatch-preview/`。

1. 在「设置」登记一个项目文件夹，填写模型协议、API 地址和三个角色的模型 ID。这三个角色可以使用同一个模型。需要 API Key 时填写一次，由 macOS 钥匙串保存。带 Key 的 HTTP 请求只允许发往本机回环地址。
2. 点「新建中控」并描述要在项目内完成的任务。中控提出需求后，点「确认派发」。执行 Agent 请求改文件时，会出现独立的工具许可卡。
3. 点「重新加载界面」可观察需求与审批恢复。项目主控回报同时显示在需求卡和原中控会话中。

「新建会话」继续用于本地回声。当前派活入口使用一组供应商设置，支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。

要在本机重新打包，先在 `app/` 安装现有前端依赖，然后从工程根目录执行：

```sh
sh app/scripts/build-preview-macos.sh "/absolute/path/Filo Dispatch Preview.app"
```

默认输出为 `artifacts/Filo Dispatch Preview.app`。输出路径已存在时，脚本会提示选择新路径。预览包使用本地签名，从同一个应用包启动宿主、核心和 Agent。
