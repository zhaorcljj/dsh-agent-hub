/**
 * Data-directory path safety acceptance test.
 *
 * Windows rules are evaluated with path.win32 so the regression from
 * win32 protected roots rejecting the default ~/.dsh/data/agent-hub can be
 * tested on Linux as well as on Windows.
 *
 * Run: node scripts/config-acceptance.mjs
 */
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { isDangerousResolved, resolveConfig, windowsProtectedRoots } from '../lib/config.js'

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

const win = { platform: 'win32', homedir: 'C:\\Users\\tester', env: {} }
const winDshHome = { ...win, env: { DSH_HOME: 'D:\\cache\\dsh' } }
const posix = { platform: 'linux', homedir: '/home/tester', env: {} }

// ---- Windows path rules ----
check('Windows default ~/.dsh/data/agent-hub is allowed',
  !isDangerousResolved('C:\\Users\\tester\\.dsh\\data\\agent-hub', win))
check('Windows homedir children (AppData) are allowed',
  !isDangerousResolved('C:\\Users\\tester\\AppData\\Local\\agent-hub', win))
check('Windows homedir path is case-insensitive',
  !isDangerousResolved('c:\\users\\TESTER\\.dsh\\data\\agent-hub', win))
check('Windows path outside C:\\Users is allowed',
  !isDangerousResolved('D:\\agent-hub-data', win))
check('Windows homedir parent C:\\Users is rejected',
  isDangerousResolved('C:\\Users', win))
check('Windows homedir itself is rejected',
  isDangerousResolved('C:\\Users\\tester', win))
check('Windows drive root is rejected',
  isDangerousResolved('C:\\', win))
check('Windows default DSH_HOME (~/.dsh) is rejected',
  isDangerousResolved('C:\\Users\\tester\\.dsh', win))
check('Windows system roots are rejected',
  ['C:\\Windows\\Temp', 'C:\\Program Files\\agent-hub', 'C:\\ProgramData\\agent-hub']
    .every(target => isDangerousResolved(target, win)))
check('Windows protected roots do not include C:\\Users',
  !windowsProtectedRoots({}).includes('c:\\users'))
check('Windows protected roots include system roots',
  windowsProtectedRoots({}).includes('c:\\windows'))
check('Windows protected roots honor environment SystemRoot',
  windowsProtectedRoots({ SystemRoot: 'D:\\Win' }).includes('d:\\win'))
check('Windows explicit DSH_HOME and its ancestors are rejected',
  ['D:\\cache\\dsh', 'D:\\cache', 'D:\\'].every(target => isDangerousResolved(target, winDshHome)))
check('Windows descendant of explicit DSH_HOME is allowed',
  !isDangerousResolved('D:\\cache\\dsh\\data\\agent-hub', winDshHome))
check('Windows DSH_HOME check is case-insensitive',
  isDangerousResolved('d:\\CACHE\\dsh', winDshHome))

// ---- POSIX baseline ----
check('POSIX default ~/.dsh/data/agent-hub is allowed',
  !isDangerousResolved('/home/tester/.dsh/data/agent-hub', posix))
check('POSIX homedir and ancestors are rejected',
  ['/', '/home', '/home/tester'].every(target => isDangerousResolved(target, posix)))
check('POSIX system subdirectories are rejected',
  isDangerousResolved('/etc/agent-hub', posix))
check('POSIX DSH_HOME and its ancestors are rejected',
  ['/data/dsh', '/data'].every(target => isDangerousResolved(target, { ...posix, env: { DSH_HOME: '/data/dsh' } })))
check('POSIX descendant of DSH_HOME is allowed',
  !isDangerousResolved('/data/dsh/data/agent-hub', { ...posix, env: { DSH_HOME: '/data/dsh' } }))

// ---- resolveConfig on the running platform ----
const temp = await mkdtemp(path.join(tmpdir(), 'agent-hub-config-'))
try {
  const resolved = resolveConfig({}, { dataDir: temp })
  check('resolveConfig accepts an explicit allowed temp dataDir', resolved.dataDir === path.resolve(temp), resolved.dataDir)
} finally {
  await rm(temp, { recursive: true, force: true })
}

let rootMessage = ''
try { resolveConfig({}, { dataDir: path.parse(process.cwd()).root }) } catch (error) { rootMessage = error?.message ?? '' }
check('resolveConfig rejects the filesystem root', /protected or dangerous/.test(rootMessage), rootMessage)

if (process.platform !== 'win32') {
  const base = await mkdtemp(path.join(tmpdir(), 'agent-hub-config-link-'))
  try {
    const target = path.join(base, 'target')
    const link = path.join(base, 'link')
    await mkdir(target)
    await symlink(target, link)
    let message = ''
    try { resolveConfig({}, { dataDir: link }) } catch (error) { message = error?.message ?? '' }
    check('resolveConfig rejects a dataDir that is itself a symlink', /protected or dangerous/.test(message), message)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

console.log(`Config path safety acceptance: passed=${passed} failed=${failed}`)
if (failed > 0) {
  for (const failure of failures) {
    console.log(` - ${failure.name} :: ${typeof failure.info === 'string' ? failure.info : JSON.stringify(failure.info)}`)
  }
  process.exit(1)
}
