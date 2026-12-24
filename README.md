<h1 align="center">
  <img src="docs/assets/icon.png" alt="" width="72" valign="middle" /> Filo
</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3f8f6a?style=flat" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/macOS-13%2B-3f8f6a?style=flat" alt="macOS 13 or later" />
  <img src="https://img.shields.io/badge/Windows-untested-9a9a94?style=flat" alt="Windows: builds, not yet tested on a real machine" />
  <img src="https://img.shields.io/badge/Rust%20%C2%B7%20Bun%20%C2%B7%20Vue-5b5b57?style=flat" alt="Rust, Bun and Vue" />
</p>

<p align="center"><sub>English · <a href="docs/README.zh-CN.md">中文</a></sub></p>

<h2 align="center">Say it once. Several projects get to work.</h2>

<p align="center">
  Filo is a desktop app. Tell it what you need in one conversation. It finds the right project,<br />
  hands the work to Claude Code, Codex, Qwen Code or a model you choose, and reports back.
</p>

<h3 align="center"><a href="#install">Install</a> &nbsp;·&nbsp; <a href="#supported-coding-agents">Supported agents</a> &nbsp;·&nbsp; <a href="#development">Development</a></h3>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.webp" />
    <img src="docs/assets/hero-light.webp" alt="One message asks for two things. Claude Code is working on the Ledger project, and the Blog project has already reported back" width="960" />
  </picture>
</p>

## Features

<table>
<tr>
<td width="42%" valign="middle">

### One place to ask

Mention several things at once. The hub sends each to its project, and they run side by side. Progress, changes and suggested next steps come back to the same conversation.

Let it dispatch on its own, or confirm each task first.

</td>
<td width="58%">
  <img src="docs/assets/dispatch.webp" alt="One message starts tasks in two projects, and each reports back when done" width="100%" />
</td>
</tr>
<tr>
<td width="42%" valign="middle">

### See who is doing what

Work done by a coding agent appears in a terminal style: what it read, which lines it changed, what it ran, and whether the tests passed.

</td>
<td width="58%">
  <img src="docs/assets/terminal.webp" alt="Claude Code reads a file, adds and edits code, and runs the tests in a terminal-style thread" width="100%" />
</td>
</tr>
<tr>
<td width="42%" valign="middle">

### Use the accounts you have

Click Check, and the coding agents you have installed and signed in to are ready to pick, with the models each one offers. They use your own account and quota. Filo never sees their credentials.

</td>
<td width="58%">
  <img src="docs/assets/agents.webp" alt="Settings show which coding agents are available and how many models each has" width="100%" />
</td>
</tr>
<tr>
<td width="42%" valign="middle">

### The right model for the job

Tag models with Frontend, Testing or Hard work, or add a short note. The project lead assigns work to match. Set the reasoning level for each one.

</td>
<td width="58%">
  <img src="docs/assets/roles.webp" alt="Four worker models, each with its own tags and reasoning level" width="100%" />
</td>
</tr>
</table>

<sub>Projects, conversations and model replies in these pictures are made up for the demo.</sub>

**Also included:**

- **Asks before acting**: choose read-only planning, ask every time, allow file edits, or full access. Edits and commands from coding agents go through the same approvals.
- **No stepping on toes**: file locks queue the edits when several agents work in one project.
- **Bring your own model**: add an API key for DeepSeek, OpenAI, Google and others, or connect a compatible API or a local model.
- **Browser and computer use**: work with websites and desktop apps, with your permission.
- **Skills and MCP**: type `/` for skills and prompt templates, and connect MCP servers.
- **Your sessions stay yours**: they are saved on your computer. Search, branch, archive, or export them as HTML or Markdown.

The interface is available in English and Chinese. Built-in instructions to the models are written in Chinese.

## Supported coding agents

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

None of these is required. Filo has its own agent, and one connected model is enough.

## Install

For now, Filo has to be built from source. Install [Bun](https://bun.sh), [Rust](https://rustup.rs) and the Xcode command line tools, then run:

```bash
git clone https://github.com/Olav233/filo-agent.git
cd filo-agent/app
bun install
bun run build:macos "$PWD/../artifacts/Filo.app"
```

The first build downloads the driver for computer use and verifies its checksum. When it finishes, open `artifacts/Filo.app`. For Windows, see the [desktop app notes](app/README.md#开发与打包) (in Chinese). The Windows build has not been tested on a real machine yet.

### First steps

1. Add a provider in **Settings → Model providers**.
2. Add your project folders in **Settings → Workspace and projects**.
3. To use coding agents, click **Check** in **Settings → Coding agents**, then choose models.
4. Go back to the conversation and say what you need.

The interface follows your system language. You can change it in **Settings → Appearance**.

On macOS, the keys you enter are stored as plain text in the app's data folder, readable only by your user account. Do not share or sync that folder.

## How it works

```text
       your request
            │
           hub ─────────────── picks the project
      ┌─────┴─────┐
project lead  project lead ─── plans the steps, reviews the result
      │           │
   worker      worker ──────── Claude Code, Codex, … or Filo's own agent
      └─────┬─────┘
   back to the conversation
```

| Part | Where | What it does |
|---|---|---|
| Interface and desktop host | [`app/`](app/) | Windows, credentials, model proxy, browser and computer use |
| Core | [`core/`](core/) | Dispatch, approvals, file locks, coding agents |
| Engine | [`agent/`](agent/) | The agent engine in Rust: model loop, tools, session files |

For details, see the [agent protocol](docs/design/agent-protocol.md), the [engine design](docs/design/rust-agent.md) and the [decision log](docs/decisions.md). These documents are in Chinese.

## Development

```bash
cd app && sh scripts/dev-preview-macos.sh --isolated
```

This opens a development window with temporary data. Interface changes reload when you save. Tests, packaging and evaluations are covered in the [development notes](docs/development.md) (in Chinese).

## License

[MIT](LICENSE). Third-party programs and libraries shipped with the app have their own licenses. See the [notices](app/src-tauri/notices/).
