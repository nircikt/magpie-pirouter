import test from "node:test"
import assert from "node:assert/strict"
import { createRelay, isAllowedRequest, rewriteModelAliases } from "../src/relay.mjs"
import { tokenOf } from "../src/auth.mjs"
import { FAKE_KEY, CHAT_URL, jsonResponse, recorder, sseResponse, readJson } from "./helpers.mjs"

const makeRelay = (fetchImpl, extra = {}) =>
  createRelay({
    fetchImpl,
    getAuth: extra.getAuth ?? (async () => ({ type: "api", key: FAKE_KEY })),
    tokenOf,
    getHeaders: () => ({}),
    ...extra,
  })

const postJson = (model, extra = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(extra.headers ?? {}) },
  body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], ...(extra.body ?? {}) }),
})

test("path/method allowlist", () => {
  assert.equal(isAllowedRequest("POST", "/v1/chat/completions"), true)
  assert.equal(isAllowedRequest("POST", "/v1/responses"), true)
  assert.equal(isAllowedRequest("POST", "/v1/messages"), true)
  assert.equal(isAllowedRequest("POST", "/v1/images/generations"), true)
  assert.equal(isAllowedRequest("POST", "/v1/images/edits"), true)
  assert.equal(isAllowedRequest("POST", "/v1beta/models/openai/gpt-6.2-sol-free:generateContent"), true)
  assert.equal(isAllowedRequest("POST", "/v1beta/models/gemini-3.5-flash:streamGenerateContent"), true)
  assert.equal(isAllowedRequest("GET", "/v1/models"), true)
  assert.equal(isAllowedRequest("GET", "/v1/models/openai/gpt-6.2-sol-free"), true)
  assert.equal(isAllowedRequest("GET", "/v1/models/openai/gpt-6.2-sol-free/endpoints"), true)
  assert.equal(isAllowedRequest("POST", "/v1/embeddings"), false)
  assert.equal(isAllowedRequest("POST", "/v1/audio/speech"), false)
  assert.equal(isAllowedRequest("POST", "/v1/messages/count_tokens"), false)
  assert.equal(isAllowedRequest("POST", "/v1beta/models/x:embedContent"), false)
  assert.equal(isAllowedRequest("DELETE", "/v1/models"), false)
  assert.equal(isAllowedRequest("GET", "/v1/chat/completions"), false)
  assert.equal(isAllowedRequest("POST", "/v1/models"), false)
})

test("rejects non-PiRouter hosts, plain http and odd ports without touching the network", async () => {
  const fetchImpl = recorder(() => jsonResponse({}))
  const relay = makeRelay(fetchImpl)
  for (const url of [
    "https://evil.example/v1/chat/completions",
    "https://api.pirouter.ai.evil.example/v1/chat/completions",
    "http://api.pirouter.ai/v1/chat/completions",
    "https://api.pirouter.ai:8443/v1/chat/completions",
  ]) {
    const res = await relay(url, postJson("openai/gpt-6.2-sol-free"))
    assert.equal(res.status, 502, url)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  }
  assert.equal(fetchImpl.calls.length, 0)
})

test("unsupported paths are refused locally (404 not_supported, zero upstream calls)", async () => {
  const fetchImpl = recorder(() => jsonResponse({}))
  const relay = makeRelay(fetchImpl)
  const res = await relay("https://api.pirouter.ai/v1/embeddings", postJson("text-embedding"))
  assert.equal(res.status, 404)
  const body = await readJson(res)
  assert.equal(body.error.code, "not_supported")
  assert.equal(fetchImpl.calls.length, 0)
})

test("missing token -> 401 sign_in_required expired, zero upstream calls", async () => {
  const fetchImpl = recorder(() => jsonResponse({}))
  const relay = makeRelay(fetchImpl, { getAuth: async () => undefined })
  const res = await relay(CHAT_URL, postJson("openai/gpt-6.2-sol-free"))
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const body = await readJson(res)
  assert.equal(body.error.code, "sign_in_required")
  assert.equal(fetchImpl.calls.length, 0)
})

