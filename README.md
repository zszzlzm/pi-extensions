# pi-extensions

个人 pi 扩展收集。安装方式：把文件复制到 `~/.pi/agent/extensions/`（Windows 为 `%USERPROFILE%\.pi\agent\extensions\`），重启 pi 生效。

## freehand.ts

移植 microsoft/FreeHand（MIT，github.com/microsoft/FreeHand）的三个机制到 pi：

1. **last_good + 拒绝反馈 + 自动回滚**：上下文编辑被 API 拒绝（400/422）时恢复被删条目并把原始错误文本喂回模型；
2. **context 工具**（list / drop / replace）：模型自管上下文，编辑排队、turn 末冲刷为 context_edit；
3. **每轮状态行**：turn/context/tokens/cost/elapsed 以 custom_message 喂回模型。

在 Freehand 原版基础上有三处本地增量：

- **print 模式修复**：状态行 custom_message 会把最终回复挤出 pi 的投影（`pi -p` 静默），在 `agent_before_settle` 对尾部状态行做投影 OMIT；
- **主动预警**：状态行只是数据不是触发器（红队题实测：181 轮 0 次 context 调用、撞上自动压缩），改为填充率 ≥70% / ≥85% 时注入行动指令（先 write 笔记落盘、再 context drop），≤60% 复位。实测因果成立：同任务同模型，预警后 4 次 context 调用、drop 179 条、零压缩、耗时减 1/3；
- **env-facts 合并**（2026-12-16 物理合并，原独立 `env-facts.js` 已删除）：`before_agent_start` 注入 `<env>` section（cwd / platform / pi_version / git_branch / thinking_level / session），合并时做了两处 freehand 式加固：
  - **持久化**：env 缓存经 `freehand-env-cache` custom 条目落盘（复用 freehand-clock 模式），resume 后 "As of" 时间戳字节级稳定，pi 的 section diff 无补丁可打（原纯内存 Map 重启即冷）；
  - **错误可见**：会失败的事实（pi_version / git_branch）失败时渲染 `(unavailable: 原因)` 而非静默省略，模型能区分"不是仓库"和"git 坏了"。

env-facts 逻辑源自 dsh-env-facts 项目的 pi 移植（zszzlzm/dsh-env-facts 的 `pi/index.js`）。

## dsh-tools.ts

DSH 工具面静态打包（调查报告第 12.1.2 节 Phase 1）：把 web_search / web_fetch（DeepSeek Search & Fetch API）、grep / glob（ripgrep）、todo_write 打包成 pi 扩展，替代逐个大 schema 的注入方式。与 zszzlzm/DSH-Tool-Router 的原始 router 同源不同物——那边是 DSH 侧实现，这边是 pi 侧移植。

验证数据与测试报告见会话记录（2026-12-16，两个真实大项目上的 5 轮 A/B + env-facts 两轮测试）。

## 许可

- freehand.ts 基于 microsoft/FreeHand（MIT），文件头部有详细出处声明；其中 env-facts 逻辑为个人作品（源自 dsh-env-facts）；
- dsh-tools.ts 为个人作品，随仓库发布。
