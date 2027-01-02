/** Small pure helpers shared across the Agent Hub host plugin. */
import { randomUUID } from 'node:crypto'
import { HubError, ErrorCodes } from './errors.js'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
export const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
// Effort ids are provider tokens (low/medium/high/xhigh/...). The domain is
// letters/digits/._- up to 32 chars; other shapes are rejected intentionally.
export const MODEL_EFFORT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
export const ACP_CONFIG_MAX_ENTRIES = 64
export const ACP_CONFIG_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/
// Reject path-traversal shapes ("." / ".." / embedded "..") while keeping the
// documented character set for real workspace ids.
export const WORKSPACE_ID_RE = /^(?!\.{1,2}$)(?!.*\.\.)[A-Za-z0-9._:-]{1,128}$/
export const PERMISSION_TIERS = Object.freeze(['follow', 'ask', 'full'])
export const DEFAULT_PERMISSION_TIER = 'follow'
export function isPermissionTier(value) {
  return PERMISSION_TIERS.includes(value)
}
const FORMAT_CHAR_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g

/** Remove invisible bidi/zero-width characters before text reaches a display or log. */
export function stripFormatChars(text) {
  if (typeof text !== 'string') return ''
  return text.replace(FORMAT_CHAR_RE, '')
}

/**
 * Strip invisible format characters and control characters from model output
 * before it reaches persisted messages or the client UI. Newlines and tabs are
 * kept; everything else in C0/DEL is removed.
 */
export function cleanDisplayText(text) {
  if (typeof text !== 'string') return ''
  return stripFormatChars(text).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function codePointLength(value) {
  return [...value].length
}

export function byteLength(value) {
  return Buffer.byteLength(value, 'utf8')
}

export function nowIso() {
  return new Date().toISOString()
}

export function makeId() {
  return randomUUID()
}

export function invalid(message) {
  return new HubError(ErrorCodes.VALIDATION_ERROR, message, 400)
}

export function assertUuid(value, label) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw invalid(`${label} must be a UUID`)
  return value
}

export function assertSlug(value, label) {
  if (typeof value !== 'string' || !SLUG_RE.test(value)) throw invalid(`${label} must be a slug`)
  return value
}

export function assertRequestId(value, label = 'requestId') {
  if (typeof value !== 'string' || !REQUEST_ID_RE.test(value)) throw invalid(`${label} must be 1-128 characters of [A-Za-z0-9._:-]`)
  return value
}

export function assertSessionId(value, label = 'sessionId') {
  if (typeof value !== 'string' || !SESSION_ID_RE.test(value)) throw invalid(`${label} is invalid`)
  return value
}

export function assertWorkspaceId(value, label = 'workspaceId') {
  if (typeof value !== 'string' || !WORKSPACE_ID_RE.test(value)) throw invalid(`${label} is invalid`)
  return value
}

/**
 * Validate a human text field.
 * @param {unknown} value
 * @param {{label: string, max: number, min?: number, multiline?: boolean, trimCheck?: boolean}} options
 */
export function assertText(value, options) {
  const { label, max, min = 1, multiline = false, trimCheck = false } = options
  if (typeof value !== 'string') throw invalid(`${label} must be a string`)
  const length = codePointLength(value)
  if (length < min || length > max) throw invalid(`${label} must be ${min}-${max} characters`)
  // Multiline text keeps tab/newline but rejects carriage return.
  const forbidden = multiline ? /[\u0000-\u0008\u000B-\u001F\u007F]/ : /[\u0000-\u001F\u007F]/
  if (forbidden.test(value)) throw invalid(`${label} contains forbidden control characters`)
  // Reject bidi controls and zero-width format characters so plain-text fields
  // cannot visually spoof other content.
  if (FORMAT_CHAR_RE.test(value)) {
    FORMAT_CHAR_RE.lastIndex = 0
    throw invalid(`${label} contains forbidden formatting characters`)
  }
  FORMAT_CHAR_RE.lastIndex = 0
  if (trimCheck && value.trim().length === 0) throw invalid(`${label} must not be blank`)
  return value
}

/**
 * Validate a map of ACP session configuration option values (configId ->
 * string | boolean) supplied for one member. `null`/`undefined` are returned
 * unchanged so callers can distinguish "clear" from "absent".
 */
export function normalizeAcpConfig(value) {
  if (value === null || value === undefined) return value
  if (!isPlainObject(value)) throw invalid('acpConfig must be an object')
  const keys = Object.keys(value)
  if (keys.length > ACP_CONFIG_MAX_ENTRIES) {
    throw invalid(`acpConfig has too many entries (max ${ACP_CONFIG_MAX_ENTRIES})`)
  }
  const out = {}
  for (const key of keys) {
    if (!ACP_CONFIG_KEY_RE.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw invalid('acpConfig contains an invalid option id')
    }
    const item = value[key]
    if (typeof item === 'boolean') {
      out[key] = item
      continue
    }
    if (typeof item === 'string') {
      out[key] = assertText(item, { label: `acpConfig.${key}`, min: 0, max: 256 })
      continue
    }
    throw invalid(`acpConfig.${key} must be a string or boolean`)
  }
  return out
}

/** Reject any key of `obj` not present in `allowed`. */
export function rejectUnknownFields(obj, allowed, label = 'body') {
  if (!isPlainObject(obj)) throw invalid(`${label} must be an object`)
  const allow = new Set(allowed)
  for (const key of Object.keys(obj)) {
    if (!allow.has(key)) throw invalid(`unknown field: ${key.length > 64 ? `${key.slice(0, 64)}…` : key}`)
  }
  return obj
}

