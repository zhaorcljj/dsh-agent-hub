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
import { execFile as execFileCallback, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { AcpManager } from './acp.js'
import { readTextLimitedMaybe } from './fs.js'
import { DEFAULT_PERMISSION_TIER, cleanDisplayText, roomFailure, sanitizeLogLine, truncateChars } from './util.js'

const execFile = promisify(execFileCallback)

const MEMBER_PRESET = 'agent-hub-member'
const PROMPT_SECTION = 'agent-hub:member'
const DEFAULT_HISTORY = 30
const MAX_PROMPT_MESSAGE_CHARS = 4000
const MAX_PROMPT_TOTAL_CHARS = 24000
const MAX_TOOL_ACTIVITY = 20
const TURN_TIMEOUT_GRACE_MS = 15000
// Default reconciliation cadence; Config.reconcileIntervalMs overrides it.
const RECONCILE_INTERVAL_MS = 15000
// Upper bound for one reconcile tick so a slow workspace registry cannot keep
// cleanup/probe work from reaching the next tick indefinitely. Override for
// tests through env; not a Config field.
const RECONCILE_TICK_BUDGET_MS = 10000
function reconcileTickBudgetMs() {
  const raw = Number(process.env.AGENT_HUB_RECONCILE_TICK_BUDGET_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : RECONCILE_TICK_BUDGET_MS
}
// Fixed bounded wait for in-flight turns / ACP exit before release or close
// continues. Not a Config field (design §5.3).
const RELEASE_WAIT_MS = 15000
const WORKTREE_ROOT_REL = join('.agents', 'worktrees')
// ACP worktree materialization is bounded: a hostile or corrupt repository
// must not stream an unbounded blob into the controlled pool.
const MAX_ACP_BLOB_BYTES = 16 * 1024 * 1024
const MAX_ACP_MATERIALIZED_BYTES = 256 * 1024 * 1024
const MAX_ACP_BLOB_HEADER_BYTES = 1024
const SUMMARY_DIFF_BUDGET_MS = 10000
const SUMMARY_DIFF_CONCURRENCY = 4
const GIT_NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

function now() {
  return new Date().toISOString()
}

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
}

function throwIfSignalAborted(signal) {
  if (!signal?.aborted) return
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  const error = new Error('操作已取消')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  throw error
}

function pathIsWithin(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function safePathSegments(value) {
  const normalized = value.replace(/\\/g, '/')
  if (!normalized || isAbsolute(value)) throw new Error('工作树路径无效')
  const segments = normalized.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('工作树路径包含无效片段')
  }
  return segments
}

function materializedPathSegments(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\')
    || value.includes('\0') || value.includes('\uFFFD')) {
    throw new Error('工作树树条目路径无效')
  }
  const segments = value.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('工作树树条目路径包含无效片段')
  }
  if (segments.some(segment => segment.toLowerCase() === '.git')) {
    throw new Error('工作树树条目路径不得包含 .git')
  }
  return segments
}

