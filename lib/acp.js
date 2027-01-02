/**
 * ACP member runtime for Agent Hub rooms.
 *
 * One long-lived ACP child process + one ACP session per member, started
 * lazily on the member's first turn. All process parameters come from the
 * administrator-managed definition (`acp.command/args/env/permissionArgs`) and
 * the member's stored model/permission tier; nothing here accepts
 * client-supplied commands (Windows `.cmd`/`.bat` shims run through cmd.exe).
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Readable, Transform, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { readProcStat, signalVerifiedProcessGroup, waitForProcessGroupExit } from './proc.js'
import {
  ACP_CONFIG_KEY_RE,
  normalizeAcpConfig,
  roomFailure,
  sanitizeLogLine,
  truncateChars,
} from './util.js'
import { resolveWindowsSpawn } from './win32.js'

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15000
const DEFAULT_CANCEL_GRACE_MS = 5000
const DEFAULT_KILL_GRACE_MS = 2000
const KILL_FALLBACK_MS = 1000
const MAX_PROMPT_TEXT_CHARS = 24000
const MAX_REPLY_TEXT_CHARS = 24000
const MAX_TOOL_ACTIVITY = 20
const MAX_STDERR_LINES = 200
const MAX_STDERR_BUFFER = 16 * 1024
const MAX_ACP_CONFIG_OPTIONS = 64
const MAX_ACP_CONFIG_VALUES = 100
// Guard the SDK's unbounded LineBuffer: one JSON-RPC frame is one stdout line,
// so a runaway ACP child must not be able to grow a single line without limit.
const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024
const AUTH_ERROR_RE = /authentication\s+(?:required|failed|error)|unauthori[sz]ed|not\s+logged|please\s+log\s*in|login\s+required|sign\s+in|认证失败|未登录|请先登录/i

function manualCleanupHint(pid, pgrp) {
  if (process.platform === 'win32') {
    return pgrp ? `taskkill /PID ${pgrp} /T /F` : `taskkill /PID ${pid} /T /F`
  }
  return pgrp ? `kill -TERM -${pgrp}` : `kill -TERM ${pid}`
}

const require = createRequire(import.meta.url)
const HUB_VERSION = (() => {
  try {
    const value = require('../package.json')?.version
    return typeof value === 'string' && value.length > 0 ? value : '0.0.1'
  } catch {
    return '0.0.1'
  }
})()

function now() {
  return new Date().toISOString()
}

const safeText = sanitizeLogLine

function tailUtf8(text, maxBytes) {
  if (typeof text !== 'string' || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const chars = [...text]
  let out = ''
  let bytes = 0
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const char = chars[index]
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    out = char + out
    bytes += size
  }
  return out
}

function limitStdoutLines(source, maxBytes, onOverflow) {
  let lineBytes = 0
  let overflowed = false
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      if (overflowed) return callback()
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      for (let index = 0; index < data.length; index += 1) {
        if (data[index] === 0x0a) {
          lineBytes = 0
          continue
        }
        lineBytes += 1
        if (lineBytes > maxBytes) {
          overflowed = true
          const error = new Error(`ACP stdout line exceeds ${maxBytes} bytes`)
          onOverflow(error)
          callback(error)
          return
        }
      }
      callback(null, data)
    },
  })
  source.on('error', (error) => limiter.destroy(error))
  source.pipe(limiter)
  return limiter
}

function authErrorText(error) {
  const parts = [describeError(error)]
  try {
    if (error && typeof error === 'object' && error.data !== undefined) {
      parts.push(typeof error.data === 'string' ? error.data : JSON.stringify(error.data))
    }
  } catch { /* ignore */ }
  return parts.join(' ')
}

function describeError(error) {
  if (error === undefined || error === null) return '未知错误'
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const details = error.error ?? error
    if (details && typeof details.message === 'string' && details.message.length > 0) return details.message
    if (typeof error.message === 'string' && error.message.length > 0) return error.message
    if (details && typeof details.code === 'string' && details.code.length > 0) return details.code
    if (typeof error.code === 'string' && error.code.length > 0) return error.code
  }
  return '未知错误'
}

function clampAppend(current, piece, max) {
  if (!piece) return current
  return truncateChars(current + piece, max)
}

function configLabel(value, max) {
  if (typeof value !== 'string') return ''
  return truncateChars(sanitizeLogLine(value, '', max), max)
}

function normalizeSelectOptions(raw) {
  const source = Array.isArray(raw) ? raw : []
  const flat = []
  for (const item of source) {
    if (item && typeof item === 'object' && Array.isArray(item.options)) {
      for (const nested of item.options) flat.push(nested)
    } else {
      flat.push(item)
    }
  }
  const options = []
  const seen = new Set()
  for (const item of flat) {
    if (options.length >= MAX_ACP_CONFIG_VALUES) break
    if (!item || typeof item !== 'object') continue
    if (typeof item.value !== 'string' || item.value.length > 256 || seen.has(item.value)) continue
    const name = configLabel(item.name, 100) || item.value
    if (!name) continue
    seen.add(item.value)
    const option = { value: item.value, name }
    const description = configLabel(item.description, 300)
    if (description) option.description = description
    options.push(option)
  }
  return options
}

function normalizeConfigOptions(raw) {
  if (!Array.isArray(raw)) return []
  const options = []
  const seen = new Set()
  for (const item of raw) {
    if (options.length >= MAX_ACP_CONFIG_OPTIONS) break
    if (!item || typeof item !== 'object') continue
    if (typeof item.id !== 'string' || !ACP_CONFIG_KEY_RE.test(item.id) || seen.has(item.id)) continue
    const name = configLabel(item.name, 100)
    if (!name) continue
    const description = configLabel(item.description, 500)
    const category = configLabel(item.category, 64)
    let option
    if (item.type === 'select') {
      if (typeof item.currentValue !== 'string' || item.currentValue.length > 256) continue
      const values = normalizeSelectOptions(item.options)
      if (values.length === 0) continue
      option = { id: item.id, name, type: 'select', currentValue: item.currentValue, options: values }
    } else if (item.type === 'boolean') {
      if (typeof item.currentValue !== 'boolean') continue
      option = { id: item.id, name, type: 'boolean', currentValue: item.currentValue }
    } else {
      continue
    }
    if (description) option.description = description
    if (category) option.category = category
    seen.add(item.id)
    options.push(option)
  }
  return options
}

function memberAcpConfig(raw) {
  try {
    const config = normalizeAcpConfig(raw)
    return config && typeof config === 'object' ? config : {}
  } catch {
    return {}
  }
}

function isUnfinishedTurn(turn) {
  return turn?.state === 'queued' || turn?.state === 'running'
}

class AcpTimeoutError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpTimeoutError'
  }
}

// A start/handshake wait was interrupted by the turn being cancelled or the
// member being removed/disconnected — not a startup failure of the ACP agent.
class AcpCancelledError extends Error {
  constructor(message = 'ACP 启动已取消') {
    super(message)
    this.name = 'AcpCancelledError'
  }
}

class StartFailure extends Error {
  constructor(message, { offline = true } = {}) {
    super(message)
    this.name = 'StartFailure'
    this.offline = offline
  }
}

function failedResult(error, extra = {}) {
  return {
    kind: 'failed',
    error,
    lastSeenSeq: null,
    text: '',
    toolActivity: [],
    entries: null,
    ...extra,
  }
}

