// Request relay: api.pirouter.ai only, path allowlist, Bearer injection, alias rewrite,
// TTFB/idle watchdogs, SSE passthrough, error normalization. POST requests are never
// retried by the plugin (billing safety); only idempotent GETs retry once on a transport blip.
import {
  ApiError, CODES, errorResponse, errorResponseOf, mapUpstreamError, parseRetryAfter,
} from "./errors.mjs"
import { canonicalModelId, MODEL_ALIASES, USER_AGENT } from "./provider.mjs"

export const ALLOWED_HOST = "api.pirouter.ai"
export const TTFB_INFERENCE_MS = 180_000
export const TTFB_READ_MS = 20_000
export const IDLE_TIMEOUT_MS = 180_000
export const IDLE_POLL_MS = 5_000
export const BODY_TIMEOUT_MS = 15_000
export const BODY_MAX_BYTES = 64 * 1024

const POST_PATHS = [
  /^\/v1\/chat\/completions$/,
  /^\/v1\/responses$/,
  /^\/v1\/messages$/,
  /^\/v1\/images\/generations$/,
  /^\/v1\/images\/edits$/,
  /^\/v1beta\/models\/.+:(?:stream)?[Gg]enerateContent$/,
]
const GET_PATHS = [
  /^\/v1\/models$/,
  /^\/v1\/models\/.+$/,
]
const BINARY_CT = /(image|audio|video|octet-stream)/i
const HOP_HEADERS = ["host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "accept-encoding", "cookie", "origin", "referer"]

export function isAllowedRequest(method, pathname) {
  const m = String(method ?? "").toUpperCase()
  const p = String(pathname ?? "")
  if (m === "POST") return POST_PATHS.some((re) => re.test(p))
  if (m === "GET") return GET_PATHS.some((re) => re.test(p))
  return false
}

const isTransientNetError = (error) => {
  const s = `${error?.code ?? ""} ${error?.cause?.code ?? ""} ${error?.message ?? ""}`
  return /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|socket hang up|fetch failed|other side closed/i.test(s)
}

// Bounded read of an error body: wall-clock timer + size cap, cancels the reader on either.
async function readBoundedText(res, signal, timeoutMs = BODY_TIMEOUT_MS, maxBytes = BODY_MAX_BYTES) {
  if (!res?.body) return ""
  const reader = res.body.getReader()
  const chunks = []
  let bytes = 0
  let timer
  let timedOut = false
  const onAbort = () => { reader.cancel().catch(() => {}) }
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const work = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (!value) continue
          bytes += value.byteLength
          if (bytes > maxBytes) {
            reader.cancel().catch(() => {})
            chunks.push(value.subarray(0, Math.max(0, value.byteLength - (bytes - maxBytes))))
            break
          }
          chunks.push(value)
        }
        return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8")
      } finally {
        clearTimeout(timer)
      }
    })()
    const timeout = new Promise((resolve) => {
      if (!(timeoutMs > 0)) return
      timer = setTimeout(() => {
        timedOut = true
        reader.cancel().catch(() => {})
        resolve("")
      }, timeoutMs)
    })
    return await Promise.race([work, timeout])
  } catch {
    return ""
  } finally {
    signal?.removeEventListener("abort", onAbort)
    if (timedOut) reader.cancel().catch(() => {})
  }
}

function cleanedHeaders(res) {
  const headers = new Headers(res.headers)
  headers.delete("content-encoding")
  headers.delete("content-length")
  headers.delete("transfer-encoding")
  return headers
}

