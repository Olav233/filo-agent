# Windows 移植任务说明

目标：让 Filo Agent 在 Windows 10/11（x64 优先，arm64 次之）上能构建、安装、运行，功能尽量与 macOS 版一致。macOS 版行为不得改变。

最初的任务清单来自 macOS 上的代码审阅。下方清单保留移植前的问题描述，当前实现的验证记录见文末。

## 环境

- Windows 10/11，已安装 WebView2 Runtime（Win11 自带）
- Bun、Rust（rustup，MSVC 工具链）、Visual Studio Build Tools（含 “使用 C++ 的桌面开发”）
- Git for Windows（pi 的 bash 工具大概率依赖 Git Bash，需实测确认）
- 能访问 GitHub Releases：构建脚本会下载 pi 1.7.0 和 Cua Driver 0.73.1

注意 `src-tauri/.cargo/config.toml` 把 `target-dir` 写死为一个 macOS 路径。Windows 上不要用它：设置环境变量 `CARGO_TARGET_DIR` 覆盖，或者给这个文件加平台判断，不要直接改成 Windows 路径而破坏 macOS。

```bash
bun install
bun test               # 现有 JS 测试，改动前先跑一次记下基线
cd src-tauri && cargo test
```

## 原则

- 用 `#[cfg(windows)]` / `#[cfg(target_os = "macos")]` 和 `process.platform` 分支，不删、不改 macOS 分支的行为。
- 不新增后端、不引入大依赖；需要 Windows API 时优先用已在依赖树里的 crate（Tauri 已带 `windows` 系列 crate）。
- 涉及密钥、批准模式、路径范围判断的改动是安全相关的，宁可拒绝也不要放行，并补测试。
- 每完成一项，跑 `bun test` 和 `cargo test`，不要为了通过而删改测试。

## 任务清单（按优先级）

### P0 能编译、能启动

1. **pi 运行时准备** — `scripts/prepare-pi.js`
   现在写死下载 `pi-darwin-<arch>.tar.gz` 并调用 `codesign`。加 Windows 分支：下载 `pi-windows-x64.zip`（arm64 视发行页是否提供），在构建机上计算并固定 SHA-256，跳过签名步骤。确认 Windows 包内引擎可执行文件名（大概率是 `pi.exe`）和原生模块路径，同步修改 `binaries()`、存在性判断，以及 `src-tauri/src/lib.rs` 里定位 pi 可执行文件的代码。
   资源按 `std::env::consts::ARCH`（`x86_64` / `aarch64`）分目录，Windows 保持同样结构。

2. **构建入口与打包** — `package.json`、`scripts/build-macos.js`、`src-tauri/tauri.conf.json`
   `bun run tauri` 现在走 `build-macos.js`。给 Windows 一个直接调用 Tauri CLI 的入口（如 `build:windows`），并让 `tauri` 脚本在 Windows 上不进入 macOS 专属逻辑（`tccutil`、`codesign`）。
   `bundle.targets` 只有 `app`、`dmg`，Windows 需要 `nsis`（或 `msi`）。可以用平台配置文件 `tauri.windows.conf.json` 覆盖，避免影响 macOS。
   `prepare-cua.js` 已支持 Windows，确认在 Windows 上能跑通（它调用 `curl.exe` 和 `tar`，Win10 1803+ 自带）。

3. **用户目录** — `src-tauri/src/lib.rs` 的 `home()`
   只读 `HOME`，Windows 上会退回 `/`。改为 Windows 读 `USERPROFILE`（或 Tauri 的 `home_dir()`）。全局搜一遍其他直接读 `HOME` 的地方，包括 `src-tauri/desktop/*.js`。

4. **PATH** — `src-tauri/src/lib.rs` 的 `tool_path()`
   用 `$SHELL -lc` 取登录 shell 的 PATH，Windows 上会失败后退回当前 PATH。改成 Windows 直接用当前 PATH，避免每次尝试启动 `/bin/zsh`。

### P1 核心功能可用

