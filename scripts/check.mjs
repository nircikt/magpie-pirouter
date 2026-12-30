#!/usr/bin/env node
// Delivery gate for magpie-pirouter. Node 22+; zero dependencies.
// Run: node scripts/check.mjs   (exit 0 = CHECK PASS)
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let pass = 0
let fail = 0
const ok = (name, cond, detail = "") => {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ""}`)
  }
}
const section = (t) => console.log(`\n== ${t}`)
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8")
const exists = (rel) => fs.existsSync(path.join(root, rel))

// ---------------------------------------------------------------- A. package / manifest
section("A. package + magpie manifest")
const pkg = JSON.parse(read("package.json"))
const VERSION = pkg.version
ok("package name is magpie-pirouter", pkg.name === "magpie-pirouter")
ok("version is semver", /^\d+\.\d+\.\d+$/.test(VERSION), VERSION)
ok("type=module + main/exports point to index.mjs", pkg.type === "module" && pkg.main === "./index.mjs" && pkg.exports === "./index.mjs")
ok("entry file exists", exists("index.mjs"))
ok("license MIT", pkg.license === "MIT" && exists("LICENSE"))
ok("magpie.name is PiRouter", pkg.magpie?.name === "PiRouter")
ok("magpie.providers.pirouter declared", pkg.magpie?.providers?.pirouter?.id === "pirouter" && pkg.magpie?.providers?.pirouter?.name === "PiRouter")
const iconB64 = String(pkg.magpie?.icon ?? "").replace(/^data:image\/svg\+xml;base64,/, "")
let iconSvg = ""
try { iconSvg = Buffer.from(iconB64, "base64").toString("utf8") } catch { /* handled below */ }
ok("magpie.icon is a base64 SVG", pkg.magpie.icon?.startsWith("data:image/svg+xml;base64,") && iconSvg.includes("<svg") && iconSvg.includes("</svg>"))
ok("package maxConcurrency is an integer 1..1000", Number.isInteger(pkg.magpie.maxConcurrency) && pkg.magpie.maxConcurrency >= 1 && pkg.magpie.maxConcurrency <= 1000)
ok("test script uses node --test glob", pkg.scripts?.test?.includes("--test"))
const requiredFiles = ["README.md", "CHANGELOG.md", "ERROR-CODES.md", "docs/protocol.md", "scripts/check.mjs", "scripts/verify-release.mjs", ".gitignore", "registry-entry.json"]
for (const f of requiredFiles) ok(`exists ${f}`, exists(f))
ok("files whitelist ships index + src + scripts/check + README + CHANGELOG + ERROR-CODES + docs", Array.isArray(pkg.files) && ["index.mjs", "src", "scripts/check.mjs", "README.md", "CHANGELOG.md", "ERROR-CODES.md", "docs"].every((f) => pkg.files.includes(f)))
ok("files whitelist does not ship tests or .git", !(pkg.files ?? []).some((f) => f === "tests" || f === ".git"))
const srcFiles = fs.readdirSync(path.join(root, "src")).filter((f) => f.endsWith(".mjs")).sort()
ok("src contains the expected modules", ["auth.mjs", "catalog.mjs", "errors.mjs", "models.static.mjs", "provider.mjs", "relay.mjs"].every((f) => srcFiles.includes(f)), srcFiles.join(","))

// ---------------------------------------------------------------- B. source hygiene
section("B. source hygiene (encoding / imports / secrets)")
const textFiles = []
const walk = (rel) => {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (e.name === ".git" || e.name === "node_modules") continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) walk(r)
    else if (/\.(mjs|js|json|md|txt|yml|yaml)$/i.test(e.name)) textFiles.push(r)
  }
}
walk("")
ok("text file count sane", textFiles.length >= 12, String(textFiles.length))
let badChar = []
for (const f of textFiles) {
  const t = read(f)
  if (t.includes("\uFFFD")) badChar.push(`${f}:U+FFFD`)
  // control chars other than \n \r \t
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(t)) badChar.push(`${f}:ctrl`)
}
ok("no U+FFFD / stray control characters", badChar.length === 0, badChar.join(","))
const importBad = []
for (const f of ["index.mjs", ...srcFiles.map((x) => `src/${x}`)]) {
  const t = read(f)
  for (const m of t.matchAll(/(?:^|\n)\s*import[^"']*?from\s+["']([^"']+)["']/g)) {
    const spec = m[1]
    if (!spec.startsWith(".") && !spec.startsWith("node:")) importBad.push(`${f} -> ${spec}`)
  }
  for (const m of t.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)) {
    const spec = m[1]
    if (!spec.startsWith(".") && !spec.startsWith("node:")) importBad.push(`${f} -> ${spec}`)
  }
}
ok("runtime code only imports relative modules or node: builtins (zero npm deps)", importBad.length === 0, importBad.join(","))
const secretHits = []
for (const f of textFiles) {
  if (f.startsWith("tests/")) continue
  const t = read(f)
  const patterns = [/sk-pi-[A-Za-z0-9_-]{25,}/, /sk-[A-Za-z0-9_-]{32,}/, /ghp_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/]
  for (const re of patterns) if (re.test(t)) secretHits.push(`${f}:${re}`)
}
ok("no API keys / tokens / private keys in the repo (tests excluded)", secretHits.length === 0, secretHits.join(","))
ok("test fixtures never contain a realistic long key", !/sk-pi-[A-Za-z0-9_-]{25,}/.test(read("tests/helpers.mjs")))

// ---------------------------------------------------------------- C. static snapshot
section("C. bundled model snapshot")
const staticMod = await import(pathToFileURL(path.join(root, "src/models.static.mjs")).href)
const S = staticMod.STATIC_MODELS
const AL = staticMod.MODEL_ALIASES
ok("63 models in snapshot", S.length === 63, String(S.length))
ok("unique ids", new Set(S.map((d) => d.id)).size === S.length)
ok("55 active + 8 retired", S.filter((d) => !d.deprecated).length === 55 && S.filter((d) => d.deprecated).length === 8)
ok("3 free ids", S.filter((d) => d.free).map((d) => d.id).sort().join(",") === "openai/gpt-6.2-astra-free,openai/gpt-6.2-sol-free,openai/gpt-6.3-astra-free")
ok("alias table targets all exist and never shadow canonical ids", Object.entries(AL).every(([a, t]) => S.some((d) => d.id === t) && !S.some((d) => d.id === a)))
ok("gpt-6.2-sol-free carries verified numbers (640k ctx / 128k out / free)", (() => { const d = S.find((x) => x.id === "openai/gpt-6.2-sol-free"); return d && d.context === 640000 && d.output === 128000 && d.free === true && d.reasoning && d.toolcall && d.tag === "免费" })())

// ---------------------------------------------------------------- D. plugin smoke (no network)
section("D. plugin contract smoke (offline)")
const { PiRouterPlugin } = await import(pathToFileURL(path.join(root, "index.mjs")).href)
const noNet = async () => { throw new Error("check:offline") }
const plugin = await PiRouterPlugin({}, { fetch: noNet })
const cfg = {}
await plugin.config(cfg)
const p = cfg.provider?.pirouter
ok("config() seeds provider.pirouter", Boolean(p) && p.name === "PiRouter" && p.api === "https://api.pirouter.ai/v1" && p.npm === "@ai-sdk/openai-compatible")
ok("static config has 55 active models, free flags and zero cost", Object.keys(p.models).length === 55 && p.models["openai/gpt-6.2-sol-free"].free === true && p.models["openai/gpt-6.2-sol-free"].cost.input === 0 && p.models["openai/gpt-6.2-sol-free"].tool_call === true)
const mine = { name: "x" }
const cfgIdem = { provider: { pirouter: mine } }
await plugin.config(cfgIdem)
ok("config() is idempotent (??= keeps user data)", cfgIdem.provider.pirouter === mine)
const method = plugin.auth.methods[0]
ok("auth method: api key only (console Turnstile/OAuth documented as not-implemented)", plugin.auth.methods.length === 1 && method.type === "api" && method.prompts?.length === 1)
const good = method.authorize({ key: "  Bearer sk-pi-check-0123456789  " })
ok("authorize(): success keeps credential at top level, type written last", good.type === "success" && good.key === "sk-pi-check-0123456789" && Object.keys(good).at(-1) === "type")
ok("authorize(): rejects too-short / whitespace keys", method.authorize({ key: "short" }).type === "failed" && method.authorize({ key: "sk-pi-abc def ghi jkl mno" }).type === "failed")
ok("auth.maxConcurrency matches package.json magpie.maxConcurrency", plugin.auth.maxConcurrency === pkg.magpie.maxConcurrency)
ok("no usage() hook (no fabricated quota card)", plugin.auth.usage === undefined)
const unauth = await plugin.auth.loader(async () => undefined)
const r401 = await unauth.fetch("https://api.pirouter.ai/v1/chat/completions", { method: "POST", body: "{}" })
ok("loader: missing auth -> 401 sign_in_required + x-magpie-sign-in: expired", r401.status === 401 && r401.headers.get("x-magpie-sign-in") === "expired" && (await r401.json()).error.code === "sign_in_required")
const authed = await plugin.auth.loader(async () => ({ type: "api", key: "sk-pi-check-0123456789" }))
ok("loader: signed-in returns baseURL BASE + apiKey", authed.baseURL === "https://api.pirouter.ai/v1" && authed.apiKey === "sk-pi-check-0123456789" && typeof authed.fetch === "function")
const r502 = await authed.fetch("https://evil.example/v1/chat/completions", { method: "POST", body: "{}" })
ok("relay: foreign host refused locally (502 kept)", r502.status === 502 && r502.headers.get("x-magpie-sign-in") === "kept")
const r404 = await authed.fetch("https://api.pirouter.ai/v1/embeddings", { method: "POST", body: "{}" })
ok("relay: non-allowlisted path refused locally (404 not_supported)", r404.status === 404 && (await r404.json()).error.code === "not_supported")
const I = plugin._internal
ok("relay: alias rewrite gpt-6.2-sol-free -> openai/gpt-6.2-sol-free", I.rewriteModelAliases('{"model":"gpt-6.2-sol-free"}') === '{"model":"openai/gpt-6.2-sol-free"}')
const q = I.mapUpstreamError(429, { error: { message: "x", code: "model_workspace_quota_exceeded" } }, { retryAfterRaw: "59247" })
ok("errors: 429 quota -> failCredit wording + Retry-After kept + kept sign-in", q.status === 429 && q.retryAfter === 59247 && /余额不足/.test(q.message) && q.signIn === "kept")
const rl = I.mapUpstreamError(429, { error: { message: "x", code: "workspace_rpm_exceeded" } }, { retryAfterRaw: "2" })
ok("errors: 429 rate limit -> no broke wording + Retry-After", rl.status === 429 && rl.retryAfter === 2 && !/(余额|欠费|充值|balance|credit)/i.test(rl.message))
ok("errors: 401 -> session_expired/expired; 403 tier -> kept; 404 -> model_unavailable", (() => { const a = I.mapUpstreamError(401, { error: { code: "api_key_not_found", message: "m" } }); const b = I.mapUpstreamError(403, { error: { code: "model_tier_not_allowed", message: "m" } }); const c = I.mapUpstreamError(404, { error: { code: "no_eligible_provider", message: "m" } }); return a.code === "session_expired" && a.signIn === "expired" && b.status === 403 && b.signIn === "kept" && c.code === "model_unavailable" && c.signIn === "kept" })())
ok("errors: 402 -> 429 余额不足 with 3600s default", (() => { const e = I.mapUpstreamError(402, { error: { code: "insufficient_balance", message: "top up" } }); return e.status === 429 && e.retryAfter === 3600 && /余额不足/.test(e.message) })())

// ---------------------------------------------------------------- E. unit tests
section("E. unit tests (node --test)")
const testFiles = fs.readdirSync(path.join(root, "tests")).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => `tests/${f}`)
ok("test files present (contract/errors/relay/catalog/static)", ["tests/catalog.test.mjs", "tests/contract.test.mjs", "tests/errors.test.mjs", "tests/relay.test.mjs", "tests/static.test.mjs"].every((f) => testFiles.includes(f)), testFiles.join(","))
const run = spawnSync(process.execPath, ["--test", ...testFiles], { cwd: root, encoding: "utf8", timeout: 180_000 })
const summary = (run.stdout ?? "").split("\n").filter((l) => /^# (tests|pass|fail) /.test(l)).join(" | ")
ok("node --test exits 0", run.status === 0, `status=${run.status} ${summary} ${run.stderr?.slice(0, 200) ?? ""}`)
console.log(`     ${summary}`)

// ---------------------------------------------------------------- summary
console.log(`\n${fail === 0 ? "CHECK PASS" : "CHECK FAIL"}: ${pass} ok, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)