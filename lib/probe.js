/** ACP definition probe: executable/version availability only, never a login test. */
import { spawn } from 'node:child_process'
import { access, constants, stat } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { HubError, ErrorCodes } from './errors.js'
import { nowIso } from './util.js'
import { readProcStat, signalVerifiedProcessGroup } from './proc.js'
import { isWindowsExplicitPath, resolveWindowsExecutable, resolveWindowsSpawn, windowsEnvValue } from './win32.js'

// Windows `.cmd`/PowerShell shims (qoder-cn) can take several seconds to cold-start;
// --version probes still bound the wait, but 4s was too tight for those shims.
const PROBE_TIMEOUT_MS = 15000
const PROBE_KILL_GRACE_MS = 1000
const MAX_OUTPUT_BYTES = 32 * 1024
const MIN_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG']

/** Minimal environment: path/user locale only, never model credentials or tokens. */
export function probeEnvironment(baseEnv = process.env) {
  if (process.platform === 'win32') {
    const env = {}
    const systemRoot = windowsEnvValue(baseEnv, 'SystemRoot') ?? windowsEnvValue(baseEnv, 'WINDIR') ?? 'C:\\Windows'
    const userProfile = windowsEnvValue(baseEnv, 'USERPROFILE') ?? os.homedir()
    env.PATH = windowsEnvValue(baseEnv, 'PATH') || `${systemRoot}\\System32;${systemRoot}`
    env.PATHEXT = windowsEnvValue(baseEnv, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD'
    env.SystemRoot = systemRoot
    env.WINDIR = systemRoot
    env.ComSpec = windowsEnvValue(baseEnv, 'ComSpec') || path.win32.join(systemRoot, 'System32', 'cmd.exe')
    env.TEMP = windowsEnvValue(baseEnv, 'TEMP') || os.tmpdir()
    env.TMP = windowsEnvValue(baseEnv, 'TMP') || env.TEMP
    env.USERPROFILE = userProfile
    env.HOME = windowsEnvValue(baseEnv, 'HOME') || userProfile
    env.APPDATA = windowsEnvValue(baseEnv, 'APPDATA') || path.win32.join(userProfile, 'AppData', 'Roaming')
    env.LOCALAPPDATA = windowsEnvValue(baseEnv, 'LOCALAPPDATA') || path.win32.join(userProfile, 'AppData', 'Local')
    for (const key of [
      'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'HOMEDRIVE', 'HOMEPATH',
      'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USER', 'LANG', 'SystemDrive',
    ]) {
      const value = windowsEnvValue(baseEnv, key)
      if (typeof value === 'string' && value.length > 0) env[key] = value
    }
    return env
  }
  const env = {}
  for (const key of MIN_ENV_KEYS) {
    const value = baseEnv[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  if (env.PATH === undefined) env.PATH = '/usr/local/bin:/usr/bin:/bin'
  if (env.HOME === undefined) env.HOME = os.homedir()
  return env
}

async function existsFile(file) {
  try {
    const info = await stat(file)
    return info.isFile()
  } catch {
    return false
  }
}

async function executable(file) {
  try {
    await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Resolve a command against PATH (or directly when it contains a slash). */
export async function resolveExecutable(command, envPath) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined
  if (command.includes('/')) {
    const resolved = path.resolve(command)
    if (!(await existsFile(resolved))) return undefined
    if (!(await executable(resolved))) return undefined
    return resolved
  }
  const dirs = (envPath ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, command)
    if ((await existsFile(candidate)) && (await executable(candidate))) return candidate
  }
  return undefined
}

function extractVersion(output) {
  if (typeof output !== 'string' || output.length === 0) return undefined
  const match = output.match(/\bv?\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?\b/)
  if (!match) return undefined
  const value = match[0]
  return value.length <= 40 ? value : value.slice(0, 40)
}

function createOutput() {
  return { decoder: new StringDecoder('utf8'), text: '', bytes: 0 }
}

function capOutput(current, chunk) {
  if (current.bytes >= MAX_OUTPUT_BYTES) return current
  const remaining = MAX_OUTPUT_BYTES - current.bytes
  const piece = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
  const text = current.decoder.write(piece)
  return { decoder: current.decoder, text: current.text + text, bytes: current.bytes + piece.length }
}

function finishOutput(current) {
  return current.text + current.decoder.end()
}

/**
 * Probe one ACP definition. Never returns raw stderr; diagnostics go to the local log file.
 * @param {object} definition - normalized definition
 * @param {{ log?: { writeDiagnostic: Function }, logFileName: string }}
 */
export async function probeDefinition(definition, { log, logFileName }) {
  const acp = definition?.acp
  const command = typeof acp?.command === 'string' ? acp.command.trim() : ''
  if (definition?.type !== 'acp' || command.length === 0) {
    throw new HubError(ErrorCodes.PROBE_UNSUPPORTED, 'definition is not probeable (ACP command missing)', 400)
  }
  const env = probeEnvironment()
  const checkedAt = nowIso()
  const startedAt = Date.now()
  const base = { command, checkedAt }
  const writeDiagnostic = text => {
    try {
      const pending = log?.writeDiagnostic?.(logFileName, text)
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    } catch { /* diagnostics must not affect probing */ }
  }
  const finish = async (result, diagnostic) => {
    if (log && logFileName) {
      await log.writeDiagnostic(logFileName, diagnostic).catch(() => {})
    }
    return { ...base, durationMs: Date.now() - startedAt, ...result }
  }

  const resolvedPath = process.platform === 'win32'
    ? await resolveWindowsExecutable(command, env, process.cwd())
    : await resolveExecutable(command, env.PATH)
  if (resolvedPath === undefined) {
    if (process.platform === 'win32' ? isWindowsExplicitPath(command) : command.includes('/')) {
      const direct = path.resolve(command)
      if ((await existsFile(direct)) && !(await executable(direct))) {
        return finish(
          { status: 'not-executable', resolvedPath: direct, error: 'command is not executable' },
          `probe ${definition.id}\ncommand: ${command}\nresolvedPath: ${direct}\nstatus: not-executable\n`,
        )
      }
    }
    return finish(
      { status: 'missing', error: 'command not found in PATH' },
      `probe ${definition.id}\ncommand: ${command}\nstatus: missing\npath: ${env.PATH ?? ''}\n`,
    )
  }

  let spawnPlan
  try {
    spawnPlan = process.platform === 'win32'
      ? await resolveWindowsSpawn(resolvedPath, ['--version'], { env, cwd: process.cwd() })
      : { file: resolvedPath, args: ['--version'], options: {} }
  } catch {
    spawnPlan = { file: resolvedPath, args: ['--version'], options: {} }
  }
  return await new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let killTimer = null
    let cleanupPromise = null
    let stdout = createOutput()
    let stderr = createOutput()
    let child
    try {
      child = spawn(spawnPlan.file, spawnPlan.args, {
        env,
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...spawnPlan.options,
      })
    } catch (error) {
      const status = error?.code === 'ENOENT' ? 'missing' : error?.code === 'EACCES' ? 'not-executable' : 'error'
      resolve(finish({ status, resolvedPath, error: `spawn failed (${error?.code ?? 'error'})` }, `probe ${definition.id}\nspawn failed: ${error?.code}\n`))
      return
    }
    const statPromise = child.pid
      ? readProcStat(child.pid).then(value => value?.starttime ?? null).catch(() => null)
      : Promise.resolve(null)
    // Reap anything left in the detached process group once the leader exits.
    // Starttime+pgrp filtering prevents killing a reused process group.
    const cleanupGroup = () => {
      if (cleanupPromise) return cleanupPromise
      cleanupPromise = (async () => {
        const starttime = await statPromise
        if (!child.pid || !starttime) return
        try {
          const result = await signalVerifiedProcessGroup(child.pid, 'SIGKILL', {
            expectedStarttime: starttime,
            minStarttime: starttime,
          })
          if (result.state === 'unverified') {
            writeDiagnostic(`probe ${definition.id}\nprocess-group cleanup skipped: identity could not be verified\n`)
          }
        } catch (error) {
          writeDiagnostic(`probe ${definition.id}\nprocess-group cleanup failed: ${error?.code ?? 'error'}\n`)
        }
      })().catch(() => {})
      return cleanupPromise
    }
    const done = async (result, extra = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve(await finish(
        { ...result, resolvedPath },
        `probe ${definition.id}\ncommand: ${command}\nresolvedPath: ${resolvedPath}\nstatus: ${result.status}\n` +
          `${result.error ? `error: ${result.error}\n` : ''}${extra}stdout:\n${finishOutput(stdout)}\nstderr:\n${finishOutput(stderr)}\n`,
      ))
    }
    const timer = setTimeout(() => {
      timedOut = true
      void (async () => {
        const starttime = await statPromise
        if (settled) return
        const signaled = await signalVerifiedProcessGroup(child.pid, 'SIGKILL', starttime
          ? { expectedStarttime: starttime, minStarttime: starttime }
          : { minStarttime: '' })
        if (settled) return
        if (signaled.state !== 'signalled') {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }
        // Wait for the child's close so the leader is reaped; if a broken CLI
        // keeps the pipes open, fall back after a bounded wait.
        killTimer = setTimeout(() => {
          void cleanupGroup().catch(() => {}).then(() => done({
            status: 'timeout',
            error: `probe timed out after ${PROBE_TIMEOUT_MS}ms`,
          }))
        }, PROBE_KILL_GRACE_MS)
        killTimer.unref?.()
      })().catch(() => {
        if (settled) return
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            void cleanupGroup().catch(() => {}).then(() => done({
              status: 'timeout',
              error: `probe timed out after ${PROBE_TIMEOUT_MS}ms`,
            }))
          }, PROBE_KILL_GRACE_MS)
          killTimer.unref?.()
        }
      })
    }, PROBE_TIMEOUT_MS)
    timer.unref?.()

    child.stdout?.on('data', chunk => { stdout = capOutput(stdout, chunk) })
    child.stderr?.on('data', chunk => { stderr = capOutput(stderr, chunk) })
    child.on('exit', () => { void cleanupGroup() })
    child.on('error', (error) => {
      const status = error?.code === 'ENOENT' ? 'missing' : error?.code === 'EACCES' ? 'not-executable' : 'error'
      done({ status, error: `spawn failed (${error?.code ?? 'error'})` }, `spawn error: ${error?.code}\n`)
    })
    child.on('close', (code, signal) => {
      void cleanupGroup().catch(() => {}).then(() => {
        if (settled) return
        if (timedOut) {
          void done({ status: 'timeout', error: `probe timed out after ${PROBE_TIMEOUT_MS}ms` })
          return
        }
        const output = `${finishOutput(stdout)}\n${finishOutput(stderr)}`
        const version = extractVersion(output)
        let result
        if (code === 0) {
          result = { status: 'available' }
          if (version !== undefined) result.version = version
          if (typeof acp.authHint === 'string' && acp.authHint.length > 0) result.authHint = acp.authHint
        } else {
          result = {
            status: 'error',
            error: signal ? `command ended by signal ${signal}` : `command exited with code ${code}`,
          }
        }
        void done(result, `exit code: ${code}\nsignal: ${signal}\n`)
      })
    })
  })
}

/** Single-flight per definition plus a small global concurrency cap. */
export class ProbeManager {
  constructor({ log, maxConcurrent = 4 }) {
    this.log = log
    this.inFlight = new Set()
    this.maxConcurrent = maxConcurrent
  }

  async probe(definition) {
    if (this.inFlight.has(definition.id)) {
      throw new HubError(ErrorCodes.PROBE_RATE_LIMITED, 'a probe for this definition is already running', 429)
    }
    if (this.inFlight.size >= this.maxConcurrent) {
      throw new HubError(ErrorCodes.PROBE_RATE_LIMITED, 'probe concurrency limit reached', 429)
    }
    this.inFlight.add(definition.id)
    try {
      return await probeDefinition(definition, { log: this.log, logFileName: `probe-${definition.id}.log` })
    } finally {
      this.inFlight.delete(definition.id)
    }
  }
}
