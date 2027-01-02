/**
 * Locally installed ACP agents: a small known catalog, PATH/PATHEXT resolution,
 * a real ACP `initialize` handshake, and conversion to member definitions.
 *
 * Discovery only reports agents that complete the handshake. Importing is a
 * separate explicit step in DefinitionsManager.
 */
import { spawn } from 'node:child_process'
import { access, constants, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { nowIso, DEFAULT_PERMISSION_TIER, PERMISSION_TIERS } from './util.js'
import { readProcStat, signalProcessGroup, signalVerifiedProcessGroup } from './proc.js'
import { resolveWindowsExecutable, resolveWindowsSpawn } from './win32.js'

const HUB_VERSION = '1.1.0'
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8000
const DEFAULT_CACHE_TTL_MS = 20000
const DEFAULT_LOGIN_PATH_TIMEOUT_MS = 1500
const DEFAULT_LOGIN_PATH_RETRY_MS = 30000
const MAX_RESPONSE_BUFFER = 256 * 1024
// Discovery runs binaries that have not yet been verified. Only pass the
// minimum environment needed to start a CLI (no API keys or provider tokens);
// the full environment is reserved for execution of an imported definition.
const DISCOVERY_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SHELL', 'HOME', 'USER', 'LOGNAME', 'USERNAME',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE',
  'TERM', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'XDG_STATE_HOME', 'DSH_HOME',
])

function candidate(command, args = []) {
  return { command, args }
}

/**
 * Known ACP agents (native CLIs and a small number of community stdio
 * adapters). Each entry lists candidate invocations because some products
 * renamed their binary (for example codebuddy/cbc). npx-only adapters are
 * intentionally not listed: scanning must not silently download packages.
 */
