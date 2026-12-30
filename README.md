# Filo Agent

独立的 Rust Agent 引擎和命令行工具，使用 MIT 许可证。可以在终端发起模型回合、审批工具操作、保存和恢复会话。无需桌面应用、Bun 或 Node.js。

## 快速开始

在本目录使用 Rust stable 构建，已在 Rust 1.100.1 上验证。第一条命令编译程序，第二条通过内置回显检查输入输出，不连接模型。

```sh
cargo build --locked -p filo-agent --bin filo-agent
./target/debug/filo-agent run --echo '你好，Filo'
```

已有本机兼容 OpenAI Chat Completions 流式接口的服务时，将示例中的模型名换成该服务已加载的模型。默认地址为 `http://127.0.0.1:11434/v1`。仅接受本机回环地址。服务须支持无需真实密钥的请求，程序发送固定占位值。文本上下文按 32768 token 估算，单次输出上限为 4096 token。

```sh
./target/debug/filo-agent run --model my-model '概括一下事件循环的作用'
printf '解释一下线程和会话的关系' | ./target/debug/filo-agent run --model my-model --base-url http://127.0.0.1:8080/v1 -
./target/debug/filo-agent run --model my-model --tools '读取 README.md 并概括本项目'
```

默认关闭工具。`--tools` 需要交互终端和支持工具调用的模型。每次读写、查找、编辑和运行 Bash 前都会显示参数，只有输入 `y` 才批准这一次。工具以当前用户权限运行，当前目录不是沙箱，绝对路径和命令可以访问其他目录。工具结果会发回所选服务。请仅连接可信服务，审查命令和路径。

## 跨进程继续

默认会话为临时会话。`--sessions` 指定一个专用私有目录后，终端会在标准错误流输出 `session: ` 和会话引用。复制完整引用，包括开头的连字符。第二次运行将使用当前工作目录，并向原记录追加消息。会话为明文 JSONL，可能含输入、回答和工具内容，请勿提交到仓库。

```sh
./target/debug/filo-agent run --model my-model --sessions "$HOME/.filo-cli/sessions" '我们把这个项目叫作松树'
./target/debug/filo-agent run --model my-model --sessions "$HOME/.filo-cli/sessions" --resume '上一步返回的完整引用' '项目叫什么？'
```

## 作为协议服务运行

无参数启动时使用按行分隔的 JSON-RPC 2.0。宿主先发送 `initialize`、`providers/set`、`thread/start`、`turn/start`，随后处理权限请求和回合事件。消息结构见 [协议 Schema](filo-protocol/schema.json)。宿主负责信任边界、模型凭据和工具许可。切勿向不可信调用者暴露标准输入输出。独立版支持 Markdown 会话导出，HTML 离线查看器仅随桌面版提供。

- `filo-agent` 处理协议、线程、工具和命令行交互。
- `filo-llm` 编码模型请求并解析流式响应。
- `filo-session` 管理会话记录、索引和上下文。
- `filo-protocol` 定义请求、事件和消息类型。

检查使用 `cargo fmt --check`、`cargo clippy --all-targets -- -D warnings` 和 `cargo test --locked`。命令行成功返回 0，运行失败返回 1，选项错误返回 2。

[MIT 许可证](LICENSE)。第三方组件保留各自的授权声明。
