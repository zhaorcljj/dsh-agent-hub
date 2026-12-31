/**
 * Regression: a retried execution turn links back to its failed/cancelled
 * source turn with retryOf. Covers validation, idempotency, persistence,
 * restart normalization and old data without retryOf.
 *
 * Run: node scripts/retry-turn-acceptance.mjs
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubStore } from '../lib/store.js'

let passed = 0
let failed = 0
const failures = []
function check(name, cond, info) {
  if (cond) { passed += 1; return true }
  failed += 1
  failures.push({ name, info })
  console.log(`FAIL ${name}${info !== undefined ? ` :: ${typeof info === 'string' ? info : JSON.stringify(info)}` : ''}`)
  return false
}

function makeLogger() {
  const logs = []
  const log = { info: m => logs.push(['info', m]), warn: m => logs.push(['warn', m]), error: m => logs.push(['error', m]) }
  return { logs, log }
}

function makeServices(wsPath) {
  return {
    __hubDefinitions: {
      snapshot: async () => ({
        raw: [{
          id: 'dsh-implementer', type: 'dsh', displayName: '实现工程师', role: '实现工程师',
          persona: 'p', models: [], supportedTiers: ['follow', 'ask', 'full'], defaultTier: 'follow',
          dsh: { agentPreset: 'agent-hub-member' },
        }],
        integrity: { status: 'ok', paused: false },
      }),
    },
    workspaceRegistry: {
      get: id => id === 'ws1' ? { id: 'ws1', title: 'WS', path: wsPath, status: async () => 'ok' } : undefined,
      get archivedSessionIds() { return [] },
    },
    agentPresets: { list: async () => [{ id: 'standard', name: 'Standard' }], defaultId: 'standard' },
    sessionController: { list: async () => ({ items: [] }), create: async () => ({ sessionId: 's' }), resolveAgent: async () => null },
    sessionQuery: { readTitleSnapshots: async ids => ids.map(id => ({ sessionId: id, status: 'fulfilled', value: {} })) },
  }
}

async function openStore({ dataDir, wsPath }) {
  const { log } = makeLogger()
  const services = makeServices(wsPath)
  const store = new HubStore({ config: { dataDir, handoffMaxBytes: 8192 }, getService: name => services[name], logger: log })
  await store.init()
  return store
}

async function readJsonl(path) {
  const text = await readFile(path, 'utf8')
  return text.trim() === '' ? [] : text.trim().split(/\r?\n/).map(line => JSON.parse(line))
}

async function expectError(name, fn, code, status) {
  try {
    await fn()
    check(name, false, 'expected an error, but call succeeded')
  } catch (err) {
    check(name, err?.code === code && (status === undefined || err?.status === status), { code: err?.code, status: err?.status, message: err?.message })
  }
}

const dataDir = await mkdtemp(join(tmpdir(), 'agent-hub-retry-turn-data-'))
const wsPath = await mkdtemp(join(tmpdir(), 'agent-hub-retry-turn-ws-'))

try {
  const store = await openStore({ dataDir, wsPath })
  const { room } = await store.createRoom({ workspaceId: 'ws1', title: 'retry linkage' })
  const { member } = await store.addMember(room.id, { definitionId: 'dsh-implementer', name: 'retry member' })
  const turnsFile = join(dataDir, 'rooms', room.id, 'turns.jsonl')
  const messagesFile = join(dataDir, 'rooms', room.id, 'messages.jsonl')
  const target = { kind: 'execution', targetMemberIds: [member.id], mode: 'serial', text: 'task A' }

  const source = await store.postTurns(room.id, { ...target, requestId: 'retry-accept-source' })
  check('setup creates an execution turn', !!source?.turn?.id && source.turn.kind === 'execution', source?.turn && { id: source.turn.id, kind: source.turn.kind })
  check('source turn does not carry retryOf', !('retryOf' in (source?.turn || {})), source?.turn?.retryOf)
  const failedSource = await store.finishTurn(room.id, source.turn.id, { state: 'failed', error: 'boom' })
  check('source turn becomes failed', failedSource?.state === 'failed', failedSource?.state)

  const second = await store.postTurns(room.id, { ...target, text: 'task B', requestId: 'retry-accept-second' })
  await store.finishTurn(room.id, second.turn.id, { state: 'failed', error: 'boom B' })
  const done = await store.postTurns(room.id, { ...target, text: 'task C', requestId: 'retry-accept-done' })
  await store.finishTurn(room.id, done.turn.id, { state: 'done' })

  const messagesBeforeRetry = await readJsonl(messagesFile)
  const retry = await store.postTurns(room.id, {
    ...target, taskSource: 'retry', retryOf: source.turn.id, requestId: 'retry-accept-retry-1',
  })
  check('retry turn carries retryOf of the failed source', retry?.turn?.retryOf === source.turn.id, retry?.turn && { retryOf: retry.turn.retryOf, id: retry.turn.id })
  check('retry turn carries taskSource retry', retry?.turn?.taskSource === 'retry', retry?.turn?.taskSource)
  check('retry turn does not append a user message', retry?.message === undefined && (await readJsonl(messagesFile)).length === messagesBeforeRetry.length, { message: retry?.message, before: messagesBeforeRetry.length })

  const persistedAfterRetry = await readJsonl(turnsFile)
  const persistedRetry = persistedAfterRetry.find(item => item.id === retry.turn.id)
  check('persisted retry turn keeps retryOf', persistedRetry?.retryOf === source.turn.id, persistedRetry?.retryOf)
  check('persisted retry turn keeps taskSource retry', persistedRetry?.taskSource === 'retry', persistedRetry?.taskSource)

  const replay = await store.postTurns(room.id, {
    ...target, taskSource: 'retry', retryOf: source.turn.id, requestId: 'retry-accept-retry-1',
  })
  check('replaying the retry returns the same turn with retryOf', replay?.replayed === true && replay?.turn?.id === retry.turn.id && replay?.turn?.retryOf === source.turn.id, { replayed: replay?.replayed, id: replay?.turn?.id, retryOf: replay?.turn?.retryOf })
  check('replay does not append another turn', (await readJsonl(turnsFile)).length === persistedAfterRetry.length, { before: persistedAfterRetry.length, after: (await readJsonl(turnsFile)).length })

  await expectError('reusing a retry requestId with another source conflicts', () => store.postTurns(room.id, {
    ...target, taskSource: 'retry', retryOf: second.turn.id, requestId: 'retry-accept-retry-1',
  }), 'IDEMPOTENCY_CONFLICT', 409)
  await expectError('retryOf must reference a turn in the room', () => store.postTurns(room.id, {
    ...target, taskSource: 'retry', retryOf: randomUUID(), requestId: 'retry-accept-missing-source',
  }), 'VALIDATION_ERROR', 400)
  await expectError('retryOf rejects a done source turn', () => store.postTurns(room.id, {
    ...target, taskSource: 'retry', retryOf: done.turn.id, requestId: 'retry-accept-done-source',
  }), 'VALIDATION_ERROR', 400)
  await expectError('retryOf requires taskSource retry', () => store.postTurns(room.id, {
    ...target, taskSource: 'user', retryOf: source.turn.id, requestId: 'retry-accept-user-source',
  }), 'VALIDATION_ERROR', 400)

  const legacySource = await store.postTurns(room.id, { ...target, text: 'task L', requestId: 'retry-accept-legacy-source' })
  await store.finishTurn(room.id, legacySource.turn.id, { state: 'failed', error: 'boom L' })
  const legacyRetry = await store.postTurns(room.id, {
    ...target, text: 'task L', taskSource: 'retry', requestId: 'retry-accept-legacy-retry',
  })
  check('legacy retry without retryOf remains accepted', !!legacyRetry?.turn?.id && legacyRetry.turn.retryOf === undefined, legacyRetry?.turn && { id: legacyRetry.turn.id, retryOf: legacyRetry.turn.retryOf })
  await store.close()

  const store2 = await openStore({ dataDir, wsPath })
  const replayAfterRestart = await store2.postTurns(room.id, {
    ...target, taskSource: 'retry', retryOf: source.turn.id, requestId: 'retry-accept-retry-1',
  })
  check('reload normalizes and preserves retryOf', replayAfterRestart?.replayed === true && replayAfterRestart?.turn?.retryOf === source.turn.id, replayAfterRestart?.turn && { replayed: replayAfterRestart.replayed, retryOf: replayAfterRestart.turn.retryOf })
  const oldReplay = await store2.postTurns(room.id, { ...target, requestId: 'retry-accept-source' })
  check('old turns without retryOf still replay', oldReplay?.replayed === true && oldReplay?.turn?.id === source.turn.id && !('retryOf' in (oldReplay?.turn || {})), oldReplay?.turn && { id: oldReplay.turn.id, retryOf: oldReplay.turn.retryOf })
  await store2.close()
} finally {
  await rm(dataDir, { recursive: true, force: true })
  await rm(wsPath, { recursive: true, force: true })
}

console.log(`retry-turn acceptance: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(JSON.stringify(failures, null, 2))
  process.exitCode = 1
}
