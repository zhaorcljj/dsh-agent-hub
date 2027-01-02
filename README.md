# DSH Agent Hub（工作区级多 Agent 协作插件）

> 支持范围：v1 支持 **Linux 与 Windows** 宿主；Linux + DSH Web/Desktop 已有验证记录，Windows 支持已实现并在 Win10 22H2 + DSH Desktop 0.4.1-alpha.1 实机验证主要功能通过（DSH/ACP 成员执行、取消、重试折叠、热更新、F5 刷新持久化；完整退出重启 Desktop、语言切换与空态未覆盖）；macOS 不支持。非 Linux/Windows 宿主不注册业务路由，只保留最小 `bootstrap` 路由返回 HTTP 501 `UNSUPPORTED_PLATFORM`。

DeepSeek Harness（DSH）插件，包名 `dsh-plugin-agent-hub`。以**工作区（项目，即 DSH 中的 Workspace）级**房间承载的多 Agent 协作：同一工作区可以有多个房间，房间不隶属会话；成员（DSH 内置 agent 或外部 ACP CLI agent，如 MiniMax Code / ZCode / Qoder / TRAE CLI / Doubao CLI）在工作区目录里讨论并执行；支持每个成员独立的权限三档、serial/parallel 执行、按工作区/房间隔离的人格与记忆；讨论结论 handoff 到已有/新建会话（仅限同一工作区、未归档、非 subagent/side 的会话），**只向目标会话追加一条 user 消息，不自动分派/接力/team 执行**。入口为侧栏一级「Agent Hub」图标 + 主区独立面板；定义管理位于 DSH 设置中的「Agent Hub」分区。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/install.md](docs/install.md) | 安装与启用分步说明（命令行 / 插件页 / Desktop 步骤（Linux 自构建 AppImage / Windows Desktop 已验证）、验证点、首次使用流程、界面检查点） |
| [docs/lifecycle.md](docs/lifecycle.md) | 生命周期矩阵：创建/删除/禁用/卸载/宿主重启对 ACP（含临时会话 record）、DSH 成员、running 轮次、pending 队列/审批、worktree、事件监听的影响；停 ACP/exit worktree/清 pending 步骤 |
| [docs/uninstall.md](docs/uninstall.md) | 卸载步骤：先停/清理再删数据；哪些会删、哪些保留 |
| [docs/backup-restore.md](docs/backup-restore.md) | 备份与恢复：插件数据目录、`$DSH_HOME/storages/workspace.json`、workspace/homeScope 家目录、恢复顺序与一致性注意 |
| [docs/glossary.md](docs/glossary.md) | 术语表（角色、房间、成员、定义、handoff、串行/并行、临时 ACP、pending 等） |
| [docs/README.md](docs/README.md) | 专题文档索引与状态标注 |

## 功能概览（v1：房间视图）

v1 交付房间视图；成员定义/权限/调度隔离/handoff/人格记忆按可复用模块组织，不承诺独立于房间的对外 API 或独立视图。

- 工作区级房间：一个工作区可以有多个房间，房间不隶属任何会话
- 成员：DSH 内置成员 + 外部 ACP 成员（MiniMax Code、ZCode、Qoder、TRAE CLI、Doubao CLI、Kimi Code 等），支持同类型多实例；成员模型与推理强度可选（DSH 内置成员使用 DSH 实时模型目录与推理强度；ACP 成员优先使用 ACP 会话配置项，未暴露时回退定义的静态模型列表）
- 每个成员独立的权限档：「跟随」/「询问」/「完全」（对应 `follow` / `ask` / `full`，与客户端 UI 标签一致；具体行为因成员类型而异，见「安全须知」）
- 执行模式：serial（默认，工作区级锁）/ parallel（每个执行成员独立 worktree；worktree 名与分支名统一为 `agent-hub/<roomId>/<memberId>-<turnSeq>`）；队列中的轮次显示等待原因（`waitingOn`）与位置（`position`），可取消排队
- 结论 handoff 到已有/新建会话（目标仅限同一工作区、未归档、非 subagent/side 的会话）：只向目标会话追加一条 user 消息，不自动分派/接力/team 执行
- 人格与记忆：全局模板复用，记忆/家目录按工作区或房间保存
- 成员级「断开」：手动释放外部 CLI 进程；DSH 成员保留会话，下次发言恢复；ACP 成员下次发言从房间历史重建上下文
- 失败、断开、超时如实呈现，不伪造结论
- v1 不做：定时触发、自动多轮、自动接力、DAG 编排、审批门（见「已知限制与设计接受」中的路线图说明）

## 能力与限制（摘要）

- **v1 是工作区级房间协作**：一个工作区多个房间；讨论 + 成员执行 + 手动 handoff；不自动接力、不自动生成结论。
- **外部 ACP 成员**：不受 DSH sandbox 约束、继承 `process.env`、以当前用户权限运行；凭据由各 CLI 自己管理，插件不保存也不做登录流程。
- **parallel 需要 git 工作区，且 DSH 成员需要宿主启用 worktree 服务**：DSH 0.3.0-rc.4 的发布 profile **默认未启用**该功能。请在 Web/Desktop 的**插件页面 → 官方**分组启用内置的「变更请求与工作树」组合包（`@deepseek-ai/dsh-experimental-forge-bundle`，它会挂载 `@deepseek-ai/dsh-experimental-worktree` 等服务），或在 profile 的 `cordis.patch.yml` 中自行 insert 相应插件。服务未启用或不可用时，DSH 成员的 parallel 会被拒绝并提示，请改用 serial；ACP 成员的 parallel 不受影响；serial 不需要 worktree。
- **串行锁默认工作区级**：一个工作区同一时刻只有一个成员在跑（`lockScope` 可改 `room`）。
- **删/禁用/卸载不会自动清理 worktree/分支**（插件不主动删除，只列人工清理项）；删除房间/移除成员/断开成员的后果见 [docs/uninstall.md](docs/uninstall.md) 与 [docs/lifecycle.md](docs/lifecycle.md)。
- **数据目录单实例**：同一 `dataDir` 只支持一个 DSH 实例（lockfile）；冲突时 `bootstrap` 200 且 `locked:true`、写路由 `LOCKED` 409，不自动强杀。
- **无加密、无自动备份**：数据与日志不加密；删除不可恢复。
- 完整限制见「已知限制与设计接受」。

## 术语表

角色、房间、成员、定义、handoff、串行/并行、临时 ACP、pending 等术语的完整定义见 [docs/glossary.md](docs/glossary.md)。常用速查：

| 术语 | 一句话 |
| --- | --- |
| 工作区（Workspace） | DSH 的项目/目录；Agent Hub 按工作区挂房间与数据 |
| 房间（room） | 工作区下的一个协作房间；不隶属任何会话 |
| 成员（member） | 房间里的一个 agent（DSH 内置或外部 ACP）；含权限档、模型、人格 |
| 定义（definition） | `definitions.json` 中的成员模板（`dsh`/`acp` 类型）；房间添加成员后成为成员 |
| 临时 ACP 会话（record） | 成员主 ACP 记录无法复用（如会话/模式不匹配）时启动的独立 ACP 会话记录，保存在房间数据（`room.temporaryAcpRecords`）中；随插件关闭、成员断开/移除、房间删除终止并从房间记录移除（详见生命周期矩阵） |
| 串行（serial）/ 并行（parallel） | 执行模式；serial 用工作区级/房间级锁，parallel 每成员独立 worktree |
| 轮次（turn） | 一次成员执行；状态含 `queued`/`running`/终态；队列显示 `waitingOn`/`position` |
| 审批（pending approval） | `ask`/`follow` 档下 ACP 权限请求等待 owner 决定；默认 5 分钟超时 fail-closed |
| handoff | 把讨论结论追加为一条 user 消息到同一工作区的目标会话；不自动分派/接力 |
| 断开 / 移除 / 删除 | 释放进程/会话 vs 从房间移除成员 vs 删除整个房间及其数据（不可恢复） |

## 安装与启用（快速版）

> 完整分步、验证点与界面检查点见 [docs/install.md](docs/install.md)。Web 与 Desktop（`desktop` profile）各自独立安装/启用/升级/卸载。

**前置**：Linux 或 Windows（win32）；Node `^24.22.3 || >=26.13.1`；DSH `>=0.3.0-rc.4 <0.5.0-0`（覆盖整个 0.4.x，含预发布版；不含 0.5）；外部成员（可选）按需安装对应 CLI/适配器到 `PATH`（POSIX 上同时支持登录 shell 的 PATH）并完成登录（ACP 目录、命令与登录方式见下文「ACP Agent 自动发现与导入」）。