5. **第三方供应商通道（最关键）** — `src-tauri/src/providers.rs` 的 `connect_engine` / `engine_catalog`、`src-tauri/desktop/providers.js`、`src-tauri/src/lib.rs` 启动 pi 处
   macOS 用 `UnixStream::pair()`，靠 `pre_exec` 让 pi 子进程继承一个 fd，pi 端通过 `/dev/fd/N` 重新打开，按「写 1 字节请求 → 读 4 字节大端长度 + JSON」的协议获取已启用供应商和 API Key。这部分在非 macOS 上整体不编译，所以 **Windows 上用户配置的供应商全部不可用**。
   需要一个 Windows 等价实现，要求：
   - 只有对应的 pi 子进程能连上，其他进程拿不到密钥（例如随机名称的命名管道 + 只接受一个客户端 + 一次性令牌经环境变量传入，或匿名管道句柄定向继承）；
   - 协议保持不变，`providers.js` 只换取得通道的方式；
   - pi 端读写是同步的（`readSync` / `writeSync`），选型时确认 Node/Bun 在 Windows 上对该通道支持同步读写；
   - 子进程退出、桌面端重启 pi 时通道正确关闭，不泄漏句柄。
   `engine_catalog` 里的 macOS 钥匙串迁移逻辑（`vault`）Windows 不需要，凭据已存于 `credentials.rs` 管理的 `auth.json`。

6. **路径与安全判断** — `src-tauri/desktop/scope.js`、`src-tauri/desktop/approval.js`
   这两处判断工具调用是否越出项目目录、bash 命令是否只读，按 Unix 路径和命令写成。Windows 下要处理：盘符（`C:\`）、反斜杠与正斜杠混用、大小写不敏感比较、UNC 路径（`\\server\share`、`\\?\`）、Git Bash 风格路径（`/c/Users/...`）。为这些情况补测试，确保项目外路径不会被误判为项目内。

7. **技能链接** — `src-tauri/src/capabilities.rs`（`symlink` 处）
   只有 `#[cfg(unix)]` 分支，Windows 上不创建链接也不报错，链接的技能会静默失效。Windows 用目录联接（junction，无需管理员权限）或 `std::os::windows::fs::symlink_dir` 并在失败时返回明确错误。清理逻辑用 `fs::read_link` 判断，junction 下需确认能读到目标。

8. **文件时间** — `src-tauri/src/hub.rs` 的 `changed_at`
   Windows 只用修改时间，功能可接受，确认中控的「目录是否稳定」判断不受影响即可。

### P2 界面与体验

9. **标题栏** — `tauri.conf.json` 的 `titleBarStyle: Overlay`、`hiddenTitle`
   仅 macOS 生效。Windows 上检查顶部布局：是否给红绿灯按钮留了空白、`data-tauri-drag-region` 是否与系统标题栏重复。二选一：保留系统标题栏并去掉多余留白；或 `decorations: false` 并自绘最小化 / 最大化 / 关闭按钮。

10. **快捷键** — `src/App.vue`、`Sidebar.vue`、`Composer.vue`、`SettingsDialog.vue`、`UiDialog.vue`
    `App.vue` 里新建会话只判断 `metaKey`，Windows 上 Ctrl+N 无效。所有快捷键在 Windows 用 Ctrl；界面上显示的 `⌘` 按平台显示为 `Ctrl`。建议加一个平台工具函数统一处理。

11. **文案** — 「在 Finder 中显示」→「在资源管理器中显示」，「废纸篓」→「回收站」（前端组件、`workspace.rs` 错误信息、`src/lib/en.json` 英文对照都要改）。

12. **字体** — `Sidebar.vue` 用 macOS 系统圆体做字标，给 Windows 一个合适的回退字体栈（如 Segoe UI / 微软雅黑）。

### P3 电脑操作（Cua Driver）

13. `window_monitor.rs`、`cua_mcp.rs` 已有 Windows 命名管道分支，`cua_permissions.rs` 在非 macOS 上直接返回无缺失权限。需要实测：
    - 驱动能启动、能列出应用和窗口、截图、点击、输入；
    - 按应用名匹配（Windows 没有 bundle ID）；
    - 对以管理员权限运行的窗口操作失败时，给用户明确提示（UIPI 限制）。
    Cua Driver 在 Windows 上的稳定性未验证，若有功能缺失，记录下来，不要绕过安全检查强行实现。

