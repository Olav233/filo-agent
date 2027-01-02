<h1 align="center">
  <img src="docs/assets/icon.png" alt="" width="72" valign="middle" /> Filo
</h1>

<p align="center">
  <a href="https://github.com/Olav233/filo-agent/releases/latest"><img src="https://img.shields.io/github/v/release/Olav233/filo-agent?style=flat&label=%E7%89%88%E6%9C%AC&color=3f8f6a" alt="最新版本" /></a>
  <img src="https://img.shields.io/badge/macOS%2013%2B-Apple%20Silicon%20%C2%B7%20Intel-5b5b57?style=flat" alt="macOS 13 及以上，支持 Apple 芯片和 Intel" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E5%BC%95%E6%93%8E%E4%B8%8E%20CLI-MIT-526693?style=flat" alt="引擎与 CLI 采用 MIT 许可证" /></a>
</p>

<p align="center"><sub><a href="README.md">English</a> · 中文</sub></p>

<h2 align="center">一句话派活，几个项目同时开工</h2>

<p align="center">
  说出你要做的事，Filo 把它们分给对应的项目。<br />
  Codex、Claude Code 或 Filo 自带的 agent 动手，结果回到同一个对话。
</p>

<h3 align="center"><a href="https://github.com/Olav233/filo-agent/releases/download/v0.3.1/Filo-v0.3.1-macOS-universal.dmg">下载 macOS 版</a></h3>

<p align="center"><sub><a href="#安装">安装</a> · <a href="#第一次使用">第一次使用</a> · <a href="#支持的-agent">支持的 agent</a> · <a href="#命令行">命令行</a> · <a href="#许可">许可</a></sub></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/zh-CN/hero-dark.webp" />
    <img src="docs/assets/zh-CN/hero-light.webp" alt="一句话让三个项目同时开工，两个已经完成，右侧是 Claude Code 正在第三个项目里改文件" width="960" />
  </picture>
</p>

## 功能

<table>
<tr>
<td width="50%" valign="middle">

### 一处说完

把几件事写在一句话里。中控判断每件事属于哪个项目，几个项目同时开工。

可以直接派发，也可以逐个确认后再开始。

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/zh-CN/dispatch-dark.webp" />
    <img src="docs/assets/zh-CN/dispatch-light.webp" alt="一句话在三个项目里开始任务，完成后各自的卡片显示结果" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 中途换 agent

先用 Codex 做，再让 Claude Code 接着做。之前的问答、工具结果和文件改动都会带过去。

历史超出新模型的窗口时，由它先压缩，可能多用一些额度。

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/zh-CN/switch-dark.webp" />
    <img src="docs/assets/zh-CN/switch-light.webp" alt="在 Codex 的对话里从模型菜单选择 Claude Code，由它继续" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 用你现有的账号

登录编码 agent，就能用它自己的模型和额度。支持的 11 个 agent 里，有 9 个还可以使用你在 Filo 里接入的供应商，不登录也行。

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/zh-CN/agents-dark.webp" />
    <img src="docs/assets/zh-CN/agents-light.webp" alt="本机已安装的编码 agent，以及各自的版本和模型数量" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 按标签分工

给一个模型贴上「后端」，另一个贴上「前端」，再找一个负责「测试」。项目主控按标签和备注分派工作。

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/zh-CN/roles-dark.webp" />
    <img src="docs/assets/zh-CN/roles-light.webp" alt="执行模型分别标注为后端、前端、测试和调研" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 回答可以直接看

文字说不清时，回答里可以放一个可操作的预览，颜色和应用一致。点其中的按钮，你的选择会填进输入框。

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/zh-CN/visual-dark.webp" />
    <img src="docs/assets/zh-CN/visual-light.webp" alt="回答里展示三种输入框形状，每种都有选择按钮" width="100%" />
  </picture>
</td>
</tr>
</table>

<sub>截图来自 v0.3.1，其中的项目、对话、模型和版本号均为示例。</sub>

**还有这些**