1. 在目标 profile 上安装（未发布前用本地路径）：
   ```bash
   # 把 <本仓库绝对路径> 换成你机器上仓库/解包目录的绝对路径
   dsh plugin --profile web add "file:<本仓库绝对路径>"
   # 发布到 registry 后：dsh plugin --profile web add dsh-plugin-agent-hub
   ```
   或在 DSH Web 插件页（Plugins → Add plugin）选择本地目录安装。
2. 启动/重启 DSH Web；在插件页确认 `dsh-plugin-agent-hub` 已启用，侧栏出现「Agent Hub」。
3. （可选）在启动前编辑 `$DSH_HOME/profiles/web/cordis.patch.yml` 覆盖 Config（见「配置」）。
4. 验证：已登录 owner 请求 `GET /agent-hub/api/bootstrap` 返回 200；未登录由网关返回 401 纯文本 `unauthorized`；非 Linux/Windows 返回 501 `UNSUPPORTED_PLATFORM`。

Desktop（Linux：**已用自构建 0.3.0-rc.4 AppImage 验证通过（2026-12-28），正式构建/官方包复验前不宣称正式支持**；Windows：**已在 Win10 22H2 + DSH Desktop 0.4.1-alpha.1 实机验证主要功能通过**）：先打开一次 Desktop 初始化 `desktop` profile → **完全退出** Desktop → 用 Desktop 内置 `dsh` 执行 `dsh plugin --profile desktop add file:<绝对路径>` → 重开 Desktop 在插件页确认启用。不要运行 `dsh --profile desktop`（会被拒绝）；npm 安装的 `dsh` 不能管理 `desktop` profile。Windows Desktop 同样使用 Desktop 内置的 `dsh` 管理 `desktop` profile（PowerShell 中把 `<绝对路径>` 换成 `C:\...` 路径）。

## 配置

插件使用 DSH 的 Cordis Config（不是独立设置页面）。以下 6 个字段在插件 Config schema 中声明，**均为重启生效**（v1 无热更新）：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `dataDir` | string | `ctx.get('dshPath')('data','agent-hub')`（宿主提供该服务时）；否则回退到 `$DSH_HOME/data/agent-hub`，未设 `DSH_HOME` 时为 `~/.dsh/data/agent-hub`（如 0.4.0-rc.1 未提供 `dshPath`） | 插件数据目录；启动时解析，需可写 |
| `lockScope` | `'workspace' \| 'room'` | `'workspace'` | serial 执行锁的作用域 |
| `turnTimeoutMs` | number（毫秒，正整数，≤ 2147483647） | `600000`（10 分钟） | 成员执行步骤超时（仅 DSH/ACP 的 prompt 执行等待，不覆盖审批等待）；由 Hub 自己计时（不依赖宿主超时） |
| `approvalTimeoutMs` | number（毫秒，正整数，≤ 2147483647） | `300000`（5 分钟） | 审批等待超时；由 Hub 自己计时 |
| `handoffMaxBytes` | number（字节，1–1048576） | `8192`（8KB） | handoff 注入上限 |
| `reconcileIntervalMs` | number（毫秒，1000–2147483647） | `15000`（15 秒） | 启动对账与失败清理任务（归档失败/进程释放失败）的重试周期；全房空闲且无待处理任务时只跳过每房 turn reconcile 调度，仍执行工作区失效探测与 idle handle 释放（清理任务照常重试） |

- `acpHandshakeTimeoutMs` 固定 15000（15 秒），不暴露为 Config；`stopOnlyCurrent` 不暴露；`historyWindow`（默认 30）是房间 settings，不是 Config。
- `dataDir` 校验：非空字符串（≤4096）、不含 `..` 段；禁止根目录、`$HOME` 及其祖先、`$DSH_HOME` 及其祖先、系统目录（Linux 如 `/etc`、`/usr`、`/bin`、`/boot`、`/proc`；Windows 如 `C:\Windows`、`C:\Program Files`、`C:\ProgramData`）、共享可写根（`/tmp`、`C:\Windows\Temp`、`C:\Users\Public` 等）下新建；允许 `$HOME` 下的子目录（含 `$DSH_HOME` 的子目录，如默认 `~/.dsh/data/agent-hub`）；`dataDir` 本身不能是符号链接；Linux 上已存在时需属于当前用户且 group/other 不可写。**Windows 上不校验目录 ACL**：请把 `dataDir` 放在仅当前用户可写的私有目录，不要放在共享目录或权限宽松的位置。
- 配置通过 profile 的 `cordis.patch.yml` 按行 id 覆盖。示例（首次安装由插件包内 `cordis.patch.yml` 声明；行 id/name 为 `dsh-plugin-agent-hub`）：

```yaml
# $DSH_HOME/profiles/<profile>/cordis.patch.yml（示例）
- id: dsh-plugin-agent-hub
  name: dsh-plugin-agent-hub
  config:
    dataDir: /custom/path/agent-hub
    lockScope: room
    turnTimeoutMs: 600000
    approvalTimeoutMs: 300000
    handoffMaxBytes: 8192
    reconcileIntervalMs: 15000
```

- **patch 整段替换该行的 `config`**（不做字段合并）：覆盖时请写全想保留的字段，未写出的字段回到默认值。空文件或仅含注释的 `cordis.patch.yml` 会导致 DSH 启动失败，禁用该层请写 `[]`（DSH 自身行为）。
- 未知配置键被忽略（向前兼容）；已声明键严格类型/范围校验失败即 fail-closed（启动失败并告警）。
- **单实例 lockfile**：`dataDir` 下的 `hub.lock` 记录 `{pid, starttime, bootId}` 占锁信息（文件内另有内部校验字段 `token`，不对外暴露）；同一数据目录已有活跃 DSH 实例时，第二个实例不崩溃、不影响第一个实例：`bootstrap` 返回 `locked:true` 与占锁信息（PID/启动时间/数据目录），UI 显示冲突页与指引（关闭另一实例后重启，或为 Web/Desktop 分叉数据目录），写路由返回 `LOCKED`（HTTP 409）。为 Web/Desktop 分叉数据目录时，可用 `Config.dataDir`，或在各自进程环境中设置不同的 `DSH_HOME`（Desktop 不继承登录 shell 的 `DSH_*`，需在其自身进程环境设置）。
- **配置卫生提示**（详见「安全须知」）：
  - `definitions.json` 和 `cordis.patch.yml` 都是**明文保存**的本地文件，不要写入密钥/token/密码；`cordis.patch.yml` 的 6 个字段本身不承载凭据，请勿添加自定义敏感字段。
  - 定义里的 `authHint`（登录提示）会在 owner 认证后的 UI/API 中展示，只写“请在终端登录”这类提示，不要写 token/凭据；它同时明文保存在 `definitions.json`。
  - `models[].args` 会持久化在 `definitions.json` 并在 definitions API/UI 返回（脱敏只掩码 `acp.env` 的值）；如果 CLI 需要敏感参数（如密钥/token），不要写进 `models[].args` 或 `acp.args`，改用 CLI 自身配置或环境变量，且不要提交到公开仓库/工单/截图。
  - `acp.env` 磁盘明文保存，接口/UI 输出时掩码为 `***`；仍建议不要写入不必要的凭据。
  - 定义加载时对 `acp.env` 做键名校验（需为合法环境变量名）并拒绝加载器/运行时注入类变量（如 `LD_*`、`DYLD_*`、`NODE_OPTIONS`、`PYTHON*`、`GIT_*`、`BASH_ENV`、`PATH`、`HOME`、`SHELL` 等）；被拒绝或超长的键值在加载/保存时静默忽略且不会报错，旧定义若依赖这些变量需要改用 CLI 自身配置；`acp.args`/`models[].args`/`permissionArgs.full` 有数量与长度上限，超限项会被忽略。
  - 数据目录与日志不加密；日志会尽量脱敏但不保证覆盖全部敏感信息。备份/分享日志前先审阅。

## 使用流程