export const ACP_AGENT_CATALOG = Object.freeze([
  {
    id: 'kimi-code',
    displayName: 'Kimi Code',
    description: '通过 ACP 接入 Kimi Code CLI。',
    role: '外部成员（Kimi）',
    persona: '你是房间中的外部成员（Kimi Code）。',
    authHint: 'kimi login',
    candidates: [candidate('kimi', ['acp'])],
  },
  {
    id: 'qoder-cn',
    displayName: 'Qoder CN',
    description: '通过 ACP 接入 Qoder CN CLI。',
    role: '外部成员（Qoder）',
    persona: '你是房间中的外部成员（Qoder CN）。',
    authHint: 'qoderclicn login',
    permissionArgs: { full: ['--dangerously-skip-permissions'] },
    models: [
      { id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus', args: ['--model', 'qwen3-coder-plus'] },
    ],
    candidates: [candidate('qodercn', ['--acp'])],
  },
  {
    id: 'qoder',
    displayName: 'Qoder',
    description: '通过 ACP 接入 Qoder 国际版 CLI。',
    role: '外部成员（Qoder）',
    persona: '你是房间中的外部成员（Qoder）。',
    authHint: 'qoder login',
    permissionArgs: { full: ['--dangerously-skip-permissions'] },
    candidates: [candidate('qoder', ['--acp']), candidate('qodercli', ['--acp'])],
  },
  {
    id: 'minimax-code',
    displayName: 'MiniMax Code',
    description: '通过 ACP 接入 MiniMax Code CLI。',
    role: '外部成员（MiniMax）',
    persona: '你是房间中的外部成员（MiniMax Code）。',
    authHint: 'mcode login',
    candidates: [candidate('mcode', ['acp'])],
  },
  {
    id: 'zcode',
    displayName: 'ZCode',
    description: '通过社区 stdio 适配器 zcode-acp-server 接入 ZCode。',
    role: '外部成员（ZCode）',
    persona: '你是房间中的外部成员（ZCode）。',
    authHint: '先在 ZCode 登录并安装 zcode-acp-server',
    candidates: [candidate('zcode-acp-server', [])],
  },
  {
    id: 'trae-cli',
    displayName: 'TRAE CLI',
    description: '通过 ACP 接入 TRAE CLI 2.0。',
    role: '外部成员（TRAE）',
    persona: '你是房间中的外部成员（TRAE CLI）。',
    authHint: 'traecli login',
    candidates: [candidate('traecli', ['acp', 'serve']), candidate('traecli', ['--acp'])],
  },
  {
    id: 'glm-zai',
    displayName: 'GLM (Z.ai)',
    description: '通过社区 stdio 适配器 glm-acp-agent 接入 GLM Coding Plan。',
    role: '外部成员（GLM）',
    persona: '你是房间中的外部成员（GLM）。',
    authHint: '按 glm-acp-agent 文档配置 GLM API Key',
    candidates: [candidate('glm-acp-agent', [])],
  },
  {
    id: 'iflow',
    displayName: 'iFlow CLI',
    description: '通过 ACP 接入 iFlow CLI（experimental ACP）。',
    role: '外部成员（iFlow）',
    persona: '你是房间中的外部成员（iFlow CLI）。',
    authHint: '运行 iflow 完成登录',
    candidates: [candidate('iflow', ['--experimental-acp'])],
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    description: '通过 ACP 接入 OpenCode CLI。',
    candidates: [candidate('opencode', ['acp'])],
  },
  {
    id: 'cursor-agent',
    displayName: 'Cursor Agent',
    description: '通过 ACP 接入 Cursor Agent CLI。',
    authHint: 'cursor-agent login',
    candidates: [candidate('cursor-agent', ['acp'])],
  },
  {
    id: 'github-copilot',
    displayName: 'GitHub Copilot CLI',
    description: '通过 ACP 接入 GitHub Copilot CLI。',
    candidates: [candidate('copilot', ['--acp'])],
  },
  {
    id: 'gemini-cli',
    displayName: 'Gemini CLI',
    description: '通过 ACP 接入 Gemini CLI。',
    candidates: [candidate('gemini', ['--acp'])],
  },
  {
    id: 'cline',
    displayName: 'Cline',
    description: '通过 ACP 接入 Cline CLI。',
    candidates: [candidate('cline', ['--acp'])],
  },
  {
    id: 'goose',
    displayName: 'Goose',
    description: '通过 ACP 接入 Goose CLI。',
    candidates: [candidate('goose', ['acp'])],
  },
  {
    id: 'qwen-code',
    displayName: 'Qwen Code',
    description: '通过 ACP 接入 Qwen Code CLI。',
    candidates: [candidate('qwen', ['--acp', '--experimental-skills'])],
  },
  {
    id: 'factory-droid',
    displayName: 'Factory Droid',
    description: '通过 ACP 接入 Factory Droid CLI。',
    candidates: [candidate('droid', ['exec', '--output-format', 'acp-daemon'])],
  },
  {
    id: 'devin',
    displayName: 'Devin',
    description: '通过 ACP 接入 Devin CLI。',
    candidates: [candidate('devin', ['acp'])],
  },
  {
    id: 'grok-build',
    displayName: 'Grok Build',
    description: '通过 ACP 接入 Grok Build CLI。',
    candidates: [candidate('grok', ['agent', 'stdio'])],
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    description: '通过 ACP 接入 Antigravity CLI。',
    candidates: [candidate('antigravity', ['acp', '--process-per-session'])],
  },
  {
    id: 'kiro-cli',
    displayName: 'Kiro CLI',
    description: '通过 ACP 接入 Kiro CLI。',
    candidates: [candidate('kiro-cli', ['acp'])],
  },
  {
    id: 'auggie',
    displayName: 'Auggie',
    description: '通过 ACP 接入 Auggie CLI。',
    candidates: [candidate('auggie', ['--acp'])],
  },
  {
    id: 'kilo',
    displayName: 'Kilo Code',
    description: '通过 ACP 接入 Kilo CLI。',
    candidates: [candidate('kilo', ['acp']), candidate('kilocode', ['acp'])],
  },
  {
    id: 'mistral-vibe',
    displayName: 'Mistral Vibe',
    description: '通过 ACP 接入 Mistral Vibe CLI。',
    candidates: [candidate('vibe-acp', [])],
  },
  {
    id: 'junie',
    displayName: 'Junie',
    description: '通过 ACP 接入 Junie CLI。',
    candidates: [candidate('junie', ['--acp=true'])],
  },
  {
    id: 'codebuddy',
    displayName: 'CodeBuddy',
    description: '通过 ACP 接入 CodeBuddy CLI。',
    candidates: [candidate('codebuddy', ['--acp']), candidate('cbc', ['--acp'])],
  },
  {
    id: 'hermes',
    displayName: 'Hermes',
    description: '通过 ACP 接入 Hermes CLI。',
    candidates: [candidate('hermes-acp', []), candidate('hermes', ['acp'])],
  },
  {
    id: 'doubao',
    displayName: 'Doubao CLI',
    description: '通过 ACP 接入 Doubao CLI。',
    role: '外部成员（Doubao）',
    persona: '你是房间中的外部成员（Doubao CLI）。',
    authHint: 'doubao login',
    candidates: [candidate('doubao', ['acp', 'serve']), candidate('doubao', ['--acp'])],
  },
])

async function existsFile(file) {
  try {
    const info = await stat(file)
    return info.isFile()
  } catch {
    return false
  }
}

async function isExecutable(file) {
  try {
    await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** POSIX PATH lookup (kept local so detection does not depend on probe.js). */
async function resolvePosixExecutable(command, envPath, cwd) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined
  if (command.includes('/')) {
    const resolved = path.resolve(cwd || process.cwd(), command)
    if (!(await existsFile(resolved)) || !(await isExecutable(resolved))) return undefined
    return resolved
  }
  const dirs = (envPath ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const resolved = path.join(dir, command)
    if ((await existsFile(resolved)) && (await isExecutable(resolved))) return resolved
  }
  return undefined
}

function mergePathValues(basePath, loginPath) {
  const seen = new Set()
  const merged = []
  for (const value of [basePath, loginPath]) {
    for (const dir of String(value ?? '').split(path.delimiter)) {
      if (!dir || seen.has(dir)) continue
      seen.add(dir)
      merged.push(dir)
    }
  }
  return merged.join(path.delimiter)
}

function userLoginShell(env) {
  const fromEnv = typeof env?.SHELL === 'string' ? env.SHELL.trim() : ''
  if (fromEnv.startsWith('/')) return fromEnv
  try {
    const shell = os.userInfo().shell
    if (typeof shell === 'string' && shell.startsWith('/')) return shell
  } catch { /* fall through */ }
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh'
}

/**
 * Ask the user's login shell for its PATH. Startup scripts may print banners,
 * so the last non-empty output line wins. Failures and timeouts fall back to
 * an empty string; discovery then keeps using the process PATH alone.
 */
export async function resolveLoginShellPath(env = process.env, { cwd, timeoutMs = DEFAULT_LOGIN_PATH_TIMEOUT_MS } = {}) {
  if (process.platform === 'win32') return ''
  const shell = userLoginShell(env)
  return await new Promise((resolve) => {
    let child
    let timer = null
    let settled = false
    let out = ''
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      child?.stdout?.removeAllListeners()
      child?.stdout?.destroy()
      resolve(value)
    }
    try {
      child = spawn(shell, ['-ilc', 'printf %s "$PATH"'], {
        cwd,
        env,
        shell: false,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      finish('')
      return
    }
    timer = setTimeout(() => {
      void (async () => {
        if (settled) return
        const stat = await readProcStat(child.pid)
        if (settled) return
        if (stat?.starttime) {
          try {
            await signalVerifiedProcessGroup(child.pid, 'SIGKILL', { minStarttime: stat.starttime })
          } catch { /* keep the direct child cleanup below */ }
        }
        if (settled) return
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        finish('')
      })()
    }, Math.max(100, timeoutMs))
    timer.unref?.()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      if (settled) return
      if (out.length < 32768) out += chunk
    })
    child.on('error', () => finish(''))
    child.on('close', (code) => {
      if (code !== 0) {
        finish('')
        return
      }
      const lines = out.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0)
      finish(lines.length > 0 ? lines[lines.length - 1] : '')
    })
  })
}

