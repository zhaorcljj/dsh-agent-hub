# DSH Agent Hub（工作区级多 Agent 协作插件）

> 状态：**M1 Host 基座已实现**（持久化、HTTP 路由、Config、definitions 完整性、probe、幂等、权限与平台检查），已在独立 `DSH_HOME` 的隔离 profile 完成真实 DSH 安装、启动与重启验证（无 Web UI，M2+ 交付）；M0-1–14 主干项已在本机独立 `DSH_HOME` 的 spike profile（非 web profile）验证（含未验证子项，见「已知限制与未验证项」）；M0-15 Desktop 未验证（v1 发布门禁，验证通过前不宣称支持 Desktop）；M0-16 移除对照未做（按未验证处理）；Kimi 未登录、`kill -9` 对账为 M0 补测项；发布元数据与升级/迁移验证按 M7 完成。本文档中的安装/运行行为以实际版本为准。

DeepSeek Harness（DSH）插件，包名 `dsh-plugin-agent-hub`。以**工作区（项目，即 DSH 中的 Workspace）级**群聊为入口的多 Agent 协作：同一工作区可以有多个群聊房间，房间不隶属会话；成员（DSH 内置 agent 或外部 ACP CLI agent，如 Kimi Code / Qoder CN）在工作区目录里讨论并执行；支持每个成员独立的权限三档、serial/parallel 执行、按工作区/房间隔离的人格与记忆；讨论结论 handoff 到已有/新建会话（仅限同一工作区、未归档、非 subagent/side 的会话），**只向目标会话追加一条 user 消息，不自动分派/接力/team 执行**。入口为侧栏一级「群聊」+ 主区独立面板。

## 功能概览（v1：群聊视图）

v1 交付群聊视图；成员定义/权限/调度隔离/handoff/人格记忆按可复用模块组织，不承诺独立于群聊的对外 API 或独立视图。

- 工作区级群聊房间：一个工作区可以有多个房间，房间不隶属任何会话
- 成员：DSH 内置成员 + 外部 ACP 成员（Kimi Code、Qoder CN），支持同类型多实例；成员模型可选（视 DSH 内置成员或 ACP agent 自身能力）
- 每个成员独立的权限档：「跟随自身」/「请求批准」/「完全访问」（对应 `follow` / `ask` / `full`；具体行为因成员类型而异，见「安全须知」）
- 执行模式：serial（默认，工作区级锁）/ parallel（每个执行成员独立 worktree；worktree 名与分支名统一为 `agent-hub/<roomId>/<memberId>-<turnSeq>`）；队列中的轮次显示等待原因（`waitingOn`）与位置（`position`），可取消排队
- 结论 handoff 到已有/新建会话（目标仅限同一工作区、未归档、非 subagent/side 的会话）：只向目标会话追加一条 user 消息，不自动分派/接力/team 执行
- 人格与记忆：全局模板复用，记忆/家目录按工作区或房间保存
- 成员级「断开」：手动释放外部 CLI 进程；DSH 成员保留会话，下次发言恢复；ACP 成员下次发言从房间历史重建上下文
- 失败、断开、超时如实呈现，不伪造结论

## 范围与路线图

- **v1**：工作区级群聊（讨论、成员执行、手动 handoff）；平台仅声明 Linux（Desktop 验证通过前不宣称支持）
- **v1.1**：线性任务链（成员之间自动接力）；成员家目录面板内编辑（受控 API/UI）；DSH 并行 worktree 不依赖可选 bundle 的兜底；完整重绑/重建工作区（v1 为只读 + 失效工作区入口）；`follow` 自动纠正实际 preset；自动删除 worktree/分支与 worktree 受控清理（自动/一键清理）；完整 Config UI/API/热更新；definitions 逐定义 hash 与显式确认 API；风险确认撤回/历史；备份脚本/自动备份；完整 handoff 选择器与已归档目标草稿；日志查看面板/重启向导；成员排序/确认弹窗/讨论轮工具禁用；Windows/macOS 支持（更远）
- **v2**：DAG、审批门、定时/事件触发；独立审计存储/导出（v1 不新增）

v1.1/v2 是路线图，不属于 v1，不承诺交付时间。

## 平台与版本矩阵

| 平台 / 前端 | v1 状态 | 说明 |
| --- | --- | --- |
| Linux + DSH Web | 支持目标平台 | M0-1–14 主干项已在本机独立 `DSH_HOME` 的 spike profile 验证（非 web profile，含未验证子项）；M0-15 Desktop 未验证（发布门禁）；M0-16 移除对照未做（按未验证处理） |
| Linux + DSH Desktop | **未验证（v1 发布门禁）** | 与 Web 共用同一套 Web 客户端插件；Desktop 使用独立的 `desktop` profile，需单独安装（见「生命周期与清理」）；验证通过前不宣称支持 |
| macOS | 理论可行，未验证 | 不宣称支持；v1 仅在 Linux 上启用 |
| Windows | 不支持 | — |

- **非 Linux 宿主**：Host 启动检查只保留最小 `bootstrap` 路由返回 HTTP 501 `UNSUPPORTED_PLATFORM`，不注册业务路由，并输出中文错误日志。
- **版本矩阵**：
  - DeepSeek Harness `>=0.3.0-rc.4 <0.4`（由 `engines.dsh` 强制；不满足时 DSH 安装/激活会拒绝并给出 `allow-version` 风险提示，插件不重复实现版本检查）
  - Node.js `^24.22.3 || >=26.13.1`（与 DSH 宿主 engines 一致）
  - 外部成员：Kimi Code CLI >= 2.10.1（`kimi acp`）、Qoder CN CLI >= 1.2.0（`qodercn --acp`）；需在 `PATH` 中并已登录
  - 前端：DSH Web 界面及其 Desktop 封装（同一套 Web 客户端插件）；TUI / headless 不在 v1 界面范围
  - `parallel` 模式要求工作区本身是 git 仓库；DSH 成员的 `parallel` 依赖运行环境提供的 worktree 服务（可选 `@deepseek-ai/dsh-experimental-forge-bundle`），服务不可用时禁用 DSH 成员的 `parallel` 并提示启用（ACP 的 `parallel` 不受影响；`serial` 不需要它）
  - ACP 子进程以当前用户权限运行，不受 DSH sandbox 约束（使用外部成员前请了解这一点）

