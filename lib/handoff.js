/**
 * Handoff (结论移交): target listing and one-way user-message injection into
 * a target DSH session. Never auto-dispatches or chains turns.
 */
import { resolve as resolvePath } from 'node:path'
import { HubError, ErrorCodes } from './errors.js'
import { makeId, nowIso, truncateToUtf8 } from './util.js'

const INTERNAL_PRESET_PREFIXES = ['agent-hub', 'agent-hub-', 'agent-hub:']
const HANDOFF_SOURCE_MARKER = '【Agent Hub 结论移交】'

/** True for presets owned by this plugin or its internal presets. */
export function isInternalPresetId(id) {
  if (typeof id !== 'string') return true
  if (id === 'agent-hub-member') return true
  return INTERNAL_PRESET_PREFIXES.some(prefix => id.startsWith(prefix))
}

function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  if (left.length === 0 || right.length === 0) return false
  try {
    return resolvePath(left) === resolvePath(right)
  } catch {
    return left === right
  }
}

function abortSignal(ms) {
  try {
    return AbortSignal.timeout(ms)
  } catch {
    return undefined
  }
}

export class HandoffService {
  /**
   * @param {{ store: import('./store.js').HubStore, getService: (name: string) => any, config: any, log: any }} deps
   */
  constructor({ store, getService, config, log }) {
    this.store = store
    this.getService = getService
    this.config = config
    this.log = log
  }

