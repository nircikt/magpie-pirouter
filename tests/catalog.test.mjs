import test from "node:test"
import assert from "node:assert/strict"
import { createCatalogReader, parseModels, OK_TTL, FAIL_TTL } from "../src/catalog.mjs"
import { jsonResponse, recorder } from "./helpers.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy")

const listPayload = {
  object: "list",
  data: [
    {
      id: "openai/gpt-6.2-sol-free",
      name: "openai: GPT-6.2 Sol (Free)",
      context_length: 640000,
      top_provider: { context_length: 640000, max_completion_tokens: 128000 },
      architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
      pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000001" },
      supported_parameters: ["tools", "reasoning", "max_tokens"],
      reasoning: { mandatory: true, default_enabled: true },
    },
    {
      id: "z-ai/glm-5.2",
      name: "z-ai: GLM-5.2",
      context_length: 1024000,
      top_provider: { context_length: 1024000, max_completion_tokens: 128000 },
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      pricing: { prompt: "0.0000005", completion: "0.000002" },
      supported_parameters: ["tools", "temperature", "reasoning"],
    },
    {
      id: "google/gemini-nano-banana-3",
      name: "google: Nano Banana 3",
      context_length: 131072,
      top_provider: { context_length: 131072, max_completion_tokens: 65536 },
      architecture: { input_modalities: ["text", "image", "file", "video"], output_modalities: ["image"] },
      pricing: { prompt: "0.0000015", completion: "0.0000075", input_cache_read: "0.00000015" },
      supported_parameters: [],
    },
    {
      id: "openai/gpt-6.2-astra-free",
      name: "openai: GPT-6.2 Astra (Free)",
      context_length: 640000,
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      pricing: { prompt: "0", completion: "0" },
    },
    {
      id: "acme/brand-new-model",
      name: "brand-new-model",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      supported_parameters: ["tools"],
    },
    { id: "__proto__", name: "polluter" },
    { id: "constructor", name: "polluter2" },
    { name: "no id" },
  ],
}

test("parseModels maps wire fields to magpie dynamic model entries", () => {
  const models = parseModels(listPayload)
  assert.equal(Object.keys(models).length, 5)
  assert.equal(Object.prototype.hasOwnProperty.call(models, "__proto__"), false)
  assert.equal(Object.prototype.hasOwnProperty.call(models, "constructor"), false)
  assert.equal(Object.prototype.hasOwnProperty.call(models, "no id"), false)

  const free = models["openai/gpt-6.2-sol-free"]
  assert.equal(free.free, true)
  assert.equal(free.toolcall, true)
  assert.equal("tool_call" in free, false)
  assert.equal(free.capabilities.reasoning, true)
  assert.equal(free.capabilities.attachment, true)
  assert.deepEqual(free.capabilities.input, { text: true, image: true, audio: false, video: false, pdf: true })
  assert.deepEqual(free.capabilities.output, { text: true, image: false, audio: false, video: false, pdf: false })
  assert.deepEqual(free.modalities, { input: ["text", "image", "pdf"], output: ["text"] })
  assert.deepEqual(free.limit, { context: 640000, output: 128000 })
  assert.equal(free.name, "GPT-6.2 Sol (Free)")
  assert.equal(free.tag, "免费")
  assert.deepEqual(free.cost, { input: 0, output: 0 })
  assert.equal(free.api.id, "openai/gpt-6.2-sol-free")
  assert.equal(free.api.url, "https://api.pirouter.ai/v1")
  assert.equal(free.api.npm, "@ai-sdk/openai-compatible")

  const paid = models["z-ai/glm-5.2"]
  assert.equal(paid.free, false)
  assert.deepEqual(paid.cost, { input: 0.5, output: 2 })
  assert.equal(paid.tag, undefined)
  assert.equal(paid.capabilities.reasoning, true)
  assert.equal(paid.toolcall, true)

  const img = models["google/gemini-nano-banana-3"]
  assert.equal(img.capabilities.output.image, true)
  assert.equal(img.capabilities.output.text, false)
  assert.deepEqual(img.modalities.output, ["image"])
  assert.equal(img.tag, "生图")
  assert.equal(img.capabilities.toolcall, false)
  assert.deepEqual(img.cost, { input: 1.5, output: 7.5, cache: { read: 0.15 } })

  const dead = models["openai/gpt-6.2-astra-free"]
  assert.equal(dead.status, "deprecated")
  assert.equal(dead.free, true)

  const novel = models["acme/brand-new-model"]
  assert.equal(novel.name, "brand-new-model")
  assert.equal(novel.free, false)
  assert.equal("limit" in novel, false, "no invented context limits")
  assert.equal("cost" in novel, false, "no invented cost")
  assert.equal(novel.capabilities.attachment, true)
  assert.deepEqual(novel.modalities.input, ["text", "image"])
})

