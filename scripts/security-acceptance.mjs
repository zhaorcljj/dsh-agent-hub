/**
 * M7 BL-M7-01 security/integrity acceptance test (plugin HTTP layer).
 *
 * Covers the plugin-owned part of BL-M7-01:
 *  - owner permission gate (non-owner / missing peer -> 403)
 *  - Content-Type enforcement (non-JSON -> 400, +json allowed, bad JSON -> 400)
 *  - oversized body -> 413 + connection: close (declared Content-Length and chunked)
 *  - slow body -> 400 timed out + connection: close (BODY_TIMEOUT_MS = 30000)
 *  - risk confirmation cannot be bypassed via create/PATCH/turns payloads
 *  - security response headers (nosniff, no-store)
 *
 * Host-level Origin/Host/auth/slow-header behaviour lives in the DSH webServer
 * and is verified against a real DSH in the M7 phase-02 acceptance run.
 *
 * Run: node scripts/security-acceptance.mjs
 */
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubStore } from '../lib/store.js'
import { DefinitionsManager } from '../lib/definitions.js'
import { HubHttp } from '../lib/hub.js'

let passed = 0, failed = 0
const failures = []
function check(name, cond, info) {
  if (cond) { passed += 1; return true }
  failed += 1; failures.push({ name, info })
  console.log(`FAIL ${name}${info !== undefined ? ` :: ${typeof info === 'string' ? info : JSON.stringify(info)}` : ''}`)
  return false
}
const info = name => console.log(`INFO ${name}`)

const dataDir = await mkdtemp(join(tmpdir(), 'agent-hub-m7-sec-data-'))
const wsDir = await mkdtemp(join(tmpdir(), 'agent-hub-m7-sec-ws-'))

const logs = []
const logger = {
  info: (...a) => logs.push(['info', ...a]),
  warn: (...a) => logs.push(['warn', ...a]),
  error: (...a) => logs.push(['error', ...a]),
}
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
await store.init()

const DEFS = [
  {
    id: 'fake-acp', type: 'acp', displayName: 'Fake ACP',
    acp: { command: process.execPath, args: ['-e', ''] },
    models: [],
  },
  {
    id: 'fake-acp-full-default', type: 'acp', displayName: 'Fake ACP Full Default',
    acp: { command: process.execPath, args: ['-e', ''] },
    models: [],
    defaultTier: 'full',
  },
  { id: 'fake-dsh', type: 'dsh', displayName: 'Fake DSH' },
]
await writeFile(join(dataDir, 'definitions.json'), JSON.stringify(DEFS, null, 2) + '\n')
defs = new DefinitionsManager({ dataDir, firstBoot: store.firstBoot, log: () => {}, readOnly: false })
await defs.init()
const snap = await defs.snapshot()
if (snap.integrity.paused) throw new Error('definitions not ready')

const hub = new HubHttp({
  store,
  definitions: defs,
  probe: { probe: async () => ({}) },
  handoff: {},
  config: {},
  log: logger,
})
const handler = hub.handler()

