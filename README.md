# DSH Agent Hub（项目级多 Agent 协作插件）

> 状态：**尚无实现代码**；已完成技术验证（Desktop 未验证）。

DeepSeek Harness（DSH）插件，包名 `dsh-plugin-agent-hub`。以项目级群聊为入口的多 Agent 协作：同一项目可以有多个群聊房间，房间不隶属会话；成员（DSH 内置 agent 或外部 ACP CLI agent，如 Kimi Code / Qoder CN）在项目工作目录里讨论并执行；支持每个成员独立的权限三档、serial/parallel 执行、按项目/房间隔离的人格与记忆；讨论结论 handoff 到已有/新建会话（仅限同一项目、未归档、非 subagent/side 的会话），由目标会话及其 team 分派执行。入口为侧栏一级「群聊」+ 主区独立面板。

## 功能概览（v1：群聊视图）

v1 交付群聊视图；成员定义/权限/调度隔离/handoff/人格记忆按可复用模块组织，不承诺独立于群聊的对外 API 或独立视图。

- 项目级群聊房间：一个项目可以有多个房间，房间不隶属任何会话
- 成员：DSH 内置成员 + 外部 ACP 成员（Kimi Code、Qoder CN），支持同类型多实例；成员模型可选（视 DSH 内置成员或 ACP agent 自身能力）
- 每个成员独立的权限档：跟随自身 / 请求批准 / 完全访问（具体行为因成员类型而异，见「安全须知」）
- 执行模式：serial（默认，项目级锁）/ parallel（每个执行成员独立 worktree）
- 结论 handoff 到已有/新建会话（目标仅限同一项目、未归档、非 subagent/side 的会话），由目标会话及其 team 分派执行
- 人格与记忆：全局模板复用，记忆/家目录按项目或房间保存
- 成员级「断开」：手动释放外部 CLI 进程；DSH 成员保留会话，下次发言恢复；ACP 成员下次发言从房间历史重建上下文
- 失败、断开、超时如实呈现，不伪造结论

## 范围与路线图

- **v1**：项目级群聊（讨论、成员执行、手动 handoff）
- **v1.1**：线性任务链（成员之间自动接力）；成员家目录的面板内编辑（受控 API/UI）；DSH 并行 worktree 不依赖可选 bundle 的兜底
- **v2**：DAG、审批门、定时/事件触发

v1.1/v2 是路线图，不属于 v1，不承诺交付时间。

## 系统要求（设计目标）

- DeepSeek Harness `>=0.3.0-rc.4 <0.4`
- Node.js `^24.22.3 || >=26.13.1`（与 DSH 宿主 engines 一致）
- 外部成员：Kimi Code CLI >= 2.10.1（`kimi acp`）、Qoder CN CLI >= 1.2.0（`qodercn --acp`）；需在 PATH 中并已登录
- Linux（v1 目标平台；已完成 M0 技术验证（Desktop 未验证），尚无实现代码）
- 前端：DSH Web 界面及其 Desktop 封装（同一套 Web 客户端插件；Desktop 使用独立的 desktop profile，需单独安装，见「安装」节；Desktop 路径 M0-15 未验证）；TUI / headless 不在 v1 界面范围
- parallel 模式需要项目本身是 git 仓库
- DSH 成员的 parallel 依赖运行环境提供的 worktree 服务（可选 `@deepseek-ai/dsh-experimental-forge-bundle`）；服务不可用时禁用 DSH 成员的 parallel 并提示启用（ACP 的 parallel 不受影响；serial 不需要它）
- ACP 子进程以当前用户权限运行，不受 DSH sandbox 约束（使用外部成员前请了解这一点）

### 资源与登录前置

