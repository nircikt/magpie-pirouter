// Unified error layer: PiRouter error envelope { error: { message, type, code } }
// -> OpenAI-shaped error responses with magpie semantics:
//   401 + x-magpie-sign-in: expired  only for real API key failures
//   403/404 model-level              kept + no account expiry, only that model is parked
//   429 quota/balance exhausted      kept + Retry-After + message contains BOTH a credit word
//                                    and a "broke" phrase so magpie's gateway (failCredit)
//                                    passes it through immediately instead of retrying
//   429 plain rate limit             kept + Retry-After, no credit wording (failRate -> backoff)
export const CODES = {
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  invalidRequest: "invalid_request",
  rateLimited: "rate_limited",
  insufficientBalance: "insufficient_balance",
  workspaceQuotaExceeded: "model_workspace_quota_exceeded",
  modelUnavailable: "model_unavailable",
  modelTierNotAllowed: "model_tier_not_allowed",
  workspaceRequired: "workspace_required",
  upstream: "upstream_error",
  requestCancelled: "request_cancelled",
  notSupported: "not_supported",
}

const MAX_RETRY_AFTER = 604_800 // 7 days: keep huge reset windows from overflowing host timers

// Robust Retry-After: delta-seconds or HTTP-date; always returns an integer >= 1.
export function parseRetryAfter(value, fallbackSec = 15, maxSec = MAX_RETRY_AFTER) {
  const cap = Math.min(maxSec, MAX_RETRY_AFTER)
  const fallback = Math.min(cap, Math.max(1, Math.round(Number.isFinite(fallbackSec) ? fallbackSec : 15)))
  const s = String(value ?? "").trim()
  if (s === "") return fallback
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s)
    if (Number.isFinite(n) && n > 0) return Math.min(cap, Math.max(1, Math.round(n)))
    return fallback
  }
  if (/[A-Za-z]{3}/.test(s)) {
    const t = Date.parse(s)
    if (Number.isFinite(t)) {
      const sec = Math.ceil((t - Date.now()) / 1000)
      if (sec > 0) return Math.min(cap, Math.max(1, sec))
    }
  }
  return fallback
}

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code)
    this.name = "ApiError"
    this.status = status
    this.code = code
    Object.assign(this, extra)
  }
}

export function errorResponse(status, code, message, headers = {}) {
  const safe = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502
  const body = JSON.stringify({ error: { message: message || code, type: "api_error", code, status: safe } })
  return new Response(body, {
    status: safe,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v))

function envelopeOf(payload) {
  if (!payload || typeof payload !== "object") return { code: "", message: "" }
  const err = payload.error
  if (err && typeof err === "object") {
    return { code: str(err.code ?? err.type), message: str(err.message) }
  }
  if (typeof err === "string") return { code: str(payload.code ?? payload.type), message: err }
  return { code: str(payload.code ?? payload.type), message: str(payload.message) }
}

const clip = (s, n = 400) => (s.length > n ? `${s.slice(0, n)}...` : s)

// Map a non-2xx PiRouter response (or a synthetic transport failure) to an ApiError.
// options: { retryAfterRaw, traceId }
export function mapUpstreamError(status, payload, options = {}) {
  const { retryAfterRaw, traceId } = options
  const { code: rawCode, message: rawMessage } = envelopeOf(payload)
  const code = rawCode.trim()
  const message = clip(rawMessage.trim())
  const extra = { ...(traceId ? { traceId: String(traceId) } : {}) }
  const detail = `（${code || `HTTP ${status}`}）${message ? `：${message}` : ""}`

  if (status === 401) {
    return new ApiError(401, CODES.sessionExpired, `PiRouter API key 无效或已失效${detail}`, { ...extra, signIn: "expired" })
  }

  if (status === 402) {
    return new ApiError(429, CODES.insufficientBalance, `PiRouter 账号余额不足，请到控制台充值${detail}`, {
      ...extra,
      signIn: "kept",
      retryAfter: parseRetryAfter(retryAfterRaw, 3600),
    })
  }

  if (status === 403) {
    if (code === "model_tier_not_allowed") {
      return new ApiError(403, CODES.modelTierNotAllowed, `PiRouter 当前账号等级不允许使用该模型（可能需要 Tier 2+）${detail}`, {
        ...extra,
        signIn: "kept",
      })
    }
    if (code === "workspace_required") {
      return new ApiError(403, CODES.workspaceRequired, `PiRouter 工作区凭据缺失，请用控制台创建的 API key 登录${detail}`, { ...extra, signIn: "kept" })
    }
    return new ApiError(403, code || "forbidden", `PiRouter 拒绝访问${detail}`, { ...extra, signIn: "kept" })
  }

  if (status === 404) {
    if (code === "model_not_found") {
      return new ApiError(404, CODES.modelUnavailable, `PiRouter 模型不存在或已下线${detail}`, { ...extra, signIn: "kept" })
    }
    if (code === "no_eligible_provider") {
      return new ApiError(404, CODES.modelUnavailable, `PiRouter 该模型当前没有可用渠道${detail}`, { ...extra, signIn: "kept" })
    }
    return new ApiError(404, code || "not_found", `PiRouter 资源不存在${detail}`, { ...extra, signIn: "kept" })
  }

  if (status === 429) {
    // Workspace/model quota exhausted: fail fast (credit + broke words) so the gateway does not
    // burn retries on a window that only resets at midnight (or when the balance is topped up).
    if (/quota_exceeded/i.test(code) || (code === "model_workspace_quota_exceeded")) {
      return new ApiError(429, code || CODES.workspaceQuotaExceeded, `PiRouter 余额不足：该模型的工作区额度已用完${detail}`, {
        ...extra,
        signIn: "kept",
        retryAfter: parseRetryAfter(retryAfterRaw, 60),
      })
    }
    return new ApiError(429, code || CODES.rateLimited, `PiRouter 请求限流中，请稍后再试${detail}`, {
      ...extra,
      signIn: "kept",
      retryAfter: parseRetryAfter(retryAfterRaw, 15),
    })
  }

  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return new ApiError(status, code || CODES.invalidRequest, `PiRouter 请求无效${detail}`, { ...extra, signIn: "kept" })
  }

  if (status >= 500) {
    return new ApiError(status, CODES.upstream, `PiRouter 上游服务错误${detail}`, { ...extra, signIn: "kept" })
  }

  return new ApiError(status || 502, code || CODES.upstream, `PiRouter 返回异常响应${detail}`, { ...extra, signIn: "kept" })
}

export function errorResponseOf(error) {
  const status = error instanceof ApiError ? error.status : 502
  const code = error instanceof ApiError ? error.code : CODES.upstream
  const message = error instanceof Error ? error.message : String(error)
  const headers = {}
  const signIn = error instanceof ApiError ? error.signIn : "kept"
  if (signIn) headers["x-magpie-sign-in"] = signIn
  if (error instanceof ApiError && Number.isFinite(error.retryAfter)) headers["retry-after"] = String(error.retryAfter)
  if (error instanceof ApiError && error.traceId) headers["x-pi-trace-id"] = error.traceId
  return errorResponse(status, code, message, headers)
}