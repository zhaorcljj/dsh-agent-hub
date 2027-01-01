/**
 * Acceptance for local ACP agent discovery and explicit definition import:
 * catalog, PATH/PATHEXT-independent resolution on this host, real initialize
 * handshakes, short caching, live verification, DefinitionsManager import and
 * fail-closed integrity/read-only guards. Runs without network access.
 *
 * Run: node scripts/acp-detection-acceptance.mjs
 */
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpDetection, ACP_AGENT_CATALOG, acpAgentDefinition } from '../lib/acp-agents.js'
import { DefinitionsManager } from '../lib/definitions.js'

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
function checkThrows(name, fn, code) {
  return Promise.resolve().then(fn).then(
    () => check(name, false, 'did not throw'),
    (error) => check(name, error?.code === code, error?.code || String(error)),
  )
}

const root = await mkdtemp(join(tmpdir(), 'agent-hub-acp-detect-'))
const isWindows = process.platform === 'win32'

function fixturePaths(name) {
  return isWindows
    ? { command: join(root, `${name}.cmd`), source: join(root, `${name}.js`) }
    : { command: join(root, name), source: null }
}

async function writeFakeAgent(name, source) {
  const paths = fixturePaths(name)
  if (paths.source) {
    await writeFile(paths.source, source, 'utf8')
    const cmd = `@echo off\r\n"${process.execPath}" "%~dp0${name}.js" %*\r\n`
    await writeFile(paths.command, cmd, 'utf8')
  } else {
    await writeFile(paths.command, `#!${process.execPath}\n${source}`, { mode: 0o755 })
  }
  return { name, ...paths }
}

async function removeFakeAgent(name) {
  const paths = fixturePaths(name)
  await rm(paths.command, { force: true })
  if (paths.source) await rm(paths.source, { force: true })
}

function envWithPath(baseEnv, value) {
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') delete env[key]
  }
  env.PATH = value
  return env
}

