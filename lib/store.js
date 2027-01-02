/**
 * Persistent hub state: data directory layout, durable writes, corruption handling,
 * startup reconciliation, single-instance lockfile and room/member/turn domain operations.
 */
import { lstat, readdir, rename, stat, unlink } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve, sep } from 'node:path'
import {
  appendFileSynced,
  copyBackup,
  ensureDir,
  hardenTree,
  pathExists,
  quarantineFile,
  readJsonMaybe,
  readTextLimitedMaybe,
  readTextMaybe,
  removeTree,
  setFsWarnSink,
  writeFileAtomic,
  writeJsonAtomic,
} from './fs.js'
import { HubError, ErrorCodes } from './errors.js'
import { IdempotencyBudget } from './idempotency-budget.js'
import { HubLog } from './log.js'
import { acquireLock, releaseLock } from './lockfile.js'
import {
  UUID_RE,
  REQUEST_ID_RE,
  WORKSPACE_ID_RE,
  byteLength,
  cloneJson,
  DEFAULT_PERMISSION_TIER,
  isPermissionTier,
  isPlainObject,
  makeId,
  normalizeAcpConfig,
  nowIso,
  queuedSeq,
  sanitizeLogLine,
  sleep,
} from './util.js'
import { dataDirSecurityProblem } from './config.js'

export const SCHEMA_VERSION = 1
export const VERSION_FILE = 'version.json'
export const ROOMS_INDEX = 'rooms.json'
export const DELETED_ROOMS_FILE = 'deleted-rooms.json'
export const CREATED_REQUESTS_FILE = 'created-requests.json'
export const ROOMS_DIR = 'rooms'
export const ROOM_FILE = 'room.json'
export const ROOM_DELETING_FILE = '.deleting-room.json'
export const ORPHANS_DIR = '.orphan'
export const MESSAGES_FILE = 'messages.jsonl'
export const TURNS_FILE = 'turns.jsonl'
export const APPROVALS_FILE = 'approvals.json'
export const HANDOFFS_FILE = 'handoffs.json'
export const HOMES_DIR = 'homes'
export const LOGS_DIR = 'logs'
export const APPROVAL_TERMINAL_LIMIT = 500
export const MAX_PENDING_APPROVALS_PER_MEMBER = 8
export const MAX_PENDING_APPROVALS_PER_ROOM = 100
export const STALE_TURN_ERROR = '重启中断'
export const RISK_REQUEST_LIMIT = 1000
// Size limits for startup reads: oversized files load read-only
// instead of exhausting memory; writes are refused for the affected room/session.
export const MAX_INDEX_BYTES = 4 * 1024 * 1024
export const MAX_ROOM_FILE_BYTES = 4 * 1024 * 1024
export const MAX_ROOM_JSON_BYTES = 8 * 1024 * 1024
export const MAX_ROOM_JSONL_BYTES = 64 * 1024 * 1024
// created-requests.json holds up to 1000 tombstones; each may carry an 8 KiB
// personaOverride plus room/member canonical data, so a legitimate full file
// can exceed the room-file 8 MiB limit (an observed sample was 9,011,001
// bytes). Use a conservative 32 MiB ceiling instead of deriving an exact
// maximum from the per-field caps.
export const MAX_CREATED_REQUESTS_BYTES = 32 * 1024 * 1024
export const WORKSPACE_STATUS_TIMEOUT_MS = 2000
export const MAX_VERSION_FILE_BYTES = 64 * 1024
export const REQUEST_LOG_TTL_MS = 24 * 60 * 60 * 1000
export const REQUEST_LOG_LIMIT = 1000
export const DELETED_REQUEST_LIMIT = 1000
export const CREATED_REQUEST_LIMIT = 1000
export const VIEW_TURNS_LIMIT = 500
export const VIEW_APPROVALS_LIMIT = 500
export const VIEW_HANDOFFS_LIMIT = 500
export const VIEW_CLEANUP_ENTRIES_LIMIT = 500
export const HANDOFFS_LIMIT = 500
export const HANDOFF_TOMBSTONES_LIMIT = 100
// Tombstones keep the replayed handoff summary, not necessarily the full body:
// cap the combined bytes so room.json stays well below MAX_ROOM_FILE_BYTES.
export const HANDOFF_TOMBSTONES_BYTE_LIMIT = 1024 * 1024
const HANDOFF_TOMBSTONE_SINGLE_BYTE_LIMIT = 64 * 1024
export const ORPHANS_LIMIT = 20
export const RECONCILE_STATE_FILE = 'reconcile-state.json'
export const RECONCILE_WARNINGS_LIMIT = 200
export const RECONCILE_DISMISSED_LIMIT = 1000
export const CLEANUP_TASKS_LIMIT = 100
export const MAX_RECONCILE_STATE_BYTES = 1024 * 1024
const RECORD_TOKEN_RE = /^[A-Za-z0-9._:-]{1,128}$/
const RECORD_PRINTABLE_RE = /^[\x21-\x7E]{1,512}$/

// Validate persisted/requested cleanup-task identity fields. Missing fields
// (null/undefined/'') are allowed except sessionId on archive-session tasks;
// any present-but-malformed field rejects the whole task instead of being
// silently dropped and rewritten with a different shape.
function cleanupTaskFields(raw) {
  if (!isPlainObject(raw)) return null
  if (raw.kind !== 'archive-session' && raw.kind !== 'dispose-handle') return null
  const pick = (value, pattern) => {
    if (value === undefined || value === null || value === '') return { ok: true, value: undefined }
    if (typeof value !== 'string' || !pattern.test(value)) return { ok: false, value: undefined }
    return { ok: true, value }
  }
  const roomId = pick(raw.roomId, UUID_RE)
  const memberId = pick(raw.memberId, UUID_RE)
  const sessionId = pick(raw.sessionId, RECORD_TOKEN_RE)
  if (!roomId.ok || !memberId.ok || !sessionId.ok) return null
  if (raw.kind === 'archive-session' && !sessionId.value) return null
  return {
    kind: raw.kind,
    roomId: roomId.value,
    memberId: memberId.value,
    sessionId: sessionId.value,
  }
}

function cleanupTaskId(raw, fields) {
  if (typeof raw.id === 'string' && RECORD_TOKEN_RE.test(raw.id)) return raw.id
  const legacy = `${fields.kind}:${fields.memberId ?? ''}:${fields.sessionId ?? ''}`
  if (RECORD_TOKEN_RE.test(legacy)) return legacy
  const digest = createHash('sha256')
    .update(`${fields.kind}:${fields.roomId ?? ''}:${fields.memberId ?? ''}:${fields.sessionId ?? ''}`)
    .digest('hex')
    .slice(0, 48)
  return `${fields.kind}:${digest}`
}

function hostProcessGroup() {
  if (process.platform === 'win32') return null
  try {
    const text = readFileSync('/proc/self/stat', 'utf8')
    const close = text.lastIndexOf(')')
    if (close < 0) return null
    const rest = text.slice(close + 2).trim().split(/\s+/)
    const pgrp = Number(rest[2])
    return Number.isInteger(pgrp) && pgrp > 1 ? pgrp : null
  } catch {
    return null
  }
}
const HOST_PGRP = hostProcessGroup()

const MEMBER_STATUS = new Set(['idle', 'thinking', 'running-tool', 'waiting-approval', 'offline', 'error'])
const MESSAGE_KINDS = new Set(['user', 'member', 'system', 'handoff', 'approval'])
const TURN_STATES = new Set(['queued', 'running', 'done', 'failed', 'cancelled'])
const APPROVAL_STATUS = new Set(['pending', 'allowed', 'rejected', 'cancelled', 'expired', 'unavailable'])
const APPROVAL_OPTION_KINDS = new Set(['allow-once', 'allow-always', 'reject'])
const HANDOFF_STATUS = new Set(['injected', 'failed'])
const MESSAGE_STATUS = new Set(['done', 'failed'])

function clone(value) {
  return cloneJson(value)
}

function jsonEqual(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !jsonEqual(a[key], b[key])) return false
  }
  return true
}

function now() {
  return nowIso()
}

function defaultSettings() {
  return {
    executionMode: 'serial',
    homeScope: 'project',
    historyWindow: 30,
    riskConfirmations: { acp: [], acpFull: [], parallel: false },
  }
}

export function normalizeRiskConfirmations(value) {
  const acp = []
  const acpFull = []
  if (isPlainObject(value) && Array.isArray(value.acp)) {
    for (const id of value.acp) {
      if (typeof id === 'string' && id.length > 0 && !acp.includes(id)) acp.push(id)
    }
  }
  if (isPlainObject(value) && Array.isArray(value.acpFull)) {
    for (const id of value.acpFull) {
      if (typeof id === 'string' && id.length > 0 && !acpFull.includes(id)) acpFull.push(id)
    }
  }
  return { acp, acpFull, parallel: isPlainObject(value) && value.parallel === true }
}

export function normalizeSettings(value) {
  const base = defaultSettings()
  if (!isPlainObject(value)) return base
  if (value.executionMode === 'serial' || value.executionMode === 'parallel') base.executionMode = value.executionMode
  if (value.homeScope === 'project' || value.homeScope === 'room') base.homeScope = value.homeScope
  if (Number.isInteger(value.historyWindow) && value.historyWindow >= 1 && value.historyWindow <= 500) {
    base.historyWindow = value.historyWindow
  }
  base.riskConfirmations = normalizeRiskConfirmations(value.riskConfirmations)
  return base
}

function normalizeCreatedRoomCanonical(canonical) {
  if (!isPlainObject(canonical)) return canonical
  return { ...canonical, settings: normalizeSettings(canonical.settings) }
}

export function publicRoom(room) {
  const out = clone(room)
  delete out.createdRequestId
  delete out.createdRequest
  delete out.riskRequests
  delete out.requestLog
  delete out.handoffTombstones
  delete out.temporaryAcpRecords
  if (Array.isArray(out.members)) out.members = out.members.map(member => publicMember(member))
  return out
}

export function publicMember(member) {
  const out = clone(member)
  delete out.createdRequestId
  delete out.createdRequest
  delete out.disconnectRequestId
  return out
}

export function publicMessage(message) {
  const out = clone(message)
  delete out.createdRequest
  return out
}

export function publicTurn(turn) {
  const out = clone(turn)
  delete out.createdRequest
  return out
}

export function publicApproval(approval) {
  return clone(approval)
}

export function publicHandoff(handoff) {
  const out = clone(handoff)
  delete out.requestId
  delete out.injection
  delete out.createdRequest
  return out
}

/** Newest VIEW_HANDOFFS_LIMIT settled records plus every pending record. */
export function visibleHandoffs(list, limit = VIEW_HANDOFFS_LIMIT) {
  if (!Array.isArray(list)) return []
  if (list.length <= limit) return list
  const keep = new Set(list.filter(item => item?.status !== 'pending').slice(-limit))
  for (const item of list) if (item?.status === 'pending') keep.add(item)
  return list.filter(item => keep.has(item))
}

export function roomSummary(room, { missing = false } = {}) {
  const summary = {
    roomId: room.id,
    workspaceId: room.workspaceId,
    workspacePath: room.workspacePath,
    title: room.title,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  }
  if (missing) summary.missing = true
  return summary
}

export function isUnfinishedTurn(turn) {
  return turn?.state === 'queued' || turn?.state === 'running'
}

function validId(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

function normalizeSession(value) {
  if (!isPlainObject(value)) return null
  const out = clone(value)
  if (typeof out.acpSessionId !== 'string') delete out.acpSessionId
  if (typeof out.sessionId !== 'string') delete out.sessionId
  if (typeof out.pid !== 'number' && out.pid != null) delete out.pid
  if (typeof out.pidStartedAt !== 'string') delete out.pidStartedAt
  if (typeof out.pgrp !== 'number' && out.pgrp != null) delete out.pgrp
  return out
}

function normalizeTemporaryAcpRecord(value) {
  if (!isPlainObject(value)) return null
  if (!Number.isInteger(value.pid) || value.pid <= 1 || value.pid === process.pid) return null
  // Startup reconciliation prints these fields into warnings; only accept
  // bounded token-shaped values so persisted data cannot inject control or
  // format characters into the log/UI.
  if (typeof value.memberId !== 'string' || !RECORD_TOKEN_RE.test(value.memberId)) return null
  const validToken = candidate => (typeof candidate === 'string' && RECORD_TOKEN_RE.test(candidate) ? candidate : null)
  const validPrintable = candidate => (typeof candidate === 'string' && RECORD_PRINTABLE_RE.test(candidate) ? candidate : null)
  const out = {
    id: validToken(value.id) ?? makeId(),
    memberId: value.memberId,
    pid: value.pid,
    createdAt: validToken(value.createdAt) ?? now(),
  }
  const turnId = validToken(value.turnId)
  if (turnId) out.turnId = turnId
  if (Number.isInteger(value.pgrp) && value.pgrp > 1 && value.pgrp !== HOST_PGRP) out.pgrp = value.pgrp
  const pidStartedAt = validToken(value.pidStartedAt)
  if (pidStartedAt) out.pidStartedAt = pidStartedAt
  const acpSessionId = validPrintable(value.acpSessionId)
  if (acpSessionId) out.acpSessionId = acpSessionId
  return out
}

function normalizeModel(value) {
  if (!isPlainObject(value)) return null
  if (typeof value.id !== 'string' || value.id.length === 0) return null
  const out = { id: value.id }
  if (typeof value.provider === 'string' && value.provider.length > 0) out.provider = value.provider
  if (typeof value.effort === 'string' && value.effort.length > 0) out.effort = value.effort
  return out
}

function normalizeWorktree(value) {
  if (!isPlainObject(value)) return null
  if (typeof value.path !== 'string' || typeof value.branch !== 'string') return null
  const out = { path: value.path, branch: value.branch }
  if (typeof value.base === 'string') out.base = value.base
  return out
}

function normalizeMember(raw, roomId, fallbackTime) {
  if (!isPlainObject(raw)) return null
  if (!validId(raw.id)) return null
  if (typeof raw.definitionId !== 'string' || raw.definitionId.length === 0) return null
  const nowTs = now()
  const member = {
    id: raw.id,
    roomId,
    definitionId: raw.definitionId,
    ...(raw.definitionType === 'acp' || raw.definitionType === 'dsh' ? { definitionType: raw.definitionType } : {}),
    name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : raw.definitionId,
    permissionTier: isPermissionTier(raw.permissionTier) ? raw.permissionTier : DEFAULT_PERMISSION_TIER,
    homeDir: typeof raw.homeDir === 'string' ? raw.homeDir : '',
    session: normalizeSession(raw.session),
    status: MEMBER_STATUS.has(raw.status) ? raw.status : 'idle',
    worktree: normalizeWorktree(raw.worktree),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : (fallbackTime || nowTs),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : (fallbackTime || nowTs),
  }
  if (typeof raw.roleTag === 'string') member.roleTag = raw.roleTag
  if (typeof raw.personaOverride === 'string') member.personaOverride = raw.personaOverride
  const model = normalizeModel(raw.model)
  if (model) member.model = model
  let acpConfig
  try {
    acpConfig = normalizeAcpConfig(raw.acpConfig)
  } catch {
    acpConfig = undefined
  }
  if (acpConfig && Object.keys(acpConfig).length > 0) member.acpConfig = acpConfig
  if (typeof raw.lastError === 'string') member.lastError = raw.lastError
  if (typeof raw.appliedPreset === 'string') member.appliedPreset = raw.appliedPreset
  if (raw.appliedApproval === 'ask' || raw.appliedApproval === 'never') member.appliedApproval = raw.appliedApproval
  if (Number.isInteger(raw.lastSeenSeq)) member.lastSeenSeq = raw.lastSeenSeq
  if (typeof raw.createdRequestId === 'string') member.createdRequestId = raw.createdRequestId
  if (isPlainObject(raw.createdRequest)) member.createdRequest = clone(raw.createdRequest)
  if (typeof raw.disconnectRequestId === 'string') member.disconnectRequestId = raw.disconnectRequestId
  return member
}

function normalizeRoom(raw, fallback, warnings) {
  if (!isPlainObject(raw)) return null
  if (!validId(raw.id)) return null
  if (typeof raw.workspaceId !== 'string' || !WORKSPACE_ID_RE.test(raw.workspaceId)) return null
  const base = fallback || {}
  const fallbackTime = typeof raw.createdAt === 'string' ? raw.createdAt : now()
  const room = {
    id: raw.id,
    workspaceId: raw.workspaceId,
    workspacePath: typeof raw.workspacePath === 'string' && raw.workspacePath.length > 0
      ? raw.workspacePath
      : (typeof base.workspacePath === 'string' ? base.workspacePath : ''),
    title: typeof raw.title === 'string' && raw.title.length > 0
      ? raw.title
      : (typeof base.title === 'string' && base.title.length > 0 ? base.title : '未命名房间'),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : fallbackTime,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : fallbackTime,
    rev: Number.isInteger(raw.rev) && raw.rev >= 0 ? raw.rev : 0,
    settings: normalizeSettings(raw.settings),
    members: [],
    activeTurnId: typeof raw.activeTurnId === 'string' ? raw.activeTurnId : null,
    pendingApprovalIds: [],
  }
  if (room.workspacePath.length === 0) return null
  const rawMembers = Array.isArray(raw.members) ? raw.members : []
  for (const item of rawMembers) {
    const member = normalizeMember(item, raw.id, fallbackTime)
    if (member) room.members.push(member)
  }
  if (Array.isArray(raw.pendingApprovalIds)) {
    for (const id of raw.pendingApprovalIds) {
      if (typeof id === 'string' && !room.pendingApprovalIds.includes(id)) room.pendingApprovalIds.push(id)
    }
  }
  if (Array.isArray(raw.temporaryAcpRecords)) {
    const normalized = raw.temporaryAcpRecords.map(normalizeTemporaryAcpRecord)
    const valid = normalized.filter(Boolean)
    const dropped = normalized.length - valid.length
    const kept = valid.slice(-64)
    const overLimit = valid.length - kept.length
    room.temporaryAcpRecords = kept
    if (Array.isArray(warnings) && (dropped > 0 || overLimit > 0)) {
      warnings.push(`room ${room.id}: temporary ACP records pruned (invalid=${dropped}, overLimit=${overLimit})`)
    }
  }
  if (typeof raw.createdRequestId === 'string') room.createdRequestId = raw.createdRequestId
  if (isPlainObject(raw.createdRequest)) room.createdRequest = clone(raw.createdRequest)
  if (isPlainObject(raw.riskRequests)) {
    const riskRequests = {}
    const entries = Object.entries(raw.riskRequests).filter(([key, value]) => typeof key === 'string' && key.length > 0 && isPlainObject(value))
    for (const [key, value] of entries.slice(-RISK_REQUEST_LIMIT)) {
      Object.defineProperty(riskRequests, key, { value: clone(value), enumerable: true, writable: true, configurable: true })
    }
    if (Object.keys(riskRequests).length > 0) room.riskRequests = riskRequests
  }
  if (isPlainObject(raw.requestLog)) {
    const requestLog = {}
    for (const [key, value] of Object.entries(raw.requestLog)) {
      if (typeof key !== 'string' || key.length === 0 || !isPlainObject(value)) continue
      if (value.op !== 'stop' && value.op !== 'removeMember') continue
      requestLog[key] = {
        op: value.op,
        canonical: isPlainObject(value.canonical) ? clone(value.canonical) : null,
        result: isPlainObject(value.result) ? clone(value.result) : null,
        at: typeof value.at === 'string' ? value.at : now(),
      }
    }
    if (Object.keys(requestLog).length > 0) room.requestLog = requestLog
  }
  if (isPlainObject(raw.handoffTombstones)) {
    const entries = []
    for (const [key, value] of Object.entries(raw.handoffTombstones)) {
      if (typeof key !== 'string' || !REQUEST_ID_RE.test(key) || !isPlainObject(value)) continue
      if (typeof value.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(value.fingerprint)) continue
      const handoff = normalizeHandoff(value.handoff)
      if (!handoff) continue
      entries.push({
        key,
        value: {
          fingerprint: value.fingerprint,
          handoff: publicHandoff(handoff),
          sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
          at: typeof value.at === 'string' ? value.at : now(),
          ...(value.minimal === true ? { minimal: true } : {}),
        },
      })
    }
    if (entries.length > 0) {
      const handoffTombstones = {}
      for (const entry of entries.slice(-HANDOFF_TOMBSTONES_LIMIT)) {
        Object.defineProperty(handoffTombstones, entry.key, { value: entry.value, enumerable: true, writable: true, configurable: true })
      }
      room.handoffTombstones = handoffTombstones
    }
  }
  return room
}

function normalizeMessage(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || !Number.isInteger(raw.seq) || raw.seq < 0) return null
  if (!MESSAGE_KINDS.has(raw.kind)) return null
  const author = isPlainObject(raw.author)
    ? {
        type: typeof raw.author.type === 'string' ? raw.author.type : 'system',
        ...(typeof raw.author.memberId === 'string' ? { memberId: raw.author.memberId } : {}),
        ...(typeof raw.author.name === 'string' ? { name: raw.author.name } : {}),
      }
    : { type: 'system' }
  const message = {
    id: raw.id,
    roomId: typeof raw.roomId === 'string' ? raw.roomId : '',
    seq: raw.seq,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now(),
    kind: raw.kind,
    author,
    text: typeof raw.text === 'string' ? raw.text : '',
    status: MESSAGE_STATUS.has(raw.status) ? raw.status : 'done',
  }
  if (typeof raw.turnId === 'string') message.turnId = raw.turnId
  if (typeof raw.requestId === 'string') message.requestId = raw.requestId
  if (isPlainObject(raw.createdRequest)) message.createdRequest = clone(raw.createdRequest)
  if (isPlainObject(raw.meta)) message.meta = clone(raw.meta)
  return message
}

function normalizeTurn(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null
  const kind = raw.kind === 'execution' ? 'execution' : 'discussion'
  const mode = raw.mode === 'parallel' ? 'parallel' : 'serial'
  const state = TURN_STATES.has(raw.state) ? raw.state : 'queued'
  const turn = {
    id: raw.id,
    roomId: typeof raw.roomId === 'string' ? raw.roomId : '',
    kind,
    targetMemberIds: Array.isArray(raw.targetMemberIds) ? raw.targetMemberIds.filter(id => typeof id === 'string') : [],
    mode,
    state,
  }
  if (typeof raw.startedAt === 'string') turn.startedAt = raw.startedAt
  if (typeof raw.endedAt === 'string') turn.endedAt = raw.endedAt
  if (typeof raw.error === 'string') turn.error = raw.error
  if (Number.isFinite(raw.seq)) turn.seq = raw.seq
  if (typeof raw.lockKey === 'string') turn.lockKey = raw.lockKey
  if (typeof raw.taskText === 'string') turn.taskText = raw.taskText
  if (raw.taskSource === 'user' || raw.taskSource === 'retry') turn.taskSource = raw.taskSource
  if (typeof raw.retryOf === 'string' && raw.retryOf.length > 0) turn.retryOf = raw.retryOf
  if (typeof raw.requestId === 'string') turn.requestId = raw.requestId
  if (isPlainObject(raw.createdRequest)) turn.createdRequest = clone(raw.createdRequest)
  if (isPlainObject(raw.memberNames)) turn.memberNames = clone(raw.memberNames)
  if (isPlainObject(raw.queued)) turn.queued = clone(raw.queued)
  if (Array.isArray(raw.worktrees)) {
    turn.worktrees = raw.worktrees
      .filter(item => isPlainObject(item))
      .map(item => ({
        memberId: typeof item.memberId === 'string' ? item.memberId : '',
        runtime: item.runtime === 'acp' ? 'acp' : 'dsh',
        path: typeof item.path === 'string' ? item.path : '',
        branch: typeof item.branch === 'string' ? item.branch : '',
        base: typeof item.base === 'string' ? item.base : '',
        status: ['created', 'failed', 'cleaned', 'left'].includes(item.status) ? item.status : 'left',
      }))
  }
  return turn
}

function normalizeApproval(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null
  const status = APPROVAL_STATUS.has(raw.status) ? raw.status : 'pending'
  const options = []
  if (Array.isArray(raw.options)) {
    for (const option of raw.options) {
      if (!isPlainObject(option)) continue
      if (typeof option.label !== 'string') continue
      const kind = APPROVAL_OPTION_KINDS.has(option.kind) ? option.kind : 'reject'
      const entry = { label: option.label, kind }
      if (typeof option.id === 'string') entry.id = option.id
      options.push(entry)
    }
  }
  const approval = {
    id: raw.id,
    roomId: typeof raw.roomId === 'string' ? raw.roomId : '',
    memberId: typeof raw.memberId === 'string' ? raw.memberId : '',
    source: raw.source === 'acp' ? 'acp' : 'dsh',
    toolName: typeof raw.toolName === 'string' ? raw.toolName : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    options,
    status,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now(),
    expiresAt: typeof raw.expiresAt === 'string' && Number.isFinite(Date.parse(raw.expiresAt))
      ? raw.expiresAt
      : new Date(Date.now() + 300000).toISOString(),
  }
  if (typeof raw.turnId === 'string') approval.turnId = raw.turnId
  if (typeof raw.description === 'string') approval.description = raw.description
  if (typeof raw.decidedAt === 'string') approval.decidedAt = raw.decidedAt
  if (['user', 'timeout', 'cancel', 'system'].includes(raw.decidedBy)) approval.decidedBy = raw.decidedBy
  if (typeof raw.decidedOptionId === 'string') approval.decidedOptionId = raw.decidedOptionId
  if (typeof raw.decisionRequestId === 'string') approval.decisionRequestId = raw.decisionRequestId
  if (raw.decision === 'allow-once' || raw.decision === 'reject') approval.decision = raw.decision
  if (typeof raw.timeoutMs === 'number') approval.timeoutMs = raw.timeoutMs
  if (typeof raw.memberName === 'string') approval.memberName = raw.memberName
  if (typeof raw.preset === 'string' && raw.preset.length > 0) approval.preset = sanitizeLogLine(raw.preset, '', 64)
  return approval
}