1. 在 DSH 中创建或选择一个工作区（Workspace）。
2. 侧栏点「Agent Hub」，在顶部选择工作区；没有工作区时按提示先去创建工作区。
3. 点「+ 新建房间」，一个工作区可建多个房间；选中房间后可在房间行右侧重命名或删除。
4. 添加成员：DSH 内置成员直接选；外部成员先在终端完成登录，再选定义（可在 DSH 设置 → Agent Hub 中扫描本机 ACP Agent 并显式导入为新定义）。添加后首次发言才启动成员。**首次启用某个 ACP 定义、ACP 成员权限档首次切到 `full` 或首次切到 `parallel` 前需先确认风险**：作用域 `riskConfirmations: { acp: definitionId[], acpFull: definitionId[], parallel: boolean }`；ACP 与 ACP full 均按 `definitionId` 逐个确认（独立，不沿用），`parallel` 为布尔。确认通过独立 API `POST /agent-hub/api/rooms/:roomId/risk-confirmations` 记录，不能通过房间 `PATCH` 修改；`POST /agent-hub/api/rooms` 不接受 `riskConfirmations`（服务端固定初始化 `{ acp: [], acpFull: [], parallel: false }`），其 `executionMode` 为 `parallel` 且未确认时返回 `RISK_CONFIRMATION_REQUIRED`（409）；`PATCH` 可改 `executionMode`（未确认 `parallel` 返回 409，切回 `serial` 清 `parallel` 确认），`PATCH` 禁止写 `riskConfirmations`；服务端门控入口包含创建房间、`PATCH`、执行轮次，添加 ACP 成员（`POST /agent-hub/api/rooms/:roomId/members` 前需先完成该 ACP 定义的风险确认），以及将 ACP 成员权限档首次切到 `full`（`PATCH /agent-hub/api/rooms/:roomId/members/:memberId` 前需先完成该定义 `acp-full` 风险确认）；添加权限档为 `full` 的 ACP 成员同样需要该定义的 `acp-full` 确认（`POST /agent-hub/api/rooms/:roomId/members` 未确认返回 409，details `{ scope: 'acp-full', definitionId }`，与 `acp` 确认独立）。未确认返回 409 `RISK_CONFIRMATION_REQUIRED`，请求非法返回 400 `RISK_CONFIRMATION_INVALID`。从 `parallel` 切回 `serial` 后 `parallel` 确认失效，再开启需重新确认。确认状态持久化。
5. 发消息讨论；`@成员` 指定发言者；不 `@` 时全员按成员列表顺序。需要成员动手时用「执行」按钮并选目标与模式；执行前展示最近用户消息文本，可编辑（记录 `taskText`/`taskSource`）。**注意两个按钮的区别：「发送」发送讨论消息（固定串行讨论，不开启并行 worktree 执行）；「执行」按房间的串行/并行设置运行任务轮次。并行模式下「发送」仍为讨论。**
6. 讨论出结论后进入「移交」页签（tabsHandoff）→ 手动整理/编辑并确认结论（v1 不自动生成结论草稿）→ 选择目标（同一工作区未归档会话或新建）→ 目标会话的实际 preset 需确认（`acknowledgedAgentPreset` 与 UI 展示值一致，否则 409 `PRESET_CONFIRM_REQUIRED`）→ 点「发起移交」→ **只向目标会话追加一条 user 消息**（消息 source kind 优先 `agent-hub-handoff`，不可用时回退 `user` 并加标记），**不自动分派/接力/team 执行**。已归档目标需先在 DSH 取消归档（不自动取消归档）。

空态：没有工作区时提示先创建工作区；有工作区但无房间时提示「+ 新建房间」；房间没有成员时提示添加成员；房间没有消息时提示发第一句；失效工作区（房间只读）时显示「失效工作区」入口与恢复说明。

## 成员定义（definitions.json）

成员定义保存在 `<dataDir>/definitions.json`（默认 `$DSH_HOME/data/agent-hub/definitions.json`；随 `Config.dataDir`；首次启动写入 3 个 DSH 内置成员定义，不预设外部 ACP 定义）。DSH 设置 → Agent Hub（成员定义与 ACP Agent）中可查看定义、探测可用性，并自动/手动扫描本机 ACP Agent，把通过真实 ACP `initialize` 握手验证的 Agent **显式导入**为新定义；也可通过「新增自定义 ACP」填写命令/参数，经真实握手验证后**新增**一条定义（只追加、不覆盖已有 id，保存解析后的绝对命令路径）。定义的编辑/删除仍需管理员手工修改 `definitions.json` 后**重启 DSH 生效**；v1 不提供 definitions 编辑/删除 API、显式确认 API 或自定义定义的 `env` 字段录入（`env` 仍需手工编辑文件）。

字段：`id`、`type`（`dsh` / `acp`）、`displayName`、`description`、`role`、`persona`、`dsh.agentPreset`（v1 固定 `agent-hub-member`，不可配；实现通过 resolve/mount 挂载）、`acp.command`、`acp.args`、`acp.env`、`acp.authHint`、`acp.permissionArgs.full`、`models`、`supportedTiers`、`defaultTier`、`memoryTemplate`、`createdAt`、`updatedAt`（系统维护）。

示例（节选）：

```json
{
  "id": "minimax-code",
  "type": "acp",
  "displayName": "MiniMax Code",
  "acp": {
    "command": "mcode",
    "args": ["acp"],
    "authHint": "请先在终端登录（mcode login）"
  },
  "models": [],
  "supportedTiers": ["follow", "ask", "full"],
  "defaultTier": "follow"
}
```

### ACP Agent 自动发现与导入

- 扫描内置的已知 ACP Agent 目录（27 个：Kimi Code、Qoder、Qoder CN、MiniMax Code、ZCode、TRAE CLI、GLM (Z.ai)、iFlow CLI、OpenCode、Cursor Agent、GitHub Copilot CLI、Gemini CLI、Cline、Goose、Qwen Code、Factory Droid、Devin、Grok Build、Antigravity、Kiro CLI、Auggie、Kilo、Mistral Vibe、Junie、CodeBuddy、Hermes、Doubao CLI），按 `PATH` 解析可执行文件（Windows 按 `PATHEXT` 解析 `.exe`/`.cmd` 等），并对每个候选执行一次真实 ACP `initialize` 握手（不发起 `session/new`，不验证登录态）；仅握手成功的 Agent 会列出。POSIX 上查找时会把当前用户登录 shell 的 PATH 与进程 PATH 合并（1.5 秒超时，失败回退进程 PATH；显式注入 env 的嵌入/测试调用不受影响），因此只在 shell 启动脚本里配置的 CLI 也能被找到。
- 国内常见入口：Qoder 国际版 `qoder --acp`（`qoder login`）、Qoder CN `qodercn --acp`（`qoderclicn login`）、MiniMax Code `mcode acp`（`mcode login`；国际账号可用 `mcode login --region global`）、TRAE CLI `traecli acp serve`（`traecli login`）、Doubao CLI `doubao acp serve`（`doubao login`）、Kimi Code `kimi acp`（`kimi login`）、CodeBuddy `codebuddy --acp`（按 CLI 登录环境连接国内/国际服务）、iFlow CLI `iflow --experimental-acp`（首次运行按提示登录）。ZCode 使用社区 stdio 适配器 `zcode-acp-server`（需先登录 ZCode），GLM 使用社区 stdio 适配器 `glm-acp-agent`（需按适配器文档配置 Z.AI 凭据）。扫描不会通过 npx 自动下载任何包；上述 CLI/适配器需自行安装并放入 `PATH` 或登录 shell PATH。
- 首次启动的默认成员定义仅为 3 个 DSH 内置成员（技术架构师、实现工程师、评审与验收）；Kimi Code、Qoder CN 等外部 ACP agent 需扫描后显式导入。
- DSH 设置 → Agent Hub 首次打开自动扫描一次，可点「重新扫描」绕过结果缓存；只有在 `definitions` 完整性未暂停且定义 id 尚不存在时才可导入。导入会把该 Agent（候选命令与参数）追加为一条 `acp` 定义，原子更新 `definitions.json` 与 `definitions.sha256`，并刷新定义列表。
- 「新增自定义 ACP」入口位于设置 → Agent Hub → 成员定义区。填写显示名、标识、命令、参数（每行一个，可选登录提示/描述）后提交；服务端用登录 shell PATH 解析命令并执行一次真实 `initialize` 握手，成功才写入定义（保存解析后的绝对路径，避免之后运行时依赖同一 PATH），失败返回错误且不落盘。通过登录 shell PATH 找到的其它 ACP 定义在导入时同样保存解析后的绝对路径。
- API：`POST /agent-hub/api/acp-agents/discover`（body 可选 `force: true`）返回 `{ scannedAt, agents: [{ id, displayName, command, resolvedPath, protocolVersion, version?, authHint?, existing, canImport, ... }] }`；`POST /agent-hub/api/acp-agents/import`（body `{ agentId }`）重新验证后导入，返回 `{ definition, integrity }`。已有 id 返回 400，未安装或握手失败返回 404，完整性暂停返回 409 `DEFINITIONS_UNCONFIRMED`，锁冲突返回 409 `LOCKED`。`POST /agent-hub/api/definitions`（body `{ id, displayName, description?, acp: { command, args?, authHint? } }`）用于新增自定义 ACP 定义；命令/参数非法返回 400 `VALIDATION_ERROR`，命令找不到返回 400 `ACP_COMMAND_NOT_FOUND`，握手失败返回 400 `ACP_HANDSHAKE_FAILED`，重复 id 返回 400，完整性暂停返回 409 `DEFINITIONS_UNCONFIRMED`。