function peerFor(t) {
  if (t === 'anon') return { principal: { kind: 'member' } }
  if (t === 'none') return null
  return { principal: { kind: 'owner' } }
}
const server = createServer((req, res) => handler(req, res, peerFor(req.headers['x-test-peer'])))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}`

async function api(method, path, body, { headers = {}, peer = 'owner' } = {}) {
  const h = { 'x-test-peer': peer, ...headers }
  let payload
  if (body !== undefined) {
    if (!('content-type' in h)) h['content-type'] = 'application/json'
    payload = typeof body === 'string' ? body : JSON.stringify(body)
  }
  const res = await fetch(base + '/agent-hub' + path, { method, headers: h, body: payload })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* plain */ }
  return { status: res.status, headers: Object.fromEntries(res.headers), json, text }
}

function rawExchange(reqText, { onConnect, waitMs = 5000 } = {}) {
  return new Promise(resolve => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(reqText)
      onConnect?.(socket)
    })
    let data = ''
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(data)
    }
    socket.on('data', d => { data += d.toString('latin1') })
    socket.on('end', done)
    socket.on('close', done)
    socket.on('error', done)
    setTimeout(() => { socket.destroy(); resolve(data) }, waitMs)
  })
}
const statusOf = data => {
  const m = /^HTTP\/1\.1 (\d{3})/.exec(data)
  return m ? Number(m[1]) : null
}
const hasClose = data => /connection:\s*close/i.test(data)

try {
  // ---- A. owner permission gate ----
  let r = await api('GET', '/api/bootstrap', undefined, { peer: 'anon' })
  check('non-owner peer 403 FORBIDDEN', r.status === 403 && r.json?.error?.code === 'FORBIDDEN', r)
  r = await api('GET', '/api/bootstrap', undefined, { peer: 'none' })
  check('missing peer 403 FORBIDDEN', r.status === 403 && r.json?.error?.code === 'FORBIDDEN', r)

  // ---- B. Content-Type enforcement ----
  r = await api('POST', '/api/rooms', { workspaceId: 'ws1' }, { headers: { 'content-type': 'text/plain' } })
  check('non-JSON Content-Type rejected 400', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r)
  check('rejected non-JSON body created no room', (await store.bootstrap()).rooms.length === 0, (await store.bootstrap()).rooms.length)
  check('error response has nosniff + no-store', r.headers['x-content-type-options'] === 'nosniff' && r.headers['cache-control'] === 'no-store', r.headers)

  r = await api('POST', '/api/rooms', { workspaceId: 'ws1' }, { headers: { 'content-type': 'application/vnd.x+json' } })
  check('+json Content-Type accepted', r.status === 200 && r.json?.ok === true && typeof r.json?.data?.room?.id === 'string', r)
  const roomA = r.json?.data?.room?.id

  r = await api('POST', '/api/rooms', '{bad', { headers: { 'content-type': 'application/json' } })
  check('malformed JSON rejected 400', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r)
  r = await api('POST', '/api/rooms', [1, 2], { headers: { 'content-type': 'application/json' } })
  check('JSON array body rejected 400', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r)

  // ---- C. oversized body (declared Content-Length) ----
  {
    const started = Date.now()
    const header = 'POST /agent-hub/api/rooms HTTP/1.1\r\nHost: 127.0.0.1\r\n'
      + 'Content-Type: application/json\r\nContent-Length: 1048577\r\n'
    const raw = await rawExchange(`${header}\r\n`, { waitMs: 5000 })
    check('declared oversized body -> 413', statusOf(raw) === 413, raw.slice(0, 200))
    check('declared oversized body response close', hasClose(raw), raw.slice(0, 300))
    check('declared oversized body rejected promptly', Date.now() - started < 3000, Date.now() - started)
  }

  // ---- D. oversized body (chunked, no Content-Length) ----
  {
    const chunk = 'a'.repeat(65536)
    const encoded = `${chunk.length.toString(16)}\r\n${chunk}\r\n`
    const header = 'POST /agent-hub/api/rooms HTTP/1.1\r\nHost: 127.0.0.1\r\n'
      + 'Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n'
    const raw = await rawExchange(`${header}\r\n`, {
      waitMs: 5000,
      onConnect: socket => {
        for (let i = 0; i < 20; i++) {
          try { socket.write(encoded) } catch { break }
        }
      },
    })
    check('chunked oversized body -> 413', statusOf(raw) === 413, raw.slice(0, 200))
    check('chunked oversized body response close', hasClose(raw), raw.slice(0, 300))

    // A normal chunked request has no Content-Length to pre-check; it is
    // buffered under the body limits, then validated (Content-Type/JSON) after
    // the body is read.
    const okBody = JSON.stringify({ workspaceId: 'ws1' })
    const okHeader = 'POST /agent-hub/api/rooms HTTP/1.1\r\nHost: 127.0.0.1\r\nx-test-peer: owner\r\n'
      + 'Content-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n'
    const okRaw = await rawExchange(`${okHeader}${okBody.length.toString(16)}\r\n${okBody}\r\n0\r\n\r\n`, { waitMs: 5000 })
    check('chunked JSON body accepted after body read', statusOf(okRaw) === 200, okRaw.slice(0, 200))
  }

  // ---- E. slow body -> BODY_TIMEOUT_MS (30s) ----
  const slowHeader = 'POST /agent-hub/api/rooms HTTP/1.1\r\nHost: 127.0.0.1\r\n'
    + 'Content-Type: application/json\r\nContent-Length: 100\r\n'
  const slowStarted = Date.now()
  const slowPromise = rawExchange(`${slowHeader}\r\n{"workspaceId":`, { waitMs: 45000 })

  // ---- F. risk confirmation cannot be bypassed via payloads ----
  const before = (await store.bootstrap()).rooms.length
  r = await api('POST', '/api/rooms', { workspaceId: 'ws1', settings: { riskConfirmations: { parallel: true } } })
  check('create room with settings.riskConfirmations rejected 400', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r)
  check('riskConfirmations create attempt made no room', (await store.bootstrap()).rooms.length === before, (await store.bootstrap()).rooms.length)

  r = await api('PATCH', `/api/rooms/${roomA}`, { settings: { riskConfirmations: { acp: ['fake-acp'] } } })
  check('PATCH settings.riskConfirmations rejected 400', r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r)

  r = await api('PATCH', `/api/rooms/${roomA}`, { settings: { executionMode: 'parallel' } })
  check('PATCH executionMode=parallel without confirmation rejected 409', r.status === 409 && r.json?.error?.code === 'RISK_CONFIRMATION_REQUIRED', r)

  r = await api('POST', `/api/rooms/${roomA}/members`, { definitionId: 'fake-acp' })
  check('add ACP member without confirmation rejected 409', r.status === 409 && r.json?.error?.code === 'RISK_CONFIRMATION_REQUIRED', r)

  r = await api('POST', `/api/rooms/${roomA}/risk-confirmations`, { kind: 'bogus' }, { headers: { 'idempotency-key': 'm7-sec-rc-bogus' } })
  check('unknown risk confirmation kind rejected 400', r.status === 400 && r.json?.error?.code === 'RISK_CONFIRMATION_INVALID', r)

  r = await api('POST', `/api/rooms/${roomA}/risk-confirmations`, { kind: 'acp' }, { headers: { 'idempotency-key': 'm7-sec-rc-missing-def' } })
  check('risk confirmation acp missing definitionId rejected 400', r.status === 400 && r.json?.error?.code === 'RISK_CONFIRMATION_INVALID', r)

  r = await api('POST', `/api/rooms/${roomA}/risk-confirmations`, { kind: 'acp-full', definitionId: 'bad slug!' }, { headers: { 'idempotency-key': 'm7-sec-rc-invalid-def' } })
  check('risk confirmation acp-full invalid definitionId rejected 400', r.status === 400 && r.json?.error?.code === 'RISK_CONFIRMATION_INVALID', r)

  r = await api('POST', `/api/rooms/${roomA}/risk-confirmations`, { kind: 'parallel' }, { headers: { 'idempotency-key': 'm7-sec-rc-parallel' } })
  check('parallel risk confirmation accepted', r.status === 200 && r.json?.ok === true, r)
  r = await api('PATCH', `/api/rooms/${roomA}`, { settings: { executionMode: 'parallel' } })
  check('executionMode=parallel accepted after confirmation', r.status === 200 && r.json?.data?.room?.settings?.executionMode === 'parallel', r)

  r = await api('POST', `/api/rooms/${roomA}/risk-confirmations`, { kind: 'acp', definitionId: 'fake-acp' }, { headers: { 'idempotency-key': 'm7-sec-rc-acp' } })
  check('ACP risk confirmation accepted', r.status === 200 && r.json?.ok === true, r)
  r = await api('POST', `/api/rooms/${roomA}/members`, { definitionId: 'fake-acp' })
  check('add ACP member accepted after confirmation', r.status === 200 && typeof r.json?.data?.member?.id === 'string', r)
  const acpMemberId = r.json?.data?.member?.id
  r = await api('POST', `/api/rooms/${roomA}/members`, { definitionId: 'fake-acp', name: 'Full', permissionTier: 'full' })
  check('add full ACP member without acp-full confirmation rejected 409', r.status === 409 && r.json?.error?.code === 'RISK_CONFIRMATION_REQUIRED' && r.json?.error?.details?.scope === 'acp-full', r)
  r = await api('PATCH', `/api/rooms/${roomA}/members/${acpMemberId}`, { permissionTier: 'full' })
  check('ACP member switch to full without acp-full confirmation rejected 409', r.status === 409 && r.json?.error?.code === 'RISK_CONFIRMATION_REQUIRED' && r.json?.error?.details?.scope === 'acp-full', r)
  r = await api('POST', `/api/rooms/${roomA}/risk-confirmations`, { kind: 'acp-full', definitionId: 'fake-acp' }, { headers: { 'idempotency-key': 'm7-sec-rc-acp-full' } })
  check('acp-full risk confirmation accepted', r.status === 200 && r.json?.ok === true, r)
  r = await api('POST', `/api/rooms/${roomA}/members`, { definitionId: 'fake-acp', name: 'Full', permissionTier: 'full' })
  check('add full ACP member accepted after acp-full confirmation', r.status === 200 && r.json?.data?.member?.permissionTier === 'full', r)
  r = await api('PATCH', `/api/rooms/${roomA}/members/${acpMemberId}`, { permissionTier: 'full' })
  check('ACP member switch to full accepted after acp-full confirmation', r.status === 200 && r.json?.data?.member?.permissionTier === 'full', r)

  // A definition whose defaultTier is already full: adding a member without an
  // explicit permissionTier still needs the acp and acp-full confirmations.
  r = await api('POST', `/api/rooms/${roomA}/members`, { definitionId: 'fake-acp-full-default' })
  check('add ACP member with definition defaultTier=full requires acp confirmation', r.status === 409 && r.json?.error?.code === 'RISK_CONFIRMATION_REQUIRED', r)
  r = await api('POST', `/api/rooms/${roomA}/risk-confirmations`, { kind: 'acp', definitionId: 'fake-acp-full-default' }, { headers: { 'idempotency-key': 'm7-sec-rc-def-full-acp' } })
  check('ACP risk confirmation for defaultTier full definition accepted', r.status === 200 && r.json?.ok === true, r)
  r = await api('POST', `/api/rooms/${roomA}/members`, { definitionId: 'fake-acp-full-default' })
  check('add ACP member with definition defaultTier=full requires acp-full confirmation', r.status === 409 && r.json?.error?.code === 'RISK_CONFIRMATION_REQUIRED' && r.json?.error?.details?.scope === 'acp-full' && r.json?.error?.details?.definitionId === 'fake-acp-full-default', r)
  r = await api('POST', `/api/rooms/${roomA}/risk-confirmations`, { kind: 'acp-full', definitionId: 'fake-acp-full-default' }, { headers: { 'idempotency-key': 'm7-sec-rc-def-full-acp-full' } })
  check('acp-full risk confirmation for defaultTier full definition accepted', r.status === 200 && r.json?.ok === true, r)
  r = await api('POST', `/api/rooms/${roomA}/members`, { definitionId: 'fake-acp-full-default' })
  check('add ACP member with definition defaultTier=full accepted with full tier', r.status === 200 && r.json?.data?.member?.permissionTier === 'full', r)

  // parallel turns without confirmation on a fresh room
  r = await api('POST', '/api/rooms', { workspaceId: 'ws1' })
  check('create plain room 200', r.status === 200 && typeof r.json?.data?.room?.id === 'string', r)
  const roomB = r.json?.data?.room?.id
  r = await api('POST', `/api/rooms/${roomB}/members`, { definitionId: 'fake-dsh' })
  check('add dsh member needs no risk confirmation', r.status === 200 && typeof r.json?.data?.member?.id === 'string', r)
  const memberB = r.json?.data?.member?.id
  r = await api('POST', `/api/rooms/${roomB}/turns`, {
    kind: 'execution', targetMemberIds: [memberB], mode: 'parallel', text: 'hi',
  }, { headers: { 'idempotency-key': 'm7-sec-turns-parallel-1' } })
  check('parallel turn without confirmation rejected 409', r.status === 409 && r.json?.error?.code === 'RISK_CONFIRMATION_REQUIRED', r)

  // ---- G. plugin-level Origin/Host note ----
  r = await api('GET', '/api/bootstrap', undefined, { headers: { origin: 'http://evil.example' } })
  check('authenticated bootstrap still 200 with evil Origin (host owns CSRF/origin policy)', r.status === 200 && r.json?.ok === true, r.status)
  info('Origin/Host enforcement is the DSH host webServer responsibility; verify against a real DSH in phase-02 acceptance.')

  // ---- H. slow body result ----
  const slowRaw = await slowPromise
  check('slow body times out -> 400', statusOf(slowRaw) === 400, slowRaw.slice(0, 200))
  check('slow body timeout response close', hasClose(slowRaw), slowRaw.slice(0, 300))
  check('slow body timeout names timed out', /timed out/i.test(slowRaw), slowRaw.slice(0, 300))
  check('slow body waited for BODY_TIMEOUT_MS (~30s)', Date.now() - slowStarted >= 29000, Date.now() - slowStarted)
} finally {
  await new Promise(resolve => server.close(resolve))
  try { await store.close() } catch { /* ignore */ }
  await rm(dataDir, { recursive: true, force: true })
  await rm(wsDir, { recursive: true, force: true })
}

console.log(`M7 security acceptance: passed=${passed} failed=${failed}`)
if (failed > 0) {
  for (const f of failures) console.log(` - ${f.name} :: ${typeof f.info === 'string' ? f.info : JSON.stringify(f.info)}`)
  process.exit(1)
}