test("POST is forwarded with injected Bearer, stripped client credentials/hop headers, body intact", async () => {
  const fetchImpl = recorder(() => jsonResponse({ id: "chatcmpl-1", choices: [{ message: { role: "assistant", content: "hi" } }] }))
  const relay = makeRelay(fetchImpl)
  const res = await relay(CHAT_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer client-placeholder",
      "x-api-key": "client-key",
      "x-goog-api-key": "client-key",
      cookie: "session=1",
      origin: "https://client.example",
      referer: "https://client.example/page",
      "accept-encoding": "gzip, br",
      "x-custom": "keep-me",
    },
    body: JSON.stringify({ model: "openai/gpt-6.2-sol-free", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).id, "chatcmpl-1")
  assert.equal(fetchImpl.calls.length, 1)
  const c = fetchImpl.calls[0]
  assert.equal(c.url, CHAT_URL)
  assert.equal(c.method, "POST")
  assert.equal(c.headers.get("authorization"), `Bearer ${FAKE_KEY}`)
  assert.equal(c.headers.get("x-api-key"), null)
  assert.equal(c.headers.get("x-goog-api-key"), null)
  assert.equal(c.headers.get("cookie"), null)
  assert.equal(c.headers.get("origin"), null)
  assert.equal(c.headers.get("referer"), null)
  assert.equal(c.headers.get("accept-encoding"), null)
  assert.equal(c.headers.get("x-custom"), "keep-me")
  assert.match(c.headers.get("user-agent"), /^magpie-pirouter\//)
  assert.deepEqual(JSON.parse(c.body).messages, [{ role: "user", content: "hi" }])
})

test("alias model ids are rewritten to the canonical upstream id; canonical and non-alias bodies stay byte-identical", async () => {
  assert.equal(rewriteModelAliases('{"model":"gpt-6.2-sol-free","a":1}'), '{"model":"openai/gpt-6.2-sol-free","a":1}')
  assert.equal(rewriteModelAliases('{"model":"openai/gpt-6.2-sol-free","a":1}'), '{"model":"openai/gpt-6.2-sol-free","a":1}')
  const passthrough = '{"model":"openai/gpt-6.2-sol-free",  "a": 1 }'
  assert.equal(rewriteModelAliases(passthrough), passthrough, "no reserialization without a rewrite")
  assert.equal(rewriteModelAliases("not json"), "not json")
  assert.equal(rewriteModelAliases(""), "")

  const fetchImpl = recorder(() => jsonResponse({ ok: true }))
  const relay = makeRelay(fetchImpl)
  const res = await relay(CHAT_URL, postJson("gpt-6.2-sol-free"))
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(fetchImpl.calls[0].body).model, "openai/gpt-6.2-sol-free")
  assert.equal(fetchImpl.calls[0].headers.get("content-type"), "application/json")
})

test("multipart image edits are forwarded verbatim (no JSON parse, no header clobber)", async () => {
  const fetchImpl = recorder(() => jsonResponse({ data: [{ b64_json: "AAAA" }] }))
  const relay = makeRelay(fetchImpl)
  const body = "--boundary\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\ngpt-image-2\r\n--boundary--"
  const res = await relay("https://api.pirouter.ai/v1/images/edits", {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=boundary" },
    body,
  })
  assert.equal(res.status, 200)
  assert.equal(fetchImpl.calls[0].body, body)
  assert.match(fetchImpl.calls[0].headers.get("content-type"), /multipart\/form-data/)
})