## 系统要求

平台与版本、外部成员、parallel/forge-bundle 与 sandbox 边界见上节「平台与版本矩阵」。

### 资源与登录前置

- 登录：DSH 成员使用 DSH 现有模型配置；外部成员使用前需先在终端完成该 CLI 的登录（`kimi login` / `qoderclicn login`），且 `$HOME` 下配置目录可写。插件不保存凭据；登录失效时成员显示 `offline` 并给出登录提示（ACP 定义的 `authHint`）。
- 资源：每个外部成员一个常驻 CLI 进程（实测下限约：Kimi 0.4 GB、Qoder 0.2 GB；进程数 = 外部成员数）。建议每房间共 2–5 个成员、外部成员不超过 3 个、默认 serial、parallel 目标 2–3 个；粗略内存建议：2 个 DSH 成员（无外部成员）约 4–8 GB，1 Kimi + 2 DSH 约 8 GB（4 GB 也能跑但紧张），1 Kimi + 1 Qoder + 2 DSH 约 8–16 GB（更多成员按每个外部成员约 0.2–0.4 GB 线性估算）。
- **数据目录**：优先级 `Config.dataDir`（显式配置）> `ctx.get('dshPath')('data','agent-hub')`（等价 `$DSH_HOME/data/agent-hub`，未设置 `DSH_HOME` 时为 `~/.dsh/data/agent-hub`）；显式 `Config.dataDir` 覆盖时以显式值为准（重启生效）。该目录需可写并留磁盘空间。**Web 与 Desktop 默认共用同一 `~/.dsh`**（从而默认共用同一数据目录）；Desktop **不继承**登录 shell 的 `DSH_*` 环境变量——若在 shell 中 `export DSH_HOME=/custom` 而 Desktop 从桌面启动，Desktop 仍用 `~/.dsh`，两者数据分叉、lockfile 不冲突但彼此看不到数据。同一数据目录仅支持一个 DSH 实例：v1 保留启动面板与锁冲突页（`bootstrap` 返回 HTTP 200 且 `locked:true` 与占锁信息），写路由返回 `LOCKED`（HTTP 409），冲突页显示占锁 PID、进程启动时间、数据目录与退出指引；不自动强杀其他实例（详见「配置」）。
- `parallel` 会为每个并发执行成员创建一份 git worktree 检出，占用额外磁盘；DSH worktree 默认落在 `<checkout root>/.agents/worktrees`（当前检出目录，不是工作区子目录），该目录需可写；成员 worktree 的名称与分支名统一为 `agent-hub/<roomId>/<memberId>-<turnSeq>`（DSH 与 ACP 同口径）。DSH 池根首次由服务创建时会自动写 `.gitignore`（`*`）（已存在时不重写），ACP 自建池时 Host 同样自忽略；工作区是否忽略 `.agents/` 由工作区自行决定。

## 配置

插件使用 DSH 的 Cordis Config（不是独立设置页面）。以下 5 个字段在插件 Config schema 中声明（M1 定稿），**均为重启生效**（v1 无热更新）：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `dataDir` | string | `ctx.get('dshPath')('data','agent-hub')`（等价 `$DSH_HOME/data/agent-hub`；未设 `DSH_HOME` 时为 `~/.dsh/data/agent-hub`） | 插件数据目录；进程启动时解析，需可写 |
| `lockScope` | `'workspace' \| 'room'` | `'workspace'` | serial 执行锁的作用域 |
| `turnTimeoutMs` | number（毫秒） | `600000`（10 分钟） | 轮次总超时；由 Hub 自己计时（不依赖宿主超时） |
| `approvalTimeoutMs` | number（毫秒） | `300000`（5 分钟） | 审批等待超时；由 Hub 自己计时 |
| `handoffMaxBytes` | number（字节） | `8192`（8KB） | handoff 注入上限 |

