/**
 * DSH member runtime for Agent Hub rooms.
 *
 * Owns the live DSH agents behind room members: lazy creation/resume, turn
 * execution (serial), prompt construction, tool activity, approvals, permission
 * tier application, model selection, cancellation and timeouts. It never
 * imports host internals directly; every host service is resolved through the
 * plugin context with `ctx.get`.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { AcpManager } from './acp.js'

const MEMBER_PRESET = 'agent-hub-member'
const PROMPT_SECTION = 'agent-hub:member'
const DEFAULT_HISTORY = 30
const MAX_PROMPT_MESSAGE_CHARS = 4000
const MAX_PROMPT_TOTAL_CHARS = 24000
const MAX_TOOL_ACTIVITY = 20
const TURN_TIMEOUT_GRACE_MS = 15000
const SAFE_TEXT_MAX = 160

function now() {
  return new Date().toISOString()
}

function safeLogText(value, fallback = '执行失败') {
  let text = typeof value === 'string' ? value : (value && typeof value.message === 'string' ? value.message : '')
  text = text.replace(/\r?\n[\s\S]*$/, '')
  // Strip credentials and absolute paths before an error can reach clients.
  // Handle Authorization/Bearer first so the value after `Bearer ` is covered.
  text = text.replace(/\bAuthorization\s*[:=]\s*(?:Bearer\s+)?\S+/gi, 'Authorization=[已隐藏]')
  text = text.replace(/\bBearer\s+\S+/gi, 'Bearer [已隐藏]')
  text = text.replace(/(token|password|passwd|secret|authorization|api[_-]?key|bearer)\s*[:=]\s*\S+/gi, '$1=[已隐藏]')
  text = text.replace(/(?:[A-Za-z]:\\|\/)[^\s:'"`]+/g, '[路径]')
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (!text) return fallback
  return text.length > SAFE_TEXT_MAX ? `${text.slice(0, SAFE_TEXT_MAX - 3)}...` : text
}

function errorName(error, fallback = '执行失败') {
  if (error === undefined || error === null) return fallback
  if (typeof error === 'string') return safeLogText(error, fallback)
  if (typeof error === 'object') {
    const details = error.error ?? error
    const message = typeof details.message === 'string' && details.message.length > 0
      ? details.message
      : typeof details.code === 'string' && details.code.length > 0
        ? details.code
        : typeof error.message === 'string' ? error.message : ''
    return safeLogText(message, fallback)
  }
  return fallback
}

function errorCode(error) {
  try {
    return typeof error?.code === 'string' ? error.code : 'error'
  } catch {
    return 'error'
  }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('')
}

function messageText(message) {
  if (typeof message === 'string') return message
  if (!message || typeof message !== 'object') return ''
  if (typeof message.text === 'string') return message.text
  const fromContent = contentText(message.content)
  if (fromContent) return fromContent
  if (message.message) return messageText(message.message)
  return ''
}

function clampText(text, max) {
  if (typeof text !== 'string') return ''
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

function endReasonKind(reason) {
  if (typeof reason === 'string') return reason
  if (!reason || typeof reason !== 'object') return 'unknown'
  if (typeof reason.kind === 'string') return reason.kind
  for (const key of ['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'maxTokens', 'interrupted', 'forked']) {
    if (Object.prototype.hasOwnProperty.call(reason, key)) return key === 'maxTokens' ? 'max-tokens' : key
  }
  return 'unknown'
}

function endReasonDetail(reason, kind) {
  if (!reason || typeof reason !== 'object') return typeof reason === 'string' ? reason : ''
  const value = reason[kind === 'max-tokens' ? 'max-tokens' : kind] ?? reason[kind]
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  if (typeof value.reason === 'string') return value.reason
  if (typeof value.message === 'string') return value.message
  if (typeof value.error?.message === 'string') return value.error.message
  if (typeof value.code === 'string') return value.code
  return ''
}

function isUnfinishedTurn(turn) {
  return Boolean(turn) && (turn.state === 'queued' || turn.state === 'running')
}

function tierLabel(tier) {
  return tier === 'ask' ? '每轮经审批桥询问（workspace-write/ask）'
    : tier === 'full' ? 'full 权限（danger-full-access/never，无审批，需要审批的操作会被自动拒绝）'
      : 'follow 实际权限档（每轮只读展示，不修改）'
}

function routeLabel(route, other) {
  return route.provider === other.provider ? route.model : `${route.provider}/${route.model}`
}

function buildModelSwitchNotice(previous, selected) {
  const from = routeLabel(previous, selected)
  const to = routeLabel(selected, previous)
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]`,
    }],
    source: {
      kind: 'model-selection',
      form: 'notice',
      summary: `${from} → ${to}`,
    },
  }
}

function homeFilesHint(member) {
  if (!member.homeDir) return []
  return [`${join(member.homeDir, 'AGENTS.md')}`, `${join(member.homeDir, 'SOUL.md')}`, `${join(member.homeDir, 'MEMORY.md')}`]
}

function buildHistory(snapshot, member, turn, historyWindow) {
  const windowSize = Number.isInteger(historyWindow) && historyWindow > 0 ? historyWindow : DEFAULT_HISTORY
  const cursor = typeof member.lastSeenSeq === 'number' ? member.lastSeenSeq : null
  // Only user/member final messages and handoff summaries belong in the
  // prompt history; approvals, activity records, system notices and
  // incomplete output are excluded. Apply historyWindow in both cursor and
  // initial mode.
  let items = (snapshot.messages ?? []).filter(message => (
    (message.kind === 'user' || message.kind === 'member' || message.kind === 'handoff')
    && !(message.kind === 'user' && message.turnId === turn.id)
  ))
  if (cursor !== null) {
    items = items.filter(message => typeof message.seq === 'number' && message.seq > cursor)
  }
  if (items.length > windowSize) items = items.slice(-windowSize)
  const lines = []
  let total = 0
  for (const message of [...items].reverse()) {
    const author = message.author?.name ?? (message.author?.type === 'user' ? '用户' : '系统')
    const label = message.kind === 'member' ? `成员 ${author}` : message.kind === 'handoff' ? '交接' : message.kind === 'system' ? '系统' : author
    const text = clampText(message.text ?? '', MAX_PROMPT_MESSAGE_CHARS)
    if (!text) continue
    const line = `[#${message.seq}] ${label}: ${text}`
    if (total + line.length > MAX_PROMPT_TOTAL_CHARS && lines.length > 0) break
    lines.unshift(line)
    total += line.length + 1
  }
  return lines.join('\n')
}

function buildPrompt(snapshot, member, turn, trigger) {
  const room = snapshot.room
  const sections = []
  sections.push(`你是 Agent Hub 群聊房间「${room.title || '未命名群聊'}」中的成员「${member.name}」。`)
  const identity = [`成员名：${member.name}`]
  if (member.roleTag) identity.push(`角色标签：${member.roleTag}`)
  if (member.personaOverride) identity.push(`成员人设：${member.personaOverride}`)
  identity.push(`权限档：${tierLabel(member.permissionTier)}`)
  sections.push(identity.join('\n'))
  sections.push(`工作区目录：${room.workspacePath}`)
  if (member.homeDir) {
    sections.push(`成员家目录：${member.homeDir}\n家目录说明文件（需要时请自行读取，不存在则忽略）：\n${homeFilesHint(member).join('\n')}`)
  }
  const history = buildHistory(snapshot, member, turn, room.settings?.historyWindow)
  if (history) sections.push(`房间最近记录：\n${history}`)
  const taskPrefix = trigger === 'retry'
    ? '用户要求重试执行以下任务（同一任务再次执行）：'
    : turn.kind === 'execution' ? '当前需要执行的任务：' : '当前需要讨论/回答的用户消息：'
  sections.push(`${taskPrefix}\n${turn.taskText ?? ''}`)
  sections.push([
    '执行要求：',
    '- 在以上工作区目录中完成你的工作；需要工具时直接调用工具。',
    '- 完成后用最终回复给出结果；不要伪造未完成的步骤。',
    '- 如果你被阻止、无法继续或遭遇失败，请明确说明原因。',
    '- 你的最终回复会作为房间消息显示给用户和其他成员。',
  ].join('\n'))
  return sections.join('\n\n')
}

export class HubRuntime {
  constructor({ ctx, store, config, log, definitions }) {
    this.ctx = ctx
    this.store = store
    this.config = config
    this.log = log ?? { info() {}, warn() {}, error() {} }
    this.definitions = definitions ?? null
    this.closed = false
    this.disposers = []
    this.handles = new Map() // memberId -> { roomId, sessionId, handle, disposers }
    this.running = new Map() // roomId -> entry
    this.approvals = new Map() // approvalId -> { roomId, memberId, turnId, resolve, timer, settled }
    this.waiters = new Map() // sessionId -> waiter
    this.memberBySession = new Map() // sessionId -> { roomId, memberId }
    this.memberSnapshots = new Map() // memberId -> { roomId, member }
    this.pendingEvents = []
    this.pendingKicks = new Set()
    this.scheduler = null
    this.pendingSectionDisposers = new Map()
    this.logChains = new Map()
    this.acp = new AcpManager({
      runtime: this,
      store: this.store,
      config: this.config,
      log: this.log,
      getDefinitionsSnapshot: () => this.definitionsSnapshot(),
    })
  }

  // ---------- lifecycle ----------

  async init() {
    try {
      await this.acp.reconcileStartup()
    } catch (error) {
      this.warn(`ACP startup reconcile failed: ${safeLogText(error, 'error')}`)
    }
    this.listen()
    // Resume verification of queued turns that survived a restart or were queued
    // before the runtime was wired.
    for (const roomId of this.store.roomIds?.() ?? []) this.scheduleReconcile(roomId)
  }

  listen() {
    const offApproval = this.ctx.on('approval/request', (request, next) => this.handleApprovalRequest(request, next), { prepend: true })
    this.disposers.push(offApproval)
    const offSession = this.ctx.on('session/event', (session, event) => this.handleSessionEvent(session, event))
    this.disposers.push(offSession)
  }

  async close() {
    if (this.closed) return
    this.closed = true
    for (const dispose of this.disposers) {
      try { dispose?.() } catch { /* ignore */ }
    }
    this.disposers = []
    for (const entry of this.running.values()) {
      try { entry.cancel('运行环境关闭') } catch { /* ignore */ }
    }
    for (const approval of this.approvals.values()) {
      if (!approval.settled) {
        approval.settled = true
        clearTimeout(approval.timer)
        try { approval.resolve('cancelled') } catch { /* ignore */ }
      }
    }
    this.approvals.clear()
    try { await this.acp.close() } catch { /* ignore */ }
    for (const rec of this.handles.values()) {
      try { await rec.handle.dispose() } catch { /* ignore */ }
      for (const disposer of rec.disposers) { try { disposer?.() } catch { /* ignore */ } }
    }
    this.handles.clear()
    this.memberBySession.clear()
    this.memberSnapshots.clear()
    this.waiters.clear()
    for (const dispose of this.pendingSectionDisposers.values()) { try { dispose?.() } catch { /* ignore */ } }
    this.pendingSectionDisposers.clear()
  }

  // ---------- store notifications ----------

  /**
   * Called synchronously from HubStore after state changes. Must not await
   * store calls inline: the store may still be inside its writer queue.
   */
  notify(type, payload = {}) {
    if (this.closed) return
    if (type === 'approvalDecided') {
      const status = payload.approval?.status
      const outcome = status === 'allowed' ? 'allowed-once'
        : status === 'cancelled' ? 'cancelled'
          : status === 'expired' ? 'unavailable'
            : 'rejected'
      this.settleApproval(payload.approvalId, outcome)
      return
    }
    if (type === 'turnCancelled') {
      for (const turnId of payload.turnIds ?? []) this.cancelEntryForTurn(payload.roomId, turnId, '轮次已取消')
      for (const approval of this.approvals.values()) {
        if (approval.roomId === payload.roomId && approval.turnId && (payload.turnIds ?? []).includes(approval.turnId)) {
          this.settleApproval(approval.approvalId, 'cancelled')
        }
      }
      return
    }
    this.pendingEvents.push({ type, ...payload })
    this.schedule()
  }

  scheduleReconcile(roomId) {
    if (this.closed || !roomId) return
    this.pendingKicks.add(roomId)
    this.schedule()
  }

  schedule() {
    if (this.closed || this.scheduler) return
    this.scheduler = Promise.resolve().then(async () => {
      try {
        while (!this.closed) {
          const events = this.pendingEvents.splice(0)
          for (const event of events) {
            try {
              if (event.type === 'memberRemoved') await this.releaseMember(event.roomId, event.memberId, { archive: true, sessionId: event.sessionId })
              else if (event.type === 'memberDisconnected') await this.releaseMember(event.roomId, event.memberId, { archive: false, sessionId: event.sessionId })
              else if (event.type === 'roomDeleted') await this.releaseRoom(event.roomId, event.sessions ?? [])
              else if (event.type === 'reconcile' || event.type === 'kick') this.pendingKicks.add(event.roomId)
            } catch (error) {
              this.warn(`runtime event ${event.type} failed: ${safeLogText(error, 'error')}`)
            }
          }
          const rooms = [...this.pendingKicks]
          this.pendingKicks.clear()
          if (rooms.length === 0 && this.pendingEvents.length === 0) break
          for (const roomId of rooms) {
            try { await this.kickRoom(roomId) } catch (error) { this.warn(`runtime kick failed: ${errorCode(error)}`) }
          }
        }
      } finally {
        this.scheduler = null
        if (!this.closed && (this.pendingEvents.length > 0 || this.pendingKicks.size > 0)) this.schedule()
      }
    })
  }

  warn(message) {
    try { this.log.warn?.(message) } catch { /* ignore */ }
  }

  info(message) {
    try { this.log.info?.(message) } catch { /* ignore */ }
  }

  // ---------- DSH services ----------

  agents() {
    return this.ctx.get('agents')
  }

  presets() {
    return this.ctx.get('agentPresets')
  }

  permissions() {
    return this.ctx.get('permissionPresets')
  }

  workspaceRegistry() {
    return this.ctx.get('workspaceRegistry')
  }

  async definitionsSnapshot() {
    let holder = this.definitions
    if (!holder || typeof holder.snapshot !== 'function') {
      try { holder = this.ctx?.get?.('__hubDefinitions') } catch { holder = null }
    }
    if (!holder || typeof holder.snapshot !== 'function') {
      try { holder = this.store?.getService?.('__hubDefinitions') } catch { holder = null }
    }
    if (!holder || typeof holder.snapshot !== 'function') return null
    try {
      return await holder.snapshot()
    } catch {
      return null
    }
  }

  async archiveSession(sessionId) {
    if (!sessionId) return
    const registry = this.workspaceRegistry()
    if (!registry || typeof registry.archiveSession !== 'function') return
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      this.warn(`archive session failed: ${errorCode(error)}`)
    }
  }

  async unarchiveSession(sessionId) {
    if (!sessionId) return
    const registry = this.workspaceRegistry()
    if (!registry || typeof registry.unarchiveSession !== 'function') return
    try {
      await registry.unarchiveSession(sessionId)
    } catch (error) {
      this.warn(`unarchive session failed: ${errorCode(error)}`)
    }
  }

  // ---------- agent lifecycle ----------

  makeSetup(roomId, memberId) {
    return async (agentCtx) => {
      const presets = this.presets()
      if (!presets || typeof presets.mount !== 'function') throw new Error('agentPresets service unavailable')
      if (typeof presets.resolve === 'function') await presets.resolve(MEMBER_PRESET)
      await presets.mount(agentCtx, MEMBER_PRESET)
      const systemPrompt = typeof agentCtx.get === 'function'
        ? (agentCtx.get('systemPrompt') ?? agentCtx.systemPrompt)
        : agentCtx.systemPrompt
      if (systemPrompt && typeof systemPrompt.section === 'function') {
        const dispose = systemPrompt.section({
          name: PROMPT_SECTION,
          order: 900,
          text: () => this.memberPrompt(roomId, memberId),
        })
        const record = this.handles.get(memberId)
        if (record) record.disposers.push(dispose)
        else this.pendingSectionDisposers.set(memberId, dispose)
      }
      if (typeof agentCtx.on === 'function') {
        // Equivalent of DSH's installModelSelection notice: when the step's
        // model route differs from the previous request header, add one
        // user notice before the first context snapshot. Effort-only changes
        // and empty no-request decisions add no notice.
        const disposePreStep = agentCtx.on('agent/pre-step', async (payload, next) => {
          const decision = await next()
          try {
            const selected = payload?.modelSelection
            const previous = payload?.agent?.session?.requestHeader?.()?.config
            if (!selected?.provider || !selected?.model || !previous?.provider || !previous?.model) return decision
            if (selected.provider === previous.provider && selected.model === previous.model) return decision
            if (decision.kind === 'reject' || payload.signal?.aborted) return decision
            if (decision.messages.length === 0 && (payload.step === 1 || (payload.messages?.length ?? 0) > 0)) return decision
            const admitted = decision.messages
            const snapshotAt = admitted.findIndex(message => message?.source && typeof message.source === 'object' && 'form' in message.source && message.source.form === 'snapshot')
            const at = snapshotAt === -1 ? admitted.length : snapshotAt
            const notice = buildModelSwitchNotice(previous, selected)
            return { ...decision, messages: [...admitted.slice(0, at), notice, ...admitted.slice(at)] }
          } catch {
            return decision
          }
        }, { prepend: true })
        const record = this.handles.get(memberId)
        if (record) record.disposers.push(disposePreStep)
        else disposePreStep?.()
      }
    }
  }

  memberPrompt(roomId, memberId) {
    const snap = this.memberSnapshots.get(memberId)
    if (!snap) return `你是 Agent Hub 房间中的成员（${memberId}）。请直接完成用户任务并如实汇报。`
    const room = snap.room ?? { id: roomId, title: '未命名群聊', workspacePath: '', settings: {} }
    const member = snap.member
    const turn = snap.turn ?? { id: '', kind: 'execution', taskText: '' }
    const snapshot = { room, messages: snap.messages ?? [] }
    return buildPrompt(snapshot, member, turn, turn.taskSource === 'retry' ? 'retry' : 'user')
  }

  buildMemberPrompt(snapshot, member, turn) {
    return buildPrompt(snapshot, member, turn, turn?.taskSource === 'retry' ? 'retry' : 'user')
  }

  rememberMember(roomId, room, member, turn, messages) {
    this.memberSnapshots.set(member.id, { roomId, room, member, turn, messages })
    if (member.session?.sessionId) this.memberBySession.set(member.session.sessionId, { roomId, memberId: member.id })
  }

  async ensureAgent(roomId, room, member) {
    const existing = this.handles.get(member.id)
    if (existing) {
      const agentsService = this.agents()
      const live = typeof agentsService?.get === 'function' ? agentsService.get(existing.sessionId) : undefined
      if (typeof agentsService?.get !== 'function' || (live && live === existing.handle?.agent)) {
        if (member.session?.sessionId) this.memberBySession.set(member.session.sessionId, { roomId, memberId: member.id })
        return existing
      }
      // The host no longer knows this handle (or replaced it): drop it and
      // resume/create a fresh one below instead of returning a stale agent.
      await this.dropHandle(member.id)
    }
    const agents = this.agents()
    if (!agents || typeof agents.create !== 'function' || typeof agents.resume !== 'function') {
      throw new Error('agents service unavailable')
    }
    const setup = this.makeSetup(roomId, member.id)
    const record = { roomId, memberId: member.id, sessionId: null, handle: null, disposers: [] }
    let handle
    try {
      if (member.session?.sessionId) {
        await this.unarchiveSession(member.session.sessionId)
        record.sessionId = member.session.sessionId
        this.handles.set(member.id, record)
        handle = await agents.resume({ resumeSessionId: record.sessionId, setup })
      } else {
        record.sessionId = `session-${randomUUID()}`
        this.handles.set(member.id, record)
        handle = await agents.create({
          sessionId: record.sessionId,
          meta: {
            cwd: room.workspacePath,
            origin: 'subagent',
            agentPreset: MEMBER_PRESET,
          },
          setup,
        })
        const pendingDisposer = this.pendingSectionDisposers.get(member.id)
        if (pendingDisposer) {
          record.disposers.push(pendingDisposer)
          this.pendingSectionDisposers.delete(member.id)
        }
        await this.store.setMemberRuntime(roomId, member.id, {
          session: { ...(member.session ?? {}), sessionId: record.sessionId },
        })
        member.session = { ...(member.session ?? {}), sessionId: record.sessionId }
      }
    } catch (error) {
      this.handles.delete(member.id)
      for (const disposer of record.disposers) { try { disposer?.() } catch { /* ignore */ } }
      throw error
    }
    record.handle = handle
    this.memberBySession.set(record.sessionId, { roomId, memberId: member.id })
    return record
  }

  async dropHandle(memberId) {
    const rec = this.handles.get(memberId)
    if (!rec) return
    this.handles.delete(memberId)
    if (rec.sessionId) {
      const current = this.memberBySession.get(rec.sessionId)
      if (current?.memberId === memberId) this.memberBySession.delete(rec.sessionId)
    }
    for (const disposer of rec.disposers) { try { disposer?.() } catch { /* ignore */ } }
    rec.disposers = []
    try { await rec.handle?.dispose?.() } catch (error) { this.warn(`dispose member failed: ${errorCode(error)}`) }
  }

  async releaseMember(roomId, memberId, { archive, sessionId }) {
    // Abort the member's in-flight step if it is running right now.
    const entry = this.running.get(roomId)
    if (entry) entry.abortMember(memberId)
    try {
      await this.acp.releaseMember(memberId, { reason: archive ? '成员已移除' : '成员已断开' })
    } catch (error) {
      this.warn(`ACP member release failed: ${safeLogText(error, 'error')}`)
    }
    const rec = this.handles.get(memberId)
    const targetSession = rec?.sessionId ?? sessionId ?? null
    if (rec) {
      await this.dropHandle(memberId)
    }
    if (archive) await this.archiveSession(targetSession)
    if (entry && entry.memberId === memberId) {
      try { entry.agent?.cancel?.({ kind: 'hook', reason: archive ? '成员已移除' : '成员已断开' }) } catch { /* ignore */ }
    }
    this.memberSnapshots.delete(memberId)
  }

  async releaseRoom(roomId, sessions) {
    const entry = this.running.get(roomId)
    if (entry) {
      entry.cancel('房间已删除')
      try { await entry.agent?.cancel?.({ kind: 'hook', reason: '房间已删除' }) } catch { /* ignore */ }
    }
    for (const approval of this.approvals.values()) {
      if (approval.roomId === roomId) this.settleApproval(approval.approvalId, 'cancelled')
    }
    try {
      await this.acp.releaseRoom(roomId, { reason: '房间已删除' })
    } catch (error) {
      this.warn(`ACP room release failed: ${safeLogText(error, 'error')}`)
    }
    const members = [...this.handles.values()].filter(rec => rec.roomId === roomId)
    for (const rec of members) {
      const sessionId = rec.sessionId
      await this.dropHandle(rec.memberId)
      await this.archiveSession(sessionId)
    }
    for (const item of sessions) {
      if (item?.sessionId && !members.some(rec => rec.sessionId === item.sessionId)) await this.archiveSession(item.sessionId)
    }
    for (const [memberId, snap] of [...this.memberSnapshots.entries()]) {
      if (snap.roomId === roomId) this.memberSnapshots.delete(memberId)
    }
    this.running.delete(roomId)
  }

  // ---------- approval bridge ----------

  async handleApprovalRequest(request, next) {
    const agent = request?.agent
    const sessionId = agent?.session?.id
    const located = sessionId ? this.memberBySession.get(sessionId) : undefined
    // Only requests from sessions that are not Agent Hub members fall through
    // to the host approval chain. A member request must always be answered
    // fail-closed, even when the room/turn is in an unexpected state.
    if (!located) return next()
    if (this.closed) return 'cancelled'
    const snap = await this.store.readRoomForRuntime(located.roomId).catch(() => null)
    if (!snap || snap.readonly) return 'cancelled'
    const member = snap.room.members.find(item => item.id === located.memberId)
    if (!member) return 'rejected'
    const active = snap.turns.find(turn => turn.id === snap.room.activeTurnId)
    const turnId = active?.targetMemberIds?.includes(member.id) ? active.id : undefined
    if (!turnId) return 'rejected'
    // If signals abort before a decision, fail closed without leaving a record.
    if (request.signal?.aborted) return 'cancelled'
    const display = request.displayReason && typeof request.displayReason === 'object'
      ? (request.displayReason['zh-CN'] ?? request.displayReason.zh ?? request.displayReason.en)
      : undefined
    const description = clampText(safeLogText(display ?? request.reason ?? '', ''), 500)
    let approval
    try {
      approval = await this.store.createApproval(located.roomId, {
        memberId: member.id,
        memberName: member.name,
        turnId,
        toolName: request.toolName ?? 'tool',
        title: `成员「${member.name}」请求执行工具：${clampText(request.toolName ?? 'tool', 80)}`,
        ...(description ? { description } : {}),
      })
    } catch (error) {
      this.warn(`create approval failed: ${errorCode(error)}`)
      return 'unavailable'
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const record = this.approvals.get(approval.id)
        if (!record || record.settled) return
        void this.expireApproval(located.roomId, approval.id).finally(() => this.settleApproval(approval.id, 'unavailable'))
      }, this.config.approvalTimeoutMs)
      timer.unref?.()
      this.approvals.set(approval.id, {
        approvalId: approval.id,
        roomId: located.roomId,
        memberId: member.id,
        turnId,
        timer,
        settled: false,
        resolve,
      })
      if (request.signal) {
        const onAbort = () => {
          if (this.approvals.get(approval.id)?.settled) return
          void this.store.cancelApproval(located.roomId, approval.id).catch(() => {})
          this.settleApproval(approval.id, 'cancelled')
        }
        if (typeof request.signal.addEventListener === 'function') request.signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  async expireApproval(roomId, approvalId) {
    try {
      await this.store.expireApproval(roomId, approvalId)
    } catch (error) {
      this.warn(`expire approval failed: ${errorCode(error)}`)
    }
    this.scheduleReconcile(roomId)
  }

  settleApproval(approvalId, outcome) {
    const record = this.approvals.get(approvalId)
    if (!record) return
    if (record.settled) return
    this.approvals.delete(approvalId)
    record.settled = true
    clearTimeout(record.timer)
    try { record.resolve(outcome) } catch { /* ignore */ }
  }

  awaitApprovalDecision({ roomId, memberId, turnId, approval }) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const record = this.approvals.get(approval.id)
        if (!record || record.settled) return
        void this.expireApproval(roomId, approval.id).finally(() => this.settleApproval(approval.id, 'unavailable'))
      }, this.config.approvalTimeoutMs)
      timer.unref?.()
      this.approvals.set(approval.id, {
        approvalId: approval.id,
        roomId,
        memberId,
        turnId,
        timer,
        settled: false,
        resolve,
      })
    })
  }

  // ---------- permission / model ----------

  async applyPermission(agent, member) {
    const presets = this.permissions()
    if (!presets || typeof presets.current !== 'function') {
      return { ok: false, reason: '权限服务不可用', error: '权限服务不可用' }
    }
    let current
    try { current = presets.current(agent.session) } catch {
      return { ok: false, reason: '无法读取当前权限档', error: '无法读取当前权限档' }
    }
    if (member.permissionTier === 'follow') {
      if (typeof current !== 'string' || current.length === 0) {
        return { ok: false, reason: '无法读取当前权限档', error: '无法读取当前权限档' }
      }
      let resolved
      try { resolved = presets.resolve?.(current) } catch { resolved = undefined }
      const approval = resolved?.approval === 'ask' || resolved?.approval === 'never' ? resolved.approval : undefined
      return { ok: true, name: current, approval }
    }
    const target = member.permissionTier === 'ask'
      ? { sandbox: 'workspace-write', approval: 'ask' }
      : { sandbox: 'danger-full-access', approval: 'never' }
    let names = []
    try {
      const namesValue = presets.names
      if (Array.isArray(namesValue)) names = [...namesValue]
      else if (typeof namesValue === 'function') names = namesValue()
      else if (typeof presets.catalog === 'function') names = presets.catalog().map(item => item?.name ?? item?.id).filter(Boolean)
    } catch { names = [] }
    const matches = []
    for (const name of names) {
      if (name === 'auto' || name === 'custom') continue
      let spec
      try { spec = presets.resolve?.(name) } catch { spec = undefined }
      if (spec && spec.sandbox === target.sandbox && spec.approval === target.approval) matches.push(name)
    }
    if (matches.length !== 1) {
      const error = matches.length === 0
        ? `找不到唯一的 ${target.sandbox}/${target.approval} 权限预设`
        : `${target.sandbox}/${target.approval} 权限预设不唯一`
      return { ok: false, error }
    }
    try {
      await presets.set(agent.session, matches[0])
      const actual = presets.resolve?.(presets.current(agent.session))
      if (!actual || actual.sandbox !== target.sandbox || actual.approval !== target.approval) {
        return { ok: false, error: '权限预设校验失败' }
      }
      return { ok: true, name: matches[0], approval: target.approval }
    } catch (error) {
      return { ok: false, error: `权限预设设置失败：${safeLogText(error, '未知错误')}` }
    }
  }

  async applyModel(agent, member) {
    if (!member.model?.id) {
      // No per-member model: start from the host's default selection when one
      // exists (agents created by the runtime carry no provider by themselves).
      try {
        const current = this.ctx.get('agentDefaultModel')?.currentSelection?.()
        if (current?.provider && current.model) {
          const selection = { provider: current.provider, model: current.model }
          if (current.reasoningEffort) selection.reasoningEffort = current.reasoningEffort
          await agent.model?.select?.(selection)
        }
      } catch { /* leave agent without selection; DSH reports the failure */ }
      return { ok: true }
    }
    const llm = this.ctx.get('llm')
    if (!llm || typeof llm.listProviders !== 'function') return { ok: true, note: 'model service unavailable' }
    let provider = null
    try {
      const current = this.ctx.get('agentDefaultModel')?.currentSelection?.()
      if (current?.provider && current.model === member.model.id) provider = current.provider
    } catch { /* ignore */ }
    if (!provider) {
      try {
        const providers = await llm.listProviders()
        for (const item of providers ?? []) {
          const id = typeof item === 'string' ? item : item?.id
          if (!id) continue
          try {
            const models = await llm.listModels(id)
            if ((models ?? []).some(model => (typeof model === 'string' ? model : model?.id ?? model?.model) === member.model.id)) {
              provider = id
              break
            }
          } catch { /* try next */ }
        }
      } catch { /* ignore */ }
    }
    if (!provider) return { ok: true, note: 'model unavailable; using default' }
    try {
      const selection = { provider, model: member.model.id }
      if (member.model.effort) selection.reasoningEffort = member.model.effort
      await agent.model?.select?.(selection)
      return { ok: true }
    } catch {
      return { ok: true, note: 'model select failed; using default' }
    }
  }

  // ---------- session events / waiters ----------

  handleSessionEvent(session, event) {
    const sessionId = session?.id ?? event?.sessionId
    if (!sessionId) return
    const waiter = this.waiters.get(sessionId)
    if (waiter) waiter.onEvent(event)
  }

  setMemberStatus(roomId, memberId, status) {
    if (!roomId || !memberId) return
    void this.store.setMemberRuntime(roomId, memberId, { status }).catch(() => {})
  }

  createWaiter(sessionId, agent, { roomId, memberId } = {}) {
    let resolvePromise
    const promise = new Promise((resolve) => { resolvePromise = resolve })
    const waiter = {
        resolved: false,
        timedOut: false,
        assistantText: '',
        toolActivity: [],
        timer: null,
        grace: null,
        finish: (outcome) => {
          if (waiter.resolved) return
          waiter.resolved = true
          if (waiter.timer) clearTimeout(waiter.timer)
          if (waiter.grace) clearTimeout(waiter.grace)
          this.waiters.delete(sessionId)
          const text = waiter.assistantText || ''
          resolvePromise({
            ...outcome,
            text,
            toolActivity: [...waiter.toolActivity],
            timedOut: waiter.timedOut,
          })
        },
        onEvent: (event) => {
          if (waiter.resolved || !event || typeof event.type !== 'string') return
          const data = event.data && typeof event.data === 'object' ? event.data : event
          if (event.type === 'assistant/message') {
            const message = data.message ?? data
            const text = messageText(message)
            if (text) waiter.assistantText = clampText(text, MAX_PROMPT_TOTAL_CHARS)
            return
          }
          if (event.type === 'tool/call') {
            const name = data.name ?? data.toolName
            if (typeof name === 'string' && name && waiter.toolActivity.length < MAX_TOOL_ACTIVITY && !waiter.toolActivity.includes(name)) {
              waiter.toolActivity.push(clampText(name, 80))
            }
            this.setMemberStatus(roomId, memberId, 'running-tool')
            return
          }
          if (event.type === 'tool/result') {
            this.setMemberStatus(roomId, memberId, 'thinking')
            return
          }
          if (event.type === 'turn/end') {
            waiter.finish({ reason: data.reason ?? data.turn?.reason, meaning: 'ended' })
          }
        },
      }
    waiter.promise = promise
    this.waiters.set(sessionId, waiter)
    waiter.timer = setTimeout(() => {
      if (waiter.resolved) return
      waiter.timedOut = true
      try { agent.cancel?.({ kind: 'hook', reason: 'agent-hub: turn timeout' }) } catch { /* ignore */ }
      waiter.grace = setTimeout(() => {
        waiter.finish({ reason: { aborted: { reason: 'agent-hub: turn timeout' } }, meaning: 'timeout' })
      }, TURN_TIMEOUT_GRACE_MS)
      waiter.grace.unref?.()
    }, this.config.turnTimeoutMs)
    waiter.timer.unref?.()
    return waiter
  }

  // ---------- scheduling ----------

  async kickRoom(roomId) {
    if (this.closed) return
    if (this.running.has(roomId)) return
    const snapshot = await this.store.readRoomForRuntime(roomId).catch(() => null)
    if (!snapshot || snapshot.readonly || snapshot.locked) return
    let hasRunning = false
    for (const turn of snapshot.turns) {
      if (turn.state === 'running') { hasRunning = true; continue }
    }
    if (hasRunning) return
    // Pick the first queued turn that does not collide with another running
    // room's lock key (execution lock, design §9).
    let candidate = null
    for (const turn of snapshot.turns) {
      if (turn.state !== 'queued') continue
      if (this.lockBusy(turn.lockKey, roomId)) continue
      candidate = turn
      break
    }
    if (!candidate) {
      return
    }
    void this.runTurn(roomId, candidate).catch(error => this.warn(`turn run failed: ${errorCode(error)}`))
  }

  lockBusy(lockKey, exceptRoom) {
    if (!lockKey) return false
    for (const entry of this.running.values()) {
      if (entry.roomId !== exceptRoom && entry.lockKey === lockKey) return true
    }
    return false
  }

  cancelEntryForTurn(roomId, turnId, reason) {
    const entry = this.running.get(roomId)
    if (entry && entry.turnId === turnId) entry.cancel(reason)
  }

  async runTurn(roomId, turn) {
    const entry = {
      roomId,
      turnId: turn.id,
      lockKey: turn.lockKey,
      memberId: null,
      agent: null,
      waiter: null,
      cancelled: false,
      abortedMembers: new Set(),
      cancelReason: '',
      cancelCurrent: null,
      cancel: (reason) => {
        if (entry.cancelled) return
        entry.cancelled = true
        entry.cancelReason = reason
        if (typeof entry.cancelCurrent === 'function') {
          try { entry.cancelCurrent('cancel', reason) } catch { /* ignore */ }
        }
        const waiter = entry.waiter
        if (waiter && !waiter.resolved) {
          try { entry.agent?.cancel?.({ kind: 'hook', reason: `agent-hub: ${reason}` }) } catch { /* ignore */ }
          waiter.finish({ meaning: 'cancelled', reason: reason })
        }
      },
      abortMember: (memberId) => {
        entry.abortedMembers.add(memberId)
        if (entry.memberId === memberId) {
          if (typeof entry.cancelCurrent === 'function') {
            try { entry.cancelCurrent('abort', '成员已移除或断开') } catch { /* ignore */ }
          }
          const waiter = entry.waiter
          if (waiter && !waiter.resolved) {
            try { entry.agent?.cancel?.({ kind: 'hook', reason: '成员已移除或断开' }) } catch { /* ignore */ }
            waiter.finish({ meaning: 'aborted-member', reason: '成员已移除或断开' })
          }
        }
      },
    }
    this.running.set(roomId, entry)
    let finalState = 'done'
    let finalError = null
    try {
      const done = new Set()
      while (!entry.cancelled && !this.closed) {
        const snapshot = await this.store.readRoomForRuntime(roomId)
        if (!snapshot || snapshot.readonly || snapshot.locked) break
        const turnNow = snapshot.turns.find(item => item.id === turn.id)
        if (!isUnfinishedTurn(turnNow)) break
        const memberId = turnNow.targetMemberIds.find(id => !done.has(id))
        if (!memberId) break
        done.add(memberId)
        const member = snapshot.room.members.find(item => item.id === memberId)
        if (!member) continue
        if (entry.abortedMembers.has(memberId)) continue
        const begun = await this.store.beginTurn(roomId, turn.id, memberId)
        if (!begun) {
          const latest = await this.store.readRoomForRuntime(roomId)
          if (!latest || !isUnfinishedTurn(latest.turns.find(item => item.id === turn.id))) break
          continue
        }
        entry.memberId = memberId
        this.rememberMember(roomId, snapshot.room, member, turnNow, snapshot.messages)
        const result = await this.runMemberStep(snapshot.room, turnNow, member, entry)
        entry.memberId = null
        entry.agent = null
        entry.waiter = null
        if (result.kind === 'cancelled' || result.kind === 'aborted-member') {
          if (result.kind === 'aborted-member') continue
          break
        }
        const ok = result.kind === 'ok'
        if (!ok) {
          finalState = 'failed'
          if (!finalError) finalError = result.error
        }
        try {
          await this.store.finishMemberStep(roomId, {
            turnId: turn.id,
            memberId: member.id,
            memberName: member.name,
            ok,
            error: ok ? null : result.error,
            entries: result.entries,
            lastSeenSeq: result.lastSeenSeq,
          })
        } catch (error) {
          this.warn(`finish member step failed: ${errorCode(error)}`)
        }
        if (!ok && result.offline) {
          try {
            await this.store.setMemberRuntime(roomId, member.id, {
              status: 'offline',
              lastError: result.error,
              ...(result.clearSession ? { session: null } : {}),
            })
          } catch { /* member/room may have been removed concurrently */ }
        }
      }
    } catch (error) {
      finalState = 'failed'
      finalError = safeLogText(error, '成员执行失败')
    } finally {
      if (!entry.cancelled && !this.closed) {
        try {
          await this.store.finishTurn(roomId, turn.id, { state: finalState, error: finalError })
        } catch (error) {
          this.warn(`finish turn failed: ${errorCode(error)}`)
        }
      } else if (entry.cancelled) {
        // A runtime-side cancel (not via store.stop) still needs a terminal
        // state; finishTurn never overwrites a store-cancelled turn.
        try { await this.store.finishTurn(roomId, turn.id, { state: 'cancelled', error: entry.cancelReason || '轮次已取消' }) } catch { /* ignore */ }
      }
      this.running.delete(roomId)
      if (!this.closed) {
        for (const id of this.store.roomIds?.() ?? [roomId]) this.scheduleReconcile(id)
      }
    }
  }

  async runMemberStep(room, turn, member, entry) {
    const memberId = member.id
    const abort = (reason) => ({ kind: 'aborted-member', error: reason })
    if (entry.abortedMembers.has(memberId)) return abort('成员已移除或断开')
    const definitions = await this.definitionsSnapshot()
    const definition = Array.isArray(definitions?.raw) && typeof member.definitionId === 'string'
      ? definitions.raw.find(item => item?.id === member.definitionId)
      : undefined
    const hasAcpSession = member.session && (
      typeof member.session.acpSessionId === 'string' || typeof member.session.pid === 'number'
    )
    if (definition?.type === 'acp' || (!definition && hasAcpSession)) {
      return this.acp.runMemberStep({
        roomId: room.id,
        turn,
        member,
        entry,
        definition,
        snapshot: definitions,
      })
    }
    let record
    try {
      record = await this.ensureAgent(room.id, room, member)
    } catch (error) {
      const errorText = `无法创建或恢复成员会话：${safeLogText(error, '未知错误')}`
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText)
    }
    const agent = record.handle?.agent ?? record.agent ?? null
    if (!agent) {
      const errorText = '成员会话不可用'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText)
    }
    entry.agent = agent
    if (entry.cancelled) return { kind: 'cancelled' }
    if (entry.abortedMembers.has(memberId)) return abort('成员已移除或断开')

    const permission = await this.applyPermission(agent, member)
    if (!permission.ok) {
      const errorText = permission.error ?? '权限档配置错误'
      await this.store.setMemberRuntime(room.id, memberId, { appliedPreset: null, appliedApproval: null, lastError: errorText }).catch(() => {})
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText)
    }
    await this.store.setMemberRuntime(room.id, memberId, { appliedPreset: permission.name, appliedApproval: permission.approval ?? null }).catch(() => {})
    await this.applyModel(agent, member)

    // Refresh the snapshot right before prompting so history includes earlier
    // members of this same turn.
    const latest = await this.store.readRoomForRuntime(room.id)
    if (!latest || latest.readonly) return this.failedResult('房间不可用')
    const latestTurn = latest.turns.find(item => item.id === turn.id)
    if (!isUnfinishedTurn(latestTurn)) return { kind: 'cancelled' }
    const latestMember = latest.room.members.find(item => item.id === memberId)
    if (!latestMember) return abort('成员已移除')
    this.rememberMember(room.id, latest.room, latestMember, latestTurn, latest.messages)
    const prompt = buildPrompt(latest, latestMember, latestTurn, latestTurn.taskSource === 'retry' ? 'retry' : 'user')
    const lastSeenSeq = typeof latest.nextSeq === 'number'
      ? latest.nextSeq - 1
      : (latest.messages.length ? Math.max(...latest.messages.map(item => item.seq ?? 0)) : -1)

    const agentStatus = agent.status
    if (agentStatus === 'running') {
      const errorText = '成员正忙，无法开始新的轮次'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText)
    }
    if (entry.cancelled) return { kind: 'cancelled' }
    if (entry.abortedMembers.has(memberId)) return abort('成员已移除或断开')

    const sessionId = agent.session?.id ?? record.sessionId
    const waiter = this.createWaiter(sessionId, agent, { roomId: room.id, memberId })
    entry.waiter = waiter
    const userMessage = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    }
    try {
      agent.followup(userMessage)
    } catch (error) {
      waiter.finish({ meaning: 'followup-failed', reason: error })
    }
    const result = await waiter.promise
    entry.waiter = null
    if (entry.cancelled) return { kind: 'cancelled' }
    if (entry.abortedMembers.has(memberId)) return abort('成员已移除或断开')

    if (result.meaning === 'cancelled') return { kind: 'cancelled' }
    if (result.meaning === 'aborted-member') return abort(result.reason)
    if (result.meaning === 'followup-failed') {
      const errorText = `发送任务失败：${safeLogText(result.reason, '未知错误')}`
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText)
    }
    if (result.timedOut || result.meaning === 'timeout') {
      const errorText = '成员响应超时'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText, result)
    }
    const kind = endReasonKind(result.reason)
    if (kind === 'completed') {
      return {
        kind: 'ok',
        text: result.text,
        toolActivity: result.toolActivity,
        lastSeenSeq,
        entries: this.memberEntries(latestMember, result, true),
      }
    }
    if (kind === 'aborted') {
      const detail = endReasonDetail(result.reason, 'aborted')
      const errorText = /agent-hub: turn timeout/.test(detail) ? '成员响应超时' : '成员中止了本轮'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText, result)
    }
    if (kind === 'blocked') {
      const detail = endReasonDetail(result.reason, 'blocked')
      const errorText = detail ? `成员被阻止继续：${safeLogText(detail, 'blocked')}` : '成员被阻止继续'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText, result)
    }
    if (kind === 'error') {
      const detail = endReasonDetail(result.reason, 'error')
      const friendly = /no provider/i.test(String(detail ?? ''))
        ? '成员未配置模型，无法执行本轮'
        : `成员执行失败：${safeLogText(detail || '未知错误', '未知错误')}`
      const errorText = friendly
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText, result)
    }
    if (kind === 'forked') {
      const errorText = '成员会话已被分叉'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText, result)
    }
    if (kind === 'interrupted') {
      const errorText = '成员被中断'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText, result)
    }
    if (kind === 'max-tokens') {
      const errorText = '成员达到输出长度上限（max-tokens）'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.failedResult(errorText, result)
    }
    const errorText = `成员执行结束（${safeLogText(kind, '未知状态')}）`
    await this.recordMemberError(room.id, memberId, errorText)
    return this.failedResult(errorText, result)
  }

  failedResult(error, result = null) {
    return {
      kind: 'failed',
      error,
      lastSeenSeq: null,
      text: result?.text ?? '',
      toolActivity: result?.toolActivity ?? [],
      entries: null,
    }
  }

  async recordMemberError(roomId, memberId, error) {
    try {
      await this.store.setMemberRuntime(roomId, memberId, { lastError: error })
    } catch { /* ignore */ }
    await this.writeMemberLog(memberId, error)
  }

  async writeMemberLog(memberId, message) {
    await this.writeMemberLogLines(memberId, [`${now()} ERROR ${message}`])
  }

  async writeMemberLogLines(memberId, lines) {
    const incoming = (Array.isArray(lines) ? lines : [])
      .filter(line => typeof line === 'string' && line.length > 0)
      .map(line => line.replace(/\r?\n/g, ' '))
    if (incoming.length === 0) return
    const previous = this.logChains.get(memberId) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(async () => {
      if (typeof this.log?.writeDiagnostic !== 'function') return
      const fileName = `${memberId}.log`
      let prior = ''
      try { prior = await readFile(join(this.config.dataDir, 'logs', fileName), 'utf8') } catch { /* first failure */ }
      const combined = [...prior.split('\n').filter(Boolean), ...incoming].slice(-200)
      await this.log.writeDiagnostic(fileName, combined.join('\n') + '\n')
    }).catch(() => { /* logging must never break the runtime */ })
    this.logChains.set(memberId, task)
    try {
      await task
    } finally {
      if (this.logChains.get(memberId) === task) this.logChains.delete(memberId)
    }
  }

  memberEntries(member, result, ok) {
    const activity = result.toolActivity ?? []
    if (ok) {
      let text = result.text ?? ''
      if (!text) {
        text = activity.length > 0
          ? `（已完成工具调用：${activity.join('、')}）`
          : '（已完成本轮）'
      }
      return [{
        kind: 'member',
        author: { type: 'member', memberId: member.id, name: member.name },
        text,
        ...(activity.length > 0 ? { meta: { toolActivity: activity } } : {}),
      }]
    }
    // Incomplete output and failure details stay in memory / sanitized logs;
    // they must not be persisted into messages.jsonl (design §3.3). The turn's
    // failed state and member.lastError carry the failure visibly.
    return []
  }
}

export { safeLogText, buildPrompt, endReasonKind }