test("anthropic /messages and gemini generateContent paths pass through", async () => {
  const fetchImpl = recorder((c) => jsonResponse({ url: c.url }))
  const relay = makeRelay(fetchImpl)
  const r1 = await relay("https://api.pirouter.ai/v1/messages", postJson("claude-sonnet-5"))
  assert.equal(r1.status, 200)
  assert.equal(fetchImpl.calls[0].url, "https://api.pirouter.ai/v1/messages")
  // If the alias exists in the snapshot it must be rewritten to the canonical id
  const sent = JSON.parse(fetchImpl.calls[0].body).model
  assert.ok(sent === "anthropic/claude-sonnet-5" || sent === "claude-sonnet-5", `model=${sent}`)
  const r2 = await relay("https://api.pirouter.ai/v1beta/models/gemini-3.5-flash:generateContent?alt=json", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"contents":[{"parts":[{"text":"hi"}]}]}',
  })
  assert.equal(r2.status, 200)
  assert.equal(fetchImpl.calls[1].url, "https://api.pirouter.ai/v1beta/models/gemini-3.5-flash:generateContent?alt=json")
})

test("429 model_workspace_quota_exceeded -> 429 + retry-after + failCredit wording + trace id", async () => {
  const fetchImpl = recorder(() =>
    jsonResponse({ error: { message: "daily free quota exhausted", type: "api_error", code: "model_workspace_quota_exceeded" } }, 429, {
      "retry-after": "59247",
      "x-pi-trace-id": "trace-quota",
    }),
  )
  const relay = makeRelay(fetchImpl)
  const res = await relay(CHAT_URL, postJson("openai/gpt-6.2-sol-free"))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "59247")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(res.headers.get("x-pi-trace-id"), "trace-quota")
  const body = await readJson(res)
  assert.equal(body.error.code, "model_workspace_quota_exceeded")
  assert.match(body.error.message, /余额不足/)
  assert.match(body.error.message, /余额/)
})

test("upstream error matrix through the relay", async () => {
  const cases = [
    [401, { error: { message: "bad key", type: "auth", code: "api_key_not_found" } }, 401, "session_expired", "expired"],
    [402, { error: { message: "Top up", type: "billing", code: "insufficient_balance" } }, 429, "insufficient_balance", "kept"],
    [403, { error: { message: "Tier 2", type: "authz", code: "model_tier_not_allowed" } }, 403, "model_tier_not_allowed", "kept"],
    [404, { error: { message: "no provider", type: "routing", code: "no_eligible_provider" } }, 404, "model_unavailable", "kept"],
    [400, { error: { message: "too long", type: "invalid", code: "context_length_exceeded" } }, 400, "context_length_exceeded", "kept"],
    [503, { error: { message: "down", type: "api_error", code: "provider_unavailable" } }, 503, "upstream_error", "kept"],
  ]
  for (const [up, payload, wantStatus, wantCode, wantSignIn] of cases) {
    const fetchImpl = recorder(() => jsonResponse(payload, up, { "retry-after": up === 402 ? "" : "5" }))
    const relay = makeRelay(fetchImpl)
    const res = await relay(CHAT_URL, postJson("openai/gpt-6.2-sol-free"))
    assert.equal(res.status, wantStatus, `upstream ${up}`)
    assert.equal(res.headers.get("x-magpie-sign-in"), wantSignIn, `upstream ${up}`)
    const body = await readJson(res)
    assert.equal(body.error.code, wantCode, `upstream ${up}`)
    if (wantStatus === 429) assert.ok(res.headers.get("retry-after"))
  }
})

test("non-JSON upstream error bodies are wrapped, not crashed", async () => {
  const fetchImpl = recorder(() => new Response("bad gateway html", { status: 502, headers: { "content-type": "text/html" } }))
  const relay = makeRelay(fetchImpl)
  const res = await relay(CHAT_URL, postJson("openai/gpt-6.2-sol-free"))
  assert.equal(res.status, 502)
  const body = await readJson(res)
  assert.equal(body.error.code, "upstream_error")
  assert.match(body.error.message, /bad gateway html/)
})

