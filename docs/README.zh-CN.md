<h1 align="center">
  <img src="assets/icon.png" alt="" width="72" valign="middle" /> Filo
</h1>

<p align="center">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3f8f6a?style=flat" alt="MIT 协议" /></a>
  <img src="https://img.shields.io/badge/macOS-13%2B-3f8f6a?style=flat" alt="macOS 13 及以上" />
  <img src="https://img.shields.io/badge/Windows-%E5%BE%85%E5%AE%9E%E6%9C%BA%E9%AA%8C%E6%94%B6-9a9a94?style=flat" alt="Windows 版待实机验收" />
  <img src="https://img.shields.io/badge/Rust%20%C2%B7%20Bun%20%C2%B7%20Vue-5b5b57?style=flat" alt="Rust、Bun、Vue" />
</p>

<p align="center"><sub><a href="../README.md">English</a> · 中文</sub></p>

<h2 align="center">一句话派活，几个项目同时开工</h2>

<p align="center">
  Filo 是一个桌面应用。你在一个对话里说需求，它找到对应的项目，<br />
  派给你已经在用的 Claude Code、Codex、Qwen Code 或自选模型，做完回来报告。
</p>

<h3 align="center"><a href="#安装">安装</a> &nbsp;·&nbsp; <a href="#支持的编码-agent">支持的编码 agent</a> &nbsp;·&nbsp; <a href="development.md">开发说明</a></h3>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/zh-CN/hero-dark.webp" />
    <img src="assets/zh-CN/hero-light.webp" alt="在一个对话里提出两个需求，记账本的需求由 Claude Code 执行，个人博客的需求已经完成并报告" width="960" />
  </picture>
</p>

## 功能

<table>
<tr>
<td width="42%" valign="middle">

### 中控派活

一次说几件事，中控会分给对应的项目，同时推进。进度、改动和下一步建议都回到这个对话里。

可以自动派发，也可以每次先确认。

</td>
<td width="58%">
  <img src="assets/zh-CN/dispatch.webp" alt="输入一句话后，两个项目的需求同时开始，完成后各自报告" width="100%" />
</td>
</tr>
<tr>
<td width="42%" valign="middle">

### 看得见是谁在做

派给编码 agent 的活会用终端样式显示：读了什么、改了哪几行、跑了什么命令、测试过没过。

</td>
<td width="58%">
  <img src="assets/zh-CN/terminal.webp" alt="Claude Code 在终端样式的会话里读文件、新增代码、修改代码并运行测试" width="100%" />
</td>
</tr>
<tr>
<td width="42%" valign="middle">

### 用你现有的账号

本机装好并登录的编码 agent，点「检测」就能选用，模型列表从各家程序读取。用的是你在各家的账号和额度，Filo 不接触它们的登录信息。

</td>
<td width="58%">
  <img src="assets/zh-CN/agents.webp" alt="设置里列出各家编码 agent 是否可用，以及可用的模型数" width="100%" />
</td>
</tr>
<tr>
<td width="42%" valign="middle">

### 按标签分工

给模型贴上「前端」「测试」「难活」这样的标签，或写一句说明，项目主控就照着派。思考强度可以逐个设置。

</td>
<td width="58%">
  <img src="assets/zh-CN/roles.webp" alt="四个执行模型各有标签和思考强度" width="100%" />
</td>
</tr>
</table>

<sub>图中的项目、对话和模型回复都是演示数据。</sub>

**还有这些：**

- **动手前先问**：可选只读规划、每步批准、自动改文件或完全访问。编码 agent 改文件、跑命令也走同一套批准。
- **互不踩脚**：几个 agent 同时改一个项目时，由文件锁排队。
- **直接接模型**：填 API Key 即可使用 DeepSeek、OpenAI、Google 等供应商，也能接兼容接口和本地模型。
- **浏览器与电脑操作**：在你授权后操作网页和本机应用。
- **技能和 MCP**：在对话里输入 `/` 调用技能和提示模板，也能连接 MCP 服务器。
- **会话归你**：会话存在本机，可以搜索、分支、归档，导出 HTML 或 Markdown。

