import test from "node:test"
import assert from "node:assert/strict"
import { STATIC_MODELS, MODEL_ALIASES } from "../src/models.static.mjs"
import { canonicalModelId, isFreeModelId, cleanModelName, modelEntry, costFromPricing, modelsForConfig, modelsForProvider } from "../src/provider.mjs"

const byId = new Map(STATIC_MODELS.map((d) => [d.id, d]))

test("snapshot invariants (63 models, unique ids, sane shapes)", () => {
  assert.equal(STATIC_MODELS.length, 63)
  assert.equal(byId.size, 63)
  for (const d of STATIC_MODELS) {
    assert.equal(typeof d.id, "string")
    assert.ok(d.id.includes("/"), `vendor-prefixed id: ${d.id}`)
    assert.equal(/\s/.test(d.id), false, `no whitespace in ${d.id}`)
    assert.equal(typeof d.name, "string")
    assert.ok(d.name.length > 0)
    assert.equal(d.name.startsWith("openai: "), false, "vendor prefix stripped from name")
    assert.equal(typeof d.reasoning, "boolean")
    assert.equal(typeof d.toolcall, "boolean")
    assert.equal(typeof d.attachment, "boolean")
    assert.equal(typeof d.free, "boolean")
    assert.equal(typeof d.input, "object")
    assert.ok(Array.isArray(d.outputMods) && d.outputMods.length > 0)
    assert.equal(d.input.text, true, `text input always on: ${d.id}`)
    if (d.free) assert.equal(d.cost, undefined, "free snapshot entries carry no list cost")
    if (!d.free) assert.ok(d.cost && typeof d.cost.input === "number" && typeof d.cost.output === "number", `paid entry has cost: ${d.id}`)
  }
})

test("free models and retired models are tagged correctly", () => {
  const free = STATIC_MODELS.filter((d) => d.free).map((d) => d.id).sort()
  assert.deepEqual(free, ["openai/gpt-6.2-astra-free", "openai/gpt-6.2-sol-free", "openai/gpt-6.3-astra-free"])
  const deprecated = STATIC_MODELS.filter((d) => d.deprecated).map((d) => d.id).sort()
  assert.equal(deprecated.length, 8)
  assert.ok(deprecated.includes("openai/gpt-6.2-astra-free"))
  assert.ok(deprecated.includes("anthropic/claude-sonnet-5"))
  assert.equal(byId.get("openai/gpt-6.2-sol-free").deprecated, undefined)

  const sol = byId.get("openai/gpt-6.2-sol-free")
  assert.equal(sol.context, 640000)
  assert.equal(sol.output, 128000)
  assert.deepEqual(sol.input, { text: true, image: true, audio: false, video: false, pdf: true })
  assert.deepEqual(sol.outputMods, ["text"])
  assert.equal(sol.reasoning, true)
  assert.equal(sol.toolcall, true)
  assert.equal(sol.tag, "免费")

  const astra = byId.get("openai/gpt-6.3-astra-free")
  assert.equal(astra.free, true)
  assert.equal(astra.deprecated, undefined)
})

test("image generation models expose image-only output and a 生图 tag", () => {
  const banana = byId.get("google/gemini-nano-banana-3")
  assert.deepEqual(banana.outputMods, ["image"])
  assert.equal(banana.tag, "生图")
  const img = modelEntry(banana, { dynamic: true })
  assert.equal(img.capabilities.output.image, true)
  assert.equal(img.capabilities.output.text, false)
  assert.deepEqual(img.modalities.output, ["image"])
  assert.equal(img.toolcall, false)
})

