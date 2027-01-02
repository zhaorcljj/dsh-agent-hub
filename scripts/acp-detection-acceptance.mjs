/**
 * Acceptance for local ACP agent discovery and explicit definition import:
 * catalog, PATH/PATHEXT-independent resolution on this host, real initialize
 * handshakes, short caching, live verification, DefinitionsManager import and
 * fail-closed integrity/read-only guards. Runs without network access.
 *
 * Run: node scripts/acp-detection-acceptance.mjs
 */
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpDetection, ACP_AGENT_CATALOG, acpAgentDefinition, resolveLoginShellPath } from '../lib/acp-agents.js'
import { DefinitionsManager } from '../lib/definitions.js'
import { resolveWindowsExecutable } from '../lib/win32.js'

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

  if (isWindows) {
    // npm installs an extensionless POSIX `#!/bin/sh` shim beside the .cmd
    // shim on Windows; shells and the plugin must pick the .cmd one.
    const shimDir = join(root, 'npm-shim-bin')
    await mkdir(shimDir, { recursive: true })
    const shimPosix = join(shimDir, 'shim-conflict')
    const shimCmd = join(shimDir, 'shim-conflict.cmd')
    await writeFile(shimPosix, '#!/bin/sh\nexit 0\n', 'utf8')
    await writeFile(shimCmd, `@echo off\r\n"${process.execPath}" "${fakeAgent.source}" %*\r\n`, 'utf8')
    const shimEnv = envWithPath(process.env, shimDir)
    check(
      'windows bare-name resolution prefers the .cmd shim over an extensionless POSIX shim',
      (await resolveWindowsExecutable('shim-conflict', shimEnv, root)) === shimCmd,
    )
    check(
      'windows explicit extensionless path resolves to the .cmd shim',
      (await resolveWindowsExecutable(shimPosix, shimEnv, root)) === shimCmd,
    )
    const shimDetection = new AcpDetection({
      catalog: [{ id: 'shim-conflict', candidates: [{ command: 'shim-conflict', args: ['acp'] }] }],
      env: shimEnv, cwd: root, timeoutMs: 1200,
    })
    const shimFound = await shimDetection.discover()
    check(
      'discover handshakes a .cmd shim even when an extensionless shim exists',
      shimFound.agents.length === 1 && shimFound.agents[0].resolvedPath === shimCmd,
      shimFound,
    )
    // Dotted names must still try PATHEXT before falling back to a dotted exact file.
    const dottedPosix = join(shimDir, 'dotted-shim.tool')
    const dottedCmd = join(shimDir, 'dotted-shim.tool.cmd')
    await writeFile(dottedPosix, '#!/bin/sh\nexit 0\n', 'utf8')
    await writeFile(dottedCmd, `@echo off\r\n"${process.execPath}" "${fakeAgent.source}" %*\r\n`, 'utf8')
    check(
      'windows dotted bare-name resolution prefers the .cmd shim',
      (await resolveWindowsExecutable('dotted-shim.tool', shimEnv, root)) === dottedCmd,
    )
    const dottedExe = join(shimDir, 'dotted-agent.v2.exe')
    await writeFile(dottedExe, 'stub', 'utf8')
    check(
      'windows dotted bare-name resolution still finds PATHEXT executables',
      (await resolveWindowsExecutable('dotted-agent.v2', shimEnv, root)) === dottedExe,
    )
  }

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
  check('catalog includes qoder (international) with qoder --acp', ACP_AGENT_CATALOG.some(item => item.id === 'qoder' && item.candidates?.[0]?.command === 'qoder' && item.candidates[0].args?.[0] === '--acp'))
  check('catalog includes minimax-code with mcode acp', ACP_AGENT_CATALOG.some(item => item.id === 'minimax-code' && item.candidates?.[0]?.command === 'mcode' && item.candidates[0].args?.[0] === 'acp'))
  check('catalog includes zcode adapter', ACP_AGENT_CATALOG.some(item => item.id === 'zcode' && item.candidates?.[0]?.command === 'zcode-acp-server' && item.candidates[0].args.length === 0))
  check('catalog includes trae-cli acp serve', ACP_AGENT_CATALOG.some(item => item.id === 'trae-cli' && item.candidates?.[0]?.command === 'traecli' && item.candidates[0].args?.join(' ') === 'acp serve'))
  check('catalog includes glm-zai adapter', ACP_AGENT_CATALOG.some(item => item.id === 'glm-zai' && item.candidates?.[0]?.command === 'glm-acp-agent'))
  check('catalog includes iflow experimental acp', ACP_AGENT_CATALOG.some(item => item.id === 'iflow' && item.candidates?.[0]?.command === 'iflow' && item.candidates[0].args?.[0] === '--experimental-acp'))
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

  if (!isWindows) {
    const loginDir = join(root, 'login-bin')
    await mkdir(loginDir, { recursive: true })
    const loginAgentName = 'login-only-acp-agent'
    const loginAgentPath = join(loginDir, loginAgentName)
    await writeFile(loginAgentPath, `#!${process.execPath}\n${fakeSource}`, { mode: 0o755 })
    const loginShell = join(root, 'fake-login-shell')
    await writeFile(loginShell, `#!/bin/sh\nprintf 'login shell banner\\n%s\\n' '${loginDir}'\n`, { mode: 0o755 })
    const slowShell = join(root, 'slow-login-shell')
    await writeFile(slowShell, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 })
    const shellEnv = { ...env, SHELL: loginShell }
    const loginCatalog = [{ id: 'login-only', candidates: [{ command: loginAgentName, args: ['acp'] }] }]
    const loginDetection = new AcpDetection({
      catalog: loginCatalog, env: shellEnv, cwd: root, loginShell: true,
      timeoutMs: 1200, loginPathTimeoutMs: 1000,
    })
    const loginDiscovered = await loginDetection.discover()
    check('login shell PATH is merged into discovery', loginDiscovered.agents[0]?.resolvedPath === loginAgentPath, loginDiscovered)
    const resolvedLoginPath = await resolveLoginShellPath(shellEnv, { timeoutMs: 1000 })
    check('resolveLoginShellPath returns the last non-empty PATH line', resolvedLoginPath === loginDir, resolvedLoginPath)
    const failedLoginPath = await resolveLoginShellPath({ ...env, SHELL: join(root, 'missing-shell') }, { timeoutMs: 300 })
    check('resolveLoginShellPath falls back on a missing shell', failedLoginPath === '', failedLoginPath)
    const slowStarted = Date.now()
    const slowLoginPath = await resolveLoginShellPath({ ...env, SHELL: slowShell }, { timeoutMs: 200 })
    const slowElapsed = Date.now() - slowStarted
    check('resolveLoginShellPath times out and falls back', slowLoginPath === '' && slowElapsed < 2000, { slowLoginPath, slowElapsed })
    let loginLookupCalls = 0
    const failingLogin = new AcpDetection({
      catalog: loginCatalog, env: shellEnv, cwd: root, loginShell: true,
      loginPathResolver: async () => { loginLookupCalls += 1; return '' },
    })
    await failingLogin.discoveryPath()
    await failingLogin.discoveryPath()
    check('failed login shell lookup is cached instead of respawning every call', loginLookupCalls === 1, loginLookupCalls)
    const retryingLogin = new AcpDetection({
      catalog: loginCatalog, env: shellEnv, cwd: root, loginShell: true,
      loginPathRetryMs: 0,
      loginPathResolver: async () => { loginLookupCalls += 1; return '' },
    })
    await retryingLogin.discoveryPath()
    await retryingLogin.discoveryPath()
    check('failed login shell lookup retries after its cooldown', loginLookupCalls === 3, loginLookupCalls)
    const noLoginDetection = new AcpDetection({
      catalog: loginCatalog, env: shellEnv, cwd: root, loginShell: false, timeoutMs: 1200,
    })
    check('loginShell=false keeps only the injected PATH', (await noLoginDetection.discover()).agents.length === 0)
    const customOk = await loginDetection.verifyCommand(loginAgentName, ['acp'])
    check('verifyCommand accepts a live custom ACP command', customOk.ok === true && customOk.resolvedPath === loginAgentPath && customOk.version === '9.9.9-test', customOk)
    const customMissing = await loginDetection.verifyCommand('definitely-not-a-command', [])
    check('verifyCommand reports not-found for a missing command', customMissing.ok === false && customMissing.reason === 'not-found', customMissing)
    const customBad = await loginDetection.verifyCommand(invalidAgent.name, [])
    check('verifyCommand reports handshake-failed for an invalid ACP agent', customBad.ok === false && customBad.reason === 'handshake-failed', customBad)
  }

  if (agent) {
    const definition = acpAgentDefinition(agent)
    check('acpAgentDefinition builds an acp definition with the resolved path', definition.type === 'acp' && definition.id === 'fake-acp' && definition.acp.command === fakeAgent.command && definition.acp.args[0] === 'acp', definition)
    check('acpAgentDefinition keeps metadata', definition.acp.authHint === 'fake login' && definition.acp.permissionArgs.full[0] === '--yolo' && definition.models[0].id === 'fake-model')

    const dataDir = join(root, 'data')
    const manager = new DefinitionsManager({ dataDir, firstBoot: true, log: () => {} })
    await manager.init()
    const before = await manager.snapshot()
    check('definitions manager starts with DSH builtins only', before.integrity.paused === false && before.raw.length === 3 && before.raw.every(item => item.type === 'dsh'), before.raw.map(item => item.id))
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
    check('imported definition masked copy is returned', imported.definition.acp && imported.definition.acp.command === fakeAgent.command)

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
