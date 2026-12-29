# 版本记录

## [0.1.0](https://github.com/Obito-404/Codex_iLink/releases/tag/v0.1.0) · 2026-12-29

首个稳定版，提供 Windows x64 独立程序和 npm `latest` 安装包。以下为相对 [0.1.0-rc.8](https://github.com/Obito-404/Codex_iLink/releases/tag/v0.1.0-rc.8) 的主要变化。

### 微信交互

- 长按任务结果并引用回复，可以继续原会话。引用后发送 `st` 只核对目标。新的普通通知不会抢走通过引用选定的会话。
- 新增微信 `stats` 和电脑端 `ilink stats`，展示最近 24 小时的接口确认率、平均与 P95 投递延迟、重试与恢复、最长排队和引用匹配率。

### 投递与恢复

- 新的 `st`、`help`、`stats` 查询可以优先于被明确拒收的旧命令回执。反复拒收且同期有其他投递成功的回执可单独隔离，`ilink retry-replies` 能按原编号恢复投递。
- 命令恢复、投递退避和终态核验会跨重启保留。对于执行结果无法确认的操作，iLink 会提示先核对，避免重复执行。
- Bridge 和 Guard 会检查 SQLite WAL 并发修复。npm 安装的 Node.js 最低版本提高到 `22.23.1`。

### 升级与验证范围

- 数据库升级至 v20。[升级前先停服并备份](./docs/user-guide.md#升级)。旧版无法直接读取升级后的数据库。引用匹配适用于升级后收到的可回复任务结果。
- 本版 EXE 未使用 Authenticode 签名。请核对同一版本的 SHA-256 和 GitHub 构建来源证明。
- 605 项自动化测试通过，另在 Windows 11 隔离目录验证了安装、启动和从 rc.8 升级。本版未完成 Windows 10/11 干净环境及真实微信端到端的完整验收。

[查看完整改动](https://github.com/Obito-404/Codex_iLink/compare/v0.1.0-rc.8...v0.1.0) · [历史预览版](https://github.com/Obito-404/Codex_iLink/releases)
