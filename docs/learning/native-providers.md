# 原生供应商与桌面验收

2026-12-12，阶段 11。可运行版本和构建入口见 [开发说明](../development.md)，功能差异见[旧客户端迁移对照](legacy-parity.md)。

## 在设置里接入

1. 打开「设置 → 模型与供应商 → 添加供应商」。点选 DeepSeek、OpenAI、Anthropic 或 Google，粘贴 API Key 后按回车保存。GitHub Copilot 在同一位置填写 Copilot API Token。内置供应商共 41 家，其中 36 家可以只填一项凭据。另外 5 家是 Amazon Bedrock、Azure、Cloudflare AI Gateway、Cloudflare Workers AI 和 Google Vertex AI，会显示地区、项目、账号或认证方式等相关字段。自定义地址请选「兼容 API 服务」。
2. 保存后可设为默认、设置角色与项目覆盖。展开「高级设置」可以筛选、增删或停用模型、设置 Azure 部署名称、测试连接。**测试连接会发出一次独立请求，商业模型可能产生费用。** 切换供应商地址或协议时按表单要求重新提供凭据。
3. 换 Key 时直接填入新值保存。要停用并清除本机凭据，点开已连接的内置供应商，选择「移除凭据」或设备授权的「退出登录」。确认后保留模型和角色设置，不会吊销供应商端的密钥。以后点开同一条「未连接」记录，重新填写并按回车即可恢复使用。要连配置一起删除，可在已连接条目的「高级设置」中选择「删除供应商」。
4. ChatGPT 套餐账号点「退出登录」并确认后会从列表移除。再次使用时，点「添加供应商」选择 ChatGPT。1212e 启动时自动清理旧版已退出账号。仍显示「需要重新登录」的账号可以重新授权，也可以明确退出。

1212d 已移除旧版配置导入。内置项、编辑页和已保存连接使用同一服务标识选图标。Radius 暂用 R。下图把真实菜单项排为三列供核对，应用中仍为单列。

![供应商图标对照](../../artifacts/stage-11/provider-logos-1212d.jpg)

![选中 DeepSeek 后的快速填写界面](../../artifacts/stage-11/quick-provider-zh.jpg)

![在 DeepSeek 条目中确认移除本机凭据，保留模型设置。界面使用模拟数据](../../artifacts/stage-11/provider-sign-out-zh.jpg)

内置清单和默认模型均来自本机 Pi 1.7.0 的静态资料，覆盖 55 组协议或地区，共 1,691 条模型定义。首次保存按内置默认模型初始化三个角色。替换密钥会保留已有模型与角色设置。此前按单一协议保存的配置不会自动扩充，避免修改用户的模型清单。账号实际可用范围由服务、地区和部署决定。

7 家多协议服务在新增时默认选择全部模型。每家只用一份凭据，宿主只在该预设指定的同一来源内选路径。也可在保存前展开「高级设置」指定协议。Bedrock 按所选地区填入模型，切换地区后重新填写凭据。

| 服务 | 预设模型数 |
|---|---:|
| OpenRouter | 415 |
| OpenCode Zen | 83 |
| Cloudflare AI Gateway | 56 |
| Azure | 42 |
| Fireworks | 42 |
| GitHub Copilot | 33 |
| OpenCode Go | 31 |

