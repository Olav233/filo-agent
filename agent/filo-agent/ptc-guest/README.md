# 程序化工具调用的 QuickJS 模块

Rust Agent 直接嵌入 `quickjs.wasm`。用官方 QuickJS 2026-06-04 源码和 WASI SDK 34 重建。编译范围为 QuickJS 引擎、内置字符串与数值库和桥接代码。没有编入 QuickJS 的文件、进程与标准库扩展。

```sh
sh build.sh /path/to/wasi-sdk-34 /path/to/quickjs-2026-06-04
shasum -a 256 quickjs.wasm
```

重建命令中的路径指解压后的目录。在当前 Apple Silicon 构建上使用的包和摘要如下。

| 文件 | SHA-256 |
|---|---|
| [QuickJS 2026-06-04](https://bellard.org/quickjs/quickjs-2026-06-04.tar.xz) | `b376e839b322978313d929fd20663b11ba58b75df5a46c126dd19ea2fa70ad2a` |
| [WASI SDK 34 arm64 macOS](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-34) | `9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9` |
| `quickjs.wasm` | `0a6384c5bca651df781ee584f7966ed362232df13dde1014dc5e0404b55ddff6` |

QuickJS 许可见 [LICENSE.quickjs](LICENSE.quickjs)。SDK 链接的 wasi-libc 和 compiler-rt 版本分别是 `2e6fb9d8ee0c` 和 `895aa2c896ad`，许可保存在 [licenses](licenses/)。