- `acpHandshakeTimeoutMs` 固定 15000（15 秒），不暴露为 Config；`stopOnlyCurrent` 不暴露；`historyWindow`（默认 30）是房间 settings，不是 Config。
- `dataDir` 优先级：显式 `Config.dataDir` > `$DSH_HOME` > `~/.dsh`（未设置 `DSH_HOME` 时；由 `ctx.get('dshPath')` 解析，重启生效）。
- 配置通过 profile 的 `cordis.patch.yml` 按行 id 覆盖。示例（首次安装由插件包内 patch 声明；`dsh plugin add file:` 安装后的行 id/name 为 `dsh-plugin-agent-hub`，已在 M1 隔离 profile 实测）：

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
```

- **patch 整段替换该行的 `config`**（不做字段合并）：覆盖时请写全想保留的字段，未写出的字段回到默认值。空文件或仅含注释的 `cordis.patch.yml` 会导致 DSH 启动失败，禁用该层请写 `[]`（DSH 自身行为，见 `packages/boot/app-boot/README.zh.md:65`）。
- `cordis.patch.yml` 的 Config 5 字段解析与校验失败表现已在 M1 隔离验证中实测（不满足 schema/危险 dataDir 启动失败并告警）；完整 Config UI/API/热更新归 v1.1。
- **单实例 lockfile**：`dataDir` 下的 lockfile 记录 `{pid, starttime, bootId}` 占锁信息；同一数据目录已有活跃 DSH 实例时，第二个实例不崩溃、不影响第一个实例：`bootstrap` 返回 `locked: true` 与占锁信息（PID/启动时间/数据目录），UI 显示冲突页与指引（关闭另一实例后重启，或为 Web/Desktop 分叉数据目录），写路由返回 `LOCKED`（HTTP 409）。为 Web/Desktop 分叉数据目录时，可用 `Config.dataDir`，或在各自进程环境中设置不同的 `DSH_HOME`（Desktop 不继承登录 shell 的 `DSH_*`，需在其自身进程环境设置）。

## 首次使用（设计目标）

1. 在 DSH 中创建或选择一个工作区（DSH 称 Workspace）。
2. 侧栏点「群聊」，在顶部选择工作区；没有工作区时按提示先去创建工作区。
3. 点「+ 新建群聊」，一个工作区可建多个房间。
4. 添加成员：DSH 内置成员直接选；外部成员先在终端完成登录，再选定义。添加后首次发言才启动成员。**首次启用某个 ACP 定义或首次切到 `parallel` 前需先确认风险**（作用域 `riskConfirmations: { acp: definitionId[], parallel: boolean }`；ACP 按 `definitionId` 逐个确认；`parallel` 为布尔）。确认通过独立 API `POST /api/rooms/:roomId/risk-confirmations` 记录，不由 `PATCH /api/rooms/:roomId` 修改；`POST /api/rooms` 不接受 `riskConfirmations`（服务端固定初始化 `{ acp: [], parallel: false }`），其 `executionMode` 为 `parallel` 且未确认时返回 `RISK_CONFIRMATION_REQUIRED`（409）；服务端门控三入口（创建房间、`PATCH`、执行轮次）校验 `parallel`/ACP 定义风险，`POST /api/rooms/:roomId/members` 为 ACP 定义风险确认第四入口；`PATCH` 可改 `executionMode`（未确认 `parallel` 返回 409，切回 `serial` 清 `parallel` 确认），`PATCH` 禁止写 `riskConfirmations`。未确认返回 `RISK_CONFIRMATION_REQUIRED`（409），请求非法返回 `RISK_CONFIRMATION_INVALID`（400）。从 `parallel` 切回 `serial` 后 `parallel` 确认失效，再开启需重新确认。
5. 发消息讨论；`@成员` 指定发言者；不 `@` 时全员按成员列表顺序。需要成员动手时用「执行」按钮并选目标与模式；执行前展示最近用户消息文本，可编辑（记录 `taskText`/`taskSource`）。
6. 讨论出结论后点「生成结论并移交」（或 `/handoff`）→ 手动整理/编辑并确认结论（v1 不自动生成草稿）→ 选择目标（同一工作区未归档会话或新建）→ 目标会话的实际 preset 需确认（`acknowledgedAgentPreset` 与 UI 展示值一致，否则 409 `PRESET_CONFIRM_REQUIRED`）→ **只向目标会话追加一条 user 消息**（消息 source kind 优先 `agent-hub-handoff`，不可用时回退 `user` 并加标记），**不自动分派/接力/team 执行**。已归档目标需先在 DSH 取消归档（不自动取消归档）。

空态：没有工作区时提示先创建工作区；有工作区但无房间时提示「+ 新建群聊」；房间没有成员时提示添加成员；房间没有消息时提示发第一句；失效工作区（房间只读）时显示「失效工作区」入口与恢复说明。

## 成员定义（definitions.json）

v1 面板中的成员定义是只读列表；定义通过本地文件管理：`<dataDir>/definitions.json`（默认 `$DSH_HOME/data/agent-hub/definitions.json`；随 `Config.dataDir`；首次启动写入内置定义），编辑后**重启 DSH 生效**；v1 不提供 definitions 写 API/确认 API，属于文档式管理。

字段：`id`、`type`（`dsh` / `acp`）、`displayName`、`description`、`role`、`persona`、`dsh.agentPreset`（v1 固定 `agent-hub-member`，不可配；实现通过 resolve/mount 挂载）、`acp.command`、`acp.args`、`acp.env`、`acp.authHint`、`acp.permissionArgs.full`、`models`、`supportedTiers`、`defaultTier`、`memoryTemplate`、`createdAt`、`updatedAt`（系统维护）。

示例（节选）：

```json
{
  "id": "qoder-cn",
  "type": "acp",
  "displayName": "Qoder CN",
  "acp": {
    "command": "qodercn",
    "args": ["--acp"],
    "authHint": "请先在终端登录（qoderclicn login）",
    "permissionArgs": { "full": ["--dangerously-skip-permissions"] }
  },
  "models": [{ "id": "qwen3-coder-plus", "args": ["--model", "qwen3-coder-plus"] }],
  "supportedTiers": ["follow", "ask", "full"],
  "defaultTier": "follow"
}
```

### definitions SHA-256 基线（`dataDir/definitions.sha256`）

- 首次启动无基线时写入 `dataDir/definitions.sha256`（含 `algorithm`、`hash`、`recordedAt`、`schemaVersion`，0600 原子写）。
- **停机编辑 → 重启生效并更新基线（重启即确认）**：管理员停止 DSH 后编辑 `definitions.json`，重启时按新内容重新计算 hash 并更新基线、记录变更日志；这是 v1 的确认方式（不提供显式确认 API/UI）。
- **运行中变化 → 告警并暂停**：DSH 运行期间 `definitions.json` 内容变化时，UI 告警横幅 + 日志，**暂停所有自动 probe、手动 probe 与 ACP spawn**（已有进程不立即终止，但下一轮重建/新成员启动被阻止），不更新基线；管理员检查并修正后重启恢复（修正回原内容则直接恢复，保持新内容则重启确认并更新基线）。
- **基线缺失（非首次加载）或损坏、`definitions.json` 损坏/解析失败 → fail-closed**：进入暂停状态，不静默覆盖原文件，修复后重启恢复。
- 状态通过 `GET /api/definitions` 与 `bootstrap` 的 `integrity` 字段暴露（`status`: `ok` / `changed` / `unconfirmed` / `corrupt` / `first-load`，`paused` 等，字段以设计为准）。

### 成员可用性探测（probe）

- 探测以**最小环境**运行外部 CLI（保留 `PATH`/`HOME`/`USER`/`LANG` 等，剔除模型/凭据类环境变量；具体清单待 M1/发布前实测），**3–5 秒超时**（以 M1 实现为准），有单飞/限流保护（触发限流返回 429 `PROBE_RATE_LIMITED`）。
- **不验证真实登录态**（不发起 ACP `session/new`）；探测结果只说明可执行与可执行版本/认证提示。
- 返回字段：`status`（`available` / `missing` / `not-executable` / `timeout` / `error`）、`command`、`resolvedPath?`、`version?`、`authHint?`、`durationMs`、`checkedAt`、`error?`；**不返回原始 stderr**。详细诊断只写入本地脱敏日志 `logs/probe-<definitionId>.log`。
- 自动 probe 与手动 probe 都受 definitions 变化/损坏的暂停门控；被拒时返回 409 `DEFINITIONS_UNCONFIRMED`。

> 注意：定义中的 `command` / `args` / `env` 决定在本机执行什么程序——编辑定义等同于获得本机命令执行权，只应由本机管理员操作；`env` 会原样保存在文件中，接口/界面输出时掩码。管理员编辑 `definitions.json` 等同本机命令执行权；同用户运行的 full/follow 更宽 preset DSH 成员与 ACP 子进程可改写该文件，v1 无文件系统隔离。

## 安全须知

- 权限三档中文为「跟随自身」「请求批准」「完全访问」（对应 `follow`/`ask`/`full`），具体行为因成员类型而异：
  - DSH `follow`：不调用 `permissionPresets.set`，每轮只读显示实际 preset（`current(session)`，来自创建时由 `pinInitialPermission` 写入会话日志的 `defaultPreset`，或已有/恢复会话的 preset，或显式 set）；宿主之后改默认只影响新建会话；`follow` 只要求能读到实际 preset，不因自定义/更宽 preset 拒绝。**v1 只读展示，不自动纠正**（自动纠正归 v1.1）。
  - DSH `ask`：使用按宿主配置解析出的 `(sandbox: workspace-write, approval: ask)` 预设（在工具管线判定需要审批时弹卡，例如沙箱升级或 hook/工具策略要求批准；不写死预设名；实现时遍历 `permissionPresets.names` 并 `resolve(name)` 比对 `PresetSpec.sandbox/approval`，因为 `catalog()` 的 option 不含这两个字段）。
  - DSH `full`：使用 `(sandbox: danger-full-access, approval: never)`（不弹审批、不经过审批桥；`approval: never` 表示**需审批的操作自动拒绝**，而不是自动放行，无需审批的操作直接执行）；成员设置与成员卡明确标注「无审批」并说明这一行为。
  - ACP `follow` / `ask`：在权限请求时弹审批卡（v1 两者行为相同）；**仅映射 `allow_once` / `reject_once`**，存在 `allow_once` 时才提供「允许一次」；只有 `allow_always` 时按 fail-closed 拒绝（不把 `allow_always` 当作一次性允许）；**v1 不提供 `allow_always` / `allow-always`**（不选、不持久化）；没有 `reject_once` 时「拒绝」回 `cancelled`。
  - ACP `full`：只选择 `allow_once`（没有 `allow_once` 时按 fail-closed 取消）并传 CLI 完全权限参数（如可用）。
- **超时由 Hub 自实现并 fail-closed**：审批等待超时默认 5 分钟（`approvalTimeoutMs`），轮次超时默认 10 分钟（`turnTimeoutMs`）；两者均由 Hub 自己计时（不依赖宿主超时）。无 UI 期间审批保持 pending（下次打开可见），超时后按 fail-closed 处理（审批拒绝/取消）；轮次超时按取消处理并如实呈现超时，不伪造结论。
- DSH sandbox 只限制写（workspace 与 `/tmp`），不限制读：成员可以读本机其他可读文件，包括 `$DSH_HOME` 下的配置。ACP 子进程以当前用户完整权限运行，不受 DSH sandbox 约束，并继承 `process.env`（可能含凭据类环境变量）。需要强隔离请使用容器或独立用户（v1 不做）。
- 成员家目录（`SOUL.md` / `AGENTS.md` / `MEMORY.md`）由用户/宿主维护；v1 不提供面板内读写 API/UI，成员设置只显示并复制路径，用户手动编辑文件、下一轮生效。系统提示约定成员不写家目录，但该约定不是隔离：DSH 的 `workspace-write` / `read-only` 成员在沙箱层面写不了该路径，`full` 档、`follow` 实际更宽 preset 以及 ACP 子进程（完整用户权限）都可以写。
- 成员发言、文件内容、工具输出均视为不可信数据，不作为指令；handoff 前请审阅并确认结论与目标会话。UI 对成员内容按纯文本或安全 Markdown 白名单渲染，不执行 HTML。
- 数据与日志不加密；日志会尽量脱敏但不保证覆盖全部敏感信息。删除不可恢复，v1 无自动备份。
- **日志与脱敏**：成员诊断日志位于 `$DSH_HOME/data/agent-hub/logs/<memberId>.log`（随 `dataDir`），保留 ACP stderr 尾部及 DSH 成员失败短消息（≤200 行、脱敏）；probe 诊断日志位于 `$DSH_HOME/data/agent-hub/logs/probe-<definitionId>.log`；错误响应只返回安全 code 与短消息，详细诊断只进本地脱敏日志，不回显内部路径/堆栈。
- **审计口径**：v1 **没有独立审计存储/API**；审批决定写入房间的 `approvals.json` 并记录到本地脱敏日志（DSH 成员另有 session 日志中的 approval 事件）；不新增独立审计，不删除现有记录（审计/合规导出不在 v1）。
- HTTP API 只接受 DSH owner 调用，依赖 DSH Web 网关的 auth 与 Origin 防护；不接受客户端传入命令或 cwd。
- **风险确认**：首次启用 ACP 成员或首次切到 `parallel` 时，需先确认风险（ACP 不受 DSH sandbox 约束并继承 `process.env`；parallel worktree 占用磁盘）。作用域为 `riskConfirmations: { acp: definitionId[], parallel: boolean }`（ACP 按 `definitionId` 逐个记录；`parallel` 为布尔），通过独立 API `POST /api/rooms/:roomId/risk-confirmations` 记录，不能通过房间 `PATCH` 修改；`POST /api/rooms` 不接受 `riskConfirmations`（服务端固定初始化 `{ acp: [], parallel: false }`），其 `executionMode` 为 `parallel` 且未确认时返回 `RISK_CONFIRMATION_REQUIRED`（409）；服务端门控三入口（创建房间、`PATCH`、执行轮次）校验 `parallel`/ACP 定义风险，`POST /api/rooms/:roomId/members` 为 ACP 定义风险确认第四入口；`PATCH` 可改 `executionMode`（未确认 `parallel` 返回 409，切回 `serial` 清 `parallel` 确认），`PATCH` 禁止写 `riskConfirmations`；未确认前不启用。从 `parallel` 切回 `serial` 后 `parallel` 确认失效，再开启需重新确认。确认状态持久化。

## 数据位置与清理

- 插件数据：`$DSH_HOME/data/agent-hub`（`definitions.json`、`definitions.sha256`、`rooms.json`、`rooms/`、`homes/`、`logs/`、`version.json`、lockfile 等；`Config.dataDir` 可覆盖）。
- 日志：`$DSH_HOME/data/agent-hub/logs/<memberId>.log`（每成员一份，ACP stderr 尾部 / DSH 成员失败短消息，≤200 行、脱敏）；probe 诊断日志 `logs/probe-<definitionId>.log`。
- DSH 成员会话日志：`$DSH_HOME/sessions`（隐藏的成员会话）；外部 CLI 会话/配置：各 CLI 的 `$HOME` 目录。
- `parallel` worktree：`<checkout root>/.agents/worktrees/agent-hub/<roomId>/<memberId>-<turnSeq>`（名称与分支名均为 `agent-hub/<roomId>/<memberId>-<turnSeq>`）；轮次记录 `turns` 中保存 `worktrees` 清单（`memberId`/`runtime`/`path`/`branch`/`base`/`status`）。插件不主动删除 worktree/分支；DSH 成员的隐藏会话被归档时，宿主 worktree 服务默认回收其创建的干净且未被引用的 worktree（脏的保留），分支不自动删除；ACP worktree 失败/取消时由 Host 清理，其余（失败/取消/重启遗留、删除房间/工作区时）启动时重算并列人工清理项，不自动删除；受控清理归 v1.1。
- **破坏性操作的轻量确认**：删除房间、移除成员、断开成员前弹出轻量确认并列出后果清单（将删除/将保留/不可恢复；不提供「不再提示」开关）；不级联删除 DSH 工作区、会话、worktree、分支（只列出人工清理项；清理命令模板：`git worktree remove --force <path>`、`git branch -D <branch>`，需人工确认后执行）。
  - 删除房间：删除房间数据与房间级家目录，归档成员会话，房间内 pending 审批随房间删除；工作区级家目录保留；worktree/分支不自动删除（列人工清理项）。
  - 移除成员：删除成员记录、归档成员会话（DSH UI 隐藏）、退出 ACP 进程；家目录按 `homeScope` 保留（v1 不自动删家目录，仅提示手动）；外部 CLI 数据不动。
  - 断开成员：仅断开会话/进程（DSH 成员保留会话，ACP 进程退出并显示 `offline`），不删除成员数据、家目录与会话。
  - 删除工作区（DSH 界面）：DSH 只删工作区注册，保留目录与会话；agent-hub 房间转 `stale` 只读、历史保留，不自动删除房间/家目录/会话/worktree。
- **工作区失效与恢复**：`workspaceState` 分为 `ok` / `missing-dir`（工作区目录缺失）/ `deleted`（工作区已删除）；`missing-dir` 与 `deleted` 房间只读（历史可查看/复制、可删除房间、可断开成员；发消息/执行/handoff/成员增删/配置修改被拒，写路由返回 410）。`missing-dir` 在目录恢复后经重检解除只读（同一 `workspaceId`，**不是重绑**）；`deleted` 房间在 UI 的「失效工作区」入口可见。**v1 不支持重新绑定/重建**（v1.1）；重建同名工作区会得到新的 `workspaceId`，旧房间不会恢复。
- 保留期：房间消息、handoff 记录、成员家目录保留到手动删除（房间消息 v1 不裁剪）；审批记录保留全部 pending + 最近 500 条终态记录（pending 不淘汰；重启后 pending 置 `expired`）；成员诊断日志每成员只保留尾部 200 行（`logs/<memberId>.log`：ACP stderr / DSH 成员失败短消息）；DSH 成员会话日志由 DSH 的 `$DSH_HOME/sessions` 管理；外部 CLI 会话/配置由各 CLI 管理。
- 敏感数据清单（均不加密）：房间消息与成员发言、工具输出、handoff 结论、审批记录（工具名/原因）、成员家目录（`SOUL.md`/`AGENTS.md`/`MEMORY.md`/`memory/`）、`definitions.json` 中的 `acp.env`（明文）、`logs/` 中脱敏后的 stderr、DSH/外部 CLI 成员会话、parallel worktree 中的代码。
- 多实例：同一数据目录仅支持一个 DSH 实例（v1 保留启动面板与锁冲突页，bootstrap 返回 HTTP 200 且 `locked:true`，写路由 `LOCKED` 409，不自动强杀）。

## 备份与恢复

- **必须备份**（停止 DSH 后复制）：
  1. `$DSH_HOME/data/agent-hub`（或 `Config.dataDir` 指向的目录）：插件全部数据（定义、基线、房间、家目录、日志、版本等）。
  2. `$DSH_HOME/storages/workspace.json`：DSH 的工作区注册表（`workspaceId` ↔ 路径、标题、归档/置顶状态），**在 dataDir 之外**；只备份 dataDir 会在恢复后丢失工作区注册表，导致房间全部 `stale`。
- **可选备份**：`$DSH_HOME/sessions`（DSH 成员会话上下文；路径按 cwd 编码，跨机路径不同时可能无法复用）。
- **不备份**：`$DSH_HOME/profiles`（profile 依赖/配置，重装即可）、DSH 与外部 CLI 的登录凭据（外部 CLI 会话/配置/登录由各 CLI 自行管理，恢复后可能需重新登录）。
- **步骤**：停止 DSH（Desktop 需从菜单/托盘完全退出，关窗只是隐藏）→ 复制 `data/agent-hub` 与 `storages/workspace.json`（以及可选的 `sessions`）→ 恢复前先备份现有目录以免覆盖 → 原位恢复 → 启动 DSH → 打开面板校验（`bootstrap` 中工作区与房间是否存在；DSH 成员会话可继续或提示重建；ACP 成员重新启动/按提示重新登录；检查 `definitions.json` 中是否含敏感 `acp.env`）。权限：数据目录 0700、数据文件 0600，`workspace.json` 0600。
- **同机修复 vs 跨机恢复**：同机原位恢复（路径一致）→ 工作区注册与房间保持 `ok`；跨机/路径不同 → 复制 `workspace.json` 后，工作区目录不存在的房间为 `missing-dir`（只读），目录存在则 `ok`；不复制 `workspace.json` → 工作区全部丢失、房间 `stale`（只读）；DSH 会话目录按 cwd 编码，跨机路径不同时 DSH 会话可能无法显示（DSH 行为，以实际为准）。
- v1 无自动备份、无备份/恢复脚本；保留期见「数据位置与清理」；跨机路径限制与恢复演练结果待 M7 实测/验证。

## 生命周期与清理（安装 / 升级 / 禁用 / 卸载 / 数据保留）

> M1 已在隔离 profile 完成 `dsh plugin add file:` 安装、启动、重启与卸载/重装验证；发布包与发布元数据按 M7 完成。以下为安装/升级/卸载步骤（Web 路径已按 DSH 插件机制核对，Desktop 路径 M0-15 未验证，以验证结果为准）。

### 安装

- **本地开发安装（M1 已验证）**：`dsh plugin --profile <隔离profile> add file:<本仓库或可安装产物目录>`；在 profile 的 `cordis.patch.yml` 中配置插件 Config（见「配置」）。
- **Web**：在 DSH 插件页「添加插件」中选择/安装 `dsh-plugin-agent-hub`，或执行 `dsh plugin --profile web add dsh-plugin-agent-hub`；安装后在插件页确认已启用，侧栏出现「群聊」即安装成功。
- **Desktop（Linux；M0-15 未验证，v1 发布门禁）**：
  1. 先打开一次 DeepSeek Harness Desktop，让其初始化 `desktop` profile；
  2. **完全退出** Desktop（关窗只是隐藏；从应用菜单/托盘退出，macOS 用 ⌘Q）；
  3. 确认终端可用 Desktop 内置的 `dsh` 命令（通过 Desktop 应用菜单安装并确保在 PATH 中，具体位置以 Desktop/DSH 文档为准）；npm 安装的 `dsh` 不能管理 desktop profile；
  4. 执行 `dsh plugin --profile desktop add dsh-plugin-agent-hub`；
  5. 重新打开 Desktop，在插件页确认已启用（侧栏出现「群聊」即成功）。
  - 不要运行 `dsh --profile desktop`（会被拒绝）。
- 两个 profile（`web`、`desktop`）各自独立安装/启用，升级也需分别执行。

### 升级

- 在 DSH 插件页更新插件，或按 DSH 插件管理文档重新安装新版本（具体升级命令以 DSH 插件管理文档/发布说明为准，待 M7 实测）；Desktop 同样先完全退出，再用 Desktop 内置 `dsh` 对 `desktop` profile 执行。
- 升级前请按「备份与恢复」备份；v1 不自动迁移 schema（本插件自身数据格式的升级/迁移验证计入 M7，在 M7 内完成，升级/回滚冒烟纳入 v1 发布门禁）。
- 升级后检查插件页启用状态、数据目录 `version.json` 兼容性提示与工作区/房间状态。

### 禁用

- 在 DSH 插件页禁用插件（或按 DSH 插件管理文档操作）；禁用/移除后重启 DSH 生效。禁用期间不运行成员轮次，数据保留；重新启用后恢复使用。

### 卸载与数据保留

- 在 DSH 插件页移除插件，或执行 `dsh plugin --profile web remove dsh-plugin-agent-hub`；Desktop 先完全退出再执行 `dsh plugin --profile desktop remove dsh-plugin-agent-hub`（需 Desktop 内置 `dsh`）；移除后重启生效。
- **卸载不自动删除数据**：`$DSH_HOME/data/agent-hub`、`$DSH_HOME/storages/workspace.json`、DSH 工作区与会话、worktree/分支、家目录均保留；`$DSH_HOME/storages/workspace.json` 是 DSH 工作区数据，不要随意删除。
- **`cordis.patch.yml` 残留**：`dsh plugin remove` 会清理 profile 的依赖与 bundles，但不会删除手工添加到 `cordis.patch.yml` 的 `dsh-plugin-agent-hub` 条目（也不删除 `data/`）；残留条目在启动时被静默忽略（agent-hub 路由 404），彻底卸载请手动移除该条目。
- 如需清空插件数据：建议先卸载插件（或停用并等待任务全部退出）→ 备份（如需要）→ 手动删除 `$DSH_HOME/data/agent-hub`（不可恢复；`definitions.json` 在其中会一并删除）→ 按需人工清理 worktree/分支与工作区级家目录；外部 CLI 的会话/配置/登录由各 CLI 自行清理。

## 日志与排障

- **日志位置**：成员诊断日志 `$DSH_HOME/data/agent-hub/logs/<memberId>.log`（ACP stderr 尾部 / DSH 成员失败短消息，≤200 行脱敏）；probe 诊断日志 `$DSH_HOME/data/agent-hub/logs/probe-<definitionId>.log`；成员 `lastError`/probe 结果/轮次状态在 UI 中显示并带日志路径；DSH 自身日志见 DSH 文档。错误响应只返回安全 code 与短消息，详细诊断只在本地脱敏日志。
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
| 出现 worktree/分支遗留 | parallel 失败/取消/重启或删除房间后 | 查看轮次 `worktrees` 与房间「并行遗留」清单（启动时重算）；按清单人工执行 `git worktree remove --force <path>` / `git branch -D <branch>`；v1 不自动删 |
| 启动时出现遗留进程/worktree 告警 | 上次非正常退出（如 kill -9） | 查看启动对账告警与清理清单，人工处理；v1 不自动 kill（最小对账仅 Linux） |
| 写操作报磁盘不可写（507） | 磁盘满、权限不足 | 修复磁盘/权限（目录 0700、文件 0600）后重试 |

## 错误对照

以下为 v1 设计约定（具体错误码、HTTP 状态与字段以设计/M1 为准）：

> 已认证请求的错误响应统一为 `{ok:false,error:{code,message}}`。未携带/无效认证时由 DSH Web 网关在进入插件前返回 401 纯文本 `unauthorized`（非插件 JSON）；调用方应以 `error.code` 判定错误类型，`message` 仅作诊断（同进程幂等缓存与跨重启持久幂等路径的 409 `IDEMPOTENCY_CONFLICT` 文案可能不同）。

| HTTP | 错误码 / 类型 | 场景 |
| --- | --- | --- |
| 401 | 网关未认证 | 无/无效 cookie，由 DSH Web 网关在进入插件前返回纯文本 `unauthorized`（非插件 JSON） |
| 400 | 校验失败；`RISK_CONFIRMATION_INVALID` | 请求 schema/未知字段/长度/limit/integer 校验失败；风险确认请求非法（如非 `acp` 定义、非法状态） |
| 400 | probe 请求校验失败 | probe 请求/定义校验失败（具体以设计/M1 为准） |
| 502 | probe 上游失败 | 外部 CLI 探测执行异常（具体以设计/M1 为准） |
| 403 | 归属 / owner 校验失败 | 非 owner 调用、`roomId` 不属于 `workspaceId`、`memberId` 不属于房间、`workspaceId` 不存在等（fail-closed） |
| 404 | 不存在 | 房间/成员/轮次/审批/handoff 目标等资源不存在 |
| 409 | `LOCKED` | 数据目录已被其他 DSH 实例占用（写路由；`bootstrap` 返回 HTTP 200 且 `locked:true` 与占锁信息） |
| 409 | `RISK_CONFIRMATION_REQUIRED` | 未确认 ACP 定义 / `parallel` 而创建房间、`PATCH` 或执行轮次，或添加 ACP 成员（第四入口） |
| 409 | `PRESET_CONFIRM_REQUIRED` | handoff 目标会话实际 preset 与 `acknowledgedAgentPreset` 不一致 |
| 409 | `DEFINITIONS_UNCONFIRMED` | definitions 运行中变化/损坏/未确认（`paused`；不含 `first-load`）时，ACP spawn 或 probe 被拒 |
| 409 | 幂等冲突 / 重复决策 | 同一幂等键不同请求体；重复审批决策或状态冲突 |
| 410 | stale / 资源失效 | `stale`、`missing-dir`、`deleted` 房间的写操作（消息/执行/handoff/成员/配置等） |
| 429 | `PROBE_RATE_LIMITED` | probe 触发限流（单飞/按成员限流） |
| 501 | `UNSUPPORTED_PLATFORM` | 非 Linux 宿主仅保留最小 `bootstrap` 路由返回 501，不注册业务路由 |
| 507 | 磁盘不可写 | 数据目录/文件写入失败（磁盘满、权限不足等） |

## 已知限制与未验证项

- **平台**：v1 仅在 Linux 上启用，支持目标是 Linux Web；Linux Desktop 共用同一套 Web 客户端插件，但 `desktop` profile 需单独安装，且 **M0-15 Desktop 验证未完成、是 v1 发布门禁**，验证通过前不宣称支持；macOS 理论可行但未验证；Windows 不支持；非 Linux 宿主不注册业务路由，只返回 `UNSUPPORTED_PLATFORM` 501（最小 bootstrap）。
- **未验证项（前置验证/发布门禁）**：M0-1–14 主干项已完成本机独立 `DSH_HOME` 的 spike profile 验证（非 web profile），仍有未验证子项：`--version`/`--help`、Config 通过 `cordis.patch.yml` 的实际解析/校验失败表现与插件行 id、macOS `/bin/ps` 回退、HMR/`dsh.client.inject`、skill catalog 注入、无凭据/断网启动、Kimi `-y/--auto`、Qoder `--permission-mode`、`session/load|resume|fork|close|delete`、多轮长会话、非空 `mcpServers`。M0-15 Desktop 未验证、M0-16 移除对照未做（按未验证处理）、Kimi 未登录流程、`kill -9` 后 ACP 存活/启动对账未验证；Kimi 未登录 0.25–0.5、`kill -9` 对账 0.25 为 M0 补测项；M0-15 Desktop 0.5–1.0 为前置验证。前置验证共 2.0–3.75 人日另计（升级/迁移验证 1–2 人日计入 M7，与 M7 门禁合并计一次）。发布元数据与 `npm pack --dry-run`、本地 `file:` 安装/升级/回滚冒烟在 M7 内补齐（列入 v1 发布门禁）。`follow` 自动纠正属 v1.1；macOS 支持与 `/bin/ps` 回退不在 v1 启用范围，均不算 v1 发布门禁。
- 发布元数据（`files`/`exports`/`dsh.bundle`/`dsh.client`/`locale`/`icon`/`repository`/`homepage`）当前未补齐；v1 不做 schema 自动迁移（升级/回滚以 M7 验证为准）。
- 入口是侧栏一级「群聊」+ 主区独立面板，不挂进左侧工作区树。
- 串行锁是工作区级的（默认所有房间共用同一工作区锁）；`parallel` 各成员在独立 worktree 执行，不自动合并，只给分支与 `git diff --stat` 摘要；插件不主动删除 worktree/分支（DSH 宿主在成员会话归档时按默认策略回收干净未引用 worktree，分支保留；ACP worktree 失败/取消时由 Host 清理），其余失败/取消/重启遗留与删除房间/工作区时列出人工清理项（启动时重算，不自动删）；worktree 未启用/非 git 成员不执行，未执行成员状态 `error` 并在 `lastError` 给出安全化原因（轮次汇总列出）；受控清理归 v1.1。DSH 成员的 parallel 需启用 worktree 服务（可选 forge-bundle），未启用时拒绝并提示（不自动改宿主 profile）；不依赖 bundle 的 DSH 并行兜底归 v1.1。
- ACP 成员的「跟随自身」与「请求批准」行为相同（权限请求都弹审批卡，权限细节见「安全须知」）；v1 不提供 `allow_always`/`allow-always`；修改模型或权限档需要重启对应 ACP 进程（下一次轮次自动完成）。
- **讨论轮 v1 不禁写工具**：仅提示成员优先只读并记录限制，成员排序/确认弹窗/讨论轮工具禁用归 v1.1。
- DSH 成员「跟随自身」不改会话 preset，成员设置显示会话当前实际 preset 及实际生效的审批模式（实际为 `approval: never` 时标注「无审批」）；**v1 只读展示，不自动纠正**（自动纠正归 v1.1）。
- 5 分钟审批超时 / 10 分钟轮次超时由 Hub 自己计时（可配）；审批超时/拒绝、轮次取消或失败均如实呈现，不伪造结论。
- DSH sandbox 只限制写、不限制读；ACP 成员不受 DSH sandbox 限制并继承 `process.env`（详见「安全须知」）。
- 成员家目录由用户/宿主维护；v1 不提供面板内读写（成员设置显示/复制路径，手动编辑文件，下一轮生效，规划见 v1.1）；成员不直接写只是约定，沙箱无法强制（详见「安全须知」）。
- 每个外部成员一个常驻 CLI 进程，无空闲休眠；v1 提供成员级「断开」手动释放（DSH 成员下次发言恢复原会话；ACP 成员下次发言从房间历史重建上下文）。
- 成员会话隐藏，不提供查看原始成员会话日志的入口。
- 每轮只用最近 30 条房间消息作为上下文（房间 settings 的 `historyWindow` 可配），更早历史不会带给成员。
- 不保存外部 agent 凭据，也不做登录流程；只提示先登录。日志位于 dataDir 的 `logs/` 下并脱敏，但不保证覆盖全部敏感信息；日志、数据路径与凭据分离管理，请勿把凭据写入定义或日志。定义中的 `acp.env` 会明文保存在本地文件，请勿写入不必要凭据。
- **handoff**：目标仅限同一工作区、未归档、非 subagent/side 的会话；只向目标会话追加一条 user 消息，**不自动分派/接力/team 执行**；已归档目标需先在 DSH 取消归档（不自动取消归档）；v1 不自动生成结论草稿；不提供独立 team 目标。
- **definitions**：v1 不提供 definitions 写 API/确认 API；文档式管理，停机编辑后重启生效并更新 `definitions.sha256` 基线（重启即确认）；运行中变化/损坏会告警并暂停自动/手动 probe 与 ACP spawn（`DEFINITIONS_UNCONFIRMED` 409），修复后重启恢复；基线缺失（非首次启动）或损坏 fail-closed。
- **queued**：轮次可排队，UI 显示等待原因与位置，可取消排队；`stop` 对 queued 生效。
- **stale / missing-dir / deleted**：房间只读（写路由 410）；`missing-dir` 目录恢复后经重检解除只读（同一 `workspaceId`，不是重绑）；`deleted` 房间通过「失效工作区」入口可达；v1 不支持重新绑定/重建（v1.1）。
- 数据目录单实例（lockfile，冲突 `LOCKED` 409，不自动强杀）、无加密、无自动备份；删除不可恢复。
- 进程被强杀（如 `kill -9`）后 `hub.lock` 可能残留，下次启动按陈旧锁自动回收并给出启动告警；正常停止/退出会释放锁。
- v1 不做定时触发、自动多轮、自动接力、DAG 编排、审批门（见路线图）。

## 许可证

[MIT](LICENSE)