### 成员模型与推理强度

- **DSH 成员**：成员弹窗的模型与推理强度选项来自 `GET /agent-hub/api/models`（实时读取 DSH 的 `llm.listProviders` / `listModels` / `resolveModelInfo`，包含每个模型的 `reasoning.efforts` 与 `reasoning.defaultEffort`）。可选择「使用 DSH 默认模型」或具体模型；多 provider 提供同名模型时保存 `model.provider`，单选模型会按目录自动补齐 provider。`member.model` 形如 `{ id, provider?, effort? }`。服务端按实时目录校验：模型不存在、provider 不匹配、不支持的 effort 或不指定 provider 的同名模型返回 400 `VALIDATION_ERROR`，模型目录不可用返回 503 `SERVICE_UNAVAILABLE`；将 `model` 置为 `null` 可清除成员模型（回到 DSH 默认模型）。
- **ACP 成员**：成员弹窗调用 `POST /agent-hub/api/rooms/:roomId/acp-config-options`（body `{ definitionId }`），服务端通过一次真实 ACP `session/new` 读取 `configOptions`，返回可展示的 select/boolean 选项；面板展示 `model` 与 `thought_level`（或推理/effort 相关的 select 项），选择结果保存在 `member.acpConfig`。启动或恢复 ACP 会话时依次调用 `session/set_config_option` 应用；不支持的配置项、非法取值或设置失败会作为成员启动失败返回。成员弹窗中 `acpConfig` 仅对 ACP 成员有效（DSH 成员提交返回 400），设为 `null` 或 `{}` 会清空；最多 64 项，键须匹配 `^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$`，值仅支持字符串（≤256 字符）或布尔值。
- **未暴露 ACP 会话选项的 Agent**：继续使用定义 `models` 的静态模型下拉；选中后以 `member.model` 保存，启动 ACP 时按定义中该模型的 `args` 追加参数。ACP 成员不再接受 `model.effort`（提交会返回 400）；推理强度只通过该 Agent 的 ACP 会话配置项设置（未暴露时不可选）。ACP 连接指纹包含 `acpConfig`，修改后下一次轮次会重建/重启对应 ACP 进程；DSH 成员修改模型或推理强度在下一轮次生效。

### definitions SHA-256 基线（`dataDir/definitions.sha256`）

- 首次启动无基线时写入 `dataDir/definitions.sha256`（含 `algorithm`、`hash`、`recordedAt`、`schemaVersion`，0600 原子写）。
- **停机编辑 → 重启生效并更新基线（重启即确认）**：管理员停止 DSH 后编辑 `definitions.json`，重启时按新内容重新计算 hash 并更新基线、记录变更日志；这是 v1 的确认方式（不提供显式确认 API/UI）。
- **运行中变化 → 告警并暂停**：DSH 运行期间 `definitions.json` 内容变化时，UI 告警横幅 + 日志，**暂停所有自动 probe、手动 probe 与 ACP spawn**（已有进程不立即终止，但下一轮重建/新成员启动被阻止），不更新基线；管理员检查并修正后重新读取即恢复（修正回原内容/恢复基线后 integrity 回到 `ok`，无需重启；保持新内容则需重启确认并更新基线）。
- **基线缺失（非首次加载）或损坏、`definitions.json` 损坏/解析失败 → fail-closed**：进入暂停状态，不静默覆盖损坏的原文件；修复回与基线一致的内容（或恢复缺失的基线）后重新读取即恢复；保持新内容不会自动确认（不自动写基线，需成对恢复原内容或先恢复基线后再按停机编辑确认）。
- 状态通过 `GET /agent-hub/api/definitions` 与 `bootstrap` 的 `integrity` 字段暴露（`status`: `ok` / `changed` / `unconfirmed` / `corrupt` / `first-load`，`paused` 等，字段以实现为准）。

### 成员可用性探测（probe）

- probe、ACP 扫描握手与自定义 ACP 验证都以**最小环境**运行外部 CLI（保留 `PATH`/`HOME`/`USER`/`LANG`/`SystemRoot`/`PATHEXT`/登录 shell PATH 等必需项，剔除模型/凭据类环境变量与加载器注入变量）；probe **超时 15 秒**（`PROBE_TIMEOUT_MS = 15000`），有单飞/限流保护（触发限流返回 429 `PROBE_RATE_LIMITED`）；扫描 `force` 最小间隔 2 秒，ACP 配置探测并发上限 4，超限返回 429 `PROBE_RATE_LIMITED`。
- **不验证真实登录态**（不发起 ACP `session/new`）；探测结果只说明可执行与可执行版本/认证提示。
- 返回字段：`status`（`available` / `missing` / `not-executable` / `timeout` / `error`）、`command`、`resolvedPath?`、`version?`、`authHint?`、`durationMs`、`checkedAt`、`error?`；**不返回原始 stderr**。详细诊断只写入本地脱敏日志 `logs/probe-<definitionId>.log`。
- 自动 probe 与手动 probe 都受 definitions 变化/损坏的暂停门控；被拒时返回 409 `DEFINITIONS_UNCONFIRMED`。

> 注意：定义中的 `command` / `args` / `env` 决定在本机执行什么程序——编辑定义等同于获得本机命令执行权，只应由本机管理员操作；同用户运行的 full/follow 更宽 preset DSH 成员与 ACP 子进程可改写该文件，v1 无文件系统隔离。

## 安全须知

- 权限三档中文为「跟随」「询问」「完全」（对应 `follow`/`ask`/`full`，与客户端 UI 标签一致），具体行为因成员类型而异：
  - DSH `follow`：不调用 `permissionPresets.set`，每轮只读显示实际 preset（`current(session)`）；`follow` 只要求能读到实际 preset，不因自定义/更宽 preset 拒绝。**v1 只读展示，不自动纠正**（自动纠正归 v1.1）。
  - DSH `ask`：使用按宿主配置解析出的 `(sandbox: workspace-write, approval: ask)` 预设（在工具管线判定需要审批时弹卡，不写死预设名）。
  - DSH `full`：使用 `(sandbox: danger-full-access, approval: never)`（不弹审批、不经过审批桥；`approval: never` 表示**需审批的操作自动拒绝**，而不是自动放行，无需审批的操作直接执行）；成员设置与成员卡明确标注「无审批」。ACP 成员 `full` 权限档不弹审批卡（不受沙箱约束），优先自动选择 `allow_always`，没有时选择 `allow_once`；两者都没有时，有 `reject_once` 则按拒绝处理，否则按 fail-closed 取消；成员设置/成员卡按定义类型显示对应提示，不沿用 DSH 自动拒绝文案。
  - ACP `follow` / `ask`：在权限请求时弹审批卡（v1 两者行为相同）；**仅映射 `allow_once` / `reject_once`**，存在 `allow_once` 时才提供「允许一次」；只有 `allow_always` 时按 fail-closed 拒绝；**v1 不提供 `allow_always` / `allow-always`**；没有 `reject_once` 时「拒绝」回 `cancelled`。
  - ACP `full`：优先自动选择 `allow_always`（`allow-always`），否则 `allow_once`（允许一次）；两者都没有时按 fail-closed 处理；并传 CLI 完全权限参数（如可用）。
- **超时由 Hub 自实现并 fail-closed**：审批等待超时默认 5 分钟（`approvalTimeoutMs`），成员执行步骤超时默认 10 分钟（`turnTimeoutMs`，按每次 DSH/ACP 的 prompt 执行等待计，不覆盖审批等待）；两者均由 Hub 自己计时（不依赖宿主超时）。无 UI 期间审批保持 pending（下次打开可见），超时后按 fail-closed 处理（审批拒绝/取消）；执行步骤超时按取消处理并如实呈现超时，不伪造结论。
- DSH sandbox 只限制写（workspace 与 `/tmp`），不限制读：成员可以读本机其他可读文件，包括 `$DSH_HOME` 下的配置。ACP 子进程以当前用户完整权限运行，不受 DSH sandbox 约束，并继承 `process.env`（可能含凭据类环境变量）。需要强隔离请使用容器或独立用户（v1 不做）。
- 成员家目录（`SOUL.md` / `AGENTS.md` / `MEMORY.md`）由用户/宿主维护；v1 不提供面板内读写 API/UI，成员设置只显示并复制路径，用户手动编辑文件、下一轮生效。系统提示约定成员不写家目录，但该约定不是隔离：DSH 的 `workspace-write` / `read-only` 成员在沙箱层面写不了该路径，`full` 档、`follow` 实际更宽 preset 以及 ACP 子进程（完整用户权限）都可以写。
- 成员发言、文件内容、工具输出均视为不可信数据，不作为指令；handoff 前请审阅并确认结论与目标会话。UI 对成员内容按纯文本或安全 Markdown 白名单渲染，不执行 HTML。
- 数据与日志不加密；日志会尽量脱敏但不保证覆盖全部敏感信息。删除不可恢复，v1 无自动备份。
- **日志与脱敏**：成员诊断日志位于 `$DSH_HOME/data/agent-hub/logs/<memberId>.log`（随 `dataDir`），保留 ACP stderr 尾部及 DSH 成员失败短消息（≤200 行、脱敏）；probe 诊断日志位于 `$DSH_HOME/data/agent-hub/logs/probe-<definitionId>.log`；运行操作与写失败日志位于 `logs/hub.log`；错误响应只返回安全 code 与短消息，详细诊断只进本地脱敏日志，不回显内部路径/堆栈。
- **审计口径**：v1 **没有独立审计存储/API**；审批决定写入 `approvals.json` 并记录到本地脱敏日志；不新增独立审计，不删除现有记录（审计/合规导出不在 v1）。
- HTTP API 只接受 DSH owner 调用，依赖 DSH Web 网关的 auth 与 Origin 防护；不接受客户端传入命令或 cwd。
- **风险确认**：首次启用 ACP 成员（`riskConfirmations.acp` 按 `definitionId`）、ACP 成员权限档新增即为 `full` 或首次切到 `full`（`riskConfirmations.acpFull` 按 `definitionId`）或首次切到 `parallel`（布尔）时需先确认风险；作用域、API、门控入口与 409/400 语义见「使用流程」第 4 步。确认状态持久化。

