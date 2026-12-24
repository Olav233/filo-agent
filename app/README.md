# Filo Agent 桌面应用

macOS 和 Windows 桌面端。界面用 Vue 3，桌面层用 Tauri 2。应用包内有三个自己的程序，不依赖 pi。

| 程序 | 源码 | 负责什么 |
|---|---|---|
| `filo-preview` | `app/src-tauri/`（Rust 宿主） | 窗口、文件、凭据、供应商登录、模型代理、浏览器与电脑操作 |
| `filo-core` | `core/`（Bun 核心） | 会话状态、中控派活、工具许可、文件锁、项目地图 |
| `filo-agent` | `agent/`（Rust 引擎） | 模型请求循环、工具执行、会话文件 |

界面只显示和收集输入，经宿主与核心通信。协议见 [agent-protocol.md](../docs/design/agent-protocol.md)，引擎实现见 [rust-agent.md](../docs/design/rust-agent.md)。

## 开发与打包

需要 Bun、Rust（rustup）。macOS 另需 Xcode 命令行工具，Windows 另需 MSVC 工具链和 Windows SDK。以下命令在 `app/` 下运行。

```sh
bun install
sh scripts/dev-preview-macos.sh             # 边改边看，沿用预览自己的数据
sh scripts/dev-preview-macos.sh --isolated  # 用一次性的临时数据
bun run build:macos "$PWD/../artifacts/Filo Local Preview.app"
bun run build:windows "../artifacts/Filo Windows Local Preview"   # 在 Windows x64 上运行
```

目标已存在时，打包脚本会停下，不会覆盖。通用包、升级候选包和预览数据目录见[开发说明](../docs/development.md#打开原版界面的桌面预览)。首次打包会由 `scripts/prepare-cua.js` 下载固定版本的 Cua Driver，并核对 SHA-256。

## 测试

```sh
bun test ./tests                       # 界面逻辑，在 app/ 下运行
cd .. && bun test ./core/tests         # 核心，先按开发说明设置 FILO_TEST_AGENT
```

测试使用 Bun 1.4.5。Bun 1.3.11 的 `bun test` 会丢失子进程输出，出现与代码无关的失败。宿主、浏览器和电脑操作的测试命令见[开发说明](../docs/development.md#阶段-11-桌面联调)。

## 结构

| 位置 | 作用 |
|---|---|
| `src/App.vue`、`src/components/` | 侧栏、对话、输入框、需求卡和设置 |
| `src/lib/coreDesktop.js` | 界面状态，以及与核心、宿主的全部调用 |
| `src/lib/transcript.js`、`steps.js`、`rounds.js` | 把会话条目整理成轮次、折叠步骤和需求卡 |
| `src-tauri/src/preview_main.rs` | 宿主入口：启动核心、转发请求、提供桌面命令 |
| `src-tauri/src/core_process.rs` | 看管核心进程，异常退出后重启 |
| `src-tauri/src/model_proxy.rs` | 本机模型代理，上游凭据只留在宿主 |
| `src-tauri/src/preview_settings.rs` | 供应商、角色模型、项目和工作区设置 |
| `src-tauri/src/browser/`、`cua_mcp.rs` | 浏览器操控、电脑操作服务 |
| `src-tauri/src/capabilities.rs` | 读取用户已有的技能、提示模板和 MCP 配置，包括 `~/.pi` 下的 |
| `src-tauri/src/legacy_workspace.rs` | 读取早期 Filo 登记的项目和归档记录 |
| `src-tauri/examples/browser_service.rs` | 只供核心的浏览器测试使用，不打进应用 |
| `docs/` | 早期设计文档，保留作参考 |

## 快捷键

Windows 上的 ⌘ 对应 Ctrl。

| 按键 | 作用 |
|---|---|
| `⌘N`、`⌘K`、`⌘F`、`⌘,` | 新建、搜索会话、对话内查找、设置 |
| `↵` / `⇧↵` | 发送 / 换行，设置里可改为 `⌘↵` 发送 |
| `Esc` | 停止当前运行 |
| `@`、`/`、`!` | 引用项目文件、技能与模板、直接运行命令（动手会话） |
