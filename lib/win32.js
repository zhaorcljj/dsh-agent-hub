/** Windows helpers: process inspection, tree kill, executable lookup and cmd.exe quoting. */
import { execFile, spawnSync } from 'node:child_process'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const PROC_ENUM_FAILED = 'PROC_ENUM_FAILED'
const POWERSHELL_TIMEOUT_MS = 10000
const POWERSHELL_MAX_BUFFER = 16 * 1024 * 1024
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

/** Read an environment variable case-insensitively (Windows env names are case-insensitive). */
export function windowsEnvValue(env, name) {
  if (!env || typeof env !== 'object') return undefined
  if (typeof env[name] === 'string') return env[name]
  const lower = String(name).toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && typeof env[key] === 'string') return env[key]
  }
  return undefined
}

function systemRoot(env = process.env) {
  return windowsEnvValue(env, 'SystemRoot') ?? windowsEnvValue(env, 'WINDIR') ?? 'C:\\Windows'
}

function powershellPath() {
  return path.win32.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function taskkillPath() {
  return path.win32.join(systemRoot(), 'System32', 'taskkill.exe')
}

async function runPowerShell(script) {
  let stdout
  try {
    const result = await execFileAsync(powershellPath(), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ], {
      windowsHide: true,
      timeout: POWERSHELL_TIMEOUT_MS,
      maxBuffer: POWERSHELL_MAX_BUFFER,
      encoding: 'utf8',
    })
    stdout = result.stdout
  } catch (error) {
    const failure = new Error(`PowerShell 进程查询失败（${error?.code ?? error?.message ?? 'error'}）`)
    failure.code = PROC_ENUM_FAILED
    failure.cause = error
    throw failure
  }
  return stdout
}

function processQueryScript(filter) {
  const source = filter
    ? `Get-CimInstance Win32_Process -Filter "${filter}"`
    : 'Get-CimInstance Win32_Process'
  return [
    "$ErrorActionPreference = 'Stop'",
    `${source} | ForEach-Object {`,
    '  $ft = 0',
    '  if ($_.CreationDate -ne $null) { $ft = ([DateTime]$_.CreationDate).ToFileTimeUtc() }',
    '  Write-Output ("{0}|{1}|{2}" -f [int64]$_.ProcessId, [int64]$_.ParentProcessId, [int64]$ft)',
    '}',
  ].join('\n')
}

/** Parse `pid|ppid|filetime` lines printed by the PowerShell query. */
export function parseWin32ProcessRows(stdout) {
  const rows = []
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^(\d+)\|(\d+)\|(\d+)$/.exec(line)
    if (!match) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), starttime: match[3] })
  }
  return rows
}

function parseStarttimeBigInt(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  try { return BigInt(value) } catch { return null }
}

async function queryWindowsProcesses(filter) {
  const stdout = await runPowerShell(processQueryScript(filter))
  const rows = parseWin32ProcessRows(stdout)
  if (rows.length === 0 && !filter) {
    const failure = new Error('PowerShell 未返回任何 Windows 进程')
    failure.code = PROC_ENUM_FAILED
    throw failure
  }
  return rows
}

function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Read a Windows process by working set pid. The starttime is the absolute
 * Windows FILETIME (decimal string), which stays meaningful across reboots.
 * @returns {Promise<{ state: string, pgrp: string, starttime: string } | null>}
 */
export async function readWindowsProcessStat(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null
  if (!processExists(pid)) return null
  const rows = await queryWindowsProcesses(`ProcessId=${pid}`)
  const row = rows.find(item => item.pid === pid)
  if (!row || row.starttime === '0') return null
  return { state: 'R', pgrp: String(pid), starttime: row.starttime }
}

/** List all live Windows processes with parent pid and absolute creation time. */
export async function listWindowsProcesses() {
  return await queryWindowsProcesses(undefined)
}

/**
 * Pure tree selection over a process snapshot. The tree root is pgrp itself;
 * descendants are found through ParentProcessId links. When `minStarttime` is
 * supplied it is treated as the exact recorded root starttime: a root whose
 * starttime differs is a reused PID and the whole tree is rejected. Starttimes
 * on descendants are checked as a floor (same as the Linux `/proc` scan).
 */
