# 术语表

本文档解释 Agent Hub（`dsh-plugin-agent-hub`）与 DSH 中常用术语。README 中出现的每个词都可在此查询。

## 角色与实体

| 术语 | 英文 / 标识 | 含义 |
| --- | --- | --- |
| 工作区 | Workspace | DSH 的工作区（项目）；房间的归属范围与成员执行时的 cwd。插件的房间通过 `workspaceId` 绑定到 DSH 工作区注册表（`$DSH_HOME/storages/workspace.json`）。 |
| 房间 | Room | 工作区下的一个协作房间，不隶属任何会话；同名工作区下可有多个房间。房间有自己的消息、成员、轮次、审批、移交记录和 settings（`homeScope`、`historyWindow`）。 |
| 成员 | Member | 房间里的参与者，有两种类型：`dsh`（DSH 内置 agent）与 `acp`（外部 ACP CLI agent，如 MiniMax Code、ZCode、Qoder、TRAE CLI、Doubao CLI 等）。同一类型可有多个实例。 |
| 成员定义 | Definition | 全局成员模板（`<dataDir>/definitions.json`），声明 `type`、`command`、`args`、`models`、`supportedTiers` 等；房间成员从定义创建。面板可查看定义、probe 可用性，并扫描/导入本机 ACP Agent 为新定义，或通过「新增自定义 ACP」经真实握手验证后新增定义（均不覆盖已有 id）；编辑/删除仍由管理员停机编辑 `definitions.json`、重启生效。 |
| 成员模型与推理强度 | `member.model` | 成员级模型选择：`{ id, provider?, effort? }`。DSH 成员从实时模型目录选择并校验 provider/effort；ACP 成员未使用会话配置项时回退定义 `models` 静态列表（按该模型 `args` 传参），不接受 `model.effort`，推理强度仅通过 ACP 会话配置项设置。置为 `null` 表示使用默认模型。 |
| ACP 会话选项 | `member.acpConfig` | ACP 成员从 `session/new` 的 `configOptions` 探测出的 select/boolean 选项（如 `model`、`thought_level`），保存为键值 map（最多 64 项，值为字符串或布尔）；启动/恢复会话时通过 `session/set_config_option` 应用。 |
| ACP Agent 发现/导入 | discovery / import | 扫描已知 ACP Agent 目录（27 个，包含国内的 MiniMax Code、ZCode、Qoder、TRAE CLI、Doubao CLI、Kimi Code 等；POSIX 上合并进程 PATH 与登录 shell PATH；Windows 按 `PATHEXT` 解析），并用真实 ACP `initialize` 握手验证候选；仅在 DSH 设置 → Agent Hub 中显式导入为新定义（追加、不覆盖已有 id），导入会更新 `definitions.json` 与 SHA-256 基线。`POST /agent-hub/api/acp-agents/discover`、`/import`；`POST /agent-hub/api/definitions` 用于新增自定义 ACP 定义。 |
| 人格 | Persona | 定义中的 `role` / `persona` 文本，用于描述成员在房间中的角色与说话方式；与成员家目录（SOUL/AGENTS/MEMORY）共同构成成员上下文。 |
| 成员家目录 | Home | 成员级人格/记忆文件目录（`SOUL.md`、`AGENTS.md`、`MEMORY.md` 等）。v1 不在面板内编辑，只显示路径，用户手动编辑文件，下一轮生效。 |
| 家目录作用域 | `homeScope` | 房间 settings 之一：`project`（默认，工作区级共享路径）或 `room`（房间级）。路径位于 `dataDir/homes/` 下（`projects/<workspaceId>/home/<memberId>` 或 `rooms/<roomId>/home/<memberId>`）。 |
| 成员状态 | `idle` / `thinking` / `running-tool` / `waiting-approval` / `offline` / `error` | 成员当前状态；`offline` 表示 ACP 进程未运行或不可用；重启后 ACP 复位为 `offline`、DSH 复位为 `idle`。 |

## 执行与调度