- **批准方式**　可选只读规划、每步批准、自动改文件或完全访问。部分编码 agent 只在项目级别询问一次，不会逐次询问每处修改。
- **文件锁**　两个 agent 要改同一个文件时，后来的会等待。
- **接自己的模型**　填 DeepSeek、OpenAI、Google 等供应商的 API Key，也可以接兼容接口或本机模型。
- **技能和 MCP**　输入 `/` 即可使用，第三方 agent 也支持。
- **浏览器与电脑操作**　在你允许的网页和 Mac 应用里操作。电脑操作需要 macOS 14 及以上。
- **长对话**　跳回之前的任一提问，支持搜索、分支和归档，可导出为 HTML 或 Markdown。

---

## 支持的 agent

<p>
  <a href="https://developers.openai.com/codex/cli"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/codex-dark.svg" /><img src="docs/assets/agents/codex-light.svg" width="16" height="16" valign="middle" alt="" /></picture> Codex</kbd></a> &nbsp;
  <a href="https://code.claude.com/docs"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/claude-dark.svg" /><img src="docs/assets/agents/claude-light.svg" width="16" height="16" valign="middle" alt="" /></picture> Claude Code</kbd></a> &nbsp;
  <a href="https://opencode.ai"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/opencode-dark.svg" /><img src="docs/assets/agents/opencode-light.svg" width="16" height="16" valign="middle" alt="" /></picture> OpenCode</kbd></a> &nbsp;
  <a href="https://github.com/earendil-works/pi"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/pi-dark.svg" /><img src="docs/assets/agents/pi-light.svg" width="16" height="16" valign="middle" alt="" /></picture> pi</kbd></a> &nbsp;
  <a href="https://omp.sh"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/omp-dark.svg" /><img src="docs/assets/agents/omp-light.svg" width="16" height="16" valign="middle" alt="" /></picture> omp</kbd></a> &nbsp;
  <a href="https://qwenlm.github.io/qwen-code-docs"><kbd><img src="docs/assets/agents/qwen.svg" width="16" height="16" valign="middle" alt="" /> Qwen Code</kbd></a> &nbsp;
  <a href="https://www.kimi.com/code/docs/en"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/kimi-dark.svg" /><img src="docs/assets/agents/kimi-light.svg" width="16" height="16" valign="middle" alt="" /></picture> Kimi Code</kbd></a> &nbsp;
  <a href="https://agent.minimax.io/docs/cli/features"><kbd><img src="docs/assets/agents/minimax.svg" width="16" height="16" valign="middle" alt="" /> MiniMax Code</kbd></a> &nbsp;
  <a href="https://qoder.cn/cli"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/qoder-dark.svg" /><img src="docs/assets/agents/qoder-light.svg" width="16" height="16" valign="middle" alt="" /></picture> Qoder CN</kbd></a> &nbsp;
  <a href="https://docs.qoder.com/cli/quickstart"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/qoder-dark.svg" /><img src="docs/assets/agents/qoder-light.svg" width="16" height="16" valign="middle" alt="" /></picture> Qoder</kbd></a> &nbsp;
  <a href="https://www.codebuddy.cn/docs/cli"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents/workbuddy-dark.svg" /><img src="docs/assets/agents/workbuddy-light.svg" width="16" height="16" valign="middle" alt="" /></picture> WorkBuddy Code</kbd></a>
</p>

不装这些也能用。Filo 自带 agent，接上一个模型即可。

## 安装

**桌面版**　适用于 macOS 13 及以上，支持 Apple 芯片和 Intel。

