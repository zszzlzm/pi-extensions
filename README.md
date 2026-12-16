# pi-extensions

个人 pi 扩展收集。安装方式：把文件复制到 `~/.pi/agent/extensions/`（Windows 为 `%USERPROFILE%\.pi\agent\extensions\`），重启 pi 生效。

## env-facts.js

把本机环境事实（系统、shell、工具链版本等）作为 system-prompt 段落注入，让模型不用每次探测环境。dsh-env-facts 项目的 pi 移植（原仓库 zszzlzm/dsh-env-facts 的 `pi/index.js` 与本文件同源）。

## dsh-tools.ts

DSH 工具面静态打包（调查报告第 12.1.2 节 Phase 1）：把 web_search / web_fetch（DeepSeek Search & Fetch API）、grep / glob（ripgrep）、todo_write 打包成 pi 扩展，替代逐个大 schema 的注入方式。与 zszzlzm/DSH-Tool-Router 的原始 router 同源不同物——那边是 DSH 侧实现，这边是 pi 侧移植。

## freehand.ts

移植 microsoft/FreeHand（MIT，github.com/microsoft/FreeHand）的三个机制到 pi：

1. **last_good + 拒绝反馈 + 自动回滚**：上下文编辑被 API 拒绝（400/422）时恢复被删条目并把原始错误文本喂回模型；
2. **context 工具**（list / drop / replace）：模型自管上下文，编辑排队、turn 末冲刷为 context_edit；
3. **每轮状态行**：turn/context/tokens/cost/elapsed 以 custom_message 喂回模型。

在 Freehand 原版基础上有两处本地增量：

- **print 模式修复**：状态行 custom_message 会把最终回复挤出 pi 的投影（`pi -p` 静默），在 `agent_before_settle` 对尾部状态行做投影 OMIT；
- **主动预警**：状态行只是数据不是触发器（红队题实测：181 轮 0 次 context 调用、撞上自动压缩），改为填充率 ≥70% / ≥85% 时注入行动指令（先 write 笔记落盘、再 context drop），≤60% 复位。实测因果成立：同任务同模型，预警后 4 次 context 调用、drop 179 条、零压缩、耗时减 1/3。

验证数据与测试报告见会话记录（2026-12-16，两个真实大项目上的 5 轮 A/B）。

## 许可

- freehand.ts 基于 microsoft/FreeHand（MIT），文件头部有详细出处声明；
- 其余两个为个人作品，随仓库发布。