test("SSE stream is forwarded byte-for-byte with framing headers cleaned", async () => {
  const frames = [
    'data: {"id":"c1","choices":[{"delta":{"content":"你"}}]}\n\n',
    'data: {"id":"c1","choices":[{"delta":{"content":"好"}}]}\n\n',
    "data: [DONE]\n\n",
  ]
  const fetchImpl = recorder(() => sseResponse(frames, 200, { "x-pi-trace-id": "trace-sse", "content-length": "999" }))
  const relay = makeRelay(fetchImpl)
  const res = await relay(CHAT_URL, postJson("openai/gpt-6.2-sol-free", { body: { stream: true } }))
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  assert.equal(res.headers.get("content-length"), null)
  assert.equal(res.headers.get("content-encoding"), null)
  assert.equal(res.headers.get("x-pi-trace-id"), "trace-sse")
  const text = await res.text()
  assert.equal(text, frames.join(""))
})

test("POST transport failure -> 503 kept, exactly one upstream call (no plugin retry)", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls++
    throw Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })
  }
  const relay = makeRelay(fetchImpl)
  const res = await relay(CHAT_URL, postJson("openai/gpt-6.2-sol-free"))
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const body = await readJson(res)
  assert.equal(body.error.code, "upstream_error")
  assert.equal(calls, 1)
})

test("GET retries once on a transport blip, then succeeds; persistent failure = 2 calls", async () => {
  let n = 0
  const ok = recorder(() => {
    n++
    if (n === 1) throw Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })
    return jsonResponse({ object: "list", data: [{ id: "x" }] })
  })
  const relay = makeRelay(ok)
  const res = await relay("https://api.pirouter.ai/v1/models", { method: "GET" })
  assert.equal(res.status, 200)
  assert.equal(ok.calls.length, 2)

  let m = 0
  const bad = async () => {
    m++
    throw Object.assign(new Error("fetch failed"), { code: "ENOTFOUND" })
  }
  const relay2 = makeRelay(bad)
  const res2 = await relay2("https://api.pirouter.ai/v1/models", { method: "GET" })
  assert.equal(res2.status, 503)
  assert.equal(m, 2)
})

test("POST TTFB timeout -> 504 kept, upstream signal aborted, single call", async () => {
  let captured
  let calls = 0
  const fetchImpl = (url, init) => {
    calls++
    captured = init.signal
    return new Promise((resolve) => setTimeout(() => resolve(jsonResponse({ late: true })), 300))
  }
  const relay = makeRelay(fetchImpl, { ttfbInferenceMs: 30 })
  const res = await relay(CHAT_URL, postJson("openai/gpt-6.2-sol-free"))
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const body = await readJson(res)
  assert.equal(body.error.code, "upstream_error")
  assert.equal(calls, 1)
  assert.equal(captured.aborted, true)
  await new Promise((r) => setTimeout(r, 320))
})

test("GET timeout uses the shorter read timeout knob", async () => {
  const fetchImpl = () => new Promise((resolve) => setTimeout(() => resolve(jsonResponse({})), 300))
  const relay = makeRelay(fetchImpl, { ttfbReadMs: 30 })
  const res = await relay("https://api.pirouter.ai/v1/models", { method: "GET" })
  assert.equal(res.status, 504)
  await new Promise((r) => setTimeout(r, 320))
})

test("already-aborted request -> 499, zero calls", async () => {
  const fetchImpl = recorder(() => jsonResponse({}))
  const relay = makeRelay(fetchImpl)
  const ctrl = new AbortController()
  ctrl.abort()
  const res = await relay(CHAT_URL, { ...postJson("openai/gpt-6.2-sol-free"), signal: ctrl.signal })
  assert.equal(res.status, 499)
  assert.equal(fetchImpl.calls.length, 0)
})

test("204 responses are passed through without a body", async () => {
  const fetchImpl = recorder(() => new Response(null, { status: 204 }))
  const relay = makeRelay(fetchImpl)
  const res = await relay(CHAT_URL, postJson("openai/gpt-6.2-sol-free"))
  assert.equal(res.status, 204)
  assert.equal(await res.text(), "")
})