| 术语 | 英文 / 标识 | 含义 |
| --- | --- | --- |
| 轮次 | Turn | 一次「执行」请求：指定任务文本与目标成员，按成员分别执行并汇报结果。记录在 `rooms/<roomId>/turns.jsonl`，状态为 `queued` / `running` / `done` / `failed` / `cancelled`。失败/取消轮可在历史里重试，新轮记录 `retryOf` 指向源轮；源轮重试成功后原失败轮默认折叠并标注「已重试成功」（历史保留）。 |
| 串行 | `serial` | 默认执行模式：执行成员按顺序执行；受串行锁约束。 |
| 并行 | `parallel` | 执行模式：每个执行成员在独立 git worktree 中执行。需要房间风险确认（`riskConfirmations.parallel`）且工作区是 git 仓库；DSH 成员的并行还要求宿主提供 worktree 服务（可选 `@deepseek-ai/dsh-experimental-forge-bundle`）。结果不自动合并，只在轮次汇总给出分支与 `git diff --stat` 摘要。 |
| 串行锁 | Serial lock | 限制同一时间只有一个轮次执行的锁；作用域由 Config `lockScope` 决定：`workspace`（默认，同一工作区所有房间共用）或 `room`（按房间）。 |
| worktree | — | 并行执行时成员使用的独立 git 检出；名称与分支名统一为 `agent-hub/<roomId>/<memberId>-<turnSeq>`，默认落在 `<checkout root>/.agents/worktrees`（当前检出目录，不是工作区子目录）。 |
| 排队 | `queued` | 轮次正在等待串行锁或前序轮次。UI 显示等待原因 `waitingOn` 与位置 `position`，可取消排队；`stop` 对 queued 生效。 |
| 任务文本 | `taskText` / `taskSource` | 执行前展示的最近用户消息文本及其来源；执行时修改任务文本会作为新的用户消息发送。 |
| 停止 | `stop` / 取消 | 取消运行中或排队中的轮次；取消后如实呈现状态，不伪造结论。API `POST /api/rooms/:roomId/stop` 的请求体必须带 `requestId`（或 `Idempotency-Key` 头，幂等键）。 |

## 权限与审批

| 术语 | 英文 / 标识 | 含义 |
| --- | --- | --- |
| 权限三档 | `follow` / `ask` / `full` | 每个成员独立的权限档，中文为「跟随」「询问」「完全」（与客户端 UI 标签一致）。具体行为因成员类型（DSH / ACP）而异，详见 README「安全须知」。 |
| 权限请求 / 审批 | Approval | 成员请求执行需要审批的操作时生成的待决项，存于房间的 `approvals.json`。状态：`pending` / `allowed` / `rejected` / `cancelled` / `expired` / `unavailable`。审批等待默认 5 分钟（`approvalTimeoutMs`），超时按 fail-closed 处理。 |
| 风险确认 | `riskConfirmations` | 房间级确认状态：`{ acp: definitionId[], acpFull: definitionId[], parallel: boolean }`。首次启用某个 ACP 定义、ACP 成员权限档新增为 `full` 或首次切到 `full`、首次切到 `parallel` 前需确认（acp 与 acp-full 按 definitionId 独立确认）；通过 `POST /agent-hub/api/rooms/:roomId/risk-confirmations` 记录，不能通过房间 `PATCH` 修改。缓存于房间数据，切回 `serial` 会清 `parallel` 确认。 |
| 审批防自动放行 | fail-closed | 超时、不可用、无可接受的 allow 选项等情况一律拒绝/取消，不自动允许。ACP `full` 档优先 `allow_always`，否则 `allow_once`，并传 CLI 完全权限参数；DSH `full` 档使用 `approval: never`（需审批的操作自动拒绝）。 |

## 交接与消息

| 术语 | 英文 / 标识 | 含义 |
| --- | --- | --- |
| 移交 | handoff | 把整理好的结论注入目标会话：只向目标会话**追加一条 user 消息**，**不自动分派、不接力、不触发 team 执行**。目标仅限同一工作区、未归档、非 subagent/side 的会话。消息 source kind 优先 `agent-hub-handoff`，不可用时回退 `user` 并加标记。 |
| 移交目标 | handoff target | 已有会话或新建会话；选择已有会话时需确认目标实际 agent preset（`acknowledgedAgentPreset`）与展示值一致，否则返回 409 `PRESET_CONFIRM_REQUIRED`。已归档目标需先在 DSH 取消归档。 |
| minimal 墓碑 | minimal tombstone | handoff 记录正文被裁剪（超过保留期/条数）后只保留幂等元数据（最多 100 条）：重放该 requestId 返回 `replayed` 且 `minimal: true`、`body` 为空；非 minimal 墓碑按原记录重放。过期/淘汰后同 requestId 不再有 409 冲突保护。 |
| `@成员` | mention | 发消息时用 `@成员` 指定发言者；不 `@` 时按成员列表顺序全员发言。 |

