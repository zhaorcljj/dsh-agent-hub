# 安装与启用（分步说明）

本文档给出 `dsh-plugin-agent-hub` 的安装、启用与首次使用分步流程。每一步都写明操作与**验证点**。

> 状态说明：v1 支持 Linux 与 Windows 宿主，Linux + DSH Web/Desktop 已有验证记录；Windows 支持已实现并在 Win10 22H2 + DSH Desktop 0.4.1-alpha.1 实机验证主要功能通过（完整退出重启 Desktop、语言切换与空态未覆盖）。Linux Desktop 使用独立的 `desktop` profile，**Linux Desktop 已用自构建 0.3.0-rc.4 AppImage 验证通过（2026-12-28），正式构建/官方包复验前不宣称正式支持**；macOS 不支持。非 Linux/Windows 宿主不注册业务路由，只保留最小 bootstrap 返回 501 `UNSUPPORTED_PLATFORM`。
>
> 说明：本文档以文字步骤与界面检查点为主，不依赖截图；界面文案与位置可能随 DSH 版本变化，请以实际界面为准。

## 一、前置检查

| 项目 | 要求 | 验证 |
| --- | --- | --- |
| 平台 | Linux 或 Windows（win32） | Linux：`uname -s` 输出 `Linux`；Windows：`node -p "process.platform"` 输出 `win32` |
| Node.js | `^24.22.3 || >=26.13.1`（与 DSH 宿主 engines 一致） | `node -v` |
| DeepSeek Harness | `>=0.3.0-rc.4 <0.5.0-0`（覆盖整个 0.4.x，含预发布版；由 `engines.dsh` 强制；不满足时 DSH 安装/激活会拒绝并给出 `allow-version` 风险提示） | `dsh --version` |
| DSH profile | 已初始化目标 profile（Web 默认 `web`；Desktop 为 `desktop`） | `ls "$DSH_HOME/profiles"`（未设 `DSH_HOME` 时看 `~/.dsh/profiles`） |
| 外部 CLI（可选） | 使用外部成员时：按需安装对应 CLI/适配器（如 Kimi Code、Qoder、Qoder CN、MiniMax Code、TRAE CLI、Doubao CLI、ZCode、GLM、iFlow CLI 等）到 `PATH` 或登录 shell 的 PATH 中并已登录；命令与登录方式见 README「ACP Agent 自动发现与导入」 | `which <command>`（如 `which mcode`、`which qodercn`）；并按 README 对应登录命令完成登录 |
| 数据目录 | 可写：默认 `$DSH_HOME/data/agent-hub`，或你配置的 `Config.dataDir` | 启动后 `bootstrap` 返回的 `dataDir` |

## 二、安装方式

### 方式 A：命令行（`dsh plugin`，已验证）

`dsh plugin` 把参数转发给 profile 目录的 pnpm（`dsh plugin --profile <name> <pnpm-args...>`）。

1. 在本仓库根目录（或可安装产物目录）执行（把 `<本仓库绝对路径>` 换成实际绝对路径）：
   ```bash
   dsh plugin --profile web add "file:<本仓库绝对路径>"
   ```
   把路径换成你的实际仓库绝对路径。若 `dsh-plugin-agent-hub` 已发布到包 registry，可省略 `file:`：
   ```bash
   dsh plugin --profile web add dsh-plugin-agent-hub
   ```
   > 当前仓库 `version` 为 `1.1.0`，未发布前请使用 `file:<目录>` 形式。
2. 验证安装：在 profile 目录能查到该依赖（`dsh plugin` 透传 pnpm 参数）：
   ```bash
   dsh plugin --profile web why dsh-plugin-agent-hub
   ```
3. 启动/重启 DSH Web（`dsh web` 或 `dsh --profile web`）；**(可选)** 在启动前按 README「配置」编辑 `$DSH_HOME/profiles/web/cordis.patch.yml` 覆盖 6 个 Config 字段（不写即使用默认值）。
4. 在 DSH Web 插件页确认 `dsh-plugin-agent-hub` 显示为已启用（如未启用，打开启用开关；启用/禁用后按 DSH 行为重启或刷新）。

