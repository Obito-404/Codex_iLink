# Codex iLink

[![CI](https://github.com/Obito-404/Codex_iLink/actions/workflows/ci.yml/badge.svg)](https://github.com/Obito-404/Codex_iLink/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/Obito-404/Codex_iLink)](https://github.com/Obito-404/Codex_iLink/releases/latest)
[![npm](https://img.shields.io/npm/v/codex-ilink?logo=npm)](https://www.npmjs.com/package/codex-ilink)
[![Windows x64](https://img.shields.io/badge/Windows-10%2F11%20x64-0078D4)](#快速开始)
[![MIT](https://img.shields.io/badge/license-MIT-22c55e)](./LICENSE)

**在微信里继续电脑上的 Codex 任务。** 收到多个项目的结果时，长按想继续的那条消息，选「引用」再回复，就能在原会话里追问。回到电脑前，仍能在 Codex Desktop 里看到这段对话。

[下载 Windows 版](https://github.com/Obito-404/Codex_iLink/releases/latest) · [快速开始](#快速开始) · [微信命令](#常用微信命令) · [用户指南](./docs/user-guide.md) · [English](https://github.com/Obito-404/Codex_iLink/blob/main/README.en.md)

## 在同一个微信聊天里切换项目

假设「商城」和「官网」先后发来任务结果。即使最后收到的是官网的通知，也能先处理商城的问题。

| 你在微信里做什么 | Codex 在哪里继续 |
| --- | --- |
| 引用「商城」的结果，发送 `st` | 只显示引用目标，不切换会话，也不启动任务 |
| 再次引用「商城」的结果，发送「补一个退款失败的测试」 | 在商城的原会话里继续 |
| 直接发送「跑一下刚加的测试」 | 仍在商城会话里执行 |
| 引用「官网」的结果，发送「把首页标题改短一点」 | 切换到官网的原会话 |

升级后收到的可回复任务结果可以用来切换会话，引用关系在本机保留 30 天。若提示未识别出任务，请[手动选择项目和会话](#常用微信命令)，再发送追问。

你还可以在微信里新建任务、收发文件、处理审批。离开电脑后，桌面任务的结果会推送到微信。已安排任务完成时，即使你还在电脑前也会收到通知。[了解通知条件](./docs/user-guide.md#codex-的已安排任务会推送到微信吗)

## 快速开始

需要 **Windows 10/11 x64**、PowerShell 和已登录的 Codex Desktop。桌面端内置的 Codex 最低版本为 `0.144.2`，已验证的系列为 `0.144.x`。更高版本可试用，`ilink doctor` 会提示兼容性状态。

### 1. 选择一种安装方式

**Windows 独立版** · 自带 Node.js。可以[下载 EXE 和校验文件](https://github.com/Obito-404/Codex_iLink/releases/latest)，按[手动安装步骤](./docs/user-guide.md#安装独立版)配置命令路径。也可以先查看[安装脚本](https://github.com/Obito-404/Codex_iLink/blob/v0.1.0/scripts/install.ps1)，确认后在 PowerShell 中运行以下命令。脚本会下载最新稳定版、校验文件并将 `ilink` 加入当前用户的 PATH。

```powershell
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/Obito-404/Codex_iLink/v0.1.0/scripts/install.ps1 -OutFile .\install-ilink.ps1
.\install-ilink.ps1
```

> [!IMPORTANT]
> v0.1.0 的独立程序未使用 Authenticode 签名，Windows 可能显示“未知发布者”。请核对下载来源、SHA-256 和 GitHub 构建来源证明。本版尚未完成干净 Windows 环境和真实微信的完整端到端验收。[查看本版验证范围](https://github.com/Obito-404/Codex_iLink/releases/tag/v0.1.0)

**npm 版** · 适合已安装 Node.js 的用户。需要 Node.js `>=22.23.1`，推荐使用已验证的 `22.23.1`。

```powershell
node --version
npm install --global codex-ilink@latest
```

### 2. 绑定微信并信任 Hooks

重新打开 PowerShell 和 Codex Desktop，执行以下命令。首次绑定时，按提示用微信扫码。

```powershell
ilink setup
```

`setup` 会安装或更新 **Codex iLink Guard**、绑定微信、设置当前用户登录后自动启动，并启动本机后台进程 Bridge。

刷新或重启 Codex Desktop，在 Hooks 信任页面找到 **Codex iLink Guard**（内部 ID 为 `codex-ilink-probe`）。核对来源和命令后，手动信任所需的 Hooks。使用 Codex CLI 时也可以输入 `/hooks`。[查看信任步骤](./docs/user-guide.md#完成-hooks-人工信任)

### 3. 验证并发出第一条消息

在项目目录运行以下命令，确认 Bridge 正在运行，5 项 Hooks 均已启用且受信任。

```powershell
ilink doctor
ilink status
```

在微信里向刚绑定的机器人发送 **`p`**。例如，要继续第 2 个项目的第 1 个任务，依次发送 `p2`、`s`、`s1`。如果想在这个项目新建会话，发 `p2` 后再发 `new`。

> [!TIP]
> 无需自建服务器。任务在你的电脑上执行，可以锁屏或关闭显示器。请保持电脑开机、联网、当前 Windows 用户已登录，避免系统休眠。

## 常用微信命令

以下命令在微信里单独发送。编号以你收到的列表为准，也可以直接说「查看项目」或「打开第 2 个任务」。

| 想做什么 | 发给机器人 |
| --- | --- |
| 选择项目 | `p` 查看列表，`p2` 选择第 2 个项目 |
| 继续已有任务 | `s` 查看会话，`s1` 进入第 1 个，`s+` 翻页 |
| 新建或退出 | `new` 新建会话，`exit` 返回微信主会话 |
| 查看当前会话和任务 | `st` |
| 查看最近 24 小时投递、排队和引用统计 | `stats` |
| 查看权限或处理审批 | `perm` 查看权限。只有一项待审批时，`y` 同意、`n` 拒绝 |
| 查看完整命令 | `help` 或「帮助」 |

[全部命令](./docs/user-guide.md#微信命令) · [图片和文件](./docs/user-guide.md#图片和文件) · [权限与超时](./docs/user-guide.md#权限与超时)

## 升级与排查

- **从预览版升级**　先等任务完成，执行 `ilink stop` 并备份本机状态。v0.1.0 会将数据库升级到 v20，旧版无法读取新库。[按安装方式升级](./docs/user-guide.md#升级)
- **微信收不到回复**　在电脑运行 `ilink status` 和 `ilink stats`。微信接口确认不代表手机已收到。若显示“已隔离”，`ilink retry-replies` 只恢复投递，不会重复执行命令。[排查推送积压](./docs/user-guide.md#为什么发了-st-才收到之前的通知)
- **桌面会话还开着**　支持消息队列的 Codex 可以在原会话接收微信追问。部分审批和中断操作仍需在电脑上处理。[查看适用条件](./docs/user-guide.md#电脑还开着原聊天能在微信接着聊吗)

[日常管理](./docs/user-guide.md#日常管理) · [故障排查](./docs/user-guide.md#故障排查) · [卸载](./docs/user-guide.md#卸载) · [版本记录](https://github.com/Obito-404/Codex_iLink/blob/main/CHANGELOG.md)

## 安全与隐私

- 只接受扫码绑定的单一微信用户发来的单聊。iLink 登录凭证由 Windows DPAPI 按当前用户加密。
- 微信追问沿用原会话的工作目录、模型和权限。只有通过 `send_file` 明确登记且位于当前任务目录内的文件才能发往微信。
- 本机保存待处理输入、队列、待发结果及路由记录。完整会话历史由 Codex 管理。默认没有外部遥测。
- 公开反馈前请移除消息正文、账号标识、令牌、二维码和本机路径。漏洞请按[安全政策](./SECURITY.md)私下报告。

## 系统架构

Bridge 通过腾讯 iLink 长轮询接收消息，在一次 SQLite 事务中完成去重、入库和游标更新。随后从收件箱读取消息，根据引用、当前会话和通知记录确定目标。Bridge 通过 Codex App Server 创建或恢复会话。对于 Desktop 管理的会话，还可以通过消息队列把追问交给桌面端执行。

Guard 通过 Hooks 和 Windows 命名管道与 Bridge 协调。同一会话按顺序处理，不同会话最多并行三个微信回合。回复先写入持久化发件箱。投递失败可重试，执行结果不明的输入不会自动重跑。

<details>
<summary>展开系统架构图</summary>

![Codex iLink 系统架构](./docs/assets/codex-ilink-architecture.png)

[交互式架构图（下载后打开）](./docs/diagrams/codex-ilink-architecture.html) · [消息执行时序](./docs/assets/codex-ilink-message-flow.png)

</details>

[系统规格](./SPEC.md) · [架构决策记录](./docs/adr) · [可行性说明](./docs/feasibility.md)

## 开发与贡献

由 [Obito-404](https://github.com/Obito-404) 维护。欢迎[反馈问题或提出建议](https://github.com/Obito-404/Codex_iLink/issues/new/choose)。开发环境、构建和测试步骤见[贡献指南](https://github.com/Obito-404/Codex_iLink/blob/main/CONTRIBUTING.md)。

[发布流程](./docs/npm-publishing.md) · [正式发布验收清单](./docs/release-acceptance.md) · [MIT 许可证](./LICENSE)
