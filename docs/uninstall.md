# 卸载步骤

本文档说明如何停用并卸载 `dsh-plugin-agent-hub`，以及哪些数据会被删除、哪些会保留。

> 卸载插件本身**不会**自动删除任何数据。下文「删除数据目录」是单独的、可选的、不可恢复的手动步骤，执行前请先备份。

## 一、删 / 留一览

| 内容 | 卸载插件（移除 bundle + 重启）后 | 手动删除 `dataDir` 后 |
| --- | --- | --- |
| 插件代码与 profile 依赖（`$DSH_HOME/profiles/<profile>` 的 pnpm 依赖、bundles） | 删除（`dsh plugin remove` / 插件页移除） | — |
| 插件路由 `/agent-hub/*` 与侧栏「Agent Hub」入口 | 不再加载（路由 404）；`cordis.patch.yml` 手改残留条目被忽略 | — |
| 插件数据目录（`<dataDir>`：`definitions.json`、`definitions.sha256`、`rooms.json`、`rooms/`、`homes/`、`logs/`、`version.json`、`reconcile-state.json` 等；含 `.orphan/` 隔离区） | **保留** | **删除（不可恢复）** |
| 房间与成员数据（`rooms/<roomId>/{room.json,messages.jsonl,turns.jsonl,approvals.json,handoffs.json}`） | 保留 | 删除 |
| 成员家目录（`homes/projects/<workspaceId>/home/<memberId>`，或 `homeScope=room` 的 `homes/rooms/<roomId>/home/<memberId>`） | 保留 | 一并删除（如需保留请先单独复制） |
| `$DSH_HOME/storages/workspace.json`（DSH 工作区注册表） | **保留**（DSH 宿主数据，不是插件数据） | 保留（不要删除） |
| DSH 工作区目录、普通会话 | 保留（插件不级联删除） | 保留 |
| DSH 成员隐藏会话（`$DSH_HOME/sessions`，原 `origin: 'subagent'`） | 保留 | 保留（由 DSH 管理） |
| worktree 与分支（`agent-hub/<roomId>/<memberId>-<turnSeq>`） | 保留，需人工清理 | 保留，需人工清理 |
| 外部 CLI 的会话、配置、登录凭据（`$HOME` 下） | 保留（各 CLI 管理） | 保留 |
| `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 中手工添加的插件条目 | 保留，需手工移除（否则启动时被忽略） | 保留（建议手工移除） |

## 二、卸载流程

### 步骤 1：让任务先停下来（推荐）

1. 在 Agent Hub UI 停止运行中的轮次，并取消排队中的轮次（见 [生命周期矩阵](lifecycle.md)「停 ACP、exit worktree、清 pending 的步骤」）。
2. 推荐先对房间中的外部成员点「断开」，让 ACP 进程（含临时会话 record）在该成员级释放路径中明确终止，而不是仅依赖卸载时的 `close()` 竞态。
3. 如需要保留数据，先按 [备份与恢复](backup-restore.md) 备份 `dataDir` 与 `$DSH_HOME/storages/workspace.json`。

### 步骤 2：禁用插件

在 DSH 插件页禁用 `dsh-plugin-agent-hub`，或直接进入步骤 3 移除。禁用/移除后按需重启 DSH 使插件 dispose 生效（以 DSH 当前版本的插件管理行为为准；最稳妥是完成后重启 DSH）。

禁用时插件 dispose 会：取消所有 running 轮次、取消内存中的 pending 审批（不自动放行）、显式 `exit` 当前挂载的 DSH worktree（只退出工作目录，不删除 worktree 目录/分支；失败只告警）、终止全部 ACP 记录与临时 record、`dispose` DSH 成员 handle（会话不归档）、移除事件监听；**不删除数据目录**。

### 步骤 3：移除插件包

- **Web profile**：
  ```bash
  dsh plugin --profile web remove dsh-plugin-agent-hub
  ```
  或在 DSH 插件页移除。
- **Desktop profile（Linux：已用自构建 0.3.0-rc.4 AppImage 验证通过（2026-12-28），正式构建/官方包复验前不宣称正式支持；Windows：已在 Win10 22H2 + DSH Desktop 0.4.1-alpha.1 实机验证主要功能通过）**：
  1. 先在应用菜单/托盘**完全退出** DeepSeek Harness Desktop（关窗只是隐藏）；
  2. 使用 Desktop 内置的 `dsh` 命令（npm 安装的 `dsh` 不能管理 `desktop` profile）：
     ```bash
     dsh plugin --profile desktop remove dsh-plugin-agent-hub
     ```
  3. 不要运行 `dsh --profile desktop`（会被拒绝）。
- 两个 profile（`web`、`desktop`）各自独立安装，卸载也需分别执行。

### 步骤 4：清理 `cordis.patch.yml` 残留

- `dsh plugin remove` 会清理 profile 的依赖与 bundles（Web profile 经 DSH CLI 自动对账；Desktop 的 add/remove 已在自构建 AppImage 实测），但**不会删除手工添加**到 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 的 `dsh-plugin-agent-hub` 条目。
- 残留条目在启动时被忽略（插件不加载、路由 404）。彻底卸载请手工从该文件移除对应条目。
- 注意 DSH 自身行为：`cordis.patch.yml` 不能是空文件或仅注释（会导致 DSH 启动失败）；禁用该层请写 `[]`。
- 重启 DSH。

### 步骤 5：清理残留进程、worktree 与队列

- **遗留 ACP 进程**：若宿主曾异常退出（如 `kill -9`），启动时 `startupWarnings` 会给出按 PID/进程组的人工清理命令；执行 `kill -TERM -<pgrp>` 或 `kill -TERM <pid>`。插件不会自动 kill 外部 CLI 进程（见 [生命周期矩阵](lifecycle.md)）。
- **pending 审批**：无需手动清理；启动加载时遗留 pending 置 `expired`（正常关闭已落盘 `cancelled` 的保持），不自动放行。
- **queued / running 轮次**：重启后不会恢复，置 `failed`（「重启中断」）；v1 不自动重放。
- **worktree 遗留**：人工确认后执行：
  ```bash
  git worktree list
  git worktree remove --force -- <path>
  git branch -D -- agent-hub/<roomId>/<memberId>-<turnSeq>
  ```
  （路径默认位于 `<checkout root>/.agents/worktrees`，名称与分支名均为 `agent-hub/<roomId>/<memberId>-<turnSeq>`。）

### 步骤 6（可选、不可恢复）：删除插件数据目录

> 仅在确认不再需要房间、成员、家目录、定义与日志后执行。执行前先 `ls` 确认路径。使用 `Config.dataDir` 覆盖过数据目录时，删除该目录而不是默认路径。

```bash
# 默认数据目录（$DSH_HOME 未设置时为 ~/.dsh）
ls -la "${DSH_HOME:-$HOME/.dsh}/data/agent-hub"
rm -rf "${DSH_HOME:-$HOME/.dsh}/data/agent-hub"
```

说明：`${DSH_HOME:-$HOME/.dsh}` 只是 shell 取值写法；若你的 `DSH_HOME` 未导出或自定义在别处（例如 Desktop 不继承登录 shell 的 `DSH_*` 环境变量），请按 DSH 实际数据目录替换。

- 该目录包含 `definitions.json`（其中 `acp.env` 为明文）、`definitions.sha256`、`rooms.json`、`rooms/`（每房间的 `room.json`、`messages.jsonl`、`turns.jsonl`、`approvals.json`、`handoffs.json`）、`rooms/.orphan/`（无效房间隔离区）、`homes/`（成员家目录）、`logs/`、`version.json`、`reconcile-state.json` 等；删除后不可恢复。
- 若只需要保留家目录，删除前单独复制 `homes/projects/<workspaceId>/home/<memberId>`（或 `homes/rooms/<roomId>/home/<memberId>`）。

### 步骤 7：按需清理 DSH 侧数据

- `$DSH_HOME/storages/workspace.json`、DSH 工作区目录、普通会话、DSH 成员隐藏会话（`$DSH_HOME/sessions`）属于 DSH 宿主数据，插件不删除；如需清理请在 DSH 中操作或按 DSH 文档处理。
- 外部 CLI 的会话、配置、登录凭据在各自 CLI 的目录中，由 CLI 自行清理。

## 三、重装须知

- 未删除 `dataDir` 时重装：房间、成员、家目录、定义与日志保留（`definitions.json` 需与重启后的代码版本兼容；v1 不做 schema 自动迁移；本地升级/回滚/卸载/重装冒烟已完成）。
- 插件正常停止会释放数据目录下的 `hub.lock`；异常退出残留的锁在下次启动按陈旧锁自动回收并告警（同机、进程已不存在的锁）。
- 重装后若 `cordis.patch.yml` 残留了旧条目而包已移除，该条目会被忽略；重新安装同 id 的包后配置重新生效（注意 patch 整段替换该行 `config`，不合并字段）。