**界面检查点（A-1）**：在 DSH Web 插件页的已安装插件列表中确认出现 `dsh-plugin-agent-hub`，并核对版本号（本仓库为 `1.1.0`）与启用开关状态；如未启用，打开开关后按 DSH 提示重启或刷新。

### 方式 B：DSH 插件页「Add plugin」（本地目录 / 捆绑包）

DSH 以 bundle 形式安装插件，也可以用插件管理能力安装本地目录（具体入口文案随 DSH 版本变化）：

1. 打开 DSH Web 的插件页（**Plugins**），选择安装插件（**Add plugin**，或对应中文文案「添加插件」），选择本仓库的本地目录（本机仓库的绝对路径）安装。
2. 在插件页启用 `dsh-plugin-agent-hub`。
3. 重启/刷新 DSH。

**界面检查点（B-1）**：打开插件页的「Add plugin / 添加插件」入口，选择本地目录/文件夹安装并填入本仓库的绝对路径；安装完成后回到插件列表确认 `dsh-plugin-agent-hub` 已出现，再按第 2–3 步启用并重启/刷新。

> 也可以通过 DSH 的 bundle/本地插件安装入口安装同一目录（与命令行安装等价），安装一次即可。不要手工改 profile 的 `package.json` / `cordis.patch.yml` 来模拟安装——`cordis.patch.yml` 只用于 Config 覆盖与自定义扩展。

### Desktop（Linux：**已用自构建 0.3.0-rc.4 AppImage 验证通过（2026-12-28），正式构建/官方包复验前不宣称正式支持**；Windows：**已在 Win10 22H2 + DSH Desktop 0.4.1-alpha.1 实机验证主要功能通过**）

Desktop 使用独立的 `desktop` profile，而且不会继承登录 shell 的 `DSH_*` 环境变量：

1. 先打开一次 DeepSeek Harness Desktop，让其初始化 `desktop` profile；
2. **完全退出** Desktop（关窗只是隐藏；从应用菜单/托盘退出）；
3. 确认终端可用 Desktop 内置的 `dsh` 命令（不是 npm 全局安装的 `dsh`；可用 `which dsh` / `dsh --version` 核对）；
4. 执行：`dsh plugin --profile desktop add "file:<本仓库绝对路径>"`（或发布后用 `add dsh-plugin-agent-hub`）；Windows 在 PowerShell 中把 `<本仓库绝对路径>` 换成 `C:\...` 路径；
5. 重新打开 Desktop，在插件页确认已启用（侧栏出现「Agent Hub」即成功）。
- 不要运行 `dsh --profile desktop`（会被拒绝）。
- `web` 与 `desktop` 两个 profile 各自独立安装/启用/升级/卸载。

## 三、启用后的验证点

| 验证点 | 期望 | 失败时 |
| --- | --- | --- |
| 插件页状态 | `dsh-plugin-agent-hub` 已启用 | 检查 profile 依赖、DSH 启动日志与插件错误提示 |
| 侧栏入口 | 侧栏出现一级「Agent Hub」入口，点击打开主区独立面板 | 确认使用的是支持 Linux/Windows 的宿主、插件已加载 |
| 接口 | 已登录 owner 请求 `GET /agent-hub/api/bootstrap` 返回 200，`locked: false`；返回含 `dataDir`、`rooms`、`staleRooms`、`workspaces`、`startupWarnings`，以及 `definitions`、`integrity` | 401 为网关未认证（需 owner 登录）；`locked: true` 为同一数据目录已有实例（bootstrap 仍返回 200 并带 `lock` 占锁信息，写路由返回 409 `LOCKED`）；非 Linux/Windows 返回 501 `UNSUPPORTED_PLATFORM` |
| 空态 | 无工作区时提示先创建工作区；有工作区无房间时提示「新建房间」 | — |

> 注意：HTTP 路由只接受 DSH owner 调用（依赖 DSH Web 网关的 auth 与 Origin 防护）；未认证请求在进入插件前由网关返回 401 纯文本 `unauthorized`。

**界面检查点（C-1）**：启用并刷新后，侧栏应出现一级「Agent Hub」图标入口；点击后主区打开独立面板。没有工作区时应显示先创建工作区的提示；已有工作区但没有房间时显示「新建房间」引导。

## 四、首次使用流程（启用后）