// Lazily forwards the upstream body untouched (byte-for-byte, no re-encoding).
function passThrough(res) {
  const headers = cleanedHeaders(res)
  if (!res.body) return new Response(null, { status: res.status, statusText: res.statusText, headers })
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

// SSE passthrough with an idle watchdog that only renews on real `data:` payload bytes.
function streamWithWatchdog(res, outerSignal) {
  const body = res.body
  if (!body) return res
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const headers = cleanedHeaders(res)
  let controllerRef
  let settled = false
  let lastDataAt = Date.now()
  let carry = ""

  const cleanup = () => {
    clearInterval(watchdog)
    outerSignal?.removeEventListener("abort", onAbort)
  }
  const fail = (error) => {
    if (settled) return
    settled = true
    cleanup()
    reader.cancel().catch(() => {})
    try { controllerRef?.error(error) } catch { /* stream already closed */ }
  }
  const onAbort = () => fail(Object.assign(new Error("aborted"), { name: "AbortError" }))
  const watchdog = setInterval(() => {
    if (Date.now() - lastDataAt > IDLE_TIMEOUT_MS) {
      fail(new ApiError(504, CODES.upstream, "PiRouter 流式响应空闲超时（180 秒无 data 帧）", { signIn: "kept" }))
    }
  }, IDLE_POLL_MS)

  const pump = async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (settled) return
        if (done) {
          settled = true
          cleanup()
          try { controllerRef?.close() } catch { /* already closed */ }
          return
        }
        if (value && value.byteLength > 0) {
          try {
            const text = decoder.decode(value, { stream: true })
            const probe = carry + text
            if (probe.includes("data:")) lastDataAt = Date.now()
            carry = probe.slice(-8)
          } catch {
            lastDataAt = Date.now()
          }
          controllerRef.enqueue(value)
        }
      }
    } catch (error) {
      fail(error)
    }
  }

  if (outerSignal?.aborted) {
    fail(Object.assign(new Error("aborted"), { name: "AbortError" }))
    return new Response(null, { status: 499, headers: { "content-type": "application/json" } })
  }
  return new Response(
    new ReadableStream({
      start(controller) {
        controllerRef = controller
        outerSignal?.addEventListener("abort", onAbort, { once: true })
        pump()
      },
      cancel(reason) {
        settled = true
        cleanup()
        return reader.cancel(reason).catch(() => {})
      },
    }),
    { status: res.status, statusText: res.statusText, headers },
  )
}

// Rewrite alias model ids in a JSON body to their canonical upstream id. Returns the
// original text untouched when nothing needed rewriting (keeps prompt caching / signature).
export function rewriteModelAliases(text) {
  if (!text) return text
  let parsed
  try { parsed = JSON.parse(text) } catch { return text }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return text
  const current = parsed.model
  if (typeof current !== "string" || !Object.prototype.hasOwnProperty.call(MODEL_ALIASES, current)) return text
  parsed.model = canonicalModelId(current)
  return JSON.stringify(parsed)
}