1. 下载[通用版 DMG](https://github.com/Olav233/filo-agent/releases/download/v0.3.1/Filo-v0.3.1-macOS-universal.dmg)，可用 [SHA-256 文件](https://github.com/Olav233/filo-agent/releases/download/v0.3.1/SHA256SUMS.txt)校验。
2. 打开后把 **Filo Agent** 拖入「应用程序」。

应用已使用 Developer ID 签名，DMG 已通过 Apple 公证。升级前先退出 Filo 并备份数据。数据目录里的 API 密钥是明文，请勿分享或同步该目录及其备份。历史版本见[全部发布](https://github.com/Olav233/filo-agent/releases)。

**命令行**　从本仓库构建，见[命令行](#命令行)。

### 第一次使用

1. 在「设置 → 模型供应商」接入一个模型。
2. 在「设置 → 工作区与项目」添加项目文件夹。
3. 想用其他编码 agent，先在本机安装并登录，再到「设置 → 分工与派发」安排谁做什么。
4. 回到中控，把下面的项目名换成你自己的，试一次只读任务：

> 分别查看记账本和博客的 README，告诉我每个项目怎么启动、怎么跑测试。先不要改文件。

界面支持中文和英文。

## 工作原理

```text
        你说需求
           │
         中控 ───────────── 判断属于哪个项目
      ┌────┴────┐
  项目主控    项目主控 ───── 拆步骤、验收
      │          │
  执行 agent  执行 agent ─── Codex、Claude Code … 或 Filo 自带的
      └────┬────┘
        回到对话
```

## 命令行

本仓库是 Filo 自带 agent 的 Rust 引擎，以及配套的命令行工具。可以在终端发起模型回合、审批工具操作、保存和恢复会话，无需桌面应用、Bun 或 Node.js。

使用 Rust stable 构建，已在 1.100.1 上验证。第二条命令只回显输入，不连接模型。

```sh
cargo build --locked -p filo-agent --bin filo-agent
./target/debug/filo-agent run --echo '你好，Filo'
```

### 连接本机模型

先启动一个兼容 OpenAI Chat Completions 流式接口的本机服务，再把 `my-model` 换成它已加载的模型。

```sh
./target/debug/filo-agent run --model my-model '概括一下事件循环的作用'
printf '解释一下线程和会话的关系' | ./target/debug/filo-agent run --model my-model --base-url http://127.0.0.1:8080/v1 -
./target/debug/filo-agent run --model my-model --tools '读取 README.md 并概括本项目'
```

- 默认地址为 `http://127.0.0.1:11434/v1`，只接受本机回环地址。
- 服务须支持无需真实密钥的请求，程序发送固定占位值。
- 文本上下文按 32768 token 估算，单次输出上限为 4096 token。

> [!WARNING]
> 工具默认关闭。`--tools` 需要交互终端和支持工具调用的模型。每次读写、查找、编辑和运行 Bash 前都会显示参数，只有输入 `y` 才批准这一次。工具以当前用户权限运行，当前目录不是沙箱，路径和命令可以访问其他目录。工具结果会发回你选择的服务。

### 继续之前的会话

会话默认是临时的。用 `--sessions` 指定一个专用私有目录即可保存。程序会在标准错误流输出 `session: ` 和会话引用，请复制完整引用，包括开头的连字符。

```sh
./target/debug/filo-agent run --model my-model --sessions "$HOME/.filo-cli/sessions" '我们把这个项目叫作松树'
./target/debug/filo-agent run --model my-model --sessions "$HOME/.filo-cli/sessions" --resume '上一步返回的完整引用' '项目叫什么？'
```

会话是明文 JSONL，可能包含输入、回答和工具内容，请勿提交到仓库。恢复时使用当前工作目录，并向原记录追加消息。

### 作为协议服务运行

无参数启动时，`filo-agent` 使用按行分隔的 JSON-RPC 2.0。宿主依次发送 `initialize`、`providers/set`、`thread/start`、`turn/start`，随后处理权限请求和回合事件。消息结构见[协议 Schema](filo-protocol/schema.json)。信任边界、模型凭据和工具许可由宿主负责，切勿向不可信的调用者暴露标准输入输出。独立版可把会话导出为 Markdown，HTML 导出随桌面版提供。

| Crate | 负责什么 |
| --- | --- |
| [`filo-agent`](filo-agent) | 协议、线程、工具和命令行 |
| [`filo-llm`](filo-llm) | 模型请求和流式响应 |
| [`filo-session`](filo-session) | 会话记录、索引和上下文 |
| [`filo-protocol`](filo-protocol) | 请求、事件和消息类型 |

## 开发

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test --locked
```

命令行成功返回 0，运行失败返回 1，选项错误返回 2。发现问题或有想法，欢迎[提交 issue](https://github.com/Olav233/filo-agent/issues)。

## 许可

本仓库的引擎和命令行工具采用 [MIT 许可证](LICENSE)，第三方组件保留[各自的声明](notices)。

**Filo 桌面版不开源。** 可免费下载，适用应用内附的许可协议。它的源码不在本仓库，GitHub 生成的源码归档也只包含引擎和命令行工具。Filo 图标和截图不适用 MIT 许可证。各 agent 的名称和标志归其所有者所有。
