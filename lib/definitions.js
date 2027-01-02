/** Global member definitions: first-run templates, normalization, masking and SHA-256 integrity. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { HubError, ErrorCodes } from './errors.js'
import { ensureDir, pathExists, readBufferLimitedMaybe, readTextLimitedMaybe, writeFileAtomic, writeJsonAtomic } from './fs.js'
import { DEFAULT_PERMISSION_TIER, PERMISSION_TIERS, nowIso, SLUG_RE } from './util.js'

export const DEFINITIONS_FILE = 'definitions.json'
export const BASELINE_FILE = 'definitions.sha256'
export const MEMBER_AGENT_PRESET = 'agent-hub-member'
export const MAX_DEFINITIONS_BYTES = 4 * 1024 * 1024
export const MAX_BASELINE_BYTES = 64 * 1024
const MAX_ACP_COMMAND_CHARS = 1024
const MAX_ACP_ARGS = 64
const MAX_ACP_ARG_CHARS = 4096
const MAX_ACP_ENV_ENTRIES = 64
const MAX_ACP_ENV_KEY_CHARS = 128
const MAX_ACP_ENV_VALUE_CHARS = 8192
const MAX_MODEL_ARGS = 32
const MAX_MODEL_ARG_CHARS = 1024
const ACP_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
// Loader/runtime injection variables are never useful to an ACP provider and
// can turn owner-authored definition env into arbitrary code loading.
const ACP_ENV_DENY_RE = /^(?:LD_|DYLD_|NODE_|PYTHON|PERL5|RUBY|GIT_|ELECTRON_|BASH_ENV$|ENV$|IFS$|CDPATH$|GLOBIGNORE$|PROMPT_COMMAND$|SHELLOPTS$|BASHOPTS$|PATH$|SHELL$|HOME$|USERPROFILE$|HOMEDRIVE$|HOMEPATH$|SYSTEMROOT$|WINDIR$|COMSPEC$|PATHEXT$|TEMP$|TMP$|TMPDIR$|SSL_CERT_|CURL_CA_BUNDLE$|REQUESTS_CA_BUNDLE$|NODE_EXTRA_CA_CERTS$)/i
const DEFAULT_RULES = [
  '先读相关文件与上下文再判断，不猜测。',
  '发言简洁、给出依据；不要伪造完成或执行结果。',
  '需要用户批准的操作等待批准，不绕过审批。',
].join('\n')

/** 首批内置成员定义（definitions.json 首次生成时写入，仅 DSH 成员，可编辑）。 */
export function builtinDefinitions(timestamp = nowIso()) {
  const memoryTemplate = (role) => ({
    soul: `# ${role}\n\n你以「${role}」的身份参与房间。`,
    agents: `# 工作方式\n\n${DEFAULT_RULES}\n`,
    memory: '# 记忆\n\n（可在此记录长期有效的结论与偏好。）\n',
  })
  const base = {
    description: '',
    models: [],
    supportedTiers: [...PERMISSION_TIERS],
    defaultTier: DEFAULT_PERMISSION_TIER,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  return [
    {
      ...base,
      id: 'dsh-architect',
      type: 'dsh',
      displayName: '技术架构师',
      role: '技术架构师',
      description: '负责方案设计、技术选型与拆解。',
      persona: '你是房间中的技术架构师：先厘清约束，再给出可执行的方案与权衡。',
      dsh: { agentPreset: MEMBER_AGENT_PRESET },
      memoryTemplate: memoryTemplate('技术架构师'),
    },
    {
      ...base,
      id: 'dsh-implementer',
      type: 'dsh',
      displayName: '实现工程师',
      role: '实现工程师',
      description: '负责实现、修改代码与运行验证。',
      persona: '你是房间中的实现工程师：先读懂代码，再做最小正确的改动并验证。',
      dsh: { agentPreset: MEMBER_AGENT_PRESET },
      memoryTemplate: memoryTemplate('实现工程师'),
    },
    {
      ...base,
      id: 'dsh-reviewer',
      type: 'dsh',
      displayName: '评审与验收',
      role: '评审/验收',
      description: '负责审查改动、风险与验收结论。',
      persona: '你是房间中的评审与验收者：关注正确性、边界条件、风险与验收标准。',
      dsh: { agentPreset: MEMBER_AGENT_PRESET },
      memoryTemplate: memoryTemplate('评审与验收'),
    },
  ]
}

function stringArray(value) {
  if (!Array.isArray(value)) return []
  return value.filter(item => typeof item === 'string')
}

function limitedStringArray(value, maxItems, maxChars) {
  return stringArray(value)
    .filter(item => item.length <= maxChars)
    .slice(0, maxItems)
}

function normalizeAcpEnv(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out = {}
  let count = 0
  for (const [key, item] of Object.entries(value)) {
    if (count >= MAX_ACP_ENV_ENTRIES) break
    if (typeof item !== 'string') continue
    if (key.length === 0 || key.length > MAX_ACP_ENV_KEY_CHARS) continue
    if (!ACP_ENV_KEY_RE.test(key) || ACP_ENV_DENY_RE.test(key)) continue
    if (item.length > MAX_ACP_ENV_VALUE_CHARS) continue
    out[key] = item
    count++
  }
  return count > 0 ? out : undefined
}

/** Tolerantly normalize one definition; returns null when the identity is unusable. */
export function normalizeDefinition(raw, fallbackTime = nowIso()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = typeof raw.id === 'string' && SLUG_RE.test(raw.id) ? raw.id : null
  if (!id) return null
  if (raw.type !== 'dsh' && raw.type !== 'acp') return null
  const supportedTiers = stringArray(raw.supportedTiers).filter(tier => PERMISSION_TIERS.includes(tier))
  const tiers = supportedTiers.length > 0 ? [...new Set(supportedTiers)] : [...PERMISSION_TIERS]
  const defaultTier = tiers.includes(raw.defaultTier) ? raw.defaultTier : tiers[0]
  const memoryTemplate = raw.memoryTemplate && typeof raw.memoryTemplate === 'object' && !Array.isArray(raw.memoryTemplate)
    ? raw.memoryTemplate
    : {}
  const definition = {
    id,
    type: raw.type,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim().length > 0 ? raw.displayName : id,
    description: typeof raw.description === 'string' ? raw.description : '',
    role: typeof raw.role === 'string' ? raw.role : '',
    persona: typeof raw.persona === 'string' ? raw.persona : '',
    models: Array.isArray(raw.models)
      ? raw.models
        .filter(model => model && typeof model === 'object' && typeof model.id === 'string' && model.id.length > 0)
        .map(model => ({
          id: model.id,
          ...(typeof model.label === 'string' ? { label: model.label } : {}),
          ...(Array.isArray(model.args) ? { args: limitedStringArray(model.args, MAX_MODEL_ARGS, MAX_MODEL_ARG_CHARS) } : {}),
        }))
      : [],
    supportedTiers: tiers,
    defaultTier,
    memoryTemplate: {
      ...(typeof memoryTemplate.soul === 'string' ? { soul: memoryTemplate.soul } : {}),
      ...(typeof memoryTemplate.agents === 'string' ? { agents: memoryTemplate.agents } : {}),
      ...(typeof memoryTemplate.memory === 'string' ? { memory: memoryTemplate.memory } : {}),
    },
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : fallbackTime,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : fallbackTime,
  }
  if (raw.type === 'dsh') {
    // v1 fixes the member preset; the value is not configurable.
    definition.dsh = { agentPreset: MEMBER_AGENT_PRESET }
  } else {
    const acp = raw.acp && typeof raw.acp === 'object' && !Array.isArray(raw.acp) ? raw.acp : {}
    const command = typeof acp.command === 'string' ? acp.command.trim() : ''
    if (command.length === 0 || command.length > MAX_ACP_COMMAND_CHARS) return null
    const env = normalizeAcpEnv(acp.env)
    const permissionArgs = acp.permissionArgs && typeof acp.permissionArgs === 'object' && !Array.isArray(acp.permissionArgs)
      ? { full: limitedStringArray(acp.permissionArgs.full, MAX_ACP_ARGS, MAX_ACP_ARG_CHARS) }
      : undefined
    definition.acp = {
      command,
      args: limitedStringArray(acp.args, MAX_ACP_ARGS, MAX_ACP_ARG_CHARS),
      ...(env === undefined ? {} : { env }),
      ...(typeof acp.authHint === 'string' ? { authHint: acp.authHint } : {}),
      ...(permissionArgs !== undefined && permissionArgs.full.length > 0 ? { permissionArgs } : {}),
    }
  }
  return definition
}

export function maskDefinitions(definitions) {
  return definitions.map((definition) => {
    const copy = JSON.parse(JSON.stringify(definition))
    if (copy.acp && copy.acp.env && typeof copy.acp.env === 'object') {
      for (const key of Object.keys(copy.acp.env)) copy.acp.env[key] = '***'
    }
    return copy
  })
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Definitions manager. Owns the on-disk definitions file, its hash baseline and the
 * integrity state (`ok | changed | unconfirmed | corrupt | first-load`).
 */
export class DefinitionsManager {
  constructor({ dataDir, firstBoot, log, readOnly = false }) {
    this.dataDir = dataDir
    this.firstBoot = firstBoot
    this.log = log
    this.readOnly = readOnly
    this.definitionsPath = join(dataDir, DEFINITIONS_FILE)
    this.baselinePath = join(dataDir, BASELINE_FILE)
    this.firstLoad = false
    this.raw = []
    this.masked = []
    this.integrity = { status: 'unconfirmed', paused: true, message: 'definitions not loaded' }
    this.warnings = []
    this.lastLoggedStatus = undefined
    this.refreshPromise = null
    this.serialTail = Promise.resolve()
  }

  /** Serialize file reads and definition imports so a read never races a rewrite. */
  runExclusive(fn) {
    const run = this.serialTail.then(() => fn(), () => fn())
    this.serialTail = run.then(() => undefined, () => undefined)
    return run
  }

  async init() {
    if (!this.readOnly) await ensureDir(this.dataDir, 0o700, { strict: true })
    let bytes
    try {
      bytes = await readBufferLimitedMaybe(this.definitionsPath, MAX_DEFINITIONS_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG') {
        this.raw = []
        this.masked = []
        this.integrity = {
          status: 'corrupt',
          paused: true,
          message: `definitions.json 超过 ${MAX_DEFINITIONS_BYTES} 字节上限；已暂停 probe 与 ACP spawn，原文件保留`,
        }
        this.warnings.push('definitions.json exceeds the size limit; integrity is paused')
        this.reportTransition()
        return
      }
      throw error
    }
    if (bytes === undefined) {
      if (this.readOnly) {
        this.raw = []
        this.masked = []
        this.integrity = {
          status: 'unconfirmed',
          paused: true,
          message: 'definitions.json 缺失（只读实例）',
        }
        this.reportTransition()
        return
      }
      const baselineExists = await pathExists(this.baselinePath)
      if (!baselineExists && this.firstBoot) {
        const builtin = builtinDefinitions()
        const text = `${JSON.stringify(builtin, null, 2)}\n`
        await writeFileAtomic(this.definitionsPath, text, 0o600)
        const hash = sha256(Buffer.from(text, 'utf8'))
        await this.writeBaseline(hash)
        this.log?.('INFO', `definitions baseline established at first boot hash=${hash}`)
        this.raw = builtin
        this.masked = maskDefinitions(builtin)
        this.firstLoad = true
        this.integrity = { status: 'first-load', paused: false, message: '首次启动已生成 definitions.json 与 SHA-256 基线' }
      } else {
        this.raw = []
        this.masked = []
        this.integrity = {
          status: 'unconfirmed',
          paused: true,
          message: 'definitions.json 缺失且非首次生成，已暂停 probe 与 ACP spawn；请恢复文件后重启',
        }
        this.warnings.push('definitions.json missing on a non-first start; integrity is unconfirmed and paused')
        this.reportTransition()
      }
      return
    }
    await this.loadFromBytes(bytes)
  }

  async writeBaseline(hash) {
    const baseline = { algorithm: 'sha256', hash, recordedAt: nowIso(), schemaVersion: 1 }
    await writeJsonAtomic(this.baselinePath, baseline)
    return baseline
  }

  async readBaseline() {
    let text
    try {
      text = await readTextLimitedMaybe(this.baselinePath, MAX_BASELINE_BYTES)
    } catch (error) {
      // Oversized baseline is treated as missing/corrupt: fail closed (paused),
      // never load it unbounded.
      if (error?.code === 'EFBIG') return undefined
      throw error
    }
    if (text === undefined) return undefined
    try {
      const value = JSON.parse(text)
      if (
        value
        && value.algorithm === 'sha256'
        && value.schemaVersion === 1
        && typeof value.hash === 'string'
        && /^[0-9a-f]{64}$/.test(value.hash)
        && typeof value.recordedAt === 'string'
        && !Number.isNaN(Date.parse(value.recordedAt))
      ) {
        return value
      }
    } catch {
      // corrupt baseline behaves as unconfirmed
    }
    return undefined
  }

  parseDefinitions(text) {
    try {
      const parsed = JSON.parse(text)
      if (!Array.isArray(parsed)) return { error: 'definitions.json 不是数组' }
      const valid = []
      const problems = []
      const seenIds = new Set()
      for (let i = 0; i < parsed.length; i++) {
        const normalized = normalizeDefinition(parsed[i])
        if (normalized === null) {
          problems.push(`entry ${i} is invalid and was ignored`)
        } else if (seenIds.has(normalized.id)) {
          problems.push(`duplicate definition id "${normalized.id}" at entry ${i}; entry ignored`)
        } else {
          seenIds.add(normalized.id)
          valid.push(normalized)
        }
      }
      return { valid, problems }
    } catch {
      return { error: 'definitions.json 无法解析' }
    }
  }

  async loadFromBytes(bytes) {
    const text = bytes.toString('utf8')
    const parsed = this.parseDefinitions(text)
    if (parsed.error) {
      this.integrity = { status: 'corrupt', paused: true, message: `${parsed.error}；已暂停 probe 与 ACP spawn，原文件保留，请修复后重启` }
      this.warnings.push('definitions.json is corrupt; integrity paused')
      this.reportTransition()
      return
    }
    this.raw = parsed.valid
    this.masked = maskDefinitions(parsed.valid)
    for (const problem of parsed.problems) this.warnings.push(`definitions: ${problem}`)
    if (parsed.problems.length > 0) {
      this.integrity = {
        status: 'corrupt',
        paused: true,
        message: 'definitions.json 含无效或重复条目；已暂停 probe 与 ACP spawn，原文件保留，请修复后重启',
      }
      this.reportTransition()
      return
    }
    const hash = sha256(bytes)
    const baseline = await this.readBaseline()
    if (this.readOnly) {
      if (baseline === undefined) {
        this.integrity = { status: 'unconfirmed', paused: true, message: 'definitions.sha256 基线缺失（只读实例）' }
      } else if (baseline.hash !== hash) {
        this.integrity = { status: 'changed', paused: true, message: 'definitions.json 与基线不一致（只读实例）' }
      } else {
        this.integrity = { status: 'ok', paused: false, message: 'definitions.json 与 SHA-256 基线一致' }
      }
      this.reportTransition()
      return
    }
    if (baseline === undefined) {
      if (this.firstBoot) {
        // First load establishes the baseline for the current definitions file.
        await this.writeBaseline(hash)
        this.firstLoad = true
        this.integrity = { status: 'first-load', paused: false, message: '首次启动已写入 definitions.json 的 SHA-256 基线' }
        this.log?.('INFO', `definitions baseline established at first load hash=${hash}`)
      } else {
        // A missing baseline on a non-first start is fail-closed; never silently re-establish it.
        this.integrity = {
          status: 'unconfirmed',
          paused: true,
          message: 'definitions.sha256 基线缺失或损坏（非首次加载）；已暂停 probe 与 ACP spawn，请恢复基线后重启',
        }
        this.warnings.push('definitions.sha256 baseline is missing or corrupt; integrity is paused')
      }
    } else if (baseline.hash !== hash) {
      // Restart is confirmation: the administrator's offline edit becomes the new baseline.
      await this.writeBaseline(hash)
      this.integrity = { status: 'ok', paused: false, message: '启动时按当前 definitions.json 更新了 SHA-256 基线' }
      this.warnings.push('definitions.json differed from the baseline at startup; baseline updated (restart confirms)')
      this.log?.('INFO', `definitions baseline updated at startup hash=${hash}`)
    } else {
      this.integrity = this.firstLoad
        ? { status: 'first-load', paused: false, message: '首次启动' }
        : { status: 'ok', paused: false, message: 'definitions.json 与 SHA-256 基线一致' }
    }
    this.reportTransition()
  }

  reportTransition() {
    if (this.lastLoggedStatus === this.integrity.status) return
    this.lastLoggedStatus = this.integrity.status
    if (this.integrity.paused) {
      this.log?.('WARN', `definitions integrity=${this.integrity.status} paused=true: ${this.integrity.message}`)
    }
  }

  /**
   * Re-verify the definitions file against its baseline. Called before every
   * integrity read; detects mid-run edits, deletion, corruption and a missing baseline.
   */
  async refresh() {
    if (this.refreshPromise === null) {
      this.refreshPromise = this.runExclusive(() => this.refreshInternal()).finally(() => {
        this.refreshPromise = null
      })
    }
    return this.refreshPromise
  }

  /**
   * Add one definition through an explicit user action. The definitions file and
   * its SHA-256 baseline are rewritten atomically (with rollback when the
   * baseline write fails). External edits still pause the manager; import is
   * refused until the file is restored or the instance restarts.
   */
  async importDefinition(definition) {
    if (this.readOnly) {
      throw new HubError(ErrorCodes.LOCKED, 'definitions are read-only in this instance', 409)
    }
    return this.runExclusive(async () => {
      const integrity = await this.refreshInternal()
      if (integrity.paused) {
        throw new HubError(
          ErrorCodes.DEFINITIONS_UNCONFIRMED,
          `definitions 完整性未确认（${integrity.status}），无法导入`,
          409,
          { status: integrity.status },
        )
      }
      const timestamp = nowIso()
      const normalized = normalizeDefinition({
        ...(definition && typeof definition === 'object' && !Array.isArray(definition) ? definition : {}),
        createdAt: definition?.createdAt ?? timestamp,
        updatedAt: timestamp,
      }, timestamp)
      if (normalized === null) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'definition is invalid', 400)
      }
      if (this.raw.some(item => item.id === normalized.id)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, `definition "${normalized.id}" already exists`, 400)
      }
      const next = [...this.raw, normalized]
      const text = `${JSON.stringify(next, null, 2)}\n`
      if (Buffer.byteLength(text, 'utf8') > MAX_DEFINITIONS_BYTES) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, `definitions.json 将超过 ${MAX_DEFINITIONS_BYTES} 字节上限`, 400)
      }
      let previous
      try {
        previous = await readBufferLimitedMaybe(this.definitionsPath, MAX_DEFINITIONS_BYTES)
      } catch {
        previous = undefined
      }
      await writeFileAtomic(this.definitionsPath, text, 0o600)
      const hash = sha256(Buffer.from(text, 'utf8'))
      try {
        await this.writeBaseline(hash)
      } catch (error) {
        // Never leave a definitions file that is ahead of its hash baseline.
        try {
          if (previous !== undefined) await writeFileAtomic(this.definitionsPath, previous, 0o600)
        } catch { /* best-effort rollback */ }
        throw error
      }
      this.raw = next
      this.masked = maskDefinitions(next)
      this.integrity = { status: 'ok', paused: false, message: 'definitions.json 已更新并写入 SHA-256 基线' }
      this.reportTransition()
      this.log?.('INFO', `definition imported id=${normalized.id} hash=${hash}`)
      return {
        definition: maskDefinitions([normalized])[0],
        integrity: { status: this.integrity.status, paused: this.integrity.paused, message: this.integrity.message },
      }
    })
  }

  async refreshInternal() {
    let bytes
    try {
      bytes = await readBufferLimitedMaybe(this.definitionsPath, MAX_DEFINITIONS_BYTES)
    } catch (error) {
      if (error?.code === 'EFBIG') {
        this.integrity = {
          status: 'corrupt',
          paused: true,
          message: `definitions.json 超过 ${MAX_DEFINITIONS_BYTES} 字节上限；已暂停 probe 与 ACP spawn，原文件保留`,
        }
        this.reportTransition()
        return this.integrity
      }
      throw error
    }
    if (bytes === undefined) {
      this.integrity = { status: 'unconfirmed', paused: true, message: 'definitions.json 缺失；已暂停 probe 与 ACP spawn' }
      this.reportTransition()
      return this.integrity
    }
    const text = bytes.toString('utf8')
    const parsed = this.parseDefinitions(text)
    if (parsed.error) {
      this.integrity = { status: 'corrupt', paused: true, message: `${parsed.error}；已暂停 probe 与 ACP spawn，原文件保留` }
      this.reportTransition()
      return this.integrity
    }
    this.raw = parsed.valid
    this.masked = maskDefinitions(parsed.valid)
    if (parsed.problems.length > 0) {
      this.integrity = { status: 'corrupt', paused: true, message: 'definitions.json 含无效或重复条目；已暂停 probe 与 ACP spawn' }
      this.reportTransition()
      return this.integrity
    }
    const baseline = await this.readBaseline()
    if (baseline === undefined) {
      this.integrity = { status: 'unconfirmed', paused: true, message: 'definitions.sha256 基线缺失或损坏；已暂停 probe 与 ACP spawn' }
      this.reportTransition()
      return this.integrity
    }
    const hash = sha256(bytes)
    if (hash !== baseline.hash) {
      this.integrity = { status: 'changed', paused: true, message: 'definitions.json 在运行中发生变化；已暂停 probe 与 ACP spawn' }
      this.reportTransition()
      return this.integrity
    }
    this.integrity = this.firstLoad
      ? { status: 'first-load', paused: false, message: '首次启动已生成 definitions.json' }
      : { status: 'ok', paused: false, message: 'definitions.json 与 SHA-256 基线一致' }
    this.reportTransition()
    return this.integrity
  }

  /** One atomic refresh view: raw definitions, masked definitions and integrity status. */
  async snapshot() {
    const value = await this.refresh()
    return {
      raw: this.raw,
      masked: this.masked,
      integrity: { status: value.status, paused: value.paused, message: value.message },
    }
  }
}