- 登录：DSH 成员使用 DSH 现有模型配置；外部成员使用前需先在终端完成该 CLI 的登录（`kimi login` / `qoderclicn login`），且 `$HOME` 下配置目录可写。插件不保存凭据；登录失效时成员显示 `offline`。
- 资源：每个外部成员一个常驻 CLI 进程（实测下限约：Kimi 0.4 GB、Qoder 0.2 GB；进程数 = 外部成员数）。建议每房间共 2–5 个成员、外部成员不超过 3 个、默认 serial、parallel 目标 2–3 个；粗略内存建议：2 个 DSH 成员（无外部成员）约 4–8 GB，1 Kimi + 2 DSH 约 8 GB（4 GB 也能跑但紧张），1 Kimi + 1 Qoder + 2 DSH 约 8–16 GB（更多成员按每个外部成员约 0.2–0.4 GB 线性估算）。
- 数据目录：`$DSH_HOME/data/agent-hub`（未设置 `DSH_HOME` 时为 `~/.dsh` 下）需可写并留磁盘空间；同一数据目录仅支持一个 DSH 实例（v1 用 lockfile 拒绝第二实例，设计目标）。
- `parallel` 会为每个并发执行成员创建一份 git worktree 检出，占用额外磁盘；DSH worktree 默认落在 `<checkout root>/.agents/worktrees`（当前检出目录，不是 workspace 子目录），该目录需可写；DSH 池根首次由服务创建时会自动写 `.gitignore`（`*`）（已存在时不重写），ACP 自建池时 Host 同样自忽略；项目是否忽略 `.agents/` 由项目自行决定。

## 首次使用（设计目标）

1. 在 DSH 中创建或选择一个项目（Workspace）。
2. 侧栏点「群聊」，在顶部选择项目；没有项目时按提示先去创建项目。
3. 点「+ 新建群聊」，一个项目可建多个房间。
4. 添加成员：DSH 内置成员直接选；外部成员先在终端完成登录，再选定义。添加后首次发言才启动成员；首次启用 ACP 成员或首次切到 parallel 前需先确认风险。
5. 发消息讨论；`@成员` 指定发言者。需要成员动手时用「执行」按钮并选目标与模式。
6. 讨论出结论后点「生成结论并移交」（或 `/handoff`）→ 手动整理/编辑并确认结论（v1 不自动生成草稿）→ 选择目标（同项目未归档会话或新建）→ 注入。

空态：没有项目时提示先创建项目；有项目但无房间时提示「+ 新建群聊」；房间没有成员时提示添加成员；房间没有消息时提示发第一句。

## 成员定义（definitions.json）

v1 面板中的成员定义是只读列表；定义通过本地文件管理：`$DSH_HOME/data/agent-hub/definitions.json`（首次启动写入内置定义），编辑后重启 DSH 生效。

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

> 注意：定义中的 `command` / `args` / `env` 决定在本机执行什么程序——编辑定义等同于获得本机命令执行权，只应由本机管理员操作；`env` 会原样保存在文件中，接口/界面输出时掩码。管理员编辑 `definitions.json` 等同本机命令执行权；同用户运行的 full/follow 更宽 preset DSH 成员与 ACP 子进程可改写该文件，v1 无文件系统隔离；启动/重载时比对 `definitions.json` 的 SHA-256，变化时告警并暂停未确认定义的自动 probe/进程启动；管理员检查/修正文件并重启 DSH 后恢复。

## 安全须知