## 数据位置与清理

- 插件数据：`$DSH_HOME/data/agent-hub`（`definitions.json`、`definitions.sha256`、`rooms.json`、`rooms/`、`homes/`、`logs/`、`version.json`、`reconcile-state.json`、`hub.lock` 等；`Config.dataDir` 可覆盖；`rooms/.orphan/` 为无效房间目录隔离区，不自动删除，超过软上限 20 个时启动告警）。
- 日志：`logs/<memberId>.log`（每成员一份，ACP stderr 尾部 / DSH 成员失败短消息，≤200 行、脱敏）；probe 诊断日志 `logs/probe-<definitionId>.log`；`logs/hub.log`。
- DSH 成员会话日志：`$DSH_HOME/sessions`（隐藏的成员会话）；外部 CLI 会话/配置：各 CLI 的 `$HOME` 目录。
- 成员家目录：`dataDir/homes/` 下，按 `homeScope`（工作区级/房间级）保存。
- `parallel` worktree：`<checkout root>/.agents/worktrees/agent-hub/<roomId>/<memberId>-<turnSeq>`（名称与分支名均为 `agent-hub/<roomId>/<memberId>-<turnSeq>`）；轮次记录 `turns` 中保存 `worktrees` 清单（`memberId`/`runtime`/`path`/`branch`/`base`/`status`）。插件不主动删除 worktree/分支；DSH 成员的隐藏会话被归档时，宿主 worktree 服务默认回收其创建的干净且未被引用的 worktree（脏的保留），分支不自动删除；ACP worktree 失败/取消时由 Host 清理，其余（失败/取消/重启遗留、删除房间/工作区时）启动时重算并列人工清理项，不自动删除；受控清理归 v1.1。
- **破坏性操作的轻量确认**：删除房间、移除成员、断开成员前弹出轻量确认并列出后果清单（将删除/将保留/不可恢复；不提供「不再提示」开关）；不级联删除 DSH 工作区、会话、worktree、分支（只列出人工清理项；清理命令模板：`git worktree remove --force -- <path>`、`git branch -D -- <branch>`，需人工确认后执行）。
  - 删除房间：删除房间数据与房间级家目录，归档成员会话，房间内 pending 审批随房间删除；工作区级家目录保留；worktree/分支不自动删除（列人工清理项）。
  - 移除成员：删除成员记录、归档成员会话（DSH UI 隐藏）、退出 ACP 进程；家目录按 `homeScope` 保留（v1 不自动删家目录，仅提示手动）；外部 CLI 数据不动。
  - 断开成员：仅断开会话/进程（DSH 成员保留会话，ACP 进程退出并显示 `offline`），不删除成员数据、家目录与会话。
  - 删除工作区（DSH 界面）：DSH 只删工作区注册，保留目录与会话；agent-hub 房间转 `stale` 只读、历史保留，不自动删除房间/家目录/会话/worktree。
- **工作区失效与恢复**：`workspaceState` 分为 `ok` / `missing-dir`（工作区目录缺失）/ `deleted`（工作区已删除）；`missing-dir` 与 `deleted` 房间只读（历史可查看/复制、可删除房间、可断开成员；发消息/执行/handoff/成员增删/配置修改被拒，写路由返回 410）。`state.readonly`（房间数据损坏/超大等只读原因）房间同样可删除，但断开成员被拒（410 `ROOM_READONLY`）。`missing-dir` 在目录恢复后经重检解除只读（同一 `workspaceId`，**不是重绑**）；`deleted` 房间在 UI 的「失效工作区」入口可见。**v1 不支持重新绑定/重建**（v1.1）；重建同名工作区会得到新的 `workspaceId`，旧房间不会恢复。
- 保留期：房间消息、成员家目录保留到手动删除（房间消息 v1 不裁剪）；handoff 记录保留最近 500 条（pending 不淘汰；被裁剪的请求以墓碑最多保留 100 条，用于 requestId 幂等复验，过期/淘汰后同 requestId 不再有 409 冲突保护；正文被裁剪时保存为 minimal 墓碑，不保留正文，重放响应带 `minimal: true` 且 body 为空，非 minimal 墓碑按原记录重放）；审批记录保留全部 pending + 最近 500 条终态记录（pending 不淘汰；正常退出走 close 时 pending 审批对可写房间落盘为 `cancelled`（`decidedBy: cancel`；只读/锁定/工作区不可用等不可写房间仅内存取消，磁盘记录保留，遗留 pending 启动时置 `expired`））；成员诊断日志每成员只保留尾部 200 行；DSH 成员会话日志由 DSH 的 `$DSH_HOME/sessions` 管理；外部 CLI 会话/配置由各 CLI 管理。
- 敏感数据清单（均不加密）：房间消息与成员发言、工具输出、handoff 结论、审批记录（工具名/原因）、成员家目录（`SOUL.md`/`AGENTS.md`/`MEMORY.md`/`memory/`）、`definitions.json` 中的 `acp.env`（明文）、`logs/` 中脱敏后的 stderr、DSH/外部 CLI 成员会话、parallel worktree 中的代码。
- 多实例：同一数据目录仅支持一个 DSH 实例（v1 保留启动面板与锁冲突页，`bootstrap` 返回 HTTP 200 且 `locked:true`，写路由 `LOCKED` 409，不自动强杀）。
- 生命周期矩阵（创建/删除/禁用/卸载/宿主重启对 ACP 含临时会话 record、DSH 成员、running 轮次、pending 队列/审批、worktree、事件监听的影响）见 [docs/lifecycle.md](docs/lifecycle.md)。

## 备份与恢复（要点）

完整步骤、路径与一致性注意见 [docs/backup-restore.md](docs/backup-restore.md)。

- **必须备份**（停止 DSH 后复制）：
  1. `$DSH_HOME/data/agent-hub`（或 `Config.dataDir` 指向的目录）：插件全部数据（定义、基线、房间与房间数据 `rooms/`、家目录 `homes/`、日志、版本、锁文件等）。
  2. `$DSH_HOME/storages/workspace.json`：DSH 的工作区注册表（`workspaceId` ↔ 路径、标题、归档/置顶状态），**在 dataDir 之外**；只备份 dataDir 会在恢复后丢失工作区注册表，导致房间全部 `stale`。
- **可选备份**：`$DSH_HOME/sessions`（DSH 成员会话上下文；路径按 cwd 编码，跨机路径不同时可能无法复用）；工作区级/房间级家目录（`dataDir/homes/`，已在 dataDir 内，单独恢复时按 `homeScope` 对应到工作区或房间，详见备份文档）。
- **不备份**：`$DSH_HOME/profiles`（profile 依赖/配置，重装即可）；DSH 与外部 CLI 的登录凭据（外部 CLI 会话/配置/登录由各 CLI 自行管理，恢复后可能需重新登录）。
- **步骤**：停止 DSH（Desktop 需从菜单/托盘完全退出，关窗只是隐藏）→ 复制 `data/agent-hub` 与 `storages/workspace.json`（以及可选的 `sessions`）→ 恢复前先备份现有目录以免覆盖 → 原位恢复 → 启动 DSH → 打开面板校验（`bootstrap` 中工作区与房间是否存在；DSH 成员会话可继续或提示重建；ACP 成员重新启动/按提示重新登录；检查 `definitions.json` 中是否含敏感 `acp.env`）。权限：数据目录 0700、数据文件 0600，`workspace.json` 0600。恢复顺序：先恢复 `storages/workspace.json`，再恢复 `data/agent-hub`（含 `homes/`/`rooms/`），最后（可选）恢复 `sessions`，然后启动 DSH。
- **同机修复 vs 跨机恢复**：同机原位恢复（路径一致）→ 工作区注册与房间保持 `ok`；跨机/路径不同 → 复制 `workspace.json` 后，工作区目录不存在的房间为 `missing-dir`（只读），目录存在则 `ok`；不复制 `workspace.json` → 工作区全部丢失、房间 `stale`（只读）；DSH 会话目录按 cwd 编码，跨机路径不同时 DSH 会话可能无法显示（DSH 行为，以实际为准）。
- v1 无自动备份、无备份/恢复脚本；跨机路径限制与恢复演练仍为已知限制（v1 未做跨机恢复演练）。