function delay(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export class AcpManager {
  /**
   * @param {object} options
   * @param {object} options.runtime HubRuntime (prompt/approval/log helpers)
   * @param {object} options.store HubStore
   * @param {object} options.config HubConfig
   * @param {object} [options.log]
   * @param {Function} options.getDefinitionsSnapshot async () => snapshot | null
   */
  constructor({
    runtime,
    store,
    config,
    log,
    getDefinitionsSnapshot,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
  }) {
    this.runtime = runtime
    this.store = store
    this.config = config
    this.log = log ?? { info() {}, warn() {}, error() {} }
    this.getDefinitionsSnapshot = getDefinitionsSnapshot
    // Accepted: the handshake stages share one total deadline, while
    // the turn timeout (config.turnTimeoutMs) covers only prompt execution
    // after startup; turnTimer does not extend or shorten the handshake budget.
    this.handshakeTimeoutMs = handshakeTimeoutMs
    this.cancelGraceMs = cancelGraceMs
    this.killGraceMs = killGraceMs
    this.records = new Map() // memberId -> record
    this.temporaryRecords = new Set()
    this.closed = false
  }

  warn(message) {
    try { this.log.warn?.(message) } catch { /* ignore */ }
  }

  // ---------- lifecycle ----------

  async close() {
    if (this.closed) return
    this.closed = true
    const records = [...new Set([...this.records.values(), ...this.temporaryRecords])]
    this.records.clear()
    this.temporaryRecords.clear()
    await Promise.all(records.map(record => this.terminateRecord(record, { quiet: true })))
  }

  async releaseMember(memberId, { reason = '成员已移除或断开' } = {}) {
    const records = new Set()
    const record = this.records.get(memberId)
    if (record) records.add(record)
    for (const item of this.temporaryRecords) {
      if (item.memberId === memberId) records.add(item)
    }
    if (records.size === 0) return
    for (const item of records) {
      if (this.records.get(item.memberId) === item) this.records.delete(item.memberId)
      this.temporaryRecords.delete(item)
      item.detaching = true
      if (item.run) {
        this.cancelPendingPermissions(item.run)
        this.cancelRun(item.run, 'abort', reason)
      }
    }
    await Promise.all([...records].map(item => this.terminateRecord(item, { quiet: true, reason })))
  }

  async releaseRoom(roomId, { reason = '房间已删除' } = {}) {
    const records = [...new Set([...this.records.values(), ...this.temporaryRecords])]
      .filter(record => record.roomId === roomId)
    for (const record of records) {
      if (this.records.get(record.memberId) === record) this.records.delete(record.memberId)
      this.temporaryRecords.delete(record)
      record.detaching = true
      if (record.run) {
        this.cancelPendingPermissions(record.run)
        this.cancelRun(record.run, 'abort', reason)
      }
    }
    await Promise.all(records.map(record => this.terminateRecord(record, { quiet: true, reason })))
  }

  /**
   * Startup reconciliation for persisted ACP member processes (design §11.1).
   * Only warns; never kills or signals any process.
   */
  async reconcileStartup() {
    // Accepted: session reconciliation matches only pid + starttime
    // (bootId is persisted/validated for hub.lock, not for sessions) and
    // pid<=1 / own pid are excluded before any warning. Leftover processes are
    // reported for manual cleanup, never killed automatically.
    let snapshot = null
    try { snapshot = await this.getDefinitionsSnapshot?.() } catch { snapshot = null }
    const definitions = Array.isArray(snapshot?.raw) ? snapshot.raw : []
    const roomIds = typeof this.store.roomIds === 'function' ? this.store.roomIds() : []
    for (const roomId of roomIds) {
      let roomSnapshot
      try {
        roomSnapshot = await this.store.readRoomForRuntime(roomId)
      } catch {
        continue
      }
      const members = roomSnapshot?.room?.members
      if (!Array.isArray(members)) continue
      for (const member of members) {
        const session = member?.session
        if (!session || typeof session !== 'object') continue
        const pid = session.pid
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
        const definition = definitions.find(item => item?.id === member.definitionId)
        if (definition?.type === 'dsh') continue
        let stat = null
        try { stat = await readProcStat(pid) } catch { stat = null }
        const startedAt = typeof session.pidStartedAt === 'string' && session.pidStartedAt.length > 0 ? session.pidStartedAt : ''
        let warning
        if (!stat || stat.state === 'Z') {
          warning = `发现陈旧 ACP pid=${pid}（成员 ${member.id} 对应进程已不存在）；不会自动处理`
        } else if (!startedAt) {
          warning = `发现无法核验启动时间的 ACP 进程 pid=${pid}（成员 ${member.id}）；不会自动结束，请人工确认`
        } else if (stat.starttime !== startedAt) {
          warning = `发现陈旧 ACP pid=${pid}（成员 ${member.id} 的启动时间不匹配，可能已被复用）；不会自动处理`
        } else {
          const pgrp = Number.isInteger(session.pgrp) && session.pgrp > 1 ? session.pgrp : null
          const hint = manualCleanupHint(pid, pgrp)
          warning = `发现遗留 ACP 进程 pid=${pid}（成员 ${member.id}）；不会自动结束，请确认后手动清理：${hint}`
        }
        this.warn(warning)
        try {
          if (Array.isArray(this.store.warnings)) this.store.warnings.push(warning)
        } catch { /* ignore */ }
      }
      const tempRecords = Array.isArray(roomSnapshot?.room?.temporaryAcpRecords) ? roomSnapshot.room.temporaryAcpRecords : []
      for (const record of tempRecords) {
        const pid = record?.pid
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
        const recordId = typeof record?.id === 'string' && record.id.length > 0 ? record.id : null
        const dismissed = recordId !== null
          && typeof this.store.isTemporaryAcpRecordDismissed === 'function'
          && this.store.isTemporaryAcpRecordDismissed(recordId)
        let stat = null
        try { stat = await readProcStat(pid) } catch { stat = null }
        const startedAt = typeof record.pidStartedAt === 'string' && record.pidStartedAt.length > 0 ? record.pidStartedAt : ''
        const label = `成员 ${safeText(String(record.memberId || '—')).slice(0, 128)} 的临时 ACP 进程`
        if (!dismissed) {
          let warning
          if (!stat || stat.state === 'Z') {
            warning = `发现陈旧 ACP pid=${pid}（${label}已不存在）；不会自动处理`
          } else if (!startedAt) {
            warning = `发现无法核验启动时间的 ACP 进程 pid=${pid}（${label}）；不会自动结束，请人工确认`
          } else if (stat.starttime !== startedAt) {
            warning = `发现陈旧 ACP pid=${pid}（${label}启动时间不匹配，可能已被复用）；不会自动处理`
          } else {
            const pgrp = Number.isInteger(record.pgrp) && record.pgrp > 1 ? record.pgrp : null
            const hint = manualCleanupHint(pid, pgrp)
            warning = `发现遗留 ACP 临时进程 pid=${pid}（${label}）；不会自动结束，请确认后手动清理：${hint}`
          }
          this.warn(warning)
          if (typeof this.store.persistReconcileWarning === 'function') {
            try {
              await this.store.persistReconcileWarning(warning)
            } catch { /* warning persistence must not break startup */ }
          } else {
            try {
              if (Array.isArray(this.store.warnings)) this.store.warnings.push(warning)
            } catch { /* ignore */ }
          }
        }
        // Startup reconciliation has no live handle for a previous host's
        // temporary process. Keep the warning (manual cleanup remains the
        // operator's call), then clear the persisted tracking record so the
        // same orphan is not reported forever.
        if (recordId !== null && typeof this.store.removeTemporaryAcpRecord === 'function') {
          try {
            await this.store.removeTemporaryAcpRecord(roomId, recordId)
            // A read-only/locked room cannot persist the removal; mark the
            // record dismissed once so the warning is not repeated every start.
            if (!dismissed && (roomSnapshot?.readonly != null || roomSnapshot?.locked === true)
              && typeof this.store.dismissTemporaryAcpRecord === 'function') {
              await this.store.dismissTemporaryAcpRecord(recordId)
            }
          } catch (error) {
            const failure = `临时 ACP record 清理失败 roomId=${roomId}: ${safeText(describeError(error), 'error')}`
            this.warn(failure)
            if (typeof this.store.persistReconcileWarning === 'function') {
              try { await this.store.persistReconcileWarning(failure) } catch { /* ignore */ }
            }
          }
        }
      }
    }
  }

  // ---------- turn execution ----------

  async runMemberStep({ roomId, turn, member, entry, definition, snapshot, cwd: cwdOverride, temporary = false }) {
    const memberId = member.id
    const aborted = (reason = '成员已移除或断开') => ({ kind: 'aborted-member', error: reason })
    if (entry.abortedMembers?.has(memberId)) return aborted()
    if (entry.cancelled) return { kind: 'cancelled' }
    if (snapshot?.integrity?.paused) {
      const error = 'definitions 完整性未确认，已暂停 ACP 成员启动'
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error)
    }
    if (!definition || definition.type !== 'acp' || !definition.acp || typeof definition.acp.command !== 'string' || definition.acp.command.trim().length === 0) {
      const error = 'ACP 成员定义不可用'
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error)
    }

    let latest
    try { latest = await this.store.readRoomForRuntime(roomId) } catch { latest = null }
    const latestFailure = roomFailure(latest)
    if (latestFailure) {
      const error = latestFailure
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error)
    }
    const latestTurn = latest.turns?.find(item => item.id === turn.id)
    if (!isUnfinishedTurn(latestTurn)) return { kind: 'cancelled' }
    const latestMember = latest.room.members.find(item => item.id === memberId)
    if (!latestMember) return aborted('成员已移除')
    const cwd = typeof cwdOverride === 'string' && cwdOverride.length > 0 ? cwdOverride : latest.room.workspacePath
    if (typeof cwd !== 'string' || cwd.length === 0) {
      const error = '成员工作区目录不可用'
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error)
    }

    let handle
    try {
      handle = await this.ensureProcess({ roomId, member: latestMember, definition, cwd, temporary, turnId: turn.id, signal: entry.signal })
    } catch (error) {
      if (entry.abortedMembers?.has(memberId)) return aborted()
      if (entry.cancelled || error instanceof AcpCancelledError) return { kind: 'cancelled' }
      const message = error instanceof StartFailure ? error.message : `ACP 成员启动失败：${safeText(describeError(error))}`
      await this.runtime.recordMemberError(roomId, memberId, message)
      return failedResult(message, temporary ? {} : { offline: error instanceof StartFailure ? error.offline : true, clearSession: true })
    }
    const record = handle.record
    const sessionId = handle.sessionId
    if (entry.abortedMembers?.has(memberId)) {
      await this.cleanupTemporaryHandle(handle, '成员已移除或断开')
      return aborted()
    }
    if (entry.cancelled) {
      await this.cleanupTemporaryHandle(handle, '取消')
      return { kind: 'cancelled' }
    }

    let run = null
    try {
    // Refresh right before prompting so history includes earlier members of
    // this same turn and the same room.
    let fresh
    try { fresh = await this.store.readRoomForRuntime(roomId) } catch { fresh = null }
    const freshFailure = roomFailure(fresh)
    if (freshFailure) {
      const error = freshFailure
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error)
    }
    const freshTurn = fresh.turns?.find(item => item.id === turn.id)
    if (!isUnfinishedTurn(freshTurn)) return { kind: 'cancelled' }
    const freshMember = fresh.room.members.find(item => item.id === memberId)
    if (!freshMember) return aborted('成员已移除')
    this.runtime.rememberMember(roomId, fresh.room, freshMember, freshTurn, fresh.messages)
    const promptText = this.runtime.buildMemberPrompt(fresh, freshMember, freshTurn)
    const lastSeenSeq = typeof fresh.nextSeq === 'number'
      ? fresh.nextSeq - 1
      : (fresh.messages.length ? Math.max(...fresh.messages.map(item => item.seq ?? 0)) : -1)

    if (entry.abortedMembers?.has(memberId)) return aborted()
    if (entry.cancelled) return { kind: 'cancelled' }
    if (!record.alive || !record.ready || !sessionId) {
      const error = 'ACP 成员会话不可用'
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error, record.temporary ? {} : { offline: true, clearSession: true })
    }

    const previousCancelCurrent = entry.cancelCurrent
    let resolveRun
    const promise = new Promise(resolve => { resolveRun = resolve })
    run = {
      roomId,
      memberId,
      member: freshMember,
      turn: freshTurn,
      record,
      sessionId,
      text: '',
      toolActivity: [],
      pendingPermissions: new Set(),
      settled: false,
      resolve: resolveRun,
      cancelRequested: false,
      cancelMode: null,
      cancelReason: '',
      timedOut: false,
      turnTimer: null,
      turnTimerRemainingMs: this.config.turnTimeoutMs,
      turnTimerDeadline: 0,
      turnTimerPaused: 0,
      cancelTimer: null,
      killTimer: null,
      fallbackTimer: null,
      termSent: false,
      lastSeenSeq,
      previousCancelCurrent,
    }
    record.run = run
    const cancelHook = (mode, reason) => this.cancelRun(run, mode, reason)
    cancelHook.__acpRun = run
    entry.cancelCurrent = cancelHook
    this.armTurnTimer(run)

    try {
      const pending = record.conn.agent.request(methods.agent.session.prompt, {
        sessionId: run.sessionId,
        prompt: [{ type: 'text', text: promptText }],
      })
      Promise.resolve(pending).then(
        result => this.onPromptResolved(run, result),
        error => this.onPromptRejected(run, error),
      )
    } catch (error) {
      this.onPromptRejected(run, error)
    }

    const outcome = await promise
    record.run = null
    if (entry.cancelCurrent && entry.cancelCurrent.__acpRun === run) entry.cancelCurrent = previousCancelCurrent
    const result = await this.classifyRunOutcome({ run, outcome, entry, roomId, memberId, freshMember })
    return result
    } finally {
      if (record.run === run) record.run = null
      await this.cleanupTemporaryHandle(handle)
    }
  }

  async classifyRunOutcome({ run, outcome, entry, roomId, memberId, freshMember }) {
    const aborted = () => ({ kind: 'aborted-member', error: '成员已移除或断开' })
    if (entry.abortedMembers?.has(memberId)) return aborted()
    if (entry.cancelled) return { kind: 'cancelled' }
    if (run.timedOut) {
      const error = '成员响应超时'
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error, { timedOut: true })
    }
    if (outcome.kind === 'ok') {
      const text = run.text || ''
      const toolActivity = [...run.toolActivity]
      return {
        kind: 'ok',
        text,
        toolActivity,
        lastSeenSeq: run.lastSeenSeq,
        entries: this.runtime.memberEntries(freshMember, { text, toolActivity }, true),
      }
    }
    if (outcome.kind === 'cancelled') {
      const error = '成员取消了本轮'
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error)
    }
    if (outcome.kind === 'stop') {
      const reason = typeof outcome.stopReason === 'string' ? outcome.stopReason : 'unknown'
      if (reason === 'auth') {
        const hint = typeof run.record?.authHint === 'string' && run.record.authHint.length > 0
          ? safeText(run.record.authHint, '')
          : ''
        if (run.record && !run.record.temporary) {
          run.record.ready = false
          void this.terminateRecord(run.record, { quiet: true, reason: 'ACP 认证失败' }).catch(() => {})
        }
        const error = hint
          ? `ACP 未登录或认证失败，请在终端运行：${hint}`
          : 'ACP 未登录或认证失败，请先完成登录'
        await this.runtime.recordMemberError(roomId, memberId, error)
        return failedResult(error, run.record?.temporary ? { stopReason: 'auth' } : { offline: true, clearSession: true, stopReason: 'auth' })
      }
      const error = reason === 'max_tokens'
        ? '成员达到输出长度上限（max_tokens）'
        : reason === 'max_turn_requests'
          ? '成员达到工具调用次数上限（max_turn_requests）'
          : reason === 'refusal'
            ? '成员拒绝继续本轮（refusal）'
            : `成员执行结束（${safeText(reason, '未知状态')}）`
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error, { stopReason: reason })
    }
    if (outcome.kind === 'gone') {
      const error = 'ACP 进程已退出，成员已离线'
      await this.runtime.recordMemberError(roomId, memberId, error)
      return failedResult(error, run.record?.temporary ? {} : { offline: true, clearSession: true })
    }
    const error = `成员执行失败：${safeText(describeError(outcome.error), '未知错误')}`
    await this.runtime.recordMemberError(roomId, memberId, error)
    return failedResult(error, outcome.offline && !run.record?.temporary ? { offline: true, clearSession: true } : {})
  }

  // ---------- process management ----------

  buildArgs(definition, member) {
    const acp = definition.acp
    const args = []
    if (Array.isArray(acp.args)) {
      for (const value of acp.args) if (typeof value === 'string') args.push(value)
    }
    if (member?.model?.id) {
      const model = Array.isArray(definition.models)
        ? definition.models.find(item => item?.id === member.model.id)
        : null
      if (model && Array.isArray(model.args)) {
        for (const value of model.args) if (typeof value === 'string') args.push(value)
      } else if (!model) {
        this.log.warn?.(
          `ACP member model "${member.model.id}" is not declared by definition "${definition.id}"; launching without model arguments`,
        )
      }
    }
    if (member?.permissionTier === 'full' && Array.isArray(acp.permissionArgs?.full)) {
      for (const value of acp.permissionArgs.full) if (typeof value === 'string') args.push(value)
    }
    return args
  }

  fingerprintOf(definition, args, env, member = null) {
    const envEntries = Object.entries(env && typeof env === 'object' ? env : {})
      .filter(([key, value]) => typeof key === 'string' && typeof value === 'string')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const configEntries = Object.entries(member?.acpConfig && typeof member.acpConfig === 'object' ? member.acpConfig : {})
      .filter(([key, value]) => typeof key === 'string' && (typeof value === 'string' || typeof value === 'boolean'))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return JSON.stringify([definition.id, definition.acp.command, args, envEntries, configEntries])
  }

  async applySessionConfig(record, sessionId, rawConfig, signal = null) {
    const config = memberAcpConfig(rawConfig)
    const ids = Object.keys(config)
    if (ids.length === 0) return
    const options = record.configOptionsBySession.get(sessionId) ?? []
    for (const configId of ids) {
      const option = options.find(item => item.id === configId)
      if (!option) {
        throw new StartFailure(`ACP 会话不支持配置项「${configId}」`)
      }
      const value = config[configId]
      if (option.type === 'select') {
        if (typeof value !== 'string' || !option.options.some(item => item.value === value)) {
          throw new StartFailure(`ACP 配置项「${configId}」的取值无效`)
        }
      } else if (option.type === 'boolean') {
        if (typeof value !== 'boolean') {
          throw new StartFailure(`ACP 配置项「${configId}」需要布尔值`)
        }
      } else {
        throw new StartFailure(`ACP 配置项「${configId}」类型不受支持`)
      }
      const params = { sessionId, configId, value }
      if (option.type === 'boolean') params.type = 'boolean'
      const updated = await this.raceAbort(
        this.requestWithTimeout(record, methods.agent.session.setConfigOption, params, this.handshakeTimeoutMs),
        signal,
      )
      if (Array.isArray(updated?.configOptions)) {
        record.configOptionsBySession.set(sessionId, normalizeConfigOptions(updated.configOptions))
      }
    }
  }

  async probeConfigOptions({ definition, cwd, signal = null }) {
    this.throwIfCancelled(signal)
    if (!definition || definition.type !== 'acp' || !definition.acp || typeof definition.acp.command !== 'string') {
      throw new StartFailure('ACP 定义不可用')
    }
    const member = { id: `acp-probe-${randomUUID()}` }
    const args = this.buildArgs(definition, null)
    const env = { ...(definition.acp.env && typeof definition.acp.env === 'object' ? definition.acp.env : {}) }
    const fingerprint = this.fingerprintOf(definition, args, env, null)
    const record = await this.startRecord({
      roomId: null,
      member,
      definition,
      cwd,
      args,
      env,
      fingerprint,
      temporary: true,
      ephemeral: true,
      turnId: null,
      signal,
    })
    try {
      return record.configOptionsBySession.get(record.acpSessionId) ?? []
    } finally {
      await this.terminateRecord(record, { quiet: true, reason: 'ACP 配置探测结束' }).catch(() => {})
    }
  }

  async ensureProcess({ roomId, member, definition, cwd, temporary = false, turnId = null, signal = null }) {
    this.throwIfCancelled(signal)
    const args = this.buildArgs(definition, member)
    const env = { ...(definition.acp.env && typeof definition.acp.env === 'object' ? definition.acp.env : {}) }
    const fingerprint = this.fingerprintOf(definition, args, env, member)
    const existing = this.records.get(member.id)
    if (existing) {
      if (temporary) {
        if (
          existing.alive
          && existing.ready
          && existing.fingerprint === fingerprint
          && existing.roomId === roomId
          && !existing.multiSessionUnsupported
          && !existing.run
        ) {
          try {
            const sessionId = await this.createSessionOnRecord(existing, cwd, signal, member)
            return { record: existing, sessionId, temporary: true, sharedProcess: true }
          } catch (error) {
            if (error instanceof AcpCancelledError) throw error
            existing.multiSessionUnsupported = true
            this.warn(`ACP 同进程多 session 不可用，改用独立临时进程：${safeText(describeError(error), 'error')}`)
          }
        }
        const record = await this.startRecord({ roomId, member, definition, cwd, args, env, fingerprint, temporary: true, turnId, signal })
        return { record, sessionId: record.acpSessionId, temporary: true, sharedProcess: false }
      }
      if (
        existing.alive
        && existing.ready
        && existing.acpSessionId
        && existing.fingerprint === fingerprint
        && existing.cwd === cwd
        && existing.roomId === roomId
      ) {
        const saved = member.session
        if (!saved || saved.acpSessionId !== existing.acpSessionId || saved.pid !== existing.pid) {
          await this.persistSession(roomId, existing, existing.acpSessionId)
        }
        return { record: existing, sessionId: existing.acpSessionId, temporary: false, sharedProcess: false }
      }
      await this.terminateRecord(existing, { quiet: true })
      if (this.records.get(member.id) === existing) this.records.delete(member.id)
    }
    const record = await this.startRecord({ roomId, member, definition, cwd, args, env, fingerprint, temporary, turnId, signal })
    return { record, sessionId: record.acpSessionId, temporary, sharedProcess: false }
  }

  async createSessionOnRecord(record, cwd, signal = null, member = null) {
    const created = await this.raceAbort(this.requestWithTimeout(record, methods.agent.session.new, {
      cwd,
      mcpServers: [],
    }, this.handshakeTimeoutMs), signal)
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('ACP session/new 未返回 sessionId')
    }
    record.sessions.add(sessionId)
    record.temporarySessions.add(sessionId)
    record.configOptionsBySession.set(sessionId, normalizeConfigOptions(created?.configOptions))
    try {
      await this.applySessionConfig(record, sessionId, member?.acpConfig, signal)
    } catch (error) {
      record.sessions.delete(sessionId)
      record.temporarySessions.delete(sessionId)
      record.configOptionsBySession.delete(sessionId)
      try {
        await this.raceAbort(this.requestWithTimeout(record, methods.agent.session.close, { sessionId }, this.handshakeTimeoutMs), signal)
      } catch { /* best-effort cleanup of a session that failed configuration */ }
      throw error
    }
    return sessionId
  }

  async closeTemporarySession(record, sessionId) {
    if (!record || !sessionId) return
    try {
      await this.withTimeout(
        record.conn.agent.request(methods.agent.session.close, { sessionId }),
        this.handshakeTimeoutMs,
        'ACP 临时会话关闭超时',
      )
    } catch { /* agent may not support session/close */ }
    record.sessions.delete(sessionId)
    record.temporarySessions.delete(sessionId)
  }

  async cleanupTemporaryHandle(handle, reason = '临时 ACP 会话结束') {
    if (!handle?.temporary) return
    if (handle.sharedProcess) {
      await this.closeTemporarySession(handle.record, handle.sessionId)
    } else {
      try { await this.terminateRecord(handle.record, { quiet: true, reason }) } catch { /* ignore */ }
    }
  }

  async trackTemporaryRecord(record) {
    if (!record?.temporary || record.ephemeral || record.trackingId || typeof this.store?.addTemporaryAcpRecord !== 'function') return
    try {
      const id = await this.store.addTemporaryAcpRecord(record.roomId, {
        memberId: record.memberId,
        turnId: record.turnId || undefined,
        pid: record.pid,
        pgrp: record.pgrp,
        pidStartedAt: record.pidStartedAt || undefined,
        acpSessionId: record.acpSessionId || undefined,
      })
      if (typeof id === 'string' && id.length > 0) record.trackingId = id
    } catch (error) {
      this.warn(`ACP 临时进程登记失败：${safeText(describeError(error), 'error')}`)
    }
  }

  async updateTemporaryRecord(record) {
    if (!record?.temporary || !record.trackingId || typeof this.store?.updateTemporaryAcpRecord !== 'function') return
    try {
      await this.store.updateTemporaryAcpRecord(record.roomId, record.trackingId, {
        acpSessionId: record.acpSessionId || undefined,
        pidStartedAt: record.pidStartedAt || undefined,
      })
    } catch (error) {
      this.warn(`ACP 临时进程更新失败：${safeText(describeError(error), 'error')}`)
    }
  }

  async untrackTemporaryRecord(record) {
    if (!record?.temporary) return
    if (record.untrackPromise) return record.untrackPromise
    if (!record.trackingId || typeof this.store?.removeTemporaryAcpRecord !== 'function') return
    const id = record.trackingId
    let tracked
    tracked = (async () => {
      try {
        await this.store.removeTemporaryAcpRecord(record.roomId, id)
      } catch { /* room may have been deleted */ }
      finally {
        if (record.trackingId === id) record.trackingId = null
        if (record.untrackPromise === tracked) record.untrackPromise = null
      }
    })()
    record.untrackPromise = tracked
    return tracked
  }

  async startRecord({ roomId, member, definition, cwd, args, env, fingerprint, temporary = false, ephemeral = false, turnId = null, signal = null }) {
    this.throwIfCancelled(signal)
    let child
    try {
      const mergedEnv = { ...process.env, ...env }
      const spawnPlan = process.platform === 'win32'
        ? await this.raceAbort(resolveWindowsSpawn(definition.acp.command, args, { env: mergedEnv, cwd }), signal)
        : { file: definition.acp.command, args, options: {} }
      this.throwIfCancelled(signal)
      child = spawn(spawnPlan.file, spawnPlan.args, {
        cwd,
        env: mergedEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: false,
        ...spawnPlan.options,
      })
    } catch (error) {
      if (error instanceof AcpCancelledError) throw error
      throw new StartFailure(`ACP 命令无法启动（${error?.code ?? 'error'}）`)
    }
    const record = {
      temporary,
      ephemeral,
      roomId,
      memberId: member.id,
      turnId,
      definitionId: definition.id,
      command: definition.acp.command,
      args,
      cwd,
      fingerprint,
      authHint: typeof definition?.acp?.authHint === 'string' ? definition.acp.authHint : '',
      child,
      conn: null,
      pid: child.pid ?? null,
      pgrp: child.pid ?? null,
      pidStartedAt: null,
      acpSessionId: null,
      configOptionsBySession: new Map(),
      sessions: new Set(),
      temporarySessions: new Set(),
      ready: false,
      alive: true,
      exited: false,
      detaching: false,
      quiet: false,
      goneHandled: false,
      run: null,
      stderrDecoder: new StringDecoder('utf8'),
      stderrDecoderEnded: false,
      stderrBuffer: '',
      pendingLogLines: [],
      cleanupPromise: null,
      statPromise: null,
      exitPromise: null,
      exitResolve: null,
      spawnError: null,
      trackingId: null,
    }
    record.exitPromise = new Promise(resolve => { record.exitResolve = resolve })
    record.statPromise = record.pid && record.pid > 1
      ? readProcStat(record.pid).then(value => value?.starttime ?? null).catch(() => null)
      : Promise.resolve(null)
    if (!temporary) this.records.set(member.id, record)
    else this.temporaryRecords.add(record)

    let spawnSettle
    const spawnPromise = new Promise((resolve, reject) => { spawnSettle = { resolve, reject } })
    child.on('spawn', () => spawnSettle.resolve())
    child.on('error', (error) => {
      record.spawnError = error
      spawnSettle.reject(error)
      this.handleGone(record, { reason: '进程错误', error })
    })
    child.on('exit', (code, signal) => {
      record.exited = true
      record.exitResolve?.()
      void this.cleanupGroup(record).then(() => this.flushStderr(record, false))
      this.handleGone(record, { reason: '进程已退出', code, signal })
    })
    child.on('close', () => {
      record.exited = true
      record.exitResolve?.()
      this.flushStderr(record, true)
    })
    child.stderr?.on('data', (chunk) => {
      if (!this.closed) this.appendStderr(record, chunk)
    })

    const handshakeDeadline = Date.now() + this.handshakeTimeoutMs
    const remainingHandshakeMs = (stage) => {
      const remaining = handshakeDeadline - Date.now()
      if (remaining <= 0) throw new AcpTimeoutError(`ACP 启动握手超时（${stage}）`)
      return remaining
    }
    try {
      await this.raceAbort(this.withTimeout(spawnPromise, remainingHandshakeMs('spawn'), 'ACP 进程启动超时'), signal)
      record.pidStartedAt = await this.raceAbort(record.statPromise, signal)
      if (temporary && !ephemeral) await this.raceAbort(this.trackTemporaryRecord(record), signal)
      if (this.closed) throw new StartFailure('ACP 运行时已关闭', { offline: false })
      // Record the pid early so a host crash during the handshake is still
      // visible to startup reconciliation.
      await this.raceAbort(this.persistSession(roomId, record, null), signal)

      const app = client({ name: 'dsh-agent-hub' })
        .onRequest(methods.client.session.requestPermission, ({ params }) => this.handlePermission(record, params))
        .onNotification(methods.client.session.update, ({ params }) => { this.handleUpdate(record, params) })
      const stdoutLimiter = limitStdoutLines(child.stdout, MAX_STDOUT_LINE_BYTES, (error) => {
        this.warn(`ACP 输出单行超过 ${MAX_STDOUT_LINE_BYTES} 字节上限，已断开该成员：${safeText(describeError(error), 'error')}`)
        void this.terminateRecord(record).catch(() => {})
      })
      const stream = ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(stdoutLimiter),
      )
      const conn = app.connect(stream)
      record.conn = conn
      Promise.resolve(conn.closed).then(
        () => this.handleGone(record, { reason: '连接已关闭' }),
        () => this.handleGone(record, { reason: '连接已关闭' }),
      )

      await this.raceAbort(this.requestWithTimeout(record, methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'dsh-agent-hub', version: HUB_VERSION },
      }, remainingHandshakeMs('initialize')), signal)
      const created = await this.raceAbort(this.requestWithTimeout(record, methods.agent.session.new, {
        cwd,
        mcpServers: [],
      }, remainingHandshakeMs('session.new')), signal)
      const sessionId = created?.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new StartFailure('ACP 会话创建失败（未返回 sessionId）')
      }
      record.acpSessionId = sessionId
      record.sessions.add(sessionId)
      record.configOptionsBySession.set(sessionId, normalizeConfigOptions(created?.configOptions))
      await this.raceAbort(this.applySessionConfig(record, sessionId, member?.acpConfig, signal), signal)
      record.ready = true
      if (temporary && !ephemeral) await this.raceAbort(this.updateTemporaryRecord(record), signal)
      await this.raceAbort(this.persistSession(roomId, record, sessionId), signal)
      return record
    } catch (error) {
      await this.untrackTemporaryRecord(record)
      if (this.records.get(member.id) === record) this.records.delete(member.id)
      this.temporaryRecords.delete(record)
      record.detaching = true
      record.quiet = true
      if (error instanceof AcpCancelledError) {
        // The early persistSession(null) above already wrote this (now dead)
        // pid into the member record; clear it so the room stays offline/idle.
        if (!temporary) {
          try { await this.store.setMemberRuntime(roomId, member.id, { session: null }) } catch { /* member/room may have been removed concurrently */ }
        }
        // Do not hold the turn (and its workspace lock) on the verified
        // process-tree teardown, which can take seconds on Windows. The
        // record is already untracked, so a follow-up start launches a fresh
        // process while this one is reaped in the background.
        void this.terminateRecord(record, { quiet: true })
          .then(() => this.flushStderr(record, false))
          .catch(() => { /* best-effort teardown of a cancelled start */ })
        throw error
      }
      await this.terminateRecord(record, { quiet: true })
      await this.flushStderr(record, false)
      if (error instanceof StartFailure) throw error
      const failure = this.startFailure(error, definition)
      throw failure
    }
  }

  startFailure(error, definition) {
    if (error instanceof StartFailure) return error
    if (error instanceof AcpTimeoutError) {
      return new StartFailure(`ACP 启动握手超时（${Math.round(this.handshakeTimeoutMs / 1000)}s）`)
    }
    const raw = describeError(error)
    if (AUTH_ERROR_RE.test(authErrorText(error))) {
      const hint = typeof definition?.acp?.authHint === 'string' && definition.acp.authHint.length > 0
        ? safeText(definition.acp.authHint, '')
        : ''
      return new StartFailure(hint
        ? `ACP 未登录或认证失败，请在终端运行：${hint}`
        : 'ACP 未登录或认证失败，请先完成登录')
    }
    return new StartFailure(`ACP 启动失败：${safeText(raw, '未知错误')}`)
  }

  async requestWithTimeout(record, method, params, timeoutMs = this.handshakeTimeoutMs) {
    return this.withTimeout(record.conn.agent.request(method, params), timeoutMs, `ACP 请求超时（${method}）`)
  }

  async withTimeout(promise, ms, message) {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AcpTimeoutError(message)), ms)
      timer.unref?.()
    })
    try {
      return await Promise.race([Promise.resolve(promise), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  throwIfCancelled(signal) {
    if (signal?.aborted) throw new AcpCancelledError()
  }

  // Wait for `promise` but reject as soon as the lane's abort signal fires,
  // so cancelling a turn during a slow ACP handshake releases the workspace
  // lock immediately instead of waiting for the 15s handshake timeout.
  async raceAbort(promise, signal) {
    if (!signal) return await promise
    this.throwIfCancelled(signal)
    let onAbort
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new AcpCancelledError())
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([Promise.resolve(promise), aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  async persistSession(roomId, record, acpSessionId) {
    if (record?.temporary || record?.ephemeral) return
    const session = {
      pid: record.pid,
      ...(record.pidStartedAt ? { pidStartedAt: record.pidStartedAt } : {}),
      ...(Number.isInteger(record.pgrp) ? { pgrp: record.pgrp } : {}),
      ...(acpSessionId ? { acpSessionId } : {}),
    }
    try {
      await this.store.setMemberRuntime(roomId, record.memberId, { session })
    } catch { /* member/room may have been removed concurrently */ }
  }

  appendStderr(record, chunk) {
    const text = typeof chunk === 'string'
      ? chunk
      : chunk && typeof record.stderrDecoder?.write === 'function'
        ? record.stderrDecoder.write(chunk)
        : String(chunk ?? '')
    record.stderrBuffer += text
    record.stderrBuffer = tailUtf8(record.stderrBuffer, MAX_STDERR_BUFFER)
    const parts = record.stderrBuffer.split(/\r?\n/)
    record.stderrBuffer = parts.pop() ?? ''
    for (const line of parts) this.pushStderrLine(record, line)
    this.flushStderr(record, false)
  }

  pushStderrLine(record, line) {
    const cleaned = safeText(typeof line === 'string' ? line : String(line ?? ''), '')
    if (!cleaned) return
    record.pendingLogLines.push(`${now()} STDERR ${cleaned}`)
    if (record.pendingLogLines.length > MAX_STDERR_LINES) {
      record.pendingLogLines.splice(0, record.pendingLogLines.length - MAX_STDERR_LINES)
    }
  }

  flushStderr(record, final) {
    if (record?.ephemeral) return
    if (final && !record.stderrDecoderEnded && typeof record.stderrDecoder?.end === 'function') {
      record.stderrDecoderEnded = true
      const tail = record.stderrDecoder.end()
      if (tail) record.stderrBuffer = tailUtf8(record.stderrBuffer + tail, MAX_STDERR_BUFFER)
    }
    if (final && record.stderrBuffer) {
      const tail = record.stderrBuffer
      record.stderrBuffer = ''
      this.pushStderrLine(record, tail)
    }
    if (record.pendingLogLines.length === 0) return
    const lines = record.pendingLogLines.splice(0)
    void this.runtime.writeMemberLogLines?.(record.memberId, lines)
  }

  cleanupGroup(record) {
    if (record.cleanupPromise) return record.cleanupPromise
    if (!record.pgrp || record.pgrp <= 1) return Promise.resolve()
    record.cleanupPromise = (async () => {
      // Exit may be observed before readProcStat resolves; wait for the shared
      // stat promise instead of caching an empty cleanup result.
      // Only a starttime recorded from our own spawn may identify the group;
      // re-reading a still-running leader with no recorded identity would let
      // a reused process group attest for itself.
      const starttime = record.pidStartedAt ?? (record.statPromise ? await record.statPromise : null)
      if (!starttime) {
        this.warn(`ACP 进程组清理跳过：无法核验进程组身份（pgrp=${record.pgrp}）`)
        return
      }
      const signalled = await signalVerifiedProcessGroup(record.pgrp, 'SIGKILL', {
        expectedStarttime: starttime,
        minStarttime: starttime,
      })
      if (signalled.state === 'empty') return
      if (signalled.state === 'unverified') {
        // Refuse to signal an unverified group; individual pids are not killed
        // on a guess.
        this.warn(`ACP 进程组清理未执行：进程组身份校验失败（pgrp=${record.pgrp}）`)
        return
      }
      const drained = await waitForProcessGroupExit(record.pgrp, {
        minStarttime: starttime,
        timeoutMs: 1000,
        members: signalled.members,
      })
      if (!drained) this.warn(`ACP 进程组仍有残留进程（pgrp=${record.pgrp}），已记录待人工处理`)
    })().catch(() => {})
    return record.cleanupPromise
  }

  async terminateRecord(record, { quiet = false, reason = 'ACP 进程已终止' } = {}) {
    if (!record) return
    if (quiet) record.quiet = true
    const child = record.child
    if (!child || record.exited || record.goneHandled || child.exitCode !== null || child.signalCode !== null) {
      await this.untrackTemporaryRecord(record)
      await this.cleanupGroup(record)
      return
    }
    if (!(await this.signalRecordGroup(record, 'SIGTERM'))) {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }
    let exited = await Promise.race([record.exitPromise.then(() => true), delay(this.killGraceMs).then(() => false)])
    if (!exited) {
      if (!(await this.signalRecordGroup(record, 'SIGKILL'))) {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }
      await Promise.race([record.exitPromise, delay(KILL_FALLBACK_MS)])
    }
    await this.cleanupGroup(record)
    this.handleGone(record, { reason })
    await this.untrackTemporaryRecord(record)
  }

  async signalRecordGroup(record, signal) {
    if (!record || !Number.isInteger(record.pgrp) || record.pgrp <= 1) return false
    const expected = record.pidStartedAt ?? (record.statPromise ? await record.statPromise : null)
    if (!expected) return false
    const signalled = await signalVerifiedProcessGroup(record.pgrp, signal, {
      expectedStarttime: expected,
      minStarttime: expected,
    })
    return signalled.state === 'signalled'
  }

  handleGone(record, info = {}) {
    if (!record || record.goneHandled) return
    record.goneHandled = true
    record.alive = false
    record.ready = false
    if (this.records.get(record.memberId) === record) this.records.delete(record.memberId)
    this.temporaryRecords.delete(record)
    void this.untrackTemporaryRecord(record)
    const run = record.run
    if (run && !run.settled) {
      this.cancelPendingPermissions(run)
      this.settleRun(run, { kind: 'gone', info })
    }
    void this.cleanupGroup(record)
    if (!record.temporary && !record.ephemeral && !record.quiet && !record.detaching && !this.closed && !run) {
      const error = 'ACP 进程已退出，成员已离线'
      void Promise.resolve(this.runtime.recordMemberError?.(record.roomId, record.memberId, error)).catch(() => {})
      void this.store.setMemberRuntime(record.roomId, record.memberId, {
        status: 'offline',
        lastError: error,
        session: null,
      }).catch(() => {})
    }
  }

  // ---------- run cancellation ----------

  cancelRun(run, mode, reason) {
    if (!run || run.settled || run.cancelRequested) return
    run.cancelRequested = true
    run.cancelMode = mode
    run.cancelReason = reason
    if (mode === 'timeout') run.timedOut = true
    this.cancelPendingPermissions(run)
    const record = run.record
    try {
      const pending = record?.conn?.agent?.notify(methods.agent.session.cancel, { sessionId: run.sessionId })
      Promise.resolve(pending).catch(() => {})
    } catch { /* connection already closed */ }
    run.cancelTimer = setTimeout(() => { void this.forceKillRun(run) }, this.cancelGraceMs)
    run.cancelTimer.unref?.()
  }

  async forceKillRun(run) {
    if (!run || run.settled || run.termSent) return
    const record = run.record
    if (!run.termSent) {
      run.termSent = true
      const child = record?.child
      if (!record || record.exited || !child || child.exitCode !== null || child.signalCode !== null) {
        // The process is already gone; settle shortly if the prompt promise
        // has not rejected yet.
        run.killTimer = setTimeout(() => this.forceSettleRun(run), KILL_FALLBACK_MS)
        run.killTimer.unref?.()
        return
      }
      if (!(await this.signalRecordGroup(record, 'SIGTERM'))) {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
      }
      if (run.settled) return
      run.killTimer = setTimeout(() => {
        if (run.settled) return
        void (async () => {
          if (!(await this.signalRecordGroup(record, 'SIGKILL'))) {
            try { child.kill('SIGKILL') } catch { /* ignore */ }
          }
          void this.cleanupGroup(record)
          run.fallbackTimer = setTimeout(() => this.forceSettleRun(run), KILL_FALLBACK_MS)
          run.fallbackTimer.unref?.()
        })().catch(() => {})
      }, this.killGraceMs)
      run.killTimer.unref?.()
    }
  }

  forceSettleRun(run) {
    if (run.settled) return
    this.settleRun(run, {
      kind: run.cancelMode === 'timeout' ? 'stop' : 'cancelled',
      stopReason: run.cancelMode === 'timeout' ? 'timeout' : 'cancelled',
      timedOut: run.timedOut,
      forced: true,
    })
  }

  // Approval waits must not consume the prompt execution timeout budget:
  // pauseTurnTimer/resumeTurnTimer stop the timer and re-arm it with the
  // remaining budget after all concurrent approvals resolve.
  armTurnTimer(run) {
    if (!run || run.settled || run.cancelRequested || run.turnTimer) return
    const remaining = Math.max(0, run.turnTimerRemainingMs)
    run.turnTimerDeadline = Date.now() + remaining
    run.turnTimer = setTimeout(() => {
      this.cancelRun(run, 'timeout', '成员响应超时')
    }, remaining)
    run.turnTimer.unref?.()
  }

  pauseTurnTimer(run) {
    if (!run || run.settled || run.cancelRequested) return
    if (run.turnTimerPaused === 0) {
      if (run.turnTimer) {
        clearTimeout(run.turnTimer)
        run.turnTimer = null
      }
      run.turnTimerRemainingMs = Math.max(0, (run.turnTimerDeadline || Date.now()) - Date.now())
    }
    run.turnTimerPaused += 1
  }

  resumeTurnTimer(run) {
    if (!run || run.turnTimerPaused === 0) return
    run.turnTimerPaused -= 1
    if (run.turnTimerPaused > 0 || run.settled || run.cancelRequested || run.turnTimer) return
    this.armTurnTimer(run)
  }

  settleRun(run, outcome) {
    if (!run || run.settled) return
    run.settled = true
    clearTimeout(run.turnTimer)
    clearTimeout(run.cancelTimer)
    clearTimeout(run.killTimer)
    clearTimeout(run.fallbackTimer)
    this.cancelPendingPermissions(run)
    if (run.record?.run === run) run.record.run = null
    try { run.resolve(outcome) } catch { /* ignore */ }
  }

  onPromptResolved(run, result) {
    if (!run || run.settled) return
    const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'unknown'
    if (stopReason === 'end_turn') {
      this.settleRun(run, { kind: 'ok', stopReason })
    } else if (stopReason === 'cancelled') {
      this.settleRun(run, { kind: 'cancelled', stopReason })
    } else {
      this.settleRun(run, { kind: 'stop', stopReason })
    }
  }

  onPromptRejected(run, error) {
    if (!run || run.settled) return
    const record = run.record
    const gone = !record || !record.alive || (!record.temporary && this.records.get(run.memberId) !== record)
    if (gone) {
      this.settleRun(run, { kind: 'gone', error })
      return
    }
    const raw = describeError(error)
    if (AUTH_ERROR_RE.test(authErrorText(error))) {
      this.settleRun(run, { kind: 'stop', stopReason: 'auth' })
      return
    }
    this.settleRun(run, { kind: 'error', error, offline: false })
  }

  // ---------- session updates ----------

  handleUpdate(record, params) {
    if (!record || !record.alive || !params || typeof params !== 'object') return
    const update = params.update
    if (!update || typeof update !== 'object') return
    const kind = update.sessionUpdate
    if (kind === 'config_option_update') {
      const sessionId = params.sessionId
      if (typeof sessionId === 'string' && record.sessions?.has(sessionId)) {
        record.configOptionsBySession.set(sessionId, normalizeConfigOptions(update.configOptions))
      }
      return
    }
    const run = record.run
    if (!run || run.settled || run.sessionId !== params.sessionId) return
    if (kind === 'agent_message_chunk') {
      const content = update.content
      if (content && content.type === 'text' && typeof content.text === 'string') {
        run.text = clampAppend(run.text, content.text, MAX_REPLY_TEXT_CHARS)
      }
      return
    }
    if (kind === 'agent_thought_chunk') return
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const labelSource = typeof update.title === 'string' && update.title.length > 0
        ? update.title
        : typeof update.kind === 'string' && update.kind.length > 0
          ? update.kind
          : typeof update.name === 'string' ? update.name : ''
      if (labelSource) {
        const label = truncateChars(safeText(labelSource, ''), 80)
        if (label && run.toolActivity.length < MAX_TOOL_ACTIVITY && !run.toolActivity.includes(label)) {
          run.toolActivity.push(label)
        }
      }
      if (run.pendingPermissions.size === 0) {
        if (kind === 'tool_call') this.runtime.setMemberStatus(run.roomId, run.memberId, 'running-tool')
        else if (update.status === 'completed' || update.status === 'failed') {
          this.runtime.setMemberStatus(run.roomId, run.memberId, 'thinking')
        } else if (update.status === 'in_progress') {
          this.runtime.setMemberStatus(run.roomId, run.memberId, 'running-tool')
        }
      }
      return
    }
    // plan and unknown updates are ignored
  }

  // ---------- permission bridge ----------

  cancelPendingPermissions(run) {
    if (!run || run.pendingPermissions.size === 0) return
    const handlers = [...run.pendingPermissions]
    run.pendingPermissions.clear()
    for (const handler of handlers) {
      try { handler() } catch { /* ignore */ }
    }
  }

  permissionCancelled() {
    return { outcome: { outcome: 'cancelled' } }
  }

  permissionSelected(optionId) {
    return { outcome: { outcome: 'selected', optionId } }
  }

  async handlePermission(record, params) {
    if (!this.records || !record || !record.alive || !params || typeof params !== 'object') {
      return this.permissionCancelled()
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
    if (!sessionId || !record.sessions?.has(sessionId)) return this.permissionCancelled()
    const run = record.run
    if (!run || run.settled || run.cancelRequested || run.sessionId !== sessionId) {
      return this.permissionCancelled()
    }
    const options = Array.isArray(params.options) ? params.options : []
    const allowOnce = options.find(option => (
      option && option.kind === 'allow_once' && typeof option.optionId === 'string' && option.optionId.length > 0
    ))
    const allowAlways = options.find(option => (
      option && option.kind === 'allow_always' && typeof option.optionId === 'string' && option.optionId.length > 0
    ))
    const rejectOnce = options.find(option => (
      option && option.kind === 'reject_once' && typeof option.optionId === 'string' && option.optionId.length > 0
    ))
    const tier = run.member?.permissionTier
    if (tier === 'full') {
      if (allowAlways) return this.permissionSelected(allowAlways.optionId)
      if (allowOnce) return this.permissionSelected(allowOnce.optionId)
      if (rejectOnce) return this.permissionSelected(rejectOnce.optionId)
      return this.permissionCancelled()
    }

    this.pauseTurnTimer(run)
    try {
      const toolCall = params.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {}
      const rawTitle = typeof toolCall.title === 'string' && toolCall.title.trim().length > 0
        ? toolCall.title
        : (typeof toolCall.kind === 'string' && toolCall.kind.trim().length > 0 ? toolCall.kind : 'tool')
      const toolName = truncateChars(safeText(rawTitle, 'tool'), 80)
      const memberName = safeText(run.member?.name ?? String(run.memberId ?? '成员'), '成员')
      const approvalOptions = []
      if (allowOnce) {
        approvalOptions.push({ label: '允许一次', kind: 'allow-once', id: allowOnce.optionId })
      }
      approvalOptions.push({
        label: '拒绝',
        kind: 'reject',
        ...(rejectOnce ? { id: rejectOnce.optionId } : {}),
      })
      let approval
      try {
        approval = await this.store.createApproval(run.roomId, {
          memberId: run.memberId,
          memberName,
          turnId: run.turn.id,
          toolName,
          title: `成员「${memberName}」请求执行工具：${toolName}`,
          ...(allowOnce ? {} : { description: '该请求不提供一次性允许' }),
          source: 'acp',
          options: approvalOptions,
        })
      } catch (error) {
        this.warn(`create ACP approval failed: ${safeText(describeError(error), 'error')}`)
        return this.permissionCancelled()
      }
      if (run.settled || run.cancelRequested || record.goneHandled || !record.sessions?.has(sessionId)) {
        if (approval?.id) this.runtime.cancelApprovalWait(run.roomId, approval.id)
        return this.permissionCancelled()
      }
      const decisionPromise = this.runtime.awaitApprovalDecision({
        roomId: run.roomId,
        memberId: run.memberId,
        turnId: run.turn.id,
        approval,
      })
      const cancelHandler = () => {
        this.runtime.cancelApprovalWait(run.roomId, approval.id)
      }
      run.pendingPermissions.add(cancelHandler)
      if (run.cancelRequested || run.settled) cancelHandler()
      let outcome
      try {
        outcome = await decisionPromise
      } finally {
        run.pendingPermissions.delete(cancelHandler)
      }
      if (outcome === 'allowed-once' && allowOnce) return this.permissionSelected(allowOnce.optionId)
      if (outcome === 'rejected' && rejectOnce) return this.permissionSelected(rejectOnce.optionId)
      return this.permissionCancelled()
    } finally {
      this.resumeTurnTimer(run)
    }
  }
}
