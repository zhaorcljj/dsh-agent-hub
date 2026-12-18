# DSH Agent Hub（项目级多 Agent 协作插件）

> 状态：**尚无实现代码**。

DeepSeek Harness（DSH）插件，包名 `dsh-plugin-agent-hub`。以项目级群聊为入口的多 Agent 协作：同一项目可以有多个群聊房间，房间不隶属会话；成员（DSH 内置 agent 或外部 ACP CLI agent，如 Kimi Code / Qoder CN）在项目工作目录里讨论并执行；支持每个成员独立的权限三档、serial/parallel 执行、按项目/房间隔离的人格与记忆；讨论结论 handoff 到已有/新建会话，由目标会话及其 team 分派执行。入口为侧栏一级「群聊」+ 主区独立面板。

## 功能概览（v1：群聊视图）

v1 交付群聊视图；成员定义/权限/调度隔离/handoff/人格记忆按可复用模块组织，不承诺独立于群聊的对外 API 或独立视图。

- 项目级群聊房间：一个项目可以有多个房间，房间不隶属任何会话
- 成员：DSH 内置成员 + 外部 ACP 成员（Kimi Code、Qoder CN），支持同类型多实例；成员模型可选（视 DSH 内置成员或 ACP agent 自身能力）
- 每个成员独立的权限档：跟随自身 / 请求批准 / 完全访问
- 执行模式：serial（默认，项目级锁）/ parallel（每个执行成员独立 worktree）
- 结论 handoff 到已有/新建会话，由目标会话及其 team 分派执行
- 人格与记忆：全局模板复用，记忆/家目录按项目或房间保存
- 失败、断开、超时如实呈现，不伪造结论

## 范围与路线图

- **v1**：项目级群聊（讨论、成员执行、手动 handoff）
- **v1.1**：线性任务链（成员之间自动接力）
- **v2**：DAG、审批门、定时/事件触发

v1.1/v2 是路线图，不属于 v1，不承诺交付时间。

## 系统要求（设计目标）

- DeepSeek Harness `>=0.3.0-rc.4 <0.4`
- Node.js `^24.22.3 || >=26.13.1`（与 DSH 宿主 engines 一致）
- 外部成员：Kimi Code CLI >= 2.10.1（`kimi acp`）、Qoder CN CLI >= 1.2.0（`qodercn --acp`）；需在 PATH 中并已登录
- Linux（v1 实测平台）；parallel 模式需要 git
- ACP 子进程以当前用户权限运行，不受 DSH sandbox 约束（使用外部成员前请了解这一点）

### 资源与登录前置

- 登录：DSH 成员使用 DSH 现有模型配置；外部成员使用前需先在终端完成该 CLI 的登录（`kimi login` / `qoderclicn login`），且 `$HOME` 下配置目录可写。插件不保存凭据；登录失效时成员显示 `offline`。
- 资源：每个外部成员一个常驻 CLI 进程（实测下限约：Kimi 0.4 GB、Qoder 0.2 GB；进程数 = 外部成员数）。建议每房间 2–5 个成员、外部成员不超过 3 个、默认 serial、parallel 目标 2–3 个；粗略内存建议：2–5 个 DSH 成员约 4–8 GB，1 Kimi + 1 Qoder + 2 DSH 约 8–16 GB，2 Kimi + 2 Qoder + 2 DSH 约 16 GB。parallel 会为每个并发执行成员创建一份 git worktree 检出，占用额外磁盘。
- 外部 CLI 需在 `PATH` 中且满足上面的版本要求。

## 已知限制（v1）

- 入口是侧栏一级「群聊」+ 主区独立面板，不挂进左侧项目树。
- 串行锁是项目级（默认所有房间共用）；parallel 各成员在独立 worktree 执行，不自动合并，只给分支与 `git diff --stat` 摘要。
- ACP 成员的「跟随自身」与「请求批准」行为相同（权限请求都弹审批卡）；修改模型或权限档需要重启对应 ACP 进程（下一次轮次自动）。
- 每个外部成员一个常驻 CLI 进程，无空闲休眠；v1 提供成员级「断开」手动释放（下次发言从房间历史重建上下文）。
- 成员会话隐藏，不提供查看原始成员会话日志的入口。
- 每轮只用最近 30 条房间消息作为上下文（`historyWindow` 可配），更早历史不会带给成员。
- 不保存外部 agent 凭据，也不做登录流程；只提示先登录。
- v1 不做定时触发、自动多轮、自动接力、DAG 编排、审批门（见路线图）。

## 安装

待实现后补充：通过 DSH 插件页「添加插件」安装，或 `dsh plugin --profile web add dsh-plugin-agent-hub`（发布后）。

## 许可证

[MIT](LICENSE)
