import test from "node:test"
import assert from "node:assert/strict"
import {
  CODES, ApiError, mapUpstreamError, errorResponseOf, parseRetryAfter, errorResponse,
} from "../src/errors.mjs"

const env = (code, message = "detail") => ({ error: { message, type: "api_error", code } })
const CREDIT_WORDS = /余额|欠费|充值|credit|balance/i
const BROKE_WORDS = /余额不足|欠费|请充值|credits exhausted|insufficient balance|insufficient credit|insufficient funds/i

test("parseRetryAfter handles seconds, HTTP-dates, junk and caps", () => {
  assert.equal(parseRetryAfter("120"), 120)
  assert.equal(parseRetryAfter(" 3 ", 15), 3)
  assert.equal(parseRetryAfter("0.4", 15), 1)
  assert.equal(parseRetryAfter(undefined, 60), 60)
  assert.equal(parseRetryAfter("", 60), 60)
  assert.equal(parseRetryAfter("abc", 15), 15)
  assert.equal(parseRetryAfter("-5", 15), 15)
  assert.equal(parseRetryAfter("999999999", 15), 604_800)
  const date = new Date(Date.now() + 45_000).toUTCString()
  const v = parseRetryAfter(date, 15)
  assert.ok(v >= 40 && v <= 50, `HTTP-date -> ${v}`)
  const past = new Date(Date.now() - 60_000).toUTCString()
  assert.equal(parseRetryAfter(past, 15), 15)
  assert.equal(parseRetryAfter("10", 15, 600), 10)
  assert.equal(parseRetryAfter("900", 15, 600), 600)
})

test("401 -> session_expired only; signIn expired header", async () => {
  for (const code of ["invalid_api_key", "api_key_not_found", "api_key_revoked", "api_key_expired"]) {
    const err = mapUpstreamError(401, env(code, "key problem"), { traceId: "trace-1" })
    assert.equal(err.status, 401)
    assert.equal(err.code, CODES.sessionExpired)
    assert.equal(err.signIn, "expired")
    assert.equal(err.traceId, "trace-1")
    assert.match(err.message, new RegExp(code))
    const res = errorResponseOf(err)
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    assert.equal(res.headers.get("x-pi-trace-id"), "trace-1")
    const body = await res.json()
    assert.equal(body.error.code, "session_expired")
  }
})

test("402 insufficient_balance -> 429 fail-fast with 余额不足 and Retry-After", async () => {
  const err = mapUpstreamError(402, env("insufficient_balance", "Top up to continue"))
  assert.equal(err.status, 429)
  assert.equal(err.code, CODES.insufficientBalance)
  assert.equal(err.signIn, "kept")
  assert.equal(err.retryAfter, 3600)
  assert.match(err.message, CREDIT_WORDS)
  assert.match(err.message, BROKE_WORDS)
  const res = errorResponseOf(err)
  assert.equal(res.headers.get("retry-after"), "3600")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  // 402 with an explicit Retry-After is honored
  const err2 = mapUpstreamError(402, env("insufficient_balance"), { retryAfterRaw: "900" })
  assert.equal(err2.retryAfter, 900)
})

test("403 model_tier_not_allowed / workspace_required -> 403 kept, never expired", () => {
  const tier = mapUpstreamError(403, env("model_tier_not_allowed", "requires Tier 2"))
  assert.equal(tier.status, 403)
  assert.equal(tier.code, "model_tier_not_allowed")
  assert.equal(tier.signIn, "kept")
  assert.match(tier.message, /Tier 2/)
  const ws = mapUpstreamError(403, env("workspace_required"))
  assert.equal(ws.status, 403)
  assert.equal(ws.code, "workspace_required")
  assert.equal(ws.signIn, "kept")
  const res = errorResponseOf(tier)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(res.headers.get("retry-after"), null)
})

