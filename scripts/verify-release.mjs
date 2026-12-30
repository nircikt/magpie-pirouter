#!/usr/bin/env node
// Release gate for magpie-pirouter.
//   node scripts/verify-release.mjs            local checks (version/CHANGELOG/git/tag-at-HEAD/check.mjs)
//   node scripts/verify-release.mjs --remote   also verify the pushed tag + GitHub Release (gh)
// Options: --tag vX.Y.Z (default v<package version>), --allow-dirty
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const allowDirty = args.includes("--allow-dirty")
const remote = args.includes("--remote")
const tagIdx = args.indexOf("--tag")
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
const tag = tagIdx >= 0 ? args[tagIdx + 1] : `v${pkg.version}`
const REPO = "nircikt/magpie-pirouter"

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
const run = (cmd, a, opts = {}) => spawnSync(cmd, a, { cwd: root, encoding: "utf8", timeout: 180_000, ...opts })
const git = (...a) => run("git", a)

console.log(`verify-release ${tag} (package ${pkg.version})`)

ok("tag is v<version>", tag === `v${pkg.version}`, `tag=${tag} version=${pkg.version}`)
ok("tag matches vX.Y.Z", /^v\d+\.\d+\.\d+$/.test(tag), tag)

const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8")
ok("CHANGELOG has an entry for this version", new RegExp(`^## \\[?${pkg.version.replace(/\./g, "\\.")}`, "m").test(changelog))
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8")
ok("README names the plugin and repo", readme.includes("magpie-pirouter") && readme.includes(REPO))
ok("README documents the install command", readme.includes("magpie plugin add"))
ok("README documents error-time behavior (failCredit vs failRate)", /余额不足/.test(readme) && /failCredit|failRate/.test(readme))
ok("README does not contain any long key", !/sk-pi-[A-Za-z0-9_-]{25,}/.test(readme))

console.log("\n== check gate")
const chk = run(process.execPath, ["scripts/check.mjs"])
ok("scripts/check.mjs exits 0", chk.status === 0, (chk.stdout ?? "").split("\n").filter((l) => l.includes("FAIL") || l.includes("CHECK")).join(" | "))
const chkSummary = (chk.stdout ?? "").split("\n").find((l) => l.includes("CHECK PASS") || l.includes("CHECK FAIL"))
if (chkSummary) console.log(`     ${chkSummary}`)

console.log("\n== git")
const inside = git("rev-parse", "--is-inside-work-tree")
ok("is a git work tree", inside.status === 0 && inside.stdout.trim() === "true", inside.stderr?.trim())
if (inside.status === 0) {
  const status = git("status", "--porcelain")
  ok("worktree is clean (use --allow-dirty to skip)", status.status === 0 && (allowDirty || status.stdout.trim() === ""), status.stdout.trim().slice(0, 300))
  const head = git("rev-parse", "HEAD")
  const headSha = head.stdout.trim()
  ok("HEAD resolves", head.status === 0 && /^[0-9a-f]{40}$/.test(headSha), headSha)
  const branch = git("rev-parse", "--abbrev-ref", "HEAD")
  ok("on main branch", branch.stdout.trim() === "main", branch.stdout.trim())
  const tagRev = git("rev-parse", "-q", "--verify", `refs/tags/${tag}`)
  ok(`local tag ${tag} exists`, tagRev.status === 0, tagRev.stderr?.trim())
  if (tagRev.status === 0) {
    const tagCommit = git("rev-parse", "-q", "--verify", `${tag}^{commit}`)
    ok("tag points at HEAD", tagCommit.stdout.trim() === headSha, `tag=${tagCommit.stdout.trim()} head=${headSha}`)
    const catFile = git("cat-file", "-t", `refs/tags/${tag}`)
    ok("tag is annotated", catFile.stdout.trim() === "tag", catFile.stdout.trim())
  }
  const origin = git("remote", "get-url", "origin")
  ok("origin points to GitHub repo", origin.status === 0 && origin.stdout.includes(REPO), origin.stdout.trim())

  if (remote) {
    console.log("\n== remote")
    const remoteHead = git("ls-remote", "origin", "refs/heads/main")
    ok("origin/main == local HEAD", remoteHead.status === 0 && remoteHead.stdout.trim().split(/\s+/)[0] === headSha, remoteHead.stdout.trim())
    const lsTag = git("ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`)
    const refs = Object.fromEntries((lsTag.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).map((l) => { const [sha, ref] = l.split(/\s+/); return [ref, sha] }))
    const remoteCommit = refs[`refs/tags/${tag}^{}`] ?? refs[`refs/tags/${tag}`]
    ok("remote tag resolves to HEAD commit", Boolean(remoteCommit) && remoteCommit === headSha, `remote=${remoteCommit ?? "missing"} head=${headSha}`)
    const rel = run("gh", ["release", "view", tag, "--repo", REPO, "--json", "tagName,isDraft,isPrerelease,url,targetCommitish"])
    if (rel.status === 0) {
      const info = JSON.parse(rel.stdout)
      ok("GitHub Release exists and is published (not draft/prerelease)", info.tagName === tag && info.isDraft === false && info.isPrerelease === false, JSON.stringify({ tagName: info.tagName, isDraft: info.isDraft, isPrerelease: info.isPrerelease }))
      ok("GitHub Release url present", typeof info.url === "string" && info.url.includes("/releases/tag/"), String(info.url))
    } else {
      ok("GitHub Release exists and is published (not draft/prerelease)", false, (rel.stderr ?? "").trim().slice(0, 200))
    }
  }
}

console.log(`\n${fail === 0 ? "RELEASE GATE PASS" : "RELEASE GATE FAIL"}: ${pass} ok, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)