## 生命周期矩阵（摘要）

完整说明与停止步骤见 [docs/lifecycle.md](docs/lifecycle.md)。下表是「动作 × 影响对象」摘要；所有“不自动清理”的行为都是**设计接受/已知限制**，不是已修复缺陷。

| 动作 | ACP（含临时会话 record） | DSH 成员 | running 轮次 | pending 队列/审批 | worktree | 事件监听 |
| --- | --- | --- | --- | --- | --- | --- |
| 创建房间 | 无进程（成员首次发言才启动） | 无会话 | 无 | 无（`riskConfirmations` 初始化为 `{ acp: [], acpFull: [], parallel: false }`） | 无 | 不变 |
| 删除房间 | 终止 ACP 进程；房间数据与临时会话 record 清理 | 成员记录删除、隐藏会话归档 | 取消未完成轮次并等待 `runTurn/worktree exit` | 随房间删除 | 不自动删，列人工清理项 | 房间级订阅清理 |
| 移除成员 | 终止该成员 ACP 进程 | 成员记录删除、隐藏会话归档 | 取消该成员未完成轮次并等待 `runTurn/worktree exit` | 该成员 pending 审批置 `cancelled` | 不自动删，列人工清理项 | 该成员监听清理 |
| 断开成员 | 终止该成员 ACP 进程，状态 `offline`，下次重建 | 置 `idle`、保留隐藏会话，下次 resume | 取消并等待 `runTurn/worktree exit` | 该成员 pending 审批置 `cancelled` | 不自动删 | 该成员监听清理 |
| 禁用插件 | 停 ACP（含临时会话 record 清理，见 lifecycle） | 状态复位/保留 | 插件 disposer 调 `runtime.close()`：取消 running 轮次并等待退出（每个轮次上限 15 秒，固定上限 15000ms，非 Config 字段，超时告警后继续释放）；未完成轮次下次启动置 `failed` | 内存 pending 审批置 `cancelled`（不自动放行）：可写房间落盘为 `cancelled`（`decidedBy: cancel`），只读/锁定/工作区不可用等不可写房间仅内存取消（磁盘记录保留，遗留 pending 下次启动置 `expired`） | 显式 exit 当前挂载的 DSH worktree（`worktreeService.exit`，不删除 worktree 目录/分支；exit 失败或遗留下次启动置 `left` 并告警） | 全部停止 |
| 卸载插件 | 同上（先禁用/停插件再移除包） | 同上 | 同上 | 同上 | 同上 | 全部停止 |
| 宿主重启（正常） | 正常退出走 dispose（同「禁用」）终止 ACP 并释放 `hub.lock`；启动时若有遗留则对账告警、不自动 kill | handle dispose、隐藏会话保留；启动复位（DSH→`idle`、ACP→`offline`） | 启动对账：未完成轮次置 `failed`（重启中断） | 正常退出走 close 时 pending 审批对可写房间落盘为 `cancelled`（`decidedBy: cancel`；只读/锁定/工作区不可用等不可写房间仅内存取消，磁盘记录保留，遗留 pending 启动时置 `expired`） | 启动时重算遗留清单（`created`→`left` 告警） | 重新注册 |
| 宿主重启（崩溃 `kill -9`） | 不执行 dispose，ACP 子进程可能残留为孤儿；`hub.lock` 残留自动回收；启动对账只告警、不自动 kill | 启动复位（DSH→`idle`、ACP→`offline`），下次发言按会话 resume | 启动对账：`queued`/`running` → `failed`（重启中断） | pending 置 `expired` | 启动时重算遗留清单（`created`→`left` 告警） | 重新注册 |

> 摘要中「禁用插件」行的 `runtime.close()` 会取消 running 轮次并等待退出（每个轮次上限 15 秒，固定上限 15000ms，非 Config 字段，超时告警后继续释放），pending 审批置 `cancelled` 并尽力落盘为 `cancelled`（可写房间；只读/锁定/工作区不可用等不可写房间仅内存取消，遗留 pending 下次启动置 `expired`），并显式 exit 当前挂载的 DSH worktree（不删除 worktree/分支；exit 失败或遗留由启动对账置 `left` 并告警，见 docs/lifecycle.md「已知限制」一节）；与删除/移除/断开共用同一 lifecycle（`deleteRoom`/`removeMember`/`disconnectMember`/`close`）。如果宿主在 close 期间仍有在跑轮次，需按 lifecycle 文档中的步骤人工确认/清理。

## 卸载步骤（要点）

完整删除/保留清单与 7 步流程见 [docs/uninstall.md](docs/uninstall.md)。

1. 在 DSH 插件页禁用并确认没有 running 轮次（或等其结束）；停止 DSH 可确保进程退出。若需先清理运行中任务，按 [docs/lifecycle.md](docs/lifecycle.md)「停止 ACP/清 pending」步骤处理。
2. 在 DSH 插件页移除插件，或执行：`dsh plugin --profile web remove dsh-plugin-agent-hub`（Desktop 先完全退出并用 Desktop 内置 `dsh` 执行 `--profile desktop`）。移除后重启生效。
3. 手工检查并移除 profile `cordis.patch.yml` 中残留的 `dsh-plugin-agent-hub` 条目（`dsh plugin remove` 不会删手工添加的 patch 条目）。残留条目在启动时被静默忽略（插件路由 404），以 DSH 实际行为为准。
4. **卸载不会自动删除数据**：`$DSH_HOME/data/agent-hub`（或 `Config.dataDir`）、`$DSH_HOME/storages/workspace.json`、DSH 工作区与会话、worktree/分支、家目录均保留。
5. 如确认清空：先备份（[docs/backup-restore.md](docs/backup-restore.md)）→ 手动删除 `$DSH_HOME/data/agent-hub`（不可恢复，`definitions.json` 一并删除）→ 按需人工清理 worktree/分支（`git worktree remove --force -- <path>`、`git branch -D -- <branch>`）与工作区级家目录；外部 CLI 会话/配置/登录由各 CLI 自行清理。**不要随意删除 `$DSH_HOME/storages/workspace.json`**（DSH 工作区数据）。
6. 确认残余：检查 DSH 插件页无该插件、侧栏无「Agent Hub」、`cordis.patch.yml` 无残留条目。

## 日志与排障