export function findWindowsTreeMembers(rows, pgrp, { minStarttime, exclude } = {}) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return []
  const list = Array.isArray(rows) ? rows : []
  const byPid = new Map()
  const children = new Map()
  for (const row of list) {
    if (!row || !Number.isInteger(row.pid)) continue
    byPid.set(row.pid, row)
    if (!children.has(row.ppid)) children.set(row.ppid, [])
    children.get(row.ppid).push(row.pid)
  }
  const minProvided = minStarttime !== undefined && minStarttime !== null
  const min = minProvided ? parseStarttimeBigInt(minStarttime) : null
  if (minProvided && min === null) return []
  if (minProvided) {
    const root = byPid.get(pgrp)
    if (root && parseStarttimeBigInt(root.starttime) !== min) return []
  }
  const excluded = exclude instanceof Set ? exclude : new Set(exclude ?? [])
  const members = []
  const seen = new Set()
  const stack = [pgrp]
  while (stack.length > 0) {
    const pid = stack.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    const row = byPid.get(pid)
    if (row && !excluded.has(pid)) {
      if (!minProvided) {
        members.push(pid)
      } else {
        const starttime = parseStarttimeBigInt(row.starttime)
        if (starttime !== null && starttime >= min) members.push(pid)
      }
    }
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  members.sort((a, b) => a - b)
  return members
}

/** Enumerate the process tree rooted at pgrp. Throws PROC_ENUM_FAILED on query failure. */
export async function findWindowsProcessTreeMembers(pgrp, { minStarttime, exclude } = {}) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return []
  const rows = await listWindowsProcesses()
  return findWindowsTreeMembers(rows, pgrp, { minStarttime, exclude })
}

/**
 * Terminate a Windows process tree. Returns true when taskkill reports success.
 * The caller is responsible for verifying the tree identity before calling.
 */
export function signalWindowsProcessTree(pgrp) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return false
  try {
    const result = spawnSync(taskkillPath(), ['/PID', String(pgrp), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 10000,
    })
    return result.status === 0
  } catch {
    return false
  }
}

let bootIdPromise = null

/** Windows boot identity: the OS boot time as an absolute FILETIME, cached per process. */
export function readWindowsBootId() {
  if (!bootIdPromise) {
    bootIdPromise = (async () => {
      try {
        const stdout = await runPowerShell("$ErrorActionPreference = 'Stop'; (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToFileTimeUtc()")
        const line = String(stdout).trim().split(/\r?\n/).pop()?.trim() ?? ''
        return /^\d+$/.test(line) ? `win32-boot:${line}` : null
      } catch {
        bootIdPromise = null
        return null
      }
    })()
  }
  return bootIdPromise
}

export function isWindowsExplicitPath(command) {
  return typeof command === 'string' && (/[\\/]/.test(command) || /^[A-Za-z]:/.test(command))
}

function windowsExecutableExtensions(env) {
  const raw = windowsEnvValue(env, 'PATHEXT') ?? DEFAULT_PATHEXT
  const seen = new Set()
  const list = []
  for (const part of raw.split(';')) {
    const ext = part.trim().toLowerCase()
    if (!ext.startsWith('.')) continue
    if (seen.has(ext)) continue
    seen.add(ext)
    list.push(ext)
  }
  return list.length > 0 ? list : DEFAULT_PATHEXT.split(';').map(ext => ext.toLowerCase())
}

async function existsFile(file) {
  try {
    const info = await stat(file)
    return info.isFile()
  } catch {
    return false
  }
}

/**
 * Resolve a command the way Windows shells do. A bare name with no PATHEXT
 * extension first matches PATHEXT candidates, so npm's extensionless POSIX
 * sh shim is never chosen over the .cmd shim next to it. Names that already
 * carry a PATHEXT extension match exactly; other dotted names try PATHEXT
 * candidates first and only then fall back to the exact file. An explicit
 * path tries PATHEXT candidates first and then falls back to the exact file.
 * Returns an absolute existing file path, or undefined.
 */