function waitForClose(child, timeoutMs = 800) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.removeListener('close', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    child.once('close', finish)
  })
}

/**
 * Scan the known catalog, resolving each candidate command and running a real
 * ACP initialize handshake. Results are cached for a short period; `force`
 * bypasses the cache. Only successfully handshaken agents are returned.
 */
export class AcpDetection {
  constructor({
    catalog = ACP_AGENT_CATALOG,
    env = process.env,
    cwd = process.cwd(),
    platform = process.platform,
    log,
    loginShell,
    loginPathTimeoutMs = DEFAULT_LOGIN_PATH_TIMEOUT_MS,
    loginPathRetryMs = DEFAULT_LOGIN_PATH_RETRY_MS,
    loginPathResolver = resolveLoginShellPath,
    timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  } = {}) {
    this.catalog = catalog
    this.env = env
    this.cwd = cwd
    this.platform = platform
    this.log = log
    // Explicitly injected environments stay untouched; only the default
    // process environment is extended with the user's login-shell PATH.
    this.loginShell = loginShell === undefined ? env === process.env : Boolean(loginShell)
    this.loginPathTimeoutMs = loginPathTimeoutMs
    this.loginPathPromise = undefined
    this.loginPathRetryAt = 0
    this.loginPathRetryMs = loginPathRetryMs
    this.loginPathResolver = loginPathResolver
    this.timeoutMs = timeoutMs
    this.cacheTtlMs = cacheTtlMs
    this.cache = null
    this.cacheAt = 0
    this.discovering = null
  }

