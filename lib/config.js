/** Plugin configuration: the six v1 fields, all taking effect after restart. */
import path from 'node:path'
import os from 'node:os'
import { lstatSync, realpathSync } from 'node:fs'

export const CONFIG_DEFAULTS = Object.freeze({
  lockScope: 'workspace',
  turnTimeoutMs: 600000,
  approvalTimeoutMs: 300000,
  handoffMaxBytes: 8192,
  reconcileIntervalMs: 15000,
})

const MAX_TIMEOUT = 2147483647

function issue(message) {
  return { message }
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_TIMEOUT
}

const PROTECTED_DIRS = new Set([
  '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/media', '/mnt', '/opt',
  '/proc', '/root', '/run', '/sbin', '/srv', '/sys', '/usr', '/var', '/tmp',
])

// System directories whose subdirectories must never be used as a data root.
// User-owned subtrees under /home, /root, /var, /opt, /srv, /media or /mnt stay allowed.
const RESTRICTED_SUBDIRS = [
  '/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/run', '/sbin', '/sys', '/usr',
]

// Shared writable roots: a dataDir below them must already exist and pass the
// ownership/permission check.
const SHARED_WRITABLE_ROOTS = ['/tmp', '/var/tmp', '/dev/shm']

function hasParentSegment(value) {
  return value.split(/[\\/]+/).some(segment => segment === '..')
}

function comparePath(value, platform, pathApi) {
  const resolved = pathApi.resolve(value)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Windows system roots whose subtrees must never be used as a data root.
 * Do not include the parent of homedir (normally C:\\Users): that would reject
 * the default ~/.dsh/data/agent-hub under the user's own home. The homedir
 * ancestor check in isDangerousResolved already rejects C:\\Users itself.
 */
export function windowsProtectedRoots(env = process.env) {
  const candidates = [
    env.SystemRoot,
    env.WINDIR,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.ProgramData,
    'C:\\Windows',
    'C:\\Windows\\Temp',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
    env.PUBLIC,
    'C:\\Users\\Public',
  ]
  const roots = []
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    try {
      const resolved = path.win32.resolve(candidate).toLowerCase()
      if (!roots.includes(resolved)) roots.push(resolved)
    } catch {}
  }
  return roots
}

export function isDangerousResolved(resolved, options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const homedirRaw = options.homedir ?? os.homedir()
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const target = comparePath(resolved, platform, pathApi)
  if (platform === 'win32') {
    const root = comparePath(pathApi.parse(pathApi.resolve(resolved)).root, platform, pathApi)
    if (target === root) return true
    const homedir = comparePath(homedirRaw, platform, pathApi)
    if (target === homedir) return true
    if (homedir.startsWith(`${target}${pathApi.sep}`)) return true
    const envHome = env.DSH_HOME && env.DSH_HOME.length > 0
      ? env.DSH_HOME
      : pathApi.join(homedirRaw, '.dsh')
    const dshHome = comparePath(envHome, platform, pathApi)
    if (target === dshHome) return true
    if (dshHome.startsWith(`${target}${pathApi.sep}`)) return true
    for (const dir of windowsProtectedRoots(env)) {
      if (target === dir || target.startsWith(`${dir}${pathApi.sep}`)) return true
    }
    return false
  }
  if (target === pathApi.parse(pathApi.resolve(resolved)).root) return true
  const homedir = pathApi.resolve(homedirRaw)
  if (target === homedir) return true
  if (homedir.startsWith(`${target}${pathApi.sep}`)) return true
  if (PROTECTED_DIRS.has(target)) return true
  const envHome = env.DSH_HOME && env.DSH_HOME.length > 0
    ? env.DSH_HOME
    : pathApi.join(homedirRaw, '.dsh')
  const dshHome = pathApi.resolve(envHome)
  if (target === dshHome) return true
  if (dshHome.startsWith(`${target}${pathApi.sep}`)) return true
  for (const dir of RESTRICTED_SUBDIRS) {
    if (target === dir || target.startsWith(`${dir}${pathApi.sep}`)) return true
  }
  return false
}

/** Resolve the real path of an existing path or its nearest existing ancestor. */
function realPathForCheck(resolved) {
  let current = resolved
  const suffix = []
  for (let i = 0; i < 1024; i++) {
    try {
      const real = realpathSync(current)
      return suffix.length > 0 ? path.resolve(real, ...suffix.reverse()) : real
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      const parent = path.dirname(current)
      if (parent === current) return resolved
      suffix.push(path.basename(current))
      current = parent
    }
  }
  return resolved
}

/**
 * Reject protected/dangerous data directories by both lexical and real path.
 * A dataDir that is itself a symbolic link is rejected; a parent symlink is
 * allowed only when the resolved target is not protected.
 */
function isDangerousDataDir(resolved) {
  if (isDangerousResolved(resolved)) return true
  let info
  try {
    info = lstatSync(resolved)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
  }
  if (info?.isSymbolicLink()) return true
  const real = realPathForCheck(resolved)
  return isDangerousResolved(real)
}

function currentEuid() {
  return typeof process.geteuid === 'function' ? process.geteuid() : null
}

function isWithinSharedWritableRoot(resolved) {
  return SHARED_WRITABLE_ROOTS.some(root => resolved === root || resolved.startsWith(`${root}${path.sep}`))
}

/**
 * Ownership/permission check for the data directory.
 * Returns a short reason when unsafe, or null when acceptable.
 */
