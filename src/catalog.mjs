// Live model catalog for PiRouter.
// GET {BASE}/models (public, 63 models as of 2026-12-30) is fetched with the account's
// API key; TTL success 10 min / failure 30 s / inflight dedupe / per-account isolation.
// Any failure (network, non-2xx, empty list, timeout) falls back to the bundled snapshot
// marked with Symbol.for("magpie.fellBack") so the host knows it is a fallback.
import { createHash } from "node:crypto"
import {
  BASE, STATIC_BY_ID, EMPTY_MODS, cleanModelName, costFromPricing, fallbackCatalog,
  isFreeModelId, modelEntry,
} from "./provider.mjs"

export const OK_TTL = 10 * 60_000
export const FAIL_TTL = 30_000
export const MAX_ENTRIES = 64
export const CATALOG_TIMEOUT_MS = 10_000

const hashKey = (t) => createHash("sha256").update(String(t ?? "")).digest("hex").slice(0, 16)
const INPUT_MAP = { text: "text", image: "image", audio: "audio", video: "video", file: "pdf", pdf: "pdf" }

const posNum = (...vals) => {
  for (const v of vals) if (typeof v === "number" && Number.isFinite(v) && v > 0) return v
  return undefined
}

export function parseModels(payload) {
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : []
  const out = {}
  for (const m of list) {
    if (!m || typeof m !== "object" || typeof m.id !== "string") continue
    const id = m.id.trim()
    if (!id || id === "__proto__" || id === "constructor" || id === "prototype") continue
    const st = STATIC_BY_ID.get(id)
    const input = { ...EMPTY_MODS }
    const wireIn = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : null
    if (wireIn) for (const mod of wireIn) { const k = INPUT_MAP[String(mod).toLowerCase()]; if (k) input[k] = true }
    if (!wireIn || !Object.values(input).some(Boolean)) input.text = true
    const outputMods = []
    for (const mod of Array.isArray(m.architecture?.output_modalities) ? m.architecture.output_modalities : ["text"]) {
      const k = INPUT_MAP[String(mod).toLowerCase()]
      if (k && !outputMods.includes(k)) outputMods.push(k)
    }
    if (!outputMods.length) outputMods.push("text")
    const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : []
    const reasoning = Boolean(m.reasoning) || params.includes("reasoning") || params.includes("include_reasoning") || st?.reasoning === true
    const toolcall = params.includes("tools") || st?.toolcall === true
    const context = posNum(m.top_provider?.context_length, m.context_length, st?.context)
    const output = posNum(m.top_provider?.max_completion_tokens, st?.output)
    const free = isFreeModelId(id) || st?.free === true
    const isImageGen = outputMods.includes("image") && !outputMods.includes("text")
    const def = {
      id,
      name: cleanModelName(m.name, st?.name ?? id),
      input,
      outputMods,
      reasoning,
      toolcall,
      free,
      deprecated: st?.deprecated === true,
    }
    if (context !== undefined) def.context = context
    if (output !== undefined) def.output = output
    if (!free) {
      const cost = costFromPricing(m.pricing) ?? st?.cost
      if (cost) def.cost = cost
    }
    if (isImageGen) def.tag = "生图"
    else if (free) def.tag = "免费"
    else if (st?.tag) def.tag = st.tag
    out[id] = modelEntry(def, { dynamic: true })
  }
  return out
}

export function createCatalogReader({ fetchImpl, getHeaders = () => ({}), log = () => {} }) {
  const cache = new Map()
  const failures = new Map()
  const inflight = new Map()

  function prune(now) {
    for (const [k, v] of cache) if (now - v.at > OK_TTL) cache.delete(k)
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value)
    for (const [k, v] of failures) if (now - v.at > FAIL_TTL) failures.delete(k)
    while (failures.size > MAX_ENTRIES) failures.delete(failures.keys().next().value)
  }

  async function load(key, token) {
    const now = Date.now()
    const hit = cache.get(key)
    if (hit && now - hit.at < OK_TTL) return { models: hit.models }
    const fail = failures.get(key)
    if (fail && now - fail.at < FAIL_TTL) return { error: fail.reason }
    if (inflight.has(key)) return inflight.get(key)

    const p = (async () => {
      let timer
      const ctrl = new AbortController()
      try {
        const res = await Promise.race([
          fetchImpl(`${BASE}/models`, {
            method: "GET",
            headers: { accept: "application/json", ...getHeaders(), authorization: `Bearer ${token}` },
            signal: ctrl.signal,
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const e = new Error("catalog timeout")
              ctrl.abort(e)
              reject(e)
            }, CATALOG_TIMEOUT_MS)
          }),
        ])
        if (!res || !res.ok) throw new Error(`catalog HTTP ${res?.status ?? "?"}`)
        const body = await res.json()
        const models = parseModels(body)
        const count = Object.keys(models).length
        if (count === 0) throw new Error("catalog empty")
        cache.set(key, { at: Date.now(), models })
        failures.delete(key)
        prune(Date.now())
        return { models }
      } catch (error) {
        const reason = String(error?.message ?? error ?? "catalog failed")
        log(`pirouter catalog failed: ${reason}`)
        failures.set(key, { at: Date.now(), reason })
        prune(Date.now())
        return { error: reason }
      } finally {
        clearTimeout(timer)
        inflight.delete(key)
      }
    })()
    inflight.set(key, p)
    return p
  }

  return {
    async read(token, { force = false } = {}) {
      const key = hashKey(token)
      if (force) {
        cache.delete(key)
        failures.delete(key)
      }
      const r = await load(key, token)
      if (r.models) return r.models
      return fallbackCatalog(`live catalog unavailable: ${r.error ?? "unknown error"}`)
    },
  }
}