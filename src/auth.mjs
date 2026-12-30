// API-key login helpers for PiRouter (console -> API keys -> create key, sk-pi-...).
// The console itself is guarded by Cloudflare Turnstile + better-auth OTP/OAuth, so the
// headless entry point is a pasted API key. This file keeps parsing/validation pure.
export const KEY_PREFIX = "sk-pi-"
const MIN_KEY_LEN = 16

export function normalizeKey(input) {
  let s = String(input ?? "").trim()
  if (/^bearer\s+/i.test(s)) s = s.replace(/^bearer\s+/i, "").trim()
  s = s.replace(/^["'`]+/, "").replace(/["'`]+$/, "").trim()
  return s
}

export function keyProblem(key) {
  const k = normalizeKey(key)
  if (!k) return "请粘贴 PiRouter API key"
  if (k.length < MIN_KEY_LEN) return "API key 太短（应为控制台里 sk-pi- 开头的那一串）"
  if (/\s/.test(k)) return "API key 不能包含空白字符"
  if (/[^\x21-\x7e]/.test(k)) return "API key 只能包含可见 ASCII 字符"
  return undefined
}

// 凭据形状: { type: "api", key } stored by the host. Read liberally:
// the host keeps the key at auth.key; a few older shapes nest it.
export function tokenOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  const k = auth.key ?? auth.apiKey ?? auth.api_key ?? ""
  return normalizeKey(k)
}

// type is written last on purpose (I1-style guard: never let spread override it).
export function successOf(fields = {}) {
  return { ...fields, type: "success" }
}

export function failedOf(error) {
  const msg = typeof error === "string" ? error : error?.message ?? String(error ?? "登录失败")
  return { type: "failed", error: msg || "登录失败" }
}