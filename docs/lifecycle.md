# 生命周期矩阵

本文档描述房间、成员与插件自身在**创建 / 删除 / 移除成员 / 断开成员 / 禁用插件 / 卸载插件 / 宿主重启**时，对以下资源的影响：ACP 进程（含临时会话 record）、DSH 成员会话、正在运行的轮次与排队、pending 审批、worktree、事件监听。

> 实现位置（源码核对基准，2026-12-28）：`lib/runtime.js` 的 `HubRuntime.close()`、`releaseRoom()`、`releaseMember()`；`lib/acp.js` 的 `AcpManager.close()`、`releaseRoom()`、`releaseMember()`、`reconcileStartup()`；`lib/store.js` 的 `deleteRoom()`、`removeMember()`、`disconnectMember()`、启动对账；`index.js` 用 `ctx.effect` 注册关闭钩子（`runtime.close()` + `store.close()`）。
>
> 标注「**已知限制/设计接受**」的条目是 v1 当前实现行为，不是缺陷修复项；其余按代码实际行为描述。

## 一、矩阵

| 触发事件 | ACP 进程（含临时会话 record） | DSH 成员 | running 轮次 / queued 队列 | pending 审批 | worktree | 事件监听 |
| --- | --- | --- | --- | --- | --- | --- |
| **创建房间** | 无进程（成员添加后首次发言才启动） | 无会话 | 无 | 无（`riskConfirmations` 初始化为 `{ acp: [], acpFull: [], parallel: false }`） | 无 | 不变 |
| **删除房间** | 该房间全部 ACP 记录终止（`acp.releaseRoom`），含临时会话 record | 该房间全部 DSH 成员 handle 释放；成员隐藏会话**归档** | 先阻塞新轮次（`blockTurnMembers`）；`runtime.releaseRoom` 取消运行中轮次并等待退出（上限 15 秒，超时告警后继续）；删除流程中 `cancelTurnsInternal` 取消剩余未完成轮次并写盘（只读房间跳过写盘，逐 turn 处理，写失败仅告警） | 内存中 pending 以 `cancelled` 结束；随房间数据一起删除 | **不自动删除**；删除前 UI 在确认框中基于轮次 `worktrees` 展示人工清理项，房间目录删除后记录随之移除；不级联删除 worktree/分支 | 先 `notifyRuntime('roomDeleted')` 释放运行时房间（不唤醒其他房间）；删除完成后 `notifyRuntimeKickAll()` 唤醒其他房间重评估队列；监听本体不变 |
| **移除成员** | 该成员全部 ACP 记录（含临时 record）终止（`acp.releaseMember`） | 取消未完成/排队轮次后释放 handle，并**归档**该成员的 DSH 隐藏会话 | 取消该成员未完成/排队轮次（error「成员已移除」）；等待该成员 runTurn/waitForPromise 退出（默认最长 15 秒，超时告警后继续释放） | 该成员 pending 审批置 `cancelled` | 不自动删（遗留列人工清理项） | 不变 |
| **断开成员** | 该成员全部 ACP 记录（含临时 record）终止；成员置 `offline`，**下次发言从房间历史重建上下文** | 释放 handle，**保留隐藏会话**（不归档），下次发言 `resume`；成员置 `idle` | 取消该成员未完成/排队轮次（error「成员已断开」） | 该成员 pending 审批置 `cancelled` | 不自动删（遗留列人工清理项） | 不变 |
| **禁用插件**（宿主卸载插件） | `runtime.close()` → `acp.close()`：全部房间 ACP 记录与临时 record 终止；临时 record 从房间跟踪中移除 | 全部 handle `dispose()`（会话**不归档**，保留） | 全部 running 轮次 `cancel('运行环境关闭')` 并等待最多 15 秒（固定上限 15000ms，非 Config 字段，超时告警后继续）；下次启动时未完成轮次置 `failed`（「重启中断」） | 内存中 pending 审批 resolve `cancelled`（不自动放行）；可写房间同步落盘为 `cancelled`（`decidedBy: cancel`），只读/锁定/工作区不可用等不可写房间仅内存取消、磁盘记录保留（下次启动按遗留 pending 置 `expired`）；仅未走 close 的可写房间遗留 pending 下次启动置 `expired`；close 后新到的审批请求直接 fail-closed 返回 `cancelled`（含 close 后进入 `waitForApproval` 的请求），其 store 落盘异步发起并由 `close()` 等待关闭期间发起的任务完成（`approvalCancelTasks`）；`createApproval` 后检测到 close 也会尽力落盘 `cancelled` | **显式 exit** 当前挂载的 DSH worktree（`worktreeService.exit`，不删除 worktree 目录/分支；exit 失败或遗留 worktree 下次启动标记 `left` 并告警） | `disposers` 执行：移除 `approval/request` 与 `session/event` 监听；停止 reconcile 定时器 |
| **卸载插件** | 同「禁用」的 dispose 路径；插件代码从 profile 移除，不再注册路由（`cordis.patch.yml` 残留条目被忽略，路由 404） | 同「禁用」；隐藏会话保留在 `$DSH_HOME/sessions` | 同「禁用」 | 同「禁用」 | 同「禁用」 | 同「禁用」；插件数据目录（含房间数据）**保留** |
| **宿主重启（正常退出）** | 宿主执行插件 dispose → 同「禁用」；正常退出应释放 `hub.lock` | 同「禁用」 | 同「禁用」；下次启动对账把未完成轮次置 `failed`（「重启中断」） | 内存审批 `cancelled`；可写房间落盘为 `cancelled`（不可写房间仅内存，遗留 pending 下次启动加载时置 `expired`，`decidedBy: system`） | 同「禁用」 | 下次启动 `runtime.init()` 重新注册监听 |
| **宿主重启（崩溃 / `kill -9`）** | **不会调用 dispose**：ACP 子进程可能残留为孤儿；启动时 `acp.reconcileStartup()` 用 `/proc/<pid>/stat` 的 `starttime` 核验 `members[].session.pid` 与 `temporaryAcpRecords`，**只告警不自动 kill**，并给出人工清理命令；临时 record 告警后从房间跟踪中移除 | 无 dispose；启动后成员状态复位（DSH → `idle`），下次发言按会话 `resume`（会话存在时） | 启动对账：`queued`/`running` → `failed`（error「重启中断」），清空 `activeTurnId` | 启动对账：所有 pending → `expired`（不自动放行） | 轮次中 `status: 'created'` 的 worktree → `left` 并告警「worktree left by interrupted run ... manual cleanup required」 | 启动时重新注册监听、重启 reconcile 定时器 |