## 验收

- `bun test`、`cargo test` 全部通过（与基线比较，没有新增失败）。
- `bun run tauri dev` 在 Windows 上能启动，完成以下流程：
  1. 对话模式发消息并收到回复；
  2. 动手模式打开一个项目，让 agent 读文件、改文件、运行一条命令，批准卡正常弹出；
  3. 添加一个第三方供应商（OpenAI 兼容即可），选它的模型对话成功；
  4. 只读规划模式下尝试写文件被拒绝；让 agent 写项目目录以外的路径（含 `C:\` 和 `/c/` 两种写法）会触发越界提示；
  5. 会话列表、重命名、移到回收站正常；
  6. 所有快捷键用 Ctrl 生效。
- 打包产物（NSIS 安装包）能在一台干净的 Windows 上安装并启动。
- 在 README「开发」一节补充 Windows 构建步骤。
- 汇报：改了哪些文件、每项如何验证、哪些没做或没验证。

## Windows x64 验证记录（2026-12-07）

| 范围 | 修改与实测 |
|---|---|
| 运行时与打包 | `scripts/prepare-pi.js` 校验 Windows x64 和 ARM64 压缩包并按架构部署。`scripts/tauri.js` 与平台 Tauri 配置提供开发和 NSIS 打包入口。两种 pi 压缩包的 SHA-256 和原生模块位置已核对，本机运行 x64。 |
| 供应商与认证 | `provider_pipe.rs` 在发送目录前核对连接方的进程 ID。`providers.rs` 与 `desktop/providers.js` 沿用原有协议。`lib.rs` 与 `accounts.rs` 共用 pi 可执行文件路径。Rust 测试覆盖允许对应子进程、拒绝其他进程和连接关闭。在桌面端添加本机 OpenAI 兼容测试服务后，实际收到该服务的回复。 |
| 文件、命令与批准 | `desktop/windows-scope.js`、`scope.js` 与 `approval.js` 处理 Windows 路径及命令。实测读文件、批准后写文件、运行 Git Bash、拒绝盘符路径与 Git Bash 路径的项目外写入，以及规划模式禁止写入。单元测试另覆盖目录联接、UNC 和设备路径。 |
| 技能、项目与会话 | `capabilities.rs` 使用目录联接。`hub.rs` 按 Windows 路径组件规范化目录。技能去重、失效链接清理、目录稳定性测试通过。已在桌面端验证会话列出、重命名和移到回收站。 |
| 桌面界面 | 平台判断、界面翻译、标题栏留白和文件引用已适配 Windows。在 WebView2 中验证 Ctrl+N、Ctrl+K、Ctrl+F、Ctrl+逗号、Ctrl+1、Ctrl+2 和 Ctrl+Enter。 |
| 电脑操作 | `cua_mcp.rs` 可按带或不带 `.exe` 的应用名匹配。在专用测试窗口中，通过 Filo 的 MCP 通道验证列窗、截图、后台点击，并回读文本框确认输入生效。 |

本机使用 MSVC x64 和 Windows SDK 10.0.26100.0。移植前的 JS 基线为 74 通过、1 跳过。准备好 Windows Cua Driver 后，最终 `bun test` 为 77 通过、0 跳过，`cargo test --locked` 为 26 通过。

已从最终 NSIS 安装包安装到本机独立目录，确认安装版 WebView2 界面加载、主 pi 进程启动，并通过安装目录内的 Cua Driver 完成测试窗口操作。测试安装随后已卸载。此次 x64 安装包的 SHA-256 为 `22931d784f22f1428647001583214f600170a46191d6fc3d95d6b87ac7f1c68b`。

仍待单独实测的环境包括 ARM64 真机、全新 Windows 系统、macOS 和管理员权限窗口。供应商验证使用本机测试服务及虚构密钥，未调用付费模型。