export function createRelay({ fetchImpl, getAuth, tokenOf, getHeaders = () => ({}), ttfbInferenceMs = TTFB_INFERENCE_MS, ttfbReadMs = TTFB_READ_MS }) {
  async function rawFetch(url, init, token, ttfbMs, outerSignal) {
    const headers = new Headers(init.headers ?? {})
    for (const [k, v] of Object.entries(getHeaders())) headers.set(k, v)
    headers.set("authorization", `Bearer ${token}`)
    headers.set("user-agent", USER_AGENT)
    const ctrl = new AbortController()
    let timedOut = false
    const onOuterAbort = () => ctrl.abort(outerSignal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
    if (outerSignal?.aborted) ctrl.abort(outerSignal.reason)
    else outerSignal?.addEventListener("abort", onOuterAbort, { once: true })
    let timer
    const abortPromise = new Promise((_, reject) => {
      ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason ?? new Error("aborted")), { once: true })
      if (ttfbMs > 0) {
        timer = setTimeout(() => {
          timedOut = true
          const e = new Error("upstream TTFB timeout")
          e.name = "TimeoutError"
          ctrl.abort(e)
        }, ttfbMs)
      }
    })
    try {
      const res = await Promise.race([fetchImpl(url, { ...init, headers, signal: ctrl.signal }), abortPromise])
      return { res, abort: (reason) => ctrl.abort(reason), timedOut: () => timedOut }
    } finally {
      clearTimeout(timer)
      outerSignal?.removeEventListener("abort", onOuterAbort)
    }
  }

  return async function relay(input, init) {
    let request
    try {
      request = new Request(input, init)
    } catch {
      return errorResponse(400, CODES.invalidRequest, "请求无法构造")
    }
    if (request.signal?.aborted) {
      return errorResponseOf(new ApiError(499, CODES.requestCancelled, "请求已取消", { signIn: "kept" }))
    }

    let url
    try { url = new URL(request.url) } catch {
      return errorResponse(400, CODES.invalidRequest, "请求 URL 无效")
    }
    if (url.protocol !== "https:" || url.hostname !== ALLOWED_HOST || url.port !== "") {
      return errorResponse(502, CODES.upstream, `拒绝非 https://${ALLOWED_HOST} 的上游请求`, { "x-magpie-sign-in": "kept" })
    }
    const method = request.method.toUpperCase()
    if (!isAllowedRequest(method, url.pathname)) {
      return errorResponse(404, CODES.notSupported, `PiRouter 插件未开放该端点：${method} ${url.pathname}`, { "x-magpie-sign-in": "kept" })
    }

    let token = ""
    try {
      token = tokenOf(await getAuth())
    } catch { token = "" }
    if (!token) {
      return errorResponse(401, CODES.signInRequired, "请先登录 PiRouter（magpie plugin login pirouter）", { "x-magpie-sign-in": "expired" })
    }

    const isGet = method === "GET" || method === "HEAD"
    const outboundHeaders = new Headers(request.headers)
    for (const h of HOP_HEADERS) outboundHeaders.delete(h)
    outboundHeaders.delete("authorization")
    outboundHeaders.delete("x-api-key")
    outboundHeaders.delete("x-goog-api-key")

    let body
    if (!isGet) {
      let text
      try { text = await request.text() } catch {
        return errorResponse(400, CODES.invalidRequest, "请求体无法读取")
      }
      const ct = (outboundHeaders.get("content-type") ?? "").toLowerCase()
      if (text && (ct.includes("json") || ct === "")) {
        const rewritten = rewriteModelAliases(text)
        if (rewritten !== text) outboundHeaders.set("content-type", "application/json")
        body = rewritten
      } else {
        body = text
      }
      if (body !== undefined) outboundHeaders.delete("content-length")
    }

    const ttfb = isGet ? ttfbReadMs : ttfbInferenceMs
    let res
    let abort
    let timedOut = () => false
    const attempts = isGet ? 2 : 1
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        ({ res, abort, timedOut } = await rawFetch(url, { method, headers: outboundHeaders, body, signal: request.signal, redirect: "manual" }, token, ttfb, request.signal))
        break
      } catch (error) {
        if (request.signal?.aborted) {
          return errorResponseOf(new ApiError(499, CODES.requestCancelled, "请求已取消", { signIn: "kept" }))
        }
        if (timedOut() || /timeout/i.test(String(error?.message ?? ""))) {
          return errorResponseOf(new ApiError(504, CODES.upstream, "PiRouter 上游响应超时（TTFB 超时）", { signIn: "kept" }))
        }
        if (attempt + 1 < attempts && isTransientNetError(error)) {
          await new Promise((r) => setTimeout(r, 250))
          continue
        }
        return errorResponseOf(new ApiError(503, CODES.upstream, `无法连接 PiRouter：${String(error?.message ?? error)}`, { signIn: "kept" }))
      }
    }
    if (!res) {
      return errorResponseOf(new ApiError(503, CODES.upstream, "PiRouter 无响应", { signIn: "kept" }))
    }

    const traceId = res.headers.get("x-pi-trace-id") ?? undefined

    if (res.status < 200 || res.status >= 300) {
      const text = await readBoundedText(res, request.signal)
      let payload
      if (text) {
        try { payload = JSON.parse(text) } catch { payload = { message: text.slice(0, 400) } }
      }
      const err = mapUpstreamError(res.status, payload ?? {}, { retryAfterRaw: res.headers.get("retry-after"), traceId })
      return errorResponseOf(err)
    }

    const ct = (res.headers.get("content-type") ?? "").toLowerCase()
    if (ct.includes("text/event-stream")) {
      if (request.signal?.aborted) {
        await res.body?.cancel?.().catch?.(() => {})
        return errorResponseOf(new ApiError(499, CODES.requestCancelled, "请求已取消", { signIn: "kept" }))
      }
      return streamWithWatchdog(res, request.signal)
    }
    if (res.status === 204 || res.status === 205 || res.status === 304) {
      await res.body?.cancel?.().catch?.(() => {})
      return new Response(null, { status: res.status, headers: cleanedHeaders(res) })
    }
    if (BINARY_CT.test(ct)) return passThrough(res)
    return passThrough(res)
  }
}

export { parseRetryAfter }