```
[选择工作区] → [新建房间] → [添加成员] → [首次 ACP/acp-full/parallel 风险确认]
      → [发送消息讨论 / @成员] → [执行（选目标与模式；「发送」=讨论（固定串行），「执行」=按设置模式运行）]
      → [审批（如需）] → [移交到会话] → [目标会话收到一条 user 消息]
```

1. 在 DSH 中创建或选择一个工作区（DSH 称 Workspace）。
2. 侧栏点「Agent Hub」，在顶部选择工作区；没有工作区时按提示先去创建工作区。
3. 点「新建房间」为工作区创建房间；一个工作区可建多个房间。选中房间后可在房间行右侧重命名或删除。
4. 添加成员：DSH 内置成员直接选；外部成员先在终端完成登录，再选定义（可在 DSH 设置 → Agent Hub 中扫描本机 ACP Agent 并显式导入为新定义，也可在「新增自定义 ACP」中填写命令/参数并经真实握手验证后新增；POSIX 上命令按登录 shell PATH 解析并保存绝对路径）。添加成员时可选择模型与推理强度：DSH 成员使用实时模型目录；ACP 成员先探测 ACP 会话配置项（如模型、推理等级），未暴露时回退定义的静态模型列表。添加后首次发言才启动成员。
5. **首次启用某个 ACP 定义、ACP 成员权限档新增即为 `full` 或首次切到 `full`、首次切到 `parallel` 前需先确认风险**：`riskConfirmations: { acp: definitionId[], acpFull: definitionId[], parallel: boolean }`（ACP 与 acp-full 均按 definitionId 独立确认；添加 full ACP 成员同样需 `acp-full` 确认），通过 UI 确认，或独立 API `POST /agent-hub/api/rooms/:roomId/risk-confirmations` 记录；房间 `PATCH` 不能写 `riskConfirmations`；`POST /agent-hub/api/rooms` 固定初始化 `{ acp: [], acpFull: [], parallel: false }`，其 `executionMode` 为 `parallel` 且未确认时返回 409 `RISK_CONFIRMATION_REQUIRED`；`PATCH` 可改 `executionMode`（未确认 `parallel` 返回 409，切回 `serial` 清 `parallel` 确认），从 `parallel` 切回 `serial` 后 `parallel` 确认失效，再开启需重新确认。
6. 发消息讨论：`@成员` 指定发言者；不 `@` 时全员按成员列表顺序发言。**「发送」发送的是讨论消息（固定串行，不开启并行 worktree 执行）；「执行」才按房间的串行/并行设置运行任务轮次。**
7. 需要成员动手时点「执行」并选目标与模式；执行前展示最近用户消息文本，可编辑（记录 `taskText`/`taskSource`）。
8. 讨论出结论后进入「移交」：选择/填写标题与正文（v1 不自动生成结论草稿）→ 选择目标（同一工作区未归档会话或新建）→ 确认目标会话的实际 agent preset（与展示值一致，否则 409 `PRESET_CONFIRM_REQUIRED`）→「发起移交」→ **只向目标会话追加一条 user 消息**（消息 source kind 优先 `agent-hub-handoff`，不可用时回退 `user` 并加标记），**不自动分派/接力/team 执行**。已归档目标需先在 DSH 取消归档。

**界面检查点（D-1）**：进入房间后，主区应能看到成员卡、消息流，以及「执行」与「移交」入口；首次启用某个 ACP 定义、切到 `full` 或 `parallel` 前，界面应出现对应风险确认。

## 五、升级与回滚

- 升级：在 DSH 插件页更新插件，或按 DSH 插件管理流程重新安装新版本（已做本地 `file:` 安装的 1.0.0→1.0.1 升级与回滚 1.0.0 冒烟；正式发布渠道以 DSH 插件管理文档/发布说明为准）；Desktop 先完全退出再用 Desktop 内置的 `dsh` 对 `desktop` profile 执行。
- 升级前按 [备份与恢复](backup-restore.md) 备份 dataDir 与 `$DSH_HOME/storages/workspace.json`。
- v1 不做数据 schema 自动迁移；本地 `file:` 安装的升级/回滚/卸载/重装冒烟已完成。升级后检查插件页启用状态、数据目录 `version.json` 兼容性提示与工作区/房间状态。
