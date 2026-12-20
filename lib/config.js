/** Plugin configuration: the five v1 fields, all taking effect after restart. */
import path from 'node:path'
import os from 'node:os'

export const CONFIG_DEFAULTS = Object.freeze({
  lockScope: 'workspace',
  turnTimeoutMs: 600000,
  approvalTimeoutMs: 300000,
  handoffMaxBytes: 8192,
})

const KNOWN_KEYS = ['dataDir', 'lockScope', 'turnTimeoutMs', 'approvalTimeoutMs', 'handoffMaxBytes']
const MAX_TIMEOUT = 2147483647

function issue(message) {
  return { message }
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_TIMEOUT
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

/** Resolve the effective data directory: explicit config first, else dshPath, else ~/.dsh. */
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
  return {
    dataDir: resolveDataDir(ctx, value),
    lockScope: value.lockScope,
    turnTimeoutMs: value.turnTimeoutMs,
    approvalTimeoutMs: value.approvalTimeoutMs,
    handoffMaxBytes: value.handoffMaxBytes,
    // Fixed values that are not exposed as configuration.
    acpHandshakeTimeoutMs: 15000,
    historyWindowDefault: 30,
  }
}

export { KNOWN_KEYS }
