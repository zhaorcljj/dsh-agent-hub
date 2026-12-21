/** Small pure helpers shared across the Agent Hub host plugin. */
import { randomUUID } from 'node:crypto'
import { HubError, ErrorCodes } from './errors.js'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
export const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
// Reject path-traversal shapes ("." / ".." / embedded "..") while keeping the
// documented character set for real workspace ids.
export const WORKSPACE_ID_RE = /^(?!\.{1,2}$)(?!.*\.\.)[A-Za-z0-9._:-]{1,128}$/

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function codePointLength(value) {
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
  // Multiline text keeps tab/newline but rejects carriage return (KC CR-07).
  const forbidden = multiline ? /[\u0000-\u0008\u000B-\u001F\u007F]/ : /[\u0000-\u001F\u007F]/
  if (forbidden.test(value)) throw invalid(`${label} contains forbidden control characters`)
  // Reject bidi controls and zero-width format characters so plain-text fields
  // cannot visually spoof other content (QS SEC-07).
  if (/[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/.test(value)) {
    throw invalid(`${label} contains forbidden formatting characters`)
  }
  if (trimCheck && value.trim().length === 0) throw invalid(`${label} must not be blank`)
  return value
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

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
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