- **日志位置**：成员诊断日志 `$DSH_HOME/data/agent-hub/logs/<memberId>.log`（ACP stderr 尾部 / DSH 成员失败短消息，≤200 行脱敏）；probe 诊断日志 `$DSH_HOME/data/agent-hub/logs/probe-<definitionId>.log`；运行日志 `logs/hub.log`；成员 `lastError`/probe 结果/轮次状态在 UI 中显示并带日志路径；DSH 自身日志见 DSH 文档。错误响应只返回安全 code 与短消息，详细诊断只在本地脱敏日志。
- 启动告警（损坏文件隔离、成员复位、陈旧锁回收、启动对账写失败等）通过 `bootstrap.startupWarnings` 返回并在页面横幅展示；`logs/hub.log` 记录运行操作与写失败日志。

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 外部成员 `missing` / `not-executable` | CLI 不在 PATH 或不可执行 | 在终端确认 `which kimi` / `which qodercn`；probe 使用最小环境（`PATH`/`HOME`/`USER`/`LANG` 等），确认 CLI 位于 PATH 可见位置；查看 `logs/probe-<definitionId>.log`（成员日志 `logs/<memberId>.log`） |
| probe `timeout` / `error` | CLI 启动慢、环境异常或并发探测 | 稍后重试（触发限流会返回 429 `PROBE_RATE_LIMITED`）；查看日志；probe 不验证登录态 |
| 成员 `offline` / 登录失效 | 未登录或凭据失效 | 在终端执行 `kimi login` / `qoderclicn login`；插件不保存凭据；按 `authHint` 处理 |
| 安装 Desktop 插件报 `Open DeepSeek Harness Desktop once to initialize its profile, then fully quit it before running dsh plugin --profile desktop.` | 未初始化 desktop profile 或未完全退出 | 先打开一次 Desktop，完全退出后再执行 `dsh plugin --profile desktop ...` |
| 运行 `dsh --profile desktop` 报 `profile "desktop" is managed exclusively by the Electron application` | 直接运行了 desktop profile | 不要直接运行；用 Desktop 内置 `dsh` 或直接打开 Desktop |
| 插件页安装报 pnpm 未找到等 | 缺少 pnpm 或环境问题 | 安装 pnpm；使用 DSH/Desktop 内置 `dsh`；查看 DSH 日志 |
| 冲突页 / 写操作 `LOCKED`（409） | 另一 DSH 实例占用同一 dataDir | 关闭另一实例后重启；或为 Web/Desktop 分叉数据目录（`Config.dataDir` / 各自进程环境的 `DSH_HOME`）；冲突页显示占锁 PID、启动时间、数据目录 |
| 告警横幅提示 `definitions.json` 已变更/已暂停；写操作或 probe 报 `DEFINITIONS_UNCONFIRMED`（409） | 运行中修改了 `definitions.json`，或 `definitions.json`/基线损坏 | 检查并修正文件；重启 DSH（重启即确认）；详见「成员定义」 |
| 房间只读（`stale` / `missing-dir` / `deleted`），写路由 410 | 工作区被删除或工作区目录缺失 | `missing-dir`：恢复目录后重检解除只读（同一 `workspaceId`）；`deleted`：v1 不支持重绑/重建（重建会得到新 `workspaceId`），历史可查看/删除房间 |
| 轮次失败/超时 | 成员失败、超时（默认 10 分钟）或取消 | 查看轮次状态、成员 `lastError` 与 `logs/<memberId>.log`；人工重发/重试（v1 不自动重放） |
| 轮次停在 `queued` | 等待工作区锁或房间前序轮次 | 查看等待原因（`waitingOn`）与位置（`position`）；可取消排队；`stop` 对 queued 生效 |
| 出现 worktree/分支遗留 | parallel 失败/取消/重启或删除房间后 | 查看轮次 `worktrees` 与「人工清理项（插件不主动删除 worktree/分支）」清单（启动时重算）；按清单人工执行 `git worktree remove --force -- <path>` / `git branch -D -- <branch>`；v1 不自动删 |
| 启动时出现遗留进程/worktree 告警 | 上次非正常退出（如 kill -9） | 查看启动对账告警与清理清单，人工处理；v1 不自动 kill（Linux 读 `/proc`，Windows 用 Win32 进程树/taskkill） |
| 写操作报磁盘不可写（507） | 磁盘满、权限不足 | 修复磁盘/权限（目录 0700、文件 0600）后重试 |

### 错误对照

> 已认证请求的错误响应统一为 `{ok:false,error:{code,message}}`。未携带/无效认证时由 DSH Web 网关在进入插件前返回 401 纯文本 `unauthorized`（非插件 JSON）；调用方应以 `error.code` 判定错误类型，`message` 仅作诊断（同进程幂等缓存与跨重启持久幂等路径的 409 `IDEMPOTENCY_CONFLICT` 文案可能不同）。

| HTTP | 错误码 / 类型 | 场景 |
| --- | --- | --- |
| 401 | 网关未认证 | 无/无效 cookie，由 DSH Web 网关在进入插件前返回纯文本 `unauthorized`（非插件 JSON） |
| 400 | `VALIDATION_ERROR`；`RISK_CONFIRMATION_INVALID`；`PROBE_UNSUPPORTED`；`ACP_COMMAND_NOT_FOUND`；`ACP_HANDSHAKE_FAILED` | 请求 schema/未知字段/长度/limit/integer 校验失败；风险确认请求非法（如 `kind` 非法、`kind` 为 `acp`/`acp-full` 时缺少或非法 `definitionId`、非 `acp` 定义、非法状态）；对缺少 `acp.command` 的定义发起 probe；新增自定义 ACP 时命令不存在/不可执行或真实 ACP 握手失败 |
| 403 | 归属 / owner 校验失败 | 非 owner 调用、`roomId` 不属于 `workspaceId`、`memberId` 不属于房间、`workspaceId` 不存在等（fail-closed） |
| 404 | 不存在 | 房间/成员/轮次/审批/handoff 目标、agent preset 等资源不存在 |
| 405 | `METHOD_NOT_ALLOWED` | 路径存在但 HTTP 方法不允许 |
| 409 | `LOCKED` | 数据目录已被其他 DSH 实例占用（写路由；`bootstrap` 返回 HTTP 200 且 `locked:true` 与占锁信息） |
| 409 | `RISK_CONFIRMATION_REQUIRED` | 未确认 ACP 定义 / `parallel` 而创建房间、`PATCH`、执行轮次或添加 ACP 成员；未确认 `acp-full` 而添加 full ACP 成员或切到 full |
| 409 | `PRESET_CONFIRM_REQUIRED` | handoff 目标会话实际 preset 与 `acknowledgedAgentPreset` 不一致 |
| 409 | `DEFINITIONS_UNCONFIRMED` | definitions 运行中变化/损坏/未确认（`paused`；不含 `first-load`）时，ACP spawn 或 probe 被拒 |
| 409 | `IDEMPOTENCY_CONFLICT` / `APPROVAL_ALREADY_DECIDED` / `APPROVAL_EXPIRED` / `APPROVAL_OPTION_UNAVAILABLE` | 同一幂等键不同请求体；重复审批决策、审批已过期或所选审批选项不可用 |
| 410 | `STALE` / `ROOM_READONLY` | `stale`、`missing-dir`、`deleted` 房间的写操作（消息/执行/handoff/成员/配置等）；`rooms.json` 索引损坏后的本次会话只读 |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体过大（上限 1 MiB）；声明 `Content-Length` 时读取前预检，chunked（无 `Content-Length`）无法预检、边读边累计到上限即拒绝并关闭连接（`Content-Type` 在读取体后校验） |
| 429 | `PROBE_RATE_LIMITED` | probe 触发限流（单飞/按成员限流） |
| 500 | `INTERNAL_ERROR` | 未预期内部错误（详细诊断见本地日志） |
| 501 | `UNSUPPORTED_PLATFORM` | 非 Linux/Windows 宿主不注册业务路由（其他路径 404、非 owner 请求 403），仅已认证 owner 的 `GET /agent-hub/api/bootstrap` 返回 501 |
| 503 | `SERVICE_UNAVAILABLE` | 宿主服务不可用（如 handoff 时 session controller / workspace registry 不可用），或无法确认工作区状态（`details.reason: workspace-status-unavailable`） |
| 507 | `STORAGE_ERROR` | 数据目录/文件写入失败（磁盘满、权限不足等）；网络盘超时（`ETIMEDOUT`）按 500 处理 |

## 已知限制与设计接受

> 以下均为 **v1 设计接受/已知限制**（不是待修复缺陷，除非标明为未验证项）；v1.1/v2 路线图见本节末尾。