async function checkoutRootGitDir(root) {
  let current = root
  while (true) {
    const entry = join(current, '.git')
    let info = null
    try {
      info = await stat(entry)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (info) {
      if (info.isDirectory()) return realpath(entry)
      if (!info.isFile()) throw new Error('Git 元数据入口无效')
      const text = await readFile(entry, 'utf8')
      const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? ''
      const match = /^gitdir:\s*(.+)$/.exec(firstLine)
      if (!match) throw new Error('Git 元数据入口无效')
      const target = match[1].trim()
      if (!target) throw new Error('Git 元数据入口无效')
      return realpath(isAbsolute(target) ? target : resolve(current, target))
    }
    const parent = dirname(current)
    if (parent === current) throw new Error('Git 元数据入口无效')
    current = parent
  }
}

const safeLogText = sanitizeLogLine

function appendText(current, piece, max) {
  const combined = `${current ?? ''}${piece ?? ''}`
  return truncateChars(combined, max)
}

function errorCode(error) {
  try {
    return typeof error?.code === 'string' ? error.code : 'error'
  } catch {
    return 'error'
  }
}

function diffStatText(output) {
  return String(output ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => truncateChars(safeLogText(line, ''), 200))
    .filter(Boolean)
    .slice(0, 24)
    .join('\n')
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
  if ([...text].length <= max) return text
  return `${truncateChars(text, Math.max(0, max - 3))}...`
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
    && message.meta?.incomplete !== true
  ))
  if (cursor !== null) {
    items = items.filter(message => typeof message.seq === 'number' && message.seq > cursor)
  }
  if (items.length > windowSize) items = items.slice(-windowSize)
  const lines = []
  let total = 0
  for (const message of [...items].reverse()) {
    const author = message.author?.name ?? (message.author?.type === 'user' ? '用户' : '系统')
    const label = message.kind === 'member' ? `成员 ${author}` : message.kind === 'handoff' ? '交接' : author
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
  sections.push(`你是 Agent Hub 房间「${room.title || '未命名房间'}」中的成员「${member.name}」。`)
  const identity = [`成员名：${member.name}`]
  if (member.roleTag) identity.push(`角色标签：${member.roleTag}`)
  if (member.personaOverride) identity.push(`成员人设：${member.personaOverride}`)
  identity.push(`权限档：${tierLabel(member.permissionTier)}`)
  sections.push(identity.join('\n'))
  sections.push(`工作区目录：${room.workspacePath}`)
  const worktree = Array.isArray(turn.worktrees)
    ? turn.worktrees.find(item => item?.memberId === member.id && item.status === 'created')
    : null
  if (worktree?.path) {
    sections.push(`并行工作树目录：${worktree.path}（分支：${worktree.branch || '未知'}）。请只在该工作树内修改，不要自行合并或删除分支。`)
  }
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
    this.archivedSessions = new Set()
    this.pendingDisposes = new Map()
    this.pendingEvents = []
    this.pendingKicks = new Set()
    this.approvalCancelTasks = new Set()
    this.scheduler = null
    this.reconcileTimer = null
    this.reconcileInFlight = false
    this.cleanupBudgetTruncations = 0
    this.reconcileBudgetSkips = 0
    this.worktreePoolLocks = new Map()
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
    try {
      await this.store.refreshStaleUnfinished?.()
    } catch (error) {
      this.warn(`stale turn reconcile failed: ${errorCode(error)}`)
    }
    this.listen()
    // Reconcile rooms that already exist after restart. Persisted unfinished
    // turns were already marked failed by loadRoomDir; queued turns added after
    // loading are scheduled here.
    for (const roomId of this.store.roomIds?.() ?? []) this.scheduleReconcile(roomId)
    try {
      await this.runCleanupTasks()
    } catch (error) {
      this.warn(`cleanup tasks failed: ${errorCode(error)}`)
    }
    this.startReconcileTimer()
  }

  reconcileIntervalMs() {
    const value = this.config?.reconcileIntervalMs
    return Number.isInteger(value) && value >= 1000 ? value : RECONCILE_INTERVAL_MS
  }

  startReconcileTimer() {
    if (this.closed || this.reconcileTimer) return
    this.reconcileTimer = setInterval(() => {
      if (this.closed) return
      void (async () => {
        if (this.reconcileInFlight) return
        this.reconcileInFlight = true
        const deadline = Date.now() + reconcileTickBudgetMs()
        try {
          await this.runCleanupTasks({ deadline })
          if (this.closed) return
          // Workspace-unavailability probing and idle handle release must still
          // run when no turn is active or pending (design §3.2/§6). Only the
          // per-room turn reconcile scheduling is skipped for an idle hub.
          const remaining = deadline - Date.now()
          if (remaining > 0) {
            try {
              await this.store.refreshStaleUnfinished?.({ budgetMs: remaining })
            } catch (error) {
              this.warn(`stale turn reconcile failed: ${errorCode(error)}`)
            }
          } else {
            this.reconcileBudgetSkips += 1
            if (this.reconcileBudgetSkips === 1 || this.reconcileBudgetSkips % 20 === 0) {
              this.warn('reconcile tick budget exhausted before workspace probe; skipped this pass')
            }
          }
          if (this.closed) return
          const registry = this.workspaceRegistry()
          const ignoreCleanupKinds = registry && typeof registry.archiveSession === 'function'
            ? []
            : ['archive-session']
          if (this.running.size === 0 && !this.store.hasPendingWork?.({ ignoreCleanupKinds })) return
          for (const roomId of this.store.roomIds?.() ?? []) this.scheduleReconcile(roomId)
        } catch (error) {
          this.warn(`reconcile tick failed: ${errorCode(error)}`)
        } finally {
          this.reconcileInFlight = false
        }
      })()
    }, this.reconcileIntervalMs())
    this.reconcileTimer.unref?.()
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
    this.reconcileInFlight = false
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer)
      this.reconcileTimer = null
    }
    for (const dispose of this.disposers) {
      try { dispose?.() } catch { /* ignore */ }
    }
    this.disposers = []
    for (const entry of this.running.values()) {
      try { entry.cancel('运行环境关闭') } catch { /* ignore */ }
    }
    // Settle pending approvals before waiting for turns to unwind: an
    // approval wait blocks its turn until settled, so waiting first would
    // always hit the release bound. settleApproval also removes the abort
    // listener and clears the timeout timer.
    const pendingApprovals = [...this.approvals.values()].filter(approval => !approval.settled)
    for (const approval of pendingApprovals) {
      try { this.settleApproval(approval.approvalId, 'cancelled') } catch { /* ignore */ }
    }
    // Clear pending approvals in the store as well so a host restart does not
    // load half-open approvals for a runtime that no longer exists.
    for (const approval of pendingApprovals) {
      try {
        if (typeof this.store.cancelApproval === 'function') {
          await this.store.cancelApproval(approval.roomId, approval.approvalId)
        }
      } catch (error) {
        this.warn(`cancel pending approval failed: ${errorCode(error)}`)
      }
    }
    this.approvals.clear()
    // Let in-flight steps unwind before tearing down ACP processes and DSH
    // handles: their finally blocks exit parallel worktrees and persist the
    // cancelled terminal state. Bounded by releaseWaitMs.
    await Promise.all([...this.running.values()].map(entry => (
      this.waitForPromise(entry.done, `轮次 ${entry.turnId} 退出`)
    )))
    // Closed-signalled approval cancellations are persisted best-effort;
    // wait for the ones started during this close before tearing down.
    if (this.approvalCancelTasks.size > 0) {
      await Promise.all([...this.approvalCancelTasks]).catch(() => {})
    }
    // Explicitly exit DSH worktrees still mounted in member sessions on close
    // (design acceptance item 20). exit() detaches the working directory but
    // keeps the worktree directory and branch for manual cleanup.
    await this.exitWorktreesOnClose()
    try { await this.acp.close() } catch { /* ignore */ }
    for (const rec of this.handles.values()) {
      try { await rec.handle.dispose() } catch { /* ignore */ }
      for (const disposer of rec.disposers) { try { disposer?.() } catch { /* ignore */ } }
    }
    this.handles.clear()
    this.memberBySession.clear()
    this.memberSnapshots.clear()
    this.waiters.clear()
  }

  async exitWorktreesOnClose() {
    const agents = []
    for (const rec of this.handles.values()) {
      const agent = rec.handle?.agent ?? rec.agent ?? null
      if (agent) agents.push(agent)
    }
    if (agents.length === 0) return
    const service = this.worktreeService()
    if (!service) {
      this.warn('DSH worktree exit on close skipped: worktree 服务不可用（worktree service unavailable）')
      return
    }
    for (const agent of agents) {
      let failure = null
      const exitPromise = Promise.resolve().then(() => service.exit(agent)).catch((error) => { failure = error })
      const finished = await this.waitForPromise(exitPromise, 'DSH worktree exit on close')
      if (finished && failure) {
        const code = String(failure?.code ?? failure?.message ?? '')
        if (!/NOT_ENTERED/.test(code)) {
          this.warn(`DSH worktree exit on close failed: ${safeLogText(failure?.message ?? failure, 'error')}`)
        }
      }
    }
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
      const cancelledRoom = this.store.rooms?.get(payload.roomId)?.room
      const lockKey = this.config?.lockScope === 'room' ? payload.roomId : cancelledRoom?.workspaceId
      const affected = (lockKey && this.store.roomIdsForLock?.(lockKey)) || []
      for (const roomId of affected.length > 0 ? affected : [payload.roomId]) {
        if (roomId) this.scheduleReconcile(roomId)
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
              else if (event.type === 'workspaceUnavailable') await this.releaseWorkspaceRooms(event.roomIds ?? [], event.reason)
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

  async archiveSession(sessionId, context = {}) {
    if (!sessionId) return
    if (this.archivedSessions.has(sessionId)) {
      await this.clearArchiveCleanupTasks(sessionId)
      return
    }
    const registry = this.workspaceRegistry()
    if (!registry || typeof registry.archiveSession !== 'function') return
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
      this.archivedSessions.add(sessionId)
      await this.clearArchiveCleanupTasks(sessionId)
    } catch (error) {
      this.warn(`archive session failed: ${errorCode(error)}`)
      await this.recordCleanupTask({
        kind: 'archive-session',
        sessionId,
        roomId: context.roomId ?? null,
        memberId: context.memberId ?? null,
        error: errorCode(error),
      })
    }
  }

  async recordCleanupTask(task) {
    try {
      if (typeof this.store?.addCleanupTask === 'function') await this.store.addCleanupTask(task)
    } catch (error) {
      this.warn(`record cleanup task failed: ${errorCode(error)}`)
    }
  }

  /**
   * Drop every queued archive-session cleanup task for a session that has
   * now been archived through any path. A failed bookkeeping removal must not
   * be reported as a failed archive retry; warn and keep it out of retry loops.
   */
  async clearArchiveCleanupTasks(sessionId) {
    if (typeof this.store?.removeArchiveCleanupTasks !== 'function') return
    try {
      const cleared = await this.store.removeArchiveCleanupTasks(sessionId)
      if (cleared === false) {
        const message = `remove archive cleanup tasks failed session=${sessionId}: reconcile state persist failed`
        this.warn(message)
        try { await this.store.persistReconcileWarning?.(message) } catch { /* ignore */ }
      }
    } catch (error) {
      const message = `remove archive cleanup tasks failed session=${sessionId}: ${errorCode(error)}`
      this.warn(message)
      try { await this.store.persistReconcileWarning?.(message) } catch { /* ignore */ }
    }
  }

  /**
   * Retry pending cleanup work recorded when archive/dispose failed. Archive
   * tasks persist in reconcile-state.json and are retried across restarts;
   * dispose tasks retry the in-memory handle and are surfaced as a startup
   * warning if the handle was lost across a restart.
   */
  async runCleanupTasks({ deadline } = {}) {
    if (this.closed) return
    const bounded = Number.isFinite(deadline)
    let tasks = []
    try {
      tasks = typeof this.store?.listCleanupTasks === 'function' ? this.store.listCleanupTasks() : []
    } catch {
      tasks = []
    }
    for (const task of tasks) {
      if (this.closed) return
      if (bounded && Date.now() >= deadline) {
        this.cleanupBudgetTruncations += 1
        if (this.cleanupBudgetTruncations === 1 || this.cleanupBudgetTruncations % 20 === 0) {
          this.warn('cleanup task pass exceeded its tick budget; remaining tasks deferred to the next pass')
        }
        return
      }
      try {
        if (task.kind === 'archive-session') {
          if (this.archivedSessions.has(task.sessionId)) {
            if (typeof this.store.removeArchiveCleanupTasks === 'function') {
              await this.clearArchiveCleanupTasks(task.sessionId)
            } else {
              await this.removeCleanupTaskSafely(task.id, 'archive-session')
            }
            continue
          }
          const registry = this.workspaceRegistry()
          if (!registry || typeof registry.archiveSession !== 'function') {
            const attempts = (task.attempts ?? 0) + 1
            try {
              await this.store.updateCleanupTask?.(task.id, { attempts, lastError: 'workspace registry unavailable' })
            } catch { /* ignore */ }
            if (attempts === 1 || attempts % 20 === 0) {
              this.warn(`archive session unavailable (attempt ${attempts}): workspace registry unavailable`)
            }
            continue
          }
          try {
            await registry.archiveSession(task.sessionId, { stopActivity: true })
            this.archivedSessions.add(task.sessionId)
          } catch (error) {
            const attempts = (task.attempts ?? 0) + 1
            try { await this.store.updateCleanupTask?.(task.id, { attempts, lastError: errorCode(error) }) } catch { /* ignore */ }
            if (attempts === 1 || attempts % 20 === 0) this.warn(`retry archive session failed (attempt ${attempts}): ${errorCode(error)}`)
            continue
          }
          if (typeof this.store.removeArchiveCleanupTasks === 'function') {
            await this.clearArchiveCleanupTasks(task.sessionId)
          } else {
            await this.removeCleanupTaskSafely(task.id, 'archive-session')
          }
        } else if (task.kind === 'dispose-handle') {
          const pending = task.memberId ? this.pendingDisposes.get(task.memberId) : null
          if (!pending) {
            try {
              await this.store.persistReconcileWarning?.(
                `cleanup task ${task.id} (dispose-handle ${task.memberId ?? 'unknown'}) could not be retried after restart; host handles the leftover process`,
              )
            } catch { /* ignore */ }
            await this.removeCleanupTaskSafely(task.id, 'dispose-handle')
            continue
          }
          try {
            await pending.handle?.dispose?.()
          } catch (error) {
            pending.attempts = (pending.attempts ?? 0) + 1
            try {
              await this.store.updateCleanupTask?.(task.id, { attempts: pending.attempts, lastError: errorCode(error) })
            } catch { /* ignore */ }
            if (pending.attempts === 1 || pending.attempts % 20 === 0) {
              this.warn(`retry dispose member failed (attempt ${pending.attempts}): ${errorCode(error)}`)
            }
            continue
          }
          this.pendingDisposes.delete(task.memberId)
          await this.removeCleanupTaskSafely(task.id, 'dispose-handle')
        }
      } catch (error) {
        this.warn(`cleanup task ${task.id ?? 'unknown'} failed: ${errorCode(error)}`)
      }
    }
  }

  async removeCleanupTaskSafely(taskId, kind) {
    try {
      const removed = await this.store.removeCleanupTask?.(taskId)
      if (removed === false) {
        const message = `remove cleanup task failed kind=${kind} id=${taskId ?? 'unknown'}: reconcile state persist failed`
        this.warn(message)
        try { await this.store.persistReconcileWarning?.(message) } catch { /* ignore */ }
      }
    } catch (error) {
      // Archive/dispose already succeeded; a failed bookkeeping removal must
      // not be reported as a failed archive/dispose retry.
      const message = `remove cleanup task failed kind=${kind} id=${taskId ?? 'unknown'}: ${errorCode(error)}`
      this.warn(message)
      try { await this.store.persistReconcileWarning?.(message) } catch { /* ignore */ }
    }
  }

  async unarchiveSession(sessionId) {
    if (!sessionId) return
    this.archivedSessions.delete(sessionId)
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
        else dispose?.()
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
    const room = snap.room ?? { id: roomId, title: '未命名房间', workspacePath: '', settings: {} }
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
    if (this.closed) throw new Error('agent hub runtime closed')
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
    if (this.closed) {
      this.handles.delete(member.id)
      for (const disposer of record.disposers) { try { disposer?.() } catch { /* ignore */ } }
      try { await handle?.dispose?.() } catch { /* ignore */ }
      throw new Error('agent hub runtime closed')
    }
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
    try {
      await rec.handle?.dispose?.()
    } catch (error) {
      this.warn(`dispose member failed: ${errorCode(error)}`)
      this.pendingDisposes.set(memberId, {
        handle: rec.handle,
        roomId: rec.roomId ?? null,
        sessionId: rec.sessionId ?? null,
        attempts: 0,
      })
      await this.recordCleanupTask({
        kind: 'dispose-handle',
        memberId,
        roomId: rec.roomId ?? null,
        sessionId: rec.sessionId ?? null,
        error: errorCode(error),
      })
    }
  }

  async releaseMember(roomId, memberId, { archive, sessionId }) {
    const key = `${roomId}:${memberId}`
    if (!this.memberReleaseLocks) this.memberReleaseLocks = new Map()
    const existing = this.memberReleaseLocks.get(key)
    if (existing) {
      // Merge the strongest side effect: a later archive=true or sessionId must
      // not be dropped just because an earlier unarchive release is in flight.
      existing.state.archive = existing.state.archive || !!archive
      if (sessionId !== undefined && sessionId !== null) {
        if (existing.state.sessionId == null) existing.state.sessionId = sessionId
        if (!existing.state.sessionIds) existing.state.sessionIds = new Set()
        existing.state.sessionIds.add(sessionId)
      }
      return existing.task
    }
    const entry = { state: { archive: !!archive, sessionId: sessionId ?? null, sessionIds: new Set() } }
    if (sessionId) entry.state.sessionIds.add(sessionId)
    const task = this.releaseMemberInternal(roomId, memberId, entry.state)
    entry.task = task
    this.memberReleaseLocks.set(key, entry)
    try { return await task } finally {
      if (this.memberReleaseLocks.get(key) === entry) this.memberReleaseLocks.delete(key)
    }
  }

  async releaseMemberInternal(roomId, memberId, state) {
    // Abort the member's in-flight step if it is running right now.
    const abortReason = state.archive ? '成员已移除' : '成员已断开'
    const entry = this.running.get(roomId)
    if (entry) entry.abortMember(memberId, abortReason)
    // Wait for the lane to observe the abort and answer pending approvals
    // before tearing down the ACP process (design §6 / deletion ordering:
    // cancel -> wait runTurn/worktree exit -> release process/handle).
    const lane = entry?.lanePromises?.get(memberId)
    if (lane) await this.waitForPromise(lane, `成员 ${memberId} 轮次退出`)
    const reason = state.archive ? '成员已移除' : '成员已断开'
    try {
      await this.acp.releaseMember(memberId, { reason })
    } catch (error) {
      this.warn(`ACP member release failed: ${safeLogText(error, 'error')}`)
    }
    const rec = this.handles.get(memberId)
    const targetSession = rec?.sessionId ?? state.sessionId ?? null
    if (rec) {
      await this.dropHandle(memberId)
    }
    if (state.archive) {
      for (const sessionId of new Set([...(state.sessionIds ?? []), targetSession])) {
        await this.archiveSession(sessionId, { roomId, memberId })
      }
    }
    this.memberSnapshots.delete(memberId)
  }

  async releaseRoom(roomId, sessions, options = {}) {
    if (!this.roomReleaseLocks) this.roomReleaseLocks = new Map()
    const existing = this.roomReleaseLocks.get(roomId)
    if (existing) {
      existing.state.archive = existing.state.archive || (options.archive !== false)
      if (typeof options.reason === 'string' && options.reason.length > 0) {
        existing.state.reason = options.reason
        // A merged release may carry a newer reason; keep the running entry's
        // cancelReason in sync so the cancelled terminal-state text and logs
        // use the latest reason.
        const running = this.running.get(roomId)
        if (running) running.cancel(options.reason)
      }
      if (Array.isArray(sessions) && sessions.length > 0) {
        const merged = [...(existing.state.sessions ?? [])]
        const seen = new Set(merged.map(item => item?.sessionId).filter(Boolean))
        for (const item of sessions) {
          if (item?.sessionId && !seen.has(item.sessionId)) {
            merged.push(item)
            seen.add(item.sessionId)
          }
        }
        existing.state.sessions = merged
      }
      return existing.task
    }
    const entry = {
      state: {
        archive: options.archive !== false,
        reason: options.reason ?? '房间已删除',
        sessions: sessions ?? [],
      },
    }
    const task = this.releaseRoomInternal(roomId, entry.state)
    entry.task = task
    this.roomReleaseLocks.set(roomId, entry)
    try { return await task } finally {
      if (this.roomReleaseLocks.get(roomId) === entry) this.roomReleaseLocks.delete(roomId)
    }
  }

  async releaseRoomInternal(roomId, state) {
    const entry = this.running.get(roomId)
    let entryDone = true
    if (entry) {
      entry.cancel(state.reason)
      entryDone = await this.waitForEntry(entry, `房间 ${roomId} 轮次退出`)
    }
    for (const approval of [...this.approvals.values()]) {
      if (approval.roomId === roomId) this.settleApproval(approval.approvalId, 'cancelled')
    }
    const reason = state.reason
    try {
      await this.acp.releaseRoom(roomId, { reason })
    } catch (error) {
      this.warn(`ACP room release failed: ${safeLogText(error, 'error')}`)
    }
    const members = [...this.handles.values()].filter(rec => rec.roomId === roomId)
    const memberSessions = []
    for (const rec of members) {
      if (rec.sessionId) memberSessions.push(rec.sessionId)
      await this.dropHandle(rec.memberId)
    }
    if (state.archive) {
      for (const sessionId of memberSessions) await this.archiveSession(sessionId, { roomId })
      for (const item of state.sessions ?? []) {
        if (item?.sessionId && !memberSessions.includes(item.sessionId)) await this.archiveSession(item.sessionId, { roomId })
      }
    }
    for (const [memberId, snap] of [...this.memberSnapshots.entries()]) {
      if (snap.roomId === roomId) this.memberSnapshots.delete(memberId)
    }
    // On timeout the turn is still winding down; keep the running entry so
    // its own finally block owns cleanup and removes it when done.
    if (entryDone && this.running.get(roomId) === entry) this.running.delete(roomId)
  }

  async releaseWorkspaceRooms(roomIds, reason = '工作区不可用') {
    for (const roomId of roomIds ?? []) {
      try {
        await this.releaseRoom(roomId, [], { archive: false, reason })
      } catch (error) {
        this.warn(`workspace release room failed roomId=${roomId}: ${safeLogText(error?.message ?? error, 'error')}`)
      }
    }
  }

  releaseWaitMs() {
    return RELEASE_WAIT_MS
  }

  approvalTimeoutMs() {
    const value = this.config?.approvalTimeoutMs
    return Number.isFinite(value) && value > 0 ? value : 300000
  }

  async waitForPromise(promise, label) {
    if (!promise) return true
    let timer
    try {
      const result = await Promise.race([
        Promise.resolve(promise).then(() => 'done', () => 'done'),
        new Promise(resolve => {
          timer = setTimeout(() => resolve('timeout'), this.releaseWaitMs())
          timer.unref?.()
        }),
      ])
      if (result === 'timeout') {
        this.warn(`${label}超时，继续释放资源`)
        return false
      }
      return true
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async waitForEntry(entry, label) {
    return this.waitForPromise(entry?.done, label)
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
    // Waiting for a human approval decision must not consume the turn timeout
    // budget: pause the member waiter timer for the whole approval round-trip
    // and re-arm it with the remaining time once this handler returns.
    const waiter = sessionId ? this.waiters?.get(sessionId) : undefined
    waiter?.pauseTimer?.()
    try {
      if (this.closed) return 'cancelled'
      const snap = await this.store.readRoomForRuntime(located.roomId).catch(() => null)
      if (this.closed) return 'cancelled'
      if (!snap) return 'cancelled'
      if (snap.workspaceState === 'unavailable') return 'unavailable'
      if (snap.readonly) return 'cancelled'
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
      const description = clampText(safeLogText(display ?? request.reason ?? '', '', 500), 500)
      const rawToolName = typeof request.toolName === 'string' && request.toolName.length > 0 ? request.toolName : 'tool'
      const toolName = safeLogText(rawToolName, 'tool')
      const memberName = safeLogText(member.name, '成员')
      let approval
      try {
        approval = await this.store.createApproval(located.roomId, {
          memberId: member.id,
          memberName: member.name,
          turnId,
          toolName,
          title: `成员「${memberName}」请求执行工具：${toolName}`,
          ...(description ? { description } : {}),
        })
      } catch (error) {
        this.warn(`create approval failed: ${errorCode(error)}`)
        return 'unavailable'
      }
      if (this.closed) {
        try { await this.store.cancelApproval(located.roomId, approval.id) } catch { /* ignore */ }
        return 'cancelled'
      }
      if (request.signal?.aborted) {
        try { await this.store.cancelApproval(located.roomId, approval.id) } catch { /* ignore */ }
        return 'cancelled'
      }
      // The approval may have been settled while createApproval was awaiting the
      // store writer queue; close that registration window instead of waiting for
      // a decision that already happened.
      const latest = await this.store.readRoomForRuntime(located.roomId).catch(() => null)
      if (this.closed) {
        try { await this.store.cancelApproval(located.roomId, approval.id) } catch { /* ignore */ }
        return 'cancelled'
      }
      if (!latest) {
        try { await this.store.cancelApproval(located.roomId, approval.id) } catch { /* ignore */ }
        return 'unavailable'
      }
      const approvalNow = latest?.approvals?.find(item => item.id === approval.id)
      if (!approvalNow || approvalNow.status !== 'pending') {
        if (approvalNow?.status === 'allowed') return 'allowed-once'
        if (approvalNow?.status === 'expired') return 'unavailable'
        if (approvalNow?.status === 'cancelled') return 'cancelled'
        return 'rejected'
      }
      return await this.waitForApproval({
        roomId: located.roomId,
        memberId: member.id,
        turnId,
        approval,
        signal: request.signal,
      })
    } finally {
      waiter?.resumeTimer?.()
    }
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
    if (record.onAbort && typeof record.signal?.removeEventListener === 'function') {
      record.signal.removeEventListener('abort', record.onAbort)
    }
    try { record.resolve(outcome) } catch { /* ignore */ }
  }

  awaitApprovalDecision({ roomId, memberId, turnId, approval, signal }) {
    return this.waitForApproval({ roomId, memberId, turnId, approval, signal })
  }

  waitForApproval({ roomId, memberId, turnId, approval, signal }) {
    if (this.closed) {
      this.trackApprovalCancel(roomId, approval?.id)
      return Promise.resolve('cancelled')
    }
    return new Promise((resolve) => {
      const approvalId = approval.id
      const record = {
        approvalId,
        roomId,
        memberId,
        turnId,
        timer: null,
        settled: false,
        resolve,
        signal,
        onAbort: null,
      }
      record.timer = setTimeout(() => {
        if (record.settled) return
        void this.expireApproval(roomId, approvalId).finally(() => this.settleApproval(approvalId, 'unavailable'))
      }, this.approvalTimeoutMs())
      record.timer.unref?.()
      this.approvals.set(approvalId, record)
      const onAbort = () => {
        if (record.settled) return
        this.cancelApprovalWait(roomId, approvalId)
      }
      record.onAbort = onAbort
      if (signal?.aborted) {
        onAbort()
        return
      }
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  cancelApprovalWait(roomId, approvalId) {
    if (!approvalId) return
    const record = this.approvals.get(approvalId)
    if (record?.settled) return
    void this.store.cancelApproval(roomId, approvalId).catch(() => {})
    this.settleApproval(approvalId, 'cancelled')
  }

  trackApprovalCancel(roomId, approvalId) {
    if (!approvalId || typeof this.store?.cancelApproval !== 'function') return
    let task
    try {
      task = Promise.resolve(this.store.cancelApproval(roomId, approvalId)).catch(() => {})
    } catch {
      return
    }
    this.approvalCancelTasks.add(task)
    task.finally(() => this.approvalCancelTasks.delete(task))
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
    if (member.permissionTier === DEFAULT_PERMISSION_TIER) {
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
    let provider = typeof member.model.provider === 'string' && member.model.provider.length > 0
      ? member.model.provider
      : null
    if (!provider) {
      try {
        const current = this.ctx.get('agentDefaultModel')?.currentSelection?.()
        if (current?.provider && current.model === member.model.id) provider = current.provider
      } catch { /* ignore */ }
    }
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
          // Accepted: assistant/message events are concatenated in
          // arrival order (no last-message overwrite). Text-block extraction
          // implicitly drops tool-internal text; DSH delivers tool calls and
          // results as separate events.
          if (waiter.resolved || !event || typeof event.type !== 'string') return
          const data = event.data && typeof event.data === 'object' ? event.data : event
          if (event.type === 'assistant/message') {
            const message = data.message ?? data
            const text = messageText(message)
            if (text) waiter.assistantText = appendText(waiter.assistantText, text, MAX_PROMPT_TOTAL_CHARS)
            return
          }
          if (event.type === 'tool/call') {
            const name = data.name ?? data.toolName
            const label = typeof name === 'string' && name ? truncateChars(safeLogText(name, ''), 80) : ''
            if (label && waiter.toolActivity.length < MAX_TOOL_ACTIVITY && !waiter.toolActivity.includes(label)) {
              waiter.toolActivity.push(label)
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
    const armTimer = () => {
      const remaining = Math.max(0, waiter.timerRemainingMs)
      waiter.timerDeadline = Date.now() + remaining
      waiter.timer = setTimeout(() => {
        if (waiter.resolved) return
        waiter.timedOut = true
        try { agent.cancel?.({ kind: 'hook', reason: 'agent-hub: turn timeout' }) } catch { /* ignore */ }
        waiter.grace = setTimeout(() => {
          waiter.finish({ reason: { aborted: { reason: 'agent-hub: turn timeout' } }, meaning: 'timeout' })
        }, TURN_TIMEOUT_GRACE_MS)
        waiter.grace.unref?.()
      }, remaining)
      waiter.timer.unref?.()
    }
    waiter.timerRemainingMs = this.config.turnTimeoutMs
    waiter.timerDeadline = 0
    waiter.timerPaused = 0
    waiter.pauseTimer = () => {
      if (waiter.resolved || waiter.timedOut) return
      if (waiter.timerPaused === 0) {
        if (waiter.timer) {
          clearTimeout(waiter.timer)
          waiter.timer = null
        }
        waiter.timerRemainingMs = Math.max(0, (waiter.timerDeadline || Date.now()) - Date.now())
      }
      waiter.timerPaused += 1
    }
    waiter.resumeTimer = () => {
      if (waiter.timerPaused === 0) return
      waiter.timerPaused -= 1
      if (waiter.timerPaused > 0 || waiter.resolved || waiter.timedOut || waiter.timer) return
      armTimer()
    }
    armTimer()
    return waiter
  }

  // ---------- scheduling ----------

  async kickRoom(roomId) {
    if (this.closed) return
    if (this.running.has(roomId)) return
    const snapshot = await this.store.readRoomForRuntime(roomId).catch(() => null)
    if (this.closed) return
    if (roomFailure(snapshot)) return
    if (snapshot.turns.some(turn => turn.state === 'running')) return
    const queue = this.store.queueFor(roomId)
    // Use the store's queue order as the single source of truth for the room
    // head so kickRoom and queueFor never disagree on the scheduling key.
    const headItem = queue[0]
    if (!headItem) return
    if (headItem.position !== 1) return
    const head = snapshot.turns.find(turn => turn.id === headItem.turnId && turn.state === 'queued')
    if (!head) return
    // A room can start only its own queue head. A parallel turn must not
    // overtake an earlier serial turn in the same room that is waiting on a
    // workspace lock (head-of-line / FIFO).
    if (head.mode !== 'parallel' && this.lockBusy(head.lockKey, roomId)) return
    const candidate = head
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

  createLane(entry, memberId) {
    const controller = new AbortController()
    const lane = {
      memberId,
      agent: null,
      waiter: null,
      cancelCurrent: null,
      aborted: false,
      signal: controller.signal,
      cancel: (kind, reason) => {
        if (lane.aborted) return
        lane.aborted = true
        controller.abort()
        if (typeof lane.cancelCurrent === 'function') {
          try { lane.cancelCurrent(kind, reason) } catch { /* ignore */ }
        }
        const waiter = lane.waiter
        if (waiter && !waiter.resolved) {
          try { lane.agent?.cancel?.({ kind: 'hook', reason: `agent-hub: ${reason}` }) } catch { /* ignore */ }
          waiter.finish(kind === 'abort'
            ? { meaning: 'aborted-member', reason }
            : { meaning: 'cancelled', reason })
        }
      },
    }
    // ACP and the DSH step code operate on an entry-shaped view. Keeping it
    // per lane prevents concurrent parallel members from overwriting each
    // other's cancel hooks.
    lane.stepEntry = {
      get cancelled() { return entry.cancelled || lane.aborted },
      get signal() { return controller.signal },
      abortedMembers: entry.abortedMembers,
      get cancelCurrent() { return lane.cancelCurrent },
      set cancelCurrent(value) { lane.cancelCurrent = value },
    }
    entry.lanes.set(memberId, lane)
    return lane
  }

  worktreeService() {
    let service
    try { service = this.ctx.get('worktrees') } catch { service = null }
    if (!service || typeof service.create !== 'function' || typeof service.exit !== 'function') return null
    return service
  }

  gitSafeEnv() {
    const env = { ...process.env }
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase()
      if (upper.startsWith('GIT_') || upper.startsWith('SSH_') || upper.endsWith('_PROXY')) delete env[key]
    }
    env.GIT_CONFIG_NOSYSTEM = '1'
    env.GIT_CONFIG_GLOBAL = GIT_NULL_DEVICE
    env.GIT_CONFIG_SYSTEM = GIT_NULL_DEVICE
    env.GIT_ATTR_NOSYSTEM = '1'
    env.GIT_TERMINAL_PROMPT = '0'
    env.GIT_NO_LAZY_FETCH = '1'
    return env
  }

  gitSafeConfigArgs() {
    return [
      '-c', `core.hooksPath=${GIT_NULL_DEVICE}`,
      '-c', 'core.fsmonitor=false',
      '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false',
      '-c', 'submodule.recurse=false',
    ]
  }

  async runGit(args, cwd, { allowFail = false, maxBuffer = 1024 * 1024, timeoutMs = 30000, signal } = {}) {
    const env = this.gitSafeEnv()
    try {
      const result = await execFile('git', [...this.gitSafeConfigArgs(), ...args], {
        cwd, env, maxBuffer, timeout: timeoutMs, windowsHide: true, ...(signal ? { signal } : {}),
      })
      return String(result.stdout ?? '').trim()
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        if (signal?.aborted) throwIfSignalAborted(signal)
        throw error
      }
      if (allowFail) return null
      const detail = error?.stderr || error?.message || '未知错误'
      throw new Error(`git ${args[0]} 失败：${safeLogText(detail, '未知错误')}`)
    }
  }

  async ensureSafeDir(root, relPath) {
    const rootReal = await realpath(root)
    const rootInfo = await stat(rootReal)
    if (!rootInfo.isDirectory()) throw new Error('工作树根路径不是目录')
    const segments = safePathSegments(relPath)
    let current = root
    for (const segment of segments) {
      current = join(current, segment)
      let info
      try {
        info = await lstat(current)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        try {
          await mkdir(current, { mode: 0o700 })
        } catch (mkdirError) {
          if (mkdirError?.code !== 'EEXIST') throw mkdirError
        }
        info = await lstat(current)
      }
      if (info.isSymbolicLink()) throw new Error('工作树路径不得包含符号链接')
      if (!info.isDirectory()) throw new Error('工作树路径不是目录')
      const real = await realpath(current)
      if (!pathIsWithin(rootReal, real)) throw new Error('工作树路径越界')
    }
    return current
  }

  async assertSafeWorktreePath(root, target, { allowMissingLeaf = false, requireAbsent = false } = {}) {
    const rootReal = await realpath(root)
    const rootInfo = await stat(rootReal)
    if (!rootInfo.isDirectory()) throw new Error('工作树根路径不是目录')
    const rel = relative(root, target)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('工作树路径越界')
    const segments = safePathSegments(rel)
    let current = root
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index])
      let info
      try {
        info = await lstat(current)
      } catch (error) {
        if (error?.code === 'ENOENT') {
          if (allowMissingLeaf && index === segments.length - 1) return
          throw new Error('工作树路径不存在')
        }
        throw error
      }
      if (info.isSymbolicLink()) throw new Error('工作树路径不得包含符号链接')
      if (index < segments.length - 1) {
        if (!info.isDirectory()) throw new Error('工作树路径不是目录')
      } else {
        if (!info.isDirectory()) throw new Error('工作树路径不是目录')
        const real = await realpath(current)
        if (!pathIsWithin(rootReal, real)) throw new Error('工作树路径越界')
      }
    }
    if (requireAbsent) throw new Error('工作树目标已存在')
  }

  async ensureAcpWorktreePool(checkoutRoot) {
    const pool = await this.ensureSafeDir(checkoutRoot, WORKTREE_ROOT_REL)
    const ignorePath = join(pool, '.gitignore')
    await this.withWorktreePoolLock(ignorePath, async () => {
      await this.ensureWorktreePoolIgnore(ignorePath)
    })
    return pool
  }

  /**
   * Serialize pool .gitignore check-and-write in this process. Concurrent
   * members creating worktrees in the same checkout would otherwise each read
   * the file before any append lands and add duplicate `*` lines.
   */
  async withWorktreePoolLock(key, fn) {
    const locks = this.worktreePoolLocks
    const previous = locks.get(key) ?? Promise.resolve()
    let release
    const current = new Promise(resolve => { release = resolve })
    const tail = previous.then(() => current)
    locks.set(key, tail)
    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (locks.get(key) === tail) locks.delete(key)
    }
  }

  async ensureWorktreePoolIgnore(ignorePath) {
    let info = null
    try {
      info = await lstat(ignorePath)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (!info) {
      let created = false
      try {
        const handle = await open(
          ignorePath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
          0o600,
        )
        try {
          await handle.writeFile('*\n', 'utf8')
          created = true
        } finally {
          await handle.close()
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
      if (created) return
      info = await lstat(ignorePath)
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('工作树池 .gitignore 不是普通文件')
    const handle = await open(ignorePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
    let ignoreContent
    try { ignoreContent = await handle.readFile('utf8') } finally { await handle.close() }
    if (!ignoreContent.split(/\r?\n/).some(line => line.trim() === '*')) {
      const separator = ignoreContent.length === 0 || ignoreContent.endsWith('\n') ? '' : '\n'
      const appendHandle = await open(ignorePath, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW, 0o600)
      try { await appendHandle.writeFile(`${separator}*\n`, 'utf8') } finally { await appendHandle.close() }
    }
  }

  async resolveCheckout(workspacePath, { signal } = {}) {
    if (typeof workspacePath !== 'string' || workspacePath.length === 0) {
      throw new Error('工作区目录不可用，无法创建并行工作树')
    }
    throwIfSignalAborted(signal)
    let rootRaw
    try {
      rootRaw = await this.runGit(['rev-parse', '--show-toplevel'], workspacePath, { signal })
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      throw new Error('该工作区不是 Git 仓库，无法并行执行')
    }
    if (!rootRaw) throw new Error('该工作区不是 Git 仓库，无法并行执行')
    let workspaceReal
    let rootReal
    try {
      workspaceReal = await realpath(workspacePath)
      rootReal = await realpath(rootRaw)
    } catch {
      throw new Error('工作区目录不可用，无法创建并行工作树')
    }
    const workspaceInfo = await stat(workspaceReal)
    const rootInfo = await stat(rootReal)
    if (!workspaceInfo.isDirectory() || !rootInfo.isDirectory()) {
      throw new Error('工作区目录不可用，无法创建并行工作树')
    }
    if (!pathIsWithin(rootReal, workspaceReal)) {
      throw new Error('工作区不在 Git 检出根内，无法创建并行工作树')
    }
    let gitDirRaw
    try {
      gitDirRaw = await this.runGit(['rev-parse', '--absolute-git-dir'], workspaceReal, { signal })
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      throw new Error('Git 元数据目录不可用，无法创建并行工作树')
    }
    if (!gitDirRaw) throw new Error('Git 元数据目录不可用，无法创建并行工作树')
    let gitDir
    let rootGitDir
    try {
      gitDir = await realpath(isAbsolute(gitDirRaw) ? gitDirRaw : resolve(workspaceReal, gitDirRaw))
      const gitDirInfo = await stat(gitDir)
      if (!gitDirInfo.isDirectory()) throw new Error('Git 元数据目录不可用，无法创建并行工作树')
      rootGitDir = await checkoutRootGitDir(rootReal)
    } catch (error) {
      if (error?.message === 'Git 元数据目录不可用，无法创建并行工作树') throw error
      throw new Error('Git 检出根校验失败：core.worktree 或 Git 元数据不一致')
    }
    if (gitDir !== rootGitDir) {
      throw new Error('Git 检出根校验失败：core.worktree 或 Git 元数据不一致')
    }
    const rel = relative(rootReal, workspaceReal)
    const subdir = rel && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel)
      ? rel.split('\\').join('/')
      : ''
    const head = await this.runGit(['rev-parse', 'HEAD'], rootReal, { allowFail: true, signal })
    return { checkoutRoot: rootReal, subdir, head: head || 'HEAD' }
  }

  async resolveGitDir(checkoutRoot, { timeoutMs, signal } = {}) {
    const options = {}
    if (timeoutMs !== undefined) options.timeoutMs = timeoutMs
    if (signal) options.signal = signal
    const output = Object.keys(options).length === 0
      ? await this.runGit(['rev-parse', '--git-common-dir'], checkoutRoot)
      : await this.runGit(['rev-parse', '--git-common-dir'], checkoutRoot, options)
    if (!output) throw new Error('Git 元数据目录不可用，无法放行工作树写入')
    const directory = await realpath(resolve(checkoutRoot, output))
    const info = await stat(directory)
    if (!info.isDirectory()) throw new Error('Git 元数据路径不是目录')
    return directory
  }

  worktreeIdentity(room, turn, member, checkout) {
    const idPattern = /^[A-Za-z0-9._-]{1,64}$/
    if (!idPattern.test(room.id) || !idPattern.test(member.id)
      || room.id === '.' || room.id === '..' || member.id === '.' || member.id === '..') {
      throw new Error('房间或成员标识包含无效字符，无法创建并行工作树')
    }
    const turnSeq = Number.isFinite(turn.seq)
      ? turn.seq
      : (Number.isFinite(turn.queued?.seq) ? turn.queued.seq : 0)
    const name = `agent-hub/${room.id}/${member.id}-${turnSeq}`
    const branch = name
    const path = join(checkout.checkoutRoot, WORKTREE_ROOT_REL, name)
    const cwd = checkout.subdir ? join(path, checkout.subdir) : path
    return { name, branch, path, cwd }
  }

  async ensureMaterializedDir(worktreeRoot, relPath, verifiedDirs) {
    if (!relPath || relPath === '.' || verifiedDirs.has(relPath)) return
    await this.ensureSafeDir(worktreeRoot, relPath)
    let current = relPath
    while (current && current !== '.' && !verifiedDirs.has(current)) {
      verifiedDirs.add(current)
      current = dirname(current)
    }
  }

  async writeMaterializedEntry(worktreeRoot, entry, content, verifiedDirs) {
    const parent = dirname(entry.rel)
    if (parent !== '.') await this.ensureMaterializedDir(worktreeRoot, parent, verifiedDirs)
    const target = join(worktreeRoot, entry.rel)
    if (entry.mode === '120000') {
      await symlink(content, target)
      return
    }
    const handle = await open(
      target,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    )
    try {
      await handle.writeFile(content)
    } finally {
      await handle.close()
    }
    if (process.platform !== 'win32') await chmod(target, entry.mode === '100755' ? 0o755 : 0o644)
  }

  async materializeAcpBlobs(worktreeRoot, blobs, verifiedDirs, { signal } = {}) {
    const requests = [...blobs.keys()]
    if (requests.length === 0) return
    throwIfSignalAborted(signal)
    const child = spawn('git', [...this.gitSafeConfigArgs(), 'cat-file', '--batch'], {
      cwd: worktreeRoot,
      env: this.gitSafeEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const onAbort = () => { try { child.kill('SIGKILL') } catch { /* ignore */ } }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 65536) stderr += chunk
    })
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, exitSignal) => resolve({ code, exitSignal }))
    })
    closed.catch(() => {})
    child.once('error', (error) => {
      try { child.stdout.destroy(error) } catch { /* ignore */ }
      try { child.stdin.destroy() } catch { /* ignore */ }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(`${requests.join('\n')}\n`)
    let buffer = Buffer.alloc(0)
    let responseIndex = 0
    let materializedBytes = 0
    const processBuffer = async () => {
      while (true) {
        throwIfSignalAborted(signal)
        const newline = buffer.indexOf(0x0a)
        if (newline < 0) {
          if (buffer.length > MAX_ACP_BLOB_HEADER_BYTES) throw new Error('工作树对象响应头过长')
          return
        }
        const header = buffer.subarray(0, newline).toString('utf8')
        const match = /^([0-9a-f]+) blob (\d+)$/.exec(header)
        if (!match || match[1] !== requests[responseIndex]) {
          throw new Error('工作树对象读取响应异常')
        }
        const size = Number(match[2])
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('工作树对象大小异常')
        if (size > MAX_ACP_BLOB_BYTES) throw new Error('工作树对象过大，已拒绝物化')
        materializedBytes += size
        if (materializedBytes > MAX_ACP_MATERIALIZED_BYTES) {
          throw new Error('工作树物化内容超出上限，已拒绝')
        }
        const total = newline + 1 + size + 1
        if (buffer.length < total) return
        if (buffer[newline + 1 + size] !== 0x0a) throw new Error('工作树对象响应格式异常')
        const content = buffer.subarray(newline + 1, newline + 1 + size)
        buffer = buffer.subarray(total)
        const entries = blobs.get(requests[responseIndex]) ?? []
        responseIndex += 1
        for (const entry of entries) {
          throwIfSignalAborted(signal)
          await this.writeMaterializedEntry(worktreeRoot, entry, content, verifiedDirs)
        }
      }
    }
    try {
      for await (const chunk of child.stdout) {
        throwIfSignalAborted(signal)
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
        await processBuffer()
      }
      const { code, exitSignal } = await closed
      if (signal?.aborted) throwIfSignalAborted(signal)
      if (code !== 0) {
        throw new Error(`git cat-file 失败：${safeLogText(stderr.trim() || String(exitSignal ?? ''), '未知错误')}`)
      }
      if (buffer.length > 0 || responseIndex !== requests.length) {
        throw new Error('工作树对象读取不完整')
      }
    } catch (error) {
      try { child.kill() } catch { /* ignore */ }
      await closed.catch(() => {})
      if (signal?.aborted && !isAbortError(error)) throwIfSignalAborted(signal)
      throw error
    } finally {
      if (signal) signal.removeEventListener?.('abort', onAbort)
    }
  }

  async materializeAcpWorktree(worktreeRoot, commit, { signal } = {}) {
    throwIfSignalAborted(signal)
    const listing = await this.runGit(
      ['ls-tree', '-r', '-z', '--full-tree', commit],
      worktreeRoot,
      { maxBuffer: 64 * 1024 * 1024, signal },
    )
    throwIfSignalAborted(signal)
    const verifiedDirs = new Set()
    const blobs = new Map()
    for (const record of listing.split('\0')) {
      if (!record) continue
      const tab = record.indexOf('\t')
      if (tab < 0) throw new Error('工作树树列表格式异常')
      const meta = record.slice(0, tab).split(' ')
      if (meta.length !== 3) throw new Error('工作树树列表格式异常')
      const [mode, type, oid] = meta
      const rel = record.slice(tab + 1)
      materializedPathSegments(rel)
      if (mode === '160000' && type === 'commit') {
        await this.ensureMaterializedDir(worktreeRoot, rel, verifiedDirs)
        continue
      }
      if (type !== 'blob' || (mode !== '100644' && mode !== '100755' && mode !== '120000')) {
        throw new Error('工作树树条目模式无效')
      }
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(oid)) throw new Error('工作树对象标识无效')
      let entries = blobs.get(oid)
      if (!entries) {
        entries = []
        blobs.set(oid, entries)
      }
      entries.push({ rel, mode })
    }
    await this.materializeAcpBlobs(worktreeRoot, blobs, verifiedDirs, { signal })
  }

  async createAcpWorktree(room, turn, member, checkout, { signal } = {}) {
    const identity = this.worktreeIdentity(room, turn, member, checkout)
    throwIfSignalAborted(signal)
    await this.ensureAcpWorktreePool(checkout.checkoutRoot)
    const parent = dirname(identity.path)
    const parentRel = relative(join(checkout.checkoutRoot, WORKTREE_ROOT_REL), parent)
    await this.ensureSafeDir(checkout.checkoutRoot, join(WORKTREE_ROOT_REL, parentRel))
    await this.assertSafeWorktreePath(checkout.checkoutRoot, identity.path, {
      allowMissingLeaf: true,
      requireAbsent: true,
    })
    const base = checkout.head || 'HEAD'
    let branchCreated = false
    let added = false
    try {
      const commit = await this.runGit(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], checkout.checkoutRoot, { signal })
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(commit)) {
        throw new Error('无法解析工作树提交')
      }
      await this.runGit(['branch', '--', identity.branch, commit], checkout.checkoutRoot, { signal })
      branchCreated = true
      await this.runGit(
        ['worktree', 'add', '--no-checkout', '--', identity.path, identity.branch],
        checkout.checkoutRoot,
        { signal },
      )
      added = true
      // Re-verify the checked-out path after git created it: a concurrent
      // replacement by a symlink (TOCTOU) must roll back instead of receiving
      // materialized files.
      await this.assertSafeWorktreePath(checkout.checkoutRoot, identity.path)
      throwIfSignalAborted(signal)
      await this.materializeAcpWorktree(identity.path, commit, { signal })
      await this.runGit(['read-tree', commit], identity.path, { signal })
      return { ...identity, base: commit, checkoutRoot: checkout.checkoutRoot }
    } catch (error) {
      const residual = []
      if (added) {
        try {
          await this.runGit(['worktree', 'remove', '--force', '--', identity.path], checkout.checkoutRoot)
        } catch (cleanupError) {
          residual.push({ kind: 'worktree', path: identity.path, message: safeLogText(cleanupError?.message ?? cleanupError, 'error') })
          this.warn(`ACP worktree rollback failed: ${safeLogText(cleanupError?.message ?? cleanupError, 'error')}`)
        }
      }
      if (branchCreated && !residual.some(item => item.kind === 'worktree')) {
        try {
          await this.runGit(['branch', '-D', '--', identity.branch], checkout.checkoutRoot)
        } catch (cleanupError) {
          residual.push({ kind: 'branch', branch: identity.branch, message: safeLogText(cleanupError?.message ?? cleanupError, 'error') })
          this.warn(`ACP worktree branch rollback failed: ${safeLogText(cleanupError?.message ?? cleanupError, 'error')}`)
        }
      } else if (branchCreated) {
        residual.push({ kind: 'branch', branch: identity.branch, message: '工作树未能清理，分支一并保留' })
      }
      try {
        error.worktree = {
          path: identity.path,
          branch: identity.branch,
          base,
          checkoutRoot: checkout.checkoutRoot,
          residual,
        }
      } catch { /* error object may be frozen; the original error still propagates */ }
      throw error
    }
  }

  async removeAcpWorktree(info, { signal } = {}) {
    // Re-validate immediately before removal so a swapped symlink is refused.
    // The check-to-git window remains a documented Low TOCTOU residual: the
    // worktree path lives in the controlled pool and git itself refuses some
    // non-directory targets.
    throwIfSignalAborted(signal)
    await this.assertSafeWorktreePath(info.checkoutRoot, info.path)
    await this.runGit(['worktree', 'remove', '--force', '--', info.path], info.checkoutRoot, { signal })
  }

  async gitDiffStat(path, base, { timeoutMs = 30000, signal } = {}) {
    if (!path || !base) return ''
    if (signal?.aborted) return ''
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 30000
    const deadline = Date.now() + budget
    const stepTimeout = () => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('diff timeout budget exhausted')
      return remaining
    }
    let tempDir = null
    try {
      const commit = await this.runGit(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], path, { allowFail: true, timeoutMs: stepTimeout(), signal })
      if (!commit || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(commit)) return ''
      const gitDir = await this.resolveGitDir(path, { timeoutMs: stepTimeout(), signal })
      const objectFormat = await this.runGit(['rev-parse', '--show-object-format'], path, { allowFail: true, timeoutMs: stepTimeout(), signal })
      tempDir = await mkdtemp(join(tmpdir(), 'agent-hub-git-diff-'))
      await mkdir(join(tempDir, 'objects', 'info'), { recursive: true, mode: 0o700 })
      await mkdir(join(tempDir, 'refs'), { recursive: true, mode: 0o700 })
      await writeFile(join(tempDir, 'HEAD'), `${commit}\n`, 'utf8')
      const objectFormatConfig = objectFormat === 'sha256'
        ? '\n[extensions]\n\tobjectFormat = sha256\n'
        : ''
      await writeFile(
        join(tempDir, 'config'),
        `[core]\n\trepositoryformatversion = ${objectFormat === 'sha256' ? 1 : 0}\n\tbare = true\n${objectFormatConfig}`,
        'utf8',
      )
      await writeFile(
        join(tempDir, 'objects', 'info', 'alternates'),
        `${join(gitDir, 'objects')}\n`,
        'utf8',
      )
      const env = {
        ...this.gitSafeEnv(),
        GIT_DIR: tempDir,
        GIT_WORK_TREE: path,
        GIT_INDEX_FILE: join(tempDir, 'index'),
        GIT_OPTIONAL_LOCKS: '0',
      }
      const args = this.gitSafeConfigArgs()
      await execFile('git', [...args, 'read-tree', commit], {
        cwd: path, env, maxBuffer: 1024 * 1024, timeout: stepTimeout(), windowsHide: true, ...(signal ? { signal } : {}),
      })
      const result = await execFile(
        'git',
        [...args, 'diff', '--no-ext-diff', '--no-textconv', '--stat', commit, '--'],
        { cwd: path, env, maxBuffer: 1024 * 1024, timeout: stepTimeout(), windowsHide: true, ...(signal ? { signal } : {}) },
      )
      return diffStatText(result.stdout)
    } catch {
      return ''
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async appendParallelSummary(roomId, turnId, execution = null, { signal } = {}) {
    if (signal?.aborted) return
    const snapshot = await this.store.readRoomForRuntime(roomId)
    if (!snapshot || roomFailure(snapshot)) return
    const turn = snapshot.turns?.find(item => item.id === turnId)
    if (!turn) return
    const targetMemberIds = Array.isArray(execution?.targetMemberIds)
      ? execution.targetMemberIds
      : (Array.isArray(turn.targetMemberIds) ? turn.targetMemberIds : [])
    if (targetMemberIds.length === 0) return
    const worktrees = Array.isArray(turn.worktrees) ? turn.worktrees : []
    const worktreesById = new Map(worktrees.map(item => [item.memberId, item]))
    const diffBodies = new Map()
    const diffQueue = targetMemberIds
      .map(memberId => worktreesById.get(memberId))
      .filter(wt => wt && wt.status === 'created' && wt.path && wt.base)
    const diffDeadline = Date.now() + SUMMARY_DIFF_BUDGET_MS
    const runDiffWorker = async () => {
      while (diffQueue.length > 0) {
        if (signal?.aborted) break
        const wt = diffQueue.shift()
        const remaining = diffDeadline - Date.now()
        if (remaining <= 0) break
        try {
          const diff = await this.gitDiffStat(wt.path, wt.base, { timeoutMs: remaining, signal })
          if (diff) diffBodies.set(wt.memberId, diff.replace(/\s+/g, ' '))
        } catch { /* omit unavailable diff stats */ }
      }
    }
    await Promise.all(Array.from(
      { length: Math.min(SUMMARY_DIFF_CONCURRENCY, diffQueue.length) },
      runDiffWorker,
    ))
    const lines = ['并行执行汇总（各成员在独立工作树中执行，不自动合并）：']
    for (const memberId of targetMemberIds) {
      const member = snapshot.room.members.find(item => item.id === memberId)
      const result = execution?.results?.get?.(memberId) ?? null
      // Prefer the persisted name snapshot captured when the turn was created
      // so a member removed or renamed mid-turn still renders with its name.
      const name = turn.memberNames?.[memberId]
        ?? member?.name ?? execution?.memberNames?.get?.(memberId) ?? memberId
      const entries = (snapshot.messages ?? []).filter(message => (
        message.turnId === turnId
        && message.kind === 'member'
        && message.author?.memberId === memberId
      ))
      let outcome
      if (result?.kind === 'aborted-member') outcome = '未完成（成员已移除或断开）'
      else if (result?.kind === 'cancelled') outcome = '未完成（已取消）'
      else if (result?.kind === 'not-executed' || result?.notExecuted) outcome = '未执行'
      else if (result?.kind === 'failed') outcome = '失败'
      else if (result?.kind === 'ok') outcome = '完成'
      else if (!member) outcome = '未完成（成员已移除或断开）'
      else if (member.status === 'error') outcome = '失败'
      else outcome = entries.length > 0 ? '完成' : '未完成'
      const latest = entries[entries.length - 1]
      const excerpt = latest?.text ? `；输出：${latest.text.replace(/\s+/g, ' ').slice(0, 120)}` : ''
      const wt = worktrees.find(item => item.memberId === memberId)
      const errorText = result?.error ?? member?.lastError
      const showError = (outcome === '失败' || outcome === '未执行') && typeof errorText === 'string' && errorText
      let line = `- ${name}：${outcome}${showError ? `（${errorText}）` : ''}${excerpt}`
      if (wt) {
        line += `；分支 ${wt.branch || '—'}；工作树 ${wt.path || '—'}；状态 ${wt.status}`
        if (wt.status === 'created') {
          const diff = diffBodies.get(memberId)
          if (diff) line += `；差异统计：${diff}`
        }
      }
      lines.push(line)
    }
    const leftovers = worktrees.filter(wt => wt.path || wt.branch)
    if (leftovers.length > 0) {
      lines.push('需人工清理的工作树/分支（插件不主动删除）：')
      for (const wt of leftovers) {
        const member = snapshot.room.members.find(item => item.id === wt.memberId)
        const name = turn.memberNames?.[wt.memberId]
          ?? member?.name ?? execution?.memberNames?.get?.(wt.memberId) ?? wt.memberId
        const detail = wt.status === 'cleaned'
          ? `工作树已清理（${wt.path || '—'}），分支 ${wt.branch || '—'} 需人工清理`
          : `工作树 ${wt.path || '—'}（${wt.status}），分支 ${wt.branch || '—'}`
        lines.push(`- ${name}：${detail}`)
      }
    }
    if (signal?.aborted) return
    await this.store.postSystemMessage(roomId, {
      text: lines.join('\n'),
      turnId,
      meta: { agentHub: { kind: 'parallel-summary', turnId } },
    })
  }

  async runTurn(roomId, turn) {
    if (this.closed) return
    const parallel = turn.mode === 'parallel'
    const abortController = new AbortController()
    const entry = {
      roomId,
      turnId: turn.id,
      lockKey: parallel ? null : turn.lockKey,
      parallel,
      lanes: new Map(),
      lanePromises: new Map(),
      cancelled: false,
      abortedMembers: new Set(),
      abortReasons: new Map(),
      targetMemberIds: Array.isArray(turn.targetMemberIds) ? [...turn.targetMemberIds] : [],
      memberNames: new Map(),
      results: new Map(),
      cancelReason: '',
      cancel: (reason) => {
        abortController.abort()
        if (entry.cancelled) {
          // A merged release may carry a newer reason; keep the latest one
          // for the cancelled terminal-state text and logs.
          if (typeof reason === 'string' && reason.length > 0) entry.cancelReason = reason
          return
        }
        entry.cancelled = true
        entry.cancelReason = reason
        for (const lane of entry.lanes.values()) {
          lane.cancel('cancel', reason)
        }
      },
      abortMember: (memberId, reason = '成员已移除或断开') => {
        entry.abortedMembers.add(memberId)
        entry.abortReasons.set(memberId, reason)
        const lane = entry.lanes.get(memberId)
        if (lane) lane.cancel('abort', reason)
      },
    }
    entry.done = new Promise(resolve => { entry.resolveDone = resolve })
    this.running.set(roomId, entry)
    let finalState = 'done'
    let finalError = null
    try {
      const executeMember = async (snapshot, turnNow, member) => {
        const memberId = member.id
        entry.memberNames.set(memberId, member.name)
        if (entry.abortedMembers.has(memberId)) {
          const result = { kind: 'aborted-member', error: entry.abortReasons.get(memberId) ?? '成员已移除或断开' }
          entry.results.set(memberId, result)
          return result
        }
        const begun = await this.store.beginTurn(roomId, turn.id, memberId)
        if (this.closed) return { kind: 'cancelled' }
        if (!begun) {
          const latest = await this.store.readRoomForRuntime(roomId).catch(() => null)
          const latestUnavailable = roomFailure(latest)
          if (latestUnavailable) {
            const result = this.failedResult(latestUnavailable)
            entry.results.set(memberId, result)
            return result
          }
          const latestTurn = latest?.turns?.find(item => item.id === turn.id)
          const latestMember = latest?.room?.members?.find(item => item.id === memberId)
          if (!latest || !isUnfinishedTurn(latestTurn)) {
            const result = { kind: 'cancelled' }
            entry.results.set(memberId, result)
            return result
          }
          // The member was being removed/disconnected, or is no longer part
          // of the turn snapshot. This is an expected abort, not a failed
          // member start.
          if (this.store.isTurnStartBlocked?.(roomId, memberId) || !latestMember
            || (Array.isArray(latestTurn.targetMemberIds) && !latestTurn.targetMemberIds.includes(memberId))) {
            const result = { kind: 'aborted-member', error: '成员已移除或断开' }
            entry.abortedMembers.add(memberId)
            entry.abortReasons.set(memberId, result.error)
            entry.results.set(memberId, result)
            return result
          }
          const result = this.failedResult('无法开始成员轮次')
          try {
            await this.store.finishMemberStep(roomId, {
              turnId: turn.id,
              memberId,
              memberName: member.name,
              ok: false,
              error: result.error,
              entries: null,
              lastSeenSeq: null,
            })
          } catch (error) {
            this.warn(`finish member step failed: ${errorCode(error)}`)
          }
          entry.results.set(memberId, result)
          return result
        }
        this.rememberMember(roomId, snapshot.room, member, turnNow, snapshot.messages)
        const lane = this.createLane(entry, memberId)
        let result
        let stepPromise
        try {
          stepPromise = (async () => {
            try {
              return await this.runMemberStep(snapshot.room, turnNow, member, lane, { parallel: entry.parallel })
            } finally {
              if (entry.lanes.get(memberId) === lane) entry.lanes.delete(memberId)
            }
          })()
          entry.lanePromises.set(memberId, stepPromise)
          result = await stepPromise
        } catch (error) {
          result = this.failedResult(`成员执行失败：${safeLogText(error?.message ?? error, '未知错误')}`)
        } finally {
          if (entry.lanes.get(memberId) === lane) entry.lanes.delete(memberId)
          if (stepPromise && entry.lanePromises.get(memberId) === stepPromise) entry.lanePromises.delete(memberId)
        }
        entry.results.set(memberId, result)
        if (result.kind === 'cancelled' || result.kind === 'aborted-member') return result
        const ok = result.kind === 'ok'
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
        return result
      }
      if (entry.parallel) {
        const snapshot = await this.store.readRoomForRuntime(roomId)
        const unavailable = roomFailure(snapshot)
        const turnNow = snapshot?.turns?.find(item => item.id === turn.id)
        if (unavailable) {
          finalState = 'failed'
          finalError = unavailable
        } else if (snapshot && isUnfinishedTurn(turnNow) && !entry.cancelled && !this.closed) {
          // Fan out over the turn's original target snapshot, not a later
          // membership list. allSettled keeps the room slot held until every
          // lane has actually finished.
          const pending = entry.targetMemberIds.map(async memberId => {
            if (entry.abortedMembers.has(memberId)) {
              const result = { kind: 'aborted-member', error: entry.abortReasons.get(memberId) ?? '成员已移除或断开' }
              entry.results.set(memberId, result)
              return result
            }
            const member = snapshot.room.members.find(item => item.id === memberId)
            if (!member) {
              const result = { kind: 'aborted-member', error: '成员已移除或断开' }
              entry.results.set(memberId, result)
              return result
            }
            return executeMember(snapshot, turnNow, member)
          })
          const settled = await Promise.allSettled(pending)
          const results = settled.map((item, index) => {
            if (item.status === 'fulfilled') return item.value
            const memberId = entry.targetMemberIds[index]
            const result = this.failedResult(`成员执行失败：${safeLogText(item.reason?.message ?? item.reason, '未知错误')}`)
            entry.results.set(memberId, result)
            return result
          })
          for (const result of results) {
            if (result.kind === 'cancelled' || result.kind === 'aborted-member') continue
            if (result.kind !== 'ok') {
              finalState = 'failed'
              if (!finalError) finalError = result.error
            }
          }
          if (results.length > 0 && results.every(result => result.kind === 'aborted-member')) {
            finalState = 'cancelled'
            finalError = results.map(result => result.error).find(Boolean) ?? '成员已移除或断开'
          }
          if (!entry.cancelled && !this.closed) {
            try {
              await this.appendParallelSummary(roomId, turn.id, entry, { signal: abortController.signal })
            } catch (error) {
              this.warn(`parallel summary failed: ${errorCode(error)}`)
            }
          }
        }
      } else {
        const done = new Set()
        while (!entry.cancelled && !this.closed) {
          const snapshot = await this.store.readRoomForRuntime(roomId)
          const turnNow = snapshot?.turns?.find(item => item.id === turn.id)
          if (snapshot && !isUnfinishedTurn(turnNow)) break
          const pendingMemberId = turnNow?.targetMemberIds.find(id => !done.has(id))
          if (snapshot && !pendingMemberId) break
          const unavailable = roomFailure(snapshot)
          if (unavailable) {
            finalState = 'failed'
            if (!finalError) finalError = unavailable
            break
          }
          if (!turnNow) break
          const memberId = pendingMemberId
          done.add(memberId)
          const member = snapshot.room.members.find(item => item.id === memberId)
          if (!member) continue
          if (entry.abortedMembers.has(memberId)) continue
          const result = await executeMember(snapshot, turnNow, member)
          if (result.kind === 'aborted-member') continue
          if (result.kind === 'cancelled') break
          if (result.kind !== 'ok') {
            finalState = 'failed'
            if (!finalError) finalError = result.error
          }
        }
      }
      if (finalState === 'done' && !entry.cancelled) {
        const targets = Array.isArray(turn.targetMemberIds) ? turn.targetMemberIds : []
        if (targets.length > 0 && targets.every(id => entry.abortedMembers.has(id))) {
          finalState = 'cancelled'
          finalError = targets.map(id => entry.abortReasons.get(id)).find(Boolean) ?? '成员已移除或断开'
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
      if (this.running.get(roomId) === entry) this.running.delete(roomId)
      try { entry.resolveDone?.() } catch { /* ignore */ }
      if (!this.closed) {
        const lockKey = turn.lockKey
        const affected = lockKey ? (this.store.roomIdsForLock?.(lockKey) ?? []) : []
        for (const id of affected.length > 0 ? affected : [roomId]) this.scheduleReconcile(id)
      }
    }
  }

  async runAcpParallelMemberStep({ room, turn, member, lane, definition, snapshot }) {
    const memberId = member.id
    const signal = lane.stepEntry.signal
    if (this.closed || lane.stepEntry.cancelled) return { kind: 'cancelled' }
    // A failure before the member can work in its worktree is a preflight
    // failure, not a failed member run.
    if (snapshot?.integrity?.paused) {
      const errorText = 'definitions 完整性未确认，已暂停 ACP 成员启动'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.notExecutedResult(errorText)
    }
    if (!definition || definition.type !== 'acp' || !definition.acp
      || typeof definition.acp.command !== 'string' || definition.acp.command.trim().length === 0) {
      const errorText = 'ACP 成员定义不可用'
      await this.recordMemberError(room.id, memberId, errorText)
      return this.notExecutedResult(errorText)
    }
    let checkout
    let info
    try {
      checkout = await this.resolveCheckout(room.workspacePath, { signal })
      info = await this.createAcpWorktree(room, turn, member, checkout, { signal })
      if (this.closed || lane.stepEntry.cancelled) {
        // close()/cancel can arrive while the worktree is being created: clean
        // it up instead of recording a half-created 'created' entry.
        let status = 'left'
        try {
          await this.removeAcpWorktree(info)
          status = 'cleaned'
        } catch (error) {
          this.warn(`ACP worktree cleanup failed: ${safeLogText(error?.message ?? error, 'error')}`)
        }
        await this.store.setTurnWorktree(room.id, turn.id, {
          memberId,
          runtime: 'acp',
          path: info.path,
          branch: info.branch,
          base: info.base,
          status,
        }).catch(() => {})
        return { kind: 'cancelled' }
      }
      await this.store.setTurnWorktree(room.id, turn.id, {
        memberId,
        runtime: 'acp',
        path: info.path,
        branch: info.branch,
        base: info.base,
        status: 'created',
      })
    } catch (error) {
      if (this.closed || lane.stepEntry.cancelled || isAbortError(error)) {
        const worktree = error?.worktree
        if (worktree) {
          const residual = Array.isArray(worktree?.residual) && worktree.residual.length > 0
          await this.store.setTurnWorktree(room.id, turn.id, {
            memberId,
            runtime: 'acp',
            path: residual ? (worktree?.path ?? '') : '',
            branch: residual ? (worktree?.branch ?? '') : '',
            base: worktree?.base ?? 'HEAD',
            status: residual ? 'left' : 'cleaned',
          }).catch(() => {})
        }
        return { kind: 'cancelled' }
      }
      const errorText = `并行工作树准备失败：${safeLogText(error?.message ?? error, '未知错误')}`
      const worktree = error?.worktree
      const residual = Array.isArray(worktree?.residual) && worktree.residual.length > 0
      if (residual) {
        this.warn(`ACP worktree rollback incomplete: ${worktree.residual
          .map(item => `${item.kind}:${item.path ?? item.branch ?? '—'}`).join(', ')}`)
      }
      await this.store.setTurnWorktree(room.id, turn.id, {
        memberId,
        runtime: 'acp',
        path: residual ? (worktree?.path ?? '') : '',
        branch: residual ? (worktree?.branch ?? '') : '',
        base: worktree?.base ?? 'HEAD',
        status: residual ? 'left' : (worktree ? 'cleaned' : 'failed'),
      }).catch(() => {})
      await this.recordMemberError(room.id, memberId, errorText)
      return this.notExecutedResult(errorText)
    }
    let result
    try {
      result = await this.acp.runMemberStep({
        roomId: room.id,
        turn,
        member,
        entry: lane.stepEntry,
        definition,
        snapshot,
        cwd: info.cwd,
        temporary: true,
      })
    } catch (error) {
      const errorText = `ACP 成员执行失败：${safeLogText(error?.message ?? error, '未知错误')}`
      await this.recordMemberError(room.id, memberId, errorText).catch(() => {})
      result = this.failedResult(errorText)
    }
    if (result.kind === 'ok') return result
    let status = 'left'
    try {
      await this.removeAcpWorktree(info)
      status = 'cleaned'
    } catch (error) {
      this.warn(`ACP worktree cleanup failed: ${safeLogText(error?.message ?? error, 'error')}`)
    }
    await this.store.setTurnWorktree(room.id, turn.id, {
      memberId,
      runtime: 'acp',
      path: info.path,
      branch: info.branch,
      base: info.base,
      status,
    }).catch(() => {})
    return result
  }

  async runMemberStep(room, turn, member, lane, { parallel = false } = {}) {
    const entry = lane.stepEntry
    const memberId = member.id
    const abort = (reason) => ({ kind: 'aborted-member', error: reason })
    const preflightFailure = (errorText) => (
      parallel ? this.notExecutedResult(errorText) : this.failedResult(errorText)
    )
    if (entry.abortedMembers.has(memberId)) return abort('成员已移除或断开')
    if (this.closed || entry.cancelled) return { kind: 'cancelled' }
    const definitions = await this.definitionsSnapshot()
    if (this.closed || entry.cancelled) return { kind: 'cancelled' }
    const definition = Array.isArray(definitions?.raw) && typeof member.definitionId === 'string'
      ? definitions.raw.find(item => item?.id === member.definitionId)
      : undefined
    const hasAcpSession = member.session && (
      typeof member.session.acpSessionId === 'string' || typeof member.session.pid === 'number'
    )
    if (definition?.type === 'acp' || (definition === undefined && hasAcpSession)) {
      const appliedTier = typeof member.permissionTier === 'string' ? member.permissionTier : DEFAULT_PERMISSION_TIER
      await this.store.setMemberRuntime(room.id, memberId, { appliedPreset: appliedTier, appliedApproval: null }).catch(() => {})
      if (parallel) {
        return this.runAcpParallelMemberStep({
          room,
          turn,
          member,
          lane,
          definition,
          snapshot: definitions,
        })
      }
      return this.acp.runMemberStep({
        roomId: room.id,
        turn,
        member,
        entry,
        definition,
        snapshot: definitions,
      })
    }
    if (definition?.type !== 'dsh') {
      const errorText = definitions === null || !Array.isArray(definitions?.raw)
        ? '成员定义快照不可用，无法执行'
        : definition
          ? '成员定义类型不受支持'
          : '成员定义不存在，无法执行'
      await this.recordMemberError(room.id, memberId, errorText)
      return preflightFailure(errorText)
    }
    let parallelService = null
    let parallelCheckout = null
    if (parallel) {
      parallelService = this.worktreeService()
      if (!parallelService) {
        const errorText = '并行执行需要启用 DSH worktree 服务，当前成员未执行'
        await this.store.setTurnWorktree(room.id, turn.id, {
          memberId,
          runtime: 'dsh',
          path: '',
          branch: '',
          base: 'HEAD',
          status: 'failed',
        }).catch(() => {})
        await this.recordMemberError(room.id, memberId, errorText)
        return this.notExecutedResult(errorText)
      }
      try {
        parallelCheckout = await this.resolveCheckout(room.workspacePath, { signal: lane.stepEntry.signal })
      } catch (error) {
        if (this.closed || entry.cancelled || lane.stepEntry.cancelled || isAbortError(error)) {
          return { kind: 'cancelled' }
        }
        const errorText = safeLogText(error?.message ?? error, '无法创建并行工作树')
        await this.store.setTurnWorktree(room.id, turn.id, {
          memberId,
          runtime: 'dsh',
          path: '',
          branch: '',
          base: 'HEAD',
          status: 'failed',
        }).catch(() => {})
        await this.recordMemberError(room.id, memberId, errorText)
        return this.notExecutedResult(errorText)
      }
    }
    let record
    try {
      record = await this.ensureAgent(room.id, room, member)
    } catch (error) {
      if (this.closed || entry.cancelled) return { kind: 'cancelled' }
      const errorText = `无法创建或恢复成员会话：${safeLogText(error, '未知错误')}`
      await this.recordMemberError(room.id, memberId, errorText)
      return preflightFailure(errorText)
    }
    const agent = record.handle?.agent ?? record.agent ?? null
    if (!agent) {
      const errorText = '成员会话不可用'
      await this.recordMemberError(room.id, memberId, errorText)
      return preflightFailure(errorText)
    }
    lane.agent = agent
    if (entry.abortedMembers.has(memberId)) return abort('成员已移除或断开')
    if (entry.cancelled || this.closed) return { kind: 'cancelled' }

    const permission = await this.applyPermission(agent, member)
    if (!permission.ok) {
      const errorText = permission.error ?? '权限档配置错误'
      await this.store.setMemberRuntime(room.id, memberId, { appliedPreset: null, appliedApproval: null, lastError: errorText }).catch(() => {})
      await this.recordMemberError(room.id, memberId, errorText)
      return preflightFailure(errorText)
    }
    if (this.closed || entry.cancelled) return { kind: 'cancelled' }
    await this.store.setMemberRuntime(room.id, memberId, { appliedPreset: permission.name, appliedApproval: permission.approval ?? null }).catch(() => {})
    const modelResult = await this.applyModel(agent, member)
    if (modelResult?.note) {
      await this.writeMemberLogLines(memberId, [`${now()} MODEL ${safeLogText(modelResult.note, '模型选择失败')}`])
    }
    if (this.closed || entry.cancelled) return { kind: 'cancelled' }

    // Refresh the snapshot right before prompting so history includes earlier
    // members of this same turn.
    const latest = await this.store.readRoomForRuntime(room.id)
    if (this.closed || entry.cancelled) return { kind: 'cancelled' }
    const latestUnavailable = roomFailure(latest)
    if (latestUnavailable) {
      await this.recordMemberError(room.id, memberId, latestUnavailable)
      return preflightFailure(latestUnavailable)
    }
    const latestTurn = latest.turns.find(item => item.id === turn.id)
    if (!isUnfinishedTurn(latestTurn)) return { kind: 'cancelled' }
    const latestMember = latest.room.members.find(item => item.id === memberId)
    if (!latestMember) return abort('成员已移除')
    this.rememberMember(room.id, latest.room, latestMember, latestTurn, latest.messages)
    let wt = null
    let wtCreated = false
    let wtOutcome = 'left'
    let workingDirectory = null
    const worktreeGrantDisposers = []
    const disposeWorktreeGrant = () => {
      while (worktreeGrantDisposers.length > 0) {
        const dispose = worktreeGrantDisposers.pop()
        try { dispose() } catch (error) {
          this.warn(`release DSH worktree writable grant failed: ${safeLogText(error?.message ?? error, 'error')}`)
        }
      }
    }
    if (parallel) {
      try {
        if (parallelCheckout.subdir) {
          workingDirectory = this.ctx.get('workingDirectory')
          if (!workingDirectory || typeof workingDirectory.set !== 'function') {
            throw new Error('DSH workingDirectory 服务不可用，无法映射子目录工作树')
          }
          const sandboxPolicy = this.ctx.get('sandboxPolicy')
          if (!sandboxPolicy || typeof sandboxPolicy.registerWritableRoot !== 'function') {
            throw new Error('DSH sandboxPolicy.registerWritableRoot 不可用，无法放行子目录工作树')
          }
          const poolPath = await this.ensureSafeDir(parallelCheckout.checkoutRoot, WORKTREE_ROOT_REL)
          const gitDir = await this.resolveGitDir(parallelCheckout.checkoutRoot)
          const grantRoots = [...new Set([await realpath(poolPath), gitDir])]
          for (const grantRoot of grantRoots) {
            const dispose = sandboxPolicy.registerWritableRoot(agent.session, grantRoot)
            if (typeof dispose !== 'function') {
              throw new Error('DSH sandboxPolicy.registerWritableRoot 未返回释放函数')
            }
            worktreeGrantDisposers.push(dispose)
          }
        }
        const identity = this.worktreeIdentity(room, turn, member, parallelCheckout)
        // Pre-register the expected identity before calling the host so a
        // create() failure can still exit the worktree and persist its
        // path/branch for cleanup.
        wt = {
          ...identity,
          path: identity.path,
          branch: identity.branch,
          base: parallelCheckout.head || 'HEAD',
        }
        wtCreated = false
        const created = await parallelService.create(agent, { name: identity.name })
        wtCreated = true
        const rawCreatedPath = typeof created?.path === 'string' ? created.path.trim() : ''
        // Capture the identity before validation so the catch path can still
        // exit the DSH worktree when a field is malformed.
        wt = {
          ...wt,
          path: rawCreatedPath && isAbsolute(rawCreatedPath)
            ? rawCreatedPath
            : (rawCreatedPath ? resolve(parallelCheckout.checkoutRoot, rawCreatedPath) : identity.path),
          branch: typeof created?.branch === 'string' && created.branch ? created.branch : identity.branch,
          base: typeof created?.baseCommit === 'string'
            && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(created.baseCommit)
            ? created.baseCommit
            : (parallelCheckout.head || 'HEAD'),
        }
        if (!rawCreatedPath) throw new Error('DSH worktree create 未返回有效工作树路径')
        await this.assertSafeWorktreePath(parallelCheckout.checkoutRoot, wt.path)
        wt.cwd = parallelCheckout.subdir ? join(wt.path, parallelCheckout.subdir) : wt.path
        if (parallelCheckout.subdir) {
          await workingDirectory.set(agent, wt.cwd)
        }
        await this.store.setTurnWorktree(room.id, turn.id, {
          memberId,
          runtime: 'dsh',
          path: wt.path,
          branch: wt.branch,
          base: wt.base,
          status: 'created',
        })
      } catch (error) {
        const errorText = `并行工作树准备失败：${safeLogText(error?.message ?? error, '未知错误')}`
        const status = wtCreated ? 'left' : 'failed'
        if (wt) {
          try {
            await parallelService.exit(agent)
          } catch (exitError) {
            this.warn(`DSH worktree exit after setup failure failed: ${safeLogText(exitError?.message ?? exitError, 'error')}`)
          }
          if (parallelCheckout.subdir && workingDirectory) {
            try { await workingDirectory.set(agent, room.workspacePath) } catch { /* ignore */ }
          }
        }
        disposeWorktreeGrant()
        await this.store.setTurnWorktree(room.id, turn.id, {
          memberId,
          runtime: 'dsh',
          path: wt?.path ?? '',
          branch: wt?.branch ?? '',
          base: wt?.base ?? (parallelCheckout.head || 'HEAD'),
          status,
        }).catch(() => {})
        // The catch path already exited/recorded and disposed grants; clear wt
        // so the finally block does not overwrite 'failed' with 'left' after a
        // create() failure that never produced a worktree.
        if (!wtCreated) wt = null
        if (this.closed || entry.cancelled) return { kind: 'cancelled' }
        await this.recordMemberError(room.id, memberId, errorText)
        return wtCreated ? this.failedResult(errorText) : this.notExecutedResult(errorText)
      }
      latestTurn.worktrees = [
        ...(Array.isArray(latestTurn.worktrees) ? latestTurn.worktrees : []),
        { memberId, runtime: 'dsh', path: wt.path, branch: wt.branch, base: wt.base, status: 'created' },
      ]
    }
    try {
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
    if (entry.abortedMembers.has(memberId)) return abort('成员已移除或断开')
    if (entry.cancelled || this.closed) return { kind: 'cancelled' }

    const sessionId = agent.session?.id ?? record.sessionId
    const waiter = this.createWaiter(sessionId, agent, { roomId: room.id, memberId })
    lane.waiter = waiter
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
    lane.waiter = null
    if (entry.abortedMembers.has(memberId)) return abort('成员已移除或断开')
    if (entry.cancelled || this.closed) return { kind: 'cancelled' }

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
      wtOutcome = 'created'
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
    } finally {
      if (wt) {
        try {
          await parallelService.exit(agent)
        } catch (error) {
          this.warn(`DSH worktree exit failed: ${safeLogText(error?.message ?? error, 'error')}`)
        }
        if (parallelCheckout.subdir && workingDirectory) {
          try {
            await workingDirectory.set(agent, room.workspacePath)
          } catch (error) {
            this.warn(`restore workingDirectory failed: ${safeLogText(error?.message ?? error, 'error')}`)
          }
        }
        disposeWorktreeGrant()
        if (wtOutcome !== 'created') {
          await this.store.setTurnWorktree(room.id, turn.id, {
            memberId,
            runtime: 'dsh',
            path: wt.path,
            branch: wt.branch,
            base: wt.base,
            status: 'left',
          }).catch(() => {})
        }
      }
    }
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

  notExecutedResult(error) {
    return {
      kind: 'not-executed',
      error,
      lastSeenSeq: null,
      text: '',
      toolActivity: [],
      entries: null,
      notExecuted: true,
    }
  }

  async recordMemberError(roomId, memberId, error) {
    try {
      await this.store.setMemberRuntime(roomId, memberId, { lastError: error })
    } catch { /* ignore */ }
    await this.writeMemberLog(memberId, error)
  }

  async writeMemberLog(memberId, message) {
    await this.writeMemberLogLines(memberId, [`${now()} ERROR ${safeLogText(message, '成员执行失败')}`])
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
      try {
        // Diagnostic logs are capped at 16KiB; bound the read so a tampered or
        // externally grown file can never be loaded in full.
        prior = (await readTextLimitedMaybe(join(this.config.dataDir, 'logs', fileName), 128 * 1024)) ?? ''
      } catch { /* first failure or oversized file: start fresh */ }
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
      let text = cleanDisplayText(result.text ?? '')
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
