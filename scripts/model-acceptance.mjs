/**
 * Acceptance for per-member model / reasoning effort selection:
 * - GET /api/models exposes the live DSH catalog
 * - DSH member model selections are validated and provider-normalized
 * - ACP members accept acpConfig maps while DSH members reject them
 * - POST /api/rooms/:roomId/acp-config-options probes ACP session options
 */
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

const dataDir = await mkdtemp(join(tmpdir(), 'agent-hub-model-data-'))
const wsDir = await mkdtemp(join(tmpdir(), 'agent-hub-model-ws-'))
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

const catalog = {
  default: { provider: 'prov1', model: 'model-a', reasoningEffort: 'low' },
  routableProviders: ['prov1', 'prov2'],
  groups: [
    {
      id: 'prov1', name: 'Provider One',
      models: [
        { id: 'model-a', name: 'Model A', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } },
        { id: 'shared', name: 'Shared One', reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] } },
      ],
    },
    {
      id: 'prov2', name: 'Provider Two',
      models: [
        { id: 'model-b', name: 'Model B', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
        { id: 'shared', name: 'Shared Two' },
      ],
    },
  ],
  failures: [],
}

const seedDefinitions = [
  { id: 'fake-dsh', type: 'dsh', displayName: 'Fake DSH' },
  {
    id: 'fake-acp', type: 'acp', displayName: 'Fake ACP',
    acp: { command: process.execPath, args: ['-e', ''] },
    models: [{ id: 'legacy-model', label: 'Legacy' }],
  },
  {
    id: 'fake-acp-bad', type: 'acp', displayName: 'Fake ACP Bad',
    acp: { command: process.execPath, args: ['-e', ''] },
    models: [],
  },
]
let defs
const store = new HubStore({
  config: { dataDir, handoffMaxBytes: 8192 },
  getService: name => name === '__hubDefinitions' ? defs : services[name],
  logger,
})
let server