/** Code-point-safe truncation to at most `max` characters (never splits a surrogate pair). */
export function truncateChars(text, max) {
  if (typeof text !== 'string') return ''
  if (max <= 0) return ''
  const chars = [...text]
  return chars.length > max ? chars.slice(0, max).join('') : text
}

export function truncateToUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const chars = [...text]
  let out = ''
  let bytes = 0
  for (const ch of chars) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > maxBytes) break
    out += ch
    bytes += size
  }
  return out
}

const SECRET_KEY_SOURCE = '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|credential|authorization|cookie|private[_-]?key)'
const SECRET_PATTERNS = [
  // PEM private key blocks.
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    rep: () => '[REDACTED PEM]',
  },
  // Authorization header-style values (optionally Bearer).
  {
    re: /(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s"',;]+/gi,
    rep: (match, prefix) => `${prefix}[REDACTED]`,
  },
  // Standalone Bearer tokens.
  {
    re: /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    rep: (match, prefix) => `${prefix}[REDACTED]`,
  },
  // Common token prefixes (OpenAI/GitHub/Slack/AWS-style keys).
  {
    re: /\b(sk-|ghp_|gho_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}\b/g,
    rep: (match, prefix) => `${prefix}[REDACTED]`,
  },
  // URL userinfo (user:password@host) must be redacted as a whole before any
  // path-shaped cleanup can split it and leave the password behind. Covers
  // scheme URLs and protocol-relative `//host`, multiple `@`, and unescaped
  // `/` inside userinfo (match greedily up to the last `@` before whitespace,
  // quotes, `?` or `#`).
  {
    re: /((?:[a-z][a-z0-9+.-]*:)?\/\/)[^\s"'?#]*@/gi,
    rep: (match, prefix) => `${prefix}[REDACTED]@`,
  },
  // URL query parameters.
  {
    re: new RegExp(`([?&][A-Za-z0-9_.-]*${SECRET_KEY_SOURCE}[A-Za-z0-9_.-]*=)[^&#\\s]+`, 'gi'),
    rep: (match, prefix) => `${prefix}[REDACTED]`,
  },
  // Cookie / Set-Cookie header values: redact every cookie pair on the line.
  {
    re: /\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]*/gi,
    rep: (match, prefix) => `${prefix}[REDACTED]`,
  },
  // Key/value forms, including double/single-quoted JSON-style keys and values.
  {
    re: new RegExp(`(["']?[A-Za-z0-9_.-]*${SECRET_KEY_SOURCE}[A-Za-z0-9_.-]*["']?\\s*[:=]\\s*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s"',;}]+)`, 'gi'),
    rep: (match, prefix) => `${prefix}[REDACTED]`,
  },
]

/** Redact credentials and tokens before anything reaches a local log file. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  let out = text
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern.re, pattern.rep)
  }
  return out
}

const SAFE_LOG_MAX = 160

/**
 * Single-line sanitized display/log text: credentials and paths redacted,
 * formatting/control characters removed, bounded length.
 */
export function sanitizeLogLine(value, fallback = '执行失败', max = SAFE_LOG_MAX) {
  let text = typeof value === 'string' ? value : (value && typeof value.message === 'string' ? value.message : '')
  text = text.replace(/\r?\n[\s\S]*$/, '')
  // Remove invisible format characters before secret matching: a zero-width
  // character between a key and ':' must not let the value bypass redaction.
  text = stripFormatChars(text)
  text = redactSecrets(text)
  // Keep scheme/host readable while replacing URL paths, then redact generic
  // filesystem paths. Avoid re-matching the `//` of a URL scheme.
  text = text.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/'"`]*)(\/[^\s'"`]*)?/gi,
    (match, scheme, host, urlPath) => {
      if (!urlPath) return match
      if (!host || /^[A-Za-z]:$/.test(host)) return `${scheme}[路径]`
      return `${scheme}${host}[路径]`
    },
  )
  // Windows drive paths, then Unix-style absolute paths. The latter allows a
  // single '/' after ':' (cwd:/path) while skipping the '//' of URL schemes.
  text = text.replace(/(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s:'"`]*/g, '[路径]')
  text = text.replace(/(^|[^\w/])(\/(?!\/)[^\s:'"`]+)/g, '$1[路径]')
  text = stripFormatChars(text).replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (!text) return fallback
  const limit = Number.isInteger(max) && max > 0 ? max : SAFE_LOG_MAX
  if (codePointLength(text) <= limit) return text
  return `${truncateChars(text, Math.max(0, limit - 3))}...`
}

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

/** Unified queue ordering key: persisted queued.seq first, then turn.seq, else 0. */
export function queuedSeq(turn) {
  if (Number.isFinite(turn?.queued?.seq)) return turn.queued.seq
  if (Number.isFinite(turn?.seq)) return turn.seq
  return 0
}

/** Human-readable reason when a room cannot execute, or null when it can. */
export function roomFailure(snapshot) {
  if (!snapshot) return '房间不可用'
  if (snapshot.workspaceState === 'unavailable') return '工作区状态不可用，轮次未执行'
  if (snapshot.readonly) {
    return typeof snapshot.readonly.message === 'string' && snapshot.readonly.message
      ? snapshot.readonly.message
      : '房间只读，无法执行'
  }
  if (snapshot.locked) return '服务已锁定，无法执行'
  return null
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Return the lowercased single header value, or undefined. */
export function headerValue(headers, name) {
  const raw = headers?.[name.toLowerCase()]
  if (Array.isArray(raw)) return raw[0]
  return typeof raw === 'string' ? raw : undefined
}
