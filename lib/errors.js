/**
 * Error model for the Agent Hub Host API.
 * Every failure that reaches a client is reduced to a safe `code` and a short
 * human-readable message; detailed diagnostics are written to the local log.
 */

export class HubError extends Error {
  /**
   * @param {string} code - stable machine-readable error code
   * @param {string} message - short safe message (no paths, stacks or secrets)
   * @param {number} status - HTTP status code
   * @param {Record<string, unknown>} [details] - optional non-sensitive details
   */
  constructor(code, message, status = 400, details) {
    super(message)
    this.name = 'HubError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

export const ErrorCodes = Object.freeze({
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  LOCKED: 'LOCKED',
  STALE: 'STALE',
  ROOM_READONLY: 'ROOM_READONLY',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  RISK_CONFIRMATION_REQUIRED: 'RISK_CONFIRMATION_REQUIRED',
  RISK_CONFIRMATION_INVALID: 'RISK_CONFIRMATION_INVALID',
  DEFINITIONS_UNCONFIRMED: 'DEFINITIONS_UNCONFIRMED',
  PRESET_CONFIRM_REQUIRED: 'PRESET_CONFIRM_REQUIRED',
  AGENT_PRESET_NO_DEFAULT: 'agent-preset/no-default',
  AGENT_PRESET_NOT_FOUND: 'agent-preset/not-found',
  PROBE_RATE_LIMITED: 'PROBE_RATE_LIMITED',
  PROBE_UNSUPPORTED: 'PROBE_UNSUPPORTED',
  ACP_COMMAND_NOT_FOUND: 'ACP_COMMAND_NOT_FOUND',
  ACP_HANDSHAKE_FAILED: 'ACP_HANDSHAKE_FAILED',
  APPROVAL_ALREADY_DECIDED: 'APPROVAL_ALREADY_DECIDED',
  APPROVAL_EXPIRED: 'APPROVAL_EXPIRED',
  APPROVAL_OPTION_UNAVAILABLE: 'APPROVAL_OPTION_UNAVAILABLE',
  UNSUPPORTED_PLATFORM: 'UNSUPPORTED_PLATFORM',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  STORAGE_ERROR: 'STORAGE_ERROR',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
})

/** Build the wire body for a failed request. */
export function errorBody(code, message, details) {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  }
}

/** Map an unknown thrown value to a safe HTTP response body/status. */
export function toHttpError(error) {
  if (error instanceof HubError) {
    return { status: error.status, body: errorBody(error.code, error.message, error.details) }
  }
  const storageCodes = [
    'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT',
    'EIO', 'ENOTDIR', 'ESTALE', 'EMFILE', 'ENFILE', 'ENXIO',
  ]
  if (error && typeof error === 'object' && storageCodes.includes(error.code)) {
    return {
      status: 507,
      body: errorBody(ErrorCodes.STORAGE_ERROR, '数据目录不可写，请检查磁盘空间与权限'),
    }
  }
  return { status: 500, body: errorBody(ErrorCodes.INTERNAL_ERROR, '内部错误') }
}