test("404 model-level errors -> 404 model_unavailable kept (parks only that model)", () => {
  for (const code of ["model_not_found", "no_eligible_provider"]) {
    const err = mapUpstreamError(404, env(code, "nope"))
    assert.equal(err.status, 404)
    assert.equal(err.code, CODES.modelUnavailable)
    assert.equal(err.signIn, "kept")
    assert.match(err.message, new RegExp(code))
  }
  const other = mapUpstreamError(404, env("not_found"))
  assert.equal(other.status, 404)
  assert.equal(other.code, "not_found")
  assert.equal(other.signIn, "kept")
})

test("429 model_workspace_quota_exceeded -> fail-fast wording + upstream Retry-After preserved", async () => {
  const err = mapUpstreamError(429, env("model_workspace_quota_exceeded", "daily free quota exhausted"), { retryAfterRaw: "59247" })
  assert.equal(err.status, 429)
  assert.equal(err.code, "model_workspace_quota_exceeded")
  assert.equal(err.retryAfter, 59247)
  assert.equal(err.signIn, "kept")
  assert.match(err.message, CREDIT_WORDS)
  assert.match(err.message, BROKE_WORDS)
  const res = errorResponseOf(err)
  assert.equal(res.headers.get("retry-after"), "59247")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("429 plain rate limit stays failRate (no broke wording) and keeps Retry-After", async () => {
  for (const code of ["rate_limited", "workspace_rpm_exceeded"]) {
    const err = mapUpstreamError(429, env(code, "slow down"), { retryAfterRaw: "7" })
    assert.equal(err.status, 429)
    assert.equal(err.retryAfter, 7)
    assert.equal(err.signIn, "kept")
    assert.equal(BROKE_WORDS.test(err.message), false, `broke wording must not appear: ${err.message}`)
    assert.match(err.message, /限流/)
    const missing = mapUpstreamError(429, env(code, "slow down"))
    assert.equal(missing.retryAfter, 15, "default Retry-After always present")
  }
})

test("400/413/415/422 pass through status with upstream code", () => {
  const a = mapUpstreamError(400, env("context_length_exceeded", "too long"))
  assert.equal(a.status, 400)
  assert.equal(a.code, "context_length_exceeded")
  assert.equal(a.signIn, "kept")
  assert.match(a.message, /too long/)
  const b = mapUpstreamError(422, env("validation_failed", "bad field"))
  assert.equal(b.status, 422)
  assert.equal(b.code, "validation_failed")
  const c = mapUpstreamError(400, { error: { message: "plain" } })
  assert.equal(c.code, CODES.invalidRequest)
})

test("5xx normalized: 503/504/500 keep status, upstream_error code, kept", () => {
  for (const [status, code] of [[500, "internal_error"], [503, "provider_unavailable"], [503, "workspace_rpm_unavailable"], [504, "upstream_timeout"]]) {
    const err = mapUpstreamError(status, env(code, "oops"))
    assert.equal(err.status, status)
    assert.equal(err.code, CODES.upstream)
    assert.equal(err.signIn, "kept")
    assert.match(err.message, new RegExp(code))
    const res = errorResponseOf(err)
    assert.equal(res.status, status)
    assert.equal(res.headers.get("retry-after"), null)
  }
})

test("tolerates missing/odd payloads without throwing", () => {
  for (const payload of [undefined, null, "", "oops", [], { message: "m" }, { error: "text" }, { error: { type: "t" } }]) {
    const err = mapUpstreamError(502, payload)
    assert.ok(err instanceof ApiError)
    assert.equal(err.status, 502)
    assert.equal(err.code, CODES.upstream)
  }
})

test("errorResponse clamps invalid statuses to 502 and always returns JSON", async () => {
  const res = errorResponse(200, "x", "y")
  assert.equal(res.status, 502)
  assert.match(res.headers.get("content-type"), /application\/json/)
  const body = await res.json()
  assert.equal(body.error.code, "x")
  assert.equal(body.error.status, 502)
})