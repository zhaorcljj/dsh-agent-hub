# 备份与恢复

v1 **没有自动备份与备份脚本**（自动备份属路线图 v1.1）。本文档给出需要手工备份的内容、恢复顺序与一致性注意事项。

## 一、备份清单

### 必须备份

1. **插件数据目录**：默认 `$DSH_HOME/data/agent-hub`（未设置 `DSH_HOME` 时为 `~/.dsh/data/agent-hub`）；若通过 Config `dataDir` 覆盖，则备份该目录。内容：
   - `definitions.json`（成员定义；其中 `acp.env` 为**明文**，见「安全与敏感性」）
   - `definitions.sha256`（`definitions.json` 的 SHA-256 完整性基线）
   - `rooms.json`（房间索引）、`created-requests.json`、`deleted-rooms.json`、`reconcile-state.json`（启动对账告警与只读/锁定房间临时 record 的已关闭标记）
   - `rooms/<roomId>/`：每房间的 `room.json`、`messages.jsonl`（消息）、`turns.jsonl`（轮次）、`approvals.json`（审批）、`handoffs.json`（移交）；如有删除中途残留的 `.deleting-room.json` 标记也属于运行态标记
   - `homes/`：成员家目录，分两级——
     - 工作区级（`homeScope: 'project'`，默认）：`homes/projects/<workspaceId>/home/<memberId>/`
     - 房间级（`homeScope: 'room'`）：`homes/rooms/<roomId>/home/<memberId>/`
     - 家目录中的 `SOUL.md`、`AGENTS.md`、`MEMORY.md`、`memory/` 等是用户/宿主手动维护的文件，需随 `dataDir` 一起保护。
   - `logs/`（成员诊断日志 `logs/<memberId>.log`、`logs/probe-<definitionId>.log`、`logs/hub.log`）
   - `version.json`（数据 schema 版本）
   - `rooms/.orphan/`（无效房间目录隔离区；超过软上限 20 个时启动告警，不自动删除）
   - `hub.lock`：**运行时锁文件，不需要备份**；恢复时建议不要复制它，启动会自动生成新锁。
2. **`$DSH_HOME/storages/workspace.json`**：DSH 的工作区注册表（`workspaceId` ↔ 工作区路径、标题、归档/置顶状态等）。它**在插件 dataDir 之外**，只备份 dataDir 会在恢复后丢失工作区注册表，导致所有房间变为 `stale`（只读）。

> `DSH_HOME` 的取值：本机 Web 与 Desktop 默认共用 `~/.dsh`。Desktop 不继承登录 shell 的 `DSH_*` 环境变量——若在 shell 中 `export DSH_HOME=/custom` 而 Desktop 从桌面启动，Desktop 仍使用 `~/.dsh`。备份前请确认目标实例实际使用的数据目录（或在 `GET /agent-hub/api/bootstrap` 的 `dataDir` 字段查看插件数据目录）。

### 可选备份

- **`$DSH_HOME/sessions`**：DSH 成员（隐藏 `origin: 'subagent'` 会话）的会话上下文。路径按 cwd 编码，跨机/路径不同时可能无法复用；不备份时成员下次发言会按规则处理（能恢复的会话继续，否则按提示重建）。

### 不备份

- `$DSH_HOME/profiles`：profile 依赖与配置，按插件管理流程重装即可（手工的 `cordis.patch.yml` 配置除外，见下）。
- DSH 与外部 CLI 的登录凭据：外部 CLI 的会话/配置/登录由各 CLI 自行管理，恢复后可能需要重新登录（`kimi login` / `qoderclicn login`）。
- **自定义配置**：`$DSH_HOME/profiles/<profile>/cordis.patch.yml` 中你手工添加的 `dsh-plugin-agent-hub` Config 配置（`dataDir`、`lockScope` 等 5 个字段）不在 dataDir 内，需要时请一并记录/备份；但注意不要把它提交到公开仓库。

## 二、备份步骤（建议先停 DSH）

> 需要一致性快照：`workspace.json` 与 dataDir 必须来自同一时点。运行中复制可能得到不一致的房间/工作区状态。