## 支持的编码 agent

<p>
  <a href="https://developers.openai.com/codex/cli"><kbd>Codex</kbd></a> &nbsp;
  <a href="https://code.claude.com/docs"><kbd>Claude Code</kbd></a> &nbsp;
  <a href="https://opencode.ai"><kbd>OpenCode</kbd></a> &nbsp;
  <a href="https://github.com/earendil-works/pi"><kbd>pi</kbd></a> &nbsp;
  <a href="https://omp.sh"><kbd>omp</kbd></a> &nbsp;
  <a href="https://qwenlm.github.io/qwen-code-docs"><kbd>Qwen Code</kbd></a> &nbsp;
  <a href="https://www.kimi.com/code/docs/en"><kbd>Kimi Code</kbd></a> &nbsp;
  <a href="https://agent.minimax.io/docs/cli/features"><kbd>MiniMax Code</kbd></a> &nbsp;
  <a href="https://docs.qoder.cn/cli"><kbd>Qoder CN</kbd></a> &nbsp;
  <a href="https://docs.qoder.com/cli"><kbd>Qoder</kbd></a> &nbsp;
  <a href="https://www.codebuddy.cn/docs/cli"><kbd>WorkBuddy Code</kbd></a>
</p>

没有安装这些也能用，Filo 自带执行 agent，接上一个模型即可。

## 安装

目前需要从源码构建。先装好 [Bun](https://bun.sh)、[Rust](https://rustup.rs) 和 Xcode 命令行工具，然后运行：

```bash
git clone https://github.com/Olav233/filo-agent.git
cd filo-agent/app
bun install
bun run build:macos "$PWD/../artifacts/Filo.app"
```

首次构建会下载电脑操作用的驱动并核对校验值。完成后双击 `artifacts/Filo.app`。Windows 的构建方法见[桌面应用说明](../app/README.md#开发与打包)，还没有在 Windows 电脑上验收。

### 第一次使用

1. 在「设置 → 模型供应商」添加一个供应商。
2. 在「设置 → 工作区与项目」添加项目文件夹。
3. 想用编码 agent，就到「设置 → 编码 agent」点「检测」，再去选模型。
4. 回到对话，直接说要做什么。

界面默认跟随系统语言，可以在「设置 → 外观」里改。

macOS 上，填写的密钥以明文保存在本机应用数据目录，只有当前用户可读。不要分享或同步这个目录。

## 工作原理

```text
        你说需求
           │
         中控 ───────────── 判断属于哪个项目
      ┌────┴────┐
  项目主控    项目主控 ───── 拆步骤、验收
      │          │
  执行 agent  执行 agent ─── Claude Code、Codex … 或 Filo 自带的
      └────┬────┘
        回到对话
```

| 部分 | 位置 | 负责什么 |
|---|---|---|
| 界面和桌面宿主 | [`app/`](../app/) | 窗口、凭据、模型代理、浏览器与电脑操作 |
| 核心 | [`core/`](../core/) | 派活、批准、文件锁、接入编码 agent |
| 引擎 | [`agent/`](../agent/) | Rust 写的 agent 引擎：模型循环、工具、会话文件 |

设计细节见 [Filo agent 协议](design/agent-protocol.md)、[引擎设计](design/rust-agent.md)和[决定记录](decisions.md)。

## 开发

```bash
cd app && sh scripts/dev-preview-macos.sh --isolated
```

使用临时数据打开开发窗口，保存界面代码后自动刷新。测试、打包和评测见[开发说明](development.md)。

## 协议

[MIT](../LICENSE)。随应用分发的第三方程序和库各有自己的协议，见 [notices](../app/src-tauri/notices/)。