| 接入 | 需要提供 | 本轮验证 |
|---|---|---|
| Google Gemini | API Key | 合成端点、分包、工具结果与签名回传 |
| Vertex AI | 项目、地区、服务账号 JSON 或访问令牌 | 访问令牌连接、服务账号签名、并发续期、过期响应隔离 |
| Amazon Bedrock | 区域和 API Key，或 IAM 访问密钥及可选的会话令牌 | 签名向量、Nova 对话、分段二进制事件、截断和校验失败 |
| Azure OpenAI | 资源名称、部署名称和 API Key | Responses 连接与聊天、部署名保留，Chat Completions 路由测试 |
| Mistral、Radius | 相应 API 凭据 | Mistral 兼容目录协议转换为 [Chat Completions](https://docs.mistral.ai/api/endpoint/chat)，Radius 使用 Pi Messages。均用合成端点测试连接和聊天 |
| OpenRouter | API Key 或[浏览器授权](https://openrouter.ai/docs/guides/overview/auth/oauth) | PKCE、回环回调校验、取消及失败重试 |
| GitHub Copilot | Copilot API Token 或获准的设备授权 | 三种请求格式和本地换票。尚未验证真实账户权限 |
| ChatGPT | Filo 套餐授权 | 早期预览已验证真实聊天与派活。新凭据文件和续期仍需用真实账号确认 |

Google、AWS 和 Azure 的参考接口见 [Rust 模型层](../design/rust-agent.md)。迁移中给每个模型预留至少一个输入 token，最大输出取目录值、上下文减一和 100 万三者的最小值。

## 设备授权如何打包

在执行[桌面打包命令](../development.md#打开原版界面的桌面预览)的环境中配置各家**分配给 Filo 的公开客户端 ID**。Rust 宿主编译时读取，应用运行过程中改环境变量不会改变入口。缺省、空值或格式不合规时，保留该供应商的 API 凭据入口。模型请求仍由本机代理转发。不要将客户端密钥、令牌或服务账号文件内容作为构建参数。

| 供应商 | 构建环境变量 |
|---|---|
| GitHub Copilot | `FILO_GITHUB_COPILOT_CLIENT_ID` |
| Kimi | `FILO_KIMI_CLIENT_ID` |
| xAI | `FILO_XAI_CLIENT_ID` |
| Meta | `FILO_META_CLIENT_ID` |
| Radius | `FILO_RADIUS_CLIENT_ID` |

登录只对匹配的官方服务根地址与协议开放。[设备授权流程](https://www.rfc-editor.org/rfc/rfc8628.html)中，宿主把用户验证码和访问地址交给界面，轮询和保存均由宿主负责。用户取消、拒绝或换票失败时，已有连接不变。多个请求共用一次续期，迟到的 401 只能使发出该请求时使用的令牌失效。

五家均使用测试注册值或本地响应验证代码路径。Kimi 另测了界面授权、重试和发消息。当前预览没有配置这五家的正式 ID。生产接入需要分别核对 Filo 的登记、权限范围和续期。特别是 GitHub 的[设备授权](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)与 [Copilot 访问资格](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/authenticate)要分开验收。GitHub 和 Meta 的二次换票路径参照本机 Pi 1.7.0，尚未得到供应商对 Filo 的独立接入确认。

## 本机凭据

- macOS 按用户选择使用明文文件，目录 `0700`、文件 `0600`。隔离预览在 `~/Library/Application Support/com.olav.filo.dispatch-preview/credentials/`，正式升级在 `~/Library/Application Support/com.olav.pidesk/credentials/`。旧钥匙串项目保留，需重新填写密钥或登录。同一系统用户的程序、备份和同步工具仍可能读取文件。交付程序、发送日志或共享配置时应排除整个凭据目录。
- Windows 仍按当前用户的 [DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) 加密，保存在 Filo 本机应用数据的 `credentials/` 下。跨用户、跨机器或密文损坏时需重新授权。该路径已交叉编译，解密、轮换和登录需在 Windows 上实际验证。
- 模型、联网搜索、ChatGPT 和远程 MCP 按用途与编号分开。更新先完整写入临时文件再原子替换。界面只收到已配置状态、限额和必要的错误提示。移除本机授权后，延迟返回的续期结果不能恢复已删除的模型凭据。

## 升级时选择专用浏览器

隔离预览始终使用自己的浏览器配置。正式升级包在「设置 → 联网与电脑操作 → 浏览器操控」首次开启时，如果检测到旧 Filo 专用浏览器且还没有新版配置，会让用户选择。

- **使用新配置** 为默认选项，需要重新登录网站。
- **沿用旧版 Filo 的登录状态** 直接使用旧版专用目录，不复制浏览器文件。Filo 可访问其中已登录的网站。随后清除浏览器数据也会影响旧版。
- 取消保持关闭。选定后再关闭和启用会保留原选择。没有旧配置时直接使用新配置。两种方式均不接管日常浏览器。

[中文浅色界面](../../artifacts/stage-11/profile-choice-light-zh.png) · [英文深色界面](../../artifacts/stage-11/profile-choice-dark-en.png) · [全部界面验收记录](../../artifacts/stage-11/desktop-parity-browser.json)

Filo 的模型密钥、专用浏览器的网站登录、自动化测试分别管理。自动化测试使用独立程序与临时目录，配置方法见[浏览器表单对比](../development.md#浏览器表单对比)。无需重置系统钥匙串。用户自行打开的浏览器仍按浏览器自身的设置保存网站数据。

在打包的 macOS 升级候选上，临时目录里准备了旧版浏览器标记。实际点击开关后默认选中「使用新配置」。点取消后旧标记保留，新版开关仍关闭，磁盘上没有新的浏览器配置或凭据。

## 任务进度和批准

- 打开中控或动手会话，输入栏默认显示「每步批准」。选择「只读规划」后，仍在等批准的写入会取消，正在执行的操作会继续。调回「每步批准」后重新询问。
- 文件和命令可以分别选择在本会话内允许。跨目录时请核对批准卡列出的授权位置。只读执行 Agent 始终只能读取。切换批准模式会清空会话授权。
- 进度卡显示分析、执行或验收。排队写文件时可以看到文件和占用者，有需要回答的请求会优先显示。三分钟没有新动作会显示经过的时间。

## 后台运行与退出

在隔离预览中给测试项目派一条无写入的需求。项目主控处于运行中时，用以下步骤核对窗口行为。

1. 关闭主窗口。从 Mac 程序坞或 Windows 托盘重新打开，应仍能看到同一需求及最新进度。
2. 需求仍在运行时，在 Mac 按 ⌘Q，或从 Windows 托盘选择「退出 Filo」。取消确认后，需求继续执行。重复请求退出时同一时间只显示一个确认框。
3. 点击执行线程中的「返回」，应先回到项目主控，再回到中控。若上级会话已删除，其入口应消失。
4. 需求结束后再退出，不应再要求确认。切换界面语言后，Windows 托盘和退出确认文案应随之更新。

本轮在 macOS 测试副本里发送模拟的运行中需求。修复前按 ⌘Q 直接退出，修复后从应用菜单或 ⌘Q 退出都先显示确认，取消后同一任务仍在。英文提示和确认退出也已验证。独立浏览器验证了逐级返回。Windows 托盘和退出确认、macOS 从 Dock 菜单退出待实机检查，见[桌面验收数据](../../artifacts/stage-11/desktop-migration-checks.json)。

## 快速接入验收

- 通用升级候选在 Apple Silicon 的临时数据目录下抽查了 Anthropic 和 Google。两者都是点选后直接聚焦 API Key，默认折叠高级设置。取消后临时凭据目录为空。未在 Intel Mac 运行。

- macOS 预览中用无效文本接入 DeepSeek，确认移除后恢复原条目，界面再次显示 2 / 2。重复移除并退出，检查临时配置里仍为一个 DeepSeek 条目，凭据目录为空。升级候选中打开 OpenAI 表单，焦点自动落在 API Key，取消后未保存。两项都没有调用模型。
- 模拟宿主检查移除确认、取消、失败重试、英文和编辑版本冲突。Rust 测试覆盖重启、迟到的续期、撤销代理路由、写入失败回滚、保留另一供应商和已停用模型。
- 独立 Headless Shell 使用临时配置和模拟宿主，遍历所有菜单项。核对密钥框焦点、空白禁用、回车保存、失败重试、授权入口、地区切换、云配置、自定义服务和英文。替换模拟凭据后 OpenRouter 仍有 415 个模型。
- 打包后的 macOS 预览使用临时数据和无效测试文本。OpenCode Zen 一次保存后模型菜单显示 83 / 83，刷新后仍完整。高级设置中搜索 Gemini，结果对应 Google Gemini 格式。移除测试条目后仅剩本机服务，测试目录未保留凭据。
- Rust 宿主离线构造了 7 家服务的 20 组协议请求，核对目标、凭据头和共享限流。真实 Agent 在同一供应商下切换四种协议，请求本机合成服务并收到四个预期回复。没有验证真实账号的权限及计费。详见[桌面验收记录](../../artifacts/stage-11/desktop-migration-checks.json)。

## 真实与模拟的边界

本轮使用隔离目录、本机模型响应和临时浏览器。浏览器选择用模拟设置服务检查界面，用 Rust 临时目录测试选择持久化、拒绝路径替换和预览隔离。没有复制真实登录资料、执行付费请求或覆盖安装。Windows x64 压缩包已检查可执行文件架构、动态依赖、目录清单与解压完整性。正式安装、系统授权、平台通知、真实余额和生产登录仍需单独验收。
