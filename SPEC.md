# Codex iLink 规格

设计状态：已确认  
实现状态：核心模块及真实微信文本收发已验证；微信入站媒体与本地附件出站链路已实现，真实微信媒体、离开状态主动推送、固定 `client_id` 语义与最终实机抢占仍待按发布清单验收
日期：2026-07-18

## 1. 目标

把微信作为 Windows 本机 Codex 的另一个入口。用户可以浏览项目和会话、进入或新建会话、继续对话、接收离开电脑后的任务通知，并在 Codex Desktop 中看到同一份会话历史。

系统不是第二个 Agent，也不复制 Codex 对话。Codex 持久化会话是对话与权限事实源；Bridge 只负责传输、路由、实时审批转发、状态和可靠执行。

## 2. 已验证事实

- 自定义 App Server 可以创建持久化 Codex 会话，Desktop 可以检索和读取。
- 已在当前 `D:\Codex_iLink` 目录通过 App Server 新建并完成任务 `019f664b-3baa-7183-9159-27256b164cb5`；任务名、微信侧测试消息和最终回复均出现在 Desktop 最近任务中。外部写入后 Desktop 列表可能需要一次打开或刷新才更新，但持久化历史可立即按 `thread_id` 读取。
- 新 App Server 进程可以按同一 `thread_id` 恢复会话并写入新回合，Desktop 能读取新增消息和结果。
- 同一任务的持久化继续记录可由 Desktop 任务记录读取，不需要 Bridge 复制 Transcript。
- 插件内部 ID 为 `codex-ilink-probe`，显示名为 `Codex iLink Guard`；Codex Desktop 的 Hook 信任页显示内部 ID。
- PATH 中的 `codex-cli 0.144.4` 与 Desktop 内置 Codex `0.144.2` 均已实测：插件 Hook 可捕获真实 `session_id`、`turn_id` 和 `cwd`，该 `session_id` 可被对应 App Server 的 `thread/resume` 恢复。新版生产 Hook 经人工信任后，也已在 Desktop 既有任务的继续回合中真实捕获 `SessionStart`、`UserPromptSubmit` 和 `Stop`。
- 两个运行时的 `thread/resume` 均返回会话的模型、工作目录、审批策略和 Sandbox；只传 `threadId`、不传任何覆盖值时可以继承这些已持久化配置。
- App Server 会产生 `thread/status/changed`、`turn/started` 和 `turn/completed` 事件。
- 独立 App Server 不能可靠订阅另一个 Desktop 进程正在执行的实时事件，因此 Desktop 插件 Hooks 负责 Desktop 生命周期感知。
- 当前版本生成的 App Server Schema 包含 `thread/list`、`thread/read`、`thread/resume`、`thread/unarchive`、`thread/name/set` 和 `turn/start`，没有 `project/list`。
- Codex Desktop `0.144.x` 可从 `%USERPROFILE%\.codex\.codex-global-state.json` 的 `electron-saved-workspace-roots` 读取已保存项目；`0.145.0-alpha.18` 已实测部分新项目只存在于 `project-order` 引用的 `local-projects` 中。项目集合必须合并两种表示，并按 `project-order` 排序；未被顺序引用的陈旧 `local-projects` 条目不得泄漏到微信列表。
- 同一 Desktop 状态文件的 `electron-persisted-atom-state.agent-mode-by-host-id.local` 保存本地主机当前权限选择。已验证 `auto`、`guardian-approvals`、`full-access` 分别对应“请求批准”“替我审批”“完全访问权限”；缺失 `local` 时 Desktop 自身回退 `auto`。
- `PermissionRequest` Hook 支持返回 `allow` 或 `deny`；Bridge 会先无覆盖恢复任务并读取实际审批者。`auto_review` 立即静默放行给 Codex 自身处理，只有审批者为 `user` 且存在微信回复上下文时才建立在线短码审批。
- Windows `GetLastInputInfo` 已在本机验证可读取键鼠空闲时间。
- 腾讯维护的 iLink/OpenClaw 微信插件源码提供扫码、文本收发、`message_id`、`get_updates_buf` 长轮询游标和 `context_token`；本机已完成真实扫码绑定、无上下文主动测试消息、微信文本入站及 `/st` 回复验收。真实 `message_id` 为超出 JavaScript 安全整数的 64 位数字，Bridge 已在原始 JSON 解析阶段无损保留并以精确字符串去重。
- 入站媒体 wire、CDN 下载和 AES 行为以腾讯官方 [`Tencent/openclaw-weixin`](https://github.com/Tencent/openclaw-weixin) `v2.4.6` 的固定提交 [`cef0bfc390393f716903e16d50408118047f87e0`](https://github.com/Tencent/openclaw-weixin/commit/cef0bfc390393f716903e16d50408118047f87e0) 为参考基线；该版本的 SILK → WAV 是转码，不是语音识别。
- 当前稳定 Codex App Server 的 `turn/start.input` 支持 `localImage` 和本地 `mention`，不支持通用 audio、video 或 binary 输入；因此图片可原生提交，文件和视频使用 `mention` 并附带明确的本机路径上下文，无转写语音不能直接进入现有回合协议。
- Codex 官方 Remote 已能从 ChatGPT 手机端继续同一台主机的任务、审批和接收通知，但它不是微信入口，而且要求 Desktop 主机保持可用。

## 3. 架构

```mermaid
flowchart LR
    W["微信 iLink"] <--> B["Bridge"]
    P["Codex Desktop 插件 Hooks"] -->|"Named Pipe"| B
    P -->|"失败回退"| S["有界 Spool"]
    S --> B
    P -->|"同任务租约 / 活动观察"| DB
    B <--> DB["SQLite 状态库"]
    B <--> M["入站媒体 / 出站快照目录"]
    B -->|"只读项目与新任务权限"| G["Desktop 全局状态"]
    B <--> A["常驻 Codex App Server"]
    A <--> H["Codex 持久化会话"]
    D["Codex Desktop"] <--> H
    D --> G
```

### 3.1 Desktop 插件

- 打包 `SessionStart`、`UserPromptSubmit`、`Stop` 和 `PermissionRequest` Hooks。npm 安装的 `ilink __hook` 直接加载对应脚本，跳过完整 CLI 初始化和二次启动 Node。
- 普通生命周期 Hook 只发送 `session_id`、`turn_id`、`cwd`、事件名、模型和权限模式等元数据，不发送完整 Transcript。`PermissionRequest` 额外发送本次请求 ID、绑定完整 Hook 输入（含 `cwd + tool_name + tool_input`）的 SHA-256 指纹，以及最多 500 个 Unicode 字符的可核验摘要，仅走在线 Pipe，不写 Spool。摘要只接受严格白名单 envelope、可验证 Windows `cwd` 的末级项目名、白名单命令工具的唯一字符串 `command` 字段，或能完整解析且不超过 8 个操作的 `apply_patch`；不发送完整本机路径。命令只要包含完整本机绝对路径，就整条回退原生审批，不会脱敏后继续发送微信。未知工具、额外语义字段、绝对/非规范 patch 路径、隐藏/截断操作、控制字符、格式字符、检测到的凭证或伪造回复提示一律不进入微信审批。
- Hook 优先通过当前用户专属 Named Pipe 通知 Bridge；Pipe 不可用时把同一份元数据写入有界本地 Spool，Bridge 在启动、后台核验和逐条处理微信输入前排空，重叠的读取共用同一次操作。单次消费上限为 5 秒；普通生命周期事件失败后直接移入 `dead-letter`，门禁 `UserPromptSubmit` 因承载仲裁状态最多尝试 3 次，耗尽后再隔离。失败事件不会无限重放阻塞微信轮询，并且一次排空最多处理一个失败事件。`UserPromptSubmit` 不在门禁判定前发送生命周期事件；只有当前微信所选项目或已受管任务的 Prompt 需要 observation、但因 SQLite 瞬时写锁无法直接入库时，门禁 Hook 才写入带受控来源标记的 Spool。其他 Desktop 项目立即 fail-open，不记录活动观察或门禁 Spool；其 Stop 完成事件仍通过独立的 fail-open 生命周期通道进入 Pipe 或 Spool，用于离开通知。Bridge 收到 Stop 后先持久化最小终态通知 Job，再由公开 `thread/read(includeTurns=true)` 核验精确回合终态、来源和 `turn.startedAt`：当前 `source=vscode + threadSource=user`（或旧版缺少 `threadSource`）进入普通 Desktop 通知，`source=vscode + threadSource=automation` 进入已安排任务通知，旧版 `source=automation` 保持兼容；显式 `threadSource=null` 对未匹配 Stop 失败关闭，只有精确匹配本地受管 Desktop 证据且 `source=vscode` 时才保守回退为普通 Desktop；CLI、未知/冲突来源、缺失开始时间或开始时间不晚于当前控制者绑定时刻均失败关闭。终态核验必须先只读 `thread/read`；只有已有受管 Desktop 证据且目标回合缺失或线程不可读时才 `thread/resume`，已存在的非终态回合不得 Resume；未匹配的 Stop 保留 Job 重试，避免 Resume 丢失计划来源。独立 App Server 的瞬时 `interrupted` 必须连续稳定约 1 秒才成立，期间若收敛为 `completed` 或 `failed` 则使用最终状态。App Server 暂不可读或 Hook 消费超时时，Job 保留并在启动和后台核验时继续对账；每轮最多并发核验 4 个并公平轮转，避免多个慢 Job 线性阻塞微信收发；成功转入延迟候选或 Outbox 后删除。Bridge 在每条已接受微信消息执行前排空 Hook，避免同批 `/s <n>` 与正文越过该观察。
- 除 `PermissionRequest` 外，生命周期通知的 Pipe、Spool 合计等待上限 500ms；两者都失败时放行，不阻塞 Desktop。`UserPromptSubmit` 的共享会话写入仲裁是安全边界，不使用这条 fail-open 路径。
- `PermissionRequest` 通过 Pipe 保持在线回调：`auto_review` 或请求无法完整、安全展示时 stdout 为空并回退 Codex/Desktop；`user + on-request` 审批生成不可复用短码，微信 `y/n` 后输出 `hookSpecificOutput.decision.behavior=allow|deny`。Pipe 离线、无微信上下文或 Hook 断开时不落盘、不复用决定。
- Bridge 启动的 App Server 带受控来源标记，Hook 据此区分 Bridge 回合和其他本机 Codex 回合，避免重复通知。
- 插件通过个人本地 Marketplace 安装，内部 ID 为 `codex-ilink-probe`，显示名为 `Codex iLink Guard`；非托管命令 Hook 按当前定义 hash 由用户在显示内部 ID 的信任页人工审核。首次安装必须确认，定义变化后必须重新确认；安装器和 Bridge 不读取或写入 Codex 的持久信任状态，也不在生产流程中传入 `--dangerously-bypass-hook-trust`。

### 3.2 Bridge

- 在当前 Windows 用户登录后由任务计划程序静默启动，不安装系统级 Service。
- 采用每用户单实例 Mutex，只允许一个 iLink 长轮询消费者。长轮询负责接收、准备附件并持久化输入。其余工作在同一 Bridge 进程中独立运行。
- 消息入库唤醒调度器，回复入库唤醒发送器。调度和发送各自串行运行，运行中收到的唤醒会合并成下一次扫描。空闲时每 5 秒检查积压，每 15 秒核验 Desktop 事件和 Codex 回合状态。微信长轮询和投递重试互不等待。
- 关闭时先停止接收，等待已开始的事件落库。若此时产生新回复，最多用 2 秒补发，未确认的记录留给下次启动。
- 独立于 Desktop 窗口运行；Desktop 关闭后微信入口仍可工作。
- 维护一个常驻 Codex App Server 子进程，异常退出后重启并对账。
- 每 60 秒使用公开 `thread/list`、`thread/read` 对已知会话状态进行轻量对账。对账修复状态缓存，但不伪造无法证明来源的完成通知。
- 通过 Windows 会话切换事件和 `GetLastInputInfo` 计算在场状态。
- 存在活动 Codex 回合时临时阻止系统睡眠，但允许锁屏和关闭显示器；全部完成后恢复原电源行为。

### 3.3 App Server

- Bridge 直接发起的微信回合由同一个常驻 App Server 执行。Bridge 不覆盖 Codex 的功能开关或插件配置，也不拼装自定义 Sandbox；每次 `thread/start` 前即时读取 Desktop 当前权限选择并提交已验证的三字段映射，不持久化、不缓存。工具是否可用和最终权限判定仍由 Codex 完成。
- 进入既有会话时按 `thread_id` 调用 `thread/resume`，省略 `permissions`、`approvalPolicy`、`approvalsReviewer` 和 Sandbox 覆盖字段，沿用 Codex 当前持久化的权限和设置。若 Codex 确认原会话已有写入者且支持消息队列，Bridge 可以只读核对目标会话后建立绑定。
- 仅在控制者显式发送 `model<n>`、`model:<id>`、`effort<n>` 或 `effort:<level>` 时，通过 Codex 列表接口校验当前账号实际可用的选项，再用 `thread/settings/update` 修改当前共享会话的模型或 reasoning effort；不修改权限、项目默认值或全局默认值。
- Codex 是唯一权限策略引擎和事实源。`perm` 对当前绑定的 `thread_id` 执行无权限覆盖的 `thread/resume`，只把 Codex 返回的实际审批人精简显示为“权限”；微信不重复展示 Profile、审批策略和 Sandbox。Bridge 不调用 `permissionProfile/list`，也不向 `thread/settings/update` 提交任何权限字段。
- 已有任务权限只能在 Codex Desktop 中修改；同一任务的新设置在下一次 `perm` 或恢复时由 Bridge 重新读取。Bridge 不保存或回灌任务权限快照；权限查询失败只使该命令明确失败，不得让普通消息进入无限队列。
- 新任务权限唯一读取字段为 `electron-persisted-atom-state.agent-mode-by-host-id.local`：`auto` 或缺失映射为 `:workspace + on-request + user`，`guardian-approvals` 映射为 `:workspace + on-request + auto_review`，`full-access` 映射为 `:danger-full-access + never + user`。微信主会话首次创建、`/new` 和 `/clear` 每次创建时即时读取；既有任务恢复不使用该选择。
- Desktop 状态主文件读取失败或 JSON 损坏时才尝试固定 `.bak`，单文件上限 1 MiB；主文件是合法 JSON 但权限模式未知或畸形时立即失败，不得回退可能陈旧的备份。读取失败时不创建任务、不更换绑定。
- 微信主会话和无项目 `/new` 使用专用空白 Inbox 工作目录；微信产品上标记为“无项目”，但底层仍有合法 `cwd`，Desktop 可能按该物理路径分组显示。
- Bridge 对自己发起的同一会话回合严格串行；若租约或 Desktop 活动观察显示目标任务正在执行，则消息排队。
- Codex `0.144.4` 已实测不会拒绝两个独立 App Server 对同一 `thread_id` 的并发 `turn/start`，而且会造成历史回合错组。因此不能依赖 `idle` 预检或 Codex `Busy`。
- 微信主任务、当前绑定任务及仍有微信工作的任务中，Desktop `UserPromptSubmit` Hook 与 Bridge 在回合开始前必须竞争同一个按 `thread_id` 命名的原子租约；Desktop 通过 Hook 获得租约后才继续，Bridge 获得租约后才调用 `turn/start`。失败方阻止或排队，不进入 Codex。
- `thread/resume` 明确返回目标会话已有写入者、且消息队列可用时，Bridge 记录待核对的提交并释放自己的回合租约，再通过 `thread/queue/add` 把输入交给原会话。由持有写入权的 Codex 继续执行。Bridge 使用原会话编号和提交编号核对回合，成功入队时等待最终结果，提交结果未知或等待超时时给出提示。详见 [共享回合仲裁](./docs/adr/0011-shared-turns-require-an-atomic-lease.md#电脑继续执行微信发来的下一句)。
- 当前微信所选项目中尚未受管的 Desktop 任务不参与门禁并始终放行，只在同一 SQLite 写序列中记录最小活动 turn 观察。若之后通过 `/s <n>` 进入该任务，微信回合会等待精确 `Stop` 和对应回合的可读终态。若缺少 Stop 且该会话确有输入排队，后台每轮轮转核验最多 4 个此类会话。仅凭与会话和回合精确匹配的结构化中断记录可回收观察，事务中必须复核回合编号、创建时间及 Stop 仍为空，并同时记录防重信息。该观察不进入 `/st` 活动任务，也不触发系统保活。其他 Desktop 项目始终放行且不记录活动观察；全项目 Stop 只用于离开通知，不改变项目选择或并发门禁。
- App Server 的 `thread/read` 等状态读取超时只拒绝该次请求，不终止仍可能持有活动工具回合的进程；后台核验在同一连接上重试。已接受回合超过约 2 分钟仍无终态时，只向微信持久化发送一次“仍在执行”提示，不释放租约、不取消任务、不自动重试输入。
- Bridge 未运行、仲裁关闭时，Desktop Hook 在与仲裁开关相同的 `BEGIN IMMEDIATE` 临界区内 fail-open UPSERT 当前回合；仲裁启用与 Prompt 记录因此有确定先后，Bridge 启动时不会遗漏已在途的 Desktop 回合。状态库尚不存在时由 Hook 先创建最小租约表。
- Bridge App Server 使用受控环境标记，触发的 `UserPromptSubmit` 只验证已有 Bridge 租约。Bridge `turn/completed` 只能释放自己持有且令牌匹配的租约。
- 在线 `Stop` 在持久化后即确认接收。Bridge 在后台核实终态，凭精确 Stop 和对应终态释放 Desktop 租约，再判断是否发送通知。管道断开或在场检测超时不会撤销已持久化的 Stop。每批同时处理至多 4 个在线 Stop，其余由持久化任务重试。
- 同一会话的新 Desktop Prompt 和 Bridge 后台核验可按 [ADR-0011](./docs/adr/0011-shared-turns-require-an-atomic-lease.md) 核对当前及先前分段的本地 rollout，凭精确 Stop 加 `task_complete` 接续或释放已结束的 Desktop 回合。唯一允许缺少 Stop 的情形是精确匹配旧 `turn_id` 的结构化 `turn_aborted` 且 `reason=interrupted`。事务内必须匹配完整旧令牌和 Stop 时间，不接管 Bridge 租约。独立 App Server 报告的 `interrupted` 不足以单独证明任务已结束。
- 不同会话最多并行 3 个微信回合。
- 使用 `thread/unarchive`、`thread/name/set`、`turn/start`、`thread/read` 等公开接口，不读取 Desktop 私有数据库。

### 3.4 继承边界

- 共享的是同一个持久化会话和同一 Windows 用户下的 Codex 配置，而不是复用 Desktop UI 进程。
- 既有会话可继承已持久化的历史、模型、`cwd`、Sandbox、审批策略和审批者；用户通过微信明确修改的模型或 reasoning effort 由 Codex 写入该共享会话，权限 Profile 只在 Codex Desktop 修改。后续重连直接继承 Codex 的结果，Bridge 不负责恢复。Bridge 不强制主/子 Agent 身份，也不强制是否委派 Agent。
- 同一用户配置中的项目指令、Skills 和可由独立 App Server 加载的 MCP 配置预计可复用，必须逐项验收。
- 仅由 Desktop 宿主提供的 UI 状态、临时进程状态、Computer Use、设备证明或 Desktop 专属连接器不保证可用于微信回合；缺失时明确报能力不可用，不静默降级到更高权限。

## 4. 身份与授权

- 一个安装实例只绑定一个微信用户 ID。
- 首次扫码确认返回的微信用户 ID 成为唯一控制者；不提供 Bridge 运行时换绑、远程换绑或多用户模式。本机停止 Bridge 后显式执行 `login --force` 并扫码，视为新的本机授权。Bridge 丢弃捕获时间不晚于当前控制者 `bound_at_ms` 的 Hook/Spool 事件；终态核验还要求 `turn.startedAt` 晚于该绑定时刻，因此换绑前已开始、换绑后才结束的旧任务也不得把结果发送给新控制者。
- 只接受该控制者发来的单聊文本和受支持入站媒体，其他发送者和群消息静默丢弃且不下载媒体，不进入命令、队列或 Codex，也不泄露项目与会话信息；所有主动发送也只面向该控制者。
- 更换设备时重新部署并扫码。
- iLink Token 使用 Windows DPAPI 的 CurrentUser 范围加密，数据目录使用当前用户 ACL。
- 微信可显式更改当前共享会话的模型和 reasoning effort，但只能查询已有任务权限；权限 Profile 及其策略只在 Codex Desktop 修改。CLI 只显示 Desktop 当前选择，不能配置独立的新任务权限。iLink 不评估风险或替用户自动允许，只路由 Codex 明确交给 `user` 的实时请求并回传本次选择。
- 微信只能批准仍然在线等待且能完整核验的审批：App Server 命令必须含具体命令；若携带 `cwd`，只接受可验证 Windows 绝对路径并展示末级项目名；未展示的环境/网络上下文、解析动作或策略建议一律拒绝。权限请求只允许严格白名单、规范化后的网络开关或特殊文件系统范围，显式本机权限路径、未知字段和非空环境 ID 均拒绝；App Server 原生文件变更因协议不含实际 patch/目标而留在原生客户端。Desktop `PermissionRequest` 只允许严格白名单 envelope、已绑定原始 payload、展示安全项目名的白名单命令或完整 `apply_patch` 摘要。通知发送失败持续退避重试，等待 60 秒和 5 分钟仍未处理时分别提醒一次，30 分钟未处理自动拒绝。
- 发送 `ya`、`na` 只快照并展示当时在线的全部审批和唯一确认码；两分钟内按提示回复 `ya#<确认码>`、`na#<确认码>` 才执行。确认码只绑定这份快照；之后新增的请求必须重新决定，切换批量操作或发送任何其他消息都会让旧确认码失效。
- “替我审批”由会话的自动审批者处理；只有实际路由给用户的 Bridge 审批才生成 `y`、`n` 编号。
- 正常关闭时仍在线的审批会被拒绝；进程崩溃或 Desktop Hook 断开后无法安全回复的请求回退 Codex/Desktop 原生流程。任何情况下都不把旧批准或短码重放到新进程。
- Desktop `PermissionRequest` 只有在任务实际 `approvalsReviewer=user`、`approvalPolicy=on-request`、请求 ID/turn ID/请求指纹完整且微信回复上下文可用时进入微信。App Server 命令有 `approvalId` 时以 `(method, thread_id, turn_id, approval_id)` 区分子命令回调，否则回退 `item_id`；Desktop Hook 使用请求 ID。相同身份且完整 payload 指纹一致的重放共享决定，payload 改变则新回调立即拒绝；不同身份保持独立短码。`auto_review` 不通知微信。

## 5. 项目与会话发现

- `p` 每次调用 Codex App Server 的 `project/list`，沿用返回的项目顺序。微信显示有本地目录的项目名称，完整路径只用于路由和短期编号快照。
- 仅在 App Server 缺少该接口时读取旧版 Desktop 全局状态文件。项目按 `project-order` 排列，根目录来自已保存的工作区或 `local-projects[id].rootPaths`。主文件不可用时读固定 `.bak`。读取失败时提示重试。
- 项目列表是导航范围而不是新的文件权限边界；实际访问仍由目标会话的 Sandbox 与审批策略决定。
- 专用 Inbox 工作目录是保留路径，不出现在 `/p`；它承载的线程在产品上仍属于“微信主会话”或“无项目会话”。
- `/s` 每次通过 `thread/list` 读取 Codex 的会话索引，按更新时间倒序显示当前项目的 10 个未归档会话。优先使用会话的项目 ID，没有归属记录的旧会话按项目根目录匹配。尚未选择项目时显示无项目会话，微信主会话本身不占列表编号。
- `/s +` 显示下一页，`/s arc` 显示归档会话。
- `/s <n>` 进入归档会话时先公开调用解除归档，并回复 `Unarchived`。
- `/p`、`/s`、`/s +` 或 `/s arc` 生成的编号绑定当次列表或页面快照，从生成时起 10 分钟后失效；进入会话不续期该快照。
- `/p <n>` 或 `/s <n>` 没有有效快照时可直接使用：前者静默读取当前 Desktop 项目顺序，后者静默读取当前项目未归档会话第一页；有效快照存在时必须按用户看到的原编号解释。
- 审批编号在处理或超时后失效。
- 项目只提供显示名称、内部路径和会话分组，不承诺保存 Desktop UI 上一次选过的模型、reasoning effort 或权限模式。

## 6. 命令

| 命令 | 行为 |
|---|---|
| `p` | 显示项目列表 |
| `p<n>` | 选择项目，并结束当前会话绑定；旧工作继续执行 |
| `s` | 显示当前项目最近会话；未选项目时显示无项目会话 |
| `s<n>` | 进入指定会话并显示预览 |
| `s+` | 显示下一页会话 |
| `sarc` | 显示归档会话 |
| `new` | 在当前项目新建会话；无项目时新建无项目会话；立即切换绑定 |
| `clear` | 当前会话空闲时新建并进入无旧上下文的会话；原历史保留 |
| `compact` | 当前会话空闲时原生压缩上下文；完成前新消息排队 |
| `stop` | 中断当前会话中由 Bridge 发起且已取得 Turn ID 的活动回合 |
| `exit` | 结束当前会话绑定，返回微信主会话 |
| `st` | 显示当前项目与会话、实际权限组合、所有已知活动任务、队列、通知回复窗口、待审批送达/提醒状态、绑定剩余时间和连接健康 |
| `stats` | 只读查询本机最近 24 小时的投递、重试、排队和引用统计，与 `ilink stats` 共用查询 |
| `perm` | 只读显示 Codex 当前任务的实际审批人，格式为“权限：…”；权限在 Desktop 修改 |
| `model`、`model<n>` | 用短名称查看或修改当前共享会话模型 |
| `effort`、`effort<n>` | 用短名称查看或修改当前共享会话 reasoning effort |
| `y<code>` | 批准当前在线的单次审批 |
| `n<code>` | 拒绝当前在线的单次审批 |
| `ya` | 展示当前全部审批和确认码；按提示回复后批量批准该清单 |
| `na` | 展示当前全部审批和确认码；按提示回复后批量拒绝该清单 |
| `help` | 显示唯一命令表 |

短命令不使用 `/`、空格或隐藏管理命令，英文字母统一不区分大小写。Bridge 另提供混合自然语言控制路由：先以本地高置信规则把完整控制语句转换为同一内部 Intent，仅对余下的疑似控制请求启动独立 ephemeral Codex 工具回合，并把结构化结果再次按公开 Intent 白名单校验。单条消息可包含最多 4 个原子控制 Intent；Bridge 按声明顺序执行、首个失败即停止，并只发送一条汇总回复。分类器不进入或改写当前业务会话；返回普通消息、失败或超时都 fail-open 为普通 Codex 输入。`stop` 的本地自然语言形式必须明确指向“当前微信/Codex 回合”，不远程中断 Desktop 发起的回合，也不等同于停止后台 Bridge。

## 7. 路由

微信显式引用优先于常规绑定和通知窗口。确认微信任务结果或可回复通知的任一分段时，将服务端 `message_id` 与机器人、控制者及原会话一起写入 `quote_routes`。写入和确认 Outbox 使用同一事务，关联随 Outbox 保留 30 天。其他提示和命令回复不建立关联。

入站只使用 `ref_msg.svr_id` 或 `ref_msg.message_item.msg_id`，以无损十进制串匹配唯一会话。消息标题、顺序和正文均不能推断目标。显式文本引用缺号、冲突、过期或查无匹配时，提示重选，不回退到其他会话。无引用编号的旧式内嵌媒体保留附件处理。微信没有提供任何引用标记时，按普通输入处理。

引用后发 `st` 只预览目标。引用后发普通消息沿用已有提交、租约与队列，成功接收后进入原会话。该绑定优先于后续通知，直到手动切换、退出或超时。引用不执行审批或状态变更命令。

1. `/s <n>` 和 `/new` 建立会话绑定；用户在通知后明确建立或继续使用的较新绑定优先。
2. 没有更新的会话绑定且只有一个有效通知回复窗口时，普通消息进入该通知的来源会话，并立即建立常规会话绑定；通知路由不继承旧项目路径。
3. 存在多个仍需处理的有效通知回复窗口时不按时间猜目标；用户明确导航后的较新绑定除外。没有绑定和通知窗口时，普通消息进入持久化“微信主会话”。
4. 完成或失败通知的全部分段成功送达后创建 30 分钟通知回复窗口；Desktop 审批通知不创建回复窗口。
5. 多个回复窗口并存时，优先提示用户引用目标结果，也可先选项目再进入会话。
6. `/p <n>`、`/s <n>`、`/new` 和 `/exit` 都清除旧通知回复窗口，避免显式导航后被旧通知改写路由。
7. 会话绑定采用可配置的滑动空闲超时，默认 30 分钟、允许 5～1440 分钟；用户消息和对应的微信最终回复都会按当前配置重新计时。
8. `/exit`、`/p <n>` 或超时结束绑定，只影响后续消息；主动退出立即回复确认，自动超时通过持久 Outbox 提醒一次，均明确说明原会话和运行中的任务仍保留。
9. 已接受或已排队的消息不会因退出、切换项目或 `/new` 而取消。
10. `/new` 在当前项目创建会话并立即切换；旧会话继续运行。
11. 除通知回复窗口外，普通消息不通过自然语言猜测项目或会话。
12. 微信主会话底层位于专用 Inbox 工作目录，不自动获得任意项目上下文。

## 8. 会话预览、入站媒体与回复

- `/s <n>` 后显示标题、状态、模型、权限模式、最近一条用户消息和最近一条最终回复。
- 每条预览最多约 800 字；不显示推理、命令输出或工具调用。
- 预览限制只影响微信展示，Codex 仍恢复原会话上下文。
- 图片从受信 HTTPS 微信 CDN 下载、校验并落到 `%LOCALAPPDATA%\Codex_iLink\media\inbound`，再作为 Codex `localImage` 输入提交。
- 文件和视频下载后作为本地 `mention(name, path)` 提交，同时加入包含种类、名称和路径的可信边界提示，避免 App Server 未展开独立 `mention` 时形成空回合；`mention` 不是通用二进制上传，Codex 能否读取仍取决于目标会话 Sandbox、审批策略和具体文件格式能力。
- 每条消息只选择一个媒体：主消息在带 CDN 下载引用的媒体中使用官方固定优先级 `IMAGE > VIDEO > FILE > 无转写 VOICE`，只有主消息没有可下载媒体时才选择第一个引用媒体。
- 语音优先使用 wire 中的 `voice_item.text` 作为文本；引用语音已有的转写作为引用上下文保留。没有转写时明确回复不支持且不提交回合；腾讯官方固定版本的 SILK → WAV 只是音频转码，不是 ASR，不能替代缺失的转写。
- 单个媒体上限为 100 MiB；仅接受 HTTPS 微信 CDN 白名单地址和受限重定向。加密载荷使用 AES-128-ECB + PKCS#7，图片兼容官方允许的无密钥明文载荷；密钥格式、目标路径和文件名都必须校验。
- 下载、HTTP、超时、URL/大小/密钥/路径校验、解密或落盘失败时推进已接收入站的游标并向微信返回明确的脱敏错误，不向 Codex 提交空消息；已排队媒体被外部删除后，App Server 的确定性拒绝必须结束该 Dispatch、清理媒体并明确回复，不能标为状态未知。当前不把 wire MD5、扩展名或 MIME 当作已验证的内容真实性。
- iLink 新建 Codex 任务通过 App Server `dynamicTools` 注册显式 `send_file(path)`；工具请求只有在 `threadId/turnId` 对应当前 Bridge 实例持有的 accepted Dispatch 时才可登记。Bridge 必须从当前 thread 读取 canonical `cwd`，只允许其中的普通单链接文件，拒绝 UNC、设备路径、ADS、Node 可识别的 symlink/junction 与 hardlink，并在登记时复制到 iLink 私有 `Outbound` 快照；快照名绑定 SHA-256，发送只消费稳定文件描述符读取并校验过的字节。Markdown 本地链接、普通自然语言路径和 URL 永不触发附件外发；`thread/resume` 无法补装动态工具的旧任务应明确提示新建 iLink 任务，不得回退到 Markdown。成功终态才把已登记快照与最终正文原子写入 Outbox；失败或中断终态清理未引用快照，上传信息持久化替换成功后清理对应快照；启动清理仅删除未被附件意图或待发 Outbox 引用的受信任 UUID 快照。SQLite v12 为附件意图增加快照来源标记：迁移前记录固定为 `legacy`，其路径 key 持久保护且不得读取、上传或删除；只有本版本登记的 `staged-v1` 快照可进入 Outbox 与清理流程。旧版本遗留的未标记本地媒体只发送安全提示。图片、视频和普通文件按官方媒体流程发送，语音气泡不支持。
- 执行期间使用 iLink 自带状态，不发送“已开始”或中间过程。
- 最终回复按完整 Unicode 字素拆分，每条最多 2000 UTF-8 字节、最多 3 条；仍然过长时截断并提示在 Desktop 查看完整内容。
- `turn/completed.turn.error` 或最终 `error(willRetry=false)` 提供结构化失败时，失败文案优先于回合中残留的部分 `agentMessage`。网络失败明确显示“网络连接/请求失败”，有 HTTP 状态时一并显示；重试中的临时错误不提前通知。
- 结构化错误只向微信暴露脱敏类别和 HTTP 状态，不回显上游原始消息、HTML 或附加详情。终态回合既无最终文本也无结构化错误时，明确提示“未生成回复，可能发生网络或系统错误”，不得按成功结束提示。

## 9. 队列与恢复

- 同一会话活动时收到新消息，连同文本和附件路径的版本化 payload 保存为 FIFO 待处理消息并回复 `Queued #n`。
- 当前回合完成后自动执行下一条；不使用跨进程 `turn/steer`。
- 调用 `turn/start` 前若 Codex 在安全连接重试后仍无法恢复目标任务，本条输入明确回复“未执行”而不转成无限队列；已经持久排队的输入遇到同类终态失败时，必须在同一 SQLite 事务中转为失败 Outbox。
- 全局最多 3 个微信回合并行，其余进入全局队列。
- 绑定、队列、iLink 游标、消息去重和 Outbox 都持久化。
- iLink 入站以绑定账号、微信控制者和 `message_id` 联合去重。整批入库和游标推进共用事务。后台模式下，同批慢媒体前后的显式 `st` 与 `help` 可先单独入库并唤醒调度器，遇到其他文本命令或普通文本任务即停止提前处理。此时保留旧游标，媒体准备每次最多并发两个文件，任务仍按原顺序入库。下载中断后可重拉该批，已接收的命令不会再执行。
- 命令认领时在清空入站正文的同一事务中只记录恢复类别。写入回复 Outbox 和删除该记录也共用事务。重启时只重新生成可重复查询的回复，翻页、组合命令、审批及状态变更结果未知时仅提示用户核对。
- 即时输入和排队输入由同一调度器提交。恢复会话后，SQLite 在事务中复核租约、队首、Desktop 活动与并发上限。后台核验跳过本实例正在恢复或提交的操作，只有启动时才将上次遗留的 pending 归为未知。
- 调用 `turn/start` 前先保存 Dispatch Intent，并把 iLink 去重键写入 `clientUserMessageId` 作为关联标识；收到 `turn_id` 后再提交状态变更。
- 若进程在“App Server 已接受、SQLite 尚未记录 `turn_id`”的窗口崩溃，该 Dispatch Intent 标为状态未知，不凭时间猜测并自动重试。
- Bridge 或 Windows 重启后恢复未过期绑定、文本与附件队列；恢复范围不包括任何 iLink 本地权限状态，任务权限完全取自 Codex。
- 崩溃时正在运行的回合先通过公开接口归类为完成、中断或状态未知。
- 中断和未知回合不自动重试，防止重复执行文件修改或外部操作。
- Desktop 与 Bridge 的同会话并发先由原子租约裁决；没有租约时禁止调用 `turn/start`。已经提交后遇到超时或断链仍按状态未知处理，不自动重试。

## 10. Presence、通知与电源

- 在场：Windows 未锁屏且最近一次键鼠输入未超过可配置阈值；默认 5 分钟，允许 1～60 分钟。
- 离开：检测到锁屏时立即离开；未锁屏时连续无键鼠输入达到配置阈值后离开。
- Desktop 回合完成时尚未达到离开阈值且完成后没有新输入，Bridge 只持久化终态通知候选并持续复查；达到离开条件后发送，完成后出现新输入则取消候选。
- 微信发起的回合无论用户是否在场，都把最终回复发送到微信。
- Desktop（当前 App Server `source=vscode`）发起的普通完成通知不受微信当前项目选择限制，只在离开时推送；CLI 任务不推送。通知包含项目和会话名称、最后一条用户消息的短摘要、该回合最终回答及回复指引。由 Desktop 在原会话执行的微信追问会直接显示在桌面端，最终结果同时投递到微信。
- Codex 已安排任务（当前 App Server `source=vscode + threadSource=automation`）完成、失败或中断后不经过 Presence 抑制，立即以独立稳定 `client_id` 写入 Outbox 并推送微信；完成或失败通知全部分段确认后，可在 30 分钟内回复来源会话，中断通知只提示回到 Desktop。计划的创建、触发和执行仍由 Codex Desktop 官方自动化负责，Bridge 不扫描 UI、不读取私有数据库，也不替代计划任务事实源；本机项目任务仍要求电脑、Desktop 与 Bridge 保持运行。公共文档未承诺 `automation` 字面值跨版本不变，因此未知来源失败关闭并列入版本升级实机回归。
- 当前公开 `thread/read.threadSource` 只提供线程级来源，没有经验证的逐回合计划触发标记；因此在 `threadSource=automation` 的同一线程内从 Desktop 手工续跑，可能仍被归类为已安排任务并立即推送。该限制不得作为授权判断依据，必须在 E7 保存原始 Hook `source` 并实测首跑、复跑和手工续跑；只有出现稳定、互斥的逐回合标记后才能收紧分类。
- Desktop 失败或等待审批在离开时推送；在场时由 Desktop 呈现。
- 全部分段成功送达的 Desktop 或已安排任务完成/失败通知创建 30 分钟通知回复窗口；通知中明确显示项目和会话标题。
- Bridge 回合的审批无论是否在场都发送微信。初始通知失败使用稳定 `client_id` 指数退避；请求仍存活且未处理时在 60 秒和 5 分钟分别发送一次提醒，提醒各自使用稳定 `client_id`，30 分钟后自动拒绝。
- 微信接口确认接收只表示通知已被服务端接受，不等同于用户已读。`st` 分别展示接收/重试状态、累计发送尝试、已发送提醒和最短剩余时间。
- Bridge 关闭或 App Server 审批回调丢失时立即拒绝旧请求，并把审批失效通知写入持久 Outbox；旧短码不得命中新请求。
- Desktop 生命周期事件只要进入 Pipe 或 Spool 即可恢复处理；如果两者都未记录，对账只修复状态，不凭更新时间合成一条可能错误的主动通知。
- 普通回复和通知先进入持久化 Outbox。每次扫描按微信回复、已安排任务、普通 Desktop 通知的顺序投递。修改状态的命令回执保持原顺序，同一任务的分段结果按序投递。新输入入库后，旧扫描完成在途请求即让出发送机会。后台为生成回复暂缓通知，最长 15 秒。在线审批仍单独处理，避免重播过期请求。
- 独立查询 `st`、`help`、`stats` 的回复可以绕过已被拒收的旧回执。普通网络故障下，同批同类查询保持顺序。命令回执连续至少 3 次明确拒收且跨度至少 2 分钟，只有首次拒收后另有接口确认成功的消息才可隔离。隔离不影响任务结果。按隔离时间保留 30 天，`ilink retry-replies` 使用原 `client_id` 恢复全部隔离回执，不重放命令。
- 普通网络故障每轮最多投递 3 次，失败后按 30 秒起、最长 15 分钟的指数退避自动重试。`sendmessage` 返回 `ret=-2` 或 `errcode=-2` 时跳过快速重试。同一轮扫描内连续两组独立消息被拒收后，Outbox 整体退避。收到新的有效输入可提前恢复，空轮询和重复消息不会刷新回复上下文或解除退避。发送次数只用于诊断，不按推测的配额停发。 发送失败和通道退避跨重启保留，仅存失败类别、数字码、失败及下次尝试时间。有效新输入与清除退避共用事务，成功确认与清除该条失败及通道退避共用事务。投递排序只读取消息头，正文按需取出。
- 收到新输入或重启恢复时，以最近一次实际接收新消息的本地入库时间为准。到该时点已积压至少 30 分钟的普通 Desktop 通知，若有至少两组完全未确认，则事务性地替换成一条数量提醒。已有待发数量提醒可合并累加。已确认部分分段的通知、已安排任务和微信回合结果不合并。提醒不创建通知回复窗口，不把原通知标为已确认。
- `ilink status` 和 `ilink doctor` 查看 Outbox 待发数量、最早入队时间、最近一次有效输入及之后的确认条数、持久化的失败类型与重试时间、隔离回执数量。统计不包含在线审批，不记录正文、标识或凭证。计数按消息分段，不能推算精确剩余额度或客户端已读状态。
- 第一版不宣称主动通知“恰好一次”：发送超时或崩溃发生在服务端接收之后时，可能产生极少量重复通知；真实 iLink 验收需确认固定 `client_id` 是否具有服务端幂等语义。

## 11. 状态库与数据留存

状态库存放在 `%LOCALAPPDATA%\Codex_iLink`，使用 SQLite WAL 和版本化 Migration。项目、会话目录从 Codex 公开状态派生，单次审批只属于当前运行时，不创建 `projects`、`sessions`、`approvals` 或权限快照表。schema v14 删除旧的 `thread_permission_profiles`；schema v15 的 `default_permission_profile`、`default_approval_policy`、`default_approvals_reviewer` 仅为迁移兼容而惰性保留，业务不读、不写、重置也不修改；schema v16 增加可恢复的终态通知 Job。schema v17 增加命令恢复、投递退避和终态重试记录。schema v18 新增任务引用映射和引用绑定标记。v19 支持拒收回执隔离，v20 增加运行统计。主要持久表：

- `controller`：唯一微信控制者与绑定状态
- `ilink_state`：`context_token` 与长轮询游标
- `ilink_session`：账号端点及 DPAPI 加密的 Token
- `bindings`：当前会话绑定及滑动过期时间
- `inbound_messages`：去重、处理状态及待路由的版本化输入 payload
- `queued_turns`：待处理的版本化输入 payload 和顺序
- `dispatch_intents`：微信消息、版本化输入 payload 与 App Server `turn_id` 的提交边界
- `outbound_attachment_intents`：`send_file` 已登记、等待随当前成功终态进入 Outbox 的短期附件意图；v12 以 `snapshot_provenance` 区分旧路径与本版本可信快照
- `terminal_notification_jobs`：Stop 已到达、等待 App Server 核验并以稳定身份幂等转交给延迟候选或 Outbox 的最小终态通知工作项
- `control_intents` 以入站行编号关联未完成命令的恢复类别，不保存原始命令、审批码或参数
- `delivery_failures` 关联待发消息，分别记录单条失败和通道退避
- v19 的 `reply_delivery` 保存独立查询分组、连续拒收次数、首次拒收和隔离时间。确认、过期或换绑时随出站消息清理。
- v20 的 `delivery_attempts` 跟踪失败后尚未确认的消息，区分自动重试与手动恢复。滚动 24 小时的 `runtime_samples` 保存投递结果、出队等待时间及引用匹配情况。引用样本用入站行号去重。启动和周期维护时清理过期样本，换绑时清空。统计从启用时开始。
- 确认率按发件箱尝试计。平均和 P95 延迟按已确认消息段从入队至接口确认的时间计算，P95 取从小到大第 `ceil(0.95 × N)` 个。最长排队含窗口内出队和仍在队列中的完整等待时间。引用匹配只衡量是否唯一命中回执映射。
- `terminal_retries` 以会话和回合关联仍待核验的终态任务。首次失败允许立即再核验一轮，后续失败从 30 秒起指数退避，通常最长 15 分钟。仅对捕获至少 24 小时且连续 8 轮不可读的 unmatched Stop，在没有同会话未完成提交、排队、桌面观察或同回合延迟候选时，改为每 6 小时再核验，仍受 7 天期限约束。收到更晚的 Stop 或增强为受管证据时立即重查。相同 Stop 重放保留退避。任务处理成功或到期删除时同步清理。
- `st` 和控制管道区分本机排队、提交中、待电脑确认、电脑已开始、Codex 已接受及结果待核对。桌面开始状态来自原会话中按客户端消息编号命中的回合，诊断缓存重启后重新核验。该缓存不参与任务取消、租约仲裁或重发决策。
- Windows Host 每 30 秒独立检查登录、长轮询、发件箱、输入、交接和终态核验。失效登录、连续接收失败两分钟、有失败记录且待发两分钟、其他待发或输入排队及等待确认五分钟、同类终态核验失败至少三轮且已等待 15 分钟时，尝试通过系统托盘提示。排除已开始的长任务、在场延迟候选和历史低频核验。相同故障连续存在时每个运行实例只提示一次，跨重启仅在本机保留最近提示时间，30 分钟内合并提醒。提醒仅使用固定文字，不调用微信接口。
- `outbox`：未送达回复和通知
- `notification_routes`：已送达主动通知与短期来源会话映射
- `quote_routes` 记录微信服务端消息编号与唯一会话的关联，按控制者隔离，不复制回复正文。
- `list_snapshots`：列表或页面生成后固定 10 分钟的编号映射；直接编号命令在无有效快照时先静默生成当前映射

版本化输入 payload 沿 `inbound_messages → queued_turns → dispatch_intents` 传递，只保存文本、附件种类、显示名和本地绝对路径；SQLite 不保存媒体二进制、CDN URL、AES 密钥或完整 Transcript。媒体二进制存放在 `%LOCALAPPDATA%\Codex_iLink\media\inbound\<sha256(dedupeKey)>`，至少保留到对应回合终态；提交状态未知时保留到公开接口对账完成，启动时只清理未被入站、队列或未完成 Dispatch Intent 引用的孤儿目录。

`inbound_messages` 的输入在恢复责任已原子转移到 `queued_turns` 或 `dispatch_intents`，或失败回复已持久化后清除；Dispatch Intent 的输入在 App Server 明确接受且不再需要提交恢复后清除。`outbound_attachment_intents` 在成功终态与最终回复原子转入 Outbox，在失败或中断终态与 Dispatch 完成状态原子清理；v12 迁移出的 legacy 路径仅保留不可外发、不可清理的规范化保护 key，防止后续孤儿扫描误删旧版原文件。出站正文在 iLink 明确确认发送后清除。中断或状态未知的 Dispatch Intent 在持久化诊断通知并完成必要对账后删除输入，由用户从原微信消息决定是否手动重发。Outbox 的每次重试复用同一 `client_id`。消息 ID、目标、状态和时间等去重元数据保留 30 天；入站去重从 Bridge 本地接受时间起算，不依赖可能缺失或过旧的远端消息时间。SQLite 状态迁移使用事务和唯一约束，状态库不复制 Codex 完整历史。

## 12. IPC、日志与错误

- 插件和 Bridge 使用 Windows Named Pipe，不开放 TCP 监听端口。
- Pipe 使用当前用户 ACL；Bridge 数据目录同样收紧 ACL。
- Hook Spool 只保存与 Pipe 相同的脱敏元数据，活跃队列限制为 7 天或 5MB；写入端和 Bridge 读取端都删除过期事件，并在启动和运行时 single-flight 清理。消费失败的事件移入同目录下的 `dead-letter`，最多保留 7 天和 128 个文件。Bridge 已接收的 Stop 另保存最多 7 天的最小终态通知 Job；已精确 Stop 的 observation 同期保留 `(thread_id, turn_id)` tombstone，拒绝迟到或重复 Prompt 复活活动状态。
- 默认没有外部遥测。
- iLink 返回 `ret=-14` 或 `errcode=-14` 时视为登录失效，Bridge 按账号暂停请求一小时，不做 30 秒无限重试；用户可用 `ilink login --force` 重新扫码。重登会在旧 Session 尚存时先用旧本地 Token 尝试恢复原 Bot；若微信仍返回新 Bot，或旧 Session 已被清除，则在扫码成功后原子换绑，并清除旧账号的待发消息、路由和短期上下文，保留项目选择、微信主会话、用户超时设置及本机任务执行仲裁状态。扫码失败时旧凭证和数据不变。
- 日志不记录消息正文、Token、二维码、完整 Transcript、媒体 CDN URL/AES 密钥或审批敏感参数。
- 日志保留 7 天，总大小不超过 20MB。
- 需要人工判定或稳定定位的 Bridge 错误采用短码，例如 `E_SESSION_BUSY`、`E_BRIDGE_AUTH`；可确定的 Codex 上游失败使用直接的脱敏中文文案。完整脱敏堆栈只写本地日志。

## 13. Codex 兼容性与认证

- 最低支持 Codex `0.144.2`；已验证兼容范围为 `0.144.x`，其中 PATH `codex-cli 0.144.4` 与 Desktop 内置 Codex `0.144.2` 已实测。
- `ilink doctor` 把低于 `0.144.2` 或无法读取/解析的版本标为错误。高于 `0.144.x` 的 minor/major 版本标为“尚未验证”，但不阻止 `setup` 或 `start`，允许用户在明确风险下试运行。
- App Server 的生成 Schema 随 Codex 版本变化；启动时检查所需方法和字段。`thread/resume` 的权限元数据缺失或读取失败时，`perm` 明确报查询失败，普通消息仍可执行；Desktop 权限状态不可读或模式未知时，新任务明确失败且绑定不变；审批请求形状不兼容时当前回合明确失败，不能被吞成无限 `Queued`，且不影响 Desktop。
- 第一版明确使用现有 ChatGPT 登录。Bridge 启动 App Server 时使用受控环境，移除可能污染认证的 `CODEX_API_KEY`、`OPENAI_API_KEY`，以及不应从 Desktop 父进程串入 Bridge 的 `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`、`CODEX_THREAD_ID`。
- 插件只承担官方支持的 Hooks 打包与分发，不假设插件能常驻后台、添加 Desktop UI 或直接控制 Desktop 任务。
- 以 WeClaw v0.7.1 的 iLink 与 App Server 实现作为参考基线，但不继承其默认高权限、内存 Thread 映射、自动批准及不需要的 ACP/多 Agent fallback。iLink 不提供独立可配置权限组合，只复制当前 Desktop 菜单的三种已验证映射；未知模式拒绝创建，不从任意 Profile 名称推断。
- 入站媒体 wire 与 CDN 兼容行为固定参照腾讯官方 `Tencent/openclaw-weixin` `v2.4.6`、commit `cef0bfc390393f716903e16d50408118047f87e0`；不从未经固定的新版本 README 推断协议行为。
- 与官方固定版本一致，每条消息只选一个媒体：主消息在带 CDN 下载引用的媒体中使用 `IMAGE > VIDEO > FILE > 无转写 VOICE` 固定优先级，引用媒体仅在主消息没有可下载媒体时回退；Codex 输入映射仍按 App Server 自身的 `localImage` / `mention` 契约实现。
- 不引入完整 OpenClaw Runtime；iLink 协议依赖锁定版本并保留兼容性测试。OpenClaw 的 `MsgContext + MediaPath` 和出站 `mediaUrl` 是其宿主契约，不视为 Codex App Server 能力。

## 14. 安装与卸载

- 支持平台限定为 Windows 10/11 x64；Windows on Arm 不在当前支持范围。
- 稳定版本使用无预发布后缀的 SemVer、GitHub 正式 Release 和 npm `latest`；预发布版本使用 SemVer 预发布后缀、GitHub Pre-release 和 npm `next`，不得移动 `latest`。发布版本拒绝 `+build` metadata，保证 GitHub Environment 与预发布判定同源。
- Windows 独立 exe 在 SEA 注入后按当前发布环境的凭证决定是否签名。两项凭证均未配置时，只允许状态为 `NotSigned` 且无签名证书的程序，工作流和 Release 说明必须提示未签名。已配置时必须有完整的 PFX 和密码，签名有效且证书指纹一致后重算 SHA-256。配置不完整、签名异常或散列错误均阻止发布。
- 每个预览版和稳定版独立 exe 都必须生成 GitHub build provenance attestation，将产物摘要绑定到候选 commit、tag ref 与 `release.yml`；公开 Release 的幂等重跑必须复验该来源身份，不能只信任可同时替换的 checksum。
- npm 发布固定使用 npm `11.6.2`、GitHub Actions OIDC、Trusted Publishing 与 provenance，不保存长期 npm Token；publisher、Environment 或 OIDC 身份不匹配时 fail closed。预览标签进入 `preview-release`，稳定标签进入带人工审核的 `stable-release` Environment，签名凭证可选。
- PowerShell 安装器默认只取最新稳定 Release。预览安装必须显式传入 `-Channel preview -Version <完整预发布版本>`。两个通道在替换旧版前均核对文件名、SHA-256 和 Authenticode。签名有效则正常安装，确实未签名则明确警告后安装，其他状态均拒绝。
- 本地插件通过个人 Marketplace 安装。
- 安装流程注册当前用户登录启动任务，完成二维码绑定，并明确输出 Hooks 人工审核步骤；未完成信任时不得把安装状态描述为 Hooks 已可用。
- `ilink doctor` 检查 Guard 是否已安装并启用。`ilink status` 和 `ilink doctor` 通过 Bridge 使用的 App Server 的 `hooks/list` 核对当前目录的五项插件 Hook。插件来源、事件、命令、启用和可信状态必须全部匹配。接口不可用时提示人工核验，始终由用户决定信任。
- Bridge、插件和状态都属于当前 Windows 用户。
- 卸载移除启动任务和插件；用户选择保留或删除本地状态与凭证。

## 15. 非目标

- 多微信用户、多设备同步和在线换绑
- 无 `voice_item.text` 的语音识别或把 SILK → WAV 当作 ASR
- Codex → 微信语音气泡、任意远程 URL 媒体发送或从普通自然语言路径猜测附件
- 保证 Codex 能读取任意 `mention` 文件格式或越过目标会话的 Sandbox/审批策略
- 远程停止 Desktop 回合
- 通过微信修改任务权限
- 修改项目或全局的模型、reasoning effort 或权限默认值
- 扫描磁盘发现项目或读取 Desktop 私有数据库
- 替用户自动信任非托管 Codex Hooks、修改 Codex 内部信任存储或在生产流程中绕过 Hook 信任
- 依赖当前业务会话或自由文本输出直接执行控制；AI 兜底只允许独立分类回合返回白名单结构化 Intent
- 推理、命令或工具执行过程直播
- 自动重试中断回合

## 16. 验收标准

本节定义产品行为。每个候选版本的实机结果、证据和签字记录在 [`docs/release-acceptance.md`](./docs/release-acceptance.md)；自动化测试不能替代其中标记为“外部实机/凭证”的项目。发布到 `latest` 前，清单不得保留待验收或未知的必选项。

1. 本地插件 Hook 能取得真实 `session_id`、`turn_id` 和 `cwd`，其中 `session_id` 可用于 `thread/resume`。
2. Desktop 创建的会话可从微信进入；微信回合完成后，Desktop 同一 `thread_id` 显示新增消息与结果。
3. 微信主会话、`/new` 创建的项目会话和无项目会话均在 Desktop 可见；模型与 reasoning effort 使用当时 Codex 运行时默认配置，权限使用创建瞬间 Desktop 当前选择对应的三字段。
4. 同一会话消息严格串行，不同会话最多并行 3 个；重复 iLink 入站消息只执行一次。
5. 绑定在 30 分钟无活动后退出，`/exit`、项目切换和 `/new` 不丢弃已排队消息。
6. 锁屏或 5 分钟空闲后，Desktop 后台任务完成会把最后问题摘要与最终回答推送微信；完成时暂时在场但之后无新输入的通知会延迟到离开后发送，出现新输入则取消。Codex 已安排任务不受在场状态抑制，终态核验后立即进入可靠 Outbox。
7. 活动任务期间系统不睡眠，结束后恢复电源策略。
8. Bridge App Server 审批和满足在线条件的 Desktop `user` 审批可通过 `y`、`n` 逐条处理；`ya`、`na` 必须在展示快照后使用唯一确认码确认，且只处理该快照中的请求。初始通知网络失败可重试，60 秒和 5 分钟未响应各提醒一次，30 分钟后自动拒绝，Bridge 关闭后的失效通知可从 Outbox 恢复；`auto_review` 不重复通知微信。
9. Bridge/Windows 重启后恢复游标、绑定、文本/附件队列、待复查 Desktop 通知和 Outbox；中断回合不重复执行。
10. iLink 断网恢复后游标续传；无法主动通知时，下次用户消息补发未读摘要；发送不确定时允许带相同事件标识的重复通知。
11. Desktop 关闭时 Bridge 仍能处理微信；Desktop 重新打开后看到同一会话历史。
12. Token、消息正文、二维码、Transcript、媒体 CDN URL 和 AES 密钥不出现在日志；SQLite 不含媒体二进制，正文成功后从 Bridge 状态库删除。
13. Desktop 与 Bridge 同时向同一会话发起回合时，原子租约必须只允许一方进入 Codex；失败方阻止或排队。已经提交但接受结果不明时进入状态未知。
14. Pipe 暂时不可用时 Hook 事件可从 Spool 恢复，Pipe 与 Spool 同时失败也不阻塞 Desktop。
15. 独立 App Server 无法加载的 Desktop 专属能力会明确报错，不改变会话权限或悄悄改用高权限替代方案；`perm` 只读取当前任务实际权限，`perm<n>` 与自然语言权限修改请求也不触发 `permissionProfile/list` 或带权限字段的 `thread/settings/update`。Bridge 重启不回灌旧权限记录，权限查询失败也不阻塞普通消息。
16. 非绑定用户和群消息的文本与媒体都不会下载或触发 Codex 执行；控制者的未知媒体类型会收到明确不支持提示。
17. 单个较新通知回复窗口内的文本会继续正确来源会话；多个待处理窗口并存时不会静默选错会话，通知后明确选择的较新绑定仍优先。
18. `/p` 与 Desktop 已保存项目集合及顺序一致，只显示名称；未保存的历史任务目录和完整项目路径不会出现在回复中。
19. 控制者单聊图片经 HTTPS 微信 CDN 下载、必要时 AES-128-ECB 解密并作为 `localImage` 提交；同一消息在可下载媒体中按官方优先级只选择一个主媒体，引用媒体仅在主消息没有可下载媒体时回退；明文或解密后的单文件超过 100 MiB 时拒绝且不留下部分文件。
20. 文件和视频经持久化队列恢复后仍以 `mention(name, path)` 和明确的本机路径上下文提交；不把 `mention` 宣传为通用附件上传，也不为读取附件提升目标会话权限；能否读取及失败表现以 Codex 实际结果为准。
21. 有 `voice_item.text` 的语音只提交转写文本，引用语音已有的转写不会丢失；无转写语音明确拒绝，不把 SILK → WAV 描述为语音识别。
22. 媒体下载、HTTP、超时、大小、URL、解密和落盘失败都产生明确脱敏微信回复，不提交空回合；错误与日志不泄露 CDN query 或密钥。
23. 版本化媒体 payload 能跨 `inbound_messages`、`queued_turns`、`dispatch_intents` 和进程重启恢复；媒体文件保留到回合终态或未知提交完成对账，孤儿目录可安全清理。
24. iLink 新建任务可用 `send_file(path)` 显式发送当前 thread canonical `cwd` 内的图片、视频或普通文件；登记后只发送私有不可变快照。Markdown 本地链接、普通路径、URL、cwd 外文件以及链接/硬链接均不会触发附件外发；无法补装工具的旧任务必须新建 iLink 任务后再发送。
25. 版本、Git 标签与发布通道严格对应：预发布版本只进入 GitHub Pre-release 和 npm `next`；稳定版本进入正式 GitHub Release 和 npm `latest`，两个通道均要求散列与构建来源证明。无签名须明确披露，无效签名必须阻止发布。

## 17. 开发门禁

当前门禁状态如下；已实现项仍需完成相应实机验收：

1. **已通过**：Desktop 本地插件 Hook 探针。内部 ID `codex-ilink-probe`（显示名 `Codex iLink Guard`）的四项 Hook 均已人工信任；新版生产 Hook 已在 Desktop 既有任务的继续回合中捕获 `SessionStart`、`UserPromptSubmit`、`Stop`，三者的 `session_id`、`turn_id` 与 `cwd` 对应正确；运行中精确租约、Stop 后释放和缺 Stop 跨 Bridge 重启保留也已实机验证。
2. **已通过**：Hook `session_id` → App Server `thread/resume` 探针；PATH CLI `0.144.4` 与 Desktop 内置 Codex `0.144.2` 均能在不覆盖配置的情况下恢复。
3. **历史失败，已替换方案**：两个独立 App Server 会同时接受同一 `thread_id` 的回合，且真实历史发生错组；`idle + Busy` 方案已废弃。
4. **已实现，待最终实机验收**：原子 SQLite 租约与 `UserPromptSubmit continue:false` 仲裁门禁已接入；仍需确认 Desktop 与 Bridge 同时抢占时恰有一方进入 Codex，并分别覆盖 Desktop 与 Bridge 胜出。
5. **待外部实机验收**：既有会话配置继承、新会话即时跟随 Desktop 权限选择和 Desktop 专属能力差异探针。
6. **已实现，待长期实机验收**：Named Pipe、Spool、来源标记与单实例 Bridge。
7. **已实现**：SQLite 队列、去重、Dispatch Intent、Outbox、最多 3 个并行微信回合，以及最终回复最多 3 条、每条 2000 UTF-8 字节的边界。
8. **已实现，待长期实机验收**：Presence、无新输入的延迟离开通知、已安排任务不受 Presence 抑制的终态通知、最后一轮摘要与最终回答、通知送达后 30 分钟回复路由与活动任务电源保持。
9. **已实现，待真实微信验收**：Bridge App Server 审批往返、通知退避重试、60 秒/5 分钟提醒、30 分钟过期及审批中重启失效处理。
10. **文本闭环与计划通知服务端确认已通过，其他路径待真实微信验收**：已完成真实 iLink 扫码绑定、文本收发及已安排任务通知到 iLink `confirmed`；固定 `client_id` 跨普通重试和重启复用的服务端幂等表现，以及主动通知的微信客户端目视、失败/中断矩阵和长期稳定性仍待验证并记录。
11. **已实现，待真实微信验收**：入站图片 `localImage`、文件/视频 `mention`、语音转写文本、100 MiB 限制、受信 CDN、AES 解密、版本化队列恢复和明确媒体错误。
12. **待外部实机与凭证**：完整 Desktop → 微信主动通知 → 同会话回复 → Desktop 可见的端到端验收。
13. **正式发布阻断项**：Windows 10/11 x64、真实微信、共享会话抢占、固定 `client_id`、媒体、审批、主动通知和完整 E2E 必须在 [`docs/release-acceptance.md`](./docs/release-acceptance.md) 逐项签字；完成前只能发布明确标记的预览版，不能发布到 `latest`。
