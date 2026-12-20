/** Local redacted log writer (`<dataDir>/logs/hub.log`) and per-tool diagnostic logs. */
import { dirname, join } from 'node:path'
import { rename, stat } from 'node:fs/promises'
import { appendFileSynced, ensureDir, pathExists, readTextMaybe, writeFileAtomic } from './fs.js'
import { redactSecrets, truncateToUtf8 } from './util.js'

const MAX_LOG_BYTES = 1024 * 1024
const MAX_LINE_BYTES = 4000

export class HubLog {
  constructor(dataDir, logger) {
    this.dataDir = dataDir
    this.logDir = join(dataDir, 'logs')
    this.hubLogPath = join(this.logDir, 'hub.log')
    this.logger = logger
    this.writeChain = Promise.resolve()
  }

  async init() {
    await ensureDir(this.logDir)
  }

  /** Append one redacted line to hub.log; failures never break request handling. */
  write(level, message) {
    const line = `${new Date().toISOString()} ${level} ${truncateToUtf8(redactSecrets(String(message)), MAX_LINE_BYTES)}\n`
    this.writeChain = this.writeChain
      .then(async () => {
        await this.rotateIfNeeded()
        await appendFileSynced(this.hubLogPath, line)
      })
      .catch(error => {
        try {
          this.logger?.warn?.(`agent-hub: local log write failed (${error?.code ?? 'error'})`)
        } catch {
          // ignore logger failures
        }
      })
    return this.writeChain
  }

  async rotateIfNeeded() {
    try {
      const info = await stat(this.hubLogPath)
      if (info.size > MAX_LOG_BYTES) {
        await rename(this.hubLogPath, `${this.hubLogPath}.1`).catch(() => {})
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  info(message) {
    this.write('INFO', message)
  }

  warn(message) {
    this.write('WARN', message)
  }

  error(message) {
    this.write('ERROR', message)
  }

  /**
   * Write one bounded, redacted diagnostic file under `<dataDir>/logs`.
   * @param {string} fileName - safe basename (validated by callers)
   * @param {string} content
   */
  async writeDiagnostic(fileName, content) {
    await ensureDir(this.logDir)
    const maxBytes = 16 * 1024
    let text = redactSecrets(content)
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      text = `${truncateToUtf8(text, maxBytes)}\n...[truncated]\n`
    }
    await writeFileAtomic(join(this.logDir, fileName), text, 0o600)
  }

  /** Read back a bounded diagnostic log; returns undefined when absent. */
  async readDiagnostic(fileName) {
    const text = await readTextMaybe(join(this.logDir, fileName))
    if (text === undefined) return undefined
    return truncateToUtf8(redactSecrets(text), 16 * 1024)
  }
}

export function safeLogFileName(base) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(base)) throw new Error('unsafe log file name')
  return base
}

export { appendFileSynced, dirname, pathExists }