test("parseModels tolerates junk payloads", () => {
  assert.deepEqual(parseModels(undefined), {})
  assert.deepEqual(parseModels({}), {})
  assert.deepEqual(parseModels({ data: "nope" }), {})
  assert.deepEqual(parseModels({ data: [null, 1, "x", { id: "" }] }), {})
})

test("reader: live catalog is cached per account; TTL / failure backoff constants are sane", async () => {
  assert.equal(OK_TTL, 10 * 60_000)
  assert.equal(FAIL_TTL, 30_000)
  const fetchImpl = recorder(() => jsonResponse(listPayload))
  const reader = createCatalogReader({ fetchImpl })
  const a = await reader.read("sk-pi-keyA")
  const b = await reader.read("sk-pi-keyA")
  assert.equal(fetchImpl.calls.length, 1, "second read hits cache")
  assert.equal(a[FELL_BACK], undefined)
  assert.ok(a["openai/gpt-6.2-sol-free"])
  assert.ok(b["openai/gpt-6.2-sol-free"])
  const call = fetchImpl.calls[0]
  assert.equal(call.url, "https://api.pirouter.ai/v1/models")
  assert.equal(call.headers.get("authorization"), "Bearer sk-pi-keyA")
  assert.equal(call.headers.get("accept"), "application/json")

  await reader.read("sk-pi-keyB")
  assert.equal(fetchImpl.calls.length, 2, "cache is isolated per account token")
})

test("reader: concurrent reads are deduped in flight", async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let calls = 0
  const fetchImpl = async () => {
    calls++
    await gate
    return jsonResponse(listPayload)
  }
  const reader = createCatalogReader({ fetchImpl })
  const p1 = reader.read("sk-pi-same")
  const p2 = reader.read("sk-pi-same")
  release()
  const [m1, m2] = await Promise.all([p1, p2])
  assert.equal(calls, 1)
  assert.ok(m1["z-ai/glm-5.2"])
  assert.ok(m2["z-ai/glm-5.2"])
})

test("reader: failure falls back to the 63-model snapshot marked fellBack and backs off", async () => {
  const fetchImpl = recorder(() => jsonResponse({ error: { message: "boom" } }, 500))
  const reader = createCatalogReader({ fetchImpl })
  const m = await reader.read("sk-pi-keyC")
  assert.equal(Object.keys(m).length, 63)
  assert.equal(m[FELL_BACK], true)
  assert.match(String(m[FELL_BACK_WHY]), /live catalog unavailable/)
  assert.ok(m["openai/gpt-6.2-sol-free"])
  assert.equal(fetchImpl.calls.length, 1)
  // failure backoff: a second read inside 30 s does not hit the network again
  const m2 = await reader.read("sk-pi-keyC")
  assert.equal(m2[FELL_BACK], true)
  assert.equal(fetchImpl.calls.length, 1)
  // force ignores both caches
  await reader.read("sk-pi-keyC", { force: true })
  assert.equal(fetchImpl.calls.length, 2)
})

test("reader: empty list counts as failure (never cached as success)", async () => {
  let n = 0
  const fetchImpl = async () => {
    n++
    return jsonResponse({ object: "list", data: [] })
  }
  const reader = createCatalogReader({ fetchImpl })
  const m = await reader.read("sk-pi-empty")
  assert.equal(m[FELL_BACK], true)
  assert.equal(Object.keys(m).length, 63)
  await reader.read("sk-pi-empty")
  assert.equal(n, 1)
})

test("reader: thrown network error falls back to the snapshot", async () => {
  const thrown = createCatalogReader({
    fetchImpl: async () => { throw Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }) },
  })
  const m = await thrown.read("sk-pi-x")
  assert.equal(m[FELL_BACK], true)
  assert.equal(Object.keys(m).length, 63)
  assert.match(String(m[FELL_BACK_WHY]), /fetch failed/)
})