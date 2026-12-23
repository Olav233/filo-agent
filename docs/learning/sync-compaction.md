# Filo 同步压缩与实时去重

2026-12-17 · 以修改前的本地调试构建为基线，同机运行新版。两版均使用实际 Rust Agent、Core、本地文件和脚本化服务。没有调用外部模型。下表仅描述固定轨迹上的行为，不能推断真实模型准确率、时延、实扣或与 pi 的优劣。

## 执行顺序

```text
工具执行并保留原文
  ↓
可见来源精确匹配 → 只给模型短引用
  ↓
准备下一次模型请求
  ├─ 低于 60% → 继续
  ├─ 60% 至 85% → 有可靠单价时试算剪裁，收益不足就继续
  ├─ 达到 85% → 最后试剪，空间不足时等待摘要、校验、提交
  └─ 仍达到 95% → 临时兜底，保留最近有效摘要和用户约束
```

各阈值按扣除输出预留后的可用输入计算。自动摘要需有可推进的完整切点。手动压缩和供应商超长恢复有各自入口。旧配置 `background` 仍能解析，运行时只有同步路径。单次压缩可能包含分段、合并、格式重试等多次请求。

## 同题结果

每格左边为修改前，右边为修改后。默认窗口 32,768，输出预留 4,096。单回合和密度样本各读取 80 次，八回合总共读取 80 次，两组批量任务各读取 120 次。另行追问不计入总数。模拟缓存按此前请求中的最长公共前缀、以 64 token 为单位向下取整。主请求命中率只统计主请求。全部输入和未命中量均含摘要，单位为模拟 token。

| 场景 | 成功提交 | 摘要请求 | 主请求命中率 | 全部输入 | 未命中输入 |
|---|---:|---:|---:|---:|---:|
| 单回合 | 4 → 2 | 4 → 2 | 93.17% → 95.54% | 1,704,427 → 1,699,124 | 112,235 → 74,036 |
| 八回合 | 4 → 2 | 10 → 6 | 93.73% → 95.9% | 1,828,980 → 1,830,473 | 150,004 → 96,329 |
| 高密度模拟 | 31 → 24 | 31 → 24 | 55.09% → 61.55% | 1,947,253 → 1,574,781 | 674,549 → 437,821 |
| 中密度模拟 | 15 → 11 | 15 → 11 | 75.07% → 79.02% | 1,562,363 → 1,374,695 | 341,179 → 247,079 |
| 15 个文件分批 | 3 → 1 | 3 → 1 | 80.32% → 89.97% | 478,646 → 453,354 | 85,878 → 43,306 |
| 30 个文件分批 | 2 → 1 | 2 → 1 | 82.55% → 87.11% | 396,972 → 374,354 | 64,364 → 45,458 |
| 131,072 窗口 | 0 → 0 | 0 → 0 | 97.66% → 98.26% | 3,136,708 → 1,905,273 | 73,540 → 33,209 |

七组新旧记录都保留了首轮保护文本和工具原文，调用与结果配对错误、读取错误、正常路径兜底均为零。主请求峰值加输出预留均未超过配置窗口。八回合总输入增加 1,493，模拟未命中减少 53,675。高密度样本仍压缩 24 次，大段文件反复进入小窗口的代价依然明显。

## 分步检查

- 单独切换阻塞路径，普通单回合仍提交 4 次。延迟返回第一份摘要时，主请求没有并发发出。兼容旧配置的测试观测到的事件模式为 `blocking`。
- 拆开剪裁线和摘要线，调整保留量，普通单回合降到 2 次，高密度样本降到 24 次。三种价格场景分别验证可盈利、缓存便宜和缺价，达到摘要线时仍可通过最后一次有效剪裁避免模型调用。
- 持续引用和逐项淘汰使 15 文件组从中间版本的 2 次降到 1 次。131,072 窗口中两版均未触发摘要，输入从 3,136,708 降到 1,905,273。普通单回合较中间版本多 101 个模拟未命中 token，收益随工作集变化。
- 连续压缩诊断只向线程统计报告。六个文件一批的压力用例共成功提交 10 次，第四次出现第一次 `rapid_refill`，完成了全部 60 次读取。普通单回合的最后一次提交前估算 24,414，随后首个主请求模拟输入 11,327，缓存命中约 5.65%。诊断只统计已提交的摘要，缺失缓存读量时不推断为零命中。
- 首次摘要失败的用例出现 21 次临时兜底。第二次摘要失败时，80 次读取尚未触发硬线，因此仅把这条故障检查延长至 100 次。15 次临时兜底全部保留前一份摘要，两种失败用例中兜底切点均未滑动。取消时没有写入半份摘要或剪裁。
- 补充中文文件用例采用真实中文正文与模拟 token 换算。80 次读取的 81 次主请求均带有保护文本，成功提交 15 次，工具配对错误、失败和兜底均为零。

## 本地复现

在工程根目录执行。回放使用临时会话，`--priced` 指定合成价目表。要记录逐次请求的统计可附加 `--out` 和一个不存在的文件路径。

```sh
(cd agent && cargo build --locked -p filo-agent --bin filo-agent)
bun agent/tools/compaction_replay.mjs --check --probe
bun agent/tools/compaction_replay.mjs --check --turns 8 --probe
bun agent/tools/compaction_replay.mjs --check --window 131072 --probe
bun agent/tools/compaction_replay.mjs --check --stall --legacy
bun agent/tools/compaction_replay.mjs --check --blocking --probe
bun agent/tools/compaction_replay.mjs --check --failAfter 0
bun agent/tools/compaction_replay.mjs --check --failAfter 1
bun agent/tools/compaction_replay.mjs --check --release --probe
bun agent/tools/compaction_replay.mjs --rapid --check
bun agent/tools/compaction_replay.mjs --priced --check --probe
bun agent/tools/compaction_replay.mjs --cpt 1.6
bun agent/tools/compaction_replay.mjs --cpt 3.2
bun agent/tools/compaction_replay.mjs --files 15 --lines 80 --big 0 --batch 5 --requests 120
bun agent/tools/compaction_replay.mjs --files 30 --lines 44 --big 0 --batch 6 --requests 120
bun agent/tools/compaction_replay.mjs --cjk --cpt 1.25 --lines 100 --big 210 --probe
cd agent
python3 -B tools/context_demo.py target/debug/filo-agent
python3 -B tools/context_demo.py target/debug/filo-agent --large-batch
python3 -B tools/dedup_demo.py target/debug/filo-agent
python3 -B tools/reuse_demo.py target/debug/filo-agent
python3 -B tools/stall_loop_demo.py target/debug/filo-agent
python3 -B tools/validation_loop_demo.py target/debug/filo-agent
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```