- 权限三档因成员类型而异：DSH `follow` 不调用 `permissionPresets.set`，每轮读取会话当前 preset（`current(session)`，来自创建时由 `pinInitialPermission` 写入会话日志的 `defaultPreset`，或已有/恢复会话的 preset，或显式 set）并显示实际值（宿主之后改默认只影响新建会话；`follow` 只要求能读到实际 preset，不因自定义/更宽 preset 拒绝），`ask` 使用按宿主配置解析出的 `(sandbox: workspace-write, approval: ask)` 预设（在工具管线判定需要审批时弹卡，例如沙箱升级或 hook/工具策略要求批准；不写死预设名；实现时遍历 `permissionPresets.names` 并 `resolve(name)` 比对 `PresetSpec.sandbox/approval`，因为 `catalog()` 的 option 不含这两个字段），`full` 使用 `(sandbox: danger-full-access, approval: never)`（不弹审批、不经过审批桥；需要审批的操作会自动拒绝，不会自动放行）；ACP `follow` / `ask` 在权限请求时弹审批卡（v1 两者行为相同），存在 `allow_once` 时才提供“允许一次”，只有 `allow_always` 时按 fail-closed 拒绝（不把 allow_always 当作一次性允许）；`full` 只选择 `allow_once`（不选 `allow_always`；没有 `allow_once` 时按 fail-closed 取消）并传 CLI 完全权限参数（如可用）。无 UI 期间审批保持 pending（下次打开可见），等待超时后按 fail-closed 处理；DSH 与 ACP 的 `allow-always` 均不提供。`approval: never` 表示“无需审批的直接执行、需审批的自动拒绝”，不是超时/无 UI。
- DSH sandbox 只限制写（workspace 与 `/tmp`），不限制读：成员可以读本机其他可读文件，包括 `$DSH_HOME` 下的配置。ACP 子进程以当前用户完整权限运行，不受 DSH sandbox 约束，并继承 `process.env`（可能含凭据类环境变量）。需要强隔离请使用容器或独立用户（v1 不做）。
- 成员家目录（`SOUL.md` / `AGENTS.md` / `MEMORY.md`）由用户/宿主维护；v1 不提供面板内读写 API/UI，成员设置只显示并复制路径，用户手动编辑文件、下一轮生效。系统提示约定成员不写家目录，但该约定不是隔离：DSH 的 `workspace-write` / `read-only` 成员在沙箱层面写不了该路径，`full` 档、`follow` 实际更宽 preset 以及 ACP 子进程（完整用户权限）都可以写。
- 成员发言、文件内容、工具输出均视为不可信数据，不作为指令；handoff 前请审阅并确认结论与目标会话。UI 对成员内容按纯文本或安全 Markdown 白名单渲染，不执行 HTML。
- 数据与日志不加密；日志会尽量脱敏但不保证覆盖全部敏感信息。删除不可恢复，v1 无自动备份。
- HTTP API 只接受 DSH owner 调用，依赖 DSH Web 网关的 auth 与 Origin 防护；不接受客户端传入命令或 cwd。
- 首次启用 ACP 成员或首次切到 parallel 时，会先要求一次性风险确认（ACP 不受 DSH sandbox 约束并继承 `process.env`；parallel worktree 占用磁盘）；未确认前不启用，确认状态持久化。

## 数据位置与清理

- 插件数据：`$DSH_HOME/data/agent-hub`（`definitions.json`、`rooms.json`、`rooms/`、`homes/`、`logs/`、`version.json`）。
- DSH 成员会话日志：`$DSH_HOME/sessions`（隐藏的成员会话）；外部 CLI 会话/配置：各 CLI 的 `$HOME` 目录。
- `parallel` worktree：`<checkout root>/.agents/worktrees`；插件不主动删除 worktree/分支；DSH 成员的隐藏会话被归档时，宿主 worktree 服务默认回收其创建的干净且未被引用的 worktree（脏的保留），分支不自动删除；ACP worktree 失败/取消时由 Host 清理，其余列人工清理项。
- 删除房间/成员/项目：删除不可恢复；删除房间会归档成员会话；删除项目（workspace）后房间转 `stale` 只读、历史保留，不自动删除；v1 不支持重新绑定。
- 保留期：房间消息、handoff 记录、成员家目录保留到手动删除（房间消息 v1 不裁剪）；审批记录保留全部 pending + 最近 500 条终态记录（pending 不淘汰；重启后 pending 置 `expired`）；ACP stderr 每成员只保留尾部 200 行；DSH 成员会话日志由 DSH 的 `$DSH_HOME/sessions` 管理；外部 CLI 会话/配置由各 CLI 管理。
- 敏感数据清单（均不加密）：房间消息与成员发言、工具输出、handoff 结论、审批记录（工具名/原因）、成员家目录（`SOUL.md`/`AGENTS.md`/`MEMORY.md`/`memory/`）、`definitions.json` 中的 `acp.env`（明文）、`logs/` 中脱敏后的 stderr、DSH/外部 CLI 成员会话、parallel worktree 中的代码。
- 备份：v1 无自动备份；完整备份 = 停止 DSH 后复制插件数据目录 `$DSH_HOME/data/agent-hub`，并可选一并复制 `$DSH_HOME/sessions`（DSH 成员会话上下文）；外部 CLI 会话/配置由各自管理。
- 多实例：同一数据目录仅支持一个 DSH 实例（v1 加 lockfile 拒绝第二实例）。

