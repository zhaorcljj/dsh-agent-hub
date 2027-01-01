# DSH Agent Hub 文档

本目录是 `dsh-plugin-agent-hub` 的专题文档；根 [README.md](../README.md) 是面向插件使用者的入口文档。

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [install.md](install.md) | 安装与启用分步说明：前置检查、命令行/插件页安装、Desktop 步骤（Linux 自构建 AppImage / Windows Desktop 已验证）、验证点、首次使用流程、界面检查点、升级与回滚 | 已按 `package.json`、`cordis.patch.yml`、DSH `dsh plugin` 行为核对 |
| [lifecycle.md](lifecycle.md) | 生命周期矩阵：创建房间/删除房间/移除成员/断开成员/禁用/卸载/宿主重启（正常与 `kill -9`）对 ACP（含临时会话 record）、DSH 成员、running 轮次、pending 队列/审批、worktree、事件监听的影响；停 ACP/exit worktree/清 pending 步骤；删除/移除/断开共用的 lifecycle；已知限制 | 依据 `index.js`、`lib/runtime.js`、`lib/store.js`、`lib/acp.js`、`lib/config.js` 与实现核对 |
| [uninstall.md](uninstall.md) | 卸载步骤：先停/清理再删数据；删除与保留一览；`cordis.patch.yml` 残留与重装须知 | 同上 |
| [backup-restore.md](backup-restore.md) | 备份与恢复：插件数据目录（含房间数据、家目录）、`$DSH_HOME/storages/workspace.json`、可选 `sessions`；备份/恢复命令、恢复顺序与一致性注意；同机与跨机差异 | 同上；跨机恢复演练未做（v1 已知限制） |
| [glossary.md](glossary.md) | 术语表：角色、房间、成员、定义、人格、家目录/homeScope、轮次、串行/并行、临时 ACP、pending、审批、handoff、工作区失效状态、锁文件等 | 与 README 及实现一致 |

## 已知限制与设计接受的标注约定

- 文档中「设计接受/已知限制」指 v1 明确接受、不属于待修复缺陷的行为；与「未验证项」区分。
- 发布门禁（v1）：**Linux Desktop 已用自构建 0.3.0-rc.4 AppImage 验证通过（2026-12-28），正式构建/官方包复验前不宣称正式支持**；Windows 支持已实现并在 Win10 22H2 + DSH Desktop 0.4.1-alpha.1 实机验证主要功能通过（完整退出重启 Desktop、语言切换与空态未覆盖）；平台矩阵（Linux/Windows；非 Linux/Windows 启动检查）+ 发布元数据（`files`/`exports`/`dsh.bundle`/`dsh.client`/`locale`/`icon`/`repository`/`homepage` 已补齐）+ `npm pack --dry-run` + 本地 `file:` 安装/升级/回滚/卸载冒烟已完成、安全测试已纳入验收（`scripts/security-acceptance.mjs` 44 项、`scripts/l301-replay-acceptance.mjs` 90 项、`scripts/check-locale-consistency.mjs`）。
- 按未验证处理/不补测：**移除对照未做（按未验证处理，v1 不补测）**；`kill -9` 后 ACP 存活/启动对账已真实 DSH 验证覆盖。
- 非 Linux/Windows 宿主不注册业务路由：仅已认证 owner 的 `GET /agent-hub/api/bootstrap` 返回 501 `UNSUPPORTED_PLATFORM`（其他路径 404，非 owner 请求 403）；v1 声明 Linux 与 Windows（Windows Desktop 已在 Win10 22H2 + DSH Desktop 0.4.1-alpha.1 实机验证主要功能通过）。

## 相关源码入口（只读参考）

- `index.js`：插件入口、HTTP 路由注册、`ctx.effect` 生命周期 disposer（`runtime.close()` + `store.close()`）。
- `cordis.patch.yml`：插件包内 preset（`agent-hub-member`）与插件行声明。
- `package.json`：版本、`engines`（Node/DSH）、依赖、`dsh.bundle`/`dsh.client` 元数据。
- `lib/config.js`：6 个 Config 字段与校验、`dataDir` 危险路径校验。
- `lib/runtime.js` / `lib/store.js` / `lib/acp.js` / `lib/hub.js` / `lib/probe.js`：运行时/持久化/ACP/HTTP/探测实现。