## 数据与完整性

| 术语 | 英文 / 标识 | 含义 |
| --- | --- | --- |
| 成员可用性探测 | probe | 以最小环境运行外部 CLI（如 `--version`）检查可执行性与认证提示，不验证真实登录态、不发起 ACP `session/new`。结果只用于提示，日志在 `logs/probe-<definitionId>.log`。 |
| 基线 | `definitions.sha256` | `definitions.json` 的 SHA-256 基线（含 `algorithm`、`hash`、`recordedAt`、`schemaVersion`，0600 原子写）。首次启动无基线时写入；停机编辑后重启即确认并更新基线。 |
| 完整性暂停 | `DEFINITIONS_UNCONFIRMED` | 运行中 `definitions.json` 变化，或基线/定义损坏时为 fail-closed：UI 告警并暂停自动/手动 probe 与 ACP spawn（已有进程不立即终止）；修复回原内容/恢复基线后重新读取即恢复（无需重启），保持新内容需重启确认并更新基线（仅 `changed` 停机编辑场景）；基线缺失（非首次启动）或损坏不自动写基线。详见 `GET /agent-hub/api/definitions` 的 `integrity.status`（`ok` / `changed` / `unconfirmed` / `corrupt` / `first-load`）。 |
| 临时 ACP / 临时会话 record | `temporaryAcpRecords` | 成员主 ACP 记录无法复用（如会话/模式不匹配）时启动的独立 ACP 会话记录，保存在房间数据中（最多保留 64 条）。随插件关闭、成员断开/移除、房间删除一并终止并从房间记录移除。 |
| 数据目录 | `dataDir` | 插件数据根目录，默认 `$DSH_HOME/data/agent-hub`（未设 `DSH_HOME` 时为 `~/.dsh/data/agent-hub`）；可用 Config `dataDir` 覆盖。含 `definitions.json`、`rooms.json`、`rooms/`（含 `.orphan/` 隔离区）、`homes/`、`logs/`、`version.json`、`reconcile-state.json` 等。 |
| 单实例锁 | `hub.lock` | 位于数据目录的排他锁文件，记录 `{pid, starttime, bootId}` 与内部校验字段 `token`（不对外暴露）。同一数据目录只支持一个 DSH 实例；冲突时 `bootstrap` 返回 `locked: true` 与占锁信息，写路由返回 409 `LOCKED`，不自动强杀。正常退出释放；强杀后残留于下次启动被回收并告警。 |
| 启动对账 | startup reconciliation | 插件启动时对上次未完成数据的修复：遗留 pending 审批置 `expired`（正常关闭落盘 `cancelled` 的保持）、未完成轮次置 `failed`（「重启中断」）、`created` 状态 worktree 置 `left` 并告警、成员状态复位、遗留 ACP 进程只告警不自动 kill。告警持久化在 `reconcile-state.json`（最多 200 条，自动淘汰最早；告警需人工处理，入口见 `bootstrap.startupWarnings`）。归档/释放失败的任务持久化在该文件 `cleanupTasks` 中，由 `reconcileIntervalMs`（默认 15s）周期重试；全房空闲且无待处理任务时只跳过每房 turn reconcile 调度，仍执行工作区失效探测与 idle handle 释放（清理任务照常重试）。 |
| 工作区状态 | `workspaceState` | 房间对所属工作区可用性的判断：`ok`、`missing-dir`（工作区目录缺失）、`deleted`（工作区已删除）。后两者房间只读（`stale`），写路由返回 410；`missing-dir` 在目录恢复后经重检解除只读（同一 `workspaceId`，不是重绑）。 |
| 断开 / 移除 / 删除 | disconnect / remove / delete | 三个破坏性层级：**断开**只释放进程/会话（DSH 保留会话可 resume，ACP 下次从房间历史重建）；**移除**从房间移除成员并归档 DSH 隐藏会话；**删除**删除整个房间及其数据。各层级影响详见 [生命周期矩阵](lifecycle.md)。 |