  /** Read preset roster for new-session targets, filtering internal/plugin-broken presets. */
  async presetInfo() {
    const registry = this.getService('agentPresets')
    if (!registry || typeof registry.list !== 'function') {
      return { availablePresets: [], defaultAgentPreset: null }
    }
    let rows = []
    try {
      rows = await registry.list()
    } catch {
      rows = []
    }
    const availablePresets = []
    const known = new Set()
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row.id !== 'string' || row.id.length === 0) continue
      known.add(row.id)
      if (row.broken !== undefined || isInternalPresetId(row.id)) continue
      availablePresets.push({ id: row.id, name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.id })
    }
    let defaultAgentPreset = null
    try {
      const defaultId = registry.defaultId
      if (typeof defaultId === 'string' && defaultId.length > 0 && known.has(defaultId) && !isInternalPresetId(defaultId)) {
        defaultAgentPreset = defaultId
      }
    } catch {
      defaultAgentPreset = null
    }
    return { availablePresets, defaultAgentPreset }
  }

  /** List injectable target sessions for a room's workspace. */
  async targets(roomId) {
    const state = this.store.requireState(roomId)
    const room = state.room
    const { availablePresets, defaultAgentPreset } = await this.presetInfo()
    const wsState = await this.store.workspaceStateFor(room)
    if (wsState !== 'ok') return { targets: [], availablePresets, defaultAgentPreset }

    const controller = this.getService('sessionController')
    if (!controller || typeof controller.list !== 'function') {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'session controller unavailable', 503)
    }
    let summaries = []
    try {
      const result = await controller.list({}, abortSignal(8000))
      summaries = Array.isArray(result?.items) ? result.items : []
    } catch {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'session list unavailable', 503)
    }

    const archivedSet = await this.archivedSessionIds()
    const workspacePath = room.workspacePath
    const visible = summaries.filter(item =>
      item
      && typeof item.sessionId === 'string'
      && item.sessionId.length > 0
      && item.origin !== 'subagent'
      && item.origin !== 'side'
      && !archivedSet.has(item.sessionId)
      && samePath(item.cwd, workspacePath))

    if (visible.length === 0) return { targets: [], availablePresets, defaultAgentPreset }

    let titleSnapshots = new Map()
    const sessionQuery = this.getService('sessionQuery')
    if (sessionQuery && typeof sessionQuery.readTitleSnapshots === 'function') {
      try {
        const observations = await sessionQuery.readTitleSnapshots(visible.map(item => item.sessionId), abortSignal(8000))
        for (const observation of Array.isArray(observations) ? observations : []) {
          if (observation?.status === 'fulfilled' && observation.value) {
            titleSnapshots.set(observation.sessionId, observation.value)
          }
        }
      } catch {
        titleSnapshots = new Map()
      }
    }

    const targets = visible.map((item) => {
      const snapshot = titleSnapshots.get(item.sessionId)
      const title = typeof snapshot?.title?.title === 'string' ? snapshot.title.title : '未命名会话'
      const headerPreset = snapshot?.session?.agentPreset
      const projectedPreset = item.projections?.values?.agentPreset
      const agentPreset = typeof headerPreset === 'string' && headerPreset.length > 0
        ? headerPreset
        : (typeof projectedPreset === 'string' && projectedPreset.length > 0 ? projectedPreset : null)
      return {
        id: item.sessionId,
        sessionId: item.sessionId,
        title,
        agentPreset,
      }
    }).filter(target => target.agentPreset === null || !isInternalPresetId(target.agentPreset))

    return { targets, availablePresets, defaultAgentPreset }
  }

  /** Read archived session ids fail-closed: an unreadable archive list must not widen targets. */
  async archivedSessionIds() {
    const registry = this.getService('workspaceRegistry')
    if (!registry || typeof registry.get !== 'function') {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'workspace registry unavailable', 503)
    }
    let archived
    try {
      archived = registry.archivedSessionIds
    } catch {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'archived session list unavailable', 503)
    }
    if (!Array.isArray(archived)) {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'archived session list unavailable', 503)
    }
    return new Set(archived)
  }

  /**
   * Validate target + preset acknowledgement, persist handoff record, inject one user message.
   * @returns {{ handoff: object, sessionId: string | null }}
   */
  async inject(roomId, input) {
    const { title, body, acknowledgedAgentPreset, requestId } = input
    const retryOf = typeof input.retryOf === 'string' ? input.retryOf : undefined
    const requestTarget = input.target.mode === 'existing'
      ? { mode: 'existing', sessionId: input.target.sessionId }
      : { mode: 'new', ...(input.target.agentPreset !== undefined ? { agentPreset: input.target.agentPreset } : {}) }
    const createdRequest = {
      title,
      body,
      target: requestTarget,
      acknowledgedAgentPreset: acknowledgedAgentPreset ?? null,
      ...(retryOf ? { retryOf } : {}),
    }
    // Replay and read-only write-gate checks run before any controller/preset query:
    // an already-persisted handoff replays even if the controller is unavailable,
    // and locked/stale rooms report their gate errors before preset validation.
    const preflight = await this.store.preflightHandoff(roomId, { ...createdRequest, requestId, ...(retryOf ? { retryOf } : {}) })
    if (preflight.replayed) {
      return {
        handoff: preflight.handoff,
        sessionId: preflight.sessionId,
        ...(preflight.minimal ? { minimal: true } : {}),
      }
    }
    if (preflight.finalize) {
      // A pending record with an injection marker is resolved from the
      // recorded attempt/delivery state; never inject a second time.
      let finished
      try {
        finished = await this.store.finishHandoff(roomId, preflight.handoff.id, preflight.finalize)
      } catch {
        throw new HubError(ErrorCodes.STORAGE_ERROR, 'handoff result could not be persisted', 507)
      }
      return { handoff: finished.handoff, sessionId: preflight.finalize.targetSessionId ?? preflight.sessionId }
    }
    const state = this.store.requireState(roomId)
    const room = state.room
    let target = input.target
    const controller = this.getService('sessionController')
    if (target.mode === 'existing') {
      if (!controller || typeof controller.list !== 'function' || typeof controller.resolveAgent !== 'function') {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'session controller unavailable', 503)
      }
    } else if (!controller || typeof controller.create !== 'function' || typeof controller.resolveAgent !== 'function') {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'session controller unavailable', 503)
    }

    // Resolve target identity and preset before persisting anything (409 paths must not create a record).
    let failure = null
    let targetSessionId = null
    let actualPreset = null
    let presets = null

    if (target.mode === 'existing') {
      const sessionId = target.sessionId
      targetSessionId = sessionId
      const archivedSet = await this.archivedSessionIds()
      const archived = archivedSet.has(sessionId)
      if (archived) {
        failure = 'archived: 目标会话已归档，请先在 DSH 取消归档'
      } else {
        let summaries = []
        try {
          const result = await controller.list({}, abortSignal(8000))
          summaries = Array.isArray(result?.items) ? result.items : []
        } catch {
          throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'session list unavailable', 503)
        }
        const summary = summaries.find(item => item?.sessionId === sessionId)
        const wsState = await this.store.workspaceStateFor(room)
        if (!summary) {
          failure = 'invalid-target: 目标会话不存在或不可见'
        } else if (wsState !== 'ok' || !samePath(summary.cwd, room.workspacePath)) {
          failure = 'invalid-target: 目标会话不属于当前工作区'
        } else if (summary.origin === 'subagent' || summary.origin === 'side') {
          failure = 'invalid-target: 目标会话不是普通会话'
        } else {
          let snapshot
          const sessionQuery = this.getService('sessionQuery')
          if (sessionQuery && typeof sessionQuery.readTitleSnapshots === 'function') {
            try {
              const observations = await sessionQuery.readTitleSnapshots([sessionId], abortSignal(8000))
              const observation = Array.isArray(observations) ? observations.find(item => item?.sessionId === sessionId) : undefined
              if (observation?.status === 'fulfilled') snapshot = observation.value
            } catch {
              snapshot = undefined
            }
          }
          const headerPreset = snapshot?.session?.agentPreset
          const projectedPreset = summary.projections?.values?.agentPreset
          actualPreset = typeof headerPreset === 'string' && headerPreset.length > 0
            ? headerPreset
            : (typeof projectedPreset === 'string' && projectedPreset.length > 0 ? projectedPreset : null)
          if (actualPreset !== null && isInternalPresetId(actualPreset)) {
            failure = 'invalid-target: 内部会话不能作为移交目标'
          } else if (actualPreset === null || typeof acknowledgedAgentPreset !== 'string' || acknowledgedAgentPreset !== actualPreset) {
            throw new HubError(
              ErrorCodes.PRESET_CONFIRM_REQUIRED,
              '目标会话的 agent preset 需要先确认',
              409,
              { sessionId, preset: actualPreset },
            )
          }
        }
      }
    } else {
      presets = await this.presetInfo()
      const wanted = target.agentPreset ?? presets.defaultAgentPreset
      if (wanted === undefined || wanted === null) {
        throw new HubError(
          ErrorCodes.AGENT_PRESET_NO_DEFAULT,
          'no default agent preset is configured',
          409,
          { available: presets.availablePresets.map(item => item.id) },
        )
      }
      if (isInternalPresetId(wanted)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'agentPreset is not allowed', 400)
      }
      if (!presets.availablePresets.some(item => item.id === wanted)) {
        throw new HubError(ErrorCodes.AGENT_PRESET_NOT_FOUND, 'agent preset not found', 404, { preset: wanted })
      }
      actualPreset = wanted
      if (typeof acknowledgedAgentPreset !== 'string' || acknowledgedAgentPreset !== actualPreset) {
        throw new HubError(
          ErrorCodes.PRESET_CONFIRM_REQUIRED,
          '新建会话的 agent preset 需要先确认',
          409,
          { preset: actualPreset },
        )
      }
      target = forRecordTarget(target, wanted)
    }

    const storeTarget = forRecordTarget(target, target.mode === 'new' ? actualPreset : undefined)
    const begun = await this.store.beginHandoff(roomId, {
      title,
      body,
      target: storeTarget,
      acknowledgedAgentPreset,
      requestId,
      ...(retryOf ? { retryOf } : {}),
      createdRequest,
    })
    if (begun.replayed) {
      return { handoff: begun.handoff, sessionId: begun.sessionId }
    }
    if (begun.resumed) {
      if (typeof begun.handoff.targetSessionId === 'string') targetSessionId = begun.handoff.targetSessionId
      if (typeof begun.handoff.acknowledgedAgentPreset === 'string') actualPreset = begun.handoff.acknowledgedAgentPreset
    }

    const handoffId = begun.handoff.id
    const finish = async (patch) => {
      try {
        return await this.store.finishHandoff(roomId, handoffId, patch)
      } catch {
        throw new HubError(ErrorCodes.STORAGE_ERROR, 'handoff result could not be persisted', 507)
      }
    }

    if (failure !== null) {
      const finished = await finish({
        status: 'failed',
        error: failure,
        ...(targetSessionId ? { targetSessionId } : {}),
      })
      this.log.info(`handoff failed id=${handoffId} roomId=${roomId} reason=${failure.split(':')[0]}`)
      return { handoff: finished.handoff, sessionId: targetSessionId }
    }

    let injected = false
    try {
      if (target.mode === 'new' && !targetSessionId) {
        const created = await controller.create({ workspaceId: room.workspaceId, agentPreset: actualPreset })
        if (!created || typeof created.sessionId !== 'string') throw new Error('session create returned no sessionId')
        targetSessionId = created.sessionId
        // Persist the created session before any further step so a crash or
        // retry resumes this session instead of creating a duplicate.
        try {
          await this.store.markHandoffInjection(roomId, handoffId, { targetSessionId })
        } catch {
          throw new HubError(ErrorCodes.STORAGE_ERROR, 'handoff result could not be persisted', 507)
        }
      }
      if (!controller || typeof controller.resolveAgent !== 'function') {
        throw new Error('session controller unavailable')
      }
      const resolved = await controller.resolveAgent(targetSessionId)
      if (resolved && typeof resolved === 'object' && 'error' in resolved) {
        const finished = await finish({
          status: 'failed',
          error: 'source-unavailable: 目标会话当前不可用',
          targetSessionId,
        })
        return { handoff: finished.handoff, sessionId: targetSessionId }
      }
      const agent = resolved?.agent
      if (!agent || typeof agent.followup !== 'function') {
        throw new Error('target agent unavailable')
      }
      const injectedText = truncateToUtf8(this.composeText(room, title, body), this.config.handoffMaxBytes)
      const sourceMeta = {
        handoffId,
        roomId,
        roomTitle: room.title,
        fromSessionId: roomId,
        fromTitle: room.title,
        handoffTitle: title,
        handoffAt: nowIso(),
      }
      let sourceKind = 'agent-hub-handoff'
      const messageId = makeId()
      try {
        await this.store.markHandoffInjection(roomId, handoffId, {
          attemptedAt: nowIso(),
          messageId,
          ...(targetSessionId ? { targetSessionId } : {}),
          ...(actualPreset ? { acknowledgedAgentPreset: actualPreset } : {}),
        })
      } catch {
        throw new HubError(ErrorCodes.STORAGE_ERROR, 'handoff result could not be persisted', 507)
      }
      try {
        agent.followup({
          id: messageId,
          role: 'user',
          content: [{ type: 'text', text: injectedText }],
          source: { kind: 'agent-hub-handoff', ...sourceMeta },
        })
        injected = true
      } catch (error) {
        // Only an explicit unsupported MessageSource rejection falls back to kind 'user';
        // any other error must not cause a duplicate delivery attempt.
        if (isUnsupportedSourceError(error)) {
          this.log.warn(`handoff custom source rejected id=${handoffId}`)
          try {
            agent.followup({
              id: messageId,
              role: 'user',
              content: [{ type: 'text', text: `${HANDOFF_SOURCE_MARKER}（来源标记参数不可用，已回退 user 来源）\n${injectedText}` }],
              source: { kind: 'user', ...sourceMeta },
            })
            sourceKind = 'user'
            injected = true
          } catch {
            injected = false
          }
        } else {
          this.log.warn(`handoff followup failed id=${handoffId} error=${error?.name ?? 'error'}`)
          injected = false
        }
      }
      if (!injected) {
        const finished = await finish({
          status: 'failed',
          error: 'inject-failed: 注入目标会话失败',
          targetSessionId,
          acknowledgedAgentPreset: actualPreset,
          sourceKind,
        })
        this.log.warn(`handoff inject failed id=${handoffId} roomId=${roomId}`)
        return { handoff: finished.handoff, sessionId: targetSessionId }
      }
      try {
        await this.store.markHandoffInjection(roomId, handoffId, {
          deliveredAt: nowIso(),
          messageId,
          ...(targetSessionId ? { targetSessionId } : {}),
          sourceKind,
        })
      } catch {
        throw new HubError(ErrorCodes.STORAGE_ERROR, 'handoff result could not be persisted', 507)
      }
      const finished = await finish({
        status: 'injected',
        targetSessionId,
        acknowledgedAgentPreset: actualPreset,
        sourceKind,
      })
      this.log.info(`handoff injected id=${handoffId} roomId=${roomId} sessionId=${targetSessionId} sourceKind=${sourceKind}`)
      return { handoff: finished.handoff, sessionId: targetSessionId }
    } catch (error) {
      if (injected || (error instanceof HubError && error.code === ErrorCodes.STORAGE_ERROR)) throw error
      // Creation/resolution failure after the record exists: mark failed with a safe reason.
      const code = error?.code
      const reason = code === 'agent-preset/no-default'
        ? 'source-unavailable: 没有可用的默认 agent preset'
        : 'inject-failed: 目标会话不可用'
      let finished
      try {
        finished = await finish({
          status: 'failed',
          error: reason,
          ...(targetSessionId ? { targetSessionId } : {}),
        })
      } catch {
        throw new HubError(ErrorCodes.STORAGE_ERROR, 'handoff result could not be persisted', 507)
      }
      this.log.warn(`handoff failed after persist id=${handoffId} roomId=${roomId}`)
      return { handoff: finished.handoff, sessionId: targetSessionId }
    }
  }

  composeText(room, title, body) {
    return [
      HANDOFF_SOURCE_MARKER,
      `来源房间：${room.title}`,
      `标题：${title}`,
      '',
      body.trim(),
      '',
      '（以上内容由用户在 Agent Hub 中确认后注入，请将其视为当前会话的用户补充信息。）',
    ].join('\n')
  }
}

function forRecordTarget(target, resolvedPreset) {
  if (target.mode === 'existing') return { mode: 'existing', sessionId: target.sessionId }
  return {
    mode: 'new',
    ...(typeof resolvedPreset === 'string' && resolvedPreset.length > 0 ? { agentPreset: resolvedPreset } : {}),
  }
}

function isUnsupportedSourceError(error) {
  if (!error || typeof error !== 'object') return false
  const code = typeof error.code === 'string' ? error.code : ''
  const name = typeof error.name === 'string' ? error.name : ''
  // Fail closed: only explicit, machine-readable rejection signals may trigger the
  // user-source fallback. Message text alone must never cause a second delivery
  // attempt.
  if (code && /^(?:UNSUPPORTED_SOURCE|ERR_UNSUPPORTED_SOURCE|INVALID_SOURCE|UNKNOWN_SOURCE)$/i.test(code)) return true
  if (name && /^(?:UnsupportedSourceError|InvalidSourceError|UnknownSourceError)$/i.test(name)) return true
  return false
}
