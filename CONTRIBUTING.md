# 参与 Codex iLink

欢迎改进文档、报告问题和提交代码。遇到重复执行、发错会话、权限绕过或凭证泄露时，请先判断是否涉及安全风险。可能影响其他用户安全的问题按[安全政策](./SECURITY.md)私下报告。

## 报告问题

先搜索[已有 Issue](https://github.com/Obito-404/Codex_iLink/issues)。提交[故障报告或功能建议](https://github.com/Obito-404/Codex_iLink/issues/new/choose)时，说明从哪里发起任务、执行了哪些步骤，以及实际结果和预期结果。

排查投递问题时，`ilink status` 能显示待发数量和失败类型，`ilink stats` 可查看最近 24 小时的统计。请只摘录相关现象。公开内容中不要包含微信账号、消息正文、二维码、Token、审批码、媒体密钥、完整本机路径或状态库。

## 本地开发

在 Windows x64 上使用 PowerShell。CI 使用 Node.js `22.23.1` 和 pnpm `11.7.0`。安装依赖、构建和运行自动化测试无需绑定真实微信。

```powershell
git clone https://github.com/Obito-404/Codex_iLink.git
cd Codex_iLink
corepack pnpm install --frozen-lockfile
npm run typecheck
npm test
```

`npm test` 会先编译 TypeScript，再运行测试。只改了文档时，请优先核对命令、相对链接和标题锚点。测试单个文件时可以运行下列命令，例如核对引用路由。

```powershell
node --disable-warning=ExperimentalWarning --experimental-strip-types --test tests/quote-routing.test.ts
```

Bridge 和 Guard 共享 SQLite WAL 数据库。入口会检查运行时是否包含 [SQLite WAL 并发修复](https://sqlite.org/wal.html)。Windows x64 上，若系统运行时缺少修复，npm 入口和测试脚本会尝试使用已放在 `%LOCALAPPDATA%\Codex_iLink\runtime\22.23.1\node.exe` 的官方运行时，启动前核对固定 SHA-256。程序不会为此下载二进制或修改系统 PATH。可用 `ilink doctor` 核对实际版本。

需要验证 Windows 独立版时，运行 `npm run build:sea`。构建会更新 `artifacts/` 下的 EXE 和校验文件。打包、签名和来源证明见[发布流程](./docs/npm-publishing.md)。

## 提交改动

1. 从 `main` 创建分支。没有写入权限时，可以在自己的 fork 上工作。
2. 尽量让一次提交解决一个问题。修复回归时，附上能复现原问题的测试。命令、安装步骤或用户可见行为变化时，请同步更新[用户指南](./docs/user-guide.md)。
3. 在 Pull Request 中说明改动、验证结果以及未覆盖的情况。请区分自动化测试和真实微信、Desktop 验证。不要提交本地日志、凭证、构建产物或真实聊天记录。

## 从哪里读代码

| 想了解的行为 | 入口 |
| --- | --- |
| 微信消息入库和会话选择 | [收件箱](./src/bridge/inbox.ts) · [入站路由](./src/bridge/inbound-router.ts) |
| 项目列表和会话编号 | [会话导航](./src/bridge/session-navigation.ts) |
| 排队、并发与回合交接 | [调度器](./src/bridge/turn-scheduler.ts) · [原子租约](./docs/adr/0011-shared-turns-require-an-atomic-lease.md) |
| 投递重试和统计 | [发件箱](./src/bridge/outbox-worker.ts) · [运行统计](./src/bridge/runtime-metrics.ts) |

设计约束见[系统规格](./SPEC.md)和[架构决策记录](./docs/adr)。实机验证范围见[发布验收清单](./docs/release-acceptance.md)。