> 补充：宿主 `worktree` 服务在**成员会话归档**时按默认策略回收其创建的干净且未被引用的 worktree（分支保留）；ACP worktree 在失败/取消时由 Host 清理。其余失败/取消/重启遗留与删除房间/工作区时的 worktree 由插件启动时重算并列人工清理项，**不自动删除**（受控清理归 v1.1）。

## 二、与删除 / 移除 / 断开共用的 lifecycle

删除房间、移除成员、断开成员与插件关闭/卸载共用同一套释放路径，保证行为一致：

1. `store.deleteRoom(roomId)`：先 `blockTurnMembers(roomId, '*')` 阻塞新轮次（只阻塞新轮次入口，不取消运行中轮次），写 `.deleting-room.json` 标记；仅当 `state.room.createdRequestId` 为非空字符串时写 created-requests 墓碑；marker 或墓碑写失败会 `unblockTurnMembers`、尽力 unlink marker 并抛错，不进入释放。随后收集该房间成员会话列表并调用 `runtime.releaseRoom(roomId, memberSessions)` 完成释放（异常仅记 warn 后继续删除；内部取消运行中轮次并等待退出（默认 15 秒上限）、pending 审批置 `cancelled`、`acp.releaseRoom` 终止该房间 ACP 记录（含临时 record）、释放 DSH handle 并归档隐藏会话）；随后在删除流程中 `cancelTurnsInternal` 取消剩余未完成轮次并写盘（只读房间跳过写盘，逐 turn 处理，写失败仅 warn）、从 `rooms.json` 索引移除房间、删除房间目录、在 `homeScope === 'room'` 时删除 `homes/rooms/<roomId>`（工作区级家目录保留）、通知运行时 `roomDeleted`（仅释放运行时房间，不唤醒其他房间），最后 `notifyRuntimeKickAll()` 唤醒其他房间重评估队列。
2. `store.removeMember(roomId, memberId)`：取消该成员未完成/排队轮次、该成员 pending 审批置 `cancelled`，删除成员记录与成员配置，`notifyRuntime('memberRemoved', …)` → `runtime.releaseMember({ archive: true })`：`abortMember` → 等待该成员 runTurn/lane（默认 15 秒上限）→ `acp.releaseMember` → 释放 DSH handle → 归档 DSH 隐藏会话。家目录不自动删（`homeScope` 提示手动），外部 CLI 数据不动。
3. `store.disconnectMember(roomId, memberId)`：取消该成员未完成/排队轮次、pending 审批置 `cancelled`，DSH 会话保留（`session` 字段保留，不归档），ACP 成员 session 置 `null`；`notifyRuntime('memberDisconnected', { archive: false })` → `runtime.releaseMember({ archive: false })`。成员记录、家目录、会话、历史消息全部保留。
4. `runtime.close()`（禁用/卸载/宿主正常退出）：`closed = true` → 清 reconcile 定时器 → 执行并清空 `disposers`（移除 `approval/request`、`session/event` 监听）→ 对所有 running 轮次 `entry.cancel('运行环境关闭')` → 对每个未结束的审批 `resolve('cancelled')` 并 `await store.cancelApproval(...)`（可写房间落盘 `cancelled`；只读/锁定/工作区不可用房间由 `runtimeWriteGate` 降级为仅内存，磁盘记录保留并在下次启动置 `expired`）→ 等待 running 轮次退出（每个 `entry.done` 经 `waitForPromise` 等待，单个上限为固定 15 秒 `RELEASE_WAIT_MS = 15000`，非 Config 字段，超时告警后继续）→ 显式 exit 当前挂载的 DSH worktree（`worktreeService.exit`，不删除 worktree 目录/分支；逐 agent 经 `waitForPromise` 等待，单个 15 秒上限，超时告警后继续；exit 失败只告警）→ `await acp.close()`（全部 records 与 temporaryRecords `terminateRecord`）→ 对每个 handle 执行 `dispose()` 与 disposers。之后 `index.js` 的关闭钩子再 `store.close()`。

