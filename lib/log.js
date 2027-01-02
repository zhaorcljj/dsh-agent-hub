/** Local redacted log writer (`<dataDir>/logs/hub.log`) and per-tool diagnostic logs. */
import { basename, join } from 'node:path'
import { rename, stat } from 'node:fs/promises'
import { appendFileSynced, ensureDir, writeFileAtomic } from './fs.js'
import { redactSecrets, stripFormatChars, truncateToUtf8 } from './util.js'

const MAX_LOG_BYTES = 1024 * 1024
const MAX_LINE_BYTES = 4000

export class HubLog {
  constructor(dataDir, logger) {
    this.dataDir = dataDir
    this.logDir = join(dataDir, 'logs')
    this.hubLogPath = join(this.logDir, 'hub.log')
    this.logger = logger
    this.writeChain = Promise.resolve()
    this.enabled = true
  }

  async init() {
    if (!this.enabled) return
    await ensureDir(this.logDir)
  }

  /** Append one redacted line to hub.log; failures never break request handling. */
  write(level, message) {
    if (!this.enabled) return Promise.resolve()
    // Force one physical line: newlines/tabs and other control characters become
    // spaces, invisible format characters are stripped before secret matching so
    // a zero-width character cannot bypass redaction.
    const raw = stripFormatChars(String(message))
    const singleLine = redactSecrets(raw).replace(/[\u0000-\u001F\u007F]/g, ' ')
    const line = `${new Date().toISOString()} ${level} ${truncateToUtf8(singleLine, MAX_LINE_BYTES)}\n`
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
        try {
          await rename(this.hubLogPath, `${this.hubLogPath}.1`)
        } catch (error) {
          // A failed rotation must not let hub.log grow forever. Fall back to
          // replacing it with an empty file and surface the warning.
          this.logger?.warn?.(`agent-hub: log rotation failed (${error?.code ?? 'error'}); truncating hub.log`)
          await writeFileAtomic(this.hubLogPath, '', 0o600)
        }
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
    if (!this.enabled) return
    if (typeof fileName !== 'string' || fileName.length === 0 || fileName.length > 128
      || fileName !== basename(fileName) || fileName === '.' || fileName === '..'
      || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(fileName)) return
    await ensureDir(this.logDir)
    const maxBytes = 16 * 1024
    const maxLines = 200
    let text = redactSecrets(stripFormatChars(String(content))).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, ' ')
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      text = `${truncateToUtf8(text, maxBytes)}\n...[truncated]\n`
    }
    const lines = text.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (lines.length > maxLines) {
      const tail = lines.slice(lines.length - (maxLines - 1))
      text = `...[truncated: showing last ${maxLines - 1} of ${lines.length} lines]\n${tail.join('\n')}`
    }
    await writeFileAtomic(join(this.logDir, fileName), text, 0o600)
  }
}
