/*
 * DSH Agent Hub — Web client.
 *
 * Registers a sidebar entry (`sidebar.panellist`) and the keyed `main` panel
 * ("agent-hub") and renders the full group-chat UI: workspace chooser, room
 * list, message stream, composer, member management, settings, read-only
 * definitions, approvals, handoff and risk confirmations.
 *
 * Loaded through window.__ModuleLoader__.load; React comes from the browser
 * module table (require('react')), never a bundled copy. All user content is
 * rendered as React text nodes (never innerHTML), so no raw HTML can execute.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-agent-hub',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    const NS = 'agent-hub'
    const PANEL_ID = 'agent-hub'
    const API = '/agent-hub/api'
    const PERMISSION_TIERS = ['follow', 'ask', 'full']
    const DEFAULT_PERMISSION_TIER = PERMISSION_TIERS[0]

    // ---------- pure helpers ----------

    function newId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
          const bytes = new Uint8Array(16)
          crypto.getRandomValues(bytes)
          bytes[6] = (bytes[6] & 0x0f) | 0x40
          bytes[8] = (bytes[8] & 0x3f) | 0x80
          const hex = Array.prototype.map.call(bytes, function (b) { return b.toString(16).padStart(2, '0') }).join('')
          return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20)
        }
      } catch {
        // fall through to fail closed
      }
      throw new Error('secure random generator unavailable')
    }

    function pathId(value) {
      return encodeURIComponent(String(value))
    }

    function positiveCount(value) {
      const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN)
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
    }

    function isWindowsPlatform() {
      try {
        if (typeof navigator === 'undefined') return false
        const platform = typeof navigator.platform === 'string' ? navigator.platform : ''
        const agent = typeof navigator.userAgent === 'string' ? navigator.userAgent : ''
        return /^Win/i.test(platform) || /\bWindows\b/i.test(agent)
      } catch {
        return false
      }
    }

    function shellQuote(value) {
      const text = String(value)
      if (isWindowsPlatform()) {
        // Windows: PowerShell single-quoted literal (inner single quotes doubled).
        return "'" + text.replace(/'/g, "''") + "'"
      }
      // POSIX sh single-quoted literal (inner single quotes closed, escaped, reopened).
      return "'" + text.replace(/'/g, "'\\''") + "'"
    }

    function fmt(text, params) {
      if (typeof text !== 'string') return ''
      if (!params) return text
      return text.replace(/\{(\w+)\}/g, function (_, key) {
        return params[key] === undefined || params[key] === null ? '' : String(params[key])
      })
    }

    async function apiCall(method, path, body) {
      const init = {
        method,
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      }
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      let res
      try {
        res = await fetch(API + path, init)
      } catch (cause) {
        const err = new Error('network')
        err.code = 'NETWORK'
        err.cause = cause
        throw err
      }
      let payload = null
      try { payload = await res.json() } catch { payload = null }
      if (!res.ok || !payload || payload.ok !== true) {
        const info = (payload && payload.error) || {}
        const err = new Error(typeof info.message === 'string' && info.message.length > 0 ? info.message : ('HTTP ' + res.status))
        err.code = typeof info.code === 'string' ? info.code : ('HTTP_' + res.status)
        err.details = info.details
        err.status = res.status
        throw err
      }
      return payload.data
    }

    function fmtTime(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const pad = function (n) { return String(n).padStart(2, '0') }
      const now = new Date()
      const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
      const time = pad(date.getHours()) + ':' + pad(date.getMinutes())
      return sameDay ? time : (date.getMonth() + 1) + '/' + date.getDate() + ' ' + time
    }

    function countdown(expiresAt, nowMs) {
      const ms = Date.parse(expiresAt)
      if (Number.isNaN(ms)) return '0:00'
      const left = Math.max(0, Math.ceil((ms - nowMs) / 1000))
      const m = Math.floor(left / 60)
      const s = left % 60
      return m + ':' + String(s).padStart(2, '0')
    }

    function copyText(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(text).catch(function () {})
        }
      } catch {
        // ignore
      }
      return Promise.resolve()
    }

    // ---------- i18n ----------

      const MESSAGES = {
      zh: {
        panel: 'Agent Hub',
        workspace: '工作区',
        workspaces: '工作区',
        noWorkspaces: '没有可用的工作区。请在 DSH 中打开一个工作区后重试。',
        workspaceUnavailable: '该工作区当前不可用，无法新建房间',
        newRoom: '新建房间',
        roomTitle: '房间标题',
        roomTitlePlaceholder: '输入房间标题',
        create: '创建',
        rename: '重命名',
        delete: '删除',
        cancel: '取消',
        confirm: '确认',
        save: '保存',
        copy: '复制',
        rooms: '房间',
        noRooms: '该工作区还没有房间',
        staleRooms: '只读 / 失效房间',
        noRoomSelected: '请选择一个房间，或新建房间',
        noMessages: '还没有消息',
        noMembers: '还没有成员',
        noDefinitions: '没有可用的成员定义',
        addMember: '添加成员',
        editMember: '编辑成员',
        memberName: '名称',
        roleTag: '角色标签',
        roleTagPlaceholder: '如：架构师、实现者',
        definition: '成员定义',
        model: '模型',
        defaultModel: '默认（继承设置）',
        dshDefaultModel: '使用 DSH 默认模型',
        reasoning: '推理强度',
        effortDefault: '默认',
        modelCatalogLoading: '正在读取 DSH 模型目录…',
        modelCatalogFailed: '无法读取 DSH 模型目录：{message}',
        acpConfigLoading: '正在读取 ACP 会话选项…',
        acpConfigFailed: '无法读取 ACP 会话选项：{message}',
        permissionTier: '权限档',
        appliedPreset: '实际 preset',
        tier_follow: '跟随',
        tier_ask: '询问',
        tier_full: '完全',
        noApprovalNotice: '无审批：需要审批的操作会自动拒绝，不会自动放行。',
        noApprovalAcpFullNotice: '完全权限：ACP 成员不在 DSH 沙箱内，权限请求会自动处理（仅在提供 allow_once 时自动允许一次，否则自动拒绝或取消，不弹审批卡），可访问工作区外文件并继承环境变量。',
        personaOverride: '人格覆盖',
        personaPlaceholder: '留空则不覆盖（无法通过此表单清空已有覆盖）',
        homeDir: '家目录',
        disconnect: '断开',
        remove: '移除',
        edit: '编辑',
        memberAdded: '已添加成员',
        memberConfirmRetryLimit: '添加成员未完成：风险确认重试次数已达上限',
        memberUpdated: '已更新成员',
        memberEditKeepHint: '编辑时名称、角色标签与人格留空将保留当前值；模型选“默认”可清除',
        memberRemoved: '已移除成员',
        memberDisconnected: '已断开成员',
        confirmRemoveMember: '确认移除成员「{name}」？',
        confirmRemoveMemberBody: '移除会从房间移除该成员并删除其成员配置；取消该成员正在执行和排队的轮次，并等待本轮 runTurn/worktree exit 后释放；该成员的 DSH 隐藏会话按原规则归档，不删除 DSH 工作区/普通会话/worktree/分支；ACP 无会话归档；历史消息保留。此操作不可恢复。',
        confirmDisconnectMember: '确认断开成员「{name}」？',
        confirmDisconnectMemberBody: '断开后会取消该成员正在执行和排队的轮次，并等待 runTurn/worktree exit 后释放句柄/进程：DSH 成员置为空闲（idle，保留隐藏会话，下次 resume 继续）；ACP 成员置为 offline（下次重建）。不删除 DSH 工作区/普通会话/worktree/分支，也不删除历史会话记录。',
        confirmDeleteRoom: '确认删除房间「{title}」？',
        confirmDeleteRoomBody: '删除会先阻塞新轮次并取消该房间未完成的轮次（等待退出上限 15 秒），随后在删除流程中取消剩余排队轮次、终止 ACP 进程、归档 DSH 成员隐藏会话，并移除该房间及其消息、成员、轮次、审批、交接历史与房间级家目录（homeScope=room）；工作区级家目录、DSH 工作区/普通会话/worktree/分支保留，不级联删除。此操作不可恢复。',
        confirmCleanupHeader: '人工清理项（插件不主动删除 worktree/分支）：',
        renameRoom: '重命名房间',
        deleteRoom: '删除房间',
        executionMode: '执行模式',
        modeSerial: '串行',
        modeParallel: '并行',
        modeSerialHint: '成员依次执行',
        modeParallelHint: '成员同时执行（需要风险确认）',
        historyWindow: '历史窗口（条）',
        homeScope: '成员家目录范围',
        homeScopeProject: '跟随工作区',
        homeScopeRoom: '跟随房间',
        saveSettings: '保存设置',
        settingsSaved: '设置已保存',
        definitionsReadOnly: '只读（编辑 definitions.json 后重启生效）',
        acpDiscoveryTitle: '本机 ACP Agent',
        acpDiscoveryHint: '扫描本机 ACP CLI，完成握手验证后可显式导入为定义。',
        acpDiscoveryScan: '扫描本机',
        acpDiscoveryScanning: '扫描中…',
        acpDiscoveryRescan: '重新扫描',
        acpDiscoveryNone: '未发现可用的本机 ACP Agent',
        acpDiscoveryFound: '发现 {count} 个可用 ACP Agent',
        acpDiscoveryImport: '导入为定义',
        acpDiscoveryImporting: '导入中…',
        acpDiscoveryExisting: '已存在',
        acpDiscoveryImported: '已导入 {name}',
        acpDiscoveryVersion: '版本：{version}',
        acpDiscoveryAuthHint: '登录提示：{hint}',
        customAcpOpen: '新增自定义 ACP',
        customAcpTitle: '新增自定义 ACP',
        customAcpHint: '创建前会执行一次真实 ACP 握手验证；失败不会写入定义。',
        customAcpName: '显示名',
        customAcpNamePlaceholder: '例如 My Agent',
        customAcpId: '标识',
        customAcpIdPlaceholder: '例如 my-agent',
        customAcpIdHint: '小写字母、数字、-、_，最长 64',
        customAcpIdInvalid: '标识只能使用小写字母、数字、-、_，且必须以字母或数字开头',
        customAcpCommand: '命令',
        customAcpCommandPlaceholder: '例如 /usr/local/bin/my-agent',
        customAcpCommandHint: '命令名会在登录 shell 的 PATH 中查找；保存解析后的绝对路径',
        customAcpArgs: '参数（每行一个）',
        customAcpArgsPlaceholder: '例如 --acp',
        customAcpAuthHint: '登录提示（可选）',
        customAcpAuthHintPlaceholder: '例如 my-agent login',
        customAcpDescription: '描述（可选）',
        customAcpDescriptionPlaceholder: '这个 Agent 的用途',
        customAcpCreate: '验证并创建',
        customAcpCreating: '验证中…',
        customAcpCreated: '已新增 {name}',
        type: '类型',
        defaultTier: '默认权限档',
        supportedTiers: '支持权限档',
        probe: '探测',
        probing: '探测中…',
        probeAvailable: '可用',
        probeMissing: '未找到程序',
        probeNotExecutable: '不可执行',
        probeTimeout: '超时',
        probeError: '错误',
        probeVersion: '版本：{version}',
        probeDuration: '耗时：{duration} ms',
        probeHint: '登录提示：{hint}',
        probeCommand: '命令：{command}',
        probeErrorText: '原因：{error}',
        handoff: '移交',
        handoffTitle: '标题',
        handoffBody: '正文',
        handoffTarget: '目标',
        handoffTargetExisting: '已有会话',
        handoffTargetNew: '新建会话',
        handoffSession: '选择会话',
        handoffPreset: 'Agent preset',
        handoffDefaultPreset: '默认 preset',
        handoffConfirmPreset: '我确认目标的 agent preset',
        handoffSubmit: '发起移交',
        handoffSent: '移交已注入',
        handoffNeedTarget: '请选择目标会话',
        handoffNoTargets: '当前工作区没有可移交的会话',
        handoffTitleRequired: '请填写标题',
        handoffBodyRequired: '请填写正文',
        handoffStatus_pending: '待注入',
        handoffStatus_injected: '已注入',
        handoffStatus_failed: '失败',
        handoffFailed: '移交失败，请查看移交记录',
        handoffRetry: '重试',
        handoffChangeTarget: '更换目标',
        handoffsRecent: '交接记录',
        cleanupTitle: '人工清理项（插件不主动删除 worktree/分支）',
        cleanupHint: '请在对应仓库执行：',
        cleanupHintPowerShell: '请在 PowerShell 中执行：',
        cleanupStatus_created: '已创建',
        cleanupStatus_failed: '失败',
        cleanupStatus_left: '待清理',
        cleanupStatus_cleaned: '已清理',
        cleanupStatus_unknown: '未知状态',
        cleanupTruncated: '仅显示最近 {shown} 条清理项，共 {total} 条；更早的条目已省略。',
        cleanupTruncatedHidden: '仅显示最近 {shown} 条清理项，还有 {hidden} 条更早的条目未显示。',
        cleanupTruncatedUnknownTotal: '仅显示最近 {shown} 条清理项，可能还有更早的条目被省略。',
        cleanupTruncatedNotice: '注意：清理项列表已截断，可能还有更早的条目未显示。',
        presetRiskTitle: '确认 agent preset',
        presetRiskMessage: '目标会话将使用 agent preset：{preset}。确认继续？',
        presetUnknown: '无法确定目标会话的 agent preset，移交已中止',
        riskParallelTitle: '确认并行执行',
        riskParallelMessage: '并行模式下多个成员会同时执行，可能并发修改文件或消耗资源。确认开启并行模式？',
        riskAcpTitle: '确认添加 ACP 成员',
        riskAcpMessage: '成员定义「{name}」为 ACP 类型：它不受 DSH 沙箱保护，会继承环境变量并占用 worktree 磁盘。确认添加？',
        riskAcpFullTitleAdd: '确认为成员开启完全权限',
        riskAcpFullMessageAdd: '成员「{name}」为 ACP 类型：完全权限会自动处理其权限请求（仅在提供 allow_once 时自动允许一次，否则自动拒绝或取消，不弹审批卡），且不在 DSH 沙箱内，可访问工作区外文件并继承环境变量。确认为新增成员开启完全权限？',
        riskAcpFullTitle: '确认切换完全权限',
        riskAcpFullMessage: '成员「{name}」为 ACP 类型：完全权限会自动处理其权限请求（仅在提供 allow_once 时自动允许一次，否则自动拒绝或取消，不弹审批卡），且不在 DSH 沙箱内，可访问工作区外文件并继承环境变量。确认切换为完全权限？',
        riskConfirm: '确认',
        lockedBanner: '另一个 Agent Hub 实例正在使用该数据目录，当前处于只读状态。',
        startupWarnings: '启动警告',
        integrityTitle: '成员定义完整性',
        staleBanner: '只读模式：{message}',
        staleMissingDir: '所属工作区目录缺失，房间只读',
        staleMissingDirHint: '恢复同 workspaceId 的工作区路径后重检，只读会自动解除',
        staleWorkspaces: '失效工作区',
        reprobe: '重新探测',
        staleDeleted: '所属工作区已被删除，房间只读',
        staleCorrupt: '房间数据损坏，已只读加载',
        readonlyHint: '只读状态下不能发送消息、执行、审批或修改成员。',
        connectionLost: '连接中断，正在重试…',
        bootError: '无法连接 Agent Hub API：{message}',
        viewError: '无法加载房间：{message}',
        loadMore: '加载更早',
        loadMorePartial: '已加载到第 {seq} 条，可继续点击「加载更早」补齐',
        loadingMore: '加载中…',
        taskLabel: '任务文本（执行前可编辑）',
        taskPlaceholder: '默认使用最近一条用户消息作为任务文本',
        taskHint: '执行时若修改了任务文本，将作为新的用户消息发送。',
        taskReset: '恢复为最近用户消息',
        composerPlaceholder: '输入消息，@ 提及成员…',
        send: '发送',
        execute: '执行',
        executing: '执行中…',
        stop: '停止',
        stopAll: '停止全部',
        targets: '执行对象',
        targetsHint: '选择要执行此轮的成员',
        noTargets: '请选择至少一个执行对象',
        mentionPick: '选择要提及的成员',
        mentionRemove: '移除提及',
        you: '你',
        system: '系统',
        activityThinking: '{name} 正在思考…',
        activityRunningTool: '{name} 正在使用工具…',
        activityWaitingApproval: '{name} 等待审批…',
        activityError: '{name} 出错：{error}',
        memberStatus_idle: '空闲',
        memberStatus_thinking: '思考中',
        memberStatus_running_tool: '使用工具',
        memberStatus_waiting_approval: '等待审批',
        memberStatus_offline: '离线',
        memberStatus_error: '出错',
        turnState_queued: '排队中',
        turnState_running: '执行中',
        turnState_done: '已完成',
        turnState_failed: '失败',
        turnState_cancelled: '已取消',
        waitingOnOther: '其他轮次/处理中…',
        queueOrder: '排队中（等待 {waitingOn}，位置 {position}）',
        queuedTurns: '排队中的轮次',
        cancelQueued: '取消排队',
        retryTurn: '重试执行轮',
        retryTurnHint: '复用原目标与任务文本，按房间当前模式执行',
        retriedTurnBadge: '重试',
        retriedFailedTurn: '已重试成功',
        failedTitle: '执行失败/取消',
        logPath: '日志：logs/{memberId}.log',
        approval: '审批',
        approvalAllowOnce: '批准一次',
        approvalReject: '拒绝',
        approvalCountdown: '剩余 {time}',
        approvalExpired: '已过期',
        approvalStatus_pending: '待审批',
        approvalStatus_allowed: '已批准',
        approvalStatus_rejected: '已拒绝',
        approvalStatus_cancelled: '已取消',
        approvalStatus_expired: '已过期',
        approvalStatus_unavailable: '选项不可用',
        approvalNoOptions: '没有可用的审批选项',
        approvalPreset: '权限档位：{preset}',
        approvalTool: '工具：{name}',
        approvalSource: '来源：{source}',
        approvalDescription: '说明：{text}',
        approvalDecidedBy: '处理人：{by}',
        decidedBy_user: '用户',
        decidedBy_timeout: '超时',
        decidedBy_cancel: '取消',
        decidedBy_system: '系统',
        tabsMembers: '成员',
        tabsSettings: '设置',
        tabsDefinitions: '定义',
        tabsHandoff: '移交',
        settingsSection: 'Agent Hub',
        settingsTitle: '成员定义与 ACP Agent',
        panelToggle: '收起侧栏',
        panelToggleOpen: '显示侧栏',
        memberCount: '{count} 名成员',
        roomMeta: '修订 v{rev} · 创建于 {time}',
        prompt: '输入',
        err_UNKNOWN: '请求失败',
        err_NETWORK: '网络错误，无法连接 DSH。',
        err_VALIDATION_ERROR: '请求参数无效',
        err_FORBIDDEN: '需要 owner 权限',
        err_NOT_FOUND: '对象不存在',
        err_METHOD_NOT_ALLOWED: '方法不允许',
        err_PAYLOAD_TOO_LARGE: '请求体过大',
        err_LOCKED: '数据目录被另一个实例锁定',
        err_STALE: '状态已过期，请刷新',
        err_ROOM_READONLY: '房间只读，无法写入',
        err_IDEMPOTENCY_CONFLICT: '请求标识与已有请求冲突',
        err_RISK_CONFIRMATION_REQUIRED: '需要先完成风险确认',
        err_RISK_CONFIRMATION_INVALID: '风险确认参数无效',
        err_DEFINITIONS_UNCONFIRMED: '成员定义完整性未确认，probe 已暂停',
        err_PRESET_CONFIRM_REQUIRED: '需要先确认目标 agent preset',
        'err_agent-preset/no-default': '没有默认 agent preset',
        'err_agent-preset/not-found': 'agent preset 不存在',
        err_PROBE_RATE_LIMITED: '探测过于频繁，请稍后再试',
        err_PROBE_UNSUPPORTED: '该定义不支持探测',
        err_ACP_COMMAND_NOT_FOUND: '找不到可执行的 ACP 命令',
        err_ACP_HANDSHAKE_FAILED: 'ACP 握手失败，请检查命令与参数',
        err_APPROVAL_ALREADY_DECIDED: '该审批已被处理',
        err_APPROVAL_EXPIRED: '该审批已过期',
        err_APPROVAL_OPTION_UNAVAILABLE: '审批选项当前不可用',
        err_UNSUPPORTED_PLATFORM: 'DSH Agent Hub 仅支持 Linux 和 Windows',
        err_SERVICE_UNAVAILABLE: '服务暂不可用',
        err_STORAGE_ERROR: '数据目录不可写，请检查磁盘空间与权限',
        err_INTERNAL_ERROR: '内部错误',
        err_HTTP_404: '对象不存在',
        err_HTTP_409: '状态冲突',
        err_HTTP_503: '服务暂不可用',
      },
      en: {
        panel: 'Agent Hub',
        workspace: 'Workspace',
        workspaces: 'Workspaces',
        noWorkspaces: 'No workspace is available. Open a workspace in DSH and try again.',
        workspaceUnavailable: 'This workspace is unavailable; cannot create a room',
        newRoom: 'New Room',
        roomTitle: 'Room title',
        roomTitlePlaceholder: 'Enter room title',
        create: 'Create',
        rename: 'Rename',
        delete: 'Delete',
        cancel: 'Cancel',
        confirm: 'Confirm',
        save: 'Save',
        copy: 'Copy',
        rooms: 'Rooms',
        noRooms: 'No rooms in this workspace',
        staleRooms: 'Read-only / stale rooms',
        noRoomSelected: 'Select a room or create a new one',
        noMessages: 'No messages yet',
        noMembers: 'No members yet',
        noDefinitions: 'No member definitions available',
        addMember: 'Add Member',
        editMember: 'Edit Member',
        memberName: 'Name',
        roleTag: 'Role tag',
        roleTagPlaceholder: 'e.g. architect, implementer',
        definition: 'Definition',
        model: 'Model',
        defaultModel: 'Default (inherit setting)',
        dshDefaultModel: 'Use DSH default model',
        reasoning: 'Reasoning effort',
        effortDefault: 'Default',
        modelCatalogLoading: 'Loading DSH model catalog…',
        modelCatalogFailed: 'Could not load DSH model catalog: {message}',
        acpConfigLoading: 'Loading ACP session options…',
        acpConfigFailed: 'Could not load ACP session options: {message}',
        permissionTier: 'Permission tier',
        appliedPreset: 'Applied preset',
        tier_follow: 'Follow',
        tier_ask: 'Ask',
        tier_full: 'Full',
        noApprovalNotice: 'No approvals: operations that require approval are automatically rejected and never auto-approved.',
        noApprovalAcpFullNotice: 'Full access: ACP members are not sandboxed by DSH; their permission requests are handled automatically (only allow_once is approved once; otherwise they are rejected or cancelled, with no approval prompt), and they may access files outside the workspace and inherit environment variables.',
        personaOverride: 'Persona override',
        personaPlaceholder: 'Leave blank to keep unchanged (cannot clear existing override here)',
        homeDir: 'Home directory',
        disconnect: 'Disconnect',
        remove: 'Remove',
        edit: 'Edit',
        memberAdded: 'Member added',
        memberConfirmRetryLimit: 'Member not added: risk confirmation retry limit reached',
        memberUpdated: 'Member updated',
        memberEditKeepHint: 'Name, role tag and persona left empty keep their current values; choose the default model to clear it.',
        memberRemoved: 'Member removed',
        memberDisconnected: 'Member disconnected',
        confirmRemoveMember: 'Remove member "{name}"?',
        confirmRemoveMemberBody: 'Removing takes the member out of the room and deletes its member settings; running and queued turns for the member are cancelled and the host waits for runTurn/worktree exit before releasing them. The member DSH hidden session is archived under the existing rule. DSH workspaces, normal sessions, worktrees and branches are not deleted; ACP has no session archive; message history is kept. This cannot be undone.',
        confirmDisconnectMember: 'Disconnect member "{name}"?',
        confirmDisconnectMemberBody: 'Disconnecting cancels the member running and queued turns and waits for runTurn/worktree exit before releasing its handle/process: a DSH member becomes idle (the hidden session is kept and resumes next time); an ACP member becomes offline and is recreated next time. DSH workspaces, normal sessions, worktrees and branches are not deleted, nor are historical sessions removed.',
        confirmDeleteRoom: 'Delete room "{title}"?',
        confirmDeleteRoomBody: 'Deleting first blocks new turns and cancels unfinished turns, waiting for them to exit (up to 15s); it then cancels remaining queued turns, stops ACP processes, archives DSH member hidden sessions, and removes the room with its messages, members, turns, approvals, handoff history and room-scoped home (homeScope=room). Workspace-scoped homes, DSH workspaces, normal sessions, worktrees and branches are kept and not cascade-deleted. This cannot be undone.',
        confirmCleanupHeader: 'Manual cleanup (the plugin does not delete worktrees/branches):',
        renameRoom: 'Rename room',
        deleteRoom: 'Delete room',
        executionMode: 'Execution mode',
        modeSerial: 'Serial',
        modeParallel: 'Parallel',
        modeSerialHint: 'Members run one after another',
        modeParallelHint: 'Members run concurrently (requires risk confirmation)',
        historyWindow: 'History window (messages)',
        homeScope: 'Member home scope',
        homeScopeProject: 'Per workspace',
        homeScopeRoom: 'Per room',
        saveSettings: 'Save settings',
        settingsSaved: 'Settings saved',
        definitionsReadOnly: 'Read-only (edit definitions.json and restart to change)',
        acpDiscoveryTitle: 'Local ACP agents',
        acpDiscoveryHint: 'Scan local ACP CLIs, verify them with a handshake, then import a definition explicitly.',
        acpDiscoveryScan: 'Scan local',
        acpDiscoveryScanning: 'Scanning…',
        acpDiscoveryRescan: 'Scan again',
        acpDiscoveryNone: 'No available local ACP agent found',
        acpDiscoveryFound: '{count} available ACP agent(s) found',
        acpDiscoveryImport: 'Import as definition',
        acpDiscoveryImporting: 'Importing…',
        acpDiscoveryExisting: 'Already exists',
        acpDiscoveryImported: 'Imported {name}',
        acpDiscoveryVersion: 'Version: {version}',
        acpDiscoveryAuthHint: 'Login hint: {hint}',
        customAcpOpen: 'Add custom ACP',
        customAcpTitle: 'Add custom ACP',
        customAcpHint: 'A real ACP handshake is verified before creation; failures are not saved.',
        customAcpName: 'Display name',
        customAcpNamePlaceholder: 'e.g. My Agent',
        customAcpId: 'ID',
        customAcpIdPlaceholder: 'e.g. my-agent',
        customAcpIdHint: 'Lowercase letters, digits, - and _, up to 64 characters',
        customAcpIdInvalid: 'ID must use lowercase letters, digits, - and _, and start with a letter or digit',
        customAcpCommand: 'Command',
        customAcpCommandPlaceholder: 'e.g. /usr/local/bin/my-agent',
        customAcpCommandHint: 'Command names are resolved against the login shell PATH; the resolved absolute path is saved',
        customAcpArgs: 'Arguments (one per line)',
        customAcpArgsPlaceholder: 'e.g. --acp',
        customAcpAuthHint: 'Login hint (optional)',
        customAcpAuthHintPlaceholder: 'e.g. my-agent login',
        customAcpDescription: 'Description (optional)',
        customAcpDescriptionPlaceholder: 'What this agent is for',
        customAcpCreate: 'Verify and create',
        customAcpCreating: 'Verifying…',
        customAcpCreated: 'Added {name}',
        type: 'Type',
        defaultTier: 'Default tier',
        supportedTiers: 'Supported tiers',
        probe: 'Probe',
        probing: 'Probing…',
        probeAvailable: 'Available',
        probeMissing: 'Not found',
        probeNotExecutable: 'Not executable',
        probeTimeout: 'Timed out',
        probeError: 'Error',
        probeVersion: 'Version: {version}',
        probeDuration: 'Duration: {duration} ms',
        probeHint: 'Login hint: {hint}',
        probeCommand: 'Command: {command}',
        probeErrorText: 'Reason: {error}',
        handoff: 'Handoff',
        handoffTitle: 'Title',
        handoffBody: 'Body',
        handoffTarget: 'Target',
        handoffTargetExisting: 'Existing session',
        handoffTargetNew: 'New session',
        handoffSession: 'Select session',
        handoffPreset: 'Agent preset',
        handoffDefaultPreset: 'Default preset',
        handoffConfirmPreset: 'I confirm the target agent preset',
        handoffSubmit: 'Send handoff',
        handoffSent: 'Handoff injected',
        handoffNeedTarget: 'Select a target session',
        handoffNoTargets: 'No handoff target sessions in this workspace',
        handoffTitleRequired: 'Title is required',
        handoffBodyRequired: 'Body is required',
        handoffStatus_pending: 'Pending',
        handoffStatus_injected: 'Injected',
        handoffStatus_failed: 'Failed',
        handoffFailed: 'Handoff failed; see the handoff record',
        handoffRetry: 'Retry',
        handoffChangeTarget: 'Change target',
        handoffsRecent: 'Handoffs',
        cleanupTitle: 'Manual cleanup (the plugin does not delete worktrees/branches)',
        cleanupHint: 'Run in the corresponding repository:',
        cleanupHintPowerShell: 'Run in PowerShell:',
        cleanupStatus_created: 'Created',
        cleanupStatus_failed: 'Failed',
        cleanupStatus_left: 'Pending cleanup',
        cleanupStatus_cleaned: 'Cleaned',
        cleanupStatus_unknown: 'Unknown',
        cleanupTruncated: 'Showing only the latest {shown} cleanup entries of {total}; earlier entries are omitted.',
        cleanupTruncatedHidden: 'Showing only the latest {shown} cleanup entries; {hidden} earlier entries are not shown.',
        cleanupTruncatedUnknownTotal: 'Showing only the latest {shown} cleanup entries; earlier entries may be omitted.',
        cleanupTruncatedNotice: 'Note: the cleanup entry list is truncated; earlier entries may not be shown.',
        presetRiskTitle: 'Confirm agent preset',
        presetRiskMessage: 'The target session will use agent preset: {preset}. Continue?',
        presetUnknown: 'Could not determine the target session agent preset; handoff aborted',
        riskParallelTitle: 'Confirm parallel execution',
        riskParallelMessage: 'In parallel mode multiple members run at the same time and may modify files or consume resources concurrently. Enable parallel mode?',
        riskAcpTitle: 'Confirm ACP member',
        riskAcpMessage: 'Definition "{name}" is an ACP member: it is not sandboxed by DSH, inherits environment variables and uses worktree disk space. Add it?',
        riskAcpFullTitleAdd: 'Confirm full access for new member',
        riskAcpFullMessageAdd: 'Member "{name}" is an ACP member: full access automatically handles its permission requests (only allow_once is approved once; otherwise they are rejected or cancelled, with no approval prompt) and is not sandboxed by DSH; it may access files outside the workspace and inherit environment variables. Enable full access when adding this member?',
        riskAcpFullTitle: 'Confirm full access',
        riskAcpFullMessage: 'Member "{name}" is an ACP member: full access automatically handles its permission requests (only allow_once is approved once; otherwise they are rejected or cancelled, with no approval prompt) and is not sandboxed by DSH; it may access files outside the workspace and inherit environment variables. Switch to full access?',
        riskConfirm: 'Confirm',
        lockedBanner: 'Another Agent Hub instance is using this data directory; the UI is read-only.',
        startupWarnings: 'Startup warnings',
        integrityTitle: 'Member definitions integrity',
        staleBanner: 'Read-only: {message}',
        staleMissingDir: 'Workspace directory is missing; the room is read-only',
        staleMissingDirHint: 'Restore the workspace path with the same workspaceId; the next check clears the read-only state automatically.',
        staleWorkspaces: 'Stale workspaces',
        reprobe: 'Probe again',
        staleDeleted: 'Workspace was deleted; the room is read-only',
        staleCorrupt: 'Room data is damaged; loaded read-only',
        readonlyHint: 'Read-only mode: sending, executing, approving and member changes are disabled.',
        connectionLost: 'Connection lost, retrying…',
        bootError: 'Cannot reach Agent Hub API: {message}',
        viewError: 'Cannot load room: {message}',
        loadMore: 'Load earlier',
        loadMorePartial: 'Loaded through seq {seq}; click Load earlier again to continue filling in.',
        loadingMore: 'Loading…',
        taskLabel: 'Task text (editable before execution)',
        taskPlaceholder: 'Defaults to the most recent user message',
        taskHint: 'If you edit the task text, it is sent as a new user message on execution.',
        taskReset: 'Reset to recent user message',
        composerPlaceholder: 'Type a message, @ to mention a member…',
        send: 'Send',
        execute: 'Execute',
        executing: 'Executing…',
        stop: 'Stop',
        stopAll: 'Stop all',
        targets: 'Targets',
        targetsHint: 'Choose members to run this turn',
        noTargets: 'Select at least one target member',
        mentionPick: 'Pick a member to mention',
        mentionRemove: 'Remove mention',
        you: 'You',
        system: 'System',
        activityThinking: '{name} is thinking…',
        activityRunningTool: '{name} is using a tool…',
        activityWaitingApproval: '{name} is waiting for approval…',
        activityError: '{name} error: {error}',
        memberStatus_idle: 'Idle',
        memberStatus_thinking: 'Thinking',
        memberStatus_running_tool: 'Using tool',
        memberStatus_waiting_approval: 'Waiting approval',
        memberStatus_offline: 'Offline',
        memberStatus_error: 'Error',
        turnState_queued: 'Queued',
        turnState_running: 'Running',
        turnState_done: 'Done',
        turnState_failed: 'Failed',
        turnState_cancelled: 'Cancelled',
        waitingOnOther: 'Another turn / in progress…',
        queueOrder: 'Queued (waiting {waitingOn}, position {position})',
        queuedTurns: 'Queued turns',
        cancelQueued: 'Cancel queued',
        retryTurn: 'Retry turn',
        retryTurnHint: 'Reuse original targets and task text in the current room mode',
        retriedTurnBadge: 'Retry',
        retriedFailedTurn: 'Retried successfully',
        failedTitle: 'Failed/cancelled turn',
        logPath: 'Log: logs/{memberId}.log',
        approval: 'Approval',
        approvalAllowOnce: 'Allow once',
        approvalReject: 'Reject',
        approvalCountdown: '{time} left',
        approvalExpired: 'Expired',
        approvalStatus_pending: 'Pending',
        approvalStatus_allowed: 'Allowed',
        approvalStatus_rejected: 'Rejected',
        approvalStatus_cancelled: 'Cancelled',
        approvalStatus_expired: 'Expired',
        approvalStatus_unavailable: 'Option unavailable',
        approvalNoOptions: 'No approval options available',
        approvalPreset: 'Permission preset: {preset}',
        approvalTool: 'Tool: {name}',
        approvalSource: 'Source: {source}',
        approvalDescription: 'Details: {text}',
        approvalDecidedBy: 'Decided by: {by}',
        decidedBy_user: 'User',
        decidedBy_timeout: 'Timeout',
        decidedBy_cancel: 'Cancel',
        decidedBy_system: 'System',
        tabsMembers: 'Members',
        tabsSettings: 'Settings',
        tabsDefinitions: 'Definitions',
        tabsHandoff: 'Handoff',
        settingsSection: 'Agent Hub',
        settingsTitle: 'Member definitions and ACP agents',
        panelToggle: 'Hide side panel',
        panelToggleOpen: 'Show side panel',
        memberCount: '{count} members',
        roomMeta: 'rev {rev} · created {time}',
        prompt: 'Input',
        err_UNKNOWN: 'Request failed',
        err_NETWORK: 'Network error: cannot reach DSH.',
        err_VALIDATION_ERROR: 'Invalid request',
        err_FORBIDDEN: 'Owner permission required',
        err_NOT_FOUND: 'Not found',
        err_METHOD_NOT_ALLOWED: 'Method not allowed',
        err_PAYLOAD_TOO_LARGE: 'Request body too large',
        err_LOCKED: 'Data directory is locked by another instance',
        err_STALE: 'State is stale; refresh and retry',
        err_ROOM_READONLY: 'Room is read-only',
        err_IDEMPOTENCY_CONFLICT: 'Request id conflicts with an earlier request',
        err_RISK_CONFIRMATION_REQUIRED: 'Risk confirmation is required first',
        err_RISK_CONFIRMATION_INVALID: 'Invalid risk confirmation',
        err_DEFINITIONS_UNCONFIRMED: 'Definitions integrity is unconfirmed; probe is paused',
        err_PRESET_CONFIRM_REQUIRED: 'Confirm the target agent preset first',
        'err_agent-preset/no-default': 'No default agent preset',
        'err_agent-preset/not-found': 'Agent preset not found',
        err_PROBE_RATE_LIMITED: 'Probe rate limited; try again later',
        err_PROBE_UNSUPPORTED: 'This definition does not support probe',
        err_ACP_COMMAND_NOT_FOUND: 'ACP command not found or not executable',
        err_ACP_HANDSHAKE_FAILED: 'ACP handshake failed; check the command and arguments',
        err_APPROVAL_ALREADY_DECIDED: 'Approval already decided',
        err_APPROVAL_EXPIRED: 'Approval expired',
        err_APPROVAL_OPTION_UNAVAILABLE: 'Approval option unavailable',
        err_UNSUPPORTED_PLATFORM: 'DSH Agent Hub supports Linux and Windows only',
        err_SERVICE_UNAVAILABLE: 'Service unavailable',
        err_STORAGE_ERROR: 'Data directory is not writable; check disk space and permissions',
        err_INTERNAL_ERROR: 'Internal error',
        err_HTTP_404: 'Not found',
        err_HTTP_409: 'Conflict',
        err_HTTP_503: 'Service unavailable',
      },
    }

    // ---------- styles ----------

    const COLORS = {
      border: 'var(--dsw-alias-border-l2)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      base: 'var(--dsw-alias-bg-base)',
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      error: 'var(--dsw-alias-state-error, #d1453b)',
      warn: 'var(--dsw-alias-state-warn, #b7791f)',
      success: 'var(--dsw-alias-state-success, #2f855a)',
      brand: 'var(--dsw-alias-brand-primary, #3b82f6)',
      tabActive: 'var(--dsw-alias-state-business-primary, #4d6bfe)',
      radius: 'var(--dsw-radius-md, 8px)',
    }

    const STYLES = {
      root: {
        display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, boxSizing: 'border-box',
        color: COLORS.primary, background: COLORS.base, fontSize: 13,
      },
      header: {
        display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px',
        borderBottom: '1px solid ' + COLORS.border, flexWrap: 'wrap', flexShrink: 0,
      },
      body: { display: 'flex', flex: 1, minHeight: 0 },
      left: {
        width: 230, minWidth: 170, borderRight: '1px solid ' + COLORS.border,
        display: 'flex', flexDirection: 'column', minHeight: 0, background: COLORS.layer1, flexShrink: 0,
      },
      leftList: { flex: 1, overflowY: 'auto', padding: 8, display: 'flex', flexDirection: 'column', gap: 4 },
      center: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 },
      right: {
        width: 330, minWidth: 250, borderLeft: '1px solid ' + COLORS.border,
        display: 'flex', flexDirection: 'column', minHeight: 0, background: COLORS.layer1, flexShrink: 0,
      },
      roomItem: {
        display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderRadius: COLORS.radius,
        border: '1px solid transparent', background: 'transparent', color: 'inherit', cursor: 'pointer',
        textAlign: 'left', width: '100%', fontSize: 13,
      },
      roomItemActive: { background: COLORS.layer2, borderColor: COLORS.border },
      messages: {
        flex: 1, overflowY: 'auto', padding: '14px 18px', display: 'flex', flexDirection: 'column',
        gap: 10, minHeight: 0,
      },
      bubbleRow: { display: 'flex' },
      bubble: {
        maxWidth: '78%', padding: '8px 12px', borderRadius: 10, whiteSpace: 'pre-wrap',
        wordBreak: 'break-word', lineHeight: 1.55, border: '1px solid ' + COLORS.border,
      },
      systemRow: { textAlign: 'center', color: COLORS.secondary, fontSize: 12, whiteSpace: 'pre-wrap' },
      card: {
        border: '1px solid ' + COLORS.border, borderRadius: COLORS.radius, padding: 10,
        background: COLORS.layer1, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      },
      composer: {
        borderTop: '1px solid ' + COLORS.border, padding: '10px 14px', display: 'flex',
        flexDirection: 'column', gap: 8, flexShrink: 0,
      },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: COLORS.radius,
        border: '1px solid ' + COLORS.border, background: COLORS.base, color: COLORS.primary,
        fontSize: 13, fontFamily: 'inherit',
      },
      textarea: {
        width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: COLORS.radius,
        border: '1px solid ' + COLORS.border, background: COLORS.base, color: COLORS.primary,
        fontSize: 13, fontFamily: 'inherit', resize: 'vertical', lineHeight: 1.5,
      },
      rightTabs: {
        display: 'flex', alignItems: 'flex-start', gap: 24, padding: '8px 12px 0',
        borderBottom: '1px solid ' + COLORS.border, flexShrink: 0,
      },
      rightBody: { flex: 1, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 },
      banner: {
        display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 14px', fontSize: 12,
        borderBottom: '1px solid ' + COLORS.border, whiteSpace: 'pre-wrap', flexShrink: 0,
      },
      modalOverlay: {
        position: 'fixed', inset: 0, zIndex: 1000, display: 'flex',
        alignItems: 'center', justifyContent: 'center', padding: 24, boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-mask-1, rgba(0,0,0,0.45))',
        backdropFilter: 'var(--dsw-mask-blur, none)',
      },
      modalCard: {
        boxSizing: 'border-box', width: 'min(380px, 100%)', maxWidth: '100%',
        maxHeight: 'calc(100vh - 48px)', overflowY: 'auto', display: 'flex',
        flexDirection: 'column', gap: 20, padding: '0 0 24px', border: 'none',
        borderRadius: 'var(--dsw-radius-panel, 16px)', background: COLORS.layer2,
        color: COLORS.primary, boxShadow: 'var(--dsw-elevation-prominent, 0 12px 40px rgba(0,0,0,0.28))',
      },
      modalContent: {
        display: 'flex', flexDirection: 'column', width: '100%',
      },
      modalHeader: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
        padding: '22px 24px 12px',
      },
      modalTitle: { margin: 0, fontSize: 16, lineHeight: '24px', fontWeight: 500, color: COLORS.primary },
      modalClose: {
        flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 28, height: 28, padding: 0, border: 'none', cursor: 'pointer',
        borderRadius: 'var(--dsw-radius-sm, 6px)', background: 'transparent', color: COLORS.secondary,
      },
      modalBody: {
        marginTop: 8, padding: '0 24px', display: 'flex', flexDirection: 'column',
        gap: 10, minWidth: 0, color: COLORS.primary,
      },
      modalFooter: {
        display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, padding: '0 24px',
      },
      dialogInput: {
        boxSizing: 'border-box', width: '100%', height: 44, padding: '7px 14px',
        border: '0.5px solid var(--dsw-alias-border-l4, ' + COLORS.border + ')',
        borderRadius: 'var(--dsw-radius-lg, 10px)', background: 'transparent',
        fontSize: 14, fontWeight: 400, lineHeight: '22px', color: COLORS.primary,
        fontFamily: 'inherit',
      },
      dialogText: {
        margin: 0, fontSize: 14, lineHeight: '22px', fontWeight: 400, color: COLORS.primary,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      },
      label: { fontSize: 12, color: COLORS.secondary, marginBottom: 2 },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      col: { display: 'flex', flexDirection: 'column', gap: 4 },
      chip: {
        display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px',
        borderRadius: 999, border: '1px solid ' + COLORS.border, fontSize: 11, color: COLORS.secondary,
        background: COLORS.layer2, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis',
      },
      toast: {
        position: 'fixed', right: 20, bottom: 20, maxWidth: 420, padding: '10px 14px',
        borderRadius: COLORS.radius, zIndex: 1200, fontSize: 13, whiteSpace: 'pre-wrap',
        border: '1px solid ' + COLORS.border, background: COLORS.layer1, color: COLORS.primary,
        boxShadow: '0 6px 24px rgba(0,0,0,0.2)',
      },
      tab: {
        position: 'relative', marginBottom: -1, padding: '6px 0 8px',
        border: 'none', borderBottom: '2px solid transparent', background: 'transparent',
        borderBottomColor: 'transparent',
        color: COLORS.tertiary, cursor: 'pointer', fontSize: 13, lineHeight: '16px',
        fontWeight: 500, fontFamily: 'inherit',
      },
      tabActive: {
        color: COLORS.tabActive, borderBottomColor: COLORS.tabActive,
      },
      iconButton: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28,
        padding: 0, border: 'none', borderRadius: 6, background: 'transparent', color: COLORS.secondary,
        cursor: 'pointer', flexShrink: 0, fontFamily: 'inherit', lineHeight: 1,
      },
      iconButtonSmall: { width: 22, height: 22 },
    }

    function Btn(props) {
      const { kind, style, disabled, children, ...rest } = props
      const palette = {
        primary: { background: COLORS.brand, color: '#fff', border: '1px solid transparent' },
        danger: { background: 'transparent', color: COLORS.error, border: '1px solid ' + COLORS.error },
        ghost: { background: 'transparent', color: COLORS.primary, border: '1px solid transparent' },
        default: { background: COLORS.layer2, color: COLORS.primary, border: '1px solid ' + COLORS.border },
      }[kind || 'default']
      return h('button', {
        type: 'button',
        ...rest,
        disabled: !!disabled,
        style: {
          padding: '6px 10px', borderRadius: COLORS.radius, fontSize: 12, cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.5 : 1, fontFamily: 'inherit', lineHeight: 1.35, ...palette, ...(style || {}),
        },
      }, children)
    }

    function CloseIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true,
      },
      h('path', { d: 'M6 6l12 12' }),
      h('path', { d: 'M18 6L6 18' }))
    }

    // DSH modal action buttons: 36px / 14px / radius-md, with outline + primary variants.
    function DialogBtn(props) {
      const { kind, style, disabled, children, ...rest } = props
      const outline = {
        background: 'transparent', color: COLORS.primary, border: '0.5px solid transparent',
        boxShadow: 'inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3, ' + COLORS.border + '))',
      }
      const palette = {
        primary: {
          background: 'var(--dsw-alias-button-primary-fill, ' + COLORS.primary + ')',
          color: 'var(--dsw-alias-label-primary-foreground, ' + COLORS.base + ')',
        },
        danger: {
          ...outline,
          color: 'var(--dsw-alias-state-error-primary, ' + COLORS.error + ')',
        },
        ghost: { background: 'transparent', color: COLORS.primary, border: '0.5px solid transparent' },
        default: outline,
      }[kind || 'default']
      return h('button', {
        type: 'button', ...rest, disabled: !!disabled,
        style: {
          boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          gap: 4, height: 36, padding: '0 14px', border: 'none',
          borderRadius: 'var(--dsw-radius-md, 8px)', background: 'transparent', color: COLORS.primary,
          cursor: disabled ? 'not-allowed' : 'pointer', fontSize: 14, lineHeight: '22px',
          fontWeight: 400, fontFamily: 'inherit', opacity: disabled ? 0.4 : 1,
          ...palette, ...(style || {}),
        },
      }, children)
    }

    function Chip(props) {
      return h('span', { style: { ...STYLES.chip, ...(props.style || {}) } }, props.children)
    }

    function IconBtn(props) {
      const { style, disabled, children, ...rest } = props
      return h('button', {
        type: 'button',
        ...rest,
        disabled: !!disabled,
        style: {
          ...STYLES.iconButton,
          ...(disabled ? { opacity: 0.45, cursor: 'not-allowed' } : null),
          ...(style || {}),
        },
      }, children)
    }

    function PanelIcon(props) {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
      h('path', { d: props && props.open ? 'M15 4v16' : 'M15 4v16' }))
    }

    function PencilIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M4 20h4L19 9l-4-4L4 16v4z' }),
      h('path', { d: 'M13.5 6.5l4 4' }))
    }

    function TrashIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M4 7h16' }),
      h('path', { d: 'M10 11v6' }),
      h('path', { d: 'M14 11v6' }),
      h('path', { d: 'M6 7l1 13h10l1-13' }),
      h('path', { d: 'M9 7V4h6v3' }))
    }

    function Banner(props) {
      const { kind, children, action } = props
      const color = kind === 'error' ? COLORS.error : kind === 'warn' ? COLORS.warn : COLORS.secondary
      const bg = kind === 'error' ? 'rgba(209,69,59,0.08)' : kind === 'warn' ? 'rgba(183,121,31,0.09)' : COLORS.layer1
      return h('div', { style: { ...STYLES.banner, color, background: bg, borderLeft: '3px solid ' + color }, role: 'status' },
        h('div', { style: { flex: 1, minWidth: 0 } }, children),
        action || null)
    }

    function Modal(props) {
      const { title, onClose, children, footer } = props
      return h('div', {
        style: STYLES.modalOverlay,
        onMouseDown: function (event) { if (event.target === event.currentTarget) onClose && onClose() },
      },
      h('div', {
        role: 'dialog', 'aria-modal': 'true', 'aria-label': title || '', style: STYLES.modalCard,
        onKeyDown: function (event) { if (event.key === 'Escape') { event.preventDefault(); onClose && onClose() } },
      },
        h('div', { style: STYLES.modalContent },
          h('div', { style: STYLES.modalHeader },
            h('h2', { style: STYLES.modalTitle }, title),
            h('button', { type: 'button', 'aria-label': 'close', onClick: onClose, style: STYLES.modalClose }, h(CloseIcon))),
          children != null ? h('div', { style: STYLES.modalBody }, children) : null),
        footer ? h('div', { style: STYLES.modalFooter }, footer) : null))
    }

    function ConfirmDialog(props) {
      const { dialog, t, onDone } = props
      return h(Modal, {
        title: dialog.title || t('confirm'),
        onClose: function () { onDone(false) },
        footer: [
          h(DialogBtn, { key: 'cancel', onClick: function () { onDone(false) } }, t('cancel')),
          h(DialogBtn, { key: 'ok', kind: dialog.danger ? 'danger' : 'primary', onClick: function () { onDone(true) } }, dialog.confirmLabel || t('confirm')),
        ],
      }, h('div', { style: STYLES.dialogText }, dialog.message || ''))
    }

    function PromptDialog(props) {
      const { dialog, t, onDone } = props
      const [value, setValue] = useState(dialog.initial || '')
      const inputRef = useRef(null)
      useEffect(function () {
        const el = inputRef.current
        if (!el) return undefined
        function ring() {
          el.select()
          el.style.outline = '2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))'
          el.style.outlineOffset = '0px'
        }
        function unring() {
          el.style.outline = ''
          el.style.outlineOffset = ''
        }
        el.addEventListener('focus', ring)
        el.addEventListener('blur', unring)
        el.focus()
        if (el.matches(':focus')) ring()
        return function () {
          el.removeEventListener('focus', ring)
          el.removeEventListener('blur', unring)
        }
      }, [])
      return h(Modal, {
        title: dialog.title || t('prompt'),
        onClose: function () { onDone(null) },
        footer: [
          h(DialogBtn, { key: 'cancel', onClick: function () { onDone(null) } }, t('cancel')),
          h(DialogBtn, {
            key: 'ok', kind: 'primary', disabled: !value.trim(),
            onClick: function () { onDone(value.trim()) },
          }, dialog.confirmLabel || t('confirm')),
        ],
      },
      h('input', {
        ref: inputRef, value, style: STYLES.dialogInput, placeholder: dialog.placeholder || '',
        'aria-label': dialog.label || dialog.title || '',
        onChange: function (event) { setValue(event.target.value) },
        onKeyDown: function (event) {
          if (event.key === 'Enter' && value.trim()) { event.preventDefault(); onDone(value.trim()) }
          if (event.key === 'Escape') onDone(null)
        },
      }))
    }

    function CustomAcpDialog(props) {
      const { t, onClose, onCreated, errText } = props
      const [name, setName] = useState('')
      const [id, setId] = useState('')
      const [command, setCommand] = useState('')
      const [argsText, setArgsText] = useState('')
      const [authHint, setAuthHint] = useState('')
      const [description, setDescription] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)

      function close() {
        if (!busy) onClose()
      }

      async function submit() {
        if (busy) return
        const trimmedId = id.trim()
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(trimmedId)) {
          setError(t('customAcpIdInvalid'))
          return
        }
        setBusy(true)
        setError(null)
        try {
          const args = argsText.split(/\r?\n/).map(function (line) { return line.trim() }).filter(function (line) { return line.length > 0 })
          const acp = { command: command.trim(), args: args }
          const hint = authHint.trim()
          if (hint) acp.authHint = hint
          const res = await apiCall('POST', '/definitions', {
            requestId: newId(),
            id: trimmedId,
            displayName: name.trim(),
            description: description.trim(),
            acp: acp,
          })
          await onCreated(res.definition)
        } catch (err) {
          setError(errText(err))
        } finally {
          setBusy(false)
        }
      }

      const inputStyle = STYLES.dialogInput
      const labelStyle = { fontSize: 13, color: COLORS.secondary }
      return h(Modal, {
        title: t('customAcpTitle'),
        onClose: close,
        footer: [
          h(DialogBtn, { key: 'cancel', onClick: close, disabled: busy }, t('cancel')),
          h(DialogBtn, {
            key: 'ok', kind: 'primary', disabled: busy || !name.trim() || !id.trim() || !command.trim(),
            'data-testid': 'custom-acp-create', onClick: submit,
          }, busy ? t('customAcpCreating') : t('customAcpCreate')),
        ],
      },
      h('div', { style: STYLES.col, 'data-testid': 'custom-acp-dialog' },
        h('div', { style: { fontSize: 12, color: COLORS.tertiary, lineHeight: '18px' } }, t('customAcpHint')),
        error ? h(Banner, { kind: 'error' }, error) : null,
        h('div', { style: STYLES.col },
          h('div', { style: labelStyle }, t('customAcpName')),
          h('input', {
            value: name, maxLength: 100, style: inputStyle, 'data-testid': 'custom-acp-name',
            placeholder: t('customAcpNamePlaceholder'),
            onChange: function (event) { setName(event.target.value) },
          })),
        h('div', { style: STYLES.col },
          h('div', { style: labelStyle }, t('customAcpId')),
          h('input', {
            value: id, maxLength: 64, style: inputStyle, 'data-testid': 'custom-acp-id',
            placeholder: t('customAcpIdPlaceholder'),
            onChange: function (event) { setId(event.target.value) },
          }),
          h('div', { style: { fontSize: 11, color: COLORS.tertiary, lineHeight: '16px' } }, t('customAcpIdHint'))),
        h('div', { style: STYLES.col },
          h('div', { style: labelStyle }, t('customAcpCommand')),
          h('input', {
            value: command, maxLength: 500, style: inputStyle, 'data-testid': 'custom-acp-command',
            placeholder: t('customAcpCommandPlaceholder'),
            onChange: function (event) { setCommand(event.target.value) },
          }),
          h('div', { style: { fontSize: 11, color: COLORS.tertiary, lineHeight: '16px' } }, t('customAcpCommandHint'))),
        h('div', { style: STYLES.col },
          h('div', { style: labelStyle }, t('customAcpArgs')),
          h('textarea', {
            rows: 3, value: argsText, 'data-testid': 'custom-acp-args',
            style: Object.assign({}, inputStyle, { height: 'auto', minHeight: 72, padding: '8px 14px', resize: 'vertical', lineHeight: '22px' }),
            placeholder: t('customAcpArgsPlaceholder'),
            onChange: function (event) { setArgsText(event.target.value) },
          })),
        h('div', { style: STYLES.col },
          h('div', { style: labelStyle }, t('customAcpAuthHint')),
          h('input', {
            value: authHint, maxLength: 300, style: inputStyle, 'data-testid': 'custom-acp-authhint',
            placeholder: t('customAcpAuthHintPlaceholder'),
            onChange: function (event) { setAuthHint(event.target.value) },
          })),
        h('div', { style: STYLES.col },
          h('div', { style: labelStyle }, t('customAcpDescription')),
          h('input', {
            value: description, maxLength: 500, style: inputStyle, 'data-testid': 'custom-acp-description',
            placeholder: t('customAcpDescriptionPlaceholder'),
            onChange: function (event) { setDescription(event.target.value) },
          }))))
    }

    function tierLabel(t, tier) {
      const key = 'tier_' + tier
      const mapped = t(key)
      return mapped && mapped !== key ? mapped : (tier || '')
    }

    function dshSelectionKey(kind, provider, id) {
      return JSON.stringify([kind, provider || '', id])
    }

    function dshCatalogEntries(catalog) {
      const entries = []
      const groups = catalog && Array.isArray(catalog.groups) ? catalog.groups : []
      for (const group of groups) {
        if (!group || typeof group.id !== 'string' || !Array.isArray(group.models)) continue
        for (const model of group.models) {
          if (!model || typeof model.id !== 'string') continue
          entries.push({
            key: dshSelectionKey('model', group.id, model.id),
            provider: group.id,
            providerName: typeof group.name === 'string' && group.name ? group.name : group.id,
            model: model,
          })
        }
      }
      return entries
    }

    function parseDshSelectionKey(value) {
      try {
        const parsed = JSON.parse(value)
        if (Array.isArray(parsed) && parsed.length === 3
          && typeof parsed[0] === 'string' && typeof parsed[1] === 'string' && typeof parsed[2] === 'string') {
          return { kind: parsed[0], provider: parsed[1], id: parsed[2] }
        }
      } catch { /* ignore malformed selection key */ }
      return null
    }

    function isAcpModelOption(option) {
      if (!option || option.type !== 'select') return false
      const category = typeof option.category === 'string' ? option.category.toLowerCase() : ''
      return category === 'model' || /^model$/i.test(option.id)
    }

    function isAcpEffortOption(option) {
      if (!option || option.type !== 'select') return false
      const category = typeof option.category === 'string' ? option.category.toLowerCase() : ''
      return category === 'thought_level' || /^(?:reasoning[_-]?effort|reasoning|effort|thought[_-]?level)$/i.test(option.id)
    }

    function cleanupStatusText(t, status) {
      if (!status) return ''
      const key = 'cleanupStatus_' + status
      const mapped = t(key)
      return mapped && mapped !== key ? mapped : t('cleanupStatus_unknown')
    }

    function MemberDialog(props) {
      const { dialog, t, onDone } = props
      const T = function (key, params) { return fmt(t(key), params) }
      const isEdit = dialog.mode === 'edit'
      const definitions = dialog.definitions || []
      const initialDefId = isEdit ? dialog.member.definitionId : (definitions[0] ? definitions[0].id : '')
      const [definitionId, setDefinitionId] = useState(initialDefId)
      const def = definitions.find(function (item) { return item.id === definitionId }) || null
      const isAcp = (def ? def.type : (isEdit ? dialog.member.definitionType : undefined)) === 'acp'
      const roomId = dialog.roomId || null
      const initialModel = isEdit && dialog.member.model ? dialog.member.model : null
      const [name, setName] = useState(isEdit ? dialog.member.name : '')
      const [roleTag, setRoleTag] = useState(isEdit ? (dialog.member.roleTag || '') : '')
      const [tier, setTier] = useState(isEdit ? dialog.member.permissionTier : (def && def.defaultTier ? def.defaultTier : DEFAULT_PERMISSION_TIER))
      const [staticModelId, setStaticModelId] = useState(initialModel ? initialModel.id : '')
      const [dshModelKey, setDshModelKey] = useState(function () {
        return initialModel ? dshSelectionKey('current', initialModel.provider, initialModel.id) : ''
      })
      const [effort, setEffort] = useState(initialModel && initialModel.effort ? initialModel.effort : '')
      const [acpConfig, setAcpConfig] = useState(function () {
        const raw = isEdit && dialog.member.acpConfig && typeof dialog.member.acpConfig === 'object' && !Array.isArray(dialog.member.acpConfig)
          ? dialog.member.acpConfig
          : null
        return raw ? Object.assign({}, raw) : {}
      })
      const [persona, setPersona] = useState(isEdit ? (dialog.member.personaOverride || '') : '')
      const [modelCatalog, setModelCatalog] = useState(null)
      const [modelCatalogState, setModelCatalogState] = useState('idle')
      const [modelCatalogError, setModelCatalogError] = useState('')
      const [acpOptions, setAcpOptions] = useState([])
      const [acpOptionsState, setAcpOptionsState] = useState('idle')
      const [acpOptionsError, setAcpOptionsError] = useState('')
      const resolveDshInitial = useRef(!!initialModel)

      useEffect(function () {
        if (isEdit) return
        const next = definitions.find(function (item) { return item.id === definitionId }) || null
        setTier(next && next.defaultTier ? next.defaultTier : DEFAULT_PERMISSION_TIER)
        setStaticModelId('')
        setDshModelKey('')
        setEffort('')
        setAcpConfig({})
        setModelCatalog(null)
        setModelCatalogState('idle')
        setModelCatalogError('')
        setAcpOptions([])
        setAcpOptionsState('idle')
        setAcpOptionsError('')
      }, [definitionId])

      useEffect(function () {
        if (isAcp || !def || def.type !== 'dsh') return
        let cancelled = false
        setModelCatalog(null)
        setModelCatalogState('loading')
        setModelCatalogError('')
        apiCall('GET', '/models').then(function (data) {
          if (cancelled) return
          setModelCatalog(data && typeof data === 'object' ? data : { groups: [] })
          setModelCatalogState('ready')
        }).catch(function (error) {
          if (cancelled) return
          setModelCatalogError(error && error.message ? error.message : String(error || ''))
          setModelCatalogState('error')
        })
        return function () { cancelled = true }
      }, [definitionId, isAcp])

      useEffect(function () {
        if (!isAcp || !def || !roomId) return
        let cancelled = false
        setAcpOptions([])
        setAcpOptionsState('loading')
        setAcpOptionsError('')
        apiCall('POST', '/rooms/' + encodeURIComponent(roomId) + '/acp-config-options', { definitionId: def.id }).then(function (data) {
          if (cancelled) return
          setAcpOptions(data && Array.isArray(data.options) ? data.options : [])
          setAcpOptionsState('ready')
        }).catch(function (error) {
          if (cancelled) return
          setAcpOptionsError(error && error.message ? error.message : String(error || ''))
          setAcpOptionsState('error')
        })
        return function () { cancelled = true }
      }, [definitionId, isAcp, roomId])

      const catalogModels = dshCatalogEntries(modelCatalog)
      const selectedDshEntry = dshModelKey
        ? (catalogModels.find(function (item) { return item.key === dshModelKey }) || null)
        : null
      const dshEfforts = selectedDshEntry && selectedDshEntry.model.reasoning && Array.isArray(selectedDshEntry.model.reasoning.efforts)
        ? selectedDshEntry.model.reasoning.efforts
        : []

      useEffect(function () {
        if (isAcp || modelCatalogState !== 'ready' || !resolveDshInitial.current || !dshModelKey) return
        resolveDshInitial.current = false
        const parsed = parseDshSelectionKey(dshModelKey)
        if (!parsed || parsed.kind !== 'current') return
        const entries = dshCatalogEntries(modelCatalog)
        let target = null
        if (parsed.provider) {
          target = entries.find(function (item) { return item.provider === parsed.provider && item.model.id === parsed.id }) || null
        } else {
          const matches = entries.filter(function (item) { return item.model.id === parsed.id })
          const defaultProvider = modelCatalog && modelCatalog.default && typeof modelCatalog.default.provider === 'string'
            ? modelCatalog.default.provider
            : ''
          target = matches.find(function (item) { return item.provider === defaultProvider }) || matches[0] || null
        }
        if (target) setDshModelKey(target.key)
      }, [dshModelKey, isAcp, modelCatalog, modelCatalogState])

      const tiers = def && Array.isArray(def.supportedTiers) && def.supportedTiers.length > 0 ? def.supportedTiers : PERMISSION_TIERS
      const models = (def && Array.isArray(def.models) ? def.models : []).slice()
      if (isEdit && dialog.member.model && !models.some(function (item) { return item.id === dialog.member.model.id })) {
        models.push(dialog.member.model)
      }
      const configModelOption = isAcp ? (acpOptions.find(isAcpModelOption) || null) : null
      const configEffortOption = isAcp
        ? (acpOptions.find(function (item) { return item !== configModelOption && isAcpEffortOption(item) }) || null)
        : null
      const configExtraOptions = isAcp
        ? acpOptions.filter(function (item) {
          return item && item !== configModelOption && item !== configEffortOption
            && (item.type === 'select' || item.type === 'boolean')
        })
        : []

      function updateAcpConfigOption(optionId, value) {
        setAcpConfig(function (previous) {
          const next = Object.assign({}, previous)
          next[optionId] = value
          return next
        })
      }

      function removeAcpConfigOption(optionId) {
        setAcpConfig(function (previous) {
          const next = Object.assign({}, previous)
          delete next[optionId]
          return next
        })
      }

      function selectDshModel(nextKey) {
        setDshModelKey(nextKey)
        const entry = dshCatalogEntries(modelCatalog).find(function (item) { return item.key === nextKey }) || null
        const reasoning = entry && entry.model.reasoning && typeof entry.model.reasoning === 'object' ? entry.model.reasoning : null
        if (reasoning && typeof reasoning.defaultEffort === 'string' && reasoning.defaultEffort) setEffort(reasoning.defaultEffort)
        else setEffort('')
      }

      function dshModelPayload() {
        if (!dshModelKey) return null
        const entry = catalogModels.find(function (item) { return item.key === dshModelKey }) || null
        if (entry) {
          const model = { id: entry.model.id, provider: entry.provider }
          if (effort) model.effort = effort
          return model
        }
        return initialModel ? Object.assign({}, initialModel) : null
      }

      function staticAcpModelPayload() {
        if (!staticModelId) return null
        if (isEdit && initialModel && staticModelId === initialModel.id) return Object.assign({}, initialModel)
        return { id: staticModelId }
      }

      function renderConfigSelect(option, testId) {
        const explicit = Object.prototype.hasOwnProperty.call(acpConfig, option.id)
        const current = explicit ? acpConfig[option.id] : ''
        const items = (Array.isArray(option.options) ? option.options : []).slice()
        if (explicit && current !== '' && !items.some(function (item) { return item.value === current })) {
          items.push({ value: current, name: String(current) })
        }
        return h('select', {
          value: current,
          style: STYLES.input,
          'data-testid': testId,
          onChange: function (event) {
            if (event.target.value === '') removeAcpConfigOption(option.id)
            else updateAcpConfigOption(option.id, event.target.value)
          },
        }, [h('option', { key: '__acp_default', value: '' },
          option.currentValue !== undefined && option.currentValue !== ''
            ? t('defaultModel') + ' (' + String(option.currentValue) + ')'
            : t('defaultModel'))].concat(items.map(function (item) {
          return h('option', { key: String(item.value), value: item.value }, item.name || String(item.value))
        })))
      }

      function submit() {
        const trimmedName = name.trim()
        const trimmedRole = roleTag.trim()
        const trimmedPersona = persona.trim()
        if (!isEdit) {
          if (!def) return
          const payload = { definitionId: def.id, permissionTier: tier }
          if (trimmedName) payload.name = trimmedName
          if (trimmedRole) payload.roleTag = trimmedRole
          if (isAcp) {
            if (!configModelOption) {
              const model = staticAcpModelPayload()
              if (model) payload.model = model
            }
            if (Object.keys(acpConfig).length > 0) payload.acpConfig = acpConfig
          } else {
            const model = dshModelPayload()
            if (model) payload.model = model
          }
          if (trimmedPersona) payload.personaOverride = trimmedPersona
          onDone(payload)
          return
        }
        const payload = { permissionTier: tier }
        const knownConfigIds = new Set(acpOptions.map(function (option) { return option.id }))
        const effectiveConfig = {}
        Object.keys(acpConfig).forEach(function (key) {
          if (acpOptionsState !== 'ready' || acpOptions.length === 0 || knownConfigIds.has(key)) effectiveConfig[key] = acpConfig[key]
        })
        const hadSavedConfig = isEdit && dialog.member.acpConfig && typeof dialog.member.acpConfig === 'object'
          && Object.keys(dialog.member.acpConfig).length > 0
        if (isAcp) {
          if (!configModelOption) {
            const model = staticAcpModelPayload()
            const unchanged = isEdit && initialModel && staticModelId === initialModel.id
              || isEdit && !initialModel && staticModelId === ''
            if (!unchanged) payload.model = model
          }
          if (Object.keys(effectiveConfig).length > 0) payload.acpConfig = effectiveConfig
          else if (hadSavedConfig) payload.acpConfig = {}
        } else {
          const model = dshModelPayload()
          const unchanged = isEdit && initialModel && model
            && model.id === initialModel.id
            && (model.provider || '') === (initialModel.provider || '')
            && (model.effort || '') === (initialModel.effort || '')
          if (!unchanged) payload.model = model
        }
        if (trimmedName) payload.name = trimmedName
        if (trimmedRole) payload.roleTag = trimmedRole
        if (trimmedPersona) payload.personaOverride = trimmedPersona
        onDone(payload)
      }

      const hintStyle = { fontSize: 11, color: COLORS.tertiary }
      const modelCatalogHint = !isAcp && modelCatalogState === 'loading'
        ? h('div', { style: hintStyle, 'data-testid': 'model-catalog-loading' }, t('modelCatalogLoading'))
        : (!isAcp && modelCatalogState === 'error'
          ? h('div', { style: { fontSize: 11, color: COLORS.warn, whiteSpace: 'pre-wrap' }, 'data-testid': 'model-catalog-error' },
            T('modelCatalogFailed', { message: modelCatalogError }))
          : null)
      const acpOptionsHint = isAcp && acpOptionsState === 'loading'
        ? h('div', { style: hintStyle, 'data-testid': 'acp-config-loading' }, t('acpConfigLoading'))
        : (isAcp && acpOptionsState === 'error'
          ? h('div', { style: { fontSize: 11, color: COLORS.warn, whiteSpace: 'pre-wrap' }, 'data-testid': 'acp-config-error' },
            T('acpConfigFailed', { message: acpOptionsError }))
          : null)

      let modelField = null
      if (!isAcp) {
        modelField = h('div', { style: STYLES.col },
          h('div', { style: STYLES.label }, t('model')),
          h('select', {
            value: dshModelKey,
            style: STYLES.input,
            'data-testid': 'member-model',
            onChange: function (event) { selectDshModel(event.target.value) },
          },
            h('option', { value: '' }, t('dshDefaultModel')),
            catalogModels.map(function (item) {
              return h('option', { key: item.key, value: item.key },
                item.providerName + ' / ' + (item.model.name || item.model.id))
            }),
            dshModelKey && !selectedDshEntry
              ? h('option', { key: dshModelKey, value: dshModelKey }, initialModel ? initialModel.id : dshModelKey)
              : null))
      } else if (configModelOption) {
        modelField = h('div', { style: STYLES.col },
          h('div', { style: STYLES.label }, t('model')),
          renderConfigSelect(configModelOption, 'member-model'))
      } else if (acpOptionsState !== 'loading') {
        modelField = h('div', { style: STYLES.col },
          h('div', { style: STYLES.label }, t('model')),
          h('select', {
            value: staticModelId,
            style: STYLES.input,
            'data-testid': 'member-model',
            onChange: function (event) { setStaticModelId(event.target.value) },
          },
            h('option', { value: '' }, t('defaultModel')),
            models.map(function (item) {
              return h('option', { key: item.id, value: item.id }, item.label || item.id)
            })))
      }

      let effortField = null
      if (!isAcp) {
        if (selectedDshEntry && dshEfforts.length > 0) {
          effortField = h('div', { style: STYLES.col },
            h('div', { style: STYLES.label }, t('reasoning')),
            h('select', {
              value: effort,
              style: STYLES.input,
              'data-testid': 'member-effort',
              onChange: function (event) { setEffort(event.target.value) },
            },
              h('option', { value: '' }, t('effortDefault')),
              dshEfforts.map(function (item) {
                return h('option', { key: item.id, value: item.id }, item.name || item.id)
              }),
              effort && !dshEfforts.some(function (item) { return item.id === effort })
                ? h('option', { key: effort, value: effort }, effort)
                : null))
        }
      } else if (configEffortOption) {
        effortField = h('div', { style: STYLES.col },
          h('div', { style: STYLES.label }, t('reasoning')),
          renderConfigSelect(configEffortOption, 'member-effort'))
      }

      const extraConfigFields = configExtraOptions.map(function (option) {
        const explicit = Object.prototype.hasOwnProperty.call(acpConfig, option.id)
        const current = explicit ? acpConfig[option.id] : ''
        if (option.type === 'boolean') {
          return h('div', { key: option.id, style: STYLES.col },
            h('div', { style: STYLES.label }, option.name || option.id),
            h('select', {
              value: explicit ? String(current) : '',
              style: STYLES.input,
              'data-testid': 'acp-config-' + option.id,
              onChange: function (event) {
                if (event.target.value === '') removeAcpConfigOption(option.id)
                else updateAcpConfigOption(option.id, event.target.value === 'true')
              },
            },
            h('option', { value: '' }, t('defaultModel') + (option.currentValue !== undefined ? ' (' + String(option.currentValue) + ')' : '')),
            h('option', { value: 'true' }, 'true'),
            h('option', { value: 'false' }, 'false')))
        }
        return h('div', { key: option.id, style: STYLES.col },
          h('div', { style: STYLES.label }, option.name || option.id),
          renderConfigSelect(option, 'acp-config-' + option.id))
      })

      return h(Modal, {
        title: isEdit ? t('editMember') : t('addMember'),
        onClose: function () { onDone(null) },
        footer: [
          h(DialogBtn, { key: 'cancel', onClick: function () { onDone(null) } }, t('cancel')),
          h(DialogBtn, { key: 'ok', kind: 'primary', disabled: !isEdit && !def, onClick: submit }, isEdit ? t('save') : t('create')),
        ],
      },
      h('div', { style: STYLES.col },
        h('div', { style: STYLES.label }, t('definition')),
        h('select', {
          value: definitionId, disabled: isEdit, style: STYLES.input,
          onChange: function (event) { setDefinitionId(event.target.value) },
        }, definitions.map(function (item) {
          return h('option', { key: item.id, value: item.id }, (item.displayName || item.id) + ' (' + item.type + ')')
        }))),
      def ? h('div', { style: { fontSize: 12, color: COLORS.secondary } },
        (def.description ? def.description + ' ' : '') + (def.type === 'acp' ? 'ACP: ' + (def.acp && def.acp.command ? def.acp.command : '') : 'DSH agent preset: ' + (def.dsh && def.dsh.agentPreset ? def.dsh.agentPreset : 'agent-hub-member'))) : null,
      isEdit ? h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, t('memberEditKeepHint')) : null,
      h('div', { style: STYLES.col },
        h('div', { style: STYLES.label }, t('memberName')),
        h('input', { value: name, style: STYLES.input, placeholder: def ? (def.displayName || def.id) : '', onChange: function (event) { setName(event.target.value) } })),
      h('div', { style: STYLES.col },
        h('div', { style: STYLES.label }, t('roleTag')),
        h('input', { value: roleTag, style: STYLES.input, placeholder: t('roleTagPlaceholder'), onChange: function (event) { setRoleTag(event.target.value) } })),
      h('div', { style: STYLES.col },
        h('div', { style: STYLES.label }, t('permissionTier')),
        h('select', { value: tier, style: STYLES.input, onChange: function (event) { setTier(event.target.value) } },
          tiers.map(function (item) { return h('option', { key: item, value: item }, tierLabel(t, item)) })),
        (tier === 'full' || (isEdit && tier === dialog.member.permissionTier && dialog.member.appliedApproval === 'never'))
          ? h('div', { style: { fontSize: 11, color: COLORS.warn, whiteSpace: 'pre-wrap' }, 'data-testid': 'dialog-no-approval' }, isAcp ? t('noApprovalAcpFullNotice') : t('noApprovalNotice')) : null),
      modelField,
      modelCatalogHint,
      effortField,
      extraConfigFields,
      acpOptionsHint,
      h('div', { style: STYLES.col },
        h('div', { style: STYLES.label }, t('personaOverride')),
        h('textarea', {
          rows: 3, value: persona, style: STYLES.textarea, placeholder: t('personaPlaceholder'),
          onChange: function (event) { setPersona(event.target.value) },
        })))
    }

    function DialogHost(props) {
      const { dialog, t, onDone } = props
      if (!dialog) return null
      if (dialog.type === 'confirm') return h(ConfirmDialog, { dialog, t, onDone })
      if (dialog.type === 'prompt') return h(PromptDialog, { dialog, t, onDone })
      if (dialog.type === 'member') return h(MemberDialog, { dialog, t, onDone })
      return null
    }

    // ---------- panels ----------

    function DefinitionsPanel(props) {
      const { t, definitions, probeResults, onProbe, busy, canProbe, discovery, discoverBusy, canDiscover, onDiscover, importBusyId, onImport, canAddCustom, onCustomOpen } = props
      const T = function (key, params) { return fmt(t(key), params) }
      const agents = discovery && Array.isArray(discovery.agents) ? discovery.agents : null
      const discoveryBlock = h('div', { style: { ...STYLES.card, marginBottom: 8 }, 'data-testid': 'acp-discovery' },
        h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
          h('div', { style: { fontWeight: 600, fontSize: 12 } }, t('acpDiscoveryTitle')),
          h(Btn, {
            disabled: discoverBusy || !canDiscover,
            onClick: function () { onDiscover(true) },
            'data-testid': 'acp-discovery-scan',
          }, discoverBusy ? t('acpDiscoveryScanning') : (agents ? t('acpDiscoveryRescan') : t('acpDiscoveryScan')))),
        h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, t('acpDiscoveryHint')),
        agents === null ? null : (agents.length === 0
          ? h('div', { style: { fontSize: 12, color: COLORS.secondary }, 'data-testid': 'acp-discovery-none' }, t('acpDiscoveryNone'))
          : [
            h('div', { style: { fontSize: 12, color: COLORS.secondary }, 'data-testid': 'acp-discovery-found' }, T('acpDiscoveryFound', { count: agents.length })),
            agents.map(function (agent) {
              const importing = importBusyId === agent.id
              const disabled = !canDiscover || !agent.canImport || !!importBusyId
              return h('div', { key: agent.id, style: { ...STYLES.card, marginTop: 6 }, 'data-testid': 'acp-agent-' + agent.id },
                h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
                  h('div', { style: { fontWeight: 600, fontSize: 12 } }, agent.displayName || agent.id),
                  h(Btn, {
                    disabled: disabled,
                    onClick: function () { onImport(agent) },
                    'data-testid': 'acp-import-' + agent.id,
                  }, importing ? t('acpDiscoveryImporting') : (agent.existing ? t('acpDiscoveryExisting') : t('acpDiscoveryImport')))),
                h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, agent.id + ' · ' + (agent.command || '')),
                agent.description ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, agent.description) : null,
                agent.version ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, T('acpDiscoveryVersion', { version: agent.version })) : null,
                agent.authHint ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, T('acpDiscoveryAuthHint', { hint: agent.authHint })) : null
              )
            }),
          ]))
      const definitionsBlock = !definitions || definitions.length === 0
        ? h('div', { style: { color: COLORS.secondary, fontSize: 12 } }, t('noDefinitions'))
        : definitions.map(function (def) {
          const result = probeResults[def.id]
          return h('div', { key: def.id, style: STYLES.card, 'data-testid': 'definition-' + def.id },
            h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
              h('div', { style: { fontWeight: 600 } }, def.displayName || def.id),
              h('div', { style: STYLES.row },
                h(Chip, null, def.type === 'acp' ? 'ACP' : 'DSH'),
                def.type === 'acp' ? h(Btn, {
                  disabled: busy || !canProbe,
                  onClick: function () { onProbe(def) },
                }, busy ? t('probing') : (result ? t('reprobe') : t('probe'))) : null)),
            h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, def.id),
            def.description ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, def.description) : null,
            h('div', { style: { fontSize: 12, color: COLORS.secondary } },
              t('type') + ': ' + (def.type === 'acp' ? ('ACP' + (def.acp && def.acp.command ? ' · ' + def.acp.command : '')) : ('DSH · ' + (def.dsh && def.dsh.agentPreset ? def.dsh.agentPreset : 'agent-hub-member')))),
            h('div', { style: { fontSize: 12, color: COLORS.secondary } },
              t('supportedTiers') + ': ' + (def.supportedTiers || []).map(function (item) { return tierLabel(t, item) }).join(' / ') + ' · ' + t('defaultTier') + ': ' + tierLabel(t, def.defaultTier || DEFAULT_PERMISSION_TIER)),
            Array.isArray(def.models) && def.models.length > 0
              ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, t('model') + ': ' + def.models.map(function (item) { return item.label || item.id }).join(' / ')) : null,
            def.type === 'acp' && def.acp && def.acp.authHint
              ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, T('probeHint', { hint: def.acp.authHint })) : null,
            result ? h('div', {
              style: { fontSize: 12, color: result.status === 'available' ? COLORS.success : COLORS.warn, whiteSpace: 'pre-wrap' },
              'data-testid': 'probe-result-' + def.id,
            },
            (result.status === 'available' ? t('probeAvailable') : result.status === 'missing' ? t('probeMissing') : result.status === 'not-executable' ? t('probeNotExecutable') : result.status === 'timeout' ? t('probeTimeout') : t('probeError')),
            result.version ? '\n' + T('probeVersion', { version: result.version }) : '',
            typeof result.durationMs === 'number' ? '\n' + T('probeDuration', { duration: result.durationMs }) : '',
            result.authHint ? '\n' + T('probeHint', { hint: result.authHint }) : '',
            result.command ? '\n' + T('probeCommand', { command: result.command }) : '',
            result.error ? '\n' + T('probeErrorText', { error: result.error }) : '') : null)
        })
      return h('div', { style: STYLES.col },
        discoveryBlock,
        h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
          h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, t('definitionsReadOnly')),
          h(Btn, { disabled: !canAddCustom, onClick: onCustomOpen, 'data-testid': 'custom-acp-open' }, t('customAcpOpen'))),
        definitionsBlock
      )
    }

    function AgentHubSettingsSection(props) {
      const t = typeof props.t === 'function' ? props.t : function (key) { return key }
      const T = function (key, params) { return fmt(t(key), params) }
      const [boot, setBoot] = useState(null)
      const [loadError, setLoadError] = useState(null)
      const [loading, setLoading] = useState(true)
      const [probeResults, setProbeResults] = useState({})
      const [probeBusyId, setProbeBusyId] = useState(null)
      const [acpDiscovery, setAcpDiscovery] = useState(null)
      const [acpDiscoverError, setAcpDiscoverError] = useState(null)
      const [acpDiscoverBusy, setAcpDiscoverBusy] = useState(false)
      const [acpImportBusyId, setAcpImportBusyId] = useState(null)
      const [customAcpOpen, setCustomAcpOpen] = useState(false)
      const [notice, setNotice] = useState(null)
      const discoveryAskedRef = useRef(false)
      const noticeTimerRef = useRef(null)

      function errText(err) {
        const code = err && err.code ? String(err.code) : ''
        if (code) {
          const byCode = t('err_' + code)
          if (byCode && byCode !== ('err_' + code)) return byCode
        }
        return (err && err.message) ? String(err.message) : String(err)
      }
      function notify(kind, text) {
        setNotice({ kind: kind, text: text })
        clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = setTimeout(function () { setNotice(null) }, 5000)
      }

      const load = useCallback(async function () {
        setLoading(true)
        try {
          const data = await apiCall('GET', '/bootstrap')
          setBoot(data)
          setLoadError(null)
        } catch (err) {
          setLoadError(err)
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(function () { load() }, [load])
      useEffect(function () {
        return function () { clearTimeout(noticeTimerRef.current) }
      }, [])

      const bootLocked = !!(boot && (boot.locked || boot.lock))
      const canProbe = !!(boot && !bootLocked && !(boot.integrity && boot.integrity.paused))
      const canDiscover = !!(boot && !bootLocked)
      const definitions = boot && Array.isArray(boot.definitions) ? boot.definitions : []
      const integrity = boot && boot.integrity ? boot.integrity : null
      const canAddCustom = !!(boot && !bootLocked && !(integrity && integrity.paused))

      async function probeDefinition(def) {
        if (probeBusyId) return
        setProbeBusyId(def.id)
        try {
          const res = await apiCall('POST', '/definitions/' + pathId(def.id) + '/probe', { requestId: newId() })
          setProbeResults(function (prev) { return Object.assign({}, prev, { [def.id]: res }) })
        } catch (err) {
          notify('error', errText(err))
        } finally {
          setProbeBusyId(null)
        }
      }

      async function discoverAcpAgents(force) {
        if (acpDiscoverBusy) return
        setAcpDiscoverBusy(true)
        setAcpDiscoverError(null)
        try {
          const body = { requestId: newId() }
          if (force) body.force = true
          const res = await apiCall('POST', '/acp-agents/discover', body)
          setAcpDiscovery(res)
        } catch (err) {
          setAcpDiscoverError(err)
        } finally {
          setAcpDiscoverBusy(false)
        }
      }

      async function importAcpAgent(agent) {
        if (acpImportBusyId) return
        setAcpImportBusyId(agent.id)
        try {
          await apiCall('POST', '/acp-agents/import', { requestId: newId(), agentId: agent.id })
          notify('ok', T('acpDiscoveryImported', { name: agent.displayName || agent.id }))
          setAcpDiscovery(function (prev) {
            if (!prev || !Array.isArray(prev.agents)) return prev
            return Object.assign({}, prev, {
              agents: prev.agents.map(function (item) {
                return item.id === agent.id ? Object.assign({}, item, { existing: true, canImport: false }) : item
              }),
            })
          })
          await load()
        } catch (err) {
          notify('error', errText(err))
        } finally {
          setAcpImportBusyId(null)
        }
      }

      async function handleCustomCreated(def) {
        setCustomAcpOpen(false)
        notify('ok', T('customAcpCreated', { name: def.displayName || def.id }))
        setAcpDiscovery(function (prev) {
          if (!prev || !Array.isArray(prev.agents)) return prev
          return Object.assign({}, prev, {
            agents: prev.agents.map(function (item) {
              return item.id === def.id ? Object.assign({}, item, { existing: true, canImport: false }) : item
            }),
          })
        })
        await load()
      }

      useEffect(function () {
        if (!boot || bootLocked || discoveryAskedRef.current) return
        discoveryAskedRef.current = true
        discoverAcpAgents(false)
      }, [boot, bootLocked])

      return h('div', {
        'data-testid': 'agent-hub-settings',
        style: { width: '100%', maxWidth: 760, boxSizing: 'border-box', padding: '4px 2px' },
      },
      h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 4 } }, t('settingsTitle')),
      loadError ? h(Banner, { kind: 'error' }, T('bootError', { message: errText(loadError) })) : null,
      integrity && integrity.status !== 'ok' && integrity.status !== 'first-load'
        ? h(Banner, { kind: integrity.paused ? 'error' : 'warn' },
          t('integrityTitle') + ': ' + integrity.status + (integrity.message ? ' — ' + integrity.message : ''))
        : null,
      acpDiscoverError ? h(Banner, { kind: 'warn' }, errText(acpDiscoverError)) : null,
      notice ? h('div', {
        role: 'status',
        style: {
          fontSize: 12, padding: '8px 10px', borderRadius: COLORS.radius, marginBottom: 8,
          border: '1px solid ' + (notice.kind === 'error' ? COLORS.error : COLORS.success),
          color: notice.kind === 'error' ? COLORS.error : COLORS.success,
        },
      }, notice.text) : null,
      loading && !boot ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, t('loadingMore')) : null,
      boot ? h(DefinitionsPanel, {
        t: t, definitions: definitions, probeResults: probeResults,
        onProbe: probeDefinition, busy: !!probeBusyId || loading, canProbe: canProbe,
        discovery: acpDiscovery, discoverBusy: acpDiscoverBusy, canDiscover: canDiscover,
        onDiscover: discoverAcpAgents, importBusyId: acpImportBusyId, onImport: importAcpAgent,
        canAddCustom: canAddCustom, onCustomOpen: function () { setCustomAcpOpen(true) },
      }) : null,
      customAcpOpen ? h(CustomAcpDialog, {
        t: t, errText: errText,
        onClose: function () { setCustomAcpOpen(false) },
        onCreated: handleCustomCreated,
      }) : null)
    }

    function AgentHubSettingsIcon() {
      return h(HubIcon, { size: 16 })
    }

    function MembersPanel(props) {
      const { t, room, definitions, canWrite, canManage, canDisconnect, busy, onAdd, onEdit, onRemove, onDisconnect } = props
      const members = room && Array.isArray(room.members) ? room.members : []
      const defById = {}
      for (const def of definitions || []) defById[def.id] = def
      const isAcpMember = function (member) {
        const def = defById[member.definitionId]
        if (def) return def.type === 'acp'
        if (member.definitionType === 'acp' || member.definitionType === 'dsh') return member.definitionType === 'acp'
        return Boolean(member.session && (typeof member.session.acpSessionId === 'string' || typeof member.session.pid === 'number'))
      }
      const T = function (key, params) { return fmt(t(key), params) }
      return h('div', { style: STYLES.col },
        h(Btn, { kind: 'primary', disabled: busy || !canWrite, onClick: onAdd, 'data-testid': 'add-member' }, t('addMember')),
        members.length === 0 ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, t('noMembers')) : null,
        members.map(function (member) {
          const def = defById[member.definitionId]
          const statusKey = 'memberStatus_' + String(member.status).replace(/-/g, '_')
          return h('div', { key: member.id, style: STYLES.card, 'data-testid': 'member-' + member.id },
            h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
              h('div', { style: STYLES.row },
                h('span', { style: { fontWeight: 600 } }, member.name),
                member.roleTag ? h(Chip, null, member.roleTag) : null,
                h(Chip, { style: { color: member.status === 'error' ? COLORS.error : COLORS.secondary } }, t(statusKey))),
              h('div', { style: STYLES.row },
                h(Btn, { kind: 'ghost', disabled: busy || !canWrite, onClick: function () { onEdit(member) } }, t('edit')),
                h(Btn, { kind: 'ghost', disabled: busy || !canDisconnect, onClick: function () { onDisconnect(member) } }, t('disconnect')),
                h(Btn, { kind: 'ghost', disabled: busy || !canWrite, onClick: function () { onRemove(member) } }, t('remove')))),
            h('div', { style: { fontSize: 11, color: COLORS.tertiary } },
              (def ? (def.displayName || def.id) : member.definitionId) + ' · ' +
              (isAcpMember(member)
                ? ('ACP' + (def && def.acp && def.acp.command ? ' · ' + def.acp.command : ''))
                : ('preset: ' + (def && def.dsh && def.dsh.agentPreset ? def.dsh.agentPreset : 'agent-hub-member')))),
            h('div', { style: { fontSize: 11, color: COLORS.secondary } },
              t('permissionTier') + ': ' + tierLabel(t, member.permissionTier) +
              (member.appliedPreset ? ' · ' + t('appliedPreset') + ': ' + member.appliedPreset : '') +
              (member.model ? ' · ' + t('model') + ': ' + (member.model.id + (member.model.effort ? ' (' + member.model.effort + ')' : '')) : '')),
            (member.permissionTier === 'full' || member.appliedApproval === 'never')
              ? h('div', { style: { fontSize: 11, color: COLORS.warn, whiteSpace: 'pre-wrap' }, 'data-testid': 'member-no-approval-' + member.id }, isAcpMember(member) ? t('noApprovalAcpFullNotice') : t('noApprovalNotice')) : null,
            member.homeDir ? h('div', { style: { fontSize: 11, color: COLORS.secondary, wordBreak: 'break-all' } },
              t('homeDir') + ': ' + member.homeDir + ' ',
              h('button', {
                type: 'button',
                style: { border: 'none', background: 'transparent', color: COLORS.brand, cursor: 'pointer', fontSize: 11, padding: 0 },
                onClick: function () { copyText(member.homeDir) },
              }, t('copy'))) : null,
            member.lastError ? h('div', { style: { fontSize: 11, color: COLORS.error, whiteSpace: 'pre-wrap' } },
              T('activityError', { name: member.name, error: member.lastError }) + '\n' + T('logPath', { memberId: member.id })) : null,
            member.personaOverride ? h('div', { style: { fontSize: 11, color: COLORS.secondary, whiteSpace: 'pre-wrap', maxHeight: 60, overflow: 'hidden' } },
              t('personaOverride') + ': ' + member.personaOverride) : null)
        }))
    }

    function SettingsPanel(props) {
      const { t, view, canWrite, busy, onSave } = props
      const T = function (key, params) { return fmt(t(key), params) }
      const room = view && view.room ? view.room : null
      const settings = room && room.settings ? room.settings : { executionMode: 'serial', historyWindow: 30, homeScope: 'project' }
      const [mode, setMode] = useState(settings.executionMode === 'parallel' ? 'parallel' : 'serial')
      const [historyWindow, setHistoryWindow] = useState(String(settings.historyWindow || 30))
      const [homeScope, setHomeScope] = useState(settings.homeScope === 'room' ? 'room' : 'project')
      const roomId = room ? room.id : ''
      useEffect(function () {
        setMode(settings.executionMode === 'parallel' ? 'parallel' : 'serial')
        setHistoryWindow(String(settings.historyWindow || 30))
        setHomeScope(settings.homeScope === 'room' ? 'room' : 'project')
      }, [roomId, settings.executionMode, settings.historyWindow, settings.homeScope])
      if (!room) return null
      const changed = mode !== (settings.executionMode === 'parallel' ? 'parallel' : 'serial') ||
        Number(historyWindow) !== settings.historyWindow || homeScope !== (settings.homeScope === 'room' ? 'room' : 'project')
      return h('div', { style: STYLES.col },
        h('div', { style: STYLES.label }, t('executionMode')),
        h('select', {
          value: mode, style: STYLES.input, disabled: busy || !canWrite,
          onChange: function (event) { setMode(event.target.value) },
        },
        h('option', { value: 'serial' }, t('modeSerial') + ' — ' + t('modeSerialHint')),
        h('option', { value: 'parallel' }, t('modeParallel') + ' — ' + t('modeParallelHint'))),
        h('div', { style: STYLES.label }, t('historyWindow')),
        h('input', {
          type: 'number', min: 1, max: 500, value: historyWindow, style: STYLES.input, disabled: busy || !canWrite,
          onChange: function (event) { setHistoryWindow(event.target.value) },
        }),
        h('div', { style: STYLES.label }, t('homeScope')),
        h('select', {
          value: homeScope, style: STYLES.input, disabled: busy || !canWrite,
          onChange: function (event) { setHomeScope(event.target.value) },
        },
        h('option', { value: 'project' }, t('homeScopeProject')),
        h('option', { value: 'room' }, t('homeScopeRoom'))),
        h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, T('roomMeta', { rev: room.rev, time: fmtTime(room.createdAt || room.updatedAt) })),
        h(Btn, {
          kind: 'primary', disabled: busy || !canWrite || !changed,
          onClick: function () {
            const payload = {}
            const nextMode = mode
            const nextHistory = Number(historyWindow)
            if (nextMode !== (settings.executionMode === 'parallel' ? 'parallel' : 'serial')) payload.executionMode = nextMode
            if (nextHistory !== settings.historyWindow) payload.historyWindow = nextHistory
            if (homeScope !== (settings.homeScope === 'room' ? 'room' : 'project')) payload.homeScope = homeScope
            onSave(payload)
          },
        }, t('saveSettings')))
    }

    function HandoffPanel(props) {
      const { t, T, roomId, targetsData, canWrite, busy, onSend, draft } = props
      const [title, setTitle] = useState('')
      const [body, setBody] = useState('')
      const [mode, setMode] = useState('new')
      const [sessionId, setSessionId] = useState('')
      const [preset, setPreset] = useState('')
      const [confirmedPreset, setConfirmedPreset] = useState(undefined)

      useEffect(function () {
        if (!targetsData) return
        const available = Array.isArray(targetsData.availablePresets) ? targetsData.availablePresets : []
        const firstAvailable = available.length > 0
          ? (typeof available[0] === 'string' ? available[0] : (available[0] && (available[0].id || available[0].name)) || '')
          : ''
        setPreset(function (prev) { return prev || targetsData.defaultAgentPreset || firstAvailable || '' })
        setSessionId(function (prev) {
          if (prev && targetsData.targets && targetsData.targets.some(function (item) { return item.sessionId === prev })) return prev
          return targetsData.targets && targetsData.targets[0] ? targetsData.targets[0].sessionId : ''
        })
      }, [targetsData])

      useEffect(function () {
        setTitle(''); setBody(''); setConfirmedPreset(undefined); setMode('new')
        setPreset(''); setSessionId('')
      }, [roomId])

      useEffect(function () {
        if (!draft) return
        setTitle(draft.title || '')
        setBody(draft.body || '')
        setMode(draft.mode === 'existing' ? 'existing' : 'new')
        setSessionId(draft.sessionId || '')
        setPreset(draft.preset || '')
        setConfirmedPreset(undefined)
      }, [draft && draft.key])

      const targets = targetsData && Array.isArray(targetsData.targets) ? targetsData.targets : []
      const presets = targetsData && Array.isArray(targetsData.availablePresets) ? targetsData.availablePresets : []
      const defaultPreset = targetsData ? targetsData.defaultAgentPreset : ''
      const selectedTarget = targets.find(function (item) { return item.sessionId === sessionId }) || null
      const actualPreset = mode === 'existing'
        ? (selectedTarget && selectedTarget.agentPreset ? selectedTarget.agentPreset : null)
        : (preset || defaultPreset || null)

      // Clear the preset confirmation only when the effective preset inputs change;
      // a routine targets refresh must not discard a confirmation the user just gave.
      useEffect(function () {
        setConfirmedPreset(undefined)
      }, [mode, sessionId, preset, actualPreset])

      function submit() {
        if (!title.trim()) { onSend(null, 'title'); return }
        if (!body.trim()) { onSend(null, 'body'); return }
        if (mode === 'existing' && !sessionId) { onSend(null, 'target'); return }
        let target
        if (mode === 'existing') {
          target = { mode: 'existing', sessionId }
          if (actualPreset) target.acknowledgedAgentPreset = actualPreset
        } else {
          target = { mode: 'new' }
          if (preset) target.agentPreset = preset
          if (actualPreset) target.acknowledgedAgentPreset = actualPreset
        }
        if (confirmedPreset === undefined || confirmedPreset !== (actualPreset || '')) { onSend(null, 'preset'); return }
        if (confirmedPreset) target.acknowledgedAgentPreset = confirmedPreset
        onSend({ title: title.trim(), body, target })
      }

      return h('div', { style: STYLES.col },
        targets.length === 0 && mode === 'existing'
          ? h('div', { style: { fontSize: 12, color: COLORS.warn } }, t('handoffNoTargets')) : null,
        h('div', { style: STYLES.label }, t('handoffTarget')),
        h('select', { value: mode, style: STYLES.input, onChange: function (event) { setMode(event.target.value); setConfirmedPreset(undefined) } },
          h('option', { value: 'new' }, t('handoffTargetNew')),
          h('option', { value: 'existing' }, t('handoffTargetExisting'))),
        mode === 'existing'
          ? h('div', { style: STYLES.col },
            h('div', { style: STYLES.label }, t('handoffSession')),
            h('select', { value: sessionId, style: STYLES.input, disabled: targets.length === 0, onChange: function (event) { setSessionId(event.target.value); setConfirmedPreset(undefined) } },
              targets.length === 0
                ? h('option', { value: '' }, t('handoffNoTargets'))
                : targets.map(function (item) {
                  return h('option', { key: item.sessionId, value: item.sessionId }, (item.title || item.sessionId) + (item.agentPreset ? ' · ' + item.agentPreset : ''))
                })),
            h('div', { style: { fontSize: 11, color: COLORS.secondary, wordBreak: 'break-all' } },
              t('handoffPreset') + ': ' + (actualPreset || t('handoffDefaultPreset'))))
          : h('div', { style: STYLES.col },
            h('div', { style: STYLES.label }, t('handoffPreset')),
            h('select', { value: preset, style: STYLES.input, onChange: function (event) { setPreset(event.target.value); setConfirmedPreset(undefined) } },
              h('option', { value: '', disabled: !defaultPreset }, t('handoffDefaultPreset') + (defaultPreset ? ' (' + defaultPreset + ')' : '')),
              presets.map(function (item) {
                const id = typeof item === 'string' ? item : (item && (item.id || item.name)) || ''
                const label = typeof item === 'string' ? item : (item && (item.name || item.id)) || id
                return h('option', { key: id, value: id }, label)
              })),
            h('div', { style: { fontSize: 11, color: COLORS.secondary } }, t('handoffPreset') + ': ' + (actualPreset || '—'))),
        (mode === 'existing' && !actualPreset)
          ? h('div', { style: { fontSize: 12, color: COLORS.warn } }, t('presetUnknown'))
          : h('label', { style: { ...STYLES.row, fontSize: 12, color: COLORS.secondary, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: confirmedPreset !== undefined && confirmedPreset === (actualPreset || ''),
              onChange: function (event) { setConfirmedPreset(event.target.checked ? (actualPreset || '') : undefined) },
            }),
            t('handoffConfirmPreset')),
        h('div', { style: STYLES.col },
          h('div', { style: STYLES.label }, t('handoffTitle')),
          h('input', { value: title, style: STYLES.input, onChange: function (event) { setTitle(event.target.value) } })),
        h('div', { style: STYLES.col },
          h('div', { style: STYLES.label }, t('handoffBody')),
          h('textarea', { rows: 5, value: body, style: STYLES.textarea, onChange: function (event) { setBody(event.target.value) } })),
        h(Btn, {
          kind: 'primary', disabled: busy || !canWrite || confirmedPreset === undefined || confirmedPreset !== (actualPreset || '') || !title.trim() || !body.trim() || (mode === 'existing' && !sessionId) || !actualPreset,
          onClick: submit, 'data-testid': 'handoff-submit',
        }, t('handoffSubmit')))
    }

    function ApprovalCard(props) {
      const { t, T, approval, members, nowMs, canWrite, busy, onDecide } = props
      const member = members.find(function (item) { return item.id === approval.memberId }) || null
      const name = approval.memberName || (member ? member.name : approval.memberId)
      const pending = approval.status === 'pending'
      const ms = Date.parse(approval.expiresAt)
      const expired = pending && !Number.isNaN(ms) && ms <= nowMs
      const allowOption = (approval.options || []).find(function (option) { return option.kind === 'allow-once' }) || null
      const rejectOption = (approval.options || []).find(function (option) { return option.kind === 'reject' }) || null
      const statusText = t('approvalStatus_' + approval.status)
      return h('div', { style: { ...STYLES.card, borderColor: pending ? COLORS.warn : COLORS.border }, 'data-testid': 'approval-' + approval.id },
        h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
          h('div', { style: { fontWeight: 600 } }, t('approval') + (approval.title ? ' · ' + approval.title : '')),
          h(Chip, { style: { color: pending ? COLORS.warn : COLORS.secondary } }, pending ? (expired ? t('approvalExpired') : statusText) : statusText)),
        h('div', { style: { fontSize: 12, color: COLORS.secondary } }, name),
        approval.preset ? h('div', { style: { fontSize: 11, color: COLORS.tertiary }, 'data-testid': 'approval-preset-' + approval.id }, T('approvalPreset', { preset: approval.preset })) : null,
        approval.toolName ? h('div', { style: { fontSize: 12 } }, T('approvalTool', { name: approval.toolName })) : null,
        approval.description ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, T('approvalDescription', { text: approval.description })) : null,
        approval.source ? h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, T('approvalSource', { source: approval.source === 'acp' ? 'ACP' : 'DSH' })) : null,
        approval.decision ? h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, t('approvalStatus_' + approval.status)) : null,
        approval.decidedBy ? h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, T('approvalDecidedBy', { by: t('decidedBy_' + approval.decidedBy) })) : null,
        pending && !expired
          ? h('div', { style: { ...STYLES.row, marginTop: 4 } },
            h('div', { style: { fontSize: 12, color: COLORS.secondary } }, T('approvalCountdown', { time: countdown(approval.expiresAt, nowMs) })),
            allowOption || rejectOption ? null : h('div', { style: { fontSize: 12, color: COLORS.warn } }, t('approvalNoOptions')),
            canWrite ? (allowOption ? h(Btn, {
              kind: 'primary', disabled: busy,
              onClick: function () { onDecide(approval.id, 'allow-once') },
              'data-testid': 'approval-allow-' + approval.id,
            }, allowOption.label || t('approvalAllowOnce')) : null) : null,
            canWrite ? (rejectOption || allowOption ? h(Btn, {
              kind: 'danger', disabled: busy,
              onClick: function () { onDecide(approval.id, 'reject') },
              'data-testid': 'approval-reject-' + approval.id,
            }, rejectOption ? (rejectOption.label || t('approvalReject')) : t('approvalReject')) : null) : null)
          : null)
    }

    // ---------- main panel ----------

    function HubPage(props) {
      const t = typeof props.t === 'function' ? props.t : function (key) { return key }
      const T = function (key, params) { return fmt(t(key), params) }

      const [boot, setBoot] = useState(null)
      const [bootError, setBootError] = useState(null)
      const [workspaceId, setWorkspaceId] = useState('')
      const [roomId, setRoomId] = useState('')
      const [view, setView] = useState(null)
      const [viewError, setViewError] = useState(null)
      const [pollError, setPollError] = useState(false)
      const [nowMs, setNowMs] = useState(Date.now())
      const [composer, setComposer] = useState('')
      const [mentions, setMentions] = useState([])
      const [mentionQuery, setMentionQuery] = useState(null)
      const [targets, setTargets] = useState([])
      const [taskText, setTaskText] = useState('')
      const [taskDirty, setTaskDirty] = useState(false)
      const [rightTab, setRightTab] = useState('members')
      const [rightOpen, setRightOpen] = useState(true)
      const [dialog, setDialog] = useState(null)
      const [toast, setToast] = useState(null)
      const [busy, setBusy] = useState(false)
      const actionBusyRef = useRef(false)
      const [pollEpoch, setPollEpoch] = useState(0)
      const [bootEpoch, setBootEpoch] = useState(0)
      const [handoffTargets, setHandoffTargets] = useState(null)
      const [handoffDraft, setHandoffDraft] = useState(null)
      const [loadMoreBusy, setLoadMoreBusy] = useState(false)
      const [loadMorePartial, setLoadMorePartial] = useState(null)

      const roomIdRef = useRef(roomId)
      roomIdRef.current = roomId
      const viewRef = useRef(view)
      viewRef.current = view
      const wsRef = useRef(workspaceId)
      wsRef.current = workspaceId
      const dialogResolver = useRef(null)
      const toastTimerRef = useRef(null)
      const messagesRef = useRef(null)
      const lastMessageCountRef = useRef(0)
      const pendingRoomRef = useRef(null)
      const selfDeletedRoomsRef = useRef(new Set())
      const earlierRef = useRef({ roomId: '', anchor: null, cursor: 0 })

      function notify(kind, text) {
        setToast({ kind, text })
        clearTimeout(toastTimerRef.current)
        toastTimerRef.current = setTimeout(function () { setToast(null) }, kind === 'error' ? 8000 : 4000)
      }
      function errText(err) {
        const code = err && err.code
        const key = 'err_' + code
        const mapped = t(key)
        if (mapped && mapped !== key) return mapped
        return (err && err.message) || t('err_UNKNOWN')
      }
      function notifyError(err) {
        if (err && err.code === 'LOCKED') refreshBoot()
        notify('error', errText(err))
      }
      function waitingOnText(waitingOn) {
        if (!waitingOn) return '-'
        const rooms = boot && Array.isArray(boot.rooms) ? boot.rooms : []
        const workspaces = boot && Array.isArray(boot.workspaces) ? boot.workspaces : []
        function roomTitle(id) {
          const owner = rooms.find(function (item) { return item.id === id })
          return owner && owner.title ? owner.title : ''
        }
        function workspaceTitle(id) {
          const workspace = workspaces.find(function (item) { return item.id === id })
          const title = workspace && (workspace.title || workspace.name)
          return title ? title : ''
        }
        function lockTitle(key) {
          const direct = roomTitle(key) || workspaceTitle(key)
          if (direct) return direct
          if (typeof key === 'string' && key.indexOf('parallel:') === 0) return roomTitle(key.slice('parallel:'.length))
          return ''
        }
        if (typeof waitingOn === 'string') {
          return roomTitle(waitingOn) || workspaceTitle(waitingOn) || t('waitingOnOther')
        }
        if (typeof waitingOn === 'object') {
          const fromRoom = waitingOn.roomId ? roomTitle(waitingOn.roomId) : ''
          if (fromRoom) return fromRoom
          const fromLock = waitingOn.lockKey ? lockTitle(waitingOn.lockKey) : ''
          if (fromLock) return fromLock
          return t('waitingOnOther')
        }
        return t('waitingOnOther')
      }
      function ask(spec) {
        return new Promise(function (resolve) {
          dialogResolver.current = resolve
          setDialog(spec)
        })
      }
      function finishDialog(value) {
        const resolve = dialogResolver.current
        dialogResolver.current = null
        setDialog(null)
        if (resolve) resolve(value)
      }
      const kick = useCallback(function () { setPollEpoch(function (n) { return n + 1 }) }, [])
      const refreshBoot = useCallback(function () { setBootEpoch(function (n) { return n + 1 }) }, [])

      // Only run the clock while an approval countdown is visible, so an
      // idle page no longer re-renders HubPage every second. HubPage stays a
      // single component (accepted: no state/logic duplication; splitting is
      // deferred until a concrete maintainability problem appears).
      const approvalList = view && Array.isArray(view.approvals) ? view.approvals : []
      const hasPendingApproval = approvalList.some(function (item) { return item && item.status === 'pending' })
      useEffect(function () {
        if (!hasPendingApproval) return
        setNowMs(Date.now())
        const timer = setInterval(function () { setNowMs(Date.now()) }, 1000)
        return function () { clearInterval(timer) }
      }, [hasPendingApproval])
      useEffect(function () {
        return function () { clearTimeout(toastTimerRef.current) }
      }, [])

      const applyBoot = useCallback(function (data) {
        setBoot(data)
        if (pendingRoomRef.current && data && Array.isArray(data.rooms) && data.rooms.some(function (r) { return r.id === pendingRoomRef.current })) pendingRoomRef.current = null
        const prev = wsRef.current
        const workspaces = data && Array.isArray(data.workspaces) ? data.workspaces : []
        if (!prev || !workspaces.some(function (w) { return w.id === prev })) {
          const okOne = workspaces.find(function (w) { return w.status === 'ok' }) || workspaces[0]
          const next = okOne ? okOne.id : ''
          wsRef.current = next
          setWorkspaceId(next)
        }
      }, [])

      // bootstrap polling (5s visible / 15s hidden)
      useEffect(function () {
        let cancelled = false
        let timer = null
        function schedule() {
          if (cancelled) return
          const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
          timer = setTimeout(function () { tick(false) }, hidden ? 15000 : 5000)
        }
        async function tick(initial) {
          try {
            const data = await apiCall('GET', '/bootstrap')
            if (cancelled) return
            if (initial) setBootError(null)
            applyBoot(data)
          } catch (err) {
            if (cancelled) return
            if (initial) setBootError(err)
          }
          schedule()
        }
        tick(true)
        return function () { cancelled = true; clearTimeout(timer) }
      }, [applyBoot, bootEpoch])

      // keep current room valid when boot/workspace changes
      useEffect(function () {
        if (!boot) return
        const rooms = Array.isArray(boot.rooms) ? boot.rooms : []
        const staleRooms = Array.isArray(boot.staleRooms) ? boot.staleRooms : []
        const exists = rooms.some(function (r) { return r.id === roomId }) || staleRooms.some(function (r) { return r.roomId === roomId })
        if (roomId && (exists || pendingRoomRef.current === roomId)) return
        const inWs = rooms.filter(function (r) { return r.workspaceId === workspaceId })
        setRoomId(inWs.length > 0 ? inWs[0].id : '')
      }, [boot, workspaceId, roomId])

      // room polling (1s visible / 5s hidden) with incremental sinceSeq
      useEffect(function () {
        if (!roomId) {
          // Keep viewError so a 404 error banner survives clearing roomId.
          setView(null); setPollError(false)
          return undefined
        }
        let cancelled = false
        let timer = null
        function schedule() {
          if (cancelled) return
          const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
          timer = setTimeout(function () { tick() }, hidden ? 5000 : 1000)
        }
        async function tick() {
          try {
            const cur = viewRef.current && viewRef.current.room && viewRef.current.room.id === roomId ? viewRef.current : null
            let data
            let incremental = false
            const durable = cur && Array.isArray(cur.messages) ? cur.messages.filter(function (item) { return !item.optimistic }) : []
            if (cur && durable.length > 0) {
              const lastSeq = durable.reduce(function (max, item) { return Math.max(max, typeof item.seq === 'number' ? item.seq : 0) }, 0)
              data = await apiCall('GET', '/rooms/' + pathId(roomId) + '?sinceSeq=' + lastSeq + '&limit=500')
              incremental = true
            } else {
              data = await apiCall('GET', '/rooms/' + pathId(roomId) + '?limit=200')
            }
            if (cancelled) return
            setPollError(false)
            setViewError(null)
            setView(function (prev) {
              const prevMessages = prev && prev.room && prev.room.id === roomId && Array.isArray(prev.messages) ? prev.messages : []
              if (incremental && prev && prev.room && prev.room.id === roomId) {
                const incoming = Array.isArray(data.messages) ? data.messages : []
                const incomingReqs = new Set()
                for (const item of incoming) if (item && item.requestId) incomingReqs.add(item.requestId)
                const base = prevMessages.filter(function (item) { return !(item.optimistic && incomingReqs.has(item.requestId)) })
                const byId = new Map()
                for (const item of base) byId.set(item.id, item)
                for (const item of incoming) byId.set(item.id, item)
                const merged = Array.from(byId.values()).sort(function (a, b) { return a.seq - b.seq })
                // An incremental fetch's hasMore describes newer messages, not older
                // history; keep the history flag so "load earlier" cannot get stuck.
                return Object.assign({}, data, { messages: merged, hasMore: !!prev.hasMore })
              }
              const optimistic = prevMessages.filter(function (item) {
                return item.optimistic && !(Array.isArray(data.messages) && data.messages.some(function (x) { return x.requestId && x.requestId === item.requestId }))
              })
              if (optimistic.length === 0) return data
              const next = (Array.isArray(data.messages) ? data.messages : []).concat(optimistic)
              next.sort(function (a, b) { return (a.seq || 0) - (b.seq || 0) })
              return Object.assign({}, data, { messages: next })
            })
          } catch (err) {
            if (cancelled) return
            if (err && err.status === 404) {
              // A room deleted by this client must not flash a "not found"
              // banner while the DELETE is still settling and the poller races it.
              if (!selfDeletedRoomsRef.current.has(roomId)) setViewError(err)
              setView(null); setRoomId(''); setPollError(false); return
            }
            else setPollError(true)
          }
          schedule()
        }
        tick()
        return function () { cancelled = true; clearTimeout(timer) }
      }, [roomId, pollEpoch])

      const room = view && view.room ? view.room : null
      const members = room && Array.isArray(room.members) ? room.members : []
      const definitions = boot && Array.isArray(boot.definitions) ? boot.definitions : []
      const messages = view && Array.isArray(view.messages) ? view.messages : []
      const memberIdsKey = members.map(function (m) { return m.id }).join(',')

      // default execute targets = all current members when entering a room / member change
      useEffect(function () {
        const ids = members.map(function (m) { return m.id })
        setTargets(function (prev) {
          const kept = prev.filter(function (id) { return ids.indexOf(id) >= 0 })
          if (kept.length > 0) return kept
          return ids
        })
      }, [view && view.room ? view.room.id : '', memberIdsKey])

      const lastUserText = (function () {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].kind === 'user') return messages[i].text || ''
        }
        return ''
      })()
      useEffect(function () {
        if (taskDirty) return
        setTaskText(lastUserText)
      }, [roomId, lastUserText, taskDirty])

      useEffect(function () {
        setComposer(''); setMentions([]); setMentionQuery(null)
        setTaskDirty(false); setTaskText('')
        setHandoffTargets(null)
        setLoadMoreBusy(false); setLoadMorePartial(null)
        lastMessageCountRef.current = 0
        earlierRef.current = { roomId: roomId, anchor: null, cursor: 0 }
      }, [roomId])

      // handoff targets fetch when handoff tab active
      useEffect(function () {
        if (!roomId || rightTab !== 'handoff' || !rightOpen) return undefined
        let cancelled = false
        apiCall('GET', '/rooms/' + pathId(roomId) + '/handoff-targets')
          .then(function (data) { if (!cancelled) setHandoffTargets(data) })
          .catch(function (err) { if (!cancelled) notifyError(err) })
        return function () { cancelled = true }
      }, [roomId, rightTab, rightOpen, pollEpoch])

      const bootLocked = !!(boot && (boot.locked || boot.lock))
      const readonly = view && view.readonly ? view.readonly : (room && room.readonly ? room.readonly : null)
      const canWrite = !!(room && !readonly && !bootLocked && view && view.workspaceState === 'ok')
      // Deleting a room stays allowed for stale/read-only rooms (server allows
      // it). Disconnecting a member is blocked only for corrupted/oversized
      // (readonly) rooms: stale missing-dir/deleted rooms may still disconnect
      // (server passes allowStale:true there).
      const canManageRoom = !!(room && !bootLocked)
      // Stale (deleted/missing-dir) rooms keep disconnect enabled; corrupted or
      // oversized rooms (readonly for data reasons) reject it (410 ROOM_READONLY).
      const staleReadonly = !!(readonly && (readonly.reason === 'deleted' || readonly.reason === 'missing-dir'))
      const canDisconnect = !!(room && !bootLocked && (!readonly || staleReadonly))

      // auto-scroll message list when near bottom or room changed
      useEffect(function () {
        const el = messagesRef.current
        if (!el) return
        const count = messages.length
        const changedRoom = lastMessageCountRef.current === 0
        const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 140
        if (changedRoom || nearBottom) el.scrollTop = el.scrollHeight
        lastMessageCountRef.current = count
      }, [messages.length, roomId])

      const workspaces = boot && Array.isArray(boot.workspaces) ? boot.workspaces : []
      const rooms = boot && Array.isArray(boot.rooms) ? boot.rooms : []
      const staleRooms = boot && Array.isArray(boot.staleRooms) ? boot.staleRooms : []
      const workspace = workspaces.find(function (w) { return w.id === workspaceId }) || null
      const workspaceOk = workspace && workspace.status === 'ok'
      const workspaceRooms = rooms.filter(function (r) { return r.workspaceId === workspaceId && !r.readonly && !r.stale })
      const staleForWorkspace = staleRooms.filter(function (s) { return s.workspaceId === workspaceId })
      const validWorkspaces = workspaces.filter(function (w) { return w.status === 'ok' })
      const missingWorkspaces = workspaces.filter(function (w) { return w.status !== 'ok' })
      const writableWorkspaceIds = {}
      for (const w of validWorkspaces) writableWorkspaceIds[w.id] = true

      function changeWorkspace(id) {
        wsRef.current = id
        setWorkspaceId(id)
        const inWs = rooms.filter(function (r) { return r.workspaceId === id })
        setRoomId(inWs.length > 0 ? inWs[0].id : '')
        setView(null); setViewError(null); setPollError(false)
        setHandoffTargets(null); setTargets([])
      }
      function openRoom(id) {
        if (id === roomId) return
        setRoomId(id); setView(null); setViewError(null); setPollError(false)
      }

      async function createRoomAction() {
        if (!workspaceId || !workspaceOk) { notify('error', t('workspaceUnavailable')); return }
        const title = await ask({ type: 'prompt', title: t('newRoom'), label: t('roomTitle'), initial: '', placeholder: t('roomTitlePlaceholder'), confirmLabel: t('create') })
        if (!title) return
        try {
          const res = await apiCall('POST', '/rooms', { workspaceId: workspaceId, title: title, requestId: newId() })
          const id = res && res.room ? res.room.id : null
          if (id) { pendingRoomRef.current = id; setRoomId(id); setView(null) }
          refreshBoot()
        } catch (err) { notifyError(err) }
      }
      async function renameRoomAction() {
        if (!room) return
        const title = await ask({ type: 'prompt', title: t('renameRoom'), label: t('roomTitle'), initial: room.title || '', placeholder: t('roomTitlePlaceholder'), confirmLabel: t('rename') })
        if (!title) return
        try { await apiCall('PATCH', '/rooms/' + pathId(roomId), { title: title }); kick(); refreshBoot() } catch (err) { notifyError(err) }
      }
      function cleanupEntriesForWorktrees(memberId) {
        const out = []
        const source = view && Array.isArray(view.cleanupEntries) ? view.cleanupEntries : null
        if (source) {
          source.forEach(function (wt) {
            if (!wt || (memberId && wt.memberId !== memberId)) return
            if (wt.path || wt.branch) out.push(wt)
          })
          return out
        }
        const allTurns = view && Array.isArray(view.turns) ? view.turns : []
        allTurns.forEach(function (turn) {
          const list = Array.isArray(turn.worktrees) ? turn.worktrees : []
          list.forEach(function (wt) {
            if (!wt || (memberId && wt.memberId !== memberId)) return
            if (wt.path || wt.branch) out.push(wt)
          })
        })
        return out
      }
      function cleanupTruncation() {
        const source = view && Array.isArray(view.cleanupEntries) ? view.cleanupEntries : null
        if (!source) return null
        const shown = source.filter(function (wt) { return wt && (wt.path || wt.branch) }).length
        if (shown === 0) return null
        const total = positiveCount(view.cleanupEntriesTotal)
        const flagRaw = view.cleanupEntriesTruncated
        const flagCount = positiveCount(flagRaw)
        if (flagRaw !== true && flagCount === 0 && total <= shown) return null
        return { shown: shown, total: total > shown ? total : 0, flagCount: flagCount }
      }
      function cleanupTruncationText() {
        const info = cleanupTruncation()
        if (!info) return ''
        if (info.total) return T('cleanupTruncated', { shown: info.shown, total: info.total })
        if (info.flagCount > 0) return T('cleanupTruncatedHidden', { shown: info.shown, hidden: info.flagCount })
        return T('cleanupTruncatedUnknownTotal', { shown: info.shown })
      }
      function cleanupCommandLines(entries) {
        const lines = []
        ;(entries || []).forEach(function (wt) {
          if (wt && wt.path && wt.status !== 'cleaned') lines.push('git worktree remove --force -- ' + shellQuote(wt.path))
          if (wt && wt.branch) lines.push('git branch -D -- ' + shellQuote(wt.branch))
        })
        return Array.from(new Set(lines))
      }
      function withCleanupCommands(message, entries) {
        const lines = cleanupCommandLines(entries)
        if (lines.length === 0) return message
        const notes = [t('confirmCleanupHeader')]
        if (isWindowsPlatform()) notes.push(t('cleanupHintPowerShell'))
        if (cleanupTruncation()) notes.push(t('cleanupTruncatedNotice'))
        return message + '\n\n' + notes.join('\n') + '\n' + lines.join('\n')
      }
      async function deleteRoomAction() {
        if (!room) return
        const ok = await ask({ type: 'confirm', title: t('deleteRoom'), message: withCleanupCommands(T('confirmDeleteRoom', { title: room.title }) + '\n' + t('confirmDeleteRoomBody'), cleanupEntriesForWorktrees()), confirmLabel: t('delete'), danger: true })
        if (!ok) return
        const deletedId = roomId
        selfDeletedRoomsRef.current.add(deletedId)
        try {
          await apiCall('DELETE', '/rooms/' + pathId(deletedId), { requestId: newId() })
          const inWs = rooms.filter(function (r) { return r.workspaceId === workspaceId && r.id !== deletedId })
          setRoomId(inWs.length > 0 ? inWs[0].id : '')
          setView(null)
          setViewError(null)
          refreshBoot()
        } catch (err) {
          selfDeletedRoomsRef.current.delete(deletedId)
          notifyError(err)
        }
      }
      async function confirmRisk(details, action) {
        const scope = details && details.scope === 'acp'
          ? 'acp'
          : details && details.scope === 'acp-full'
            ? 'acp-full'
            : 'parallel'
        const isAdd = action === 'add'
        const rid = roomIdRef.current
        if (!rid) return false
        const definition = scope === 'acp' || scope === 'acp-full'
          ? definitions.find(function (d) { return d.id === details.definitionId })
          : null
        const name = definition ? (definition.displayName || definition.id) : (details && details.definitionId ? details.definitionId : '')
        const ok = await ask({
          type: 'confirm',
          title: scope === 'acp'
            ? t('riskAcpTitle')
            : scope === 'acp-full'
              ? t(isAdd ? 'riskAcpFullTitleAdd' : 'riskAcpFullTitle')
              : t('riskParallelTitle'),
          message: scope === 'acp'
            ? T('riskAcpMessage', { name: name })
            : scope === 'acp-full'
              ? T(isAdd ? 'riskAcpFullMessageAdd' : 'riskAcpFullMessage', { name: name })
              : t('riskParallelMessage'),
          confirmLabel: t('riskConfirm'),
          danger: true,
        })
        if (!ok) return false
        try {
          await apiCall('POST', '/rooms/' + pathId(rid) + '/risk-confirmations', scope === 'acp'
            ? { kind: 'acp', definitionId: details.definitionId, requestId: newId() }
            : scope === 'acp-full'
              ? { kind: 'acp-full', definitionId: details.definitionId, requestId: newId() }
              : { kind: 'parallel', requestId: newId() })
          return true
        } catch (err) { notifyError(err); return false }
      }
      async function changeMode(next) {
        if (!room || !canWrite) return
        const current = room.settings && room.settings.executionMode === 'parallel' ? 'parallel' : 'serial'
        if (current === next) return
        if (next === 'parallel' && !(room.settings && room.settings.riskConfirmations && room.settings.riskConfirmations.parallel === true)) {
          const ok = await confirmRisk({ scope: 'parallel' })
          if (!ok) return
        }
        try {
          await apiCall('PATCH', '/rooms/' + pathId(roomId), { settings: { executionMode: next } })
          kick()
        } catch (err) {
          if (err && err.code === 'RISK_CONFIRMATION_REQUIRED' && err.details && err.details.scope === 'parallel') {
            const ok = await confirmRisk({ scope: 'parallel' })
            if (ok) {
              try { await apiCall('PATCH', '/rooms/' + pathId(roomId), { settings: { executionMode: 'parallel' } }); kick() } catch (e2) { notifyError(e2) }
            } else notifyError(err)
          } else notifyError(err)
        }
      }
      async function doStop(turnId) {
        if (!roomId) return
        try {
          await apiCall('POST', '/rooms/' + pathId(roomId) + '/stop', Object.assign(turnId ? { turnId: turnId } : {}, { requestId: newId() }))
          kick()
        } catch (err) { notifyError(err); kick() }
      }
      async function sendMessage() {
        if (actionBusyRef.current) return
        const text = composer.trim()
        if (!text || !roomId || !canWrite) return
        const body = { text: text, requestId: newId() }
        const mentioned = mentions.filter(function (id) { return members.some(function (m) { return m.id === id }) })
        if (mentioned.length > 0) body.mentions = mentioned
        const rid = roomId
        const prevView = viewRef.current
        const baseList = prevView && prevView.room && prevView.room.id === rid && Array.isArray(prevView.messages) ? prevView.messages : []
        const maxSeq = baseList.filter(function (item) { return !item.optimistic }).reduce(function (max, item) { return Math.max(max, typeof item.seq === 'number' ? item.seq : 0) }, 0)
        const optimisticId = 'optimistic-' + body.requestId
        setView(function (prev) {
          if (!prev || !prev.room || prev.room.id !== rid) return prev
          const messages = Array.isArray(prev.messages) ? prev.messages : []
          if (messages.some(function (item) { return item.id === optimisticId })) return prev
          return Object.assign({}, prev, { messages: messages.concat([{
            id: optimisticId, roomId: rid, seq: maxSeq + 0.5, kind: 'user',
            author: { type: 'user', name: t('you') }, text: text, status: 'done',
            createdAt: new Date().toISOString(), requestId: body.requestId, optimistic: true,
          }]) })
        })
        actionBusyRef.current = true
        setBusy(true)
        try {
          const res = await apiCall('POST', '/rooms/' + pathId(rid) + '/messages', body)
          setView(function (prev) {
            if (!prev || !prev.room || prev.room.id !== rid) return prev
            const rest = (Array.isArray(prev.messages) ? prev.messages : []).filter(function (item) { return item.id !== optimisticId })
            const real = res && res.message ? res.message : null
            if (!real) return Object.assign({}, prev, { messages: rest })
            const matched = rest.some(function (item) { return item.id === real.id || (item.requestId && item.requestId === real.requestId) })
            if (matched) {
              const relist = rest.map(function (item) { return (item.requestId && item.requestId === real.requestId) ? real : item })
              return Object.assign({}, prev, { messages: relist })
            }
            const next = rest.concat([real])
            next.sort(function (a, b) { return (a.seq || 0) - (b.seq || 0) })
            return Object.assign({}, prev, { messages: next })
          })
          setComposer(''); setMentions([]); setMentionQuery(null)
          kick()
        } catch (err) {
          setView(function (prev) {
            if (!prev || !prev.room || prev.room.id !== rid) return prev
            return Object.assign({}, prev, { messages: (Array.isArray(prev.messages) ? prev.messages : []).filter(function (item) { return item.id !== optimisticId }) })
          })
          notifyError(err); kick()
        } finally { actionBusyRef.current = false; setBusy(false) }
      }
      async function executeTurn(override) {
        if (actionBusyRef.current) return
        if (!roomId || !canWrite) return
        const isRetry = !!(override && override.retry)
        const currentParallel = room.settings && room.settings.executionMode === 'parallel'
        const targetMemberIds = isRetry
          ? (override.turn.targetMemberIds || []).filter(function (id) {
            return members.some(function (m) { return m.id === id })
          })
          : targets.filter(function (id) { return members.some(function (m) { return m.id === id }) })
        if (targetMemberIds.length === 0) { notify('error', t('noTargets')); return }
        const mode = isRetry
          ? (currentParallel ? 'parallel' : 'serial')
          : (currentParallel ? 'parallel' : 'serial')
        const text = isRetry ? (override.turn.taskText || '') : (taskText.trim() && taskText.trim() !== lastUserText.trim() ? taskText.trim() : '')
        const run = function () {
          const body = { kind: 'execution', targetMemberIds: targetMemberIds, mode: mode, requestId: newId() }
          if (text) body.text = text
          if (isRetry) { body.taskSource = 'retry'; body.retryOf = override.turn.id }
          return apiCall('POST', '/rooms/' + pathId(roomId) + '/turns', body)
        }
        actionBusyRef.current = true
        setBusy(true)
        try {
          await run()
          if (!isRetry) setTaskDirty(false)
          kick()
        } catch (err) {
          if (err && err.code === 'RISK_CONFIRMATION_REQUIRED' && err.details && err.details.scope === 'parallel') {
            const ok = await confirmRisk({ scope: 'parallel' })
            if (ok) {
              try { await run(); if (!isRetry) setTaskDirty(false); kick() } catch (e2) { notifyError(e2) }
            } else notifyError(err)
          } else notifyError(err)
        } finally { actionBusyRef.current = false; setBusy(false) }
      }
      async function decideApproval(id, decision) {
        if (!roomId || !canWrite) return
        setBusy(true)
        try {
          await apiCall('POST', '/rooms/' + pathId(roomId) + '/approvals/' + pathId(id), { decision: decision, requestId: newId() })
          kick()
        } catch (err) { notifyError(err); kick() } finally { setBusy(false) }
      }
      async function addMemberAction() {
        if (!roomId || !canWrite) return
        const values = await ask({ type: 'member', mode: 'add', definitions: definitions, roomId: roomId })
        if (!values) return
        const attempt = function () {
          const payload = Object.assign({}, values, { requestId: newId() })
          return apiCall('POST', '/rooms/' + pathId(roomId) + '/members', payload)
        }
        setBusy(true)
        try {
          for (let tries = 0; tries < 4; tries += 1) {
            try {
              await attempt()
              notify('ok', t('memberAdded')); kick()
              return
            } catch (err) {
              if (err && err.code === 'RISK_CONFIRMATION_REQUIRED' && err.details
                && (err.details.scope === 'acp' || err.details.scope === 'acp-full')) {
                const ok = await confirmRisk(err.details, 'add')
                if (ok) continue
              }
              notifyError(err)
              return
            }
          }
          notifyError(new Error(t('memberConfirmRetryLimit')))
        } finally { setBusy(false) }
      }
      async function editMemberAction(member) {
        if (!roomId || !canWrite) return
        const values = await ask({ type: 'member', mode: 'edit', member: member, definitions: definitions, roomId: roomId })
        if (!values) return
        const attempt = function () {
          return apiCall('PATCH', '/rooms/' + pathId(roomId) + '/members/' + pathId(member.id), values)
        }
        setBusy(true)
        try {
          await attempt()
          notify('ok', t('memberUpdated')); kick()
        } catch (err) {
          if (err && err.code === 'RISK_CONFIRMATION_REQUIRED' && err.details && err.details.scope === 'acp-full') {
            const ok = await confirmRisk(err.details, 'switch')
            if (ok) {
              try { await attempt(); notify('ok', t('memberUpdated')); kick() } catch (e2) { notifyError(e2); kick() }
            } else notifyError(err)
          } else notifyError(err)
        } finally { setBusy(false) }
      }
      async function removeMemberAction(member) {
        if (!roomId || !canWrite) return
        const ok = await ask({ type: 'confirm', title: t('remove'), message: withCleanupCommands(T('confirmRemoveMember', { name: member.name }) + '\n' + t('confirmRemoveMemberBody'), cleanupEntriesForWorktrees(member.id)), confirmLabel: t('remove'), danger: true })
        if (!ok) return
        setBusy(true)
        try {
          await apiCall('DELETE', '/rooms/' + pathId(roomId) + '/members/' + pathId(member.id), { requestId: newId() })
          notify('ok', t('memberRemoved')); kick()
        } catch (err) { notifyError(err) } finally { setBusy(false) }
      }
      async function disconnectMemberAction(member) {
        // Design §10: stale missing-dir/deleted rooms still allow disconnecting
        // a member; only corrupted/oversized (readonly) rooms reject it (410).
        if (!roomId || !canDisconnect) return
        const ok = await ask({ type: 'confirm', title: t('disconnect'), message: withCleanupCommands(T('confirmDisconnectMember', { name: member.name }) + '\n' + t('confirmDisconnectMemberBody'), cleanupEntriesForWorktrees(member.id)), confirmLabel: t('disconnect'), danger: true })
        if (!ok) return
        setBusy(true)
        try {
          await apiCall('POST', '/rooms/' + pathId(roomId) + '/members/' + pathId(member.id) + '/disconnect', { requestId: newId() })
          notify('ok', t('memberDisconnected')); kick()
        } catch (err) { notifyError(err) } finally { setBusy(false) }
      }
      async function saveSettings(settingsPatch) {
        if (!roomId || !canWrite) return
        const nextMode = settingsPatch.executionMode
        setBusy(true)
        try {
          if (nextMode === 'parallel') {
            const need = !(room.settings && room.settings.riskConfirmations && room.settings.riskConfirmations.parallel === true)
            if (need) {
              const confirmed = await confirmRisk({ scope: 'parallel' })
              if (!confirmed) { setBusy(false); return }
            }
          }
          await apiCall('PATCH', '/rooms/' + pathId(roomId), { settings: settingsPatch })
          notify('ok', t('settingsSaved')); kick()
        } catch (err) {
          if (err && err.code === 'RISK_CONFIRMATION_REQUIRED' && err.details && err.details.scope === 'parallel') {
            const confirmed = await confirmRisk({ scope: 'parallel' })
            if (confirmed) {
              try { await apiCall('PATCH', '/rooms/' + pathId(roomId), { settings: settingsPatch }); kick() } catch (e2) { notifyError(e2) }
            } else notifyError(err)
          } else notifyError(err)
        } finally { setBusy(false) }
      }
      async function sendHandoff(values, errorKind) {
        if (errorKind) {
          if (errorKind === 'title') notify('error', t('handoffTitleRequired'))
          else if (errorKind === 'body') notify('error', t('handoffBodyRequired'))
          else if (errorKind === 'preset') notify('error', t('err_PRESET_CONFIRM_REQUIRED'))
          else notify('error', t('handoffNeedTarget'))
          return
        }
        if (!roomId || !values) return
        setBusy(true)
        const payload = Object.assign({}, values, { requestId: newId() })
        const settle = function (res) {
          if (res && res.handoff && res.handoff.status === 'failed') {
            notify('error', t('handoffFailed') + (res.handoff.error ? ' — ' + res.handoff.error : ''))
          } else notify('ok', t('handoffSent'))
          kick()
        }
        try {
          settle(await apiCall('POST', '/rooms/' + pathId(roomId) + '/handoffs', payload))
        } catch (err) {
          if (err && err.code === 'PRESET_CONFIRM_REQUIRED' && err.details) {
            const preset = err.details.preset
            if (typeof preset === 'string' && preset.length > 0) {
              const ok = await ask({ type: 'confirm', title: t('presetRiskTitle'), message: T('presetRiskMessage', { preset: preset }), confirmLabel: t('confirm') })
              if (ok) {
                const target = Object.assign({}, values.target, { acknowledgedAgentPreset: preset })
                try {
                  settle(await apiCall('POST', '/rooms/' + pathId(roomId) + '/handoffs', Object.assign({}, values, { target: target, requestId: newId() })))
                } catch (e2) { notifyError(e2); kick() }
              }
            } else notify('error', t('presetUnknown'))
          } else notifyError(err)
        } finally { setBusy(false) }
      }
      function handoffRetryValues(item) {
        const rawTarget = (item && item.target) || {}
        const existingId = item && (item.targetSessionId || (rawTarget.mode === 'existing' ? rawTarget.sessionId : null))
        let target
        if (existingId) {
          target = { mode: 'existing', sessionId: existingId }
        } else {
          target = { mode: 'new' }
          if (rawTarget.agentPreset) target.agentPreset = rawTarget.agentPreset
        }
        if (item && item.acknowledgedAgentPreset) target.acknowledgedAgentPreset = item.acknowledgedAgentPreset
        return {
          title: (item && item.title) || '',
          body: (item && item.body) || '',
          target: target,
          ...(item && item.id ? { retryOf: item.id } : {}),
        }
      }
      async function retryHandoff(item) {
        if (!item || item.status !== 'failed' || busy) return
        await sendHandoff(handoffRetryValues(item))
      }
      function changeHandoffTarget(item) {
        if (!item) return
        const target = item.target || {}
        setHandoffDraft({
          key: item.id + ':' + Date.now(),
          title: item.title || '',
          body: item.body || '',
          mode: target.mode === 'existing' || item.targetSessionId ? 'existing' : 'new',
          sessionId: target.sessionId || item.targetSessionId || '',
          preset: target.agentPreset || '',
        })
        setRightTab('handoff')
        setRightOpen(true)
      }
      async function loadEarlier() {
        if (!roomId || loadMoreBusy) return
        const targetRoomId = roomId
        const cur = viewRef.current
        if (!cur || !Array.isArray(cur.messages) || cur.messages.length === 0) return
        const real = cur.messages.filter(function (item) { return !item.optimistic })
        const earliest = real.length > 0 ? real[0].seq : null
        if (typeof earliest !== 'number') return
        if (earlierRef.current.roomId !== targetRoomId) earlierRef.current = { roomId: targetRoomId, anchor: earliest, cursor: 0 }
        if (earlierRef.current.anchor === null) earlierRef.current.anchor = earliest
        const anchor = earlierRef.current.anchor
        if (!(anchor > 0)) return
        setLoadMoreBusy(true)
        try {
          const collected = []
          let seq = earlierRef.current.cursor
          let reached = false
          for (let i = 0; i < 20; i++) {
            const data = await apiCall('GET', '/rooms/' + pathId(targetRoomId) + '?sinceSeq=' + seq + '&limit=500')
            if (roomIdRef.current !== targetRoomId) return
            const list = Array.isArray(data.messages) ? data.messages : []
            collected.push.apply(collected, list)
            const last = list.reduce(function (max, item) { return Math.max(max, item.seq) }, seq)
            if (list.length === 0 || !data.hasMore || last >= anchor - 1) { reached = true; seq = last; break }
            seq = last
          }
          if (roomIdRef.current !== targetRoomId) return
          earlierRef.current.cursor = reached ? 0 : seq
          if (reached) earlierRef.current.anchor = 0
          setLoadMorePartial(reached ? null : seq)
          setView(function (prev) {
            if (!prev || !prev.room || prev.room.id !== targetRoomId) return prev
            const byId = new Map()
            for (const item of prev.messages) byId.set(item.id, item)
            for (const item of collected) byId.set(item.id, item)
            const merged = Array.from(byId.values()).sort(function (a, b) { return a.seq - b.seq })
            return Object.assign({}, prev, { messages: merged, hasMore: reached ? false : prev.hasMore })
          })
        } catch (err) { if (roomIdRef.current === targetRoomId) notifyError(err) } finally { if (roomIdRef.current === targetRoomId) setLoadMoreBusy(false) }
      }

      function onComposerChange(value) {
        setComposer(value)
        const match = /@([^\s@]*)$/.exec(value)
        setMentionQuery(match ? match[1] : null)
      }
      function pickMention(member) {
        const match = /@([^\s@]*)$/.exec(composer)
        const next = match ? composer.slice(0, match.index) + '@' + member.name + ' ' : composer
        setComposer(next)
        setMentionQuery(null)
        setMentions(function (prev) { return prev.indexOf(member.id) >= 0 ? prev : prev.concat(member.id) })
      }
      function removeMention(id) {
        setMentions(function (prev) { return prev.filter(function (item) { return item !== id }) })
      }

      // ---------- derived render data ----------

      const lastUserIndex = (function () {
        for (let i = messages.length - 1; i >= 0; i--) if (messages[i].kind === 'user') return i
        return -1
      })()
      const queued = view && Array.isArray(view.queue) ? view.queue : []
      const turns = view && Array.isArray(view.turns) ? view.turns : []
      const cleanupEntries = cleanupEntriesForWorktrees()
      const approvals = view && Array.isArray(view.approvals) ? view.approvals : []
      const handoffs = view && Array.isArray(view.handoffs) ? view.handoffs : []
      const pendingApprovals = approvals.filter(function (item) { return item.status === 'pending' })
      const recentApprovals = approvals.filter(function (item) { return item.status !== 'pending' }).slice(-3)
      // Show the latest three handoffs plus every failed handoff. A failed
      // handoff older than the latest three must still offer retry / change
      // target, otherwise the failure becomes unrecoverable from the UI.
      const recentHandoffs = (function () {
        const seen = new Set()
        const items = []
        for (let i = handoffs.length - 1; i >= 0; i--) {
          const item = handoffs[i]
          if (item.supersededBy) continue
          if (items.length < 3 || item.status === 'failed') {
            if (!seen.has(item.id)) {
              seen.add(item.id)
              items.push(item)
            }
          }
        }
        return items
      })()
      const failedTurns = turns.filter(function (item) { return item.state === 'failed' || item.state === 'cancelled' }).slice(-3).reverse()
      const successfulRetriesBySource = new Map()
      const retryTurnIds = new Set()
      const activeRetrySources = new Set()
      turns.forEach(function (item) {
        if (!item) return
        if (item.retryOf && item.state === 'done') successfulRetriesBySource.set(item.retryOf, item)
        if (item.retryOf && (item.state === 'queued' || item.state === 'running')) activeRetrySources.add(item.retryOf)
        if (item.retryOf || item.taskSource === 'retry') retryTurnIds.add(item.id)
      })
      const runningTurns = turns.filter(function (item) { return item.state === 'running' || item.state === 'queued' })
      const activeMembers = members.filter(function (m) { return m.status === 'thinking' || m.status === 'running-tool' || m.status === 'waiting-approval' })
      const mentionCandidates = mentionQuery === null ? [] : members.filter(function (m) {
        const q = mentionQuery.toLowerCase()
        if (q.length === 0) return true
        return (m.name || '').toLowerCase().indexOf(q) >= 0 || (m.roleTag || '').toLowerCase().indexOf(q) >= 0
      })

      // ---------- render ----------

      const banners = []
      if (bootError) {
        banners.push(h(Banner, { key: 'boot-error', kind: 'error' }, T('bootError', { message: errText(bootError) })))
      }
      if (bootLocked) {
        banners.push(h(Banner, { key: 'locked', kind: 'warn' }, t('lockedBanner')))
      }
      if (boot && Array.isArray(boot.startupWarnings) && boot.startupWarnings.length > 0) {
        banners.push(h(Banner, { key: 'startup-warnings', kind: 'warn' },
          t('startupWarnings') + ':\n' + boot.startupWarnings.join('\n')))
      }
      if (boot && boot.integrity && boot.integrity.status !== 'ok' && boot.integrity.status !== 'first-load') {
        const st = boot.integrity
        banners.push(h(Banner, { key: 'integrity', kind: st.paused ? 'error' : 'warn' },
          t('integrityTitle') + ': ' + st.status + (st.message ? ' — ' + st.message : '')))
      }
      if (pollError) {
        banners.push(h(Banner, { key: 'poll-error', kind: 'warn' }, t('connectionLost')))
      }
      if (readonly) {
        banners.push(h(Banner, { key: 'readonly', kind: 'warn' },
          T('staleBanner', { message: readonly.message || ('reason: ' + readonly.reason) }) + (readonly.reason === 'missing-dir' ? '\n' + t('staleMissingDirHint') : '') + '\n' + t('readonlyHint')))
      }
      if (viewError) {
        banners.push(h(Banner, { key: 'view-error', kind: 'error' }, T('viewError', { message: errText(viewError) })))
      }

      const header = h('div', { style: STYLES.header },
        h('div', { style: { ...STYLES.row, minWidth: 0 } },
          h('span', { style: { fontSize: 12, color: COLORS.secondary } }, t('workspace')),
          h('select', {
            value: workspaceId, style: { ...STYLES.input, width: 'auto', maxWidth: 280 },
            'aria-label': t('workspace'), 'data-testid': 'workspace-select',
            onChange: function (event) { changeWorkspace(event.target.value) },
          },
          validWorkspaces.length > 0 ? h('optgroup', { label: t('workspaces') }, validWorkspaces.map(function (w) {
            return h('option', { key: w.id, value: w.id }, w.title + (w.status === 'ok' ? '' : ' [' + w.status + ']'))
          })) : null,
          missingWorkspaces.length > 0 ? h('optgroup', { label: t('staleWorkspaces') }, missingWorkspaces.map(function (w) {
            return h('option', { key: w.id, value: w.id, disabled: true }, w.title + ' [' + w.status + ']')
          })) : null)),
        h('span', { key: 'spacer', style: { flex: 1 } }),
        boot && workspaces.length === 0 ? h('span', { style: { fontSize: 12, color: COLORS.secondary } }, t('noWorkspaces')) : null,
        h(Btn, { kind: 'primary', disabled: busy || !workspaceOk || bootLocked, onClick: createRoomAction, 'data-testid': 'new-room' }, t('newRoom')),
          room ? h('div', { style: { ...STYLES.row, marginLeft: 6 } },
          h('span', { style: { fontWeight: 600, fontSize: 14, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: room.title }, room.title),
          h(Chip, null, T('memberCount', { count: members.length }))) : null,
        room ? h('div', { style: STYLES.row },
          h(Btn, {
            kind: room.settings && room.settings.executionMode === 'parallel' ? 'primary' : 'default',
            disabled: busy || !canWrite,
            'data-testid': 'mode-toggle',
            onClick: function () { changeMode(room.settings && room.settings.executionMode === 'parallel' ? 'serial' : 'parallel') },
          }, (room.settings && room.settings.executionMode === 'parallel' ? t('modeParallel') : t('modeSerial'))),
          h('div', { style: STYLES.row, title: members.map(function (m) { return m.name }).join('、') },
            members.slice(0, 6).map(function (m) {
              return h('span', {
                key: m.id, title: m.name + ' · ' + t('memberStatus_' + String(m.status).replace(/-/g, '_')),
                style: {
                  width: 24, height: 24, borderRadius: '50%', display: 'inline-flex', alignItems: 'center',
                  justifyContent: 'center', fontSize: 11, background: COLORS.layer2, border: '1px solid ' + COLORS.border,
                  color: m.status === 'error' ? COLORS.error : COLORS.primary,
                },
              }, (m.name || '?').slice(0, 1).toUpperCase())
            }),
            members.length > 6 ? h('span', { style: { fontSize: 11, color: COLORS.secondary } }, '+' + (members.length - 6)) : null),
          runningTurns.length > 0 ? h(Btn, { kind: 'danger', disabled: busy || !canWrite, onClick: function () { doStop() }, 'data-testid': 'stop-all' }, t('stopAll')) : null) : null,
        h(IconBtn, {
          title: rightOpen ? t('panelToggle') : t('panelToggleOpen'),
          'aria-label': rightOpen ? t('panelToggle') : t('panelToggleOpen'),
          'data-testid': 'panel-toggle',
          onClick: function () { setRightOpen(function (v) { return !v }) },
        }, h(PanelIcon, { open: rightOpen })))

      const leftPanel = h('div', { style: STYLES.left },
        h('div', { style: { padding: '10px 10px 4px', fontSize: 12, color: COLORS.secondary } }, t('rooms')),
        h('div', { style: STYLES.leftList, 'data-testid': 'room-list' },
          workspaceRooms.length === 0 ? h('div', { style: { padding: '4px 6px', fontSize: 12, color: COLORS.secondary } }, t('noRooms')) : null,
          workspaceRooms.map(function (r) {
            const active = r.id === roomId
            const stale = r.stale || (r.readonly && r.readonly.reason)
            return h('div', {
              key: r.id,
              style: Object.assign({}, STYLES.roomItem, active ? STYLES.roomItemActive : {}, {
                cursor: 'default', padding: '6px 6px 6px 10px',
              }),
            },
            h('button', {
              type: 'button',
              'data-testid': 'room-' + r.id,
              style: {
                display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0,
                border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer',
                textAlign: 'left', padding: 0, font: 'inherit', fontSize: 13,
              },
              onClick: function () { openRoom(r.id) },
              title: r.title,
            },
            h('span', {
              style: {
                width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
                background: stale ? COLORS.warn : COLORS.success,
              },
            }),
            h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, r.title),
            h('span', { style: { fontSize: 10, color: COLORS.tertiary, flexShrink: 0 } }, fmtTime(r.updatedAt))),
            active && room ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 } },
              h(IconBtn, {
                title: t('renameRoom'), 'aria-label': t('renameRoom'),
                style: STYLES.iconButtonSmall, disabled: busy || !canWrite,
                onClick: renameRoomAction,
              }, h(PencilIcon)),
              h(IconBtn, {
                title: t('deleteRoom'), 'aria-label': t('deleteRoom'),
                style: STYLES.iconButtonSmall, disabled: busy || !canManageRoom,
                onClick: deleteRoomAction,
              }, h(TrashIcon))
            ) : null)
          }),
          staleForWorkspace.length > 0
            ? h('div', { style: { marginTop: 8, fontSize: 11, color: COLORS.secondary } }, t('staleRooms'))
            : null,
          staleForWorkspace.map(function (s) {
            const active = s.roomId === roomId
            const label = s.reason === 'missing-dir' ? t('staleMissingDir')
              : s.reason === 'deleted' ? t('staleDeleted')
                : (s.readonly && s.readonly.message) || t('staleCorrupt')
            return h('button', {
              key: 'stale-' + s.roomId, type: 'button',
              style: Object.assign({}, STYLES.roomItem, active ? STYLES.roomItemActive : {}),
              onClick: function () { openRoom(s.roomId) },
              title: label,
            },
            h('span', { style: { width: 8, height: 8, borderRadius: '50%', flexShrink: 0, background: COLORS.warn } }),
            h('span', { style: { flex: 1, minWidth: 0 } },
              h('span', { style: { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, s.title || s.roomId),
              h('span', { style: { display: 'block', fontSize: 10, color: COLORS.tertiary } }, label)))
          })))

      const messageNodes = []
      if (room && view && messages.length === 0) {
        messageNodes.push(h('div', { key: 'empty-messages', style: STYLES.systemRow }, t('noMessages')))
      }
      if (view && view.hasMore && messages.length > 0) {
        messageNodes.push(h('div', { key: 'load-more', style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 } },
          h(Btn, { disabled: loadMoreBusy, onClick: loadEarlier, 'data-testid': 'load-earlier' }, loadMoreBusy ? t('loadingMore') : t('loadMore')),
          loadMorePartial !== null ? h('span', { style: { fontSize: 11, color: COLORS.tertiary } }, T('loadMorePartial', { seq: loadMorePartial })) : null))
      }
      messages.forEach(function (m) {
        if (m.kind === 'system') {
          messageNodes.push(h('div', { key: m.id, style: STYLES.systemRow, 'data-testid': 'message-' + m.id }, m.text || ''))
          return
        }
        if (m.kind === 'handoff') {
          messageNodes.push(h('div', { key: m.id, style: STYLES.card, 'data-testid': 'message-' + m.id },
            h('div', { style: { fontWeight: 600 } }, m.text || t('handoff')),
            h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, fmtTime(m.createdAt))))
          return
        }
        if (m.kind === 'approval') {
          messageNodes.push(h('div', { key: m.id, style: STYLES.card, 'data-testid': 'message-' + m.id },
            h('div', { style: { fontWeight: 600 } }, m.text || t('approval')),
            h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, fmtTime(m.createdAt))))
          return
        }
        const isUser = m.author && m.author.type === 'user'
        const authorMember = m.author && m.author.memberId ? members.find(function (x) { return x.id === m.author.memberId }) : null
        const roleTag = authorMember && authorMember.roleTag ? authorMember.roleTag : null
        const name = (m.author && m.author.name) || (isUser ? t('you') : authorMember ? authorMember.name : t('system'))
        const failed = m.status === 'failed'
        const metaText = m.meta && typeof m.meta === 'object' && typeof m.meta.error === 'string' ? m.meta.error : ''
        const isLastUser = m.kind === 'user' && messages.indexOf(m) === lastUserIndex
        messageNodes.push(h('div', {
          key: m.id, style: Object.assign({}, STYLES.bubbleRow, { justifyContent: isUser ? 'flex-end' : 'flex-start' }),
          'data-testid': 'message-' + m.id,
        },
        h('div', {
          style: Object.assign({}, STYLES.bubble, {
            background: isUser ? COLORS.layer2 : COLORS.layer1,
            borderColor: failed ? COLORS.error : (isLastUser ? COLORS.brand : COLORS.border),
          }),
        },
        h('div', { style: { ...STYLES.row, marginBottom: 2, fontSize: 11, color: COLORS.secondary } },
          h('span', { style: { fontWeight: 600 } }, isUser ? name : '@' + name),
          roleTag ? h(Chip, null, roleTag) : null,
          h('span', null, fmtTime(m.createdAt)),
          failed ? h(Chip, { style: { color: COLORS.error } }, t('failedTitle')) : null,
          m.turnId && retryTurnIds.has(m.turnId) ? h(Chip, null, t('retriedTurnBadge')) : null,
          isLastUser ? h(Chip, null, t('taskLabel')) : null),
        h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, m.text || ''),
        failed ? h('div', { style: { marginTop: 4, fontSize: 11, color: COLORS.error, whiteSpace: 'pre-wrap' } },
          metaText + (authorMember ? '\n' + T('logPath', { memberId: authorMember.id }) : '')) : null)))
      })

      // activity line
      if (activeMembers.length > 0 && room) {
        messageNodes.push(h('div', { key: 'activity', style: { fontSize: 12, color: COLORS.secondary, whiteSpace: 'pre-wrap' } },
          activeMembers.map(function (m) {
            if (m.status === 'thinking') return T('activityThinking', { name: m.name })
            if (m.status === 'running-tool') return T('activityRunningTool', { name: m.name })
            return T('activityWaitingApproval', { name: m.name })
          }).join('\n')))
      }
      // queued turns
      if (queued.length > 0) {
        messageNodes.push(h('div', { key: 'queued', style: STYLES.card },
          h('div', { style: { fontWeight: 600, marginBottom: 4 } }, t('queuedTurns')),
          queued.map(function (item) {
            return h('div', { key: item.turnId, style: { ...STYLES.row, justifyContent: 'space-between', fontSize: 12 } },
              h('span', null, T('queueOrder', { waitingOn: waitingOnText(item.waitingOn), position: item.position })),
              canWrite ? h(Btn, { kind: 'ghost', disabled: busy, onClick: function () { doStop(item.turnId) } }, t('cancelQueued')) : null)
          })))
      }
      if (cleanupEntries.length > 0) {
        const cleanupInfoText = cleanupTruncationText()
        messageNodes.push(h('div', { key: 'cleanup', style: STYLES.card },
          h('div', { style: { fontWeight: 600, marginBottom: 4 } }, t('cleanupTitle')),
          cleanupInfoText ? h('div', { style: { fontSize: 11, color: COLORS.warn, marginBottom: 4 } }, cleanupInfoText) : null,
          h('div', { style: { fontSize: 11, color: COLORS.secondary, marginBottom: 4 } }, t(isWindowsPlatform() ? 'cleanupHintPowerShell' : 'cleanupHint')),
          cleanupEntries.map(function (wt, index) {
            const member = members.find(function (m) { return m.id === wt.memberId })
            const lines = cleanupCommandLines([wt])
            const statusText = cleanupStatusText(t, wt.status)
            return h('div', { key: (wt.path || wt.branch || 'wt') + ':' + index, style: { fontSize: 12, color: COLORS.secondary, whiteSpace: 'pre-wrap', marginTop: 2 } },
              (member ? member.name : wt.memberId || '') + (statusText ? ' · ' + statusText : '') + (lines.length ? '\n' + lines.join('\n') : ''))
          })))
      }
      // approvals: pending + recent decided
      const approvalNodes = pendingApprovals.concat(recentApprovals)
      if (approvalNodes.length > 0 && room) {
        messageNodes.push(h('div', { key: 'approvals', style: STYLES.col },
          approvalNodes.map(function (approval) {
            return h(ApprovalCard, {
              key: approval.id, t: t, T: T, approval: approval, members: members, nowMs: nowMs,
              canWrite: canWrite, busy: busy, onDecide: decideApproval,
            })
          })))
      }
      // recent handoffs
      if (recentHandoffs.length > 0) {
        messageNodes.push(h('div', { key: 'handoffs', style: STYLES.col },
          h('div', { style: { fontSize: 12, color: COLORS.secondary } }, t('handoffsRecent')),
          recentHandoffs.map(function (item) {
            return h('div', { key: item.id, style: STYLES.card },
              h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
                h('span', { style: { fontWeight: 600 } }, item.title || t('handoff')),
                h(Chip, { style: { color: item.status === 'injected' ? COLORS.success : COLORS.error } }, t('handoffStatus_' + item.status))),
              h('div', { style: { fontSize: 11, color: COLORS.tertiary } },
                (item.target && item.target.mode === 'existing' ? t('handoffTargetExisting') + ' · ' + (item.targetSessionId || item.target.sessionId || '') : t('handoffTargetNew') + (item.target && item.target.agentPreset ? ' · ' + item.target.agentPreset : '')) + ' · ' + fmtTime(item.createdAt)),
              item.error ? h('div', { style: { fontSize: 11, color: COLORS.error, whiteSpace: 'pre-wrap' } }, item.error) : null,
              h('div', { style: { fontSize: 12, color: COLORS.secondary, whiteSpace: 'pre-wrap', maxHeight: 120, overflow: 'hidden' } }, item.body || ''),
              canWrite && item.status === 'failed'
                ? h('div', { style: { ...STYLES.row, marginTop: 4 } },
                  h(Btn, { kind: 'ghost', disabled: busy, onClick: function () { retryHandoff(item) }, 'data-testid': 'handoff-retry' }, t('handoffRetry')),
                  h(Btn, { kind: 'ghost', disabled: busy, onClick: function () { changeHandoffTarget(item) }, 'data-testid': 'handoff-change-target' }, t('handoffChangeTarget')))
                : null)
          })))
      }
      // failed/cancelled turns with retry
      if (failedTurns.length > 0) {
        messageNodes.push(h('div', { key: 'failed-turns', style: STYLES.col },
          failedTurns.map(function (turn) {
            const names = (turn.targetMemberIds || []).map(function (id) {
              const m = members.find(function (x) { return x.id === id })
              return (turn.memberNames && turn.memberNames[id]) || (m ? m.name : id)
            }).join('、')
            const errorNode = turn.error ? h('div', { style: { fontSize: 12, color: COLORS.error, whiteSpace: 'pre-wrap' } }, turn.error) : null
            const logNode = (turn.targetMemberIds || []).length > 0
              ? h('div', { style: { fontSize: 11, color: COLORS.secondary, whiteSpace: 'pre-wrap' } },
                turn.targetMemberIds.map(function (id) { return T('logPath', { memberId: id }) }).join('\n'))
              : null
            if (successfulRetriesBySource.has(turn.id)) {
              return h('details', {
                key: turn.id,
                'data-testid': 'retried-failed-turn-' + turn.id,
                style: { ...STYLES.card, borderColor: COLORS.border },
              },
              h('summary', { style: { cursor: 'pointer' } },
                h('span', { style: { ...STYLES.row, justifyContent: 'space-between' } },
                  h('span', { style: { fontWeight: 600 } }, t('turnState_' + turn.state) + (names ? ' · ' + names : '')),
                  h(Chip, null, t('retriedFailedTurn')))),
              errorNode,
              logNode)
            }
            return h('div', { key: turn.id, style: { ...STYLES.card, borderColor: COLORS.error } },
              h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
                h('span', { style: { fontWeight: 600 } },
                  t('turnState_' + turn.state) + (names ? ' · ' + names : ''),
                  turn.retryOf || turn.taskSource === 'retry'
                    ? h('span', { style: { marginLeft: 6 } }, h(Chip, null, t('retriedTurnBadge')))
                    : null),
                canWrite ? h(Btn, {
                  kind: 'default', disabled: busy || activeRetrySources.has(turn.id),
                  title: t('retryTurnHint'),
                  'data-testid': 'retry-turn',
                  onClick: function () { executeTurn({ retry: true, turn: turn }) },
                }, t('retryTurn')) : null),
              errorNode,
              logNode)
          })))
      }

      const composerArea = room
        ? h('div', { style: STYLES.composer },
          h('div', { style: STYLES.col },
            h('div', { style: { ...STYLES.row, justifyContent: 'space-between' } },
              h('div', { style: STYLES.label }, t('taskLabel')),
              taskDirty ? h(Btn, {
                kind: 'ghost',
                onClick: function () { setTaskDirty(false); setTaskText(lastUserText) },
              }, t('taskReset')) : null),
            h('textarea', {
              rows: 2, value: taskText, style: STYLES.textarea, placeholder: t('taskPlaceholder'),
              disabled: !canWrite, 'data-testid': 'task-text',
              onChange: function (event) { setTaskText(event.target.value); setTaskDirty(event.target.value !== lastUserText) },
            }),
            h('div', { style: { fontSize: 11, color: COLORS.tertiary } }, t('taskHint'))),
          h('div', { style: STYLES.col },
            h('div', { style: STYLES.label }, t('targets') + ' — ' + t('targetsHint')),
            members.length === 0
              ? h('div', { style: { fontSize: 12, color: COLORS.secondary } }, t('noMembers'))
              : h('div', { style: STYLES.row },
                members.map(function (m) {
                  const checked = targets.indexOf(m.id) >= 0
                  return h('label', { key: m.id, style: { ...STYLES.row, fontSize: 12, cursor: 'pointer' } },
                    h('input', {
                      type: 'checkbox', checked: checked,
                      onChange: function () {
                        setTargets(function (prev) {
                          return prev.indexOf(m.id) >= 0 ? prev.filter(function (id) { return id !== m.id }) : prev.concat([m.id])
                        })
                      },
                    }),
                    m.name)
                }))),
          mentionCandidates.length > 0
            ? h('div', { style: { ...STYLES.card, maxHeight: 120, overflowY: 'auto', padding: 6 } },
              h('div', { style: { fontSize: 11, color: COLORS.secondary, marginBottom: 4 } }, t('mentionPick')),
              mentionCandidates.map(function (m) {
                return h('button', {
                  key: m.id, type: 'button',
                  style: { ...STYLES.roomItem, padding: '4px 8px' },
                  onClick: function () { pickMention(m) },
                }, m.name + (m.roleTag ? ' · ' + m.roleTag : ''))
              }))
            : null,
          mentions.length > 0
            ? h('div', { style: STYLES.row },
              mentions.map(function (id) {
                const m = members.find(function (x) { return x.id === id })
                return h(Chip, { key: id }, '@' + (m ? m.name : id) + ' ',
                  h('button', {
                    type: 'button', 'aria-label': t('mentionRemove'),
                    style: { border: 'none', background: 'transparent', color: COLORS.secondary, cursor: 'pointer', padding: 0, fontSize: 12 },
                    onClick: function () { removeMention(id) },
                  }, '\u00d7'))
              })) : null,
          h('textarea', {
            rows: 3, value: composer, style: STYLES.textarea, placeholder: t('composerPlaceholder'),
            disabled: !canWrite, 'data-testid': 'composer',
            onChange: function (event) { onComposerChange(event.target.value) },
            onKeyDown: function (event) {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); sendMessage() }
            },
          }),
          h('div', { style: STYLES.row },
            h(Btn, { kind: 'primary', disabled: busy || !canWrite || !composer.trim(), onClick: sendMessage, 'data-testid': 'send' }, t('send')),
            h(Btn, { kind: 'primary', disabled: busy || !canWrite || members.length === 0 || targets.length === 0, onClick: function () { executeTurn() }, 'data-testid': 'execute' }, busy ? t('executing') : t('execute')),
            runningTurns.length > 0 ? h(Btn, { kind: 'danger', disabled: busy || !canWrite, onClick: function () { doStop() }, 'data-testid': 'stop' }, t('stop')) : null,
            h('span', { style: { flex: 1 } })))
        : null

      const center = h('div', { style: STYLES.center },
        !room
          ? h('div', { style: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: COLORS.secondary, padding: 20, textAlign: 'center' } },
            workspaces.length === 0 ? t('noWorkspaces') : t('noRoomSelected'))
          : h('div', { style: STYLES.messages, ref: messagesRef, 'data-testid': 'message-stream' }, messageNodes),
        composerArea)

      const tabs = [
        ['members', t('tabsMembers')],
        ['settings', t('tabsSettings')],
        ['handoff', t('tabsHandoff')],
      ]
      let rightBody = null
      if (rightTab === 'members') {
        rightBody = h(MembersPanel, {
          t: t, room: room, definitions: definitions, canWrite: canWrite, canManage: canManageRoom, canDisconnect: canDisconnect, busy: busy,
          onAdd: addMemberAction, onEdit: editMemberAction, onRemove: removeMemberAction, onDisconnect: disconnectMemberAction,
        })
      } else if (rightTab === 'settings') {
        rightBody = room ? h(SettingsPanel, { t: t, view: view, canWrite: canWrite, busy: busy, onSave: saveSettings }) : null
      } else if (rightTab === 'handoff') {
        rightBody = room ? h(HandoffPanel, {
          t: t, T: T, roomId: roomId, targetsData: handoffTargets, canWrite: canWrite, busy: busy,
          onSend: sendHandoff, draft: handoffDraft,
        }) : null
      }
      const rightPanel = rightOpen
        ? h('div', { style: STYLES.right, 'data-testid': 'right-panel' },
          h('div', { style: STYLES.rightTabs },
            tabs.map(function (entry) {
              return h('button', {
                key: entry[0], type: 'button',
                style: Object.assign({}, STYLES.tab, rightTab === entry[0] ? STYLES.tabActive : {}),
                'data-testid': 'tab-' + entry[0],
                onClick: function () { setRightTab(entry[0]) },
              }, entry[1])
            })),
          h('div', { style: STYLES.rightBody }, rightBody))
        : null

      return h('div', { style: STYLES.root, 'data-testid': 'hub-root' },
        header,
        banners,
        h('div', { style: STYLES.body }, leftPanel, center, rightPanel),
        h(DialogHost, { dialog: dialog, t: t, onDone: finishDialog }),
        toast ? h('div', {
          role: 'status',
          'data-testid': 'toast',
          style: Object.assign({}, STYLES.toast, {
            borderColor: toast.kind === 'error' ? COLORS.error : (toast.kind === 'ok' ? COLORS.success : COLORS.border),
          }),
        }, toast.text) : null)
    }

    function HubIcon(props) {
      const size = props && props.size ? props.size : 16
      const stroke = {
        stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round',
        vectorEffect: 'non-scaling-stroke',
      }
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': true, focusable: 'false',
      },
      h('rect', Object.assign({ x: 2.6, y: 3.35, width: 7.6, height: 5.4, rx: 1.8 }, stroke)),
      h('path', Object.assign({ d: 'M6.4 3.35V1.85' }, stroke)),
      h('circle', { cx: 5.05, cy: 6.05, r: 0.65, fill: 'currentColor' }),
      h('circle', { cx: 7.75, cy: 6.05, r: 0.65, fill: 'currentColor' }),
      h('path', Object.assign({ d: 'M2.15 13.85C2.15 11.45 4 10.45 6.4 10.45C8.8 10.45 10.65 11.45 10.65 13.85' }, stroke)),
      h('path', Object.assign({ d: 'M11.95 4.45H12.15C12.9 4.45 13.4 4.95 13.4 5.7V7.5C13.4 8.25 12.9 8.75 12.15 8.75H11.95' }, stroke)),
      h('path', Object.assign({ d: 'M11.9 10.95C13.05 11.3 13.8 12.2 13.85 13.85' }, stroke)))
    }

    return {
      inject: ['slots', 'layout', 'locale'],
      apply(ctx) {
        ctx.effect(function () {
          return ctx.locale.register(NS, MESSAGES)
        }, 'agent-hub: locale dictionaries')
        const t = ctx.locale.bind(NS)

        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'agent-hub',
            order: 60,
            label: function () { return t('settingsSection') },
            locale: NS,
            inject: function () { return { t: t } },
          }, AgentHubSettingsSection)
        })

        ctx.slots.inject('settings.section.icon', function () {
          return ctx.slots.register({
            name: 'settings.section.icon',
            id: 'agent-hub',
          }, AgentHubSettingsIcon)
        })

        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 50,
            label: function () { return t('panel') },
            locale: NS,
          }, HubIcon)
        })

        ctx.slots.inject('main', function () {
          return ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            inject: function () { return { t: t } },
          }, HubPage)
        })
      },
    }
  },
})