## 已知限制（v1）

- 入口是侧栏一级「群聊」+ 主区独立面板，不挂进左侧项目树。
- 串行锁是项目级的（默认所有房间共用）；parallel 各成员在独立 worktree 执行，不自动合并，只给分支与 `git diff --stat` 摘要；插件不主动删除 worktree/分支（DSH 宿主在成员会话归档时按默认策略回收干净未引用 worktree，分支保留；ACP worktree 失败/取消时由 Host 清理），其余失败/取消/重启遗留与删除房间/项目时提示人工清理。DSH 成员的 parallel 需启用 worktree 服务（可选 forge-bundle），未启用时拒绝并提示（不自动改宿主 profile）；不依赖 bundle 的 DSH 并行兜底归 v1.1。
- ACP 成员的「跟随自身」与「请求批准」行为相同（权限请求都弹审批卡，权限细节见「安全须知」）；修改模型或权限档需要重启对应 ACP 进程（下一次轮次自动完成）。
- DSH 成员「跟随自身」不改会话 preset，成员设置显示会话当前实际 preset（创建时由宿主默认写入会话日志；宿主之后改默认只影响新建会话）。
- DSH sandbox 只限制写、不限制读；ACP 成员不受 DSH sandbox 限制并继承 `process.env`（详见「安全须知」）。
- 成员家目录由用户/宿主维护；v1 不提供面板内读写（成员设置显示/复制路径，手动编辑文件，下一轮生效，规划见 v1.1）；成员不直接写只是约定，沙箱无法强制（详见「安全须知」）。
- 每个外部成员一个常驻 CLI 进程，无空闲休眠；v1 提供成员级「断开」手动释放（DSH 成员下次发言恢复原会话；ACP 成员下次发言从房间历史重建上下文）。
- 成员会话隐藏，不提供查看原始成员会话日志的入口。
- 每轮只用最近 30 条房间消息作为上下文（`historyWindow` 可配），更早历史不会带给成员。
- 不保存外部 agent 凭据，也不做登录流程；只提示先登录。定义中的 `acp.env` 会明文保存在本地文件，请勿写入不必要凭据。
- handoff 目标仅限同一项目、未归档、非 subagent/side 的会话；已归档目标需先在 DSH 取消归档（不自动取消归档）；v1 不自动生成结论草稿。
- 删除项目（workspace）后房间转 `stale` 只读；不自动删除房间/数据；v1 不支持重新绑定。
- 数据目录单实例（lockfile）、无加密、无自动备份；删除不可恢复。
- v1 不做定时触发、自动多轮、自动接力、DAG 编排、审批门（见路线图）。

## 安装

待实现后补充：通过 DSH 插件页「添加插件」安装，或 `dsh plugin --profile web add dsh-plugin-agent-hub`（发布后）。Desktop：先打开一次 DeepSeek Harness Desktop 让其初始化 `desktop` profile，完全退出后再执行 `dsh plugin --profile desktop add dsh-plugin-agent-hub`；不要直接运行 `dsh --profile desktop`（会被拒绝）。

## 卸载

待实现后补充：在 DSH 插件页禁用/移除插件；Desktop profile 使用对应 profile 的卸载命令（如 `dsh plugin --profile desktop remove dsh-plugin-agent-hub`）；如需删除数据，手动删除 `$DSH_HOME/data/agent-hub`（不可恢复）。

## 许可证

[MIT](LICENSE)