function normalizeHandoff(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null
  let target = null
  if (isPlainObject(raw.target)) {
    if (raw.target.mode === 'existing' && typeof raw.target.sessionId === 'string') {
      target = { mode: 'existing', sessionId: raw.target.sessionId }
    } else if (raw.target.mode === 'new') {
      target = { mode: 'new', ...(typeof raw.target.agentPreset === 'string' ? { agentPreset: raw.target.agentPreset } : {}) }
    }
  }
  if (!target) return null
  let status = HANDOFF_STATUS.has(raw.status) ? raw.status : 'failed'
  let error = typeof raw.error === 'string' ? raw.error : undefined
  if (raw.status === 'pending' || raw.status === undefined) {
    // Restart: reconcile an unfinished handoff injection from its markers.
    // deliveredAt means the handoff reached the target session (finish may have
    // failed); attemptedAt without delivery is uncertain; neither is stale.
    const injection = isPlainObject(raw.injection) ? raw.injection : {}
    if (typeof injection.deliveredAt === 'string') {
      status = 'injected'
      error = undefined
    } else {
      // attemptedAt without delivery is uncertain; neither marker is stale.
      // Both map to the existing design failure reason (no new vocabulary).
      status = 'failed'
      error = 'inject-failed'
    }
  }
  const handoff = {
    id: raw.id,
    roomId: typeof raw.roomId === 'string' ? raw.roomId : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now(),
    title: typeof raw.title === 'string' ? raw.title : '',
    body: typeof raw.body === 'string' ? raw.body : '',
    target,
    status,
  }
  if (typeof raw.targetSessionId === 'string') handoff.targetSessionId = raw.targetSessionId
  if (typeof raw.acknowledgedAgentPreset === 'string') handoff.acknowledgedAgentPreset = raw.acknowledgedAgentPreset
  if (raw.sourceKind === 'agent-hub-handoff' || raw.sourceKind === 'user') handoff.sourceKind = raw.sourceKind
  if (error !== undefined) handoff.error = error
  if (typeof raw.requestId === 'string') handoff.requestId = raw.requestId
  if (typeof raw.retryOf === 'string') handoff.retryOf = raw.retryOf
  if (typeof raw.supersededBy === 'string') handoff.supersededBy = raw.supersededBy
  if (isPlainObject(raw.injection)) handoff.injection = clone(raw.injection)
  if (isPlainObject(raw.createdRequest)) handoff.createdRequest = clone(raw.createdRequest)
  return handoff
}

/**
 * Bound the handoff history: keep the newest HANDOFFS_LIMIT records plus any
 * pending record and the transitive retry/supersede sources they reference, so
 * retry validation and the response notice never point at a trimmed record.
 */
export function trimHandoffs(list, limit = HANDOFFS_LIMIT) {
  return trimHandoffsWithTombstones(list, null, limit).handoffs
}

/**
 * Same trim as trimHandoffs, and turn each dropped requestId record into a
 * bounded idempotency tombstone so a later replay is recognized instead of
 * being injected a second time.
 */
export function trimHandoffsWithTombstones(list, tombstones = null, limit = HANDOFFS_LIMIT) {
  const current = isPlainObject(tombstones) ? tombstones : {}
  if (!Array.isArray(list) || list.length <= limit) {
    return { handoffs: list, tombstones: current, changed: false }
  }
  const byId = new Map()
  for (const item of list) {
    if (item && typeof item.id === 'string') byId.set(item.id, item)
  }
  const keep = new Set(list.slice(list.length - limit))
  for (const item of list) {
    if (item?.status === 'pending') keep.add(item)
  }
  let changed = true
  while (changed) {
    changed = false
    for (const item of [...keep]) {
      for (const ref of [item?.retryOf, item?.supersededBy]) {
        if (typeof ref !== 'string') continue
        const source = byId.get(ref)
        if (source && !keep.has(source)) {
          keep.add(source)
          changed = true
        }
      }
    }
  }
  const trimmed = list.filter(item => keep.has(item))
  if (trimmed.length === list.length) return { handoffs: list, tombstones: current, changed: false }
  let nextTombstones = current
  let tombstonesChanged = false
  for (const item of list) {
    if (keep.has(item)) continue
    if (!item || typeof item.requestId !== 'string' || !REQUEST_ID_RE.test(item.requestId)) continue
    const tombstone = makeHandoffTombstone(item)
    if (!tombstonesChanged) {
      nextTombstones = { ...current }
      tombstonesChanged = true
    }
    Object.defineProperty(nextTombstones, item.requestId, { value: tombstone, enumerable: true, writable: true, configurable: true })
  }
  if (tombstonesChanged) {
    nextTombstones = boundHandoffTombstones(nextTombstones)
  }
  return { handoffs: trimmed, tombstones: nextTombstones, changed: true }
}

function handoffTombstoneBytes(key, value) {
  try {
    return Buffer.byteLength(JSON.stringify({ [key]: value }), 'utf8')
  } catch {
    return 0
  }
}

/** Build a tombstone, minimising the stored handoff when a single body is huge. */
function makeHandoffTombstone(item) {
  const handoff = publicHandoff(item)
  const full = {
    fingerprint: handoffRequestFingerprint(item),
    handoff,
    sessionId: typeof item.targetSessionId === 'string' ? item.targetSessionId : null,
    at: now(),
  }
  if (handoffTombstoneBytes(item.requestId, full) <= HANDOFF_TOMBSTONE_SINGLE_BYTE_LIMIT) return full
  return {
    ...full,
    handoff: { ...handoff, body: '' },
    minimal: true,
  }
}

/** Enforce the tombstone count and combined byte budget, evicting the oldest. */
function boundHandoffTombstones(tombstones) {
  if (!isPlainObject(tombstones)) return tombstones
  const keys = Object.keys(tombstones)
  const timeOf = (key) => {
    const value = tombstones[key]
    const parsed = typeof value?.at === 'string' ? Date.parse(value.at) : NaN
    return Number.isFinite(parsed) ? parsed : 0
  }
  const sorted = [...keys].sort((a, b) => timeOf(a) - timeOf(b))
  const kept = []
  let total = 0
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const key = sorted[index]
    const size = handoffTombstoneBytes(key, tombstones[key])
    if (kept.length >= HANDOFF_TOMBSTONES_LIMIT) break
    if (kept.length > 0 && total + size > HANDOFF_TOMBSTONES_BYTE_LIMIT) break
    kept.push(key)
    total += size
  }
  if (kept.length === keys.length) return tombstones
  const keepSet = new Set(kept)
  const bounded = {}
  for (const key of keys) {
    if (!keepSet.has(key)) continue
    Object.defineProperty(bounded, key, { value: tombstones[key], enumerable: true, writable: true, configurable: true })
  }
  return bounded
}

/**
 * Parse a JSONL file with tail/mid corruption handling.
 * Returns records before any corruption; a tail-incomplete line is backed up and
 * truncated (when writable), while a bad line followed by valid records makes the
 * file mid-corrupt (records before the bad line are returned and the file is kept).
 */
async function parseJsonlFile(file, normalize, { writable, warnings, label, maxBytes }) {
  let text
  try {
    text = maxBytes === undefined
      ? await readTextMaybe(file)
      : await readTextLimitedMaybe(file, maxBytes)
  } catch (error) {
    if (error?.code === 'EFBIG') return { records: [], state: 'oversized' }
    throw error
  }
  if (text === undefined) return { records: [], state: 'ok' }
  if (text.length === 0) return { records: [], state: 'ok' }
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const entries = []
  let firstBad = -1
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (raw.trim() === '') continue
    let value
    try {
      value = JSON.parse(raw)
    } catch {
      if (firstBad === -1) firstBad = i
      continue
    }
    const normalized = normalize(value)
    if (normalized === null) {
      if (firstBad === -1) firstBad = i
      continue
    }
    entries.push({ line: i, raw, value: normalized })
  }
  if (firstBad === -1) {
    const records = entries.map(entry => entry.value)
    if (!text.endsWith('\n') && writable && records.length > 0) {
      await writeFileAtomic(file, `${entries.map(entry => entry.raw).join('\n')}\n`)
    }
    return { records, state: 'ok' }
  }
  const afterBad = entries.some(entry => entry.line > firstBad)
  const before = entries.filter(entry => entry.line < firstBad)
  if (afterBad) {
    warnings.push(`${label} has a corrupt line followed by valid records; loaded up to the corrupt line`)
    return { records: before.map(entry => entry.value), state: 'mid-corrupt' }
  }
  let backup
  if (writable) {
    backup = await copyBackup(file, 'incomplete')
    const content = before.length > 0 ? `${before.map(entry => entry.raw).join('\n')}\n` : ''
    await writeFileAtomic(file, content)
  }
  warnings.push(`${label} had a trailing incomplete line; truncated${backup ? ` after backup ${basename(backup)}` : ''}`)
  return { records: before.map(entry => entry.value), state: 'tail-truncated' }
}

function activeMemberIdForTurn(state, turn) {
  const active = state.room.members
    .filter(member => member.status === 'thinking' || member.status === 'running-tool' || member.status === 'waiting-approval')
    .map(member => member.id)
  if (active.length === 1) return active[0]
  return turn.mode === 'serial' && active.length > 0 ? active[0] : undefined
}

export class HubStore {
  constructor({ config, getService, logger }) {
    this.config = config
    this.getService = typeof getService === 'function' ? getService : () => undefined
    this.logger = logger
    this.dataDir = config.dataDir
    this.versionFile = join(config.dataDir, VERSION_FILE)
    this.indexFile = join(config.dataDir, ROOMS_INDEX)
    this.roomsDir = join(config.dataDir, ROOMS_DIR)
    this.homesDir = join(config.dataDir, HOMES_DIR)
    this.logsDir = join(config.dataDir, LOGS_DIR)
    this.log = new HubLog(config.dataDir, logger)
    this.rooms = new Map()
    this.index = []
    this.idempotencyBudget = new IdempotencyBudget()
    this.createdRequests = new Map()
    this.deletedRequests = new Map()
    this.createdRequestsBlocked = false
    this.knownWorkspaceStates = new Map()
    this.staleRuntimeNotified = new Set()
    this.blockedTurnMembers = new Map()
    this.roomOperationTails = new Map()
    this.warnings = []
    this.firstBoot = false
    this.indexCorrupt = false
    this.indexRebuilt = false
    this.locked = false
    this.lockInfo = undefined
    this.lockSelf = undefined
    this.lockAcquired = false
    this.closed = false
    this.queue = Promise.resolve()
    this.logReady = false
    this.runtime = null
    this.approvalSweepTimer = null
    this.nextQueueSeq = 0
    this.reconcileWarnings = []
    this.reconcileDismissed = new Set()
    this.cleanupTasks = []
    this.reconcileProbeCursor = 0
    this.reconcileProbeTruncations = 0
  }

  async loadReconcileState() {
    let read
    try {
      read = await readJsonMaybe(join(this.dataDir, RECONCILE_STATE_FILE), MAX_RECONCILE_STATE_BYTES)
    } catch (error) {
      if (error instanceof SyntaxError || error?.code === 'EFBIG') {
        this.warnings.push('reconcile-state.json is corrupt or oversized; startup reconciliation record ignored')
        return
      }
      throw error
    }
    if (!read.exists) return
    if (!isPlainObject(read.value)) {
      this.warnings.push('reconcile-state.json is invalid; startup reconciliation record ignored')
      return
    }
    const warnings = Array.isArray(read.value.warnings)
      ? read.value.warnings
        .filter(item => typeof item === 'string' && item.length > 0)
        .map(item => sanitizeLogLine(item, '启动对账告警', 400))
        .filter(Boolean)
        .slice(-RECONCILE_WARNINGS_LIMIT)
      : []
    const dismissed = Array.isArray(read.value.dismissedTemporaryRecords)
      ? read.value.dismissedTemporaryRecords
        .filter(item => typeof item === 'string' && RECORD_TOKEN_RE.test(item))
        .slice(-RECONCILE_DISMISSED_LIMIT)
      : []
    this.reconcileWarnings = warnings
    this.reconcileDismissed = new Set(dismissed)
    const cleanupTasks = []
    const seenCleanupIds = new Set()
    if (Array.isArray(read.value.cleanupTasks)) {
      for (const raw of read.value.cleanupTasks) {
        const fields = cleanupTaskFields(raw)
        if (!fields) continue
        const { kind, roomId, memberId, sessionId } = fields
        const id = cleanupTaskId(raw, fields)
        if (seenCleanupIds.has(id)) continue
        seenCleanupIds.add(id)
        const task = {
          id,
          kind,
          attempts: Number.isInteger(raw.attempts) && raw.attempts > 0 ? raw.attempts : 0,
        }
        if (roomId) task.roomId = roomId
        if (memberId) task.memberId = memberId
        if (sessionId) task.sessionId = sessionId
        if (typeof raw.lastError === 'string' && raw.lastError) {
          const lastError = sanitizeLogLine(raw.lastError, '', 200)
          if (lastError) task.lastError = lastError
        }
        if (typeof raw.createdAt === 'string') task.createdAt = raw.createdAt
        if (typeof raw.updatedAt === 'string') task.updatedAt = raw.updatedAt
        cleanupTasks.push(task)
        if (cleanupTasks.length >= CLEANUP_TASKS_LIMIT) break
      }
    }
    this.cleanupTasks = cleanupTasks
    for (const warning of warnings) {
      if (!this.warnings.includes(warning)) this.warnings.push(warning)
    }
  }

  reconcileStatePayload() {
    return {
      warnings: this.reconcileWarnings,
      dismissedTemporaryRecords: [...this.reconcileDismissed],
      cleanupTasks: this.cleanupTasks,
    }
  }

  listCleanupTasks() {
    return this.cleanupTasks.map(task => ({ ...task }))
  }

  hasPendingWork({ ignoreCleanupKinds = [] } = {}) {
    const ignored = new Set(Array.isArray(ignoreCleanupKinds) ? ignoreCleanupKinds : [])
    if (this.cleanupTasks.some(task => !ignored.has(task.kind))) return true
    for (const state of this.rooms.values()) {
      if (state.approvals?.some(item => item.status === 'pending')) return true
      if (state.turns?.some(turn => isUnfinishedTurn(turn))) return true
    }
    return false
  }

  async persistCleanupState() {
    if (this.locked || this.indexCorrupt) return false
    try {
      await writeJsonAtomic(join(this.dataDir, RECONCILE_STATE_FILE), this.reconcileStatePayload())
      return true
    } catch (error) {
      this.warnings.push(`reconcile-state.json 持久化失败: ${error?.code ?? 'error'}`)
      return false
    }
  }

  async addCleanupTask(input) {
    const raw = isPlainObject(input) ? input : {}
    const fields = cleanupTaskFields(raw)
    if (!fields) return false
    const { kind, roomId, memberId, sessionId } = fields
    const id = cleanupTaskId(raw, fields)
    return this.enqueue(async () => {
      const stamp = now()
      let task = this.cleanupTasks.find(item => item.id === id)
      if (task && task.kind !== kind) return false
      if (!task) {
        task = {
          id,
          kind,
          attempts: 0,
          createdAt: stamp,
          ...(roomId ? { roomId } : {}),
          ...(memberId ? { memberId } : {}),
          ...(sessionId ? { sessionId } : {}),
        }
        this.cleanupTasks.push(task)
        while (this.cleanupTasks.length > CLEANUP_TASKS_LIMIT) this.cleanupTasks.shift()
      }
      const error = typeof raw.error === 'string' && raw.error ? sanitizeLogLine(raw.error, '', 200) : ''
      if (error) task.lastError = error
      task.updatedAt = stamp
      return this.persistCleanupState()
    })
  }

  async removeCleanupTask(id) {
    if (typeof id !== 'string' || !id) return false
    return this.enqueue(async () => {
      const before = this.cleanupTasks.length
      this.cleanupTasks = this.cleanupTasks.filter(task => task.id !== id)
      if (this.cleanupTasks.length === before) return false
      return this.persistCleanupState()
    })
  }

  /**
   * After an archive-session succeeds (from any path), drop every queued
   * archive task for that session so it cannot be re-archived on a later
   * reconcile tick. Returns true when there was nothing to remove.
   */
  async removeArchiveCleanupTasks(sessionId) {
    if (typeof sessionId !== 'string' || !RECORD_TOKEN_RE.test(sessionId)) return false
    return this.enqueue(async () => {
      const before = this.cleanupTasks.length
      this.cleanupTasks = this.cleanupTasks.filter(task => !(task.kind === 'archive-session' && task.sessionId === sessionId))
      if (this.cleanupTasks.length === before) return true
      return this.persistCleanupState()
    })
  }

  async updateCleanupTask(id, patch) {
    if (typeof id !== 'string' || !id) return false
    return this.enqueue(async () => {
      const task = this.cleanupTasks.find(item => item.id === id)
      if (!task) return false
      const value = isPlainObject(patch) ? patch : {}
      if (Number.isInteger(value.attempts) && value.attempts >= 0) task.attempts = value.attempts
      if (typeof value.lastError === 'string') {
        const message = sanitizeLogLine(value.lastError, '', 200)
        if (message) task.lastError = message
      }
      task.updatedAt = now()
      return this.persistCleanupState()
    })
  }

  /**
   * Persist a startup-reconciliation warning (e.g. an orphan ACP pid) so it
   * survives restarts until the operator clears it, and keep it in the
   * current bootstrap startupWarnings.
   */
  async persistReconcileWarning(text) {
    return this.enqueue(async () => {
      const message = sanitizeLogLine(text, '启动对账告警', 400)
      if (!message) return false
      this.reconcileWarnings = this.reconcileWarnings.filter(item => item !== message)
      this.reconcileWarnings.push(message)
      while (this.reconcileWarnings.length > RECONCILE_WARNINGS_LIMIT) this.reconcileWarnings.shift()
      if (!this.warnings.includes(message)) this.warnings.push(message)
      if (this.locked || this.indexCorrupt) return false
      try {
        await writeJsonAtomic(join(this.dataDir, RECONCILE_STATE_FILE), this.reconcileStatePayload())
        return true
      } catch (error) {
        this.warnings.push(`reconcile-state.json 持久化失败: ${error?.code ?? 'error'}`)
        return false
      }
    })
  }

  /** One-shot marker for a temporary ACP record whose room is read-only at startup. */
  async dismissTemporaryAcpRecord(recordId) {
    if (typeof recordId !== 'string' || !RECORD_TOKEN_RE.test(recordId)) return false
    return this.enqueue(async () => {
      if (this.reconcileDismissed.has(recordId)) return false
      this.reconcileDismissed.add(recordId)
      while (this.reconcileDismissed.size > RECONCILE_DISMISSED_LIMIT) {
        this.reconcileDismissed.delete(this.reconcileDismissed.values().next().value)
      }
      if (this.locked || this.indexCorrupt) return false
      try {
        await writeJsonAtomic(join(this.dataDir, RECONCILE_STATE_FILE), this.reconcileStatePayload())
        return true
      } catch (error) {
        this.reconcileDismissed.delete(recordId)
        this.warnings.push(`reconcile-state.json 持久化失败: ${error?.code ?? 'error'}`)
        return false
      }
    })
  }

  isTemporaryAcpRecordDismissed(recordId) {
    return typeof recordId === 'string' && this.reconcileDismissed.has(recordId)
  }

  /**
   * Report the `.orphan` quarantine directory when it exceeds its soft limit.
   * Archives are never removed automatically; manual review decides what to delete.
   */
  async reportOrphans() {
    const orphansDir = join(this.roomsDir, ORPHANS_DIR)
    let entries
    try {
      entries = await readdir(orphansDir, { withFileTypes: true })
    } catch {
      return
    }
    let count = 0
    for (const entry of entries) {
      if (entry.isDirectory()) count += 1
    }
    if (count <= ORPHANS_LIMIT) return
    this.warnings.push(
      `orphan room archives exceed soft limit: ${count} present in rooms/${ORPHANS_DIR}; automatic removal is disabled, review and delete manually`,
    )
  }

  tombstoneToken(kind, key) {
    return `store:idempotency:${kind}:${key}`
  }

  registerTombstoneBudget() {
    for (const [requestId, entry] of this.deletedRequests) {
      this.idempotencyBudget.add(this.tombstoneToken('deleted', requestId), idempotencyTombstoneBytes(entry), { evictable: false })
    }
    for (const [key, entry] of this.createdRequests) {
      this.idempotencyBudget.add(this.tombstoneToken('created', key), idempotencyTombstoneBytes(entry), { evictable: false })
    }
  }

  removeDeletedRequest(requestId) {
    if (!this.deletedRequests.delete(requestId)) return false
    this.idempotencyBudget.remove(this.tombstoneToken('deleted', requestId))
    return true
  }

  rememberDeletedRequest(requestId, entry) {
    this.deletedRequests.delete(requestId)
    this.deletedRequests.set(requestId, entry)
    while (this.deletedRequests.size > DELETED_REQUEST_LIMIT) {
      const oldest = this.deletedRequests.keys().next().value
      this.deletedRequests.delete(oldest)
      this.idempotencyBudget.remove(this.tombstoneToken('deleted', oldest))
    }
    this.idempotencyBudget.add(this.tombstoneToken('deleted', requestId), idempotencyTombstoneBytes(entry), { evictable: false })
  }

  getCreatedRequestTombstone(key) {
    const entry = this.createdRequests.get(key)
    if (!entry) return null
    if (requestLogExpired(entry.at)) {
      this.createdRequests.delete(key)
      this.idempotencyBudget.remove(this.tombstoneToken('created', key))
      return null
    }
    return entry
  }

  async persistCreatedRequests(entries = this.createdRequests) {
    if (this.createdRequestsBlocked) {
      this.log.warn('created-requests.json is unreadable; create idempotency persistence skipped')
      return
    }
    await writeJsonAtomic(join(this.dataDir, CREATED_REQUESTS_FILE), Object.fromEntries(entries))
  }

  async rememberCreatedRequestTombstonePersisted(key, entry) {
    const nowMs = Date.now()
    const next = new Map()
    for (const [existingKey, existing] of this.createdRequests) {
      if (!requestLogExpired(existing?.at, nowMs)) next.set(existingKey, existing)
    }
    next.delete(key)
    next.set(key, entry)
    while (next.size > CREATED_REQUEST_LIMIT) next.delete(next.keys().next().value)
    await this.persistCreatedRequests(next)
    for (const existingKey of this.createdRequests.keys()) {
      if (!next.has(existingKey)) {
        this.idempotencyBudget.remove(this.tombstoneToken('created', existingKey))
      }
    }
    for (const [nextKey, nextEntry] of next) {
      if (this.createdRequests.get(nextKey) === nextEntry) continue
      this.idempotencyBudget.add(this.tombstoneToken('created', nextKey), idempotencyTombstoneBytes(nextEntry), { evictable: false })
    }
    this.createdRequests = next
  }

  notifyRuntime(type, payload) {
    const runtime = this.runtime
    if (!runtime || typeof runtime.notify !== 'function') return
    queueMicrotask(() => {
      try { runtime.notify(type, payload) } catch (error) {
        this.log.warn(`runtime notify failed type=${type}: ${error?.code ?? 'error'}`)
      }
    })
  }