  entry(agentId) {
    return this.catalog.find(item => item.id === agentId)
  }

  async discoveryPath() {
    const basePath = this.env?.PATH ?? ''
    if (!this.loginShell || this.platform === 'win32' || this.platform !== process.platform) return basePath
    if (this.loginPathPromise === undefined) {
      if (Date.now() < this.loginPathRetryAt) return basePath
      this.loginPathPromise = this.loginPathResolver(this.env, {
        cwd: this.cwd,
        timeoutMs: this.loginPathTimeoutMs,
      }).catch(() => '').then(loginPath => {
        if (loginPath) {
          this.loginPathRetryAt = 0
          return loginPath
        }
        this.loginPathPromise = undefined
        this.loginPathRetryAt = Date.now() + this.loginPathRetryMs
        return ''
      })
    }
    const loginPath = await this.loginPathPromise
    return mergePathValues(basePath, loginPath)
  }

  async discoveryEnv() {
    const minimal = {}
    for (const [key, value] of Object.entries(this.env ?? {})) {
      if (DISCOVERY_ENV_KEYS.has(key.toUpperCase()) && typeof value === 'string') minimal[key] = value
    }
    const pathValue = await this.discoveryPath()
    const pathKey = Object.keys(minimal).find(key => key.toUpperCase() === 'PATH') || 'PATH'
    minimal[pathKey] = pathValue
    return minimal
  }

  async resolveCandidate(entry, item) {
    try {
      if (this.platform === 'win32') {
        return await resolveWindowsExecutable(item.command, this.env, this.cwd)
      }
      return await resolvePosixExecutable(item.command, await this.discoveryPath(), this.cwd)
    } catch {
      return undefined
    }
  }

  /** Resolve and handshake one user-supplied command (custom ACP definitions). */
  async verifyCommand(command, args = []) {
    let resolvedPath
    try {
      resolvedPath = this.platform === 'win32'
        ? await resolveWindowsExecutable(command, this.env, this.cwd)
        : await resolvePosixExecutable(command, await this.discoveryPath(), this.cwd)
    } catch {
      return { ok: false, reason: 'not-found' }
    }
    if (!resolvedPath) return { ok: false, reason: 'not-found' }
    const handshake = await this.handshake(resolvedPath, args)
    if (!handshake.ok) return { ok: false, reason: 'handshake-failed' }
    return { ok: true, command, resolvedPath, args, protocolVersion: handshake.protocolVersion, version: handshake.version }
  }