export async function resolveWindowsExecutable(command, env = process.env, cwd = process.cwd()) {
  if (typeof command !== 'string') return undefined
  command = command.trim()
  if (command.length >= 2 && command.startsWith('"') && command.endsWith('"')) {
    command = command.slice(1, -1)
  }
  if (command.length === 0) return undefined
  const extensions = windowsExecutableExtensions(env)
  const base = cwd ? path.resolve(cwd) : process.cwd()
  const tryFile = async candidate => {
    if (!(await existsFile(candidate))) return undefined
    return path.resolve(candidate)
  }
  const hasPathextExtension = value => {
    const lower = value.toLowerCase()
    return extensions.some(ext => lower.endsWith(ext))
  }
  const tryPathext = async direct => {
    const lower = direct.toLowerCase()
    for (const ext of extensions) {
      if (lower.endsWith(ext)) continue
      const withExt = await tryFile(direct + ext)
      if (withExt) return withExt
    }
    return undefined
  }
  if (isWindowsExplicitPath(command)) {
    const direct = path.isAbsolute(command) ? path.resolve(command) : path.resolve(base, command)
    if (hasPathextExtension(direct)) return await tryFile(direct)
    const withExt = await tryPathext(direct)
    if (withExt) return withExt
    return await tryFile(direct)
  }
  const pathValue = windowsEnvValue(env, 'PATH') ?? ''
  const dirs = pathValue
    .split(';')
    .map(item => item.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  const hasExtension = hasPathextExtension(command)
  const hasAnyExtension = path.extname(command) !== ''
  for (const dir of dirs) {
    const dirPath = path.isAbsolute(dir) ? dir : path.resolve(base, dir)
    const direct = path.join(dirPath, command)
    if (hasExtension) {
      const found = await tryFile(direct)
      if (found) return found
      continue
    }
    // A bare name with no extension never matches an extensionless file on
    // Windows. npm installs its Git-Bash `#!/bin/sh` shim without a suffix
    // next to the runnable .cmd shim; choosing that shim makes the spawn fail.
    // Dotted names still try PATHEXT first (so `python3.11` can resolve to
    // `python3.11.exe`) and only then fall back to the exact file.
    const withExt = await tryPathext(direct)
    if (withExt) return withExt
    if (hasAnyExtension) {
      const found = await tryFile(direct)
      if (found) return found
    }
  }
  return undefined
}

const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g
const CMD_SHIM_FILE = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i

/** Escape the command token for cmd.exe (cross-spawn compatible). */
export function escapeCmdCommand(value) {
  return String(value).replace(CMD_META_CHARS, '^$1')
}

/**
 * Quote and escape one argument for cmd.exe. This mirrors the proven
 * cross-spawn escape algorithm and rejects CR/LF to prevent command injection.
 */
export function escapeCmdArgument(value, doubleEscapeMetaChars = false) {
  let arg = String(value)
  if (/[\r\n]/.test(arg)) throw new TypeError('cmd.exe arguments must not contain line breaks')
  arg = arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"')
  arg = arg.replace(/(?=(\\+?)?)\1$/, '$1$1')
  arg = `"${arg}"`
  arg = arg.replace(CMD_META_CHARS, '^$1')
  if (doubleEscapeMetaChars) arg = arg.replace(CMD_META_CHARS, '^$1')
  return arg
}

/** Quote one argument for a cmd.exe command line. */
export function quoteCmdArgument(value) {
  return escapeCmdArgument(value, false)
}

export function buildCmdExeCommandLine(executable, args = []) {
  const doubleEscape = CMD_SHIM_FILE.test(String(executable))
  return [escapeCmdCommand(String(executable)), ...args.map(arg => escapeCmdArgument(arg, doubleEscape))].join(' ')
}

/**
 * Build the Node spawn arguments for a resolved executable. `.cmd`/`.bat`
 * shims must run through cmd.exe; ordinary executables spawn directly.
 */
export function windowsSpawnSpec(resolvedPath, args = [], env = process.env) {
  const extension = path.extname(String(resolvedPath ?? '')).toLowerCase()
  if (extension === '.cmd' || extension === '.bat') {
    const configuredComspec = windowsEnvValue(env, 'ComSpec')
    const comspec = configuredComspec && configuredComspec.startsWith('"') && configuredComspec.endsWith('"')
      ? configuredComspec.slice(1, -1)
      : (configuredComspec ?? path.win32.join(systemRoot(env), 'System32', 'cmd.exe'))
    const commandLine = buildCmdExeCommandLine(resolvedPath, args)
    return {
      file: comspec,
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      options: { windowsVerbatimArguments: true },
    }
  }
  return { file: resolvedPath, args, options: {} }
}

/** Resolve + build the spawn spec for a command on Windows. */
export async function resolveWindowsSpawn(command, args = [], { env = process.env, cwd = process.cwd() } = {}) {
  const resolved = await resolveWindowsExecutable(command, env, cwd)
  if (!resolved) return { file: command, args, options: {}, resolved: undefined }
  return { ...windowsSpawnSpec(resolved, args, env), resolved }
}
