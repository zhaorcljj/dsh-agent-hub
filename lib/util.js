/** Small pure helpers shared across the Agent Hub host plugin. */
import { randomUUID } from 'node:crypto'
import { HubError, ErrorCodes } from './errors.js'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
export const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
export const WORKSPACE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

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
  const forbidden = multiline ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/ : /[\u0000-\u001F\u007F]/
  if (forbidden.test(value)) throw invalid(`${label} contains forbidden control characters`)
  if (trimCheck && value.trim().length === 0) throw invalid(`${label} must not be blank`)
  return value
}

/** Reject any key of `obj` not present in `allowed`. */
export function rejectUnknownFields(obj, allowed, label = 'body') {
  if (!isPlainObject(obj)) throw invalid(`${label} must be an object`)
  const allow = new Set(allowed)
  for (const key of Object.keys(obj)) {
    if (!allow.has(key)) throw invalid(`unknown field: ${key}`)
  }
  return obj
}

export function ensureArray(value, label) {
  if (!Array.isArray(value)) throw invalid(`${label} must be an array`)
  return value
}

export function assertStringArray(value, label) {
  ensureArray(value, label)
  for (const item of value) {
    if (typeof item !== 'string') throw invalid(`${label} must contain strings`)
  }
  return value
}

export function assertPositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw invalid(`${label} must be a positive integer`)
  return value
}

export function assertNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw invalid(`${label} must be a non-negative integer`)
  return value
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

const SECRET_PATTERNS = [
  /(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s"',;]+/gi,
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|credential)\s*[:=]\s*)[^\s"',;]+/gi,
  /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(sk-)[A-Za-z0-9_-]{8,}\b/g,
]

/** Redact credentials and tokens before anything reaches a local log file. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  let out = text
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix) => `${prefix ?? ''}[REDACTED]`)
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

/** Strip undefined values from a shallow object. */
export function compact(obj) {
  const out = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value
  }
  return out
}