1. **停止 DSH**：Desktop 需从应用菜单/托盘**完全退出**（关窗只是隐藏）。
2. 复制数据：
   ```bash
   # 用日期命名备份目录；DSH_HOME 未设置时取 ~/.dsh（请按实际实例确认，Desktop 不继承 shell 的 DSH_*）
   DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
   BACKUP="$HOME/dsh-agent-hub-backup-$(date +%Y%m%d-%H%M%S)"
   mkdir -p "$BACKUP"
   cp -a "$DSH_HOME/data/agent-hub" "$BACKUP/agent-hub"
   cp -a "$DSH_HOME/storages/workspace.json" "$BACKUP/workspace.json"
   # 可选：DSH 成员会话
   # cp -a "$DSH_HOME/sessions" "$BACKUP/sessions"
   ```
   使用 Config `dataDir` 覆盖时，把第一条 `cp` 的源路径替换为该目录。
3. 权限与保护：备份目录按敏感数据处理（建议目录 `0700`、文件 `0600`）；不要把备份提交到公开仓库或复制到公开共享盘——`definitions.json`（含明文 `acp.env`）、房间消息、成员家目录、日志均可能含敏感信息。
4. 停止期间可顺带校验：`workspace.json` 可读且非空、dataDir 中 `rooms.json` 与 `rooms/` 一致、`definitions.json` 与 `definitions.sha256` 成对。

## 三、恢复步骤与顺序

### 1. 停止 DSH

Desktop 完全退出。确保同一数据目录没有其他 DSH 实例在运行（同一 dataDir 仅支持一个实例；单实例由 `hub.lock` 保证，冲突时写路由返回 409 `LOCKED`）。

### 2. 先备份现有数据（防止覆盖）

如目标机器已有数据，先把现有的 dataDir 与 `workspace.json` 复制到安全位置。

### 3. 恢复 `workspace.json` 与插件 dataDir（同一快照）

```bash
# 目标路径是实际使用的 DSH_HOME（未设置时取 ~/.dsh；Desktop 需确认实际数据目录）
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
mkdir -p "$DSH_HOME/storages" "$DSH_HOME/data"
# workspace.json 属于 DSH 工作区注册表；没有现成文件时直接复制恢复
cp -a "$BACKUP/workspace.json" "$DSH_HOME/storages/workspace.json"
# 用备份的插件数据目录替换（推荐先移除或改名现有目录）
rm -rf "$DSH_HOME/data/agent-hub"
cp -a "$BACKUP/agent-hub" "$DSH_HOME/data/agent-hub"
# 不要恢复 hub.lock：若备份里带上了，请删除
rm -f "$DSH_HOME/data/agent-hub/hub.lock"
# 可选：DSH 成员会话
# cp -a "$BACKUP/sessions" "$DSH_HOME/sessions"
```

若使用了 Config `dataDir`，替换为对应目录。

### 4. 修正权限

- 插件数据目录本身 `0700`；数据文件 `0600`（插件启动时会把 dataDir 内树权限收紧到该策略：`0700` 目录 / `0600` 文件，跳过符号链接；收紧过程静默，只有 chmod 失败才记录告警）。手工复制后仍建议按此设置，避免多用户机器上的越权访问。
- `workspace.json` 建议 `0600`（属 DSH 宿主管理）。

### 5. 启动 DSH 并校验

1. 启动 DSH，打开插件页确认 `dsh-plugin-agent-hub` 已安装并启用；必要时按 [安装/启用步骤](install.md) 重新安装 bundle。
2. 打开侧栏「群聊」；或查看 `GET /agent-hub/api/bootstrap`（需要 owner 认证）：
   - `locked` 应为 `false`（同一数据目录无第二个实例）；
   - `rooms` / `staleRooms` 中应能看到恢复的房间；
   - `workspaceState`：`ok` 表示工作区路径与注册表匹配；`missing-dir` 表示目录缺失（只读，目录恢复后经重检解除只读，同一 `workspaceId`，不是重绑）；`deleted` 表示工作区已从注册表删除（只读，v1 不支持重绑/重建）；
   - `startupWarnings` 应无异常（可包含陈旧锁回收等提示）。