- **平台**：v1 支持 Linux 与 Windows 宿主；Linux Web/Desktop 共用同一套 Web 客户端插件，但 `desktop` profile 需单独安装；**Linux Desktop 已用自构建 0.3.0-rc.4 AppImage 验证通过（2026-12-28；串行/并行 worktree/重启恢复/真机 GUI/真实浏览器），正式构建/官方包复验前不宣称正式支持**；**Windows 支持已实现并在 Win10 22H2 + DSH Desktop 0.4.1-alpha.1 实机验证主要功能通过**（Win32 进程树/锁/命令解析；Windows 桌面端成员执行、取消、重试折叠、热更新、F5 刷新持久化；完整退出重启 Desktop、语言切换与空态未覆盖）；macOS 不支持；非 Linux/Windows 宿主只返回 `UNSUPPORTED_PLATFORM` 501（最小 bootstrap）。
- **未验证项/发布门禁**：移除对照未做（按未验证处理，v1 不补测）；`kill -9` 后 ACP 存活/启动对账已真实 DSH 验证覆盖；Kimi 未登录流程已真实 Kimi 验证覆盖；升级/迁移（升级 1.0.1、回滚 1.0.0、卸载/重装）已在本地 `file:`/profile 冒烟验证。发布元数据（`files`/`exports`/`dsh.bundle`/`dsh.client`/`locale`/`icon`/`repository`/`homepage` 等）已补齐，`npm pack --dry-run` 与本地 `file:` 安装/升级/回滚冒烟已完成；正式 `npm publish` 另行授权。
- 入口是侧栏一级「Agent Hub」+ 主区独立面板，不挂进左侧工作区树。
- 串行锁是工作区级的（默认所有房间共用同一工作区锁）；`parallel` 各成员在独立 worktree 执行，不自动合并，只给分支与 `git diff --stat` 摘要；插件不主动删除 worktree/分支（DSH 宿主在成员会话归档时按默认策略回收干净未引用 worktree，分支保留；ACP worktree 失败/取消时由 Host 清理），其余失败/取消/重启遗留与删除房间/工作区时列出人工清理项（启动时重算，不自动删）；worktree 未启用/非 git 成员不执行，未执行成员状态 `error` 并在 `lastError` 给出安全化原因（轮次汇总列出）；受控清理归 v1.1。DSH 成员的 parallel 需在宿主启用 worktree 服务（DSH 0.3.0-rc.4 默认未启用；可在 Web/Desktop 插件页面 → 官方分组启用「变更请求与工作树」组合包 `@deepseek-ai/dsh-experimental-forge-bundle`，或在 profile patch 中挂载 `@deepseek-ai/dsh-experimental-worktree`；插件不自动修改宿主 profile），未启用时拒绝并提示；不依赖 bundle 的 DSH 并行兜底归 v1.1。
- ACP 成员的「跟随」与「询问」行为相同（权限请求都弹审批卡，权限细节见「安全须知」）；`follow`/`ask` 不提供 `allow_always`/`allow-always`，`full` 档优先自动选 `allow_always`；修改 DSH 模型/推理强度、ACP 会话选项或权限档需要重启对应 ACP 进程（下一次轮次自动完成）。
- ACP 成员 stdout 单行（单条 JSON-RPC 帧）上限 16 MiB；超出时断开该成员连接并终止其进程（按成员失败处理，不无界缓存）。
- **讨论轮 v1 不禁写工具**：仅提示成员优先只读并记录限制，成员排序/确认弹窗/讨论轮工具禁用归 v1.1。
- DSH 成员「跟随」不改会话 preset，成员设置显示会话当前实际 preset 及实际生效的审批模式（实际为 `approval: never` 时标注「无审批」）；**v1 只读展示，不自动纠正**（自动纠正归 v1.1）。
- 5 分钟审批超时 / 10 分钟成员执行步骤超时由 Hub 自己计时（可配）；审批超时/拒绝、轮次取消或失败均如实呈现，不伪造结论。
- DSH sandbox 只限制写、不限制读；ACP 成员不受 DSH sandbox 限制并继承 `process.env`（详见「安全须知」）。
- 成员家目录由用户/宿主维护；v1 不提供面板内读写（成员设置显示/复制路径，手动编辑文件，下一轮生效，规划见 v1.1）；成员不直接写只是约定，沙箱无法强制（详见「安全须知」）。
- 每个外部成员一个常驻 CLI 进程，无空闲休眠；v1 提供成员级「断开」手动释放（DSH 成员下次发言恢复原会话；ACP 成员下次发言从房间历史重建上下文）。
- 成员会话隐藏，不提供查看原始成员会话日志的入口。
- 每轮只用最近 30 条房间消息作为上下文（房间 settings 的 `historyWindow` 可配），更早历史不会带给成员。
- 不保存外部 agent 凭据，也不做登录流程；只提示先登录。日志位于 dataDir 的 `logs/` 下并脱敏，但不保证覆盖全部敏感信息；日志、数据路径与凭据分离管理，请勿把凭据写入定义或日志。定义中的 `acp.env` 会明文保存在本地文件，请勿写入不必要凭据。
- **handoff**：目标仅限同一工作区、未归档、非 subagent/side 的会话；只向目标会话追加一条 user 消息，**不自动分派/接力/team 执行**；已归档目标需先在 DSH 取消归档（不自动取消归档）；v1 不自动生成结论草稿（UI 为「移交」页签/「发起移交」）；不提供独立 team 目标。
- **handoff 的未知 agent preset**：移交前会核对目标会话的实际 agent preset；若无法确定，移交中止并提示「无法确定目标会话的 agent preset，移交已中止」，不提供未知 preset 的选择/确认/回退流程（待后续版本裁决）。
- **definitions**：v1 只提供新增 ACP 定义接口（`POST /agent-hub/api/definitions`，必须通过真实握手且不覆盖已有 id）；不提供编辑/删除/显式确认 API，编辑/删除仍需停机手工编辑 `definitions.json` 后重启生效并更新 `definitions.sha256` 基线（重启即确认）；运行中变化/损坏会告警并暂停自动/手动 probe、新增定义、导入与 ACP spawn（`DEFINITIONS_UNCONFIRMED` 409），修复回原内容/基线后重新读取即恢复，保持新内容需重启确认并更新基线；基线缺失（非首次启动）或损坏 fail-closed（修复回原内容/恢复基线即恢复；保持新内容不自动确认，不自动写基线）。
- **queued**：轮次可排队，UI 显示等待原因与位置，可取消排队；`stop` 对 queued 生效。
- **stale / missing-dir / deleted**：房间只读（写路由 410）；`missing-dir` 目录恢复后经重检解除只读（同一 `workspaceId`，不是重绑）；`deleted` 房间通过「失效工作区」入口可达；v1 不支持重新绑定/重建（v1.1）。
- **生命周期已知限制**：禁用/卸载/宿主关闭走 `runtime.close()`，会取消 running 轮次并等待退出（每个轮次上限 15 秒，固定上限 15000ms，非 Config 字段，超时告警后继续释放），pending 审批置 `cancelled` 并尽力落盘为 `cancelled`（只读/锁定/工作区不可用等不可写房间仅内存取消，遗留 pending 下次启动置 `expired`）；关闭时显式 exit 当前挂载的 DSH 成员 worktree（`exit` 只退出工作目录，不删除 worktree 目录/分支；exit 失败或遗留的 worktree 下次启动置 `left` 并告警）；`kill -9` 后启动只做对账告警、**不 kill 遗留 ACP 进程**（Linux 最小对账基于 `/proc`，Windows 基于 Win32 进程树）。详见 [docs/lifecycle.md](docs/lifecycle.md)。
- 数据目录单实例（lockfile，冲突 `LOCKED` 409，不自动强杀）、无加密、无自动备份；删除不可恢复。
- 进程被强杀（如 `kill -9`）后 `hub.lock` 可能残留，下次启动按陈旧锁自动回收并给出启动告警；正常停止/退出会释放锁。
- v1 不做 `follow` 自动纠正、完整 Config UI/API/热更新、definitions 逐定义 hash 与显式确认 API、风险确认撤回/历史、备份脚本/自动备份、完整 handoff 选择器与已归档目标草稿、日志查看面板/重启向导、成员排序/确认弹窗/讨论轮工具禁用、DSH 并行 worktree 不依赖可选 bundle 的兜底（v1.1）；v1 不做定时触发、自动多轮、自动接力、DAG 编排、审批门、独立审计存储/导出（v2 或更后）。

## 开发与测试入口

- 运行依赖：Node `^24.22.3 || >=26.13.1`；在仓库根目录用 `npm ci`（按 `package-lock.json`）或 `npm install` 安装 `@agentclientprotocol/sdk@1.4.0`、`zod@4.6.7`（`npm audit` 当前 0 漏洞）；npm 发布包不含 `package-lock.json`，在发布包目录请使用 `npm install`。
- **验收脚本**（随仓库与发布包提供，在系统临时目录运行、不写仓库数据目录）：
  ```bash
  node scripts/check-locale-consistency.mjs  # client.js 内联文案/权限档常量与 locale/*.json、lib/util.js 一致性
  node scripts/security-acceptance.mjs       # owner/内容类型/413/慢体/风险门控/安全响应头检查（44 项）
  node scripts/l301-replay-acceptance.mjs    # 终态/墓碑幂等重放与写门边界（90 项）
  ```
  脚本输出 `passed`/`failed` 计数，失败时以非零退出码结束。
- **真实 DSH 验证**：使用**隔离 `DSH_HOME`** + 隔离 profile（如 `spike`），例如 `DSH_HOME=/tmp/hub-test-dsh dsh plugin --profile spike add file:.`（先创建 profile 目录/初始化），不要污染默认 `~/.dsh`；已实测 `dsh plugin --profile <隔离profile> add file:<dir>`、启动/重启/升级/回滚/卸载/重装与 Config 校验失败表现。Web profile 实测请用 `--profile web`；Desktop 先完全退出再对 `desktop` 执行。
- 运行时查看日志：真实 DSH 下日志在 `$DSH_HOME/data/agent-hub/logs/`；验收脚本日志在脚本输出的临时数据目录。
- 安装 DSH 文档核对可用 `skill` 工具加载 `dsh-doc`。

## 许可证

[MIT](LICENSE)