  async withRoomOperation(roomId, operation) {
    const previous = this.roomOperationTails.get(roomId) ?? Promise.resolve()
    let release
    const current = new Promise(resolve => { release = resolve })
    this.roomOperationTails.set(roomId, current)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (this.roomOperationTails.get(roomId) === current) this.roomOperationTails.delete(roomId)
    }
  }

  notifyRuntimeKickAll() {
    for (const id of this.rooms.keys()) {
      this.notifyRuntime('kick', { roomId: id })
    }
  }

  roomIds() {
    return [...this.rooms.keys()]
  }

  /** Rooms whose queued serial turns wait on the same lock key. */
  roomIdsForLock(lockKey) {
    if (!lockKey) return []
    if (this.config.lockScope === 'room') return this.rooms.has(lockKey) ? [lockKey] : []
    return [...this.rooms.values()]
      .filter(state => state.room?.workspaceId === lockKey)
      .map(state => state.id)
  }

  /** Run a domain operation through the single-writer queue. */
  enqueue(fn) {
    if (this.closed) return Promise.reject(new HubError(ErrorCodes.STORAGE_ERROR, 'store is closed', 503))
    const enqueuedAt = Date.now()
    const run = this.queue.then(async () => {
      const waited = Date.now() - enqueuedAt
      if (waited > 10000) {
        try {
          this.log.warn(`store queue waited ${waited}ms before running an operation`)
        } catch {
          // log delivery must never break the queue
        }
      }
      return fn()
    })
    this.queue = run.then(() => {}, () => {})
    return run
  }

  async init() {
    setFsWarnSink(message => {
      this.warnings.push(message)
      if (this.logReady) {
        try {
          this.log.warn(message)
        } catch {
          // log delivery must never break a filesystem warning
        }
      }
    })
    // Do not chmod an existing data directory before we know whether another
    // instance holds the lock: a locked second instance must not write to the data dir.
    if (!(await pathExists(this.dataDir))) await ensureDir(this.dataDir, 0o700, { strict: true })
    const preProblem = dataDirSecurityProblem(this.dataDir, { requireExists: true })
    if (preProblem) {
      throw new HubError(ErrorCodes.STORAGE_ERROR, `数据目录安全校验失败：${preProblem}`, 500)
    }

    const lock = await acquireLock(this.dataDir)
    this.locked = lock.locked
    this.lockInfo = lock.lock
    this.lockAcquired = lock.acquired
    if (lock.acquired) this.lockSelf = lock.lock
    for (const warning of lock.warnings) this.warnings.push(warning)
    if (!this.locked) {
      const postProblem = dataDirSecurityProblem(this.dataDir, { requireExists: true })
      if (postProblem) {
        if (lock.acquired && this.lockSelf) await releaseLock(this.dataDir, this.lockSelf).catch(() => {})
        this.lockAcquired = false
        throw new HubError(ErrorCodes.STORAGE_ERROR, `数据目录安全校验失败：${postProblem}`, 500)
      }
    }
    const writable = !this.locked
    // A corrupt room index makes this a read-only session: skip all startup writes,
    // including log creation and permission hardening, to guarantee zero disk writes.
    const indexPreCorrupt = await this.indexLooksCorrupt()
    if (this.locked) {
      // Second instance: never initialize or append the shared hub.log in the data directory.
      this.log.enabled = false
      const message = `another instance holds the data directory (pid=${lock.lock?.pid})`
      this.warnings.push(message)
      this.logger?.warn?.(message)
    } else if (indexPreCorrupt) {
      this.log.enabled = false
      this.logger?.warn?.('agent-hub: rooms.json is corrupt; startup writes are disabled for this session')
    } else {
      await this.log.init()
      this.logReady = true
      await ensureDir(this.roomsDir, 0o700, { strict: true })
      await ensureDir(this.homesDir, 0o700, { strict: true })
      await ensureDir(this.logsDir, 0o700, { strict: true })
    }

    let version
    try {
      version = await readJsonMaybe(this.versionFile, MAX_VERSION_FILE_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG') {
        throw new HubError(
          ErrorCodes.INTERNAL_ERROR,
          '数据目录 version.json 超过大小上限，已拒绝降级',
          500,
          { reason: 'version-oversized' },
        )
      }
      if (!(error instanceof SyntaxError)) throw error
      throw new HubError(
        ErrorCodes.INTERNAL_ERROR,
        '数据目录 version.json 损坏，已拒绝降级',
        500,
        { reason: 'version-corrupt' },
      )
    }
    if (!version.exists) {
      const hasData = await this.hasExistingData()
      if (hasData) {
        throw new HubError(
          ErrorCodes.INTERNAL_ERROR,
          '数据目录缺少 version.json 但已有数据，已拒绝启动',
          500,
          { reason: 'version-missing' },
        )
      }
      this.firstBoot = true
      if (writable) await writeJsonAtomic(this.versionFile, { schema: SCHEMA_VERSION, createdAt: now() })
    } else {
      const value = version.value
      if (!isPlainObject(value) || value.schema !== SCHEMA_VERSION) {
        throw new HubError(
          ErrorCodes.INTERNAL_ERROR,
          '数据目录版本不兼容，已拒绝降级',
          500,
          { reason: 'version-unsupported', schema: isPlainObject(value) ? value.schema : null },
        )
      }
    }

    await this.loadRooms(writable)
    await this.loadReconcileState()
    try {
      const deleted = await readJsonMaybe(join(this.dataDir, DELETED_ROOMS_FILE), MAX_ROOM_JSON_BYTES)
      if (deleted.exists && isPlainObject(deleted.value)) {
        const nowMs = Date.now()
        for (const [requestId, entry] of Object.entries(deleted.value)) {
          if (typeof requestId !== 'string' || !isPlainObject(entry)) continue
          if (typeof entry.roomId !== 'string' || !isPlainObject(entry.result)) continue
          const at = typeof entry.at === 'string' ? entry.at : now()
          if (requestLogExpired(at, nowMs)) continue
          this.deletedRequests.set(requestId, {
            roomId: entry.roomId,
            result: { ...entry.result },
            at,
          })
        }
        while (this.deletedRequests.size > DELETED_REQUEST_LIMIT) {
          this.deletedRequests.delete(this.deletedRequests.keys().next().value)
        }
      } else if (deleted.exists) {
        this.warnings.push('deleted-rooms.json is invalid; delete idempotency records ignored')
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        this.warnings.push('deleted-rooms.json is corrupt; delete idempotency records ignored')
      } else if (error?.code === 'EFBIG') {
        this.warnings.push('deleted-rooms.json exceeds the size limit; delete idempotency records ignored')
      } else {
        throw error
      }
    }
    try {
      const createdFile = join(this.dataDir, CREATED_REQUESTS_FILE)
      const created = await readJsonMaybe(createdFile, MAX_CREATED_REQUESTS_BYTES)
      if (created.exists && isPlainObject(created.value)) {
        const nowMs = Date.now()
        for (const [key, entry] of Object.entries(created.value)) {
          if (typeof key !== 'string' || !isPlainObject(entry)) continue
          if (entry.kind !== 'room' && entry.kind !== 'member') continue
          if (typeof entry.requestId !== 'string' || entry.requestId.length === 0) continue
          if (typeof entry.roomId !== 'string' || !isPlainObject(entry.canonical)) continue
          if (entry.kind === 'member' && typeof entry.memberId !== 'string') continue
          const expectedKey = entry.kind === 'room'
            ? createdRoomTombstoneKey(entry.requestId)
            : createdMemberTombstoneKey(entry.roomId, entry.requestId)
          if (key !== expectedKey) continue
          const at = typeof entry.at === 'string' ? entry.at : now()
          if (requestLogExpired(at, nowMs)) continue
          this.createdRequests.set(key, {
            kind: entry.kind,
            requestId: entry.requestId,
            roomId: entry.roomId,
            ...(entry.kind === 'member' ? { memberId: entry.memberId } : {}),
            canonical: clone(entry.canonical),
            at,
          })
        }
        while (this.createdRequests.size > CREATED_REQUEST_LIMIT) {
          this.createdRequests.delete(this.createdRequests.keys().next().value)
        }
      } else if (created.exists) {
        const quarantined = writable && !this.indexCorrupt
          ? await quarantineFile(createdFile, 'invalid').catch(() => undefined)
          : undefined
        if (!quarantined) this.createdRequestsBlocked = true
        this.warnings.push(`created-requests.json is invalid; create idempotency records ignored${quarantined ? ` (kept ${basename(quarantined)})` : ' (file kept in place; writes skipped)'}`)
      }
    } catch (error) {
      const createdFile = join(this.dataDir, CREATED_REQUESTS_FILE)
      const corrupt = error instanceof SyntaxError
      const oversized = error?.code === 'EFBIG'
      if (!corrupt && !oversized) {
        // Transient or permission read failures must never quarantine a
        // possibly valid file; keep it in place and skip idempotency writes.
        this.createdRequestsBlocked = true
        this.warnings.push(`created-requests.json read failed; create idempotency records ignored${error?.code ? ` (${error.code})` : ''} (file kept in place; writes skipped)`)
      } else {
        const tag = oversized ? 'oversized' : 'corrupt'
        const quarantined = writable && !this.indexCorrupt
          ? await quarantineFile(createdFile, tag).catch(() => undefined)
          : undefined
        if (!quarantined) this.createdRequestsBlocked = true
        const detail = quarantined ? ` (kept ${basename(quarantined)})` : ' (file kept in place; writes skipped)'
        if (corrupt) {
          this.warnings.push(`created-requests.json is corrupt; create idempotency records ignored${detail}`)
        } else {
          this.warnings.push(`created-requests.json exceeds the size limit; create idempotency records ignored${detail}`)
        }
      }
    }
    this.registerTombstoneBudget()
    if (writable && !this.indexCorrupt) await this.reportOrphans()
    if (writable && !this.indexCorrupt) await hardenTree(this.dataDir)
    if (writable && !this.indexCorrupt) this.startApprovalSweep()
  }

  approvalTimeoutMs() {
    const value = this.config?.approvalTimeoutMs
    return Number.isFinite(value) && value > 0 ? value : 300000
  }

  /** Hub-owned expiry sweep so pending approvals expire even without activity. */
  startApprovalSweep() {
    if (this.approvalSweepTimer || this.closed) return
    const interval = Math.max(250, Math.min(30000, Math.floor(this.approvalTimeoutMs() / 2)))
    this.approvalSweepTimer = setInterval(() => {
      void this.enqueue(async () => {
        for (const state of this.rooms.values()) {
          if (this.closed) return
          try {
            const ws = await this.workspaceStateFor(state.room)
            if (ws === 'unavailable') continue
            if (this.getReadonly(state, ws)) continue
            await this.expireApprovalsInternal(state)
          } catch (error) {
            this.log.warn(`approval sweep skipped room=${state.id}: ${error?.code ?? 'error'}`)
          }
        }
      }).catch(() => {})
    }, interval)
    this.approvalSweepTimer.unref?.()
  }

  /** Cheap pre-check so a corrupt index skips log/dir writes before loadRooms parses it. */
  async indexLooksCorrupt() {
    let text
    try {
      text = await readTextLimitedMaybe(this.indexFile, MAX_INDEX_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG') return true
      throw error
    }
    if (text === undefined) return false
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return true
    }
    if (!Array.isArray(parsed)) return true
    return parsed.some(entry => !isPlainObject(entry) || !validId(entry.roomId))
  }

  async hasExistingData() {
    if (await pathExists(join(this.dataDir, 'definitions.json'))) return true
    if (await pathExists(join(this.dataDir, 'definitions.sha256'))) return true
    if (await pathExists(this.indexFile)) return true
    for (const dir of [this.roomsDir, this.homesDir, this.logsDir]) {
      try {
        const entries = await readdir(dir)
        if (entries.length > 0) return true
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    return false
  }

  async close() {
    if (this.closed) return
    this.closed = true
    if (this.approvalSweepTimer) {
      clearInterval(this.approvalSweepTimer)
      this.approvalSweepTimer = null
    }
    await this.queue.catch(() => {})
    if (this.lockAcquired && this.lockSelf) {
      await releaseLock(this.dataDir, this.lockSelf).catch(() => {})
      this.lockAcquired = false
    }
  }

  // ---------- loading / reconciliation ----------

  async roomDirHasDeletingMarker(dirName) {
    try {
      await lstat(join(this.roomsDir, dirName, ROOM_DELETING_FILE))
      return true
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
      throw error
    }
  }

  async roomDirLooksLoadable(dirName) {
    let read
    try {
      read = await readJsonMaybe(join(this.roomsDir, dirName, ROOM_FILE), MAX_ROOM_FILE_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG' || error instanceof SyntaxError) return false
      throw error
    }
    if (!read.exists || read.corrupt) return false
    const room = normalizeRoom(read.value)
    return !!room && room.id === dirName
  }

  async moveRoomDirToOrphans(dirName) {
    const orphansDir = join(this.roomsDir, ORPHANS_DIR)
    await ensureDir(orphansDir, 0o700, { strict: true })
    const target = join(orphansDir, `${dirName}-${makeId()}`)
    await rename(join(this.roomsDir, dirName), target)
    return basename(target)
  }

  async loadRooms(writable) {
    const dirNames = await this.listRoomDirs()
    let indexEntries = []
    let indexRead
    let indexOversized = false
    try {
      indexRead = await readTextLimitedMaybe(this.indexFile, MAX_INDEX_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG') {
        indexOversized = true
        indexRead = undefined
      } else {
        throw error
      }
    }
    let indexUsable = false
    if (indexRead === undefined) {
      if (indexOversized) {
        this.indexCorrupt = true
        this.log.enabled = false
        this.warnings.push('rooms.json exceeds the size limit; loaded room data read-only for this session (startup writes skipped)')
      } else if (dirNames.length > 0) {
        this.indexRebuilt = true
        this.warnings.push('rooms.json was missing; rebuilt the room index from room directories')
      }
    } else {
      let parsed
      try {
        parsed = JSON.parse(indexRead)
      } catch {
        parsed = undefined
      }
      if (!Array.isArray(parsed)) {
        this.indexCorrupt = true
        this.log.enabled = false
        this.warnings.push('rooms.json was corrupt; loaded room data read-only for this session (startup writes skipped)')
        // Rebuild entries from room directories / room.json below.
      } else {
        indexUsable = true
        for (const entry of parsed) {
          if (!isPlainObject(entry) || !validId(entry.roomId)) {
            this.indexCorrupt = true
            continue
          }
          indexEntries.push({
            roomId: entry.roomId,
            workspaceId: typeof entry.workspaceId === 'string' ? entry.workspaceId : '',
            workspacePath: typeof entry.workspacePath === 'string' ? entry.workspacePath : '',
            title: typeof entry.title === 'string' ? entry.title : '未命名房间',
            createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : now(),
            updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : now(),
            ...(entry.missing === true ? { missing: true } : {}),
          })
        }
        if (this.indexCorrupt) {
          this.log.enabled = false
          this.warnings.push('rooms.json contained invalid entries; they were ignored and the session is read-only (startup writes skipped)')
        }
      }
    }

    const indexById = new Map()
    for (const entry of indexEntries) indexById.set(entry.roomId, entry)
    const loadWritable = writable && !this.indexCorrupt

    const loadMissingDirRoom = (entry) => {
      this.rooms.set(entry.roomId, {
        id: entry.roomId,
        dir: join(this.roomsDir, entry.roomId),
        room: {
          id: entry.roomId,
          workspaceId: entry.workspaceId,
          workspacePath: entry.workspacePath,
          title: entry.title,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          rev: 0,
          settings: defaultSettings(),
          members: [],
          activeTurnId: null,
          pendingApprovalIds: [],
        },
        messages: [],
        nextSeq: 0,
        turns: [],
        approvals: [],
        handoffs: [],
        readonly: { reason: 'missing-data-dir', message: '房间数据目录缺失，房间只读' },
        missingDir: true,
      })
      this.warnings.push(`room ${entry.roomId} data directory is missing; loaded read-only`)
    }

    if (indexUsable) {
      // rooms.json is authoritative: only indexed rooms are loaded.
      for (const dirName of dirNames) {
        if (!UUID_RE.test(dirName)) {
          this.warnings.push(`ignored unexpected directory in rooms/: ${dirName}`)
          continue
        }
        if (indexById.has(dirName)) continue
        const dirPath = join(this.roomsDir, dirName)
        if (await this.roomDirHasDeletingMarker(dirName)) {
          if (loadWritable) {
            try {
              await removeTree(dirPath)
              this.warnings.push(`removed room directory with delete marker left by interrupted delete: ${dirName}`)
            } catch (error) {
              this.warnings.push(`failed to remove room directory with delete marker: ${dirName} (${error?.code ?? 'error'})`)
            }
          } else {
            this.warnings.push(`unindexed room directory has a delete marker; not cleaned in read-only mode: ${dirName}`)
          }
          continue
        }
        if (!loadWritable) {
          this.warnings.push(`ignored unindexed room directory in rooms/: ${dirName}`)
          continue
        }
        if (await this.roomDirLooksLoadable(dirName)) {
          this.rooms.set(dirName, await this.loadRoomDir(dirName, {
            writable: loadWritable,
            indexEntry: undefined,
          }))
          this.warnings.push(`recovered unindexed room directory from room.json: ${dirName}`)
        } else {
          try {
            const keptName = await this.moveRoomDirToOrphans(dirName)
            this.warnings.push(`moved unindexed room directory without valid room.json to ${ROOMS_DIR}/${ORPHANS_DIR}/: ${dirName} -> ${keptName}`)
          } catch (error) {
            this.warnings.push(`failed to move unindexed room directory to ${ROOMS_DIR}/${ORPHANS_DIR}/: ${dirName} (${error?.code ?? 'error'})`)
          }
        }
      }
      const dirSet = new Set(dirNames)
      for (const entry of indexEntries) {
        if (dirSet.has(entry.roomId)) {
          if (loadWritable && await this.roomDirHasDeletingMarker(entry.roomId)) {
            try {
              await unlink(join(this.roomsDir, entry.roomId, ROOM_DELETING_FILE))
              this.warnings.push(`cleared stale delete marker for indexed room: ${entry.roomId}`)
            } catch (error) {
              this.warnings.push(`failed to clear stale delete marker for indexed room: ${entry.roomId} (${error?.code ?? 'error'})`)
            }
          }
          this.rooms.set(entry.roomId, await this.loadRoomDir(entry.roomId, {
            writable: loadWritable,
            indexEntry: entry,
          }))
        } else {
          loadMissingDirRoom(entry)
        }
      }
    } else {
      // rooms.json is missing or unparseable: reconcile from room directories.
      const skippedDirs = new Set()
      for (const dirName of dirNames) {
        if (!UUID_RE.test(dirName)) {
          this.warnings.push(`ignored unexpected directory in rooms/: ${dirName}`)
          continue
        }
        if (await this.roomDirHasDeletingMarker(dirName)) {
          skippedDirs.add(dirName)
          if (loadWritable) {
            try {
              await removeTree(join(this.roomsDir, dirName))
              this.warnings.push(`removed room directory with delete marker left by interrupted delete: ${dirName}`)
            } catch (error) {
              this.warnings.push(`failed to remove room directory with delete marker: ${dirName} (${error?.code ?? 'error'})`)
            }
          } else {
            this.warnings.push(`room directory has a delete marker; not cleaned in read-only mode: ${dirName}`)
          }
          continue
        }
        this.rooms.set(dirName, await this.loadRoomDir(dirName, {
          writable: loadWritable,
          indexEntry: indexById.get(dirName),
        }))
      }
      const dirSet = new Set(dirNames)
      for (const entry of indexEntries) {
        if (dirSet.has(entry.roomId) || skippedDirs.has(entry.roomId)) continue
        loadMissingDirRoom(entry)
      }
    }

    const seenRequestIds = new Map()
    for (const state of this.rooms.values()) {
      const requestId = state.room.createdRequestId
      if (typeof requestId !== 'string') continue
      if (seenRequestIds.has(requestId)) {
        this.warnings.push(`duplicate createdRequestId ${requestId} for rooms ${seenRequestIds.get(requestId)} and ${state.id}`)
      } else {
        seenRequestIds.set(requestId, state.id)
      }
    }

    // Reconcile and persist the index.
    const rebuilt = []
    const seen = new Set()
    for (const state of this.rooms.values()) {
      seen.add(state.id)
      rebuilt.push({ ...roomSummary(state.room, { missing: state.missingDir === true }) })
    }
    for (const entry of indexEntries) {
      if (seen.has(entry.roomId)) continue
      rebuilt.push({ ...entry, missing: true })
    }
    // Keep index order stable: existing index entries first.
    const ordered = []
    const byId = new Map(rebuilt.map(entry => [entry.roomId, entry]))
    for (const entry of indexEntries) {
      const value = byId.get(entry.roomId)
      if (value) {
        ordered.push(value)
        byId.delete(entry.roomId)
      }
    }
    for (const entry of rebuilt) {
      if (byId.has(entry.roomId)) ordered.push(entry)
    }
    const changed = this.indexChanged(indexEntries, ordered)
    this.index = ordered
    if (changed && (writable || this.indexRebuilt || this.indexCorrupt)) {
      if (loadWritable) await writeJsonAtomic(this.indexFile, this.index)
      if (!this.indexCorrupt && !this.indexRebuilt && changed) this.indexRebuilt = true
    }
    if (this.indexRebuilt) this.warnings.push('room index was rebuilt from the existing room data')
  }

  indexChanged(oldEntries, newEntries) {
    if (oldEntries.length !== newEntries.length) return true
    for (let i = 0; i < oldEntries.length; i++) {
      const a = oldEntries[i]
      const b = newEntries[i]
      for (const key of ['roomId', 'workspaceId', 'workspacePath', 'title', 'createdAt', 'updatedAt']) {
        if (a[key] !== b[key]) return true
      }
      if ((a.missing === true) !== (b.missing === true)) return true
    }
    return false
  }

  async listRoomDirs() {
    try {
      const entries = await readdir(this.roomsDir, { withFileTypes: true })
      return entries
        .filter(entry => entry.isDirectory() && entry.name !== ORPHANS_DIR)
        .map(entry => entry.name)
        .sort()
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
  }

  async loadRoomDir(roomId, { writable, indexEntry }) {
    const dir = join(this.roomsDir, roomId)
    const warnings = []
    const state = {
      id: roomId,
      dir,
      room: null,
      messages: [],
      nextSeq: 0,
      turns: [],
      approvals: [],
      handoffs: [],
      readonly: null,
      missingDir: false,
    }
    const roomFile = join(dir, ROOM_FILE)
    let roomRead
    let roomOversized = false
    try {
      roomRead = await readJsonMaybe(roomFile, MAX_ROOM_FILE_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG') {
        roomOversized = true
        roomRead = { exists: true, corrupt: true }
      } else if (error instanceof SyntaxError) {
        roomRead = { exists: true, corrupt: true }
      } else {
        throw error
      }
    }
    if (roomOversized) {
      const fallback = indexEntry || {}
      state.room = {
        id: roomId,
        workspaceId: typeof fallback.workspaceId === 'string' ? fallback.workspaceId : '',
        workspacePath: typeof fallback.workspacePath === 'string' ? fallback.workspacePath : '',
        title: typeof fallback.title === 'string' ? fallback.title : '未命名房间',
        createdAt: typeof fallback.createdAt === 'string' ? fallback.createdAt : now(),
        updatedAt: typeof fallback.updatedAt === 'string' ? fallback.updatedAt : now(),
        rev: 0,
        settings: defaultSettings(),
        members: [],
        activeTurnId: null,
        pendingApprovalIds: [],
      }
      state.readonly = { reason: 'oversized-room', message: 'room.json 超过体积上限，房间只读' }
      this.warnings.push(`room ${roomId} room.json exceeds the size limit; loaded read-only`)
    }
    if (roomOversized) {
      // state.room/readonly already set above
    } else if (!roomRead.exists) {
      const fallback = indexEntry || {}
      state.room = {
        id: roomId,
        workspaceId: typeof fallback.workspaceId === 'string' ? fallback.workspaceId : '',
        workspacePath: typeof fallback.workspacePath === 'string' ? fallback.workspacePath : '',
        title: typeof fallback.title === 'string' ? fallback.title : '未命名房间',
        createdAt: typeof fallback.createdAt === 'string' ? fallback.createdAt : now(),
        updatedAt: typeof fallback.updatedAt === 'string' ? fallback.updatedAt : now(),
        rev: 0,
        settings: defaultSettings(),
        members: [],
        activeTurnId: null,
        pendingApprovalIds: [],
      }
      state.readonly = { reason: 'corrupt-room', message: '房间数据文件 room.json 缺失，房间只读' }
      this.warnings.push(`room ${roomId} is missing room.json; loaded read-only`)
    }
    const rawRoom = roomOversized || !roomRead.exists || roomRead.corrupt ? undefined : roomRead.value
    let room = rawRoom === undefined ? null : normalizeRoom(rawRoom, indexEntry, this.warnings)
    if (state.readonly === null && (!room || room.id !== roomId)) {
      const quarantined = writable
        ? await quarantineFile(roomFile, 'corrupt').catch(() => undefined)
        : undefined
      const fallback = indexEntry || {}
      state.room = {
        id: roomId,
        workspaceId: typeof fallback.workspaceId === 'string' ? fallback.workspaceId : '',
        workspacePath: typeof fallback.workspacePath === 'string' ? fallback.workspacePath : '',
        title: typeof fallback.title === 'string' ? fallback.title : '未命名房间',
        createdAt: typeof fallback.createdAt === 'string' ? fallback.createdAt : now(),
        updatedAt: typeof fallback.updatedAt === 'string' ? fallback.updatedAt : now(),
        rev: 0,
        settings: defaultSettings(),
        members: [],
        activeTurnId: null,
        pendingApprovalIds: [],
      }
      state.readonly = {
        reason: 'corrupt-room',
        message: `room.json 损坏${quarantined ? `，已保留为 ${basename(quarantined)}` : ''}，房间只读`,
      }
      this.warnings.push(`room ${roomId} has a corrupt room.json; loaded read-only${quarantined ? ` (kept ${basename(quarantined)})` : ''}`)
    } else if (state.readonly === null) {
      state.room = room
    }

    // Messages JSONL.
    const messagesFile = join(dir, MESSAGES_FILE)
    const messages = await parseJsonlFile(messagesFile, normalizeMessage, {
      writable: writable && !state.readonly,
      warnings,
      label: `room ${roomId} messages`,
      maxBytes: MAX_ROOM_JSONL_BYTES,
    }).catch(error => {
      throw error
    })
    state.messages = messages.records
    if (messages.state === 'oversized') {
      state.readonly = state.readonly || { reason: 'oversized-messages', message: 'messages.jsonl 超过体积上限，房间只读' }
      warnings.push(`room ${roomId} messages.jsonl exceeds the size limit; loaded read-only`)
    }
    if (messages.state === 'mid-corrupt') {
      state.readonly = state.readonly || { reason: 'corrupt-messages', message: 'messages.jsonl 含坏行，只读加载到坏行之前' }
    }
    let nextSeq = 0
    for (const message of state.messages) {
      if (message.roomId !== roomId) message.roomId = roomId
      if (message.seq >= nextSeq) nextSeq = message.seq + 1
    }
    state.nextSeq = nextSeq

    // Turns JSONL with last-wins semantics.
    const turnsFile = join(dir, TURNS_FILE)
    const turns = await parseJsonlFile(turnsFile, normalizeTurn, {
      writable: writable && !state.readonly,
      warnings,
      label: `room ${roomId} turns`,
      maxBytes: MAX_ROOM_JSONL_BYTES,
    })
    const turnById = new Map()
    const turnOrder = []
    for (const turn of turns.records) {
      if (turn.roomId === '') turn.roomId = roomId
      if (!turnById.has(turn.id)) turnOrder.push(turn.id)
      turnById.set(turn.id, turn)
    }
    state.turns = turnOrder.map(id => turnById.get(id))
    if (turns.state === 'mid-corrupt') {
      state.readonly = state.readonly || { reason: 'corrupt-turns', message: 'turns.jsonl 含坏行，只读加载到坏行之前' }
    }
    if (turns.state === 'oversized') {
      state.readonly = state.readonly || { reason: 'oversized-turns', message: 'turns.jsonl 超过体积上限，房间只读' }
      warnings.push(`room ${roomId} turns.jsonl exceeds the size limit; loaded read-only`)
    }

    // Approvals JSON.
    const approvalsFile = join(dir, APPROVALS_FILE)
    let approvalsRead
    let approvalsOversized = false
    try {
      approvalsRead = await readJsonMaybe(approvalsFile, MAX_ROOM_JSON_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG') {
        approvalsOversized = true
        approvalsRead = { exists: false }
      } else if (error instanceof SyntaxError) {
        approvalsRead = { exists: true, corrupt: true }
      } else {
        throw error
      }
    }
    if (approvalsOversized) {
      state.readonly = state.readonly || { reason: 'oversized-approvals', message: 'approvals.json 超过体积上限，房间只读' }
      warnings.push(`room ${roomId} approvals.json exceeds the size limit; loaded read-only`)
    }
    let approvals = []
    if (approvalsRead.exists) {
      const parsed = approvalsRead.corrupt ? undefined : approvalsRead.value
      if (!Array.isArray(parsed)) {
        const quarantined = writable ? await quarantineFile(approvalsFile, 'corrupt').catch(() => undefined) : undefined
        state.readonly = state.readonly || { reason: 'corrupt-approvals', message: 'approvals.json 损坏，房间只读' }
        this.warnings.push(`room ${roomId} has a corrupt approvals.json; loaded read-only${quarantined ? ` (kept ${basename(quarantined)})` : ''}`)
      } else {
        let dropped = 0
        for (const item of parsed) {
          const normalized = normalizeApproval(item)
          if (normalized === null) dropped += 1
          else approvals.push(normalized)
        }
        if (dropped > 0) warnings.push(`room ${roomId} approvals: ${dropped} invalid entries were ignored`)
      }
    }
    // Startup: all pending approvals become expired (never auto-allow).
    // Design §5: restart reload marks every pending approval expired,
    // including ACP approvals whose *runtime* timeout is recorded as
    // `cancelled` + decidedBy 'timeout'. The two paths are intentional.
    let approvalsChanged = false
    for (const approval of approvals) {
      if (approval.roomId === '') approval.roomId = roomId
      if (approval.status === 'pending') {
        approval.status = 'expired'
        approval.decidedBy = 'system'
        approval.decidedAt = now()
        approvalsChanged = true
      }
    }
    if (approvalsChanged && writable && !state.readonly) {
      await writeJsonAtomic(approvalsFile, approvals)
    }
    state.approvals = approvals

    // Handoffs JSON.
    const handoffsFile = join(dir, HANDOFFS_FILE)
    let handoffsRead
    let handoffsOversized = false
    try {
      handoffsRead = await readJsonMaybe(handoffsFile, MAX_ROOM_JSON_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG') {
        handoffsOversized = true
        handoffsRead = { exists: false }
      } else if (error instanceof SyntaxError) {
        handoffsRead = { exists: true, corrupt: true }
      } else {
        throw error
      }
    }
    if (handoffsOversized) {
      state.readonly = state.readonly || { reason: 'oversized-handoffs', message: 'handoffs.json 超过体积上限，房间只读' }
      warnings.push(`room ${roomId} handoffs.json exceeds the size limit; loaded read-only`)
    }
    let handoffs = []
    let handoffsChanged = false
    if (handoffsRead.exists) {
      const parsed = handoffsRead.corrupt ? undefined : handoffsRead.value
      if (!Array.isArray(parsed)) {
        const quarantined = writable ? await quarantineFile(handoffsFile, 'corrupt').catch(() => undefined) : undefined
        state.readonly = state.readonly || { reason: 'corrupt-handoffs', message: 'handoffs.json 损坏，房间只读' }
        this.warnings.push(`room ${roomId} has a corrupt handoffs.json; loaded read-only${quarantined ? ` (kept ${basename(quarantined)})` : ''}`)
      } else {
        let dropped = 0
        for (const item of parsed) {
          const normalized = normalizeHandoff(item)
          if (normalized === null) dropped += 1
          else handoffs.push(normalized)
          if (isPlainObject(item) && (item.status === 'pending' || item.status === undefined)) handoffsChanged = true
        }
        if (dropped > 0) warnings.push(`room ${roomId} handoffs: ${dropped} invalid entries were ignored`)
      }
    }
    for (const handoff of handoffs) {
      if (handoff.roomId === '') {
        handoff.roomId = roomId
        handoffsChanged = true
      }
    }
    const handoffTrim = trimHandoffsWithTombstones(
      handoffs,
      isPlainObject(state.room?.handoffTombstones) ? state.room.handoffTombstones : null,
    )
    const trimmedHandoffs = handoffTrim.handoffs
    if (trimmedHandoffs.length !== handoffs.length) handoffsChanged = true
    state.handoffs = trimmedHandoffs
    let tombstonesChanged = false
    if (handoffTrim.changed && Object.keys(handoffTrim.tombstones).length > 0 && state.room) {
      state.room = { ...state.room, handoffTombstones: handoffTrim.tombstones }
      tombstonesChanged = true
    }
    if (state.room && isPlainObject(state.room.handoffTombstones)) {
      const bounded = boundHandoffTombstones(state.room.handoffTombstones)
      if (bounded !== state.room.handoffTombstones) {
        state.room = { ...state.room, handoffTombstones: bounded }
        tombstonesChanged = true
      }
    }
    if (writable && !state.readonly) {
      // Persist room.json (with new tombstones) BEFORE the trimmed handoffs
      // list so a crash between the two writes cannot lose a tombstone.
      if (tombstonesChanged) await writeJsonAtomic(roomFile, state.room)
      if (handoffsChanged) await writeJsonAtomic(handoffsFile, trimmedHandoffs)
    }
    // Re-derive member home directories from the room settings:
    // a persisted homeDir pointing outside the computed homes directory is reset.
    let homeChanged = false
    if (Array.isArray(state.room?.members)) {
      for (const member of state.room.members) {
        let expected
        try {
          expected = homeDirectoryFor(this.homesDir, state.room, member.id)
        } catch {
          continue
        }
        if (member.homeDir !== expected) {
          warnings.push(`room ${roomId} member ${member.id} homeDir was outside the computed homes directory; reset`)
          member.homeDir = expected
          homeChanged = true
        }
      }
    }

    // Startup: unfinished turns become failed, activeTurnId cleared, pendingApprovalIds reconciled.
    let roomChanged = homeChanged
    const stamp = now()
    for (const member of state.room.members) {
      if (member.status === 'thinking' || member.status === 'running-tool' || member.status === 'waiting-approval') {
        const trackedTemporary = Array.isArray(state.room.temporaryAcpRecords)
          && state.room.temporaryAcpRecords.some(record => record?.memberId === member.id)
        const isAcp = trackedTemporary || !!(member.session && (typeof member.session.acpSessionId === 'string' || typeof member.session.pid === 'number'))
        const resetStatus = isAcp ? 'offline' : 'idle'
        member.status = resetStatus
        member.updatedAt = stamp
        roomChanged = true
        const resetWarning = `room ${roomId} reset member ${member.id} status to ${resetStatus} after restart`
        warnings.push(resetWarning)
        try {
          this.log.warn(resetWarning)
        } catch {
          // logging must never break startup reconciliation
        }
      }
    }
    for (const turn of state.turns) {
      if (!isUnfinishedTurn(turn)) continue
      const updated = { ...turn, state: 'failed', endedAt: stamp, error: STALE_TURN_ERROR }
      delete updated.queued
      if (Array.isArray(turn.worktrees) && turn.worktrees.length > 0) {
        updated.worktrees = turn.worktrees.map(item => {
          if (item.status !== 'created') return item
          const left = { ...item, status: 'left' }
          const warning = `room ${roomId} turn ${turn.id} worktree left by interrupted run: ${item.path ?? item.branch ?? item.memberId}; manual cleanup required`
          warnings.push(warning)
          try { this.log.warn(warning) } catch { /* logging must not break startup */ }
          return left
        })
      }
      if (writable && !state.readonly) {
        let persisted = false
        for (let attempt = 0; attempt < 2 && !persisted; attempt++) {
          try {
            await appendFileSynced(turnsFile, `${JSON.stringify(updated)}\n`)
            persisted = true
          } catch (error) {
            if (attempt === 1) {
              const persistWarning = `could not persist interrupted turn update after retry: ${error?.code ?? 'error'}`
              warnings.push(persistWarning)
              try {
                this.log.warn(persistWarning)
              } catch {
                // logging must never break startup reconciliation
              }
            } else {
              await sleep(25)
            }
          }
        }
      }
      const idx = state.turns.findIndex(item => item.id === turn.id)
      if (idx >= 0) state.turns[idx] = updated
      roomChanged = true
    }
    if (state.room.activeTurnId !== null) {
      const active = state.turns.find(turn => turn.id === state.room.activeTurnId)
      if (!active || active.state !== 'running') {
        state.room.activeTurnId = null
        roomChanged = true
      }
    }
    for (const turn of state.turns) {
      if (Number.isFinite(turn.seq)) this.nextQueueSeq = Math.max(this.nextQueueSeq, turn.seq)
    }
    const pendingIds = state.approvals.filter(a => a.status === 'pending').map(a => a.id)
    if (state.room.pendingApprovalIds.length !== pendingIds.length || state.room.pendingApprovalIds.some(id => !pendingIds.includes(id))) {
      state.room.pendingApprovalIds = pendingIds
      roomChanged = true
    }
    if (roomChanged) {
      if (!state.readonly) state.room.updatedAt = stamp
      if (writable && !state.readonly) await writeJsonAtomic(roomFile, state.room)
    }
    for (const warning of warnings) this.warnings.push(warning)
    return state
  }

  // ---------- workspace / readonly checks ----------

  /**
   * Resolve the workspace's main directory across DSH storage versions:
   * 0.4 stores directories in environments and exposes them through
   * `workspaceRegistry.environments.mainDirectory`; 0.3 keeps `workspace.path`.
   */
  workspaceDirectory(workspace) {
    const registry = this.getService('workspaceRegistry')
    const environments = registry?.environments
    if (environments && typeof environments.mainDirectory === 'function'
      && workspace && typeof workspace.defaultEnvironmentId === 'string') {
      return environments.mainDirectory(workspace.defaultEnvironmentId)
    }
    return typeof workspace?.path === 'string' ? workspace.path : null
  }

  async workspaceStateFor(room, { timeoutMs } = {}) {
    if (!room || typeof room.workspaceId !== 'string' || room.workspaceId.length === 0) return 'deleted'
    if (typeof room.workspacePath !== 'string' || room.workspacePath.length === 0) return 'missing-dir'
    const registry = this.getService('workspaceRegistry')
    if (!registry || typeof registry.get !== 'function') return 'deleted'
    let workspace
    try {
      workspace = registry.get(room.workspaceId)
    } catch {
      workspace = undefined
    }
    if (!workspace) return 'deleted'
    const status = await this.workspaceStatus(workspace, { timeoutMs })
    if (status === 'unavailable') return 'unavailable'
    if (status !== 'ok') return 'missing-dir'
    let directory
    try {
      directory = this.workspaceDirectory(workspace)
    } catch {
      return 'unavailable'
    }
    if (typeof directory !== 'string' || directory.length === 0) return 'missing-dir'
    if (resolve(directory) !== resolve(room.workspacePath)) return 'missing-dir'
    return 'ok'
  }

  /**
   * Probe the workspace directory with a bounded wait so a wedged workspace probe
   * cannot stall the single-writer queue. On DSH 0.3 the workspace
   * entity still exposes status(); on 0.4 status() was removed, so check the
   * main directory with our own filesystem stat. Deterministic absence is
   * 'missing-dir'; transient stat failures preserve the last known state
   * (default 'ok') so they never cancel turns or mark the workspace missing.
   * Only a timeout or a legacy status() failure returns 'unavailable'.
   */
  async workspaceStatus(workspace, { timeoutMs } = {}) {
    const legacy = workspace && typeof workspace.status === 'function'
    const cacheKey = typeof workspace?.id === 'string' && workspace.id ? workspace.id : null
    const waitMs = Number.isFinite(timeoutMs)
      ? Math.max(1, Math.min(WORKSPACE_STATUS_TIMEOUT_MS, timeoutMs))
      : WORKSPACE_STATUS_TIMEOUT_MS
    let directory = null
    if (!legacy) {
      try {
        directory = this.workspaceDirectory(workspace)
      } catch {
        return 'unavailable'
      }
      if (typeof directory !== 'string') return 'missing-dir'
    }
    let timer
    try {
      const status = await Promise.race([
        Promise.resolve().then(async () => {
          if (legacy) return workspace.status()
          try {
            return (await stat(directory)).isDirectory() ? 'ok' : 'missing-dir'
          } catch (error) {
            // Only deterministic absence means the directory is gone. Other
            // probe failures (EACCES/EIO/ESTALE/...) preserve the last known
            // state, so they never cancel turns or mark the workspace
            // missing/unavailable.
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing-dir'
            if (cacheKey) {
              const known = this.knownWorkspaceStates.get(cacheKey)
              if (known === 'ok' || known === 'missing-dir') return known
            }
            return 'ok'
          }
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error('workspace status timed out')
            error.code = 'ETIMEDOUT'
            reject(error)
          }, waitMs)
          if (typeof timer?.unref === 'function') timer.unref()
        }),
      ])
      if (status === 'ok' || status === 'missing-dir') {
        if (cacheKey) this.knownWorkspaceStates.set(cacheKey, status)
        return status
      }
      return 'unavailable'
    } catch {
      return 'unavailable'
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  blockTurnMembers(roomId, memberId = '*') {
    let blocked = this.blockedTurnMembers.get(roomId)
    if (!blocked) {
      blocked = new Set()
      this.blockedTurnMembers.set(roomId, blocked)
    }
    blocked.add(memberId)
  }

  unblockTurnMembers(roomId, memberId = null) {
    if (memberId === null) {
      this.blockedTurnMembers.delete(roomId)
      return
    }
    const blocked = this.blockedTurnMembers.get(roomId)
    if (!blocked) return
    blocked.delete(memberId)
    if (blocked.size === 0) this.blockedTurnMembers.delete(roomId)
  }

  isTurnStartBlocked(roomId, memberId) {
    const blocked = this.blockedTurnMembers.get(roomId)
    return Boolean(blocked && (blocked.has('*') || blocked.has(memberId)))
  }

  assertTurnStartAllowed(roomId, memberIds = []) {
    const blocked = this.blockedTurnMembers.get(roomId)
    if (!blocked || blocked.size === 0) return
    if (blocked.has('*')) {
      throw new HubError(
        ErrorCodes.SERVICE_UNAVAILABLE,
        '房间正在删除，请稍后重试',
        503,
        { reason: 'room-deleting' },
      )
    }
    if (memberIds.some(memberId => blocked.has(memberId))) {
      throw new HubError(
        ErrorCodes.SERVICE_UNAVAILABLE,
        '成员正在移除或断开，请稍后重试',
        503,
        { reason: 'member-releasing' },
      )
    }
  }

  workspaceUnavailableError() {
    return new HubError(
      ErrorCodes.SERVICE_UNAVAILABLE,
      '无法确认工作区状态，请稍后重试',
      503,
      { reason: 'workspace-status-unavailable' },
    )
  }

  getReadonly(state, workspaceState) {
    if (state.readonly) return { ...state.readonly, ...(state.missingDir ? { missingDir: true } : {}) }
    if (this.indexCorrupt) {
      return { reason: 'corrupt-index', message: 'rooms.json 索引损坏并已重建，本次会话只读' }
    }
    if (workspaceState === 'deleted') {
      return { reason: 'deleted', workspaceState: 'deleted', message: '所属工作区已被删除，房间只读' }
    }
    if (workspaceState === 'missing-dir') {
      return { reason: 'missing-dir', workspaceState: 'missing-dir', message: '所属工作区目录缺失，房间只读' }
    }
    return null
  }

  requireState(roomId) {
    const state = this.rooms.get(roomId)
    if (!state) throw new HubError(ErrorCodes.NOT_FOUND, 'room not found', 404)
    return state
  }

  /**
   * Validate that the room may be written to and handle stale workspaces by cancelling
   * unfinished turns. Must be called inside the writer queue (or an enqueued method).
   */
  assertInstanceWritable() {
    if (this.closed) throw new HubError(ErrorCodes.STORAGE_ERROR, 'store is closed', 503)
    if (this.locked) {
      throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, this.lockPayload())
    }
    if (this.indexCorrupt) {
      throw new HubError(ErrorCodes.ROOM_READONLY, 'rooms.json 索引损坏并已重建，本次会话只读', 410)
    }
  }

  async assertRoomWritable(state, { allowStale = false, cancelOnStale = true } = {}) {
    this.assertInstanceWritable()
    if (state.readonly) {
      throw new HubError(ErrorCodes.ROOM_READONLY, state.readonly.message, 410)
    }
    const ws = await this.workspaceStateFor(state.room)
    if (ws === 'unavailable') throw this.workspaceUnavailableError()
    if (ws !== 'ok') {
      if (cancelOnStale) {
        const unfinished = state.turns.filter(isUnfinishedTurn)
        if (unfinished.length > 0 || state.room.activeTurnId !== null) {
          await this.cancelTurnsInternal(state, unfinished, { error: '工作区不可用，轮次已取消', bumpUpdatedAt: true })
        }
      }
      if (!allowStale) {
        throw new HubError(
          ErrorCodes.STALE,
          ws === 'deleted' ? '所属工作区已被删除，房间只读' : '所属工作区目录缺失，房间只读',
          410,
          { workspaceId: state.room.workspaceId, workspaceState: ws },
        )
      }
    }
    if (ws === 'ok' && this.hasDeferredWrites(state)) await this.flushDeferredWrites(state)
    return ws
  }

  lockPayload() {
    return {
      pid: this.lockInfo?.pid,
      starttime: this.lockInfo?.starttime ?? null,
      bootId: this.lockInfo?.bootId ?? null,
    }
  }

  deferredWritesFor(state) {
    if (!state.deferredWrites) {
      state.deferredWrites = { messages: [], turns: [], approvals: false, room: false, warned: false }
    }
    return state.deferredWrites
  }

  hasDeferredWrites(state) {
    const deferred = state.deferredWrites
    return !!deferred && (deferred.messages.length > 0 || deferred.turns.length > 0 || deferred.approvals || deferred.room)
  }

  async runtimeWriteGate(state) {
    let reason = null
    let workspaceState = 'unavailable'
    if (this.closed) throw new HubError(ErrorCodes.STORAGE_ERROR, 'store is closed', 503)
    if (this.locked) reason = 'locked'
    else if (this.indexCorrupt) reason = 'corrupt-index'
    else if (state.readonly) reason = state.readonly.reason
    else if (state.missingDir) reason = 'missing-dir'
    else {
      try {
        workspaceState = await this.workspaceStateFor(state.room)
      } catch {
        workspaceState = 'unavailable'
      }
      if (workspaceState !== 'ok') reason = workspaceState
    }
    if (reason !== null) {
      const deferred = this.deferredWritesFor(state)
      if (!deferred.warned) {
        deferred.warned = true
        this.log.warn(`room ${state.id} runtime updates deferred in memory (${reason})`)
      }
      return false
    }
    if (this.hasDeferredWrites(state)) {
      try {
        await this.flushDeferredWrites(state)
      } catch (error) {
        this.log.warn(`failed to flush deferred runtime updates roomId=${state.id}: ${error?.code ?? 'write error'}`)
        this.deferredWritesFor(state).warned = true
        return false
      }
    }
    return true
  }

  async flushDeferredWrites(state) {
    const deferred = state.deferredWrites
    if (!deferred) return
    const messageCount = deferred.messages.length
    const turnCount = deferred.turns.length
    const hadApprovals = deferred.approvals
    const hadRoom = deferred.room
    if (!messageCount && !turnCount && !hadApprovals && !hadRoom) return
    if (messageCount > 0) {
      // Replay the latest in-memory values, not the snapshot that was queued
      // while the workspace was read-only. A direct write may have advanced
      // the same entity since then.
      const ids = new Set(deferred.messages.map(message => message.id))
      const latest = new Map()
      for (const message of state.messages) {
        if (ids.has(message.id)) latest.set(message.id, message)
      }
      const seen = new Set()
      const batch = []
      for (const queued of deferred.messages) {
        if (seen.has(queued.id)) continue
        seen.add(queued.id)
        batch.push(latest.get(queued.id) ?? queued)
      }
      await appendFileSynced(join(state.dir, MESSAGES_FILE), batch.map(message => `${JSON.stringify(message)}\n`).join(''))
      deferred.messages = []
    }
    if (turnCount > 0) {
      const ids = new Set(deferred.turns.map(turn => turn.id))
      const latest = new Map()
      for (const turn of state.turns) {
        if (ids.has(turn.id)) latest.set(turn.id, turn)
      }
      // A turn may be updated several times while persistence is deferred;
      // append only the final memory state once per turn id.
      const seen = new Set()
      const batch = []
      for (const queued of deferred.turns) {
        if (seen.has(queued.id)) continue
        seen.add(queued.id)
        batch.push(latest.get(queued.id) ?? queued)
      }
      await appendFileSynced(join(state.dir, TURNS_FILE), batch.map(turn => `${JSON.stringify(turn)}\n`).join(''))
      deferred.turns = []
    }
    if (hadApprovals) {
      await writeJsonAtomic(join(state.dir, APPROVALS_FILE), pruneApprovals(state.approvals))
      deferred.approvals = false
    }
    if (hadRoom) {
      const finalRoom = state.room
      const summary = this.summaryOf(finalRoom)
      const nextIndex = this.index.map(entry => (entry.roomId === finalRoom.id ? summary : entry))
      await writeJsonAtomic(join(state.dir, ROOM_FILE), finalRoom)
      await writeJsonAtomic(this.indexFile, nextIndex)
      this.index = nextIndex
      deferred.room = false
    }
    const warning = `flushed deferred runtime updates roomId=${state.id} messages=${messageCount} turns=${turnCount} approvals=${hadApprovals ? 1 : 0} room=${hadRoom ? 1 : 0}`
    this.log.warn(warning)
    this.warnings.push(warning)
    deferred.warned = false
  }

  commitRoomInMemory(state, nextRoom) {
    const rev = (Number.isInteger(state.room?.rev) ? state.room.rev : 0) + 1
    const finalRoom = { ...nextRoom, rev }
    state.room = finalRoom
    this.deferredWritesFor(state).room = true
    return finalRoom
  }

  async runtimeWriteMessage(state, message, persist) {
    if (persist) {
      await appendFileSynced(join(state.dir, MESSAGES_FILE), `${JSON.stringify(message)}\n`)
      if (state.deferredWrites) {
        state.deferredWrites.messages = state.deferredWrites.messages.filter(item => item.id !== message.id)
      }
    } else {
      this.deferredWritesFor(state).messages.push(message)
    }
    state.messages.push(message)
    if (message.seq >= state.nextSeq) state.nextSeq = message.seq + 1
  }

  async runtimeWriteTurn(state, turn, persist) {
    if (persist) {
      await appendFileSynced(join(state.dir, TURNS_FILE), `${JSON.stringify(turn)}\n`)
      if (state.deferredWrites) {
        state.deferredWrites.turns = state.deferredWrites.turns.filter(item => item.id !== turn.id)
      }
    } else {
      this.deferredWritesFor(state).turns.push(turn)
    }
    const idx = state.turns.findIndex(item => item.id === turn.id)
    if (idx >= 0) state.turns[idx] = turn
    else state.turns.push(turn)
  }

  async runtimeWriteApprovals(state, nextApprovals, persist) {
    const pruned = pruneApprovals(nextApprovals)
    if (persist) {
      await writeJsonAtomic(join(state.dir, APPROVALS_FILE), pruned)
      if (state.deferredWrites) state.deferredWrites.approvals = false
    } else {
      this.deferredWritesFor(state).approvals = true
    }
    state.approvals = pruned
  }

  async runtimeWriteRoom(state, nextRoom, persist, options = {}) {
    if (persist) return this.commitRoom(state, nextRoom, options)
    return this.commitRoomInMemory(state, nextRoom)
  }

  // ---------- low-level persistence helpers ----------

  summaryOf(room) {
    return roomSummary(room, { missing: false })
  }

  async commitRoom(state, nextRoom, options = {}) {
    const rev = (Number.isInteger(state.room?.rev) ? state.room.rev : 0) + 1
    const finalRoom = { ...nextRoom, rev }
    const summary = this.summaryOf(finalRoom)
    // Low-churn runtime updates (member status/session) do not affect the
    // rooms-index summary, so skip the second atomic write for them.
    const updateIndex = options.skipIndex !== true
    const nextIndex = updateIndex ? this.index.map(entry => (entry.roomId === nextRoom.id ? summary : entry)) : this.index
    let roomWritten = false
    try {
      await writeJsonAtomic(join(state.dir, ROOM_FILE), finalRoom)
      roomWritten = true
      if (updateIndex) await writeJsonAtomic(this.indexFile, nextIndex)
      if (state.deferredWrites) state.deferredWrites.room = false
    } catch (error) {
      // room.json and rooms.json are separate files: if the index write fails
      // after room.json was replaced, restore the previous room.json so disk
      // matches memory and the still-old index.
      if (roomWritten && state.room) {
        try {
          await writeJsonAtomic(join(state.dir, ROOM_FILE), state.room)
        } catch (rollbackError) {
          this.log.warn(`commit failed roomId=${state.id}: room.json rollback failed (${rollbackError?.code ?? 'error'})`)
        }
      }
      this.log.warn(`commit failed roomId=${state.id}: ${error?.code ?? 'write error'}; in-memory state left unchanged`)
      throw error
    }
    state.room = finalRoom
    this.index = nextIndex
    return finalRoom
  }

  async writeApprovals(state, nextApprovals) {
    const pruned = pruneApprovals(nextApprovals)
    await writeJsonAtomic(join(state.dir, APPROVALS_FILE), pruned)
    state.approvals = pruned
  }

  async writeHandoffs(state, nextHandoffs, { touchRoom = false } = {}) {
    const previousHandoffs = state.handoffs
    const previousRoom = state.room
    const previousIndex = this.index
    const result = trimHandoffsWithTombstones(
      nextHandoffs,
      isPlainObject(state.room?.handoffTombstones) ? state.room.handoffTombstones : null,
    )
    const tombstonesChanged = result.changed && Object.keys(result.tombstones).length > 0
    const roomChanged = touchRoom || tombstonesChanged
    if (roomChanged) {
      // Persist room.json (including new tombstones) BEFORE handoffs.json: a
      // crash between the two writes would otherwise lose tombstones and allow
      // duplicate injection on replay. Roll back on handoffs failure.
      try {
        await this.commitRoom(state, {
          ...state.room,
          ...(tombstonesChanged ? { handoffTombstones: result.tombstones } : {}),
          updatedAt: now(),
        })
      } catch (error) {
        state.handoffs = previousHandoffs
        state.room = previousRoom
        this.index = previousIndex
        throw error
      }
    }
    try {
      await writeJsonAtomic(join(state.dir, HANDOFFS_FILE), result.handoffs)
      state.handoffs = result.handoffs
      return result
    } catch (error) {
      state.handoffs = previousHandoffs
      if (roomChanged) {
        try {
          await writeJsonAtomic(join(state.dir, ROOM_FILE), previousRoom)
          await writeJsonAtomic(this.indexFile, previousIndex)
        } catch (rollbackError) {
          this.log.warn(`handoff commit failed roomId=${state.id}: room rollback failed (${rollbackError?.code ?? 'error'})`)
        }
        state.room = previousRoom
        this.index = previousIndex
        this.log.warn(`handoff commit failed roomId=${state.id}: handoffs write failed, room.json rolled back`)
      }
      throw error
    }
  }

  async appendMessage(state, message) {
    await appendFileSynced(join(state.dir, MESSAGES_FILE), `${JSON.stringify(message)}\n`)
    state.messages.push(message)
    if (message.seq >= state.nextSeq) state.nextSeq = message.seq + 1
  }

  async appendTurn(state, turn) {
    await appendFileSynced(join(state.dir, TURNS_FILE), `${JSON.stringify(turn)}\n`)
    const idx = state.turns.findIndex(item => item.id === turn.id)
    if (idx >= 0) state.turns[idx] = turn
    else state.turns.push(turn)
  }

  nextMessage(state, fields) {
    const seq = state.nextSeq
    return {
      id: makeId(),
      roomId: state.id,
      seq,
      createdAt: now(),
      kind: fields.kind,
      author: fields.author,
      text: fields.text,
      status: fields.status ?? 'done',
      ...(fields.turnId !== undefined ? { turnId: fields.turnId } : {}),
      ...(fields.requestId !== undefined ? { requestId: fields.requestId } : {}),
      ...(fields.createdRequest !== undefined ? { createdRequest: fields.createdRequest } : {}),
      ...(fields.meta !== undefined ? { meta: fields.meta } : {}),
    }
  }

  async cancelTurnsInternal(state, targets, { error, bumpUpdatedAt = false } = {}) {
    const stamp = now()
    const cancelledIds = []
    for (const target of targets) {
      const idx = state.turns.findIndex(turn => turn.id === target.id)
      if (idx < 0) continue
      const current = state.turns[idx]
      if (!isUnfinishedTurn(current)) continue
      const updated = { ...current, state: 'cancelled', endedAt: stamp }
      if (error !== undefined) updated.error = error
      delete updated.queued
      await appendFileSynced(join(state.dir, TURNS_FILE), `${JSON.stringify(updated)}\n`)
      state.turns[idx] = updated
      // The cancelled terminal state is now on disk; drop every deferred copy
      // of this turn id so a later flush cannot replay an older queued/running
      // snapshot after the cancelled line.
      if (state.deferredWrites) {
        state.deferredWrites.turns = state.deferredWrites.turns.filter(item => item.id !== updated.id)
      }
      cancelledIds.push(current.id)
    }
    if (cancelledIds.length > 0) {
      const activeCleared = state.room.activeTurnId !== null && cancelledIds.includes(state.room.activeTurnId)
      // Cancelling a queued turn must not reset the members of a different
      // still-running turn in the same room (parallel/queued work).
      const members = activeCleared
        ? state.room.members.map(member => {
          if (member.status === 'thinking' || member.status === 'running-tool' || member.status === 'waiting-approval') {
            return { ...member, status: 'idle', updatedAt: stamp }
          }
          return member
        })
        : state.room.members
      const cancelledApprovals = []
      const approvals = state.approvals.map(approval => {
        if (approval.status === 'pending' && approval.turnId && cancelledIds.includes(approval.turnId)) {
          const changed = { ...approval, status: 'cancelled', decidedBy: 'cancel', decidedAt: stamp }
          cancelledApprovals.push(changed)
          return changed
        }
        return approval
      })
      if (cancelledApprovals.length > 0) await this.writeApprovals(state, approvals)
      const pendingIds = state.approvals.filter(approval => approval.status === 'pending').map(approval => approval.id)
      await this.commitRoom(state, {
        ...state.room,
        ...(activeCleared ? { activeTurnId: null } : {}),
        members,
        pendingApprovalIds: pendingIds,
        ...(bumpUpdatedAt || activeCleared ? { updatedAt: stamp } : {}),
      })
      this.notifyRuntime('turnCancelled', { roomId: state.id, turnIds: cancelledIds })
      for (const approval of cancelledApprovals) {
        this.notifyRuntime('approvalDecided', { roomId: state.id, approvalId: approval.id, approval: publicApproval(approval) })
      }
    }
    return cancelledIds
  }

  async refreshStaleUnfinished({ budgetMs } = {}) {
    if (this.locked) return
    const deadline = Number.isFinite(budgetMs) && budgetMs >= 0 ? Date.now() + budgetMs : Infinity
    await this.enqueue(async () => {
      const affectedRoomIds = []
      // Rooms sharing a workspace only need one status probe per pass.
      const workspaceCache = new Map()
      const entries = [...this.rooms.values()]
      if (entries.length === 0) return
      // When a previous pass ran out of budget, resume at the next room so a
      // small prefix cannot starve the tail of the room list forever.
      const startIndex = Number.isInteger(this.reconcileProbeCursor)
        ? ((this.reconcileProbeCursor % entries.length) + entries.length) % entries.length
        : 0
      let scanned = 0
      let truncated = false
      for (let offset = 0; offset < entries.length; offset += 1) {
        if (Date.now() >= deadline) {
          truncated = true
          break
        }
        const state = entries[(startIndex + offset) % entries.length]
        this.reconcileProbeCursor = (startIndex + offset + 1) % entries.length
        scanned += 1
        if (state.readonly) continue
        const key = typeof state.room?.workspaceId === 'string' ? state.room.workspaceId : null
        let ws
        if (key && workspaceCache.has(key)) {
          ws = workspaceCache.get(key)
        } else {
          const remaining = deadline === Infinity ? undefined : deadline - Date.now()
          ws = await this.workspaceStateFor(state.room, remaining === undefined ? undefined : { timeoutMs: remaining })
          if (key) workspaceCache.set(key, ws)
        }
        // Only an explicit missing/deleted workspace cancels unfinished turns.
        // A transient status timeout (unavailable) must not be destructive;
        // keep the dedupe marker until the workspace is explicitly ok so an
        // unavailable probe cannot reset the one-notification-per-transition
        // guarantee.
        if (ws === 'ok') {
          this.staleRuntimeNotified.delete(state.id)
          continue
        }
        if (ws !== 'missing-dir' && ws !== 'deleted') continue
        // One workspaceUnavailable notification per stale transition; repeated
        // reconcile passes must not re-release the same room every tick.
        if (this.staleRuntimeNotified.has(state.id)) continue
        const unfinished = state.turns.filter(isUnfinishedTurn)
        if (unfinished.length > 0 || state.room.activeTurnId !== null) {
          // Mark the room only after cancellation persists; a storage failure
          // must not permanently skip the room on later passes.
          await this.cancelTurnsInternal(state, unfinished, { error: '工作区不可用，轮次已取消', bumpUpdatedAt: true })
        }
        this.staleRuntimeNotified.add(state.id)
        affectedRoomIds.push(state.id)
      }
      if (!truncated) this.reconcileProbeCursor = 0
      else {
        this.reconcileProbeTruncations += 1
        if (this.reconcileProbeTruncations === 1 || this.reconcileProbeTruncations % 20 === 0) {
          this.log.warn(`workspace reconcile exceeded its tick budget (scanned=${scanned}/${entries.length}); continuing next pass`)
        }
      }
      // A missing/deleted workspace must not keep idle ACP processes or DSH
      // member handles alive (design §3.2/§6). Do this even for rooms with no
      // unfinished turn; runtime releases handles without archiving sessions.
      if (affectedRoomIds.length > 0) {
        this.notifyRuntime('workspaceUnavailable', { roomIds: affectedRoomIds, reason: '工作区不可用' })
      }
      for (const id of this.staleRuntimeNotified) {
        if (!this.rooms.has(id)) this.staleRuntimeNotified.delete(id)
      }
    })
  }

  async expireApprovalsInternal(state) {
    const stamp = now()
    const timestamp = Date.now()
    const expired = []
    let changed = false
    const next = state.approvals.map(approval => {
      if (approval.status === 'pending' && Date.parse(approval.expiresAt) <= timestamp) {
        changed = true
        const updated = {
          ...approval,
          status: approval.source === 'acp' ? 'cancelled' : 'expired',
          decidedBy: 'timeout',
          decidedAt: stamp,
        }
        expired.push(updated)
        return updated
      }
      return approval
    })
    if (!changed) return
    const previous = state.approvals
    await this.writeApprovals(state, next)
    const pendingIds = state.approvals.filter(a => a.status === 'pending').map(a => a.id)
    const members = state.room.members.map(member => {
      if (member.status !== 'waiting-approval') return member
      const stillWaiting = next.some(a => a.status === 'pending' && a.memberId === member.id)
      return stillWaiting ? member : { ...member, status: 'thinking', updatedAt: stamp }
    })
    try {
      await this.commitRoom(state, { ...state.room, members, pendingApprovalIds: pendingIds, updatedAt: stamp })
    } catch (error) {
      // approvals.json and room.json are separate files. Never leave
      // expired approvals on disk with a stale pendingApprovalIds snapshot in
      // room.json; roll the approvals file and memory back, and warn.
      try {
        await writeJsonAtomic(join(state.dir, APPROVALS_FILE), pruneApprovals(previous))
        state.approvals = previous
        this.log.warn(`approval expiry commit failed roomId=${state.id}: approvals rolled back after room commit failure`)
      } catch (rollbackError) {
        state.approvals = previous
        this.log.warn(`approval expiry commit failed roomId=${state.id}: approvals rollback failed (${rollbackError?.code ?? 'error'})`)
      }
      throw error
    }
    for (const approval of expired) {
      this.notifyRuntime('approvalDecided', { roomId: state.id, approvalId: approval.id, approval: publicApproval(approval) })
    }
  }

  // ---------- bootstrap / views ----------

  async bootstrap() {
    return this.enqueue(async () => {
      const rooms = []
      const staleRooms = []
      for (const state of this.rooms.values()) {
        const ws = await this.workspaceStateFor(state.room)
        if (ws === 'unavailable') throw this.workspaceUnavailableError()
        const readonly = this.getReadonly(state, ws)
        const summary = {
          ...publicRoomSummary(state),
          readonly,
          stale: readonly !== null,
          workspaceState: ws,
        }
        rooms.push(summary)
        if (readonly !== null) {
          staleRooms.push({
            roomId: state.id,
            workspaceId: state.room.workspaceId,
            workspacePath: state.room.workspacePath,
            title: state.room.title,
            reason: readonly.reason,
            workspaceState: ws,
            readonly,
          })
        }
      }
      const workspaces = await this.listWorkspaces()
      const payload = {
        dataDir: this.dataDir,
        locked: this.locked,
        ...(this.locked ? { lock: this.lockPayload() } : {}),
        rooms,
        staleRooms,
        workspaces,
        startupWarnings: [...this.warnings],
      }
      return payload
    })
  }

  async listWorkspaces() {
    const registry = this.getService('workspaceRegistry')
    if (!registry || typeof registry.list !== 'function') return []
    let list
    try {
      list = registry.list()
    } catch {
      return []
    }
    const out = []
    for (const workspace of list) {
      let directory
      try {
        directory = this.workspaceDirectory(workspace)
      } catch {
        throw this.workspaceUnavailableError()
      }
      const status = await this.workspaceStatus(workspace)
      if (status === 'unavailable') throw this.workspaceUnavailableError()
      out.push({
        id: workspace.id,
        title: typeof workspace.title === 'string' ? workspace.title : '',
        path: typeof directory === 'string' ? directory : '',
        status: status === 'ok' ? 'ok' : 'missing-dir',
      })
    }
    return out
  }

  async getRoomView(roomId, { sinceSeq, limit } = {}) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const ws = await this.workspaceStateFor(state.room)
      if (ws === 'unavailable') throw this.workspaceUnavailableError()
      const readonly = this.getReadonly(state, ws)
      const timestamp = Date.now()
      const stamp = now()
      const approvals = state.approvals.map(approval => (
        approval.status === 'pending' && Date.parse(approval.expiresAt) <= timestamp
          ? {
            ...approval,
            status: approval.source === 'acp' ? 'cancelled' : 'expired',
            decidedBy: 'timeout',
            decidedAt: stamp,
          }
          : approval
      ))
      const pendingIds = approvals.filter(approval => approval.status === 'pending').map(approval => approval.id)
      const roomView = { ...publicRoom(state.room), pendingApprovalIds: pendingIds }
      const allMessages = state.messages
      const effectiveLimit = typeof limit === 'number' ? limit : 200
      let messages
      let hasMore
      let nextSeq
      if (typeof sinceSeq === 'number') {
        const filtered = allMessages.filter(m => m.seq > sinceSeq || (sinceSeq === 0 && m.seq === 0))
        messages = filtered.slice(0, effectiveLimit)
        hasMore = filtered.length > messages.length
        nextSeq = state.nextSeq
      } else {
        messages = allMessages.length > effectiveLimit ? allMessages.slice(allMessages.length - effectiveLimit) : allMessages
        hasMore = allMessages.length > messages.length
        nextSeq = state.nextSeq
      }
      const cleanupEntriesAll = state.turns.flatMap(turn => (
        Array.isArray(turn.worktrees)
          ? turn.worktrees.filter(item => item && (item.path || item.branch)).map(item => ({ ...item }))
          : []
      ))
      const cleanupEntriesTotal = cleanupEntriesAll.length
      const cleanupEntries = cleanupEntriesTotal > VIEW_CLEANUP_ENTRIES_LIMIT
        ? cleanupEntriesAll.slice(cleanupEntriesTotal - VIEW_CLEANUP_ENTRIES_LIMIT)
        : cleanupEntriesAll
      const cleanupEntriesHidden = cleanupEntriesTotal - cleanupEntries.length
      return {
        room: { ...roomView, readonly },
        messages: messages.map(publicMessage),
        turns: state.turns.slice(-VIEW_TURNS_LIMIT).map(publicTurn),
        cleanupEntries,
        cleanupEntriesTotal,
        ...(cleanupEntriesHidden > 0 ? { cleanupEntriesTruncated: cleanupEntriesHidden } : {}),
        approvals: approvals.slice(-VIEW_APPROVALS_LIMIT).map(publicApproval),
        handoffs: visibleHandoffs(state.handoffs).map(publicHandoff),
        queue: this.queueFor(roomId),
        workspaceState: ws,
        readonly,
        nextSeq,
        hasMore,
      }
    })
  }

  queueFor(roomId) {
    const holderByKey = new Map()
    const roomHolderByRoom = new Map()
    for (const state of this.rooms.values()) {
      for (const turn of state.turns) {
        if (turn.state !== 'running') continue
        const activeMemberId = activeMemberIdForTurn(state, turn)
        const roomHolder = {
          roomId: state.id,
          turnId: turn.id,
          ...(activeMemberId ? { memberId: activeMemberId } : {}),
        }
        roomHolderByRoom.set(state.id, roomHolder)
        if (turn.mode === 'parallel') {
          holderByKey.set(`parallel:${state.id}`, {
            lockKey: null,
            ...roomHolder,
          })
          continue
        }
        const lockKey = turn.lockKey ?? state.room.workspaceId
        holderByKey.set(lockKey, {
          lockKey,
          ...roomHolder,
        })
      }
    }
    const queued = []
    for (const state of this.rooms.values()) {
      for (const turn of state.turns) {
        if (turn.state !== 'queued') continue
        queued.push({ state, turn, seq: queuedSeq(turn) })
      }
    }
    queued.sort((a, b) => a.seq - b.seq || (a.turn.roomId < b.turn.roomId ? -1 : a.turn.roomId > b.turn.roomId ? 1 : 0))
    const positions = new Map()
    const priorQueuedByRoom = new Map()
    const out = []
    for (const { state, turn } of queued) {
      const parallel = turn.mode === 'parallel'
      const key = parallel ? `parallel:${state.id}` : (turn.lockKey ?? state.room.workspaceId)
      const holder = holderByKey.get(key)
      const roomHolder = roomHolderByRoom.get(state.id)
      // A room can run only one turn at a time. Prefer the lock/parallel holder,
      // and fall back to the room occupant (e.g. a parallel turn holding only
      // the room while a serial turn waits for the workspace lock).
      const blocker = holder ?? roomHolder
      let waitingOn = {
        lockKey: parallel ? null : key,
        ...(blocker ? { roomId: blocker.roomId, turnId: blocker.turnId, ...(blocker.memberId ? { memberId: blocker.memberId } : {}) } : {}),
      }
      // Positions share one resource key with the waitingOn resource so the
      // queue position is computed against the same blocker it reports: a
      // held lock counts per lockKey, waiting for a room occupant counts per
      // room (serial/parallel turns of that room are head-of-line blocked),
      // and parallel turns otherwise wait per parallel:<roomId>.
      let resourceKey = holder ? key : (blocker ? `room:${state.id}` : key)
      if (parallel && !blocker) {
        // A parallel turn in the same room is still head-of-line blocked by
        // earlier queued turns (e.g. a serial turn waiting on a workspace
        // lock). Surface the underlying blocker instead of an empty holder.
        const prior = priorQueuedByRoom.get(state.id)
        if (prior) {
          const base = prior.waitingOn
          waitingOn = {
            lockKey: null,
            ...(base?.roomId ? { roomId: base.roomId } : { roomId: state.id }),
            ...(base?.turnId ? { turnId: base.turnId } : { turnId: prior.turnId }),
            ...(base?.memberId ? { memberId: base.memberId } : {}),
          }
          resourceKey = prior.resourceKey
        }
      }
      const position = (positions.get(resourceKey) ?? 0) + 1
      positions.set(resourceKey, position)
      priorQueuedByRoom.set(state.id, { turnId: turn.id, waitingOn, resourceKey })
      if (state.id !== roomId) continue
      out.push({ turnId: turn.id, state: turn.state, waitingOn, position })
    }
    return out
  }

  // ---------- room CRUD ----------

  async createRoom({ workspaceId, title, settings, requestId }) {
    return this.enqueue(async () => {
      // Terminal replay exception: an existing successful record or persisted
      // tombstone is replayed before the instance write gate so a locked or
      // read-only instance still returns the recorded result without writing.
      if (requestId) {
        const existing = [...this.rooms.values()].find(candidate => candidate.room.createdRequestId === requestId)
        const tombstone = existing ? null : this.getCreatedRequestTombstone(createdRoomTombstoneKey(requestId))
        if (existing || tombstone) {
          if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId)) {
            throw new HubError(ErrorCodes.VALIDATION_ERROR, 'workspaceId is invalid', 400)
          }
          const replaySettings = normalizeSettings(settings)
          // Risk confirmations are always initialized empty for new rooms.
          replaySettings.riskConfirmations = { acp: [], acpFull: [], parallel: false }
          const replayTitle = typeof title === 'string' && title.length > 0 ? title : '未命名房间'
          const replayCanonical = { workspaceId, title: replayTitle, settings: replaySettings }
          if (existing) {
            const room = existing.room
            const expected = normalizeCreatedRoomCanonical(isPlainObject(room.createdRequest)
              ? room.createdRequest
              : { workspaceId: room.workspaceId, title: room.title, settings: room.settings })
            if (!jsonEqual(expected, replayCanonical)) {
              throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
            }
            return { room: publicRoom(room), replayed: true }
          }
          if (!jsonEqual(normalizeCreatedRoomCanonical(tombstone.canonical), replayCanonical)) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          throw new HubError(ErrorCodes.STALE, '创建请求关联的房间已删除，不能再次使用该 requestId 创建房间', 410, {
            requestId,
            roomId: tombstone.roomId ?? null,
          })
        }
      }
      if (this.locked) throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, this.lockPayload())
      if (this.indexCorrupt) throw new HubError(ErrorCodes.ROOM_READONLY, 'rooms.json 索引损坏，本次会话只读', 410)
      if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'workspaceId is invalid', 400)
      }
      const normalized = normalizeSettings(settings)
      // Risk confirmations are always initialized empty for new rooms.
      normalized.riskConfirmations = { acp: [], acpFull: [], parallel: false }
      const wantedTitle = typeof title === 'string' && title.length > 0 ? title : '未命名房间'
      const canonical = { workspaceId, title: wantedTitle, settings: normalized }
      if (normalized.executionMode === 'parallel') {
        throw new HubError(ErrorCodes.RISK_CONFIRMATION_REQUIRED, 'parallel 执行模式需要先完成风险确认', 409, { scope: 'parallel' })
      }
      const registry = this.getService('workspaceRegistry')
      if (!registry || typeof registry.get !== 'function') {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'workspace registry unavailable', 503)
      }
      const workspace = registry.get(workspaceId)
      if (!workspace) {
        throw new HubError(ErrorCodes.STALE, '所属工作区已被删除，无法新建房间', 410, {
          workspaceId,
          workspaceState: 'deleted',
        })
      }
      const status = await this.workspaceStatus(workspace)
      if (status === 'unavailable') throw this.workspaceUnavailableError()
      if (status !== 'ok') {
        throw new HubError(ErrorCodes.STALE, '所属工作区目录缺失，无法新建房间', 410, {
          workspaceId,
          workspaceState: 'missing-dir',
        })
      }
      let workspacePath
      try {
        workspacePath = this.workspaceDirectory(workspace)
      } catch {
        throw this.workspaceUnavailableError()
      }
      if (typeof workspacePath !== 'string' || workspacePath.trim().length === 0) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'workspace path is invalid', 400)
      }
      const id = makeId()
      const stamp = now()
      const room = {
        id,
        workspaceId,
        workspacePath,
        title: wantedTitle,
        createdAt: stamp,
        updatedAt: stamp,
        rev: 0,
        settings: normalized,
        members: [],
        activeTurnId: null,
        pendingApprovalIds: [],
        ...(requestId ? { createdRequestId: requestId, createdRequest: canonical } : {}),
      }
      const dir = join(this.roomsDir, id)
      const state = {
        id,
        dir,
        room,
        messages: [],
        nextSeq: 0,
        turns: [],
        approvals: [],
        handoffs: [],
        readonly: null,
        missingDir: false,
      }
      const nextIndex = [...this.index, roomSummary(room)]
      try {
        await ensureDir(dir, 0o700)
        await writeJsonAtomic(join(dir, ROOM_FILE), room)
        await writeJsonAtomic(this.indexFile, nextIndex)
      } catch (error) {
        await removeTree(dir).catch(() => {})
        throw error
      }
      this.index = nextIndex
      this.rooms.set(id, state)
      this.log.info(`room created id=${id} workspaceId=${workspaceId}`)
      return { room: publicRoom(room) }
    })
  }

  async patchRoom(roomId, patch) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      await this.assertRoomWritable(state)
      const stamp = now()
      let nextSettings = { ...state.room.settings, riskConfirmations: clone(state.room.settings.riskConfirmations) }
      if (patch.settings) {
        if (patch.settings.historyWindow !== undefined) nextSettings.historyWindow = patch.settings.historyWindow
        if (patch.settings.homeScope !== undefined) nextSettings.homeScope = patch.settings.homeScope
        if (patch.settings.executionMode !== undefined) {
          if (patch.settings.executionMode === 'parallel') {
            if (nextSettings.riskConfirmations.parallel !== true) {
              throw new HubError(ErrorCodes.RISK_CONFIRMATION_REQUIRED, 'parallel 执行模式需要先完成风险确认', 409, { scope: 'parallel' })
            }
            nextSettings.executionMode = 'parallel'
          } else {
            nextSettings.executionMode = 'serial'
            // Turning parallel off invalidates the parallel confirmation.
            nextSettings.riskConfirmations = { ...nextSettings.riskConfirmations, parallel: false }
          }
        }
      }
      const nextRoom = {
        ...state.room,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        settings: nextSettings,
        updatedAt: stamp,
      }
      let preparedRoom = nextRoom
      let moves = []
      if (nextSettings.homeScope !== state.room.settings.homeScope) {
        const migrated = await this.migrateMemberHomes(state, nextRoom)
        preparedRoom = migrated.room
        moves = migrated.moves
      }
      let committed
      try {
        committed = await this.commitRoom(state, preparedRoom)
      } catch (error) {
        await this.rollbackHomeMoves(moves)
        throw error
      }
      return { room: publicRoom(committed) }
    })
  }

  /**
   * Switch homeScope for a room: preflight every member home path, then move the
   * existing directories before the room settings are committed.
   */
  async migrateMemberHomes(state, nextRoom) {
    const oldRoom = state.room
    const moves = []
    const members = []
    for (const member of nextRoom.members) {
      // Always derive both ends from the room settings instead of trusting a
      // persisted homeDir: a tampered path must never be renamed.
      const oldHome = homeDirectoryFor(this.homesDir, oldRoom, member.id)
      const newHome = homeDirectoryFor(this.homesDir, nextRoom, member.id)
      if (oldHome === newHome) {
        members.push(member)
        continue
      }
      let oldInfo = null
      try {
        oldInfo = await lstat(oldHome)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      }
      if (oldInfo && (oldInfo.isSymbolicLink() || !oldInfo.isDirectory())) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'cannot switch homeScope: a member home path is not a regular directory', 409)
      }
      const oldExists = oldInfo !== null
      const newExists = await pathExists(newHome)
      if (oldExists && newExists) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'cannot switch homeScope: a member home directory already exists at the target path', 409)
      }
      moves.push({ oldHome, newHome, oldExists })
      members.push({ ...member, homeDir: newHome, updatedAt: now() })
    }
    const done = []
    try {
      for (const move of moves) {
        if (!move.oldExists) continue
        await ensureDir(dirname(move.newHome), 0o700)
        await rename(move.oldHome, move.newHome)
        done.push(move)
      }
    } catch (error) {
      for (const move of done.reverse()) {
        await rename(move.newHome, move.oldHome).catch(() => {})
      }
      throw error
    }
    return { room: { ...nextRoom, members }, moves: done }
  }

  async rollbackHomeMoves(moves) {
    for (const move of [...moves].reverse()) {
      await rename(move.newHome, move.oldHome).catch(error => {
        this.log.warn(`failed to roll back member home move ${move.newHome}: ${error?.code ?? 'rename error'}`)
      })
    }
  }

  async deleteRoom(roomId, options = {}) {
    return this.withRoomOperation(roomId, () => this.deleteRoomLocked(roomId, options))
  }

  async deleteRoomLocked(roomId, { requestId } = {}) {
    // Validate the request and persist the delete marker before touching
    // runtime state. Replayed, conflicting or locked requests must be
    // side-effect free.
    const preflight = await this.enqueue(async () => {
      if (requestId) {
        const saved = this.deletedRequests.get(requestId)
        if (saved && requestLogExpired(saved.at)) {
          this.removeDeletedRequest(requestId)
        } else if (saved) {
          if (saved.roomId !== roomId) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          return { done: true, result: { ...saved.result, replayed: true } }
        }
      }
      const state = this.rooms.get(roomId)
      if (!state) return { done: true, result: { deleted: true, already: true, roomId } }
      if (this.locked) throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, this.lockPayload())
      if (this.indexCorrupt) throw new HubError(ErrorCodes.ROOM_READONLY, 'rooms.json 索引损坏，本次会话只读', 410)
      // Block new turn starts before runtime release so a released room can
      // never race a freshly scheduled turn.
      this.blockTurnMembers(roomId, '*')
      // Persist the delete marker before mutating runtime state or the index.
      // If this write fails the deletion must abort: an unindexed room directory
      // without a marker is recoverable at startup.
      const markerFile = join(state.dir, ROOM_DELETING_FILE)
      try {
        await writeJsonAtomic(markerFile, { roomId, startedAt: now() })
        const createdRequestId = state.room.createdRequestId
        if (typeof createdRequestId === 'string' && createdRequestId.length > 0) {
          const key = createdRoomTombstoneKey(createdRequestId)
          const canonical = isPlainObject(state.room.createdRequest)
            ? state.room.createdRequest
            : { workspaceId: state.room.workspaceId, title: state.room.title, settings: state.room.settings }
          await this.rememberCreatedRequestTombstonePersisted(key, {
            kind: 'room',
            requestId: createdRequestId,
            roomId,
            canonical,
            at: now(),
          })
        }
      } catch (error) {
        this.unblockTurnMembers(roomId, '*')
        await unlink(markerFile).catch(() => {})
        throw error
      }
      const memberSessions = state.room.members
        .map(member => ({ memberId: member.id, sessionId: member.session?.sessionId ?? null }))
        .filter(item => typeof item.sessionId === 'string' && item.sessionId.length > 0)
      return { done: false, memberSessions }
    })
    if (preflight.done) return preflight.result
    if (this.runtime && typeof this.runtime.releaseRoom === 'function') {
      try {
        await this.runtime.releaseRoom(roomId, preflight.memberSessions)
      } catch (error) {
        this.log.warn(`runtime releaseRoom failed before delete roomId=${roomId}: ${error?.code ?? 'error'}`)
      }
    }
    try {
      return await this.enqueue(async () => {
        const state = this.rooms.get(roomId)
        if (!state) return { deleted: true, already: true, roomId }
        if (this.locked) throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, this.lockPayload())
        if (this.indexCorrupt) throw new HubError(ErrorCodes.ROOM_READONLY, 'rooms.json 索引损坏，本次会话只读', 410)
        const markerFile = join(state.dir, ROOM_DELETING_FILE)
        for (const turn of state.turns) {
          if (!isUnfinishedTurn(turn) || state.readonly) continue
          try {
            await this.cancelTurnsInternal(state, [turn], { error: '房间已删除', bumpUpdatedAt: true })
          } catch (error) {
            this.log.warn(`failed to record cancelled turn ${turn.id} for deleted room ${roomId}: ${error?.code ?? 'write error'}`)
          }
        }
        // Index is a cache: remove the entry directly so bootstrap no longer lists the room.
        const filtered = this.index.filter(entry => entry.roomId !== roomId)
        try {
          await writeJsonAtomic(this.indexFile, filtered)
        } catch (error) {
          await unlink(markerFile).catch(() => {})
          throw error
        }
        this.index = filtered
        let cleanupPending = false
        try {
          await removeTree(state.dir)
        } catch (error) {
          // rooms.json no longer lists the room and the marker stays on disk;
          // the next writable startup removes the directory. Keep memory and
          // idempotency consistent instead of half-deleting the room.
          cleanupPending = true
          // removeTree is recursive rm and may have removed the marker before
          // failing. Rewrite it so an unindexed leftover room directory is
          // cleaned at startup instead of being recovered as a live room.
          try {
            await ensureDir(state.dir, 0o700, { strict: true })
            await writeJsonAtomic(join(state.dir, ROOM_DELETING_FILE), {
              roomId,
              startedAt: now(),
              cleanupPending: true,
            })
          } catch (markerError) {
            const markerWarning = `room ${roomId} cleanup marker is missing after failed removal: ${markerError?.code ?? 'marker error'}`
            this.log.warn(markerWarning)
            this.warnings.push(markerWarning)
          }
          const warning = `room ${roomId} directory cleanup is pending after delete: ${error?.code ?? 'remove error'}`
          this.log.warn(warning)
          this.warnings.push(warning)
        }
        // Remove room-scoped home directory; workspace-scoped homes are kept.
        if (state.room.settings?.homeScope === 'room') {
          await removeTree(join(this.homesDir, 'rooms', roomId)).catch(() => {})
        }
        this.rooms.delete(roomId)
        this.notifyRuntime('roomDeleted', { roomId, sessions: preflight.memberSessions })
        // A deleted room may have held a workspace lock or a queue position that
        // blocked turns in other rooms. Wake every remaining room so they can
        // re-evaluate the queue.
        this.notifyRuntimeKickAll()
        this.log.info(`room deleted id=${roomId}${requestId ? ` requestId=${requestId}` : ''}`)
        const result = { deleted: true, roomId, ...(cleanupPending ? { cleanupPending: true } : {}) }
        if (requestId) {
          const nowMs = Date.now()
          for (const [key, entry] of this.deletedRequests) {
            if (requestLogExpired(entry?.at, nowMs)) this.removeDeletedRequest(key)
          }
          this.rememberDeletedRequest(requestId, { roomId, result, at: now() })
          try {
            await writeJsonAtomic(join(this.dataDir, DELETED_ROOMS_FILE), Object.fromEntries(this.deletedRequests))
          } catch (error) {
            this.log.warn(`failed to persist delete idempotency record roomId=${roomId}: ${error?.code ?? 'write error'}`)
          }
        }
        return result
      })
    } finally {
      this.unblockTurnMembers(roomId, '*')
    }
  }

  // ---------- member operations ----------

  async memberDefinitionId(roomId, memberId) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      return state.room.members.find(member => member.id === memberId)?.definitionId ?? null
    })
  }

  async addMember(roomId, input, { requestId } = {}) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const canonical = {
        definitionId: input.definitionId,
        name: input.name ?? null,
        roleTag: input.roleTag ?? null,
        model: input.model ?? null,
        acpConfig: input.acpConfig ?? null,
        permissionTier: input.permissionTier ?? null,
        personaOverride: input.personaOverride ?? null,
      }
      if (requestId) {
        const existing = state.room.members.find(member => member.createdRequestId === requestId)
        if (existing) {
          const same = isPlainObject(existing.createdRequest) && jsonEqual(existing.createdRequest, canonical)
          if (!same) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          return { member: publicMember(existing), replayed: true }
        }
        const tombstone = this.getCreatedRequestTombstone(createdMemberTombstoneKey(roomId, requestId))
        if (tombstone) {
          if (!jsonEqual(tombstone.canonical, canonical)) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          throw new HubError(ErrorCodes.STALE, '创建请求关联的成员已移除，不能再次使用该 requestId 添加成员', 410, {
            requestId,
            roomId,
            memberId: tombstone.memberId ?? null,
          })
        }
      }
      this.assertInstanceWritable()
      await this.assertRoomWritable(state)
      const definitions = await this.requireDefinitions()
      const definition = definitions.find(item => item.id === input.definitionId)
      if (!definition) throw new HubError(ErrorCodes.NOT_FOUND, 'definition not found', 404)
      if (input.permissionTier !== undefined && !definition.supportedTiers.includes(input.permissionTier)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'permissionTier is not supported by this definition', 400)
      }
      const tier = input.permissionTier ?? definition.defaultTier ?? DEFAULT_PERMISSION_TIER
      if (!definition.supportedTiers.includes(tier)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'permissionTier is not supported by this definition', 400)
      }
      if (definition.type === 'acp' && input.model !== undefined && input.model !== null
        && !definition.models.some(model => model.id === input.model.id)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'model is not declared by this definition', 400)
      }
      if (definition.type === 'acp' && input.model && input.model.effort !== undefined) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'model.effort is not supported for ACP members; use acpConfig', 400)
      }
      const stamp = now()
      const memberId = makeId()
      let room = state.room
      if (definition.type === 'acp') {
        const confirmations = normalizeRiskConfirmations(room.settings.riskConfirmations)
        if (!confirmations.acp.includes(definition.id)) {
          throw new HubError(ErrorCodes.RISK_CONFIRMATION_REQUIRED, '添加 ACP 成员前需要先完成该定义的风险确认', 409, {
            scope: 'acp',
            definitionId: definition.id,
          })
        }
        if (tier === 'full' && !confirmations.acpFull.includes(definition.id)) {
          throw new HubError(ErrorCodes.RISK_CONFIRMATION_REQUIRED, '添加完全权限 ACP 成员前需要先完成该定义的风险确认', 409, {
            scope: 'acp-full',
            definitionId: definition.id,
          })
        }
      }
      const homeDir = homeDirectoryFor(this.homesDir, room, memberId)
      const member = {
        id: memberId,
        roomId,
        definitionId: definition.id,
        definitionType: definition.type,
        name: input.name ?? definition.displayName ?? definition.id,
        permissionTier: tier,
        homeDir,
        session: null,
        status: 'idle',
        worktree: null,
        createdAt: stamp,
        updatedAt: stamp,
        ...(input.roleTag !== undefined ? { roleTag: input.roleTag } : {}),
        ...(input.personaOverride !== undefined ? { personaOverride: input.personaOverride } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.acpConfig !== undefined && Object.keys(input.acpConfig).length > 0 ? { acpConfig: input.acpConfig } : {}),
        ...(requestId ? { createdRequestId: requestId } : {}),
        ...(requestId ? { createdRequest: canonical } : {}),
      }
      const nextRoom = { ...room, members: [...room.members, member], updatedAt: stamp }
      const homeExisted = await pathExists(homeDir)
      await ensureDir(homeDir, 0o700)
      try {
        await this.commitRoom(state, nextRoom)
      } catch (error) {
        if (!homeExisted) {
          await removeTree(homeDir).catch(cleanupError => {
            this.log.warn(`failed to clean up member home ${homeDir}: ${cleanupError?.code ?? 'remove error'}`)
          })
        }
        throw error
      }
      return { member: publicMember(member) }
    })
  }

  async updateMember(roomId, memberId, patch) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      await this.assertRoomWritable(state)
      const room = state.room
      const index = room.members.findIndex(member => member.id === memberId)
      if (index < 0) throw new HubError(ErrorCodes.NOT_FOUND, 'member not found', 404)
      if (patch.permissionTier !== undefined || (patch.model !== undefined && patch.model !== null) || patch.acpConfig !== undefined) {
        const definitions = await this.requireDefinitions()
        const definition = definitions.find(item => item.id === room.members[index].definitionId)
        if (!definition) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'definition not found for this member', 400)
        }
        if (patch.permissionTier !== undefined && !definition.supportedTiers.includes(patch.permissionTier)) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'permissionTier is not supported by this definition', 400)
        }
        if (definition.type === 'acp' && patch.model !== undefined && patch.model !== null
          && !definition.models.some(model => model.id === patch.model.id)) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'model is not declared by this definition', 400)
        }
        if (definition.type === 'acp' && patch.model && patch.model.effort !== undefined) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'model.effort is not supported for ACP members; use acpConfig', 400)
        }
        if (definition.type !== 'acp' && patch.acpConfig !== undefined) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'acpConfig is only supported for ACP members', 400)
        }
        if (patch.permissionTier === 'full' && definition.type === 'acp'
          && room.members[index].permissionTier !== 'full'
          && !normalizeRiskConfirmations(room.settings.riskConfirmations).acpFull.includes(definition.id)) {
          throw new HubError(ErrorCodes.RISK_CONFIRMATION_REQUIRED, '切换 ACP 成员到完全权限前需要先完成该定义的风险确认', 409, {
            scope: 'acp-full',
            definitionId: definition.id,
          })
        }
      }
      const stamp = now()
      const next = { ...room.members[index], updatedAt: stamp }
      for (const key of ['name', 'roleTag', 'personaOverride', 'permissionTier']) {
        if (patch[key] !== undefined) next[key] = patch[key]
      }
      if (patch.model !== undefined) {
        if (patch.model === null) delete next.model
        else next.model = patch.model
      }
      if (patch.acpConfig !== undefined) {
        if (patch.acpConfig === null || Object.keys(patch.acpConfig).length === 0) delete next.acpConfig
        else next.acpConfig = patch.acpConfig
      }
      const members = [...room.members]
      members[index] = next
      await this.commitRoom(state, { ...room, members, updatedAt: stamp })
      return { member: publicMember(next) }
    })
  }

  async removeMember(roomId, memberId, options = {}) {
    return this.withRoomOperation(roomId, () => this.removeMemberLocked(roomId, memberId, options))
  }

  async removeMemberLocked(roomId, memberId, { requestId } = {}) {
    // Validate, replay-check and authorize before releasing runtime state.
    // A rejected request must not stop a running member or its session
    // (validated).
    const preflight = await this.enqueue(async () => {
      const state = this.requireState(roomId)
      const canonical = { memberId }
      if (requestId) {
        const saved = lookupRequestLog(state.room, 'removeMember', requestId)
        if (saved) {
          if (!jsonEqual(saved.canonical, canonical)) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          return { done: true, result: { ...saved.result, replayed: true } }
        }
      }
      await this.assertRoomWritable(state)
      const room = state.room
      const index = room.members.findIndex(member => member.id === memberId)
      if (index < 0) {
        const result = { removed: true, already: true, memberId }
        if (requestId) {
          const requestLog = withRequestLog(room, 'removeMember', requestId, canonical, result)
          await this.commitRoom(state, { ...room, requestLog, updatedAt: now() })
        }
        return { done: true, result }
      }
      this.blockTurnMembers(roomId, memberId)
      const removedMember = room.members[index]
      if (typeof removedMember.createdRequestId === 'string' && removedMember.createdRequestId.length > 0) {
        const tombstoneKey = createdMemberTombstoneKey(roomId, removedMember.createdRequestId)
        const canonicalCreate = isPlainObject(removedMember.createdRequest)
          ? removedMember.createdRequest
          : {
              definitionId: removedMember.definitionId,
              name: removedMember.name ?? null,
              roleTag: removedMember.roleTag ?? null,
              model: removedMember.model ?? null,
              permissionTier: removedMember.permissionTier ?? null,
              personaOverride: removedMember.personaOverride ?? null,
            }
        try {
          await this.rememberCreatedRequestTombstonePersisted(tombstoneKey, {
            kind: 'member',
            requestId: removedMember.createdRequestId,
            roomId,
            memberId,
            canonical: canonicalCreate,
            at: now(),
          })
        } catch (error) {
          this.unblockTurnMembers(roomId, memberId)
          throw error
        }
      }
      return { done: false, sessionId: room.members[index].session?.sessionId ?? null }
    })
    if (preflight.done) return preflight.result
    if (this.runtime && typeof this.runtime.releaseMember === 'function') {
      try {
        await this.runtime.releaseMember(roomId, memberId, {
          archive: true,
          sessionId: preflight.sessionId ?? null,
        })
      } catch (error) {
        this.log.warn(`runtime releaseMember failed before remove roomId=${roomId} memberId=${memberId}: ${error?.code ?? 'error'}`)
      }
    }
    try {
      return await this.enqueue(async () => {
        const state = this.requireState(roomId)
        const canonical = { memberId }
        if (requestId) {
          const saved = lookupRequestLog(state.room, 'removeMember', requestId)
          if (saved) {
            if (!jsonEqual(saved.canonical, canonical)) {
              throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
            }
            return { ...saved.result, replayed: true }
          }
        }
        await this.assertRoomWritable(state)
        const room = state.room
        const index = room.members.findIndex(member => member.id === memberId)
        if (index < 0) {
          const result = { removed: true, already: true, memberId }
          if (requestId) {
            const requestLog = withRequestLog(room, 'removeMember', requestId, canonical, result)
            await this.commitRoom(state, { ...room, requestLog, updatedAt: now() })
          }
          return result
        }
        const stamp = now()
        const removedMember = room.members[index]
        const members = room.members.filter(member => member.id !== memberId)
        let activeCleared = false
        for (const turn of state.turns) {
          if (!isUnfinishedTurn(turn) || !turn.targetMemberIds.includes(memberId)) continue
          const remaining = turn.targetMemberIds.filter(id => id !== memberId)
          let updated
          if (remaining.length === 0) {
            updated = { ...turn, state: 'cancelled', endedAt: stamp, error: '成员已移除' }
            delete updated.queued
            if (room.activeTurnId === turn.id) activeCleared = true
          } else {
            updated = { ...turn, targetMemberIds: remaining }
          }
          await this.appendTurn(state, updated)
        }
        const cancelledApprovals = []
        const approvals = state.approvals.map(approval => {
          if (approval.status === 'pending' && approval.memberId === memberId) {
            const changed = { ...approval, status: 'cancelled', decidedBy: 'cancel', decidedAt: stamp }
            cancelledApprovals.push(changed)
            return changed
          }
          return approval
        })
        if (cancelledApprovals.length > 0) await this.writeApprovals(state, approvals)
        const pendingIds = state.approvals.filter(approval => approval.status === 'pending').map(approval => approval.id)
        const result = { removed: true, memberId }
        await this.commitRoom(state, {
          ...room,
          members,
          pendingApprovalIds: pendingIds,
          updatedAt: stamp,
          ...(activeCleared ? { activeTurnId: null } : {}),
          ...(requestId ? { requestLog: withRequestLog(room, 'removeMember', requestId, canonical, result) } : {}),
        })
        this.log.info(`member removed roomId=${roomId} memberId=${memberId}${requestId ? ` requestId=${requestId}` : ''}`)
        this.notifyRuntime('memberRemoved', { roomId, memberId, sessionId: removedMember.session?.sessionId ?? null })
        for (const approval of cancelledApprovals) {
          this.notifyRuntime('approvalDecided', { roomId, approvalId: approval.id, approval: publicApproval(approval) })
        }
        // Removing a member may cancel a queued turn or shorten a turn; wake
        // other rooms so a released workspace lock is not left idle.
        this.notifyRuntimeKickAll()
        return result
      })
    } finally {
      this.unblockTurnMembers(roomId, memberId)
    }
  }

  async disconnectMember(roomId, memberId, options = {}) {
    return this.withRoomOperation(roomId, () => this.disconnectMemberLocked(roomId, memberId, options))
  }

  async disconnectMemberLocked(roomId, memberId, { requestId } = {}) {
    const preflight = await this.enqueue(async () => {
      const state = this.requireState(roomId)
      let index = state.room.members.findIndex(member => member.id === memberId)
      const existing = index >= 0 ? state.room.members[index] : null
      // An already-persisted terminal replay is returned even on a
      // locked/read-only instance; a fresh or unknown request still goes
      // through the write gate.
      if (requestId && existing && existing.disconnectRequestId === requestId) {
        return { done: true, result: { member: publicMember(existing), replayed: true } }
      }
      this.assertInstanceWritable()
      if (state.readonly) await this.assertRoomWritable(state, { allowStale: true })
      if (index < 0) throw new HubError(ErrorCodes.NOT_FOUND, 'member not found', 404)
      await this.assertRoomWritable(state, { allowStale: true })
      this.blockTurnMembers(roomId, memberId)
      return { done: false, sessionId: existing.session?.sessionId ?? null }
    })
    if (preflight.done) return preflight.result
    if (this.runtime && typeof this.runtime.releaseMember === 'function') {
      try {
        await this.runtime.releaseMember(roomId, memberId, {
          archive: false,
          sessionId: preflight.sessionId ?? null,
        })
      } catch (error) {
        this.log.warn(`runtime releaseMember failed before disconnect roomId=${roomId} memberId=${memberId}: ${error?.code ?? 'error'}`)
      }
    }
    try {
      return await this.enqueue(async () => {
        const state = this.requireState(roomId)
        let index = state.room.members.findIndex(member => member.id === memberId)
        const existing = index >= 0 ? state.room.members[index] : null
        if (requestId && existing && existing.disconnectRequestId === requestId) {
          return { member: publicMember(existing), replayed: true }
        }
        this.assertInstanceWritable()
        if (state.readonly) await this.assertRoomWritable(state, { allowStale: true })
        if (index < 0) {
          throw new HubError(ErrorCodes.NOT_FOUND, 'member not found', 404)
        }
        await this.assertRoomWritable(state, { allowStale: true })
        const room = state.room
        index = room.members.findIndex(member => member.id === memberId)
        if (index < 0) throw new HubError(ErrorCodes.NOT_FOUND, 'member not found', 404)
        const stamp = now()
        const member = room.members[index]
        if (requestId && member.disconnectRequestId === requestId) {
          return { member: publicMember(member), replayed: true }
        }
        // Disconnect must stay possible while definitions are paused so a member
        // can still be detached; read the raw snapshot without the write gate.
        const snapshot = await this.readDefinitionsSnapshot()
        const definitions = Array.isArray(snapshot?.raw) ? snapshot.raw : []
        const definition = definitions.find(item => item.id === member.definitionId)
        const hasAcpSession = member.session && (
          typeof member.session.acpSessionId === 'string' || typeof member.session.pid === 'number'
        )
        const runtime = definition?.type === 'acp'
          ? 'acp'
          : definition?.type === 'dsh'
            ? 'dsh'
            : hasAcpSession ? 'acp' : 'dsh'
        const next = {
          ...member,
          status: runtime === 'dsh' ? 'idle' : 'offline',
          updatedAt: stamp,
          ...(requestId ? { disconnectRequestId: requestId } : {}),
        }
        if (runtime === 'acp') next.session = null
        let activeCleared = false
        const nowStamp = stamp
        for (const turn of state.turns) {
          if (!isUnfinishedTurn(turn) || !turn.targetMemberIds.includes(memberId)) continue
          const remaining = turn.targetMemberIds.filter(id => id !== memberId)
          let updated
          if (remaining.length === 0) {
            updated = { ...turn, state: 'cancelled', endedAt: nowStamp, error: '成员已断开' }
            delete updated.queued
            if (room.activeTurnId === turn.id) activeCleared = true
          } else {
            updated = { ...turn, targetMemberIds: remaining }
          }
          await this.appendTurn(state, updated)
        }
        const cancelledApprovals = []
        const approvals = state.approvals.map(approval => {
          if (approval.status === 'pending' && approval.memberId === memberId) {
            const changed = { ...approval, status: 'cancelled', decidedBy: 'cancel', decidedAt: nowStamp }
            cancelledApprovals.push(changed)
            return changed
          }
          return approval
        })
        if (cancelledApprovals.length > 0) await this.writeApprovals(state, approvals)
        const pendingIds = state.approvals.filter(approval => approval.status === 'pending').map(approval => approval.id)
        const members = [...room.members]
        members[index] = next
        await this.commitRoom(state, {
          ...room,
          members,
          pendingApprovalIds: pendingIds,
          ...(activeCleared ? { activeTurnId: null } : {}),
          updatedAt: stamp,
        })
        this.notifyRuntime('memberDisconnected', { roomId, memberId, sessionId: next.session?.sessionId ?? null })
        for (const approval of cancelledApprovals) {
          this.notifyRuntime('approvalDecided', { roomId, approvalId: approval.id, approval: publicApproval(approval) })
        }
        this.notifyRuntimeKickAll()
        return { member: publicMember(next) }
      })
    } finally {
      this.unblockTurnMembers(roomId, memberId)
    }
  }

  async readDefinitionsSnapshot() {
    const holder = this.getService('__hubDefinitions')
    if (!holder || typeof holder.snapshot !== 'function') return null
    try {
      return await holder.snapshot()
    } catch {
      return null
    }
  }

  async requireDefinitions() {
    const snapshot = await this.readDefinitionsSnapshot()
    if (!snapshot) {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'definitions are unavailable', 503)
    }
    if (snapshot.integrity?.paused) {
      throw new HubError(
        ErrorCodes.DEFINITIONS_UNCONFIRMED,
        'definitions 完整性未确认，已暂停成员定义相关操作',
        409,
        { status: snapshot.integrity.status },
      )
    }
    return snapshot.raw
  }

  // ---------- messages / turns ----------

  async postMessage(roomId, { text, mentions, requestId }) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      let room = state.room
      const mentionsList = Array.isArray(mentions) ? mentions : []
      const canonical = { text, mentions: normalizeMentions(mentionsList) }
      if (requestId) {
        const existingMessage = state.messages.find(item => item.kind === 'user' && item.requestId === requestId)
        const existingTurn = state.turns.find(item => item.requestId === requestId)
        if (existingMessage || existingTurn) {
          const turn = existingTurn ?? state.turns.find(item => item.id === existingMessage?.turnId)
          const saved = existingMessage && isPlainObject(existingMessage.createdRequest)
            ? existingMessage.createdRequest
            : null
          const legacyTargets = mentionsList.length > 0 ? dedupe(mentionsList) : room.members.map(member => member.id)
          const sameMessage = existingMessage !== undefined
            && (saved !== null
              ? jsonEqual({
                text: saved.text,
                mentions: normalizeMentions(Array.isArray(saved.mentions) ? saved.mentions : []),
              }, canonical)
              : existingMessage.text === text)
          const same = sameMessage
            && (turn === undefined
              ? true
              : turn.kind === 'discussion' && (saved !== null || jsonEqual(turn.targetMemberIds, legacyTargets)))
          if (!same) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          if (turn === undefined) {
            // The previous attempt persisted the user message but stopped
            // before persisting its discussion turn. Complete the missing turn for
            // the same requestId instead of failing every retry with a permanent 409.
            if (!existingMessage.turnId) {
              throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
            }
            this.assertInstanceWritable()
            await this.assertRoomWritable(state)
            this.assertTurnStartAllowed(roomId, legacyTargets)
            room = state.room
            const lockKey = this.config.lockScope === 'room' ? room.id : room.workspaceId
            const rebuiltSeq = ++this.nextQueueSeq
            const rebuilt = {
              id: existingMessage.turnId,
              roomId: state.id,
              kind: 'discussion',
              // Chat messages are the task text for discussion turns; without
              // it buildPrompt emits an empty task to the members.
              taskText: existingMessage.text,
              taskSource: 'user',
              targetMemberIds: legacyTargets,
              mode: 'serial',
              state: 'queued',
              seq: rebuiltSeq,
              lockKey,
              requestId,
              createdRequest: canonical,
              memberNames: this.memberNamesSnapshot(room, legacyTargets),
              queued: { waitingOn: { lockKey }, seq: rebuiltSeq },
            }
            await this.appendTurn(state, rebuilt)
            await this.commitRoom(state, { ...room, updatedAt: now() })
            this.notifyRuntime('kick', { roomId })
            return { message: publicMessage(existingMessage), turn: publicTurn(rebuilt), replayed: true }
          }
          return { message: publicMessage(existingMessage), turn: publicTurn(turn), replayed: true }
        }
      }
      this.assertInstanceWritable()
      await this.assertRoomWritable(state)
      room = state.room
      let targets
      if (mentionsList.length > 0) {
        const ids = new Set(room.members.map(member => member.id))
        for (const id of mentionsList) {
          if (!ids.has(id)) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'mention is not a member of this room', 400)
        }
        targets = dedupe(mentionsList)
      } else {
        targets = room.members.map(member => member.id)
      }
      this.assertTurnStartAllowed(roomId, targets)
      const stamp = now()
      const message = this.nextMessage(state, {
        kind: 'user',
        author: { type: 'user', name: '用户' },
        text,
        requestId,
        ...(requestId ? { createdRequest: canonical } : {}),
      })
      const turn = this.nextTurn(room, {
        kind: 'discussion',
        taskText: text,
        taskSource: 'user',
        targetMemberIds: targets,
        mode: 'serial',
        requestId,
        memberNames: this.memberNamesSnapshot(room, targets),
      })
      message.turnId = turn.id
      await this.appendMessage(state, message)
      await this.appendTurn(state, turn)
      const nextRoom = { ...room, updatedAt: stamp }
      await this.commitRoom(state, nextRoom)
      this.notifyRuntime('kick', { roomId })
      return { message: publicMessage(message), turn: publicTurn(turn) }
    })
  }

  async postSystemMessage(roomId, { text, turnId, meta } = {}) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      this.assertInstanceWritable()
      await this.assertRoomWritable(state)
      const message = this.nextMessage(state, {
        kind: 'system',
        author: { type: 'system', name: 'Agent Hub' },
        text: typeof text === 'string' ? text : '',
        status: 'done',
        ...(typeof turnId === 'string' ? { turnId } : {}),
        ...(isPlainObject(meta) ? { meta } : {}),
      })
      await this.appendMessage(state, message)
      await this.commitRoom(state, { ...state.room, updatedAt: message.createdAt })
      return publicMessage(message)
    })
  }

  nextTurn(room, fields) {
    const id = makeId()
    const lockKey = fields.mode === 'parallel' ? null : (this.config.lockScope === 'room' ? room.id : room.workspaceId)
    const seq = ++this.nextQueueSeq
    return {
      id,
      roomId: room.id,
      kind: fields.kind,
      targetMemberIds: fields.targetMemberIds,
      mode: fields.mode,
      state: 'queued',
      seq,
      lockKey,
      ...(fields.taskText !== undefined ? { taskText: fields.taskText } : {}),
      ...(fields.taskSource !== undefined ? { taskSource: fields.taskSource } : {}),
      ...(fields.retryOf !== undefined ? { retryOf: fields.retryOf } : {}),
      ...(fields.requestId !== undefined ? { requestId: fields.requestId } : {}),
      ...(fields.createdRequest !== undefined ? { createdRequest: fields.createdRequest } : {}),
      ...(isPlainObject(fields.memberNames) ? { memberNames: clone(fields.memberNames) } : {}),
      queued: { waitingOn: fields.mode === 'parallel' ? { lockKey: null } : { lockKey }, seq },
    }
  }

  /** Persist the member display names at turn creation so later removals/renames do not blank history. */
  memberNamesSnapshot(room, memberIds) {
    const snapshot = {}
    for (const id of new Set(Array.isArray(memberIds) ? memberIds : [])) {
      const member = room.members.find(item => item.id === id)
      if (member) snapshot[id] = member.name
    }
    return snapshot
  }

  async postTurns(roomId, { kind, targetMemberIds, mode, text, taskSource, retryOf, requestId }) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      let room = state.room
      let retrySource = null
      if (retryOf !== undefined) {
        if (taskSource !== 'retry') {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, "retryOf requires taskSource 'retry'", 400)
        }
        retrySource = state.turns.find(item => item.id === retryOf)
        if (!retrySource || (retrySource.state !== 'failed' && retrySource.state !== 'cancelled')) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'retryOf must reference a failed or cancelled turn in this room', 400)
        }
      }
      const effectiveMode = mode ?? room.settings.executionMode
      const normalizedTargets = dedupe(targetMemberIds)
      // Persist the client's original request fields so a replay stays identical
      // even when room settings (e.g. default executionMode) change and the turn
      // is reloaded after a restart.
      const canonical = {
        kind,
        targetMemberIds: normalizedTargets,
        mode: mode ?? null,
        text: text ?? null,
        ...(taskSource !== undefined ? { taskSource } : {}),
        ...(retryOf !== undefined ? { retryOf } : {}),
      }
      if (requestId) {
        const existingTurn = state.turns.find(item => item.requestId === requestId)
        if (existingTurn) {
          const existingMessage = state.messages.find(item => item.kind === 'user' && item.turnId === existingTurn.id)
          const saved = isPlainObject(existingTurn.createdRequest) ? existingTurn.createdRequest : null
          // A retry turn carries task text without appending another user message
          // its replay must also expect no message.
          const expectsMessage = typeof text === 'string' && taskSource !== 'retry'
          const same = saved !== null
            ? jsonEqual(saved, canonical) && (expectsMessage ? existingMessage?.text === text : existingMessage === undefined)
            : existingTurn.kind === kind
              && jsonEqual(existingTurn.targetMemberIds, normalizedTargets)
              && (existingTurn.mode ?? null) === (effectiveMode ?? null)
              && (existingTurn.retryOf ?? null) === (retryOf ?? null)
              && (expectsMessage ? existingMessage?.text === text : existingMessage === undefined)
          if (!same) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          return {
            turn: publicTurn(existingTurn),
            ...(existingMessage ? { message: publicMessage(existingMessage) } : {}),
            replayed: true,
          }
        }
        const orphanMessage = state.messages.find(item => item.kind === 'user' && item.requestId === requestId)
        if (orphanMessage) {
          const savedMessage = isPlainObject(orphanMessage.createdRequest) ? orphanMessage.createdRequest : null
          const expectsMessage = typeof text === 'string' && taskSource !== 'retry'
          const same = savedMessage !== null
            ? jsonEqual(savedMessage, canonical) && (expectsMessage ? orphanMessage.text === text : true)
            : (expectsMessage && orphanMessage.kind === 'user' && typeof text === 'string' && orphanMessage.text === text)
          if (!same) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          if (orphanMessage.kind !== 'user' || !orphanMessage.turnId) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          const turnById = state.turns.find(item => item.id === orphanMessage.turnId)
          if (turnById) {
            return { turn: publicTurn(turnById), message: publicMessage(orphanMessage), replayed: true }
          }
          // The previous attempt persisted the user message but stopped
          // before persisting its execution turn. Complete the missing turn for
          // the same requestId instead of duplicating the user message.
          this.assertInstanceWritable()
          await this.assertRoomWritable(state)
          this.assertTurnStartAllowed(roomId, normalizedTargets)
          room = state.room
          const lockKey = effectiveMode === 'parallel' ? null : (this.config.lockScope === 'room' ? room.id : room.workspaceId)
          const orphanSeq = ++this.nextQueueSeq
          const rebuilt = {
            id: orphanMessage.turnId,
            roomId: state.id,
            kind,
            targetMemberIds: normalizedTargets,
            mode: effectiveMode,
            state: 'queued',
            seq: orphanSeq,
            lockKey,
            taskText: orphanMessage.text,
            taskSource: taskSource ?? 'user',
            ...(retryOf !== undefined ? { retryOf } : {}),
            requestId,
            createdRequest: canonical,
            memberNames: this.memberNamesSnapshot(room, normalizedTargets),
            queued: { waitingOn: effectiveMode === 'parallel' ? { lockKey: null } : { lockKey }, seq: orphanSeq },
          }
          await this.appendTurn(state, rebuilt)
          await this.commitRoom(state, { ...room, updatedAt: now() })
          this.notifyRuntime('kick', { roomId })
          return { turn: publicTurn(rebuilt), message: publicMessage(orphanMessage), replayed: true }
        }
      }
      if (retryOf !== undefined) {
        const existingRetry = state.turns.find(item =>
          item.retryOf === retryOf && item.state !== 'failed' && item.state !== 'cancelled')
        if (existingRetry) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'this turn already has an active or completed retry', 400, {
            retryOf,
            retryTurnId: existingRetry.id,
          })
        }
      }
      this.assertInstanceWritable()
      await this.assertRoomWritable(state)
      this.assertTurnStartAllowed(roomId, normalizedTargets)
      room = state.room
      const memberIds = new Set(room.members.map(member => member.id))
      for (const id of targetMemberIds) {
        if (!memberIds.has(id)) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'target member is not in this room', 400)
      }
      this.assertTurnStartAllowed(roomId, normalizedTargets)
      if (effectiveMode === 'parallel') {
        if (room.settings.executionMode !== 'parallel' || room.settings.riskConfirmations.parallel !== true) {
          throw new HubError(ErrorCodes.RISK_CONFIRMATION_REQUIRED, 'parallel 执行需要先完成风险确认并开启 parallel 模式', 409, { scope: 'parallel' })
        }
      }
      const stamp = now()
      let taskText = text
      let message
      if (typeof text === 'string') {
        taskText = text
        if (taskSource !== 'retry') {
          message = this.nextMessage(state, {
            kind: 'user',
            author: { type: 'user', name: '用户' },
            text,
            requestId,
            ...(requestId ? { createdRequest: canonical } : {}),
          })
        }
      } else if (retryOf !== undefined) {
        const sourceMessage = state.messages.find(item => item.kind === 'user' && item.turnId === retrySource?.id)
        const sourceText = typeof retrySource?.taskText === 'string' && retrySource.taskText.length > 0
          ? retrySource.taskText
          : sourceMessage?.text
        if (typeof sourceText !== 'string' || sourceText.length === 0) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'retry source has no stored task text', 400)
        }
        taskText = sourceText
      } else {
        const lastUser = [...state.messages].reverse().find(item => item.kind === 'user')
        if (!lastUser) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'no task text and no previous user message', 400)
        taskText = lastUser.text
      }
      const turn = this.nextTurn(room, {
        kind,
        targetMemberIds: normalizedTargets,
        mode: effectiveMode,
        taskText,
        taskSource: taskSource ?? 'user',
        ...(retryOf !== undefined ? { retryOf } : {}),
        requestId,
        ...(requestId ? { createdRequest: canonical } : {}),
        memberNames: this.memberNamesSnapshot(room, normalizedTargets),
      })
      if (message) {
        message.turnId = turn.id
        await this.appendMessage(state, message)
      }
      await this.appendTurn(state, turn)
      await this.commitRoom(state, { ...room, updatedAt: stamp })
      this.notifyRuntime('kick', { roomId })
      return { turn: publicTurn(turn), ...(message ? { message: publicMessage(message) } : {}) }
    })
  }

  async stop(roomId, { turnId, requestId } = {}) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const canonical = { turnId: turnId ?? null }
      if (requestId) {
        const saved = lookupRequestLog(state.room, 'stop', requestId)
        if (saved) {
          if (!jsonEqual(saved.canonical, canonical)) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          return { ...saved.result, replayed: true }
        }
      }
      await this.assertRoomWritable(state)
      const targets = []
      if (typeof turnId === 'string') {
        const turn = state.turns.find(item => item.id === turnId)
        if (!turn) throw new HubError(ErrorCodes.NOT_FOUND, 'turn not found', 404)
        if (isUnfinishedTurn(turn)) targets.push(turn)
      } else {
        for (const turn of state.turns) {
          if (isUnfinishedTurn(turn)) targets.push(turn)
        }
      }
      const cancelled = await this.cancelTurnsInternal(state, targets, { error: '用户已停止', bumpUpdatedAt: true })
      const result = { cancelledTurnIds: cancelled, turnId: turnId ?? null }
      if (requestId) {
        const nextRoom = {
          ...state.room,
          requestLog: withRequestLog(state.room, 'stop', requestId, canonical, result),
        }
        await this.commitRoom(state, nextRoom)
      }
      this.log.info(`stop roomId=${roomId}${turnId ? ` turnId=${turnId}` : ''} cancelled=${cancelled.length}`)
      return result
    })
  }

  // ---------- risk confirmations ----------

  async confirmRisk(roomId, body, { requestId } = {}) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      let room = state.room
      const canonical = body.kind === 'acp'
        ? { kind: 'acp', definitionId: body.definitionId }
        : body.kind === 'acp-full'
          ? { kind: 'acp-full', definitionId: body.definitionId }
          : body.kind === 'parallel' ? { kind: 'parallel' } : null
      if (canonical === null) {
        throw new HubError(ErrorCodes.RISK_CONFIRMATION_INVALID, 'unknown risk confirmation kind', 400)
      }
      if ((canonical.kind === 'acp' || canonical.kind === 'acp-full') && typeof body.definitionId !== 'string') {
        throw new HubError(ErrorCodes.RISK_CONFIRMATION_INVALID, 'definitionId must reference an ACP definition', 400)
      }
      if (typeof requestId !== 'string' || requestId.length === 0) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId is required', 400)
      }
      let savedRequests = isPlainObject(room.riskRequests) ? room.riskRequests : {}
      if (requestId && Object.prototype.hasOwnProperty.call(savedRequests, requestId)) {
        if (!jsonEqual(savedRequests[requestId], canonical)) {
          throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
        }
        return {
          room: publicRoom(room),
          riskConfirmations: normalizeRiskConfirmations(room.settings.riskConfirmations),
          replayed: true,
        }
      }
      this.assertInstanceWritable()
      await this.assertRoomWritable(state)
      room = state.room
      savedRequests = isPlainObject(room.riskRequests) ? room.riskRequests : {}
      const confirmations = normalizeRiskConfirmations(room.settings.riskConfirmations)
      if (body.kind === 'acp' || body.kind === 'acp-full') {
        const definitions = await this.requireDefinitions()
        const definition = definitions.find(item => item.id === body.definitionId)
        if (!definition || definition.type !== 'acp') {
          throw new HubError(ErrorCodes.RISK_CONFIRMATION_INVALID, 'definitionId must reference an ACP definition', 400)
        }
        if (body.kind === 'acp') {
          if (!confirmations.acp.includes(body.definitionId)) confirmations.acp.push(body.definitionId)
        } else if (!confirmations.acpFull.includes(body.definitionId)) {
          confirmations.acpFull.push(body.definitionId)
        }
      } else if (body.kind === 'parallel') {
        confirmations.parallel = true
      }
      let nextRiskRequests
      if (requestId) {
        const entries = Object.keys(savedRequests).map(key => [key, savedRequests[key]])
        const next = {}
        for (const [key, value] of entries.slice(-(RISK_REQUEST_LIMIT - 1))) {
          Object.defineProperty(next, key, { value, enumerable: true, writable: true, configurable: true })
        }
        Object.defineProperty(next, requestId, { value: canonical, enumerable: true, writable: true, configurable: true })
        nextRiskRequests = next
      }
      const nextRoom = {
        ...room,
        settings: { ...room.settings, riskConfirmations: confirmations },
        updatedAt: now(),
        ...(nextRiskRequests ? { riskRequests: nextRiskRequests } : {}),
      }
      const committed = await this.commitRoom(state, nextRoom)
      this.log.info(`risk confirmation roomId=${roomId} kind=${body.kind}${body.definitionId ? ` definitionId=${body.definitionId}` : ''}`)
      return { room: publicRoom(committed), riskConfirmations: confirmations }
    })
  }

  // ---------- approvals ----------

  async decideApproval(roomId, approvalId, { decision, requestId }) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const existingIndex = state.approvals.findIndex(approval => approval.id === approvalId)
      if (existingIndex >= 0) {
        const existing = state.approvals[existingIndex]
        if (existing.roomId === roomId && existing.status !== 'pending' && requestId && existing.decisionRequestId === requestId) {
          const storedDecision = existing.decision ?? (existing.status === 'allowed' ? 'allow-once' : 'reject')
          if (storedDecision !== decision) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different decision', 409)
          }
          return { approval: publicApproval(existing) }
        }
      }
      this.assertInstanceWritable()
      await this.assertRoomWritable(state)
      await this.expireApprovalsInternal(state)
      const index = state.approvals.findIndex(approval => approval.id === approvalId)
      if (index < 0) throw new HubError(ErrorCodes.NOT_FOUND, 'approval not found', 404)
      const approval = state.approvals[index]
      if (approval.roomId !== roomId) throw new HubError(ErrorCodes.NOT_FOUND, 'approval not found', 404)
      if (approval.status !== 'pending') {
        if (requestId && approval.decisionRequestId === requestId) {
          const storedDecision = approval.decision ?? (approval.status === 'allowed' ? 'allow-once' : 'reject')
          if (storedDecision !== decision) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different decision', 409)
          }
          return { approval: publicApproval(approval) }
        }
        if (approval.status === 'expired' || (approval.status === 'cancelled' && approval.decidedBy === 'timeout')) {
          throw new HubError(ErrorCodes.APPROVAL_EXPIRED, 'approval has expired', 409)
        }
        throw new HubError(ErrorCodes.APPROVAL_ALREADY_DECIDED, 'approval was already decided', 409)
      }
      const stamp = now()
      const next = { ...approval, decidedAt: stamp, decidedBy: 'user', decisionRequestId: requestId, decision }
      if (decision === 'allow-once') {
        const allowOption = approval.options.find(option => option.kind === 'allow-once')
        if (!allowOption) {
          throw new HubError(ErrorCodes.APPROVAL_OPTION_UNAVAILABLE, 'allow-once is not available for this approval', 409)
        }
        next.status = 'allowed'
        if (allowOption.id !== undefined) next.decidedOptionId = allowOption.id
      } else {
        const rejectOption = approval.options.find(option => option.kind === 'reject')
        if (rejectOption) {
          next.status = 'rejected'
          if (rejectOption.id !== undefined) next.decidedOptionId = rejectOption.id
        } else {
          next.status = 'cancelled'
        }
      }
      const approvals = [...state.approvals]
      approvals[index] = next
      const previous = state.approvals
      await this.writeApprovals(state, approvals)
      const pendingIds = state.approvals.filter(a => a.status === 'pending').map(a => a.id)
      const memberStillWaiting = pendingIds.some(id => state.approvals.find(item => item.id === id)?.memberId === approval.memberId)
      const members = state.room.members.map(member => (
        member.id === approval.memberId && member.status === 'waiting-approval' && !memberStillWaiting
          ? { ...member, status: 'thinking', updatedAt: stamp }
          : member
      ))
      try {
        await this.commitRoom(state, { ...state.room, pendingApprovalIds: pendingIds, members, updatedAt: stamp })
      } catch (error) {
        // Keep the approval decision and the room's pendingApprovalIds
        // snapshot consistent when writing the room fails.
        try {
          await writeJsonAtomic(join(state.dir, APPROVALS_FILE), pruneApprovals(previous))
          state.approvals = previous
          this.log.warn(`approval decision commit failed roomId=${roomId}: approvals rolled back after room commit failure`)
        } catch (rollbackError) {
          state.approvals = previous
          this.log.warn(`approval decision commit failed roomId=${roomId}: approvals rollback failed (${rollbackError?.code ?? 'error'})`)
        }
        throw error
      }
      this.log.info(`approval decided roomId=${roomId} approvalId=${approvalId} decision=${decision} status=${next.status}`)
      this.notifyRuntime('approvalDecided', { roomId, approvalId, approval: publicApproval(next) })
      return { approval: publicApproval(next) }
    })
  }

  // ---------- runtime-facing persistence ----------

  async readRoomForRuntime(roomId) {
    const state = this.rooms.get(roomId)
    if (!state || state.missingDir) return null
    let ws
    try {
      ws = await this.workspaceStateFor(state.room)
    } catch {
      ws = 'unavailable'
    }
    const readonly = this.getReadonly(state, ws)
    return {
      room: state.room,
      messages: state.messages,
      turns: state.turns,
      approvals: state.approvals,
      nextSeq: state.nextSeq,
      workspaceState: ws,
      readonly,
      locked: this.locked,
    }
  }

  async setMemberRuntime(roomId, memberId, patch = {}) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      let room = state.room
      let index = room.members.findIndex(member => member.id === memberId)
      if (index < 0) throw new HubError(ErrorCodes.NOT_FOUND, 'member not found', 404)
      const persist = await this.runtimeWriteGate(state)
      room = state.room
      index = room.members.findIndex(member => member.id === memberId)
      if (index < 0) throw new HubError(ErrorCodes.NOT_FOUND, 'member not found', 404)
      const stamp = now()
      const before = room.members[index]
      const next = { ...before, updatedAt: stamp }
      if (typeof patch.status === 'string' && MEMBER_STATUS.has(patch.status)) next.status = patch.status
      if (patch.session !== undefined) next.session = normalizeSession(patch.session)
      if (patch.appliedPreset !== undefined) {
        if (patch.appliedPreset === null) delete next.appliedPreset
        else if (typeof patch.appliedPreset === 'string') next.appliedPreset = patch.appliedPreset
      }
      if (patch.appliedApproval !== undefined) {
        if (patch.appliedApproval === null) delete next.appliedApproval
        else if (patch.appliedApproval === 'ask' || patch.appliedApproval === 'never') next.appliedApproval = patch.appliedApproval
      }
      if (patch.lastError !== undefined) {
        if (patch.lastError === null) delete next.lastError
        else if (typeof patch.lastError === 'string') next.lastError = patch.lastError
      }
      if (Number.isInteger(patch.lastSeenSeq)) next.lastSeenSeq = patch.lastSeenSeq
      // Tool events can report the same transient status repeatedly; skip the
      // write when nothing but the timestamp changed.
      const { updatedAt: _beforeAt, ...beforeFields } = before
      const { updatedAt: _nextAt, ...nextFields } = next
      if (jsonEqual(beforeFields, nextFields)) return publicMember(before)
      const members = [...room.members]
      members[index] = next
      // Member runtime updates keep room.updatedAt unchanged (the rooms-index
      // summary only depends on room-level fields), so the index stays in sync.
      await this.runtimeWriteRoom(state, { ...room, members }, persist, { skipIndex: true })
      return publicMember(next)
    })
  }

  async addTemporaryAcpRecord(roomId, record = {}) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const persist = await this.runtimeWriteGate(state)
      const room = state.room
      const stamp = now()
      const entry = normalizeTemporaryAcpRecord({
        ...record,
        id: makeId(),
        createdAt: stamp,
      })
      if (!entry) return null
      const temporaryAcpRecords = [...(room.temporaryAcpRecords || []), entry].slice(-64)
      await this.runtimeWriteRoom(state, { ...room, temporaryAcpRecords, updatedAt: stamp }, persist)
      return entry.id
    })
  }

  async updateTemporaryAcpRecord(roomId, id, patch = {}) {
    if (typeof id !== 'string' || id.length === 0) return false
    const logId = value => sanitizeLogLine(String(value), '?', 120)
    if (!isPlainObject(patch)) {
      this.log.warn(`temporary ACP record update rejected: patch is not an object (room=${logId(roomId)} id=${logId(id)})`)
      return false
    }
    const allowed = { acpSessionId: RECORD_PRINTABLE_RE, pidStartedAt: RECORD_TOKEN_RE }
    const changes = {}
    for (const key of Object.keys(patch)) {
      if (patch[key] === undefined) continue
      if (!Object.hasOwn(allowed, key)) {
        this.log.warn(`temporary ACP record update rejected: unsupported field ${logId(key)} (room=${logId(roomId)} id=${logId(id)})`)
        return false
      }
      if (typeof patch[key] !== 'string' || !allowed[key].test(patch[key])) {
        this.log.warn(`temporary ACP record update rejected: invalid field ${logId(key)} (room=${logId(roomId)} id=${logId(id)})`)
        return false
      }
      changes[key] = patch[key]
    }
    if (Object.keys(changes).length === 0) return true
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const persist = await this.runtimeWriteGate(state)
      const room = state.room
      const list = Array.isArray(room.temporaryAcpRecords) ? room.temporaryAcpRecords : []
      const index = list.findIndex(item => item.id === id)
      if (index < 0) return false
      const stamp = now()
      const next = { ...list[index], ...changes }
      const temporaryAcpRecords = [...list]
      temporaryAcpRecords[index] = next
      await this.runtimeWriteRoom(state, { ...room, temporaryAcpRecords, updatedAt: stamp }, persist)
      return true
    })
  }

  async removeTemporaryAcpRecord(roomId, id) {
    if (typeof id !== 'string' || id.length === 0) return false
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const persist = await this.runtimeWriteGate(state)
      const room = state.room
      const list = Array.isArray(room.temporaryAcpRecords) ? room.temporaryAcpRecords : []
      const next = list.filter(item => item.id !== id)
      if (next.length === list.length) return false
      const stamp = now()
      await this.runtimeWriteRoom(state, { ...room, temporaryAcpRecords: next, updatedAt: stamp }, persist)
      return true
    })
  }

  async beginTurn(roomId, turnId, memberId) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      if (this.isTurnStartBlocked(roomId, memberId)) return null
      await this.assertRoomWritable(state)
      const room = state.room
      const turn = state.turns.find(item => item.id === turnId)
      if (!turn || (turn.state !== 'queued' && turn.state !== 'running')) return null
      if (turn.state === 'running' && room.activeTurnId !== turnId) return null
      if (!turn.targetMemberIds.includes(memberId)) return null
      if (!room.members.some(member => member.id === memberId)) return null
      const stamp = now()
      const updated = { ...turn, state: 'running', startedAt: turn.startedAt ?? stamp }
      delete updated.queued
      await this.appendTurn(state, updated)
      const members = room.members.map(member => (
        member.id === memberId ? { ...member, status: 'thinking', updatedAt: stamp } : member
      ))
      await this.commitRoom(state, { ...room, members, activeTurnId: turnId, updatedAt: stamp })
      return publicTurn(updated)
    })
  }

  async finishMemberStep(roomId, { turnId, memberId, memberName, ok, error, entries, lastSeenSeq }) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const turn = state.turns.find(item => item.id === turnId)
      if (!turn || turn.state === 'cancelled') return { ok: false, reason: 'cancelled' }
      const persist = await this.runtimeWriteGate(state)
      const room = state.room
      for (const entry of entries ?? []) {
        if (!isPlainObject(entry) || typeof entry.text !== 'string') continue
        const kind = entry.kind === 'system' ? 'system' : 'member'
        const author = isPlainObject(entry.author)
          ? entry.author
          : (kind === 'system'
              ? { type: 'system', name: 'Agent Hub' }
              : { type: 'member', memberId, name: memberName })
        const message = this.nextMessage(state, {
          kind,
          author,
          text: entry.text,
          turnId: turn.id,
          ...(isPlainObject(entry.meta) ? { meta: entry.meta } : {}),
        })
        await this.runtimeWriteMessage(state, message, persist)
      }
      const stamp = now()
      const members = room.members.map(member => {
        if (member.id !== memberId) return member
        const next = {
          ...member,
          status: ok ? 'idle' : 'error',
          updatedAt: stamp,
        }
        if (ok) delete next.lastError
        else next.lastError = typeof error === 'string' ? error : '成员执行失败'
        if (Number.isInteger(lastSeenSeq)) next.lastSeenSeq = lastSeenSeq
        return next
      })
      await this.runtimeWriteRoom(state, { ...room, members, updatedAt: stamp }, persist)
      return { ok: true }
    })
  }

  async finishTurn(roomId, turnId, { state: finalState, error } = {}) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const turn = state.turns.find(item => item.id === turnId)
      if (!turn) return null
      if (!isUnfinishedTurn(turn)) return publicTurn(turn)
      const persist = await this.runtimeWriteGate(state)
      const stamp = now()
      const updated = {
        ...turn,
        state: finalState === 'failed' ? 'failed' : finalState === 'cancelled' ? 'cancelled' : 'done',
        endedAt: stamp,
      }
      if (typeof error === 'string' && error.length > 0) updated.error = error
      delete updated.queued
      await this.runtimeWriteTurn(state, updated, persist)
      const room = state.room
      const activeCleared = room.activeTurnId === turnId
      const members = room.members.map(member => (
        turn.targetMemberIds.includes(member.id)
          && (member.status === 'thinking' || member.status === 'running-tool' || member.status === 'waiting-approval')
          ? { ...member, status: 'idle', updatedAt: stamp }
          : member
      ))
      await this.runtimeWriteRoom(state, {
        ...room,
        members,
        ...(activeCleared ? { activeTurnId: null } : {}),
        updatedAt: stamp,
      }, persist)
      return publicTurn(updated)
    })
  }

  async setTurnWorktree(roomId, turnId, entry) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const turn = state.turns.find(item => item.id === turnId)
      if (!turn) return null
      const persist = await this.runtimeWriteGate(state)
      const worktrees = Array.isArray(turn.worktrees) ? [...turn.worktrees] : []
      const index = worktrees.findIndex(item => item.memberId === entry.memberId)
      if (index >= 0) worktrees[index] = { ...worktrees[index], ...entry }
      else worktrees.push(entry)
      const updated = { ...turn, worktrees }
      await this.runtimeWriteTurn(state, updated, persist)
      return entry
    })
  }

  async createApproval(roomId, { memberId, memberName, turnId, toolName, title, description, source, options }) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      await this.assertRoomWritable(state)
      const room = state.room
      const member = room.members.find(item => item.id === memberId)
      if (!member) {
        throw new HubError(ErrorCodes.NOT_FOUND, 'member not found', 404)
      }
      const pendingApprovals = state.approvals.filter(item => item.status === 'pending')
      if (pendingApprovals.length >= MAX_PENDING_APPROVALS_PER_ROOM) {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, '房间待处理审批数量已达上限', 503, {
          limit: MAX_PENDING_APPROVALS_PER_ROOM,
          scope: 'room',
        })
      }
      const sameTurnPending = pendingApprovals.filter(item => (
        item.memberId === memberId && (turnId === undefined || item.turnId === turnId)
      )).length
      if (sameTurnPending >= MAX_PENDING_APPROVALS_PER_MEMBER) {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, '成员待处理审批数量已达上限', 503, {
          limit: MAX_PENDING_APPROVALS_PER_MEMBER,
          scope: 'member',
        })
      }
      const stamp = now()
      const timeoutMs = this.approvalTimeoutMs()
      const normalizedOptions = []
      if (Array.isArray(options)) {
        for (const option of options) {
          if (!option || typeof option !== 'object') continue
          if (typeof option.label !== 'string' || option.label.length === 0) continue
          const kind = APPROVAL_OPTION_KINDS.has(option.kind) ? option.kind : 'reject'
          const entry = { label: sanitizeLogLine(option.label, '选项', 80), kind }
          if (typeof option.id === 'string' && option.id.length > 0) entry.id = option.id
          normalizedOptions.push(entry)
        }
      }
      const approval = {
        id: makeId(),
        roomId,
        memberId,
        memberName: sanitizeLogLine(memberName, '成员', 80),
        ...(typeof member.appliedPreset === 'string' && member.appliedPreset.length > 0
          ? { preset: sanitizeLogLine(member.appliedPreset, '', 64) }
          : {}),
        source: source === 'acp' ? 'acp' : 'dsh',
        toolName: sanitizeLogLine(typeof toolName === 'string' && toolName.length > 0 ? toolName : 'tool', 'tool', 80),
        title: sanitizeLogLine(typeof title === 'string' ? title : '', '', 160),
        options: normalizedOptions.length > 0 ? normalizedOptions : [
          { label: '允许一次', kind: 'allow-once' },
          { label: '拒绝', kind: 'reject' },
        ],
        status: 'pending',
        createdAt: stamp,
        expiresAt: new Date(Date.now() + timeoutMs).toISOString(),
        timeoutMs,
        ...(typeof turnId === 'string' ? { turnId } : {}),
        ...(typeof description === 'string' && description.length > 0
          ? { description: sanitizeLogLine(description, '', 500) }
          : {}),
      }
      const previous = state.approvals
      await this.writeApprovals(state, [...state.approvals, approval])
      const pendingIds = state.approvals.filter(item => item.status === 'pending').map(item => item.id)
      const members = room.members.map(member => (
        member.id === memberId ? { ...member, status: 'waiting-approval', updatedAt: stamp } : member
      ))
      try {
        await this.commitRoom(state, { ...room, members, pendingApprovalIds: pendingIds, updatedAt: stamp })
      } catch (error) {
        try {
          await this.writeApprovals(state, previous)
          this.log.warn(`create approval commit failed roomId=${roomId}: approvals rolled back`)
        } catch (rollbackError) {
          this.log.warn(`create approval commit failed roomId=${roomId}: approvals rollback failed (${rollbackError?.code ?? 'error'})`)
        }
        throw error
      }
      return publicApproval(approval)
    })
  }

  async expireApproval(roomId, approvalId) {
    return this.finishApproval(roomId, approvalId, { status: 'expired', decidedBy: 'timeout' })
  }

  async cancelApproval(roomId, approvalId) {
    return this.finishApproval(roomId, approvalId, { status: 'cancelled', decidedBy: 'cancel' })
  }

  async finishApproval(roomId, approvalId, { status, decidedBy }) {
    return this.enqueue(async () => {
      let state
      try {
        state = this.requireState(roomId)
      } catch {
        return null
      }
      const index = state.approvals.findIndex(item => item.id === approvalId)
      if (index < 0) return null
      const current = state.approvals[index]
      if (current.status !== 'pending') return publicApproval(current)
      const persist = await this.runtimeWriteGate(state)
      const stamp = now()
      const updated = {
        ...current,
        status: status === 'expired' && current.source === 'acp' ? 'cancelled' : status,
        decidedBy,
        decidedAt: stamp,
      }
      const next = [...state.approvals]
      next[index] = updated
      const previous = state.approvals
      await this.runtimeWriteApprovals(state, next, persist)
      const pendingIds = state.approvals.filter(item => item.status === 'pending').map(item => item.id)
      const memberStillWaiting = pendingIds.some(id => state.approvals.find(item => item.id === id)?.memberId === current.memberId)
      const members = state.room.members.map(member => (
        member.id === current.memberId && member.status === 'waiting-approval' && !memberStillWaiting
          ? { ...member, status: 'thinking', updatedAt: stamp }
          : member
      ))
      if (persist) {
        try {
          await this.commitRoom(state, { ...state.room, members, pendingApprovalIds: pendingIds, updatedAt: stamp })
        } catch (error) {
          try {
            await writeJsonAtomic(join(state.dir, APPROVALS_FILE), pruneApprovals(previous))
            state.approvals = previous
            this.log.warn(`approval finish commit failed roomId=${roomId}: approvals rolled back after room commit failure`)
          } catch (rollbackError) {
            state.approvals = previous
            this.log.warn(`approval finish commit failed roomId=${roomId}: approvals rollback failed (${rollbackError?.code ?? 'error'})`)
          }
          throw error
        }
      } else {
        this.commitRoomInMemory(state, { ...state.room, members, pendingApprovalIds: pendingIds, updatedAt: stamp })
      }
      this.notifyRuntime('approvalDecided', { roomId, approvalId, approval: publicApproval(updated) })
      return publicApproval(updated)
    })
  }

  // ---------- handoff persistence helpers ----------

  /**
   * Read-only preflight for handoff injection: replay checks and write-gate checks
   * happen before any controller/preset query, and never cancel turns.
   */
  async preflightHandoff(roomId, fields) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      let pending = null
      if (fields.requestId) {
        const existing = state.handoffs.find(item => item.requestId === fields.requestId)
        if (existing) {
          if (!sameHandoffRequest(existing, fields)) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          // A pending record is not a completed result. It must go
          // through the write gate and the resume/finalize state machine below.
          if (existing.status !== 'pending') {
            return { replayed: true, handoff: publicHandoff(existing), sessionId: existing.targetSessionId ?? null }
          }
          pending = existing
        }
      }
      if (!pending) {
        const tombstoneReplay = replayHandoffTombstone(state, fields)
        if (tombstoneReplay) return tombstoneReplay
      }
      this.assertInstanceWritable()
      if (state.readonly) {
        throw new HubError(ErrorCodes.ROOM_READONLY, state.readonly.message, 410)
      }
      const ws = await this.workspaceStateFor(state.room)
      if (ws === 'unavailable') throw this.workspaceUnavailableError()
      if (ws !== 'ok') {
        throw new HubError(
          ErrorCodes.STALE,
          ws === 'deleted' ? '所属工作区已被删除，房间只读' : '所属工作区目录缺失，房间只读',
          410,
          { workspaceId: state.room.workspaceId, workspaceState: ws },
        )
      }
      if (!pending && fields.retryOf) assertHandoffRetrySource(state, fields.retryOf)
      if (pending) {
        const injection = isPlainObject(pending.injection) ? pending.injection : {}
        if (typeof injection.deliveredAt === 'string') {
          return {
            replayed: false,
            finalize: {
              status: 'injected',
              ...(typeof injection.targetSessionId === 'string'
                ? { targetSessionId: injection.targetSessionId }
                : (typeof pending.targetSessionId === 'string' ? { targetSessionId: pending.targetSessionId } : {})),
              ...(typeof injection.sourceKind === 'string'
                ? { sourceKind: injection.sourceKind }
                : (typeof pending.sourceKind === 'string' ? { sourceKind: pending.sourceKind } : {})),
            },
            handoff: publicHandoff(pending),
            sessionId: injection.targetSessionId ?? pending.targetSessionId ?? null,
          }
        }
        if (typeof injection.attemptedAt === 'string') {
          return {
            replayed: false,
            finalize: {
              status: 'failed',
              error: 'inject-failed',
              ...(typeof injection.targetSessionId === 'string' ? { targetSessionId: injection.targetSessionId } : {}),
            },
            handoff: publicHandoff(pending),
            sessionId: injection.targetSessionId ?? null,
          }
        }
        // Pending with no injection attempt yet: safe to resume injection.
        return { replayed: false, resuming: true, handoff: publicHandoff(pending), sessionId: pending.targetSessionId ?? null }
      }
      return { replayed: false }
    })
  }

  /**
   * Write handoffs.json then bump room.json; on a room commit failure restore
   * the previous handoff list (disk + memory) and warn.
   */
  async commitHandoffs(state, nextHandoffs) {
    await this.writeHandoffs(state, nextHandoffs, { touchRoom: true })
  }

  /**
   * Check a handoff requestId, persist a pending handoff record, and return it.
   * Replays the persisted record when the same requestId is retried.
   */
  async beginHandoff(roomId, fields) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      if (fields.requestId) {
        const existing = state.handoffs.find(item => item.requestId === fields.requestId)
        if (existing) {
          if (!sameHandoffRequest(existing, fields)) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
          }
          if (existing.status === 'pending') {
            // Fresh pending record (no injection attempted yet) resumes with the
            // same record; attempted/pending records are finalized by preflight.
            const injection = isPlainObject(existing.injection) ? existing.injection : {}
            if (typeof injection.deliveredAt === 'string' || typeof injection.attemptedAt === 'string') {
              throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'handoff injection state changed during retry; retry the request', 409)
            }
            this.assertInstanceWritable()
            return { replayed: false, resumed: true, handoff: publicHandoff(existing), sessionId: existing.targetSessionId ?? null }
          }
          return { replayed: true, handoff: publicHandoff(existing), sessionId: existing.targetSessionId ?? null }
        }
      }
      const tombstoneReplay = replayHandoffTombstone(state, fields)
      if (tombstoneReplay) return tombstoneReplay
      this.assertInstanceWritable()
      await this.assertRoomWritable(state, { cancelOnStale: false })
      const retrySource = fields.retryOf ? assertHandoffRetrySource(state, fields.retryOf) : null
      const handoff = {
        id: makeId(),
        roomId,
        createdAt: now(),
        title: fields.title,
        body: fields.body,
        target: fields.target,
        status: 'pending',
        ...(fields.requestId ? { requestId: fields.requestId } : {}),
        ...(fields.retryOf ? { retryOf: fields.retryOf } : {}),
        ...(fields.acknowledgedAgentPreset !== undefined ? { acknowledgedAgentPreset: fields.acknowledgedAgentPreset } : {}),
        ...(isPlainObject(fields.createdRequest) ? { createdRequest: clone(fields.createdRequest) } : {}),
      }
      const all = state.handoffs.map(item => (
        retrySource && item.id === retrySource.id ? { ...item, supersededBy: handoff.id } : item
      ))
      all.push(handoff)
      await this.commitHandoffs(state, all)
      return { replayed: false, handoff: publicHandoff(handoff), sessionId: null }
    })
  }

  /** Finalize a pending handoff record with its injection result. */
  async finishHandoff(roomId, handoffId, patch) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const index = state.handoffs.findIndex(item => item.id === handoffId)
      if (index < 0) throw new HubError(ErrorCodes.NOT_FOUND, 'handoff not found', 404)
      const next = { ...state.handoffs[index], ...patch }
      if (patch.error === undefined) delete next.error
      if (next.status === 'failed' && typeof next.error !== 'string') next.error = 'inject-failed'
      const all = [...state.handoffs]
      all[index] = next
      await this.commitHandoffs(state, all)
      return { handoff: publicHandoff(next) }
    })
  }

  /** Persist handoff injection progress markers (attempted / delivered). */
  async markHandoffInjection(roomId, handoffId, patch) {
    return this.enqueue(async () => {
      const state = this.requireState(roomId)
      const index = state.handoffs.findIndex(item => item.id === handoffId)
      if (index < 0) throw new HubError(ErrorCodes.NOT_FOUND, 'handoff not found', 404)
      const existing = state.handoffs[index]
      const next = {
        ...existing,
        ...(typeof patch.targetSessionId === 'string' ? { targetSessionId: patch.targetSessionId } : {}),
        ...(typeof patch.acknowledgedAgentPreset === 'string' ? { acknowledgedAgentPreset: patch.acknowledgedAgentPreset } : {}),
        injection: { ...(isPlainObject(existing.injection) ? existing.injection : {}), ...patch },
      }
      const all = [...state.handoffs]
      all[index] = next
      await this.writeHandoffs(state, all, { touchRoom: false })
      return { handoff: publicHandoff(next) }
    })
  }
}

