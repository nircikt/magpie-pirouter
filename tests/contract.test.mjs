import test from "node:test"
import assert from "node:assert/strict"
import PiRouterPluginDefault, { PiRouterPlugin } from "../index.mjs"
import { FAKE_KEY, authOf, jsonResponse, readJson, recorder } from "./helpers.mjs"

const BASE = "https://api.pirouter.ai/v1"

test("module exports the plugin factory (named + default)", () => {
  assert.equal(typeof PiRouterPlugin, "function")
  assert.equal(PiRouterPluginDefault, PiRouterPlugin)
})

test("config() seeds provider.pirouter once and never overwrites user config", async () => {
  const plugin = await PiRouterPlugin({}, { fetch: async () => { throw new Error("no network") } })
  const cfg = {}
  await plugin.config(cfg)
  assert.ok(cfg.provider.pirouter, "provider.pirouter exists")
  const p = cfg.provider.pirouter
  assert.equal(p.name, "PiRouter")
  assert.equal(p.api, BASE)
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  assert.ok(Object.keys(p.models).length >= 50, "static models seeded")
  const free = p.models["openai/gpt-6.2-sol-free"]
  assert.ok(free)
  assert.equal(free.free, true)
  assert.equal(free.api.id, "openai/gpt-6.2-sol-free")
  assert.equal(free.tool_call, true)
  assert.equal("toolcall" in free, false, "static config uses tool_call")
  assert.equal(free.limit.context, 640000)
  assert.equal(free.limit.output, 128000)
  assert.deepEqual(free.cost, { input: 0, output: 0 })
  // no deprecated model leaks into static config
  assert.equal("openai/gpt-6.2-astra-free" in p.models, false)

  // idempotent: existing provider entry is kept
  const custom = { name: "Mine", models: { x: { id: "x" } } }
  const cfg2 = { provider: { pirouter: custom } }
  await plugin.config(cfg2)
  assert.equal(cfg2.provider.pirouter, custom)
})

test("auth method is API key, authorize returns credential at top level with type last", async () => {
  const plugin = await PiRouterPlugin({}, { fetch: async () => { throw new Error("no network") } })
  assert.equal(plugin.auth.provider, "pirouter")
  assert.equal(typeof plugin.auth.icon, "string")
  assert.ok(plugin.auth.icon.startsWith("data:image/svg+xml;base64,"))
  assert.equal(plugin.auth.maxConcurrency, 4)
  assert.equal(plugin.auth.usage, undefined, "no fabricated usage card without a balance API")
  assert.equal(plugin.auth.methods.length, 1)
  const m = plugin.auth.methods[0]
  assert.equal(m.type, "api")
  assert.equal(m.prompts.length, 1)
  assert.equal(m.prompts[0].key, "key")
  assert.equal(m.prompts[0].type, "password")
  assert.equal(m.prompts[0].validate("short"), "API key 太短（应为控制台里 sk-pi- 开头的那一串）")
  assert.equal(m.prompts[0].validate(FAKE_KEY), undefined)

  const ok = m.authorize({ key: `  Bearer ${FAKE_KEY}  ` })
  assert.equal(ok.type, "success")
  assert.equal(ok.key, FAKE_KEY)
  assert.equal(Object.keys(ok).at(-1), "type", "type written last")

  const bad = m.authorize({ key: "" })
  assert.equal(bad.type, "failed")
  assert.equal(typeof bad.error, "string")
  const space = m.authorize({ key: "sk-pi-abc def ghi jkl mno" })
  assert.equal(space.type, "failed")
})

test("loader: signed-in auth yields baseURL + apiKey + relay fetch", async () => {
  const plugin = await PiRouterPlugin({}, { fetch: async () => { throw new Error("no network") } })
  const loader = await plugin.auth.loader(async () => authOf())
  assert.equal(loader.baseURL, BASE)
  assert.equal(loader.apiKey, FAKE_KEY)
  assert.equal(typeof loader.fetch, "function")
})

test("loader: missing auth returns explicit 401 with x-magpie-sign-in expired", async () => {
  const plugin = await PiRouterPlugin({}, { fetch: async () => { throw new Error("no network") } })
  for (const getAuth of [undefined, async () => undefined, async () => { throw new Error("boom") }, async () => ({ type: "api", key: "" })]) {
    const loader = await plugin.auth.loader(getAuth)
    const res = await loader.fetch(`${BASE}/chat/completions`, { method: "POST", body: "{}" })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    const body = await readJson(res)
    assert.equal(body.error.code, "sign_in_required")
  }
})

test("provider.models: dynamic with auth key, static fallback without auth", async () => {
  const payload = {
    object: "list",
    data: [
      {
        id: "openai/gpt-6.2-sol-free",
        name: "openai: GPT-6.2 Sol (Free)",
        context_length: 640000,
        architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
        pricing: { prompt: "0.000002", completion: "0.00001" },
        top_provider: { context_length: 640000, max_completion_tokens: 128000 },
        supported_parameters: ["tools", "reasoning", "max_tokens"],
      },
    ],
  }
  const fetchImpl = recorder(() => jsonResponse(payload))
  const plugin = await PiRouterPlugin({}, { fetch: fetchImpl })
  assert.equal(plugin.provider.id, "pirouter")

  const live = await plugin.provider.models({}, { auth: authOf() })
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].url, `${BASE}/models`)
  assert.equal(fetchImpl.calls[0].headers.get("authorization"), `Bearer ${FAKE_KEY}`)
  const entry = live["openai/gpt-6.2-sol-free"]
  assert.ok(entry)
  assert.equal(entry.free, true)
  assert.equal(entry.toolcall, true)
  assert.equal("tool_call" in entry, false, "dynamic models use toolcall")
  assert.equal(entry.name, "GPT-6.2 Sol (Free)")
  assert.deepEqual(entry.limit, { context: 640000, output: 128000 })
  assert.deepEqual(entry.modalities.input, ["text", "image", "pdf"])
  assert.equal(entry.capabilities.input.pdf, true)
  assert.equal(entry.capabilities.output.text, true)
  assert.equal(entry.capabilities.output.image, false)
  assert.deepEqual(entry.cost, { input: 0, output: 0 })
  assert.equal(live[Symbol.for("magpie.fellBack")], undefined, "live catalog is not marked fellBack")

  const anon = await plugin.provider.models({}, {})
  assert.equal(fetchImpl.calls.length, 1, "no fetch without a key")
  assert.equal(Object.keys(anon).length, 63)
  assert.ok(anon["openai/gpt-6.2-sol-free"])
})

test("_internal exposes the test surface", async () => {
  const plugin = await PiRouterPlugin({}, { fetch: async () => { throw new Error("no network") } })
  const i = plugin._internal
  for (const k of ["PROVIDER", "modelsForConfig", "modelsForProvider", "fallbackCatalog", "mapUpstreamError", "rewriteModelAliases", "isAllowedRequest", "parseModels", "parseRetryAfter"]) {
    assert.ok(k in i, `_internal.${k}`)
  }
  assert.equal(i.PROVIDER, "pirouter")
})