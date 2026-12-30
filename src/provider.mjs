// Provider facts + model factory for the PiRouter magpie provider plugin.
// Evidence baseline (2026-12-30, live probes on api.pirouter.ai):
//   GET  /v1/models                  -> public, 63 models (OpenAI list shape)
//   GET  /v1/models/{id}/endpoints   -> aliases, protocols, supported_endpoints, discount info
//   POST /v1/chat/completions        -> OpenAI chat (stream + non-stream)
//   POST /v1/responses               -> OpenAI Responses API
//   POST /v1/messages                -> Anthropic Messages API
//   POST /v1/images/generations|edits / POST /v1beta/models/{id}:generateContent -> media protocols
// Error envelope: { error: { message, type, code } }; 429 always carries Retry-After.
import { createRequire } from "node:module"
import { STATIC_MODELS, MODEL_ALIASES } from "./models.static.mjs"

export const PROVIDER = "pirouter"
export const PROVIDER_NAME = "PiRouter"
export const SITE = "https://pirouter.ai"
export const CONSOLE = "https://app.pirouter.ai"
export const API_ROOT = "https://api.pirouter.ai"
export const BASE = `${API_ROOT}/v1`
// Host protocol hint: "@ai-sdk/openai-compatible" makes magpie talk chat completions, the
// one endpoint PiRouter documents for every text model (also reachable via /responses and
// /messages for models that advertise them - relay forwards those paths untouched).
export const SDK = "@ai-sdk/openai-compatible"

const pkg = createRequire(import.meta.url)("../package.json")
export const VERSION = pkg.version
export const ICON = pkg.magpie.icon
export const USER_AGENT = `magpie-pirouter/${VERSION}`

export const MODALITIES = ["text", "image", "audio", "video", "pdf"]
export const EMPTY_MODS = Object.freeze({ text: false, image: false, audio: false, video: false, pdf: false })
export const STATIC_BY_ID = new Map(STATIC_MODELS.map((d) => [d.id, d]))
export { STATIC_MODELS, MODEL_ALIASES }

export const isFreeModelId = (id) => /-free$/i.test(String(id ?? ""))

// "openai: GPT-6.2 Sol (Free)" -> "GPT-6.2 Sol (Free)"; leaves unlabelled names alone.
export function cleanModelName(name, fallback = "") {
  const s = String(name ?? "").trim()
  const stripped = s.replace(/^[a-z0-9._-]+:\s*/i, "").trim()
  return stripped || fallback
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined)

// Accepts the snapshot shape ({text:true,...}) or an array of modalities.
export function inputCapsOf(def) {
  const out = { ...EMPTY_MODS }
  const raw = def?.input
  if (Array.isArray(raw)) {
    for (const m of raw) if (m in out) out[m] = true
  } else if (raw && typeof raw === "object") {
    for (const m of MODALITIES) if (raw[m] === true) out[m] = true
  }
  return out
}

export function outputCapsOf(def) {
  const out = { ...EMPTY_MODS }
  const raw = Array.isArray(def?.outputMods) ? def.outputMods : Array.isArray(def?.output) ? def.output : []
  for (const m of raw) if (m in out) out[m] = true
  if (!MODALITIES.some((m) => out[m])) out.text = true
  return out
}

const round6 = (n) => Number(n.toPrecision(6))

// Rebuild a cost object from a per-token pricing block (strings, USD/token) into
// per-million USD numbers (the unit magpie/opencode expect).
export function costFromPricing(pricing) {
  if (!pricing || typeof pricing !== "object") return undefined
  const pm = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? round6(n * 1e6) : undefined
  }
  const input = pm(pricing.prompt)
  const output = pm(pricing.completion)
  if (input === undefined || output === undefined) return undefined
  const cost = { input, output }
  const read = pm(pricing.input_cache_read)
  const write = pm(pricing.input_cache_write)
  if (read !== undefined || write !== undefined) {
    cost.cache = {}
    if (read !== undefined) cost.cache.read = read
    if (write !== undefined) cost.cache.write = write
  }
  return cost
}

// Builds one magpie model entry. `dynamic: true` uses `toolcall` (provider.models shape),
// static config uses `tool_call`; capabilities.toolcall is the same in both.
export function modelEntry(def, { dynamic = false } = {}) {
  const topToolKey = dynamic ? "toolcall" : "tool_call"
  const input = inputCapsOf(def)
  const output = outputCapsOf(def)
  const outList = MODALITIES.filter((m) => output[m])
  const inList = MODALITIES.filter((m) => input[m])
  if (!inList.includes("text")) inList.unshift("text")
  const attachment = def.attachment ?? Boolean(input.image || input.pdf || input.audio || input.video)
  const toolcall = def.toolcall === true
  const entry = {
    id: def.id,
    name: def.name || def.id,
    api: { id: def.id, url: BASE, npm: SDK },
    status: def.deprecated ? "deprecated" : "active",
    [topToolKey]: toolcall,
    attachment,
    free: def.free === true,
    capabilities: {
      reasoning: def.reasoning === true,
      attachment,
      toolcall,
      input: { ...EMPTY_MODS, ...input },
      output: { ...EMPTY_MODS, ...output },
    },
    modalities: { input: inList, output: outList },
  }
  const context = num(def.context)
  const maxOutput = num(def.output)
  if (context !== undefined || maxOutput !== undefined) {
    entry.limit = {
      ...(context !== undefined ? { context } : {}),
      ...(maxOutput !== undefined ? { output: maxOutput } : {}),
    }
  }
  if (def.free === true) entry.cost = { input: 0, output: 0 }
  else if (def.cost && typeof def.cost === "object") entry.cost = def.cost
  if (typeof def.tag === "string" && def.tag.length > 0 && def.tag.length <= 16) entry.tag = def.tag
  return entry
}

export const modelsForConfig = () =>
  Object.fromEntries(
    STATIC_MODELS.filter((d) => !d.deprecated).map((d) => [d.id, modelEntry(d, { dynamic: false })]),
  )

export const modelsForProvider = ({ includeDeprecated = true } = {}) =>
  Object.fromEntries(
    STATIC_MODELS.filter((d) => includeDeprecated || !d.deprecated).map((d) => [d.id, modelEntry(d, { dynamic: true })]),
  )

// Static snapshot + alias table as a provider.models() shaped record with the fallback marker.
export function fallbackCatalog(reason) {
  const list = modelsForProvider()
  try {
    list[Symbol.for("magpie.fellBack")] = true
    list[Symbol.for("magpie.fellBackWhy")] = String(reason ?? "live catalog unavailable")
  } catch { /* symbol write on a plain object cannot fail in practice */ }
  return list
}

// Resolve a user-supplied alias to its canonical upstream id (identity when unknown).
export function canonicalModelId(id) {
  const s = String(id ?? "")
  if (Object.prototype.hasOwnProperty.call(MODEL_ALIASES, s)) return MODEL_ALIASES[s]
  return s
}