function dedupe(list) {
  const out = []
  for (const item of list) if (!out.includes(item)) out.push(item)
  return out
}

function normalizeMentions(list) {
  return dedupe(Array.isArray(list) ? list : []).sort()
}

function lookupRequestLog(room, op, requestId) {
  if (!requestId || !isPlainObject(room?.requestLog)) return null
  const key = `${op}:${requestId}`
  const entry = room.requestLog[key]
  if (!isPlainObject(entry) || entry.op !== op) return null
  if (requestLogExpired(entry.at)) {
    delete room.requestLog[key]
    return null
  }
  return entry
}

function withRequestLog(room, op, requestId, canonical, result) {
  const log = isPlainObject(room.requestLog) ? { ...room.requestLog } : {}
  const nowMs = Date.now()
  for (const key of Object.keys(log)) {
    if (requestLogExpired(log[key]?.at, nowMs)) delete log[key]
  }
  log[`${op}:${requestId}`] = { op, canonical, result, at: now() }
  const keys = Object.keys(log)
  while (keys.length > REQUEST_LOG_LIMIT) delete log[keys.shift()]
  return log
}

function requestLogExpired(at, nowMs = Date.now()) {
  const parsed = typeof at === 'string' ? Date.parse(at) : NaN
  return !Number.isFinite(parsed) || nowMs - parsed > REQUEST_LOG_TTL_MS
}

function createdRoomTombstoneKey(requestId) {
  return `room:${requestId}`
}

function createdMemberTombstoneKey(roomId, requestId) {
  return `member:${roomId}:${requestId}`
}

function idempotencyTombstoneBytes(entry) {
  try {
    return byteLength(JSON.stringify(entry))
  } catch {
    return 0
  }
}

function sameHandoffRequest(existing, fields) {
  if (isPlainObject(fields.createdRequest) && isPlainObject(existing.createdRequest)) {
    return jsonEqual(existing.createdRequest, fields.createdRequest)
  }
  if ((existing.retryOf ?? null) !== (fields.retryOf ?? null)) return false
  if (existing.title !== fields.title || existing.body !== fields.body) return false
  if ((existing.acknowledgedAgentPreset ?? null) !== (fields.acknowledgedAgentPreset ?? null)) return false
  const a = existing.target
  const b = fields.target
  if (!isPlainObject(a) || !isPlainObject(b) || a.mode !== b.mode) return false
  if (a.mode === 'existing') return a.sessionId === b.sessionId
  // A raw request may omit agentPreset (server resolves the default at create time).
  if (b.agentPreset !== undefined && a.agentPreset !== b.agentPreset) return false
  return true
}

function handoffRequestFingerprint(fields) {
  const basis = isPlainObject(fields?.createdRequest)
    ? fields.createdRequest
    : {
        title: fields?.title ?? '',
        body: fields?.body ?? '',
        target: fields?.target ?? null,
        acknowledgedAgentPreset: fields?.acknowledgedAgentPreset ?? null,
        ...(fields?.retryOf ? { retryOf: fields.retryOf } : {}),
      }
  return createHash('sha256').update(canonicalJsonText(basis)).digest('hex')
}

function canonicalJsonText(value) {
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJsonText(item === undefined ? null : item)).join(',')}]`
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJsonText(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

function replayHandoffTombstone(state, fields) {
  if (!fields || typeof fields.requestId !== 'string' || fields.requestId.length === 0) return null
  const tombstones = state.room?.handoffTombstones
  if (!isPlainObject(tombstones)) return null
  if (!Object.prototype.hasOwnProperty.call(tombstones, fields.requestId)) return null
  const tombstone = tombstones[fields.requestId]
  if (!isPlainObject(tombstone)) return null
  if (tombstone.fingerprint !== handoffRequestFingerprint(fields)) {
    // Compatibility for tombstones produced by records written before
    // createdRequest existed: their fingerprint was derived from the stored
    // record fields, whose target carries the server-resolved agentPreset
    // even when the retrying request omits it. Re-compare the stored handoff
    // with the same tolerant field rules used for live records.
    // Minimised tombstones drop the body, so the field comparison would
    // misjudge them; they only accept a fingerprint match.
    const legacyMatch = tombstone.minimal !== true
      && isPlainObject(tombstone.handoff)
      && sameHandoffRequest(tombstone.handoff, fields)
    if (!legacyMatch) {
      throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'requestId was already used with a different request body', 409)
    }
  }
  return {
    replayed: true,
    handoff: publicHandoff(tombstone.handoff),
    sessionId: typeof tombstone.sessionId === 'string' ? tombstone.sessionId : null,
    ...(tombstone.minimal === true ? { minimal: true } : {}),
  }
}

function assertHandoffRetrySource(state, retryOf) {
  const source = state.handoffs.find(item => item.id === retryOf)
  if (!source || source.status !== 'failed' || typeof source.supersededBy === 'string') {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, 'retryOf must reference an unsuperseded failed handoff', 400)
  }
  return source
}

export function homeDirectoryFor(homesDir, room, memberId) {
  if (
    typeof room?.id !== 'string' || !UUID_RE.test(room.id)
    || typeof room?.workspaceId !== 'string' || !WORKSPACE_ID_RE.test(room.workspaceId)
    || typeof memberId !== 'string' || !UUID_RE.test(memberId)
  ) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, 'invalid member home directory requested', 400)
  }
  const root = resolve(homesDir)
  const target = room.settings?.homeScope === 'room'
    ? resolve(root, 'rooms', room.id, 'home', memberId)
    : resolve(root, 'projects', room.workspaceId, 'home', memberId)
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, 'invalid member home directory requested', 400)
  }
  return target
}

export function pruneApprovals(approvals) {
  const pending = []
  const terminal = []
  for (const approval of approvals) {
    if (approval.status === 'pending') pending.push(approval)
    else terminal.push(approval)
  }
  if (terminal.length <= APPROVAL_TERMINAL_LIMIT) return approvals
  const ordered = [...terminal].sort((a, b) => {
    const ta = Date.parse(a.decidedAt ?? a.createdAt ?? '') || 0
    const tb = Date.parse(b.decidedAt ?? b.createdAt ?? '') || 0
    return tb - ta
  })
  const keep = new Set(ordered.slice(0, APPROVAL_TERMINAL_LIMIT).map(a => a.id))
  const out = []
  for (const approval of approvals) {
    if (approval.status === 'pending' || keep.has(approval.id)) out.push(approval)
  }
  return out
}

function publicRoomSummary(state) {
  const room = state.room
  return {
    id: state.id,
    workspaceId: room.workspaceId,
    workspacePath: room.workspacePath,
    title: room.title,
    rev: Number.isInteger(room.rev) ? room.rev : 0,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  }
}
