/**
 * Regression: a discussion turn created by "send message" (postMessage) must
 * carry the user's chat text as taskText, otherwise buildPrompt() hands the
 * members an empty task. Found on the Windows test pass: the room showed the
 * user's message but members received nothing.
 *
 * Run: node scripts/discussion-tasktext-acceptance.mjs
 */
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
      get: id => id === 'ws1' ? { id: 'ws1', title: 'WS', path: wsPath } : undefined,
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

const dataDir = await mkdtemp(join(tmpdir(), 'agent-hub-discussion-tasktext-data-'))
const wsPath = await mkdtemp(join(tmpdir(), 'agent-hub-discussion-tasktext-ws-'))

try {
  const store = await openStore({ dataDir, wsPath })
  const { room } = await store.createRoom({ workspaceId: 'ws1', title: 'discussion taskText' })
  const { member } = await store.addMember(room.id, { definitionId: 'dsh-implementer', name: 'discussion member' })
  check('setup creates room and member', !!room?.id && !!member?.id)

  const text = '请回答：1+1 等于几？只回复数字。'
  const res = await store.postMessage(room.id, { text, mentions: [], requestId: 'discussion-tasktext-1' })
  check('setup postMessage creates a discussion turn', !!res?.turn?.id && res.turn.kind === 'discussion', res?.turn && { id: res.turn.id, kind: res.turn.kind })
  check('postMessage turn carries the chat text as taskText', res?.turn?.taskText === text, res?.turn?.taskText)
  check('postMessage turn marks taskSource user', res?.turn?.taskSource === 'user', res?.turn?.taskSource)

  const turnsFile = join(dataDir, 'rooms', room.id, 'turns.jsonl')
  const persisted = (await readFile(turnsFile, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
  const last = persisted[persisted.length - 1]
  check('persisted turn keeps taskText', last?.taskText === text, last?.taskText)
  check('persisted turn keeps taskSource user', last?.taskSource === 'user', last?.taskSource)
  check('persisted turn targets the member', Array.isArray(last?.targetMemberIds) && last.targetMemberIds[0] === member.id, last?.targetMemberIds)

  // Replaying the same requestId must return the same turn, no new turn,
  // and the task text must survive an idempotent replay.
  const replay = await store.postMessage(room.id, { text, mentions: [], requestId: 'discussion-tasktext-1' })
  check('replay returns the same turn with taskText', replay?.turn?.id === res.turn.id && replay?.turn?.taskText === text, replay?.turn && { id: replay.turn.id, taskText: replay.turn.taskText })
  const persistedAfterReplay = (await readFile(turnsFile, 'utf8')).trim().split(/\r?\n/)
  check('replay does not add a turn', persistedAfterReplay.length === persisted.length, { before: persisted.length, after: persistedAfterReplay.length })
  await store.close()

  // A second message gets its own text.
  const store2 = await openStore({ dataDir, wsPath })
  const text2 = '第二条消息'
  const res2 = await store2.postMessage(room.id, { text: text2, mentions: [member.id], requestId: 'discussion-tasktext-2' })
  check('follow-up postMessage carries its own text', res2?.turn?.taskText === text2, res2?.turn?.taskText)
  await store2.close()
} finally {
  await rm(dataDir, { recursive: true, force: true })
  await rm(wsPath, { recursive: true, force: true })
}

console.log(`discussion-tasktext acceptance: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(JSON.stringify(failures, null, 2))
  process.exitCode = 1
}