> **关闭流程的已知限制**：`runtime.close()` 会取消 running 轮次并等待退出（每个轮次 `waitForPromise` 上限 15 秒、固定 `RELEASE_WAIT_MS = 15000`，非 Config 字段，超时告警后继续释放）；显式 `worktreeService.exit(agent)` 只把会话工作目录移出 worktree（**不删除 worktree 目录或分支**，正常行为见上；每个 agent 的 exit 同样经 `waitForPromise` 等待，单个 15 秒上限）。因此：
> - 禁用/卸载时若成员在 15 秒内未结束，关闭会告警后继续释放；进程退出/下次启动时按启动对账把未完成轮次置 `failed`，遗留 worktree 置 `left`；
> - `exit` 失败（例如 worktree 服务不可用）或 exit 超时只记录告警，不阻止关闭（超时告警不输出 failed）；遗留 worktree 仍由启动对账标 `left` 并需人工清理；
> - 关闭期间新到的审批请求直接 fail-closed 返回 `cancelled`；其 store 落盘异步发起，`close()` 会等待关闭期间登记的任务完成（`approvalCancelTasks`），close 结束后新到的请求无法再追踪；
> - DSH 成员会话被归档后，宿主 worktree 服务会按默认策略回收干净未引用 worktree（见上）；其余遗留需要人工清理；
> - ACP 子进程的终止是显式的（`acp.close()`），但宿主被强杀时不经过 dispose，孤儿进程只在下次启动告警，需人工按告警命令处理。

## 三、停 ACP（含临时会话）、exit worktree、清 pending 的步骤

### 3.1 禁用插件前（推荐顺序）

1. **停止轮次与排队**：在 Agent Hub UI 对运行中轮次点「停止」，对排队中的轮次取消排队；或调用 `POST /agent-hub/api/rooms/:roomId/stop`（需要 owner 认证；请求体必须带 `requestId`（或 `Idempotency-Key` 头），同键重试复用同值）。
2. **断开外部成员**（可选但推荐）：成员卡点「断开」→ 取消该成员未完成/排队轮次并等待其 `runTurn`/`waitForPromise`，终止该成员 ACP 记录（含临时会话 record），pending 审批置 `cancelled`；DSH 成员隐藏会话保留（下次 `resume`）。此步让 ACP 进程有明确的终止点，而不是只依赖 `close()` 的取消竞态。
3. **等 parallel 成员结束**：确认轮次已是 `done` / `failed` / `cancelled`，让 `runMemberStep` 的 `finally` 执行 DSH worktree `exit`（`close()` 也会显式 exit 当前挂载的 worktree）；失败/取消遗留的 worktree 会在删除房间或启动对账时列为人工清理项。
4. 在 DSH 插件页**禁用插件**（或执行卸载流程），按需重启 DSH，使 dispose 路径执行。
5. 打开 Agent Hub 面板或查看 `GET /agent-hub/api/bootstrap` 的 `startupWarnings`，按告警处理遗留项（见 3.3）。