3. 检查 `definitions` 的 `integrity` 状态：`ok` 表示定义与基线一致；`changed` / `unconfirmed` / `corrupt` 表示不一致或损坏（见 README「成员定义」）。
4. ACP 成员需要重新启动（首次发言重建上下文）；登录凭据需按提示重新登录；DSH 成员会话可继续（若 `$DSH_HOME/sessions` 恢复且路径一致）。

## 四、一致性注意与边界

- **`workspaceId` 绑定**：房间通过 `workspaceId` 关联工作区；恢复后 `workspace.json` 中的 `workspaceId` 与路径需与 dataDir 内 `room.json` 的记录对应。**重建同名工作区会得到新的 `workspaceId`**，旧房间不会自动恢复（v1 不支持重绑/重建，属 v1.1）。
- **只恢复 dataDir、不恢复 `workspace.json`**：工作区全部丢失，房间进入 `stale` 只读状态（`missing-dir` / `deleted`），历史仍可查看/删除房间。
- **同机原位恢复**（路径一致）：工作区注册与房间保持 `ok`。
- **跨机/路径不同**：复制 `workspace.json` 后，目录不存在的房间为 `missing-dir`（只读）；目录存在则 `ok`。DSH 会话目录按 cwd 编码，跨机路径不同时 DSH 会话可能无法显示（DSH 行为）。
- **家目录**：`homes/` 在 dataDir 内，随 dataDir 一起恢复。工作区级家目录按 `workspaceId` 存放（`homes/projects/<workspaceId>/home/<memberId>`），若工作区重建/`workspaceId` 改变，旧家目录不会自动关联；房间级家目录（`homes/rooms/<roomId>/home/<memberId>`）随房间删除在删除房间时被删除。
- **`definitions.json` 与 `definitions.sha256` 成对恢复**：只恢复其中一个会造成两者不一致；启动检测到 `changed`（停机编辑导致 hash 不一致）时，可写实例按“重启即确认”处理并更新基线；基线缺失（非首次启动）或损坏时 fail-closed（`unconfirmed`），暂停自动/手动 probe 与 ACP spawn（已有进程不立即终止），且不自动写基线；只读/锁定实例无法写基线时保持暂停。处理方式：成对恢复原内容（修正为基线内容/恢复基线后重新读取即恢复）；保持新内容仅在 `changed` 情形下重启由可写实例确认并更新基线。
- **`version.json`**：数据 schema 版本记录。缺失但有数据时启动即失败（插件加载报错，`details.reason: 'version-missing'`，不会注册业务路由）；schema 版本不支持时失败（`version-unsupported`）。v1 不做 schema 自动迁移；本地升级/回滚/卸载/重装冒烟已在 M7 阶段 01 完成。
- **`hub.lock`**：不要从备份恢复。正常退出会释放；异常退出的陈旧锁（进程已不存在）启动时自动回收并给出启动告警。
- **单实例**：恢复后不要同时启动两个指向同一数据目录的 DSH 实例；冲突时 `bootstrap` 返回 `locked: true` 与占锁信息（PID/启动时间/数据目录），写路由 409 `LOCKED`，插件不自动强杀另一实例。
- **在途任务**：备份中的未完成轮次/pending 审批在恢复启动后按启动对账处理：未完成轮次 `failed`（「重启中断」）、pending 审批 `expired`、`created` 状态 worktree 置 `left`；v1 不自动重放。
- **ACP 临时会话 record**：随房间数据备份；恢复后不会恢复进程。启动对账会用 `/proc/<pid>/stat` 的 `starttime` 核验遗留进程并告警（不自动 kill，告警中给出人工清理命令）；临时会话 record 在告警后从房间跟踪中移除，成员 `session.pid` 记录保留（下次发言重建）。

## 五、敏感性

- `definitions.json` 中的 `acp.env` 以明文保存（API 响应中掩码为 `***`），`models[].args` 等参数也会原样保留；不要把含真实凭据的 `definitions.json` 放入公开文件、工单或代码仓库。
- 房间消息、成员发言、工具输出、handoff 结论、审批记录、成员家目录、日志（脱敏但不保证覆盖全部敏感信息）、parallel worktree 中的代码均可能含敏感数据；备份与恢复后的目录权限应保持私有（`0700`/`0600`）。