let detection
try {
  // Fake ACP agent: echoes protocolVersion, logs received argv, emits noise
  // before the JSON-RPC response, and stays alive until the detector kills it.
  const fakeSource = `const args = process.argv.slice(2)
if (args[0] !== 'acp') { process.stderr.write('bad args\\n'); process.exit(2) }
process.stderr.write('noise on stderr\\n')
process.stdout.write('noise before json\\n')
process.stdin.setEncoding('utf8')
let buffer = ''
process.stdin.on('data', chunk => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params.protocolVersion,
          agentInfo: { name: 'fake-acp', version: '9.9.9-test' },
          authMethods: [],
        },
      }) + '\\n')
    }
  }
})
setInterval(() => {}, 1000)
`
  const fakeAgent = await writeFakeAgent('fake-acp-agent', fakeSource)

  const invalidAgent = await writeFakeAgent('invalid-acp-agent', `process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  for (const line of String(chunk).split('\\n')) {
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')
    }
  }
})
setInterval(() => {}, 1000)
`)

  const errorAgent = await writeFakeAgent('error-acp-agent', `process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  for (const line of String(chunk).split('\\n')) {
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'nope' } }) + '\\n')
    }
  }
})
setInterval(() => {}, 1000)
`)

  const hangingAgent = await writeFakeAgent('hanging-acp-agent', `setInterval(() => {}, 1000)
`)

  check('catalog includes kimi-code with kimi acp', ACP_AGENT_CATALOG.some(item => item.id === 'kimi-code' && item.candidates?.[0]?.command === 'kimi' && item.candidates[0].args?.[0] === 'acp'))
  check('catalog includes qoder-cn with qodercn --acp', ACP_AGENT_CATALOG.some(item => item.id === 'qoder-cn' && item.candidates?.[0]?.command === 'qodercn' && item.candidates[0].args?.[0] === '--acp'))
  check('catalog includes doubao with acp serve', ACP_AGENT_CATALOG.some(item => item.id === 'doubao' && item.candidates?.[0]?.command === 'doubao' && item.candidates[0].args?.join(' ') === 'acp serve'))
  check('catalog has unique ids', new Set(ACP_AGENT_CATALOG.map(item => item.id)).size === ACP_AGENT_CATALOG.length)
  check('catalog does not contain npx-only adapters', !ACP_AGENT_CATALOG.some(item => item.candidates.some(candidate => candidate.command === 'npx')))

  const catalog = [{
    id: 'fake-acp',
    displayName: 'Fake ACP',
    description: 'Fake ACP agent used by acceptance tests',
    role: '外部成员（Fake）',
    persona: '你是 Fake ACP 成员。',
    authHint: 'fake login',
    permissionArgs: { full: ['--yolo'] },
    models: [{ id: 'fake-model', label: 'Fake Model', args: ['--model', 'fake-model'] }],
    candidates: [
      { command: 'definitely-not-a-command', args: [] },
      { command: fakeAgent.name, args: ['acp'] },
    ],
  }]
  const env = envWithPath(process.env, root)
  detection = new AcpDetection({ catalog, env, cwd: root, timeoutMs: 1200, cacheTtlMs: 60000 })

  const discovered = await detection.discover()
  const agent = discovered.agents.find(item => item.id === 'fake-acp')
  check('discover finds a local ACP CLI on PATH', !!agent, discovered)
  check('discover skips missing candidate and resolves next', agent?.resolvedPath === fakeAgent.command, agent?.resolvedPath)
  check('discover runs a real initialize handshake', agent?.protocolVersion === 1, agent?.protocolVersion)
  check('discover reads agentInfo.version', agent?.version === '9.9.9-test', agent?.version)
  check('discover records definition metadata', agent?.authHint === 'fake login' && agent?.permissionArgs?.full?.[0] === '--yolo' && agent?.models?.[0]?.id === 'fake-model')

  const cached = await detection.discover()
  check('discover caches within TTL', cached === discovered)

  await removeFakeAgent(fakeAgent.name)
  const forced = await detection.discover({ force: true })
  check('force discover rescans and drops removed CLI', forced.agents.length === 0, forced)
  check('verify returns undefined after CLI removal', (await detection.verify('fake-acp')) === undefined)

  await writeFakeAgent(fakeAgent.name, `process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  const message = JSON.parse(String(chunk).split('\\n')[0])
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, agentInfo: { name: 'fake-acp', version: '9.9.9-test' } } }) + '\\n')
})
setInterval(() => {}, 1000)
`)
  const verified = await detection.verify('fake-acp')
  check('verify bypasses cache with live handshake', verified?.id === 'fake-acp' && verified?.version === '9.9.9-test', verified)
  check('verify unknown agent returns undefined', (await detection.verify('no-such-agent')) === undefined)

  const invalidDetection = new AcpDetection({
    catalog: [{ id: 'invalid-acp', candidates: [{ command: invalidAgent.command, args: [] }] }],
    env, cwd: root, timeoutMs: 1200,
  })
  check('initialize without protocolVersion is rejected', (await invalidDetection.discover()).agents.length === 0)

  const errorDetection = new AcpDetection({
    catalog: [{ id: 'error-acp', candidates: [{ command: errorAgent.command, args: [] }] }],
    env, cwd: root, timeoutMs: 1200,
  })
  check('initialize JSON-RPC error is rejected', (await errorDetection.discover()).agents.length === 0)

  const hangDetection = new AcpDetection({
    catalog: [{ id: 'hanging-acp', candidates: [{ command: hangingAgent.command, args: [] }] }],
    env, cwd: root, timeoutMs: 400,
  })
  const started = Date.now()
  const hung = await hangDetection.discover()
  const elapsed = Date.now() - started
  check('hanging handshake times out and is rejected', hung.agents.length === 0)
  check('hanging handshake respects timeout', elapsed >= 300 && elapsed < 3000, elapsed)

  if (agent) {
    const definition = acpAgentDefinition(agent)
    check('acpAgentDefinition builds an acp definition', definition.type === 'acp' && definition.id === 'fake-acp' && definition.acp.command === 'fake-acp-agent' && definition.acp.args[0] === 'acp', definition)
    check('acpAgentDefinition keeps metadata', definition.acp.authHint === 'fake login' && definition.acp.permissionArgs.full[0] === '--yolo' && definition.models[0].id === 'fake-model')

    const dataDir = join(root, 'data')
    const manager = new DefinitionsManager({ dataDir, firstBoot: true, log: () => {} })
    await manager.init()
    const before = await manager.snapshot()
    check('definitions manager starts with builtins', before.integrity.paused === false && before.raw.length >= 4, before.raw.length)
    const builtinCount = before.raw.length
    const imported = await manager.importDefinition(definition)
    check('import returns the new definition', imported.definition.id === 'fake-acp' && imported.definition.type === 'acp')
    check('import reports ok integrity', imported.integrity.status === 'ok' && imported.integrity.paused === false)
    const onDiskText = await readFile(join(dataDir, 'definitions.json'), 'utf8')
    const onDisk = JSON.parse(onDiskText)
    check('imported definition is persisted', onDisk.length === builtinCount + 1 && onDisk.some(item => item.id === 'fake-acp'))
    const baseline = JSON.parse(await readFile(join(dataDir, 'definitions.sha256'), 'utf8'))
    const actualHash = createHash('sha256').update(onDiskText, 'utf8').digest('hex')
    check('import rewrites sha256 baseline', baseline.hash === actualHash, baseline.hash)
    const after = await manager.snapshot()
    check('snapshot reflects the imported definition without pausing', after.raw.some(item => item.id === 'fake-acp') && after.integrity.paused === false)
    check('imported definition masked copy is returned', imported.definition.acp && imported.definition.acp.command === 'fake-acp-agent')

    await checkThrows('duplicate import is rejected', () => manager.importDefinition(definition), 'VALIDATION_ERROR')
    await checkThrows('invalid definition import is rejected', () => manager.importDefinition({ id: 'bad', type: 'acp' }), 'VALIDATION_ERROR')

    await writeFile(join(dataDir, 'definitions.json'), onDiskText + ' ', 'utf8')
    await chmod(join(dataDir, 'definitions.json'), 0o600)
    const paused = await manager.snapshot()
    check('external edit pauses integrity', paused.integrity.paused === true && paused.integrity.status === 'changed', paused.integrity)
    await checkThrows('import while paused is rejected', () => manager.importDefinition({
      ...definition, id: 'fake-acp-2',
    }), 'DEFINITIONS_UNCONFIRMED')

    const readOnlyManager = new DefinitionsManager({ dataDir, firstBoot: false, log: () => {}, readOnly: true })
    await readOnlyManager.init()
    await checkThrows('read-only import is rejected', () => readOnlyManager.importDefinition({
      ...definition, id: 'fake-acp-3',
    }), 'LOCKED')
  } else {
    check('fake ACP agent available for definition/import checks', false, discovered)
  }
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log(`acp-detection acceptance: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(JSON.stringify(failures, null, 2))
  process.exitCode = 1
}
