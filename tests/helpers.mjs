// Shared test helpers. Never performs real network calls: every test injects a fake fetch.
export const FAKE_KEY = "sk-pi-test-0123456789"
export const CHAT_URL = "https://api.pirouter.ai/v1/chat/completions"

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

export function authOf(key = FAKE_KEY) {
  return { type: "api", key }
}

export function recorder(handler) {
  const calls = []
  const fn = async (url, init = {}) => {
    const entry = {
      url: String(url),
      method: init.method ?? "GET",
      headers: new Headers(init.headers ?? {}),
      body: init.body,
      signal: init.signal,
      redirect: init.redirect,
    }
    calls.push(entry)
    return handler(entry, calls.length)
  }
  fn.calls = calls
  return fn
}

export function sseResponse(chunks, status = 200, headers = {}) {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream", ...headers },
  })
}

export async function readJson(res) {
  const text = await res.text()
  try { return JSON.parse(text) } catch { return { raw: text } }
}