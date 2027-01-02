/**
 * Host HTTP API for DSH Agent Hub.
 *
 * All routes share the `/agent-hub` prefix and return `{ ok: true, data }` or
 * `{ ok: false, error: { code, message, details? } }`. Every `/agent-hub/api/*`
 * request must come from the local owner; input is strictly schema checked and
 * side-effecting requests carry an idempotency key.
 */
import { HubError, ErrorCodes, errorBody, toHttpError } from './errors.js'
import { acpAgentDefinition } from './acp-agents.js'
import { IdempotencyBudget } from './idempotency-budget.js'
import { resolveDshModelSelection } from './models.js'
import { createHash } from 'node:crypto'
import {
  REQUEST_ID_RE,
  assertRequestId,
  assertSessionId,
  assertSlug,
  assertText,
  assertUuid,
  assertWorkspaceId,
  byteLength,
  headerValue,
  isPermissionTier,
  isPlainObject,
  MODEL_EFFORT_RE,
  normalizeAcpConfig,
  PERMISSION_TIERS,
  rejectUnknownFields,
} from './util.js'

const PREFIX = '/agent-hub'
const MAX_BODY_BYTES = 1024 * 1024
const BODY_TIMEOUT_MS = 30000
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const IDEMPOTENCY_MAX_PER_ROUTE = 1000
const IDEMPOTENCY_MAX_RESPONSE_BYTES = 1024 * 1024
const IDEMPOTENCY_MAX_BYTES_PER_ROUTE = 16 * 1024 * 1024
const MAX_REQUEST_BODY_TEXT = 20000
const MAX_PERSONA_BYTES = 8192

const EXECUTION_MODES = new Set(['serial', 'parallel'])
const HOME_SCOPES = new Set(['project', 'room'])
const SENSITIVE_RESPONSE_KEYS = new Set([
  'resolvedPath',
  'workspacePath',
  'homeDir',
  'path',
  'cwd',
  'env',
  'stderr',
  'stdout',
  'diagnostic',
  'diagnosticLog',
  'authHint',
  'token',
  'password',
  'secret',
  'authorization',
  'cookie',
])

const MAX_BODY_DEPTH = 64

function stableStringify(value, depth = 0, seen = new Set()) {
  if (depth > MAX_BODY_DEPTH) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, 'request body is too deeply nested', 400)
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (seen.has(value)) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, 'request body contains a circular reference', 400)
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return `[${value.map(item => stableStringify(item, depth + 1, seen)).join(',')}]`
    }
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key], depth + 1, seen)}`).join(',')}}`
  } finally {
    seen.delete(value)
  }
}

function bodyHashOf(value) {
  return createHash('sha256').update(stableStringify(value === undefined ? null : value)).digest('hex')
}

/** Responses carrying local paths, environment or secret-like fields are never cached. */
function isSensitiveResponse(value, depth = 0, seen = new Set()) {
  if (value === null || typeof value !== 'object') return false
  if (depth > 8 || seen.has(value)) return true
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.some(item => isSensitiveResponse(item, depth + 1, seen))
    }
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_RESPONSE_KEYS.has(key)) return true
      if (isSensitiveResponse(item, depth + 1, seen)) return true
    }
    return false
  } finally {
    seen.delete(value)
  }
}

function validateTitle(value, label = 'title') {
  return assertText(value, { label, min: 1, max: 100, trimCheck: true })
}

function validateName(value, label = 'name') {
  return assertText(value, { label, min: 1, max: 100, trimCheck: true })
}

function validateShortLabel(value, label) {
  return assertText(value, { label, min: 1, max: 100, trimCheck: true })
}

function validatePersona(value, label = 'personaOverride') {
  if (typeof value !== 'string') throw new HubError(ErrorCodes.VALIDATION_ERROR, `${label} must be a string`, 400)
  if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(value)) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, `${label} must not contain control characters`, 400)
  }
  if (/[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/.test(value)) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, `${label} must not contain bidi or zero-width characters`, 400)
  }
  if (value.trim().length === 0) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, `${label} must not be blank`, 400)
  }
  if (byteLength(value) > MAX_PERSONA_BYTES) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, `${label} is too long`, 400)
  }
  return value
}

function validateText(value, label, { max = MAX_REQUEST_BODY_TEXT } = {}) {
  return assertText(value, { label, min: 1, max, multiline: true, trimCheck: true })
}

function validateModel(value, { nullable = false } = {}) {
  if (value === null && nullable) return null
  if (!isPlainObject(value)) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'model must be an object', 400)
  rejectUnknownFields(value, ['id', 'provider', 'effort'], 'model')
  const out = { id: assertText(value.id, { label: 'model.id', min: 1, max: 200, trimCheck: true }) }
  if (value.provider !== undefined) {
    out.provider = assertText(value.provider, { label: 'model.provider', min: 1, max: 100, trimCheck: true })
  }
  if (value.effort !== undefined) {
    if (typeof value.effort !== 'string' || !MODEL_EFFORT_RE.test(value.effort)) {
      throw new HubError(ErrorCodes.VALIDATION_ERROR, 'model.effort is invalid', 400)
    }
    out.effort = value.effort
  }
  return out
}

function validateTier(value, label = 'permissionTier') {
  if (typeof value !== 'string' || !isPermissionTier(value)) {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, `${label} must be one of ${PERMISSION_TIERS.join(', ')}`, 400)
  }
  return value
}

function validateSettings(value) {
  if (!isPlainObject(value)) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'settings must be an object', 400)
  rejectUnknownFields(value, ['historyWindow', 'homeScope', 'executionMode'], 'settings')
  const out = {}
  if (value.historyWindow !== undefined) {
    if (!Number.isInteger(value.historyWindow) || value.historyWindow < 1 || value.historyWindow > 500) {
      throw new HubError(ErrorCodes.VALIDATION_ERROR, 'settings.historyWindow must be an integer between 1 and 500', 400)
    }
    out.historyWindow = value.historyWindow
  }
  if (value.homeScope !== undefined) {
    if (typeof value.homeScope !== 'string' || !HOME_SCOPES.has(value.homeScope)) {
      throw new HubError(ErrorCodes.VALIDATION_ERROR, "settings.homeScope must be 'project' or 'room'", 400)
    }
    out.homeScope = value.homeScope
  }
  if (value.executionMode !== undefined) {
    if (typeof value.executionMode !== 'string' || !EXECUTION_MODES.has(value.executionMode)) {
      throw new HubError(ErrorCodes.VALIDATION_ERROR, "settings.executionMode must be 'serial' or 'parallel'", 400)
    }
    out.executionMode = value.executionMode
  }
  return out
}

function assertQueryKeys(searchParams, allowed) {
  for (const key of searchParams.keys()) {
    if (!allowed.includes(key)) throw new HubError(ErrorCodes.VALIDATION_ERROR, `unknown query parameter: ${key.slice(0, 64)}`, 400)
  }
}

function parseNonNegativeInt(text, label) {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new HubError(ErrorCodes.VALIDATION_ERROR, `${label} must be a non-negative integer`, 400)
  const value = Number(text)
  if (!Number.isSafeInteger(value)) throw new HubError(ErrorCodes.VALIDATION_ERROR, `${label} is too large`, 400)
  return value
}

function writeJson(res, status, body) {
  const text = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    let timer = null
    const onData = chunk => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        const error = new HubError(ErrorCodes.PAYLOAD_TOO_LARGE, 'request body is too large', 413)
        error.closeConnection = true
        finish(error)
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      finish(undefined, Buffer.concat(chunks).toString('utf8'))
    }
    const onError = () => finish(new HubError(ErrorCodes.VALIDATION_ERROR, 'request body could not be read', 400))
    const onAborted = () => finish(new HubError(ErrorCodes.VALIDATION_ERROR, 'request was aborted', 400))
    const finish = (error, value) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      timer = null
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      req.removeListener('aborted', onAborted)
      if (error) reject(error)
      else resolve(value)
    }
    timer = setTimeout(() => {
      const error = new HubError(ErrorCodes.VALIDATION_ERROR, 'request body timed out', 400)
      error.closeConnection = true
      finish(error)
    }, BODY_TIMEOUT_MS)
    timer.unref?.()
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      const error = new HubError(ErrorCodes.PAYLOAD_TOO_LARGE, 'request body is too large', 413)
      error.closeConnection = true
      finish(error)
      return
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
}

function assertJsonContentType(req, rawBody) {
  const raw = headerValue(req.headers, 'content-type')
  // Empty bodies carry nothing to parse, so a missing Content-Type is harmless.
  // A non-empty body always requires application/json (+json); this closes the
  // depth-in-defense early-return path for cross-site simple requests.
  const hasContent = typeof rawBody === 'string' && rawBody.trim().length > 0
  if (raw === undefined || raw === null) {
    if (!hasContent) return
    throw new HubError(ErrorCodes.VALIDATION_ERROR, 'Content-Type must be application/json', 400)
  }
  const essence = String(raw).split(';')[0].trim().toLowerCase()
  if (essence.length === 0) {
    if (!hasContent) return
    throw new HubError(ErrorCodes.VALIDATION_ERROR, 'Content-Type must be application/json', 400)
  }
  if (essence === 'application/json' || essence.endsWith('+json')) return
  throw new HubError(ErrorCodes.VALIDATION_ERROR, 'Content-Type must be application/json', 400)
}

// Reject an obvious non-JSON content type before consuming a declared non-empty
// body. Requests without a Content-Length (chunked) keep the after-read check
// so an empty body stays harmless.
function preflightJsonContentType(req) {
  const declared = req.headers['content-length']
  if (declared === undefined) return
  const length = Number(declared)
  if (!Number.isFinite(length) || length <= 0) return
  const raw = headerValue(req.headers, 'content-type')
  const essence = raw === undefined || raw === null ? '' : String(raw).split(';')[0].trim().toLowerCase()
  if (essence.length > 0 && (essence === 'application/json' || essence.endsWith('+json'))) return
  // Reject before reading the body and ask respondError to close the
  // connection after sending the response, so an unconsumed/slow body does not
  // keep the socket or request stream alive.
  const error = new HubError(ErrorCodes.VALIDATION_ERROR, 'Content-Type must be application/json', 400)
  error.closeConnection = true
  throw error
}

function parseJsonObject(raw) {
  if (raw.trim().length === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HubError(ErrorCodes.VALIDATION_ERROR, 'request body must be valid JSON', 400)
  }
  if (!isPlainObject(parsed)) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'request body must be a JSON object', 400)
  return parsed
}

export class HubHttp {
  /**
   * @param {{ store: any, definitions: any, probe: any, handoff: any, config: any, log: any }} deps
   */
  constructor({ store, definitions, probe, handoff, acpDetector, config, log, getModelCatalog, getRuntime }) {
    this.store = store
    this.definitions = definitions
    this.probe = probe
    this.handoff = handoff
    this.acpDetector = acpDetector
    this.config = config
    this.log = log
    this.getModelCatalog = typeof getModelCatalog === 'function' ? getModelCatalog : null
    this.getRuntime = typeof getRuntime === 'function' ? getRuntime : null
    this.idempotencyBudget = store && store.idempotencyBudget instanceof IdempotencyBudget
      ? store.idempotencyBudget
      : new IdempotencyBudget()
    this.cache = new Map()
    const clearCache = this.cache.clear.bind(this.cache)
    this.cache.clear = () => {
      for (const [routeKey, bucket] of this.cache) {
        for (const key of bucket.keys()) {
          this.idempotencyBudget.remove(this.idempotencyToken(routeKey, key))
        }
      }
      clearCache()
    }
    this.inflight = new Map()
    this.acpConfigProbeInFlight = new Map()
    this.acpConfigProbeCache = new Map()
    this.acpConfigProbeActive = 0
    this.acpDiscoverInFlight = null
    this.acpDiscoverLastForceAt = 0
  }