try {
  await store.init()
  await writeFile(join(dataDir, 'definitions.json'), JSON.stringify(seedDefinitions, null, 2) + '\n')
  defs = new DefinitionsManager({ dataDir, firstBoot: true, log: () => {}, readOnly: false })
  await defs.init()
  const snapshot = await defs.snapshot()
  if (snapshot.integrity.paused) throw new Error('definitions not ready')

  let catalogImpl = async () => catalog
  const probeCalls = []
  let probeImpl = async ({ definition, cwd }) => {
    probeCalls.push({ id: definition.id, cwd })
    return [
      {
        id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'm1',
        options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }],
      },
      {
        id: 'thought_level', name: 'Reasoning', type: 'select', category: 'thought_level', currentValue: 'low',
        options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
      },
    ]
  }
  let runtimeImpl = { acp: { probeConfigOptions: payload => probeImpl(payload) } }
  const hub = new HubHttp({
    store, definitions: defs, probe: { probe: async () => ({}) }, handoff: {},
    acpDetector: { verifyCommand: async () => ({ ok: false, reason: 'not-found' }) },
    config: {}, log: logger,
    getModelCatalog: () => catalogImpl(),
    getRuntime: () => runtimeImpl,
  })
  const handler = hub.handler()
  server = createServer((req, res) => handler(req, res, { principal: { kind: 'owner' } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/agent-hub`

  async function api(method, path, body, extraHeaders = {}) {
    const headers = { 'x-test-peer': 'owner', ...extraHeaders }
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

  // ---- A. catalog endpoint ----
  let r = await api('GET', '/api/models')
  check('GET /api/models returns catalog', r.status === 200 && r.json?.data?.groups?.length === 2, r.json)
  check('GET /api/models includes default selection', r.json?.data?.default?.provider === 'prov1' && r.json?.data?.default?.model === 'model-a', r.json?.data?.default)

  catalogImpl = async () => { throw new Error('catalog down') }
  r = await api('GET', '/api/models')
  check('GET /api/models returns 503 when catalog fails', r.status === 503 && r.json?.error?.code === 'SERVICE_UNAVAILABLE', r.json)
  catalogImpl = async () => catalog

  // ---- B. room fixture ----
  r = await api('POST', '/api/rooms', { workspaceId: 'ws1' })
  check('create room', r.status === 200 && typeof r.json?.data?.room?.id === 'string', r.json)
  const roomId = r.json?.data?.room?.id

  // ---- C. DSH member model / effort validation ----
  r = await api('POST', `/api/rooms/${roomId}/members`, {
    definitionId: 'fake-dsh', model: { id: 'model-a', effort: 'high' },
  })
  check('DSH member unique model without provider is normalized',
    r.status === 200 &&
    r.json?.data?.member?.model?.id === 'model-a' &&
    r.json?.data?.member?.model?.provider === 'prov1' &&
    r.json?.data?.member?.model?.effort === 'high', r.json)
  const dshMemberId = r.json?.data?.member?.id

  r = await api('PATCH', `/api/rooms/${roomId}/members/${dshMemberId}`, {
    model: { id: 'model-b', provider: 'prov2', effort: 'high' },
  })
  check('DSH member provider+model+effort accepted',
    r.status === 200 &&
    r.json?.data?.member?.model?.provider === 'prov2' &&
    r.json?.data?.member?.model?.effort === 'high', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${dshMemberId}`, { permissionTier: 'ask' })
  check('DSH member provider survives unrelated update',
    r.status === 200 &&
    r.json?.data?.member?.model?.id === 'model-b' &&
    r.json?.data?.member?.model?.provider === 'prov2', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${dshMemberId}`, {
    model: { id: 'model-b', provider: 'prov2', effort: 'low' },
  })
  check('DSH member unsupported effort rejected 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${dshMemberId}`, {
    model: { id: 'model-b', provider: 'prov1', effort: 'high' },
  })
  check('DSH member mismatched provider rejected 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${dshMemberId}`, {
    model: { id: 'shared' },
  })
  check('DSH ambiguous model requires provider',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${dshMemberId}`, {
    model: { id: 'shared', provider: 'prov1', effort: 'medium' },
  })
  check('DSH ambiguous model with provider accepted',
    r.status === 200 && r.json?.data?.member?.model?.provider === 'prov1', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${dshMemberId}`, { model: null })
  check('DSH member model can be cleared',
    r.status === 200 && r.json?.data?.member?.model === undefined, r.json)

  r = await api('POST', `/api/rooms/${roomId}/members`, {
    definitionId: 'fake-dsh', name: 'CatalogDown', model: { id: 'model-a' },
  })
  // Verify normal creation first (no model) before toggling catalog below.
  check('DSH member without model accepted', r.status === 200 && r.json?.data?.member?.id, r.json)
  const plainDshMemberId = r.json?.data?.member?.id

  catalogImpl = async () => { throw new Error('catalog down') }
  r = await api('POST', `/api/rooms/${roomId}/members`, {
    definitionId: 'fake-dsh', name: 'CatalogDown', model: { id: 'model-a' },
  })
  check('DSH member creation returns 503 when catalog fails',
    r.status === 503 && r.json?.error?.code === 'SERVICE_UNAVAILABLE', r.json)
  catalogImpl = async () => catalog

  r = await api('PATCH', `/api/rooms/${roomId}/members/${plainDshMemberId}`, {
    acpConfig: { model: 'm2' },
  })
  check('DSH member rejects acpConfig 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${plainDshMemberId}`, {
    model: { id: 'model-a', extra: true },
  })
  check('unknown model field rejected 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  // ---- D. ACP member acpConfig ----
  r = await api('POST', `/api/rooms/${roomId}/risk-confirmations`, {
    kind: 'acp', definitionId: 'fake-acp',
  }, { 'idempotency-key': randomUUID() })
  check('ACP risk confirmation accepted', r.status === 200, r.json)

  r = await api('POST', `/api/rooms/${roomId}/members`, {
    definitionId: 'fake-acp', name: 'ACP', acpConfig: { model: 'm2', thought_level: 'high', flag: true },
  })
  check('ACP member accepts acpConfig',
    r.status === 200 &&
    r.json?.data?.member?.acpConfig?.model === 'm2' &&
    r.json?.data?.member?.acpConfig?.thought_level === 'high' &&
    r.json?.data?.member?.acpConfig?.flag === true, r.json)
  const acpMemberId = r.json?.data?.member?.id

  r = await api('PATCH', `/api/rooms/${roomId}/members/${acpMemberId}`, {
    model: { id: 'm1', effort: 'high' },
  })
  check('ACP member rejects model.effort 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${acpMemberId}`, { name: 'ACP renamed' })
  check('ACP acpConfig survives unrelated update',
    r.status === 200 && r.json?.data?.member?.acpConfig?.model === 'm2', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${acpMemberId}`, {
    acpConfig: { 'bad key': 'x' },
  })
  check('ACP acpConfig invalid key rejected 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${acpMemberId}`, {
    acpConfig: { model: 123 },
  })
  check('ACP acpConfig non-string/boolean value rejected 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${acpMemberId}`, {
    acpConfig: { model: 'm1', thought_level: 'low' },
  })
  check('ACP acpConfig update accepted',
    r.status === 200 &&
    r.json?.data?.member?.acpConfig?.model === 'm1' &&
    r.json?.data?.member?.acpConfig?.thought_level === 'low' &&
    r.json?.data?.member?.acpConfig?.flag === undefined, r.json)

  r = await api('PATCH', `/api/rooms/${roomId}/members/${acpMemberId}`, { acpConfig: null })
  check('ACP acpConfig cleared',
    r.status === 200 && r.json?.data?.member?.acpConfig === undefined, r.json)

  // ---- E. ACP config options probe endpoint ----
  r = await api('POST', `/api/rooms/${roomId}/acp-config-options`, { definitionId: 'fake-acp' })
  check('probe returns normalized options',
    r.status === 200 && r.json?.data?.definitionId === 'fake-acp' &&
    Array.isArray(r.json?.data?.options) && r.json.data.options.length === 2, r.json)
  check('probe receives definition id and room workspace',
    probeCalls.length === 1 && probeCalls[0].id === 'fake-acp' && probeCalls[0].cwd === wsDir, probeCalls)

  r = await api('POST', `/api/rooms/${roomId}/acp-config-options`, { definitionId: 'fake-dsh' })
  check('probe rejects non-ACP definition 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('POST', `/api/rooms/${roomId}/acp-config-options`, { definitionId: 'no-such-def' })
  check('probe rejects unknown definition 404',
    r.status === 404 && r.json?.error?.code === 'NOT_FOUND', r.json)

  r = await api('POST', `/api/rooms/${roomId}/acp-config-options`, {})
  check('probe requires definitionId 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  r = await api('POST', `/api/rooms/${roomId}/acp-config-options`, { definitionId: 'fake-acp', extra: true })
  check('probe rejects unknown body fields 400',
    r.status === 400 && r.json?.error?.code === 'VALIDATION_ERROR', r.json)

  probeImpl = async () => {
    const error = new Error('ACP handshake timeout')
    error.name = 'StartFailure'
    throw error
  }
  r = await api('POST', `/api/rooms/${roomId}/acp-config-options`, { definitionId: 'fake-acp-bad' })
  check('probe maps StartFailure to ACP_HANDSHAKE_FAILED',
    r.status === 400 && r.json?.error?.code === 'ACP_HANDSHAKE_FAILED' && r.json?.error?.message === 'ACP handshake timeout', r.json)

  runtimeImpl = null
  r = await api('POST', `/api/rooms/${roomId}/acp-config-options`, { definitionId: 'fake-acp-bad' })
  check('probe returns 503 when runtime is unavailable',
    r.status === 503 && r.json?.error?.code === 'SERVICE_UNAVAILABLE', r.json)
} finally {
  if (server) await new Promise(resolve => server.close(resolve))
  try { await store.close() } catch { /* ignore */ }
  await rm(dataDir, { recursive: true, force: true })
  await rm(wsDir, { recursive: true, force: true })
}

console.log(`model acceptance: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(JSON.stringify(failures, null, 2))
  process.exitCode = 1
}