  async handshake(resolvedPath, args) {
    let plan
    try {
      plan = this.platform === 'win32'
        ? await resolveWindowsSpawn(resolvedPath, args, { env: this.env, cwd: this.cwd })
        : { file: resolvedPath, args, options: {} }
    } catch {
      return { ok: false }
    }
    const env = await this.discoveryEnv()
    return await new Promise((resolve) => {
      let child
      try {
        child = spawn(plan.file, plan.args, {
          env,
          cwd: this.cwd,
          shell: false,
          detached: this.platform !== 'win32',
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          ...plan.options,
        })
      } catch {
        resolve({ ok: false })
        return
      }
      let statPromise = null
      const childStat = () => {
        if (!statPromise) {
          statPromise = child.pid
            ? readProcStat(child.pid).then(value => value?.starttime ?? '').catch(() => '')
            : Promise.resolve('')
        }
        return statPromise
      }
      // On POSIX keep the existing early starttime capture so leftovers can
      // be cleaned even when the root exits first. On Windows the PowerShell
      // process queries are expensive; only pay for them if the direct kill
      // below fails.
      if (process.platform !== 'win32') void childStat()
      let settled = false
      let timer = null
      let output = ''
      let outputBytes = 0
      const decoder = new StringDecoder('utf8')
      let cleanupPromise = null
      const cleanup = () => {
        if (cleanupPromise) return cleanupPromise
        cleanupPromise = (async () => {
          try { child.stdin?.end() } catch { /* ignore */ }
          if (child.pid && child.exitCode === null && child.signalCode === null) {
            // On Windows the spawned child is still live and owned by this
            // ChildProcess (its PID cannot be reused before exit), so a direct
            // taskkill /T is both safe and avoids several PowerShell round
            // trips that would dominate a short handshake timeout.
            const directKill = process.platform === 'win32' && signalProcessGroup(child.pid, 'SIGKILL')
            if (!directKill) {
              const starttime = await childStat()
              if (starttime) {
                try {
                  const result = await signalVerifiedProcessGroup(child.pid, 'SIGKILL', {
                    expectedStarttime: starttime,
                    minStarttime: starttime,
                  })
                  if (result.state !== 'signalled') {
                    try { child.kill('SIGKILL') } catch { /* ignore */ }
                  }
                } catch {
                  try { child.kill('SIGKILL') } catch { /* ignore */ }
                }
              } else {
                try { child.kill('SIGKILL') } catch { /* ignore */ }
              }
            }
          }
          await waitForClose(child)
          try { child.removeAllListeners() } catch { /* ignore */ }
          try { child.stdout?.removeAllListeners() } catch { /* ignore */ }
          try { child.stderr?.removeAllListeners() } catch { /* ignore */ }
        })()
        return cleanupPromise
      }
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void cleanup().finally(() => resolve(value))
      }
      timer = setTimeout(() => finish({ ok: false }), this.timeoutMs)
      timer.unref?.()
      child.on('error', () => finish({ ok: false }))
      child.on('close', () => finish({ ok: false }))
      child.stdin?.on('error', () => {})
      child.stdout?.on('data', chunk => {
        if (settled) return
        outputBytes += chunk.length
        if (outputBytes > MAX_RESPONSE_BUFFER) {
          finish({ ok: false })
          return
        }
        output += decoder.write(chunk)
        let newline
        while ((newline = output.indexOf('\n')) >= 0) {
          const line = output.slice(0, newline).trim()
          output = output.slice(newline + 1)
          if (!line) continue
          let message
          try { message = JSON.parse(line) } catch { continue }
          const messages = Array.isArray(message) ? message : [message]
          for (const item of messages) {
            if (!item || item.id !== 1) continue
            if (item.error) {
              finish({ ok: false })
              return
            }
            const result = item.result
            if (result && Number.isInteger(result.protocolVersion) && result.protocolVersion >= 1) {
              const agentInfo = result.agentInfo && typeof result.agentInfo === 'object' ? result.agentInfo : {}
              const version = typeof agentInfo.version === 'string' && agentInfo.version.trim().length > 0
                ? agentInfo.version.trim().slice(0, 40)
                : undefined
              finish({ ok: true, protocolVersion: result.protocolVersion, version })
              return
            }
            finish({ ok: false })
            return
          }
        }
      })
      child.stderr?.on('data', () => {})
      try {
        child.stdin?.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: 'dsh-agent-hub', version: HUB_VERSION },
          },
        })}\n`)
      } catch {
        finish({ ok: false })
      }
    })
  }

  async detectEntry(entry) {
    for (const item of entry.candidates ?? []) {
      const resolvedPath = await this.resolveCandidate(entry, item)
      if (!resolvedPath) continue
      const handshake = await this.handshake(resolvedPath, item.args ?? [])
      if (!handshake.ok) continue
      return {
        id: entry.id,
        displayName: entry.displayName || entry.id,
        description: entry.description || '',
        ...(entry.role ? { role: entry.role } : {}),
        ...(entry.persona ? { persona: entry.persona } : {}),
        ...(entry.authHint ? { authHint: entry.authHint } : {}),
        ...(entry.permissionArgs ? { permissionArgs: entry.permissionArgs } : {}),
        ...(entry.models ? { models: entry.models } : {}),
        command: item.command,
        args: item.args ?? [],
        resolvedPath,
        protocolVersion: handshake.protocolVersion,
        ...(handshake.version ? { version: handshake.version } : {}),
      }
    }
    return undefined
  }

  async discover({ force = false } = {}) {
    if (this.discovering) {
      try { await this.discovering } catch { /* a prior scan failure is retried below */ }
    }
    if (!force && this.cache && Date.now() - this.cacheAt < this.cacheTtlMs) return this.cache
    const task = (async () => {
      const found = new Array(this.catalog.length)
      let nextIndex = 0
      const worker = async () => {
        while (nextIndex < this.catalog.length) {
          const index = nextIndex++
          found[index] = await this.detectEntry(this.catalog[index])
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, this.catalog.length) }, worker))
      const result = { scannedAt: nowIso(), agents: found.filter(Boolean) }
      this.cache = result
      this.cacheAt = Date.now()
      return result
    })()
    const tracked = task.finally(() => {
      if (this.discovering === tracked) this.discovering = null
    })
    this.discovering = tracked
    return tracked
  }

  /** Verify one catalog agent live (no cache), for import. */
  async verify(agentId) {
    const entry = this.entry(agentId)
    if (!entry) return undefined
    return this.detectEntry(entry)
  }
}

export function acpAgentDefinition(agent, fallbackTime = nowIso()) {
  const displayName = agent.displayName || agent.id
  return {
    id: agent.id,
    type: 'acp',
    displayName,
    description: agent.description || '',
    role: agent.role || `外部成员（${displayName}）`,
    persona: agent.persona || `你是房间中的外部成员（${displayName}）。`,
    models: Array.isArray(agent.models) ? agent.models : [],
    supportedTiers: [...PERMISSION_TIERS],
    defaultTier: DEFAULT_PERMISSION_TIER,
    acp: {
      command: typeof agent.resolvedPath === 'string' && agent.resolvedPath.length > 0 ? agent.resolvedPath : agent.command,
      args: Array.isArray(agent.args) ? agent.args : [],
      ...(agent.authHint ? { authHint: agent.authHint } : {}),
      ...(agent.permissionArgs ? { permissionArgs: agent.permissionArgs } : {}),
    },
    createdAt: fallbackTime,
    updatedAt: fallbackTime,
  }
}