  idempotencyToken(routeKey, key) {
    return `http:idempotency:${routeKey}\u0000${key}`
  }

  purgeIdempotencyForPrefix(pathPrefix) {
    let removed = false
    for (const [routeKey, bucket] of this.cache) {
      for (const [key, entry] of bucket) {
        if (typeof entry.path !== 'string') continue
        if (entry.path !== pathPrefix && !entry.path.startsWith(`${pathPrefix}/`)) continue
        bucket.delete(key)
        this.idempotencyBudget.remove(this.idempotencyToken(routeKey, key))
        removed = true
      }
      if (bucket.size === 0) this.cache.delete(routeKey)
    }
    return removed
  }

  async definitionById(id) {
    if (!this.definitions || typeof this.definitions.snapshot !== 'function') {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'definitions service is unavailable', 503)
    }
    const snapshot = await this.definitions.snapshot()
    return snapshot?.raw?.find(item => item?.id === id) ?? null
  }

  async memberDefinition(roomId, memberId) {
    if (!this.store || typeof this.store.memberDefinitionId !== 'function') return null
    const definitionId = await this.store.memberDefinitionId(roomId, memberId)
    if (!definitionId) return null
    return this.definitionById(definitionId)
  }

  async validateMemberModel(model, definition) {
    if (model === null || model === undefined) return model
    if (!definition) throw new HubError(ErrorCodes.NOT_FOUND, 'definition not found', 404)
    if (definition.type === 'acp') {
      if (model.effort !== undefined) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'model.effort is not supported for ACP members; use acpConfig', 400)
      }
      if (!Array.isArray(definition.models) || !definition.models.some(item => item.id === model.id)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'model is not declared by this definition', 400)
      }
      return model
    }
    if (definition.type !== 'dsh') return model
    if (!this.getModelCatalog) {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'DSH model catalog is unavailable', 503)
    }
    let catalog
    try {
      catalog = await this.getModelCatalog()
    } catch {
      throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'DSH model catalog is unavailable', 503)
    }
    const resolved = resolveDshModelSelection(catalog, model)
    if (!resolved.ok) throw new HubError(ErrorCodes.VALIDATION_ERROR, resolved.message, 400)
    return resolved.model
  }

  /** Build the webServer prefix handler. */
  handler() {
    return (req, res, peer) => this.handle(req, res, peer)
  }

  async handle(req, res, peer) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      writeJson(res, 400, errorBody(ErrorCodes.VALIDATION_ERROR, 'invalid request URL'))
      return
    }
    const pathname = url.pathname
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) {
      writeJson(res, 404, errorBody(ErrorCodes.NOT_FOUND, 'not found'))
      return
    }
    const path = pathname.slice(PREFIX.length) || '/'
    try {
      if (!path.startsWith('/api/')) {
        throw new HubError(ErrorCodes.NOT_FOUND, 'not found', 404)
      }
      if (!peer || !peer.principal || peer.principal.kind !== 'owner') {
        throw new HubError(ErrorCodes.FORBIDDEN, 'owner permission required', 403)
      }
      await this.dispatch(req, res, url, path, peer)
    } catch (error) {
      this.respondError(res, req, path, error)
    }
  }

  respondError(res, req, path, error) {
    const mapped = toHttpError(error)
    if (mapped.status >= 500) {
      try {
        this.log?.error?.(`http ${req.method} ${path} failed code=${mapped.body?.error?.code ?? 'unknown'} reason=${error?.code ?? error?.name ?? 'error'}`)
      } catch {
        // logging must never break responses
      }
    }
    if (error && error.closeConnection && res && !res.headersSent) {
      try { res.setHeader('connection', 'close') } catch { /* ignore */ }
    }
    if (!res.headersSent) {
      if (error && error.closeConnection) {
        // Drain the unread request body instead of destroying the request the
        // moment the response finishes. Destroying it can reset the socket
        // before the 413/400 response is delivered on some stacks (notably
        // Windows TCP), losing both the status line and the close header.
        try { req?.on?.('error', () => {}) } catch { /* ignore */ }
        try { req?.resume?.() } catch { /* ignore */ }
      }
      writeJson(res, mapped.status, mapped.body)
    }
    else res.end()
  }

  async dispatch(req, res, url, path, peer) {
    const method = (req.method ?? 'GET').toUpperCase()
    const routes = this.routes(url)
    const matches = routes.filter(route => route.re.test(path))
    if (matches.length === 0) throw new HubError(ErrorCodes.NOT_FOUND, 'not found', 404)
    const route = matches.find(item => item.method === method)
    if (!route) throw new HubError(ErrorCodes.METHOD_NOT_ALLOWED, 'method not allowed', 405)
    const match = route.re.exec(path)
    const params = match.groups ?? {}
    if (!route.allowQuery) assertQueryKeys(url.searchParams, [])

    const hasBody = method === 'POST' || method === 'PATCH' || method === 'DELETE'
    let body = {}
    if (hasBody) {
      preflightJsonContentType(req)
      const raw = await readBody(req)
      assertJsonContentType(req, raw)
      body = parseJsonObject(raw)
    }
    if (body.requestId !== undefined && typeof body.requestId !== 'string') {
      throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId must be a string', 400)
    }

    const headerKey = headerValue(req.headers, 'idempotency-key')
    let key
    if (headerKey !== undefined && headerKey !== null && String(headerKey).trim().length > 0) {
      const candidate = String(headerKey).trim()
      if (!REQUEST_ID_RE.test(candidate)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'Idempotency-Key is invalid', 400)
      }
      key = candidate
    }
    if (method === 'POST' || method === 'DELETE') {
      if (key !== undefined && body.requestId !== undefined && body.requestId !== key) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId does not match Idempotency-Key header', 400)
      }
      if (key === undefined && typeof body.requestId === 'string') key = body.requestId
      if (key !== undefined) assertRequestId(key)
    }

    const execute = async () => {
      const data = await route.run({ req, res, url, path, params, body, key })
      return data
    }

    if (key !== undefined && (method === 'POST' || method === 'DELETE') && !route.noCache) {
      const cacheKey = typeof route.template === 'string' ? `${method} ${route.template}` : `${method} ${path}`
      const result = await this.runIdempotent(cacheKey, `${path}\u0000${key}`, body, execute, { path })
      writeJson(res, 200, { ok: true, data: result })
      return
    }
    const data = await execute()
    writeJson(res, 200, { ok: true, data })
  }

  async runIdempotent(routeKey, key, body, execute, meta = {}) {
    const hash = bodyHashOf(body)
    const fullKey = `${routeKey}\u0000${key}`
    const token = this.idempotencyToken(routeKey, key)
    const nowMs = Date.now()
    this.sweepIdempotency(nowMs)
    const bucket = this.cache.get(routeKey)
    if (bucket) {
      const entry = bucket.get(key)
      if (entry) {
        if (nowMs - entry.at > IDEMPOTENCY_TTL_MS) {
          bucket.delete(key)
          this.idempotencyBudget.remove(token)
        } else {
          if (hash !== entry.hash) {
            throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'idempotency key reused with a different request body', 409)
          }
          bucket.delete(key)
          bucket.set(key, entry)
          this.idempotencyBudget.touch(token)
          return entry.data
        }
      }
    }
    const pending = this.inflight.get(fullKey)
    if (pending) {
      if (hash !== pending.hash) {
        throw new HubError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'idempotency key reused with a different request body', 409)
      }
      return pending.promise
    }
    const promise = (async () => {
      const data = await execute()
      if (isSensitiveResponse(data)) return data
      let bytes
      try {
        bytes = Buffer.byteLength(JSON.stringify(data ?? null), 'utf8')
      } catch {
        return data
      }
      if (bytes > IDEMPOTENCY_MAX_RESPONSE_BYTES) return data
      let map = this.cache.get(routeKey)
      if (!map) {
        map = new Map()
        this.cache.set(routeKey, map)
      }
      if (map.has(key)) {
        map.delete(key)
        this.idempotencyBudget.remove(token)
      }
      const entry = { hash, data, at: Date.now(), bytes, ...(typeof meta.path === 'string' ? { path: meta.path } : {}) }
      map.set(key, entry)
      while (map.size > IDEMPOTENCY_MAX_PER_ROUTE) {
        const oldest = map.keys().next().value
        map.delete(oldest)
        this.idempotencyBudget.remove(this.idempotencyToken(routeKey, oldest))
      }
      let total = 0
      for (const item of map.values()) total += typeof item.bytes === 'number' ? item.bytes : 0
      while (map.size > 1 && total > IDEMPOTENCY_MAX_BYTES_PER_ROUTE) {
        const oldestKey = map.keys().next().value
        const oldest = map.get(oldestKey)
        total -= typeof oldest.bytes === 'number' ? oldest.bytes : 0
        map.delete(oldestKey)
        this.idempotencyBudget.remove(this.idempotencyToken(routeKey, oldestKey))
      }
      this.idempotencyBudget.add(token, bytes, {
        evictable: true,
        onEvict: () => {
          const currentBucket = this.cache.get(routeKey)
          if (currentBucket?.get(key) === entry) {
            currentBucket.delete(key)
            if (currentBucket.size === 0) this.cache.delete(routeKey)
          }
        },
      })
      this.sweepIdempotency(Date.now())
      return data
    })()
    this.inflight.set(fullKey, { hash, promise })
    try {
      return await promise
    } finally {
      this.inflight.delete(fullKey)
    }
  }

  /** Drop expired idempotency entries and empty per-route buckets. */
  sweepIdempotency(nowMs) {
    for (const [routeKey, bucket] of this.cache) {
      for (const [key, entry] of bucket) {
        if (nowMs - entry.at > IDEMPOTENCY_TTL_MS) {
          bucket.delete(key)
          this.idempotencyBudget.remove(this.idempotencyToken(routeKey, key))
        }
      }
      if (bucket.size === 0) this.cache.delete(routeKey)
    }
  }

  routes(url) {
    const store = this.store
    const definitions = this.definitions
    const probe = this.probe
    const handoff = this.handoff
    const config = this.config

    const getRoom = async (params, url) => {
      const roomId = assertUuid(params.roomId, 'roomId')
      assertQueryKeys(url.searchParams, ['sinceSeq', 'limit'])
      const opts = {}
      const since = url.searchParams.get('sinceSeq')
      if (since !== null) opts.sinceSeq = parseNonNegativeInt(since, 'sinceSeq')
      const limit = url.searchParams.get('limit')
      if (limit !== null) {
        opts.limit = parseNonNegativeInt(limit, 'limit')
        if (opts.limit < 1 || opts.limit > 500) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'limit must be between 1 and 500', 400)
        }
      }
      return store.getRoomView(roomId, opts)
    }

    const createRoom = async ({ body, key }) => {
      rejectUnknownFields(body, ['workspaceId', 'title', 'settings', 'requestId'], 'body')
      const workspaceId = assertWorkspaceId(body.workspaceId, 'workspaceId')
      const title = body.title === undefined ? undefined : validateTitle(body.title)
      const settings = body.settings === undefined ? undefined : validateSettings(body.settings)
      return store.createRoom({ workspaceId, title, settings, requestId: key })
    }

    const patchRoom = async ({ params, body }) => {
      rejectUnknownFields(body, ['title', 'settings'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      const patch = {}
      if (body.title !== undefined) patch.title = validateTitle(body.title)
      if (body.settings !== undefined) patch.settings = validateSettings(body.settings)
      return store.patchRoom(roomId, patch)
    }

    const deleteRoom = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['requestId'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      const result = await store.deleteRoom(roomId, { requestId: key })
      this.purgeIdempotencyForPrefix(`/api/rooms/${roomId}`)
      return result
    }

    const addMember = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['definitionId', 'name', 'roleTag', 'model', 'acpConfig', 'permissionTier', 'personaOverride', 'requestId'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      const input = { definitionId: assertSlug(body.definitionId, 'definitionId') }
      if (body.name !== undefined) input.name = validateName(body.name)
      if (body.roleTag !== undefined) input.roleTag = validateShortLabel(body.roleTag, 'roleTag')
      if (body.model !== undefined) input.model = validateModel(body.model)
      if (body.acpConfig !== undefined) {
        const acpConfig = normalizeAcpConfig(body.acpConfig)
        if (acpConfig !== null && acpConfig !== undefined) input.acpConfig = acpConfig
      }
      if (body.permissionTier !== undefined) input.permissionTier = validateTier(body.permissionTier)
      if (body.personaOverride !== undefined) input.personaOverride = validatePersona(body.personaOverride)
      const definition = await this.definitionById(input.definitionId)
      if (!definition) throw new HubError(ErrorCodes.NOT_FOUND, 'definition not found', 404)
      if (input.model !== undefined) input.model = await this.validateMemberModel(input.model, definition)
      if (input.acpConfig !== undefined && definition.type !== 'acp') {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'acpConfig is only supported for ACP members', 400)
      }
      return store.addMember(roomId, input, { requestId: key })
    }

    const updateMember = async ({ params, body }) => {
      rejectUnknownFields(body, ['name', 'roleTag', 'model', 'acpConfig', 'permissionTier', 'personaOverride'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      const memberId = assertUuid(params.memberId, 'memberId')
      const patch = {}
      if (body.name !== undefined) patch.name = validateName(body.name)
      if (body.roleTag !== undefined) patch.roleTag = validateShortLabel(body.roleTag, 'roleTag')
      if (body.model !== undefined) patch.model = validateModel(body.model, { nullable: true })
      if (body.acpConfig !== undefined) patch.acpConfig = normalizeAcpConfig(body.acpConfig)
      if (body.permissionTier !== undefined) patch.permissionTier = validateTier(body.permissionTier)
      if (body.personaOverride !== undefined) patch.personaOverride = validatePersona(body.personaOverride)
      if (body.model !== undefined || body.acpConfig !== undefined) {
        const definition = await this.memberDefinition(roomId, memberId)
        if (!definition) throw new HubError(ErrorCodes.NOT_FOUND, 'member or definition not found', 404)
        if (body.model !== undefined) patch.model = await this.validateMemberModel(patch.model, definition)
        if (patch.acpConfig !== undefined && definition.type !== 'acp') {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'acpConfig is only supported for ACP members', 400)
        }
      }
      return store.updateMember(roomId, memberId, patch)
    }

    const getModels = async () => {
      if (!this.getModelCatalog) {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'DSH model catalog is unavailable', 503)
      }
      try {
        return await this.getModelCatalog()
      } catch {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'DSH model catalog is unavailable', 503)
      }
    }

    const getAcpConfigOptions = async ({ params, body }) => {
      rejectUnknownFields(body, ['definitionId'], 'body')
      if (store.locked) {
        throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, store.lockPayload())
      }
      const roomId = assertUuid(params.roomId, 'roomId')
      const definitionId = assertSlug(body.definitionId, 'definitionId')
      const snapshot = await definitions.snapshot()
      if (snapshot.integrity.paused) {
        throw new HubError(ErrorCodes.DEFINITIONS_UNCONFIRMED, 'definitions 完整性未确认，已暂停探测 ACP 配置', 409, { status: snapshot.integrity.status })
      }
      const definition = snapshot.raw.find(item => item.id === definitionId)
      if (!definition) throw new HubError(ErrorCodes.NOT_FOUND, 'definition not found', 404)
      if (definition.type !== 'acp' || !definition.acp || typeof definition.acp.command !== 'string') {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'definition is not an ACP definition', 400)
      }
      const room = await store.readRoomForRuntime(roomId)
      if (!room) throw new HubError(ErrorCodes.NOT_FOUND, 'room not found', 404)
      if (room.readonly) {
        throw new HubError(ErrorCodes.ROOM_READONLY, room.readonly.message || 'room is readonly', 410)
      }
      if (room.workspaceState === 'unavailable') {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'workspace is unavailable', 503)
      }
      if (room.workspaceState !== 'ok') {
        throw new HubError(
          ErrorCodes.STALE,
          room.workspaceState === 'deleted' ? '所属工作区已被删除，房间只读' : '所属工作区目录缺失，房间只读',
          410,
          { workspaceId: room.room?.workspaceId, workspaceState: room.workspaceState },
        )
      }
      const cwd = room.room?.workspacePath
      if (typeof cwd !== 'string' || cwd.length === 0) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'room workspace is unavailable', 400)
      }
      const runtime = this.getRuntime?.()
      if (!runtime?.acp || typeof runtime.acp.probeConfigOptions !== 'function') {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'ACP runtime is unavailable', 503)
      }
      const cacheKey = `${definitionId}\u0000${cwd}`
      const cached = this.acpConfigProbeCache.get(cacheKey)
      if (cached && Date.now() - cached.at < 30000) return { definitionId, options: cached.options }
      const pending = this.acpConfigProbeInFlight.get(cacheKey)
      if (pending) return pending
      if (this.acpConfigProbeActive >= 4) {
        throw new HubError(ErrorCodes.PROBE_RATE_LIMITED, '并发 ACP 配置探测过多，请稍后重试', 429)
      }
      this.acpConfigProbeActive += 1
      const promise = (async () => {
        try {
          const options = await runtime.acp.probeConfigOptions({ definition, cwd })
          this.acpConfigProbeCache.set(cacheKey, { at: Date.now(), options })
          return { definitionId, options }
        } catch (error) {
          const message = error?.name === 'StartFailure' && typeof error.message === 'string'
            ? error.message
            : 'ACP 配置探测失败'
          throw new HubError(ErrorCodes.ACP_HANDSHAKE_FAILED, message, 400)
        } finally {
          this.acpConfigProbeActive -= 1
          this.acpConfigProbeInFlight.delete(cacheKey)
        }
      })()
      this.acpConfigProbeInFlight.set(cacheKey, promise)
      return promise
    }

    const removeMember = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['requestId'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      const memberId = assertUuid(params.memberId, 'memberId')
      const result = await store.removeMember(roomId, memberId, { requestId: key })
      this.purgeIdempotencyForPrefix(`/api/rooms/${roomId}/members/${memberId}`)
      return result
    }

    const disconnectMember = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['requestId'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      const memberId = assertUuid(params.memberId, 'memberId')
      return store.disconnectMember(roomId, memberId, { requestId: key })
    }

    const postMessage = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['text', 'mentions', 'requestId'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      if (key === undefined) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId is required', 400)
      const text = validateText(body.text, 'text')
      let mentions
      if (body.mentions !== undefined) {
        if (!Array.isArray(body.mentions) || body.mentions.length > 100) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'mentions must be an array of member ids', 400)
        }
        mentions = body.mentions.map((item, index) => assertUuid(item, `mentions[${index}]`))
      }
      return store.postMessage(roomId, { text, mentions, requestId: key })
    }

    const postTurns = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['kind', 'targetMemberIds', 'mode', 'text', 'taskSource', 'retryOf', 'requestId'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      if (key === undefined) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId is required', 400)
      if (body.kind !== 'execution') throw new HubError(ErrorCodes.VALIDATION_ERROR, "kind must be 'execution'", 400)
      if (!Array.isArray(body.targetMemberIds) || body.targetMemberIds.length === 0 || body.targetMemberIds.length > 50) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'targetMemberIds must be a non-empty array', 400)
      }
      const targetMemberIds = body.targetMemberIds.map((item, index) => assertUuid(item, `targetMemberIds[${index}]`))
      let mode
      if (body.mode !== undefined) {
        if (body.mode !== 'serial' && body.mode !== 'parallel') {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, "mode must be 'serial' or 'parallel'", 400)
        }
        mode = body.mode
      }
      const text = body.text === undefined ? undefined : validateText(body.text, 'text')
      let taskSource
      if (body.taskSource !== undefined) {
        if (body.taskSource !== 'user' && body.taskSource !== 'retry') {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, "taskSource must be 'user' or 'retry'", 400)
        }
        taskSource = body.taskSource
      }
      let retryOf
      if (body.retryOf !== undefined) {
        retryOf = assertUuid(body.retryOf, 'retryOf')
        if (taskSource !== 'retry') {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, "retryOf requires taskSource 'retry'", 400)
        }
      }
      return store.postTurns(roomId, {
        kind: 'execution', targetMemberIds, mode, text, taskSource,
        ...(retryOf !== undefined ? { retryOf } : {}),
        requestId: key,
      })
    }

    const stop = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['turnId', 'requestId'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      if (key === undefined) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId is required', 400)
      let turnId
      if (body.turnId !== undefined) turnId = assertUuid(body.turnId, 'turnId')
      return store.stop(roomId, { turnId, requestId: key })
    }

    const confirmRisk = async ({ params, body, key }) => {
      const roomId = assertUuid(params.roomId, 'roomId')
      if (key === undefined) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId is required', 400)
      if (body.kind === 'acp' || body.kind === 'acp-full') {
        rejectUnknownFields(body, ['kind', 'definitionId', 'requestId'], 'body')
        try {
          assertSlug(body.definitionId, 'definitionId')
        } catch (err) {
          if (err && err.code === ErrorCodes.VALIDATION_ERROR) {
            throw new HubError(ErrorCodes.RISK_CONFIRMATION_INVALID, 'definitionId must be a valid slug', 400)
          }
          throw err
        }
      } else if (body.kind === 'parallel') {
        rejectUnknownFields(body, ['kind', 'requestId'], 'body')
      } else {
        throw new HubError(ErrorCodes.RISK_CONFIRMATION_INVALID, 'kind must be acp, acp-full or parallel', 400)
      }
      const payload = body.kind === 'acp'
        ? { kind: 'acp', definitionId: body.definitionId }
        : body.kind === 'acp-full'
          ? { kind: 'acp-full', definitionId: body.definitionId }
          : { kind: 'parallel' }
      return store.confirmRisk(roomId, payload, { requestId: key })
    }

    const decideApproval = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['decision', 'requestId'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      const approvalId = assertUuid(params.approvalId, 'approvalId')
      if (key === undefined) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId is required', 400)
      if (body.decision !== 'allow-once' && body.decision !== 'reject') {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, "decision must be 'allow-once' or 'reject'", 400)
      }
      return store.decideApproval(roomId, approvalId, { decision: body.decision, requestId: key })
    }

    const handoffTargets = async ({ params }) => {
      const roomId = assertUuid(params.roomId, 'roomId')
      return handoff.targets(roomId)
    }

    const postHandoff = async ({ params, body, key }) => {
      rejectUnknownFields(body, ['title', 'body', 'target', 'requestId', 'retryOf'], 'body')
      const roomId = assertUuid(params.roomId, 'roomId')
      if (key === undefined) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'requestId is required', 400)
      let retryOf
      if (body.retryOf !== undefined) retryOf = assertUuid(body.retryOf, 'retryOf')
      const title = validateTitle(body.title)
      assertText(body.body, { label: 'body', min: 1, max: config.handoffMaxBytes, multiline: true, trimCheck: true })
      if (byteLength(body.body) > config.handoffMaxBytes) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'handoff body exceeds handoffMaxBytes', 400)
      }
      if (!isPlainObject(body.target)) throw new HubError(ErrorCodes.VALIDATION_ERROR, 'target must be an object', 400)
      let target
      let acknowledgedAgentPreset
      if (body.target.mode === 'existing') {
        rejectUnknownFields(body.target, ['mode', 'sessionId', 'acknowledgedAgentPreset'], 'target')
        const sessionId = assertSessionId(body.target.sessionId, 'target.sessionId')
        if (body.target.acknowledgedAgentPreset !== undefined) {
          if (typeof body.target.acknowledgedAgentPreset !== 'string' || body.target.acknowledgedAgentPreset.length > 200) {
            throw new HubError(ErrorCodes.VALIDATION_ERROR, 'target.acknowledgedAgentPreset is invalid', 400)
          }
          acknowledgedAgentPreset = body.target.acknowledgedAgentPreset
        }
        target = { mode: 'existing', sessionId }
      } else if (body.target.mode === 'new') {
        rejectUnknownFields(body.target, ['mode', 'agentPreset', 'acknowledgedAgentPreset'], 'target')
        target = { mode: 'new' }
        if (body.target.agentPreset !== undefined) {
          if (typeof body.target.agentPreset !== 'string' || body.target.agentPreset.length === 0 || body.target.agentPreset.length > 200) {
            throw new HubError(ErrorCodes.VALIDATION_ERROR, 'target.agentPreset is invalid', 400)
          }
          target.agentPreset = body.target.agentPreset
        }
        if (body.target.acknowledgedAgentPreset !== undefined) {
          if (typeof body.target.acknowledgedAgentPreset !== 'string' || body.target.acknowledgedAgentPreset.length > 200) {
            throw new HubError(ErrorCodes.VALIDATION_ERROR, 'target.acknowledgedAgentPreset is invalid', 400)
          }
          acknowledgedAgentPreset = body.target.acknowledgedAgentPreset
        }
      } else {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, "target.mode must be 'existing' or 'new'", 400)
      }
      return handoff.inject(roomId, {
        title,
        body: body.body,
        target,
        acknowledgedAgentPreset,
        requestId: key,
        ...(retryOf ? { retryOf } : {}),
      })
    }

    const getDefinitions = async () => {
      const snapshot = await definitions.snapshot()
      return { definitions: snapshot.masked, integrity: snapshot.integrity }
    }

    const probeDefinition = async ({ params, body }) => {
      rejectUnknownFields(body, ['requestId'], 'body')
      const definitionId = assertSlug(params.definitionId, 'definitionId')
      if (store.locked) {
        throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, store.lockPayload())
      }
      const snapshot = await definitions.snapshot()
      if (snapshot.integrity.paused) {
        throw new HubError(ErrorCodes.DEFINITIONS_UNCONFIRMED, 'definitions 完整性未确认，已暂停 probe', 409, { status: snapshot.integrity.status })
      }
      const definition = snapshot.raw.find(item => item.id === definitionId)
      if (!definition) throw new HubError(ErrorCodes.NOT_FOUND, 'definition not found', 404)
      return probe.probe(definition)
    }

    const discoverAcpAgents = async ({ body }) => {
      rejectUnknownFields(body, ['requestId', 'force'], 'body')
      if (body.force !== undefined && typeof body.force !== 'boolean') {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, 'force must be a boolean', 400)
      }
      const detector = this.acpDetector
      if (!detector) {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'ACP agent detection is unavailable', 503)
      }
      if (store.locked) {
        throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, store.lockPayload())
      }
      const snapshot = await definitions.snapshot()
      if (snapshot.integrity.paused) {
        throw new HubError(ErrorCodes.DEFINITIONS_UNCONFIRMED, 'definitions 完整性未确认，已暂停 ACP 探测', 409, { status: snapshot.integrity.status })
      }
      const force = body.force === true
      if (force) {
        const now = Date.now()
        if (now - this.acpDiscoverLastForceAt < 2000) {
          throw new HubError(ErrorCodes.PROBE_RATE_LIMITED, 'ACP 扫描过于频繁，请稍后重试', 429)
        }
        this.acpDiscoverLastForceAt = now
      }
      if (!this.acpDiscoverInFlight) {
        this.acpDiscoverInFlight = detector.discover({ force }).finally(() => { this.acpDiscoverInFlight = null })
      }
      const result = await this.acpDiscoverInFlight
      const existing = new Set(snapshot.raw.map(item => item.id))
      return {
        scannedAt: result.scannedAt,
        agents: result.agents.map(agent => ({
          ...agent,
          existing: existing.has(agent.id),
          canImport: !existing.has(agent.id) && !snapshot.integrity.paused,
        })),
      }
    }

    const importAcpAgent = async ({ body }) => {
      rejectUnknownFields(body, ['requestId', 'agentId'], 'body')
      const agentId = assertSlug(body.agentId, 'agentId')
      if (store.locked) {
        throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, store.lockPayload())
      }
      const detector = this.acpDetector
      if (!detector) {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'ACP agent detection is unavailable', 503)
      }
      const snapshot = await definitions.snapshot()
      if (snapshot.integrity.paused) {
        throw new HubError(ErrorCodes.DEFINITIONS_UNCONFIRMED, 'definitions 完整性未确认，已暂停导入', 409, { status: snapshot.integrity.status })
      }
      if (snapshot.raw.some(item => item.id === agentId)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, `definition "${agentId}" already exists`, 400)
      }
      const detected = await detector.verify(agentId)
      if (!detected) {
        throw new HubError(ErrorCodes.NOT_FOUND, 'ACP agent is not installed or failed the initialize handshake', 404)
      }
      return definitions.importDefinition(acpAgentDefinition(detected))
    }

    const createAcpDefinition = async ({ body }) => {
      rejectUnknownFields(body, ['requestId', 'id', 'displayName', 'description', 'acp'], 'body')
      if (store.locked) {
        throw new HubError(ErrorCodes.LOCKED, '另一个 Agent Hub 实例正在使用该数据目录', 409, store.lockPayload())
      }
      const detector = this.acpDetector
      if (!detector) {
        throw new HubError(ErrorCodes.SERVICE_UNAVAILABLE, 'ACP agent detection is unavailable', 503)
      }
      const id = assertSlug(body.id, 'id')
      const displayName = assertText(body.displayName, { label: 'displayName', max: 100, trimCheck: true })
      const description = body.description === undefined
        ? ''
        : assertText(body.description, { label: 'description', max: 500, min: 0 })
      rejectUnknownFields(body.acp, ['command', 'args', 'authHint'], 'acp')
      const command = assertText(body.acp.command, { label: 'acp.command', max: 500, trimCheck: true })
      let args = []
      if (body.acp.args !== undefined) {
        if (!Array.isArray(body.acp.args) || body.acp.args.length > 64) {
          throw new HubError(ErrorCodes.VALIDATION_ERROR, 'acp.args must be an array of at most 64 strings', 400)
        }
        args = body.acp.args.map((item, index) => {
          if (typeof item !== 'string') {
            throw new HubError(ErrorCodes.VALIDATION_ERROR, `acp.args[${index}] must be a string`, 400)
          }
          return assertText(item, { label: `acp.args[${index}]`, min: 0, max: 1000 })
        })
      }
      const authHint = body.acp.authHint === undefined
        ? undefined
        : assertText(body.acp.authHint, { label: 'acp.authHint', max: 300, trimCheck: true })
      const snapshot = await definitions.snapshot()
      if (snapshot.integrity.paused) {
        throw new HubError(ErrorCodes.DEFINITIONS_UNCONFIRMED, 'definitions 完整性未确认，已暂停新增定义', 409, { status: snapshot.integrity.status })
      }
      if (snapshot.raw.some(item => item.id === id)) {
        throw new HubError(ErrorCodes.VALIDATION_ERROR, `definition "${id}" already exists`, 400)
      }
      const verified = await detector.verifyCommand(command, args)
      if (!verified.ok) {
        if (verified.reason === 'not-found') {
          throw new HubError(ErrorCodes.ACP_COMMAND_NOT_FOUND, 'ACP command not found or not executable', 400)
        }
        throw new HubError(ErrorCodes.ACP_HANDSHAKE_FAILED, 'ACP initialize handshake failed', 400)
      }
      return definitions.importDefinition(acpAgentDefinition({
        id,
        displayName,
        description,
        command: verified.resolvedPath,
        args,
        ...(authHint ? { authHint } : {}),
      }))
    }

    return [
      { method: 'GET', re: /^\/api\/bootstrap$/, template: '/api/bootstrap', run: async () => {
        const payload = await store.bootstrap()
        const snapshot = await definitions.snapshot()
        return { ...payload, definitions: snapshot.masked, integrity: snapshot.integrity }
      } },
      { method: 'GET', re: /^\/api\/rooms\/(?<roomId>[^/]+)$/, template: '/api/rooms/:roomId', allowQuery: true, run: ({ params, url }) => getRoom(params, url) },
      { method: 'POST', re: /^\/api\/rooms$/, template: '/api/rooms', noCache: true, run: createRoom },
      { method: 'PATCH', re: /^\/api\/rooms\/(?<roomId>[^/]+)$/, template: '/api/rooms/:roomId', run: patchRoom },
      { method: 'DELETE', re: /^\/api\/rooms\/(?<roomId>[^/]+)$/, template: '/api/rooms/:roomId', run: deleteRoom },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/members$/, template: '/api/rooms/:roomId/members', noCache: true, run: addMember },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/acp-config-options$/, template: '/api/rooms/:roomId/acp-config-options', noCache: true, run: getAcpConfigOptions },
      { method: 'PATCH', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/members\/(?<memberId>[^/]+)$/, template: '/api/rooms/:roomId/members/:memberId', run: updateMember },
      { method: 'DELETE', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/members\/(?<memberId>[^/]+)$/, template: '/api/rooms/:roomId/members/:memberId', run: removeMember },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/members\/(?<memberId>[^/]+)\/disconnect$/, template: '/api/rooms/:roomId/members/:memberId/disconnect', run: disconnectMember },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/messages$/, template: '/api/rooms/:roomId/messages', run: postMessage },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/turns$/, template: '/api/rooms/:roomId/turns', run: postTurns },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/stop$/, template: '/api/rooms/:roomId/stop', run: stop },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/risk-confirmations$/, template: '/api/rooms/:roomId/risk-confirmations', run: confirmRisk },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/approvals\/(?<approvalId>[^/]+)$/, template: '/api/rooms/:roomId/approvals/:approvalId', run: decideApproval },
      { method: 'GET', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/handoff-targets$/, template: '/api/rooms/:roomId/handoff-targets', run: handoffTargets },
      { method: 'POST', re: /^\/api\/rooms\/(?<roomId>[^/]+)\/handoffs$/, template: '/api/rooms/:roomId/handoffs', run: postHandoff },
      { method: 'GET', re: /^\/api\/definitions$/, template: '/api/definitions', run: getDefinitions },
      { method: 'POST', re: /^\/api\/definitions$/, template: '/api/definitions', noCache: true, run: createAcpDefinition },
      { method: 'GET', re: /^\/api\/models$/, template: '/api/models', run: getModels },
      { method: 'POST', re: /^\/api\/definitions\/(?<definitionId>[^/]+)\/probe$/, template: '/api/definitions/:definitionId/probe', noCache: true, run: probeDefinition },
      { method: 'POST', re: /^\/api\/acp-agents\/discover$/, template: '/api/acp-agents/discover', noCache: true, run: discoverAcpAgents },
      { method: 'POST', re: /^\/api\/acp-agents\/import$/, template: '/api/acp-agents/import', noCache: true, run: importAcpAgent },
    ]
  }
}

/** Handler used on unsupported platforms: only a minimal bootstrap route answers 501. */
export function unsupportedPlatformHandler(log) {
  return (req, res, peer) => {
    let pathname = '/'
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    } catch {
      pathname = '/'
    }
    if (!peer || !peer.principal || peer.principal.kind !== 'owner') {
      writeJson(res, 403, errorBody(ErrorCodes.FORBIDDEN, 'owner permission required'))
      return
    }
    if (req.method !== 'GET' || pathname !== `${PREFIX}/api/bootstrap`) {
      writeJson(res, 404, errorBody(ErrorCodes.NOT_FOUND, 'not found'))
      return
    }
    try {
      log?.error?.('unsupported platform: only the minimal bootstrap route is available')
    } catch {
      // ignore
    }
    writeJson(res, 501, errorBody(ErrorCodes.UNSUPPORTED_PLATFORM, 'DSH Agent Hub supports Linux and Windows only'))
  }
}