### 3.2 卸载插件

卸载流程见 [卸载步骤](uninstall.md)。卸载时插件的 dispose 与「禁用」相同：全部 ACP 记录与临时 record 终止、DSH handle dispose、监听移除；**数据目录与 `$DSH_HOME/storages/workspace.json` 保留**。

### 3.3 宿主重启 / 异常退出后的清理

正常退出：宿主会执行插件 dispose（同「禁用」）；`hub.lock` 正常退出时释放。

异常退出（崩溃 / `kill -9`）：dispose 未执行，按启动告警人工处理：

1. **遗留 ACP 进程**：启动时 `acp.reconcileStartup()` 对 `rooms` 中 `members[].session.pid` 与 `room.temporaryAcpRecords` 逐条用 `/proc/<pid>/stat` 核验启动时间，输出中文告警并给出清理命令。按告警中的 PID / 进程组执行：
   - `kill -TERM -<pgrp>`（进程组）或 `kill -TERM <pid>`；
   - 不要盲目 `pkill kimi` / `pkill qodercn`，避免杀到其他终端中的同名进程；
   - 启动时不会自动 kill（**已知限制/设计接受**：v1 仅告警，不自动向外部 CLI 进程发信号）；已告警的临时 record 会从房间跟踪中移除，成员 `session.pid` 记录保留（下次使用重建）。
2. **遗留 worktree**：启动对账把上次轮次里 `status: 'created'` 的 worktree 记为 `left` 并告警。人工确认后执行：
   - `git worktree list` 找到路径；
   - `git worktree remove --force -- <path>`；
   - `git branch -D -- <branch>`（分支名 `agent-hub/<roomId>/<memberId>-<turnSeq>`）。
   - v1 不自动删 worktree/分支（**已知限制/设计接受**）。
3. **pending 审批**：启动加载时遗留的 pending 置 `expired`（`decidedBy: system`；正常关闭已落盘 `cancelled` 的保持 `cancelled`），**不自动放行**，无需手动清理；如需要清理只能通过删除房间（随房间数据一起删除）或在运行中等待超时（默认 5 分钟，`approvalTimeoutMs`）。
4. **pending 队列（queued 轮次）**：重启后不会恢复，启动对账直接置 `failed`（「重启中断」）；无需清理。运行中可用「停止」或取消排队；队列本身无独立持久文件。
5. **未完成轮次**：`failed`（error「重启中断」），如实展示，v1 不自动重放。
6. 成员状态：ACP 成员启动后为 `offline`（下次发言重新启动并重建上下文），DSH 成员为 `idle`（下次发言按存在的隐藏会话 `resume`）。

### 3.4 事件监听

- 监听由 `runtime.listen()` 注册：`ctx.on('approval/request', …)`（`prepend`，用于接管成员审批请求）与 `ctx.on('session/event', …)`（用于推送运行时事件与清理）。
- 移除由 `runtime.close()` 执行 `disposers`，覆盖禁用、卸载、宿主正常退出。
- 启动/重新启用时 `runtime.init()` 重新注册；宿主侧会话/审批事件由 DSH Cordis 事件总线传递，不依赖插件持久状态。
- `reconcileTimer` 由 `close()` 清除；`init()` 启动，按 `reconcileIntervalMs` Config（默认 15000 毫秒）周期调用 `refreshStaleUnfinished()`（工作区失效时释放该房间成员句柄）并调度各房间的 reconcile。全房空闲且无待处理任务时只跳过每房 turn reconcile 调度，仍执行工作区失效探测与 idle handle 释放（清理任务照常重试，详见 README「配置」）。

## 四、`deleting-room` 中途失败与孤儿目录

- 删除房间先在房间目录写 `.deleting-room.json` 标记并在 `rooms.json` 中移除索引；若删除目录失败，索引已移除但目录保留，`.deleting-room.json` 标记存在。
- 若 `runtime.releaseRoom` 已释放/归档了运行时状态，随后写 `rooms.json` 索引失败，删除流程会尽力 unlink marker 并抛错：房间仍留在索引中、下次可恢复，但运行时已释放（半释放态；重启或后续重试可重建运行时状态）。
- 下次启动时：未索引但带 `.deleting-room.json` 标记的房间目录会被清理（只读模式下跳过）；无索引但 `room.json` 有效的目录会被恢复；无效目录移入 `rooms/.orphan/`。
- `rooms/.orphan/` 为隔离区，不会被自动删除；超过软上限 20 个目录时启动告警（`startupWarnings`），可在确认无用后人工清理。
