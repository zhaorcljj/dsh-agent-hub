/**
 * Acceptance for the custom ACP definition creation route:
 * POST /api/definitions verifies the command with a real detector contract,
 * writes the definition with the resolved path, and rejects bad input without
 * mutating definitions.
 *
 * Run: node scripts/acp-custom-acceptance.mjs
 */
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubStore } from '../lib/store.js'
import { DefinitionsManager } from '../lib/definitions.js'
import { HubHttp } from '../lib/hub.js'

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

const dataDir = await mkdtemp(join(tmpdir(), 'agent-hub-custom-acp-data-'))
const wsDir = await mkdtemp(join(tmpdir(), 'agent-hub-custom-acp-ws-'))
const logger = { info() {}, warn() {}, error() {} }
const services = {
  workspaceRegistry: {
    get: id => id === 'ws1' ? { id: 'ws1', title: 'WS', path: wsDir, status: async () => 'ok' } : undefined,
    get archivedSessionIds() { return [] },
  },
  agentPresets: { list: async () => [{ id: 'standard', name: 'Standard' }], defaultId: 'standard', resolve: () => undefined },
  sessionController: { list: async () => ({ items: [] }), create: async () => ({ sessionId: 's' }), resolveAgent: async () => null },
  sessionQuery: { readTitleSnapshots: async ids => ids.map(id => ({ sessionId: id, status: 'fulfilled', value: {} })) },
}

let defs
const store = new HubStore({
  config: { dataDir, handoffMaxBytes: 8192 },
  getService: name => name === '__hubDefinitions' ? defs : services[name],
  logger,
})
let server

try {
  await store.init()
  defs = new DefinitionsManager({ dataDir, firstBoot: store.firstBoot, log: () => {}, readOnly: false })
  await defs.init()

  const verifyCalls = []
  const detector = {
    verifyCommand: async (command, args) => {
      verifyCalls.push({ command, args })
      if (command === '/opt/agents/ok-agent') {
        return { ok: true, command, resolvedPath: command, args, protocolVersion: 1, version: '1.2.3' }
      }
      if (command === 'missing-agent') return { ok: false, reason: 'not-found' }
      return { ok: false, reason: 'handshake-failed' }
    },
  }
  const hub = new HubHttp({
    store, definitions: defs, probe: { probe: async () => ({}) }, handoff: {},
    acpDetector: detector, config: {}, log: logger,
  })
  const handler = hub.handler()
  server = createServer((req, res) => handler(req, res, { principal: { kind: 'owner' } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/agent-hub`

  async function api(method, path, body) {
    const headers = { 'x-test-peer': 'owner' }
    let payload
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const res = await fetch(base + path, { method, headers, body: payload })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* plain */ }
    return { status: res.status, json, text }
  }

  const baseDefinition = {
    id: 'custom-acp',
    displayName: 'My Custom ACP',
    description: 'A custom agent',
    acp: { command: '/opt/agents/ok-agent', args: ['--acp', '--mode', 'fast'], authHint: 'ok-agent login' },
  }

  let r = await api('POST', '/api/definitions', { ...baseDefinition, requestId: randomUUID() })
  check('create custom ACP returns 200', r.status === 200 && r.json?.ok === true, r)
  check('create custom ACP saves resolved command and args',
    r.json?.data?.definition?.type === 'acp' &&
    r.json?.data?.definition?.acp?.command === '/opt/agents/ok-agent' &&
    r.json?.data?.definition?.acp?.args?.length === 3 &&
    r.json?.data?.definition?.acp?.authHint === 'ok-agent login', r.json)
  check('create passes command and args to detector',
    verifyCalls.length === 1 &&
    verifyCalls[0].command === '/opt/agents/ok-agent' &&
    verifyCalls[0].args?.join(' ') === '--acp --mode fast', verifyCalls)
  check('create response reports ok integrity', r.json?.data?.integrity?.paused === false && r.json?.data?.integrity?.status === 'ok', r.json?.data?.integrity)

  r = await api('POST', '/api/definitions', {
    id: 'empty-desc-id', displayName: 'Empty desc', description: '',
    acp: { command: '/opt/agents/ok-agent', args: [] },
  })
  check('optional empty description accepted',
    r.status === 200 && r.json?.data?.definition?.id === 'empty-desc-id' && r.json?.data?.definition?.description === '', r.json)

  r = await api('GET', '/api/definitions')
  check('GET definitions includes the new custom definition',
    r.status === 200 && r.json?.data?.definitions?.some(item => item.id === 'custom-acp' && item.acp?.command === '/opt/agents/ok-agent'), r.json)

  r = await api('POST', '/api/definitions', { id: 'missing-agent-id', displayName: 'Missing', acp: { command: 'missing-agent', args: [] } })
  check('unknown command rejected with ACP_COMMAND_NOT_FOUND',
    r.status === 400 && r.json?.error?.code === 'ACP_COMMAND_NOT_FOUND', r.json)

  r = await api('POST', '/api/definitions', { id: 'bad-handshake-id', displayName: 'Bad', acp: { command: 'bad-agent', args: [] } })
  check('failed handshake rejected with ACP_HANDSHAKE_FAILED',
    r.status === 400 && r.json?.error?.code === 'ACP_HANDSHAKE_FAILED', r.json)

  const callsBeforeDuplicate = verifyCalls.length
  r = await api('POST', '/api/definitions', { ...baseDefinition, id: 'custom-acp' })
  check('duplicate id rejected without verifying',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR' && verifyCalls.length === callsBeforeDuplicate, { r, verifyCalls })

  r = await api('POST', '/api/definitions', { ...baseDefinition, id: 'Bad ID' })
  check('invalid id rejected with VALIDATION_ERROR', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('POST', '/api/definitions', { ...baseDefinition, id: 'unknown-field', extra: true })
  check('unknown top-level field rejected', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('POST', '/api/definitions', { id: 'no-acp', displayName: 'No ACP' })
  check('missing acp object rejected', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('POST', '/api/definitions', { id: 'bad-acp-field', displayName: 'Bad', acp: { command: '/opt/agents/ok-agent', env: { X: '1' } } })
  check('unknown acp field rejected', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  const diskText = await readFile(join(dataDir, 'definitions.json'), 'utf8')
  const onDisk = JSON.parse(diskText)
  check('failed creations never reach definitions.json',
    onDisk.length === 5 && onDisk.filter(item => item.type === 'acp').every(item => ['custom-acp', 'empty-desc-id'].includes(item.id)), onDisk.map(item => item.id))

  // Integrity pause must stop creation before verification.
  await writeFile(join(dataDir, 'definitions.json'), diskText + ' ', 'utf8')
  const callsBeforePause = verifyCalls.length
  r = await api('POST', '/api/definitions', { ...baseDefinition, id: 'after-pause' })
  check('paused definitions block creation with DEFINITIONS_UNCONFIRMED',
    r.status === 409 && r.json?.error?.code === 'DEFINITIONS_UNCONFIRMED', r.json)
  check('paused creation does not run detector', verifyCalls.length === callsBeforePause, verifyCalls)
} finally {
  if (server) await new Promise(resolve => server.close(resolve))
  try { await store.close() } catch { /* ignore */ }
  await rm(dataDir, { recursive: true, force: true })
  await rm(wsDir, { recursive: true, force: true })
}

console.log(`acp-custom acceptance: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(JSON.stringify(failures, null, 2))
  process.exitCode = 1
}