test("alias table: every target is a known model, no alias shadows a canonical id", () => {
  const aliases = Object.keys(MODEL_ALIASES)
  assert.ok(aliases.length >= 50)
  for (const [alias, target] of Object.entries(MODEL_ALIASES)) {
    assert.ok(byId.has(target), `alias ${alias} -> unknown ${target}`)
    assert.equal(byId.has(alias), false, `alias ${alias} shadows a canonical id`)
    assert.notEqual(alias, target)
    assert.equal(alias === "__proto__" || alias === "constructor", false)
    assert.equal(canonicalModelId(alias), target)
  }
  assert.equal(MODEL_ALIASES["gpt-6.2-sol-free"], "openai/gpt-6.2-sol-free")
  assert.equal(MODEL_ALIASES["gpt-6.2-sol:free"], "openai/gpt-6.2-sol-free")
  assert.equal(canonicalModelId("openai/gpt-6.2-sol-free"), "openai/gpt-6.2-sol-free")
  assert.equal(canonicalModelId("unknown/model"), "unknown/model")
})

test("modelEntry: static uses tool_call, dynamic uses toolcall; both share capabilities", () => {
  const def = byId.get("openai/gpt-6.2-sol-free")
  const s = modelEntry(def, { dynamic: false })
  const d = modelEntry(def, { dynamic: true })
  assert.equal(s.tool_call, true)
  assert.equal("toolcall" in s, false)
  assert.equal(d.toolcall, true)
  assert.equal("tool_call" in d, false)
  assert.equal(s.capabilities.toolcall, true)
  assert.equal(d.capabilities.toolcall, true)
  assert.equal(d.capabilities.reasoning, true)
  assert.equal(d.attachment, true)
  assert.deepEqual(d.cost, { input: 0, output: 0 })
  assert.equal(d.status, "active")
  assert.equal(d.tag, "免费")
  // every capability bit is explicit (five booleans)
  for (const side of ["input", "output"]) {
    assert.deepEqual(Object.keys(d.capabilities[side]).sort(), ["audio", "image", "pdf", "text", "video"])
  }
})

test("modelEntry: deprecated -> status deprecated; missing limits omitted; unknown numbers dropped", () => {
  const deadEntry = modelEntry(byId.get("anthropic/claude-sonnet-5"), { dynamic: false })
  assert.equal(deadEntry.status, "deprecated")
  const weird = modelEntry({ id: "x/y", input: { text: true }, outputMods: ["text"], context: NaN, output: -1, cost: null, tag: "x".repeat(40) })
  assert.equal("limit" in weird, false)
  assert.equal("cost" in weird, false)
  assert.equal("tag" in weird, false)
  assert.equal(weird.free, false)
  assert.equal(weird.tool_call, false)
})

test("fallback factories: config excludes deprecated (55), provider includes all (63)", () => {
  const cfg = modelsForConfig()
  const prov = modelsForProvider()
  assert.equal(Object.keys(cfg).length, 55)
  assert.equal(Object.keys(prov).length, 63)
  for (const [id, m] of Object.entries(cfg)) {
    assert.equal(m.status, "active")
    assert.equal(m.id, id)
    assert.equal(m.api.id, id)
  }
})

test("helpers: cleanModelName / isFreeModelId / costFromPricing", () => {
  assert.equal(cleanModelName("openai: GPT-6.2 Sol (Free)"), "GPT-6.2 Sol (Free)")
  assert.equal(cleanModelName("x-ai: Grok 4.7"), "Grok 4.7")
  assert.equal(cleanModelName("Plain Name"), "Plain Name")
  assert.equal(cleanModelName("", "fallback"), "fallback")
  assert.equal(isFreeModelId("openai/gpt-6.2-sol-free"), true)
  assert.equal(isFreeModelId("openai/gpt-6.2-sol-free-x"), false)
  assert.equal(isFreeModelId(undefined), false)
  assert.deepEqual(costFromPricing({ prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000001", input_cache_write: "0.0000025" }), {
    input: 2,
    output: 10,
    cache: { read: 0.1, write: 2.5 },
  })
  assert.equal(costFromPricing({}), undefined)
  assert.equal(costFromPricing({ prompt: "x", completion: "1" }), undefined)
  assert.equal(costFromPricing(null), undefined)
})