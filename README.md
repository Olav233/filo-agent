<h1 align="center">
  <img src="docs/assets/icon.png" alt="" width="72" valign="middle" /> Filo
</h1>

<p align="center">
  <a href="https://github.com/Olav233/filo-agent/releases/latest"><img src="https://img.shields.io/github/v/release/Olav233/filo-agent?style=flat&label=release&color=3f8f6a" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/macOS%2013%2B-Apple%20Silicon%20%C2%B7%20Intel-5b5b57?style=flat" alt="macOS 13 or later, Apple Silicon and Intel" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/engine%20%26%20CLI-MIT-526693?style=flat" alt="Engine and CLI: MIT license" /></a>
</p>

<p align="center"><sub>English · <a href="README.zh-CN.md">中文</a></sub></p>

<h2 align="center">One conversation. Several projects at work.</h2>

<p align="center">
  Say what you need. Filo sends each request to the right project.<br />
  Codex, Claude Code or Filo’s own agent does the work, and the results come back to you.
</p>

<h3 align="center"><a href="https://github.com/Olav233/filo-agent/releases/download/v0.3.1/Filo-v0.3.1-macOS-universal.dmg">Download for macOS</a></h3>

<p align="center"><sub><a href="#install">Install</a> · <a href="#first-steps">First steps</a> · <a href="#supported-agents">Supported agents</a> · <a href="#command-line">Command line</a> · <a href="#license">License</a></sub></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/hero-dark.webp" />
    <img src="docs/assets/en/hero-light.webp" alt="One message has started work in three projects. Two have reported back, and the side pane shows Claude Code editing a file in the third" width="960" />
  </picture>
</p>

## Features

<table>
<tr>
<td width="50%" valign="middle">

### One place to ask

Ask for several things in one message. The hub works out which project each belongs to, and they run at the same time.

Send tasks straight away, or review each one before it starts.

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/dispatch-dark.webp" />
    <img src="docs/assets/en/dispatch-light.webp" alt="One message starts tasks in three projects, and each card shows its result when done" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Switch agents mid-conversation

Start with Codex and carry on with Claude Code. Your messages, tool results and file changes go along.

If the history is too long for the new model, that model summarizes it first. This can use extra quota.

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/switch-dark.webp" />
    <img src="docs/assets/en/switch-light.webp" alt="Claude Code is picked from the model menu in a Codex conversation and continues the work" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Use the accounts you have

Sign in to a coding agent to use its own models and quota. Nine of the eleven supported agents can also run on providers you add to Filo, even without a sign-in.

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/agents-dark.webp" />
    <img src="docs/assets/en/agents-light.webp" alt="Coding agents found on this Mac, with their versions and model counts" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### The right model for the job

Tag one model for backend work, another for the front end and a third for tests. The project lead assigns work by your tags and notes.

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/roles-dark.webp" />
    <img src="docs/assets/en/roles-light.webp" alt="Worker models tagged for backend, front end, testing and research" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Answers you can look at

When words are not enough, an answer can include a live preview in the app’s own colors. Press a button in it to put your choice in the message box.

</td>
<td width="50%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/visual-dark.webp" />
    <img src="docs/assets/en/visual-light.webp" alt="An answer shows three input shapes, each with a button to pick it" width="100%" />
  </picture>
</td>
</tr>
</table>

<sub>Screenshots of v0.3.1 with sample projects, conversations, models and version numbers.</sub>

**Also in the box**

- **Approvals** — Plan only, ask every time, allow file edits, or full access. Some coding agents ask once for the project instead of for every edit.
- **File locks** — When two agents need the same file, one waits for the other.
- **Your own models** — Use an API key for DeepSeek, OpenAI, Google and others, a compatible API, or a model on your computer.
- **Skills and MCP** — Type `/` to use them, with third-party agents too.
- **Browser and computer use** — Let Filo work in websites and Mac apps you allow. Computer use needs macOS 14 or later.
- **Long conversations** — Jump to any earlier question, search, branch, archive, or export as HTML or Markdown.

---

## Supported agents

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

None of these is required. Filo has its own agent, and one connected model is enough.

## Install

**Desktop app** — macOS 13 or later, Apple Silicon and Intel.

1. Download the [universal DMG](https://github.com/Olav233/filo-agent/releases/download/v0.3.1/Filo-v0.3.1-macOS-universal.dmg). You can check it against the [SHA-256 file](https://github.com/Olav233/filo-agent/releases/download/v0.3.1/SHA256SUMS.txt).
2. Open it and drag **Filo Agent** to Applications.

The app is signed with Developer ID, and the DMG is notarized by Apple. To upgrade, quit Filo and back up its data first. The data folder holds your API keys in plain text, so do not share or sync it or its backup. See [all releases](https://github.com/Olav233/filo-agent/releases).

**Command line** — build it from this repository. See [Command line](#command-line).

### First steps

1. Connect a model in **Settings → Model providers**.
2. Add your project folders in **Settings → Workspace and projects**.
3. To use other coding agents, install them and sign in. Then choose who does what in **Settings → Roles and dispatch**.
4. Go back to the hub and try a read-only request with your own project names:

> Read the README files in Ledger and Blog. Tell me how to start each project and run its tests. Leave the files unchanged.

The interface is in English and Chinese. Filo’s built-in instructions to the models are in Chinese.

## How it works

```text
       your request
            │
           hub ─────────────── picks the project
      ┌─────┴─────┐
project lead  project lead ─── plans the steps, checks the result
      │           │
   worker      worker ──────── Codex, Claude Code, … or Filo's own agent
      └─────┬─────┘
   back to the conversation
```

## Command line

This repository holds the Rust engine behind Filo’s own agent, and a command line tool for it. You can run model turns in a terminal, approve tool use, and save and resume sessions. It does not need the desktop app, Bun or Node.js.

Build with stable Rust (checked with 1.100.1). The second command echoes its input without connecting to a model.

```sh
cargo build --locked -p filo-agent --bin filo-agent
./target/debug/filo-agent run --echo 'Hello, Filo'
```

### Connect a local model

Start a local server with an OpenAI-compatible streaming Chat Completions API, then replace `my-model` with a model it has loaded.

```sh
./target/debug/filo-agent run --model my-model 'What does an event loop do?'
printf 'How do threads and sessions relate?' | ./target/debug/filo-agent run --model my-model --base-url http://127.0.0.1:8080/v1 -
./target/debug/filo-agent run --model my-model --tools 'Read README.md and summarize this project'
```

- The default address is `http://127.0.0.1:11434/v1`. Only loopback addresses are accepted.
- The server must work without a real key. The tool sends a fixed placeholder.
- Context is estimated at 32,768 tokens, with up to 4,096 tokens per reply.

> [!WARNING]
> Tools are off unless you pass `--tools`, which needs an interactive terminal and a model that supports tool calls. Every read, write, search, edit and Bash command shows its arguments first, and only `y` approves it, once. Tools run with your user permissions. The current folder is not a sandbox, so paths and commands can reach other folders. Results are sent to the server you chose.

### Resume a session

Sessions are temporary by default. Pass `--sessions` with a private folder to keep them. The tool prints `session: ` and a reference to standard error. Copy the whole reference, including any leading hyphen.

```sh
./target/debug/filo-agent run --model my-model --sessions "$HOME/.filo-cli/sessions" 'Call this project Pine'
./target/debug/filo-agent run --model my-model --sessions "$HOME/.filo-cli/sessions" --resume 'the full reference from above' 'What is the project called?'
```

Sessions are plain-text JSONL and may hold your input, replies and tool output. Keep them out of your repositories. A resumed session uses the current folder and appends to the same record.

### Run as a protocol server

Without arguments, `filo-agent` speaks line-delimited JSON-RPC 2.0. The host sends `initialize`, `providers/set`, `thread/start` and `turn/start`, then answers permission requests and reads turn events. See the [protocol schema](filo-protocol/schema.json). The host is responsible for trust, model credentials and tool permissions, so never expose standard input and output to untrusted callers. This build exports sessions as Markdown. HTML export comes with the desktop app.

| Crate | What it does |
| --- | --- |
| [`filo-agent`](filo-agent) | Protocol, threads, tools and the command line |
| [`filo-llm`](filo-llm) | Model requests and streamed responses |
| [`filo-session`](filo-session) | Session records, index and context |
| [`filo-protocol`](filo-protocol) | Request, event and message types |

## Developing

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test --locked
```

The command line exits with 0 on success, 1 when a run fails and 2 for wrong options. Found a bug or have an idea? [Open an issue](https://github.com/Olav233/filo-agent/issues).

## License

The engine and command line tool in this repository are [MIT licensed](LICENSE). Third-party parts keep their [own notices](notices).

**Filo Desktop is not open source.** It is free to download and covered by the license inside the app. Its source is not in this repository, and GitHub’s source archives contain only the engine and command line tool. The Filo icon and the screenshots are not covered by the MIT license. Agent names and logos belong to their owners.