export function dataDirSecurityProblem(resolved, options = {}) {
  const euid = currentEuid()
  if (euid === null) return null
  let info
  try {
    info = lstatSync(resolved)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    if (options.requireExists) return 'does not exist'
    if (isWithinSharedWritableRoot(resolved)) return 'must not be created under a shared writable directory'
    return null
  }
  if (info.isSymbolicLink()) return 'must not be a symbolic link'
  if (!info.isDirectory()) return 'must be a directory'
  if (typeof info.uid === 'number' && info.uid !== euid) return 'must be owned by the current user'
  if ((info.mode & 0o022) !== 0) return 'must not be group/other writable'
  return null
}

/**
 * Validate the raw loader config and return the normalized value.
 * Unknown keys are tolerated and dropped so host-side additions never break startup;
 * declared keys are strictly type/range checked and fail closed.
 */
export function validateRawConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return { issues: [issue('config must be an object')] }
  const issues = []
  const value = {}

  if (raw.dataDir !== undefined && raw.dataDir !== null) {
    if (typeof raw.dataDir !== 'string' || raw.dataDir.trim().length === 0 || raw.dataDir.length > 4096) {
      issues.push(issue('dataDir must be a non-empty string of at most 4096 characters'))
    } else if (hasParentSegment(raw.dataDir)) {
      issues.push(issue("dataDir must not contain '..' path segments"))
    } else {
      value.dataDir = raw.dataDir
    }
  }

  if (raw.lockScope !== undefined && raw.lockScope !== null) {
    if (raw.lockScope !== 'workspace' && raw.lockScope !== 'room') {
      issues.push(issue("lockScope must be 'workspace' or 'room'"))
    } else {
      value.lockScope = raw.lockScope
    }
  } else {
    value.lockScope = CONFIG_DEFAULTS.lockScope
  }

  for (const key of ['turnTimeoutMs', 'approvalTimeoutMs']) {
    if (raw[key] !== undefined && raw[key] !== null) {
      if (!isPositiveInt(raw[key])) issues.push(issue(`${key} must be a positive integer`))
      else value[key] = raw[key]
    } else {
      value[key] = CONFIG_DEFAULTS[key]
    }
  }

  if (raw.reconcileIntervalMs !== undefined && raw.reconcileIntervalMs !== null) {
    if (!isPositiveInt(raw.reconcileIntervalMs) || raw.reconcileIntervalMs < 1000) {
      issues.push(issue('reconcileIntervalMs must be an integer between 1000 and 2147483647'))
    } else {
      value.reconcileIntervalMs = raw.reconcileIntervalMs
    }
  } else {
    value.reconcileIntervalMs = CONFIG_DEFAULTS.reconcileIntervalMs
  }

  if (raw.handoffMaxBytes !== undefined && raw.handoffMaxBytes !== null) {
    if (!isPositiveInt(raw.handoffMaxBytes) || raw.handoffMaxBytes > 1048576) {
      issues.push(issue('handoffMaxBytes must be an integer between 1 and 1048576'))
    } else {
      value.handoffMaxBytes = raw.handoffMaxBytes
    }
  } else {
    value.handoffMaxBytes = CONFIG_DEFAULTS.handoffMaxBytes
  }

  if (issues.length > 0) return { issues }
  return { value }
}

/** Standard Schema v1 object consumed by the DSH cordis loader. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-plugin-agent-hub',
    validate(input) {
      const result = validateRawConfig(input)
      if ('issues' in result) return { issues: result.issues }
      return { value: result.value }
    },
  },
}

/** Resolve the effective data directory: explicit config first, else dshPath (when provided), else $DSH_HOME / ~/.dsh. */
export function resolveDataDir(ctx, config) {
  if (config?.dataDir !== undefined) return path.resolve(config.dataDir)
  try {
    const dshPath = ctx?.get?.('dshPath')
    if (typeof dshPath === 'function') {
      const resolved = dshPath('data', 'agent-hub')
      if (typeof resolved === 'string' && resolved.length > 0) return path.resolve(resolved)
    }
  } catch {
    // fall through to the environment-based default
  }
  const envHome = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(path.resolve(envHome), 'data', 'agent-hub')
}

/** Effective config with dataDir resolved; only these fields are exposed to the plugin. */
export function resolveConfig(ctx, raw) {
  const validated = validateRawConfig(raw)
  if ('issues' in validated) {
    const message = validated.issues.map(item => item.message).join('; ')
    throw new Error(`agent-hub: invalid config: ${message}`)
  }
  const value = validated.value
  const dataDir = resolveDataDir(ctx, value)
  let dangerous
  try {
    dangerous = isDangerousDataDir(dataDir)
  } catch (error) {
    try {
      ctx?.logger?.warn?.('agent-hub: refusing an unvalidated dataDir location')
    } catch {
      // warning delivery must not mask the configuration error
    }
    throw new Error(`agent-hub: invalid config: dataDir could not be validated (${error?.code ?? 'error'})`)
  }
  if (dangerous) {
    try {
      ctx?.logger?.warn?.('agent-hub: refusing a protected or dangerous dataDir location')
    } catch {
      // warning delivery must not mask the configuration error
    }
    throw new Error('agent-hub: invalid config: dataDir must not point to a protected or dangerous location')
  }
  const securityProblem = dataDirSecurityProblem(dataDir)
  if (securityProblem) {
    try {
      ctx?.logger?.warn?.(`agent-hub: refusing an unsafe dataDir location (${securityProblem})`)
    } catch {
      // warning delivery must not mask the configuration error
    }
    throw new Error(`agent-hub: invalid config: dataDir ${securityProblem}`)
  }
  return {
    dataDir,
    lockScope: value.lockScope,
    turnTimeoutMs: value.turnTimeoutMs,
    approvalTimeoutMs: value.approvalTimeoutMs,
    handoffMaxBytes: value.handoffMaxBytes,
    reconcileIntervalMs: value.reconcileIntervalMs,
  }
}
