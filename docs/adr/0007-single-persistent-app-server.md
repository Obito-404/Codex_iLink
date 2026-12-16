# Bridge 维护单个常驻 App Server

Bridge 维护一个常驻 Codex App Server 子进程，负责 Bridge 直接发起的微信回合。该进程提供连续的生命周期与审批事件，崩溃后由 Bridge 重启并通过公开接口对账。当目标会话已有写入者时，Bridge 可以通过 [Codex 的消息队列](./0011-shared-turns-require-an-atomic-lease.md#电脑继续执行微信发来的下一句) 把输入交给原会话。
