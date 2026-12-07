/** A machine's role decides the commands onyx offers on it (run.ts, config.ts). */
import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readConfig, writeConfig } from "./config"
import { offered } from "./run"

const ROOT = join(import.meta.dir, "../..")
const MAIN = [process.execPath, "--no-env-file", join(ROOT, "src/cli/main.ts")]
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("ONYX_"))
)

async function onyx(args: string[], config: string, path = "/usr/bin:/bin") {
  const p = Bun.spawn([...MAIN, ...args], {
    cwd: tmpdir(),
    env: { ...clean, ONYX_CONFIG: config, PATH: path },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { code: await p.exited, out, err }
}

test("a site has its site's commands, a research machine all but a shared site's, and every machine the common ones", () => {
  for (const common of ["setup", "status", "login", "whoami"])
    for (const role of ["all", "research", "site"] as const)
      expect(offered(role, common)).toBe(true)
  expect(offered("site", "site")).toBe(true)
  expect(offered("site", "research")).toBe(false)
  expect(offered("site", "ingest")).toBe(false)
  expect(offered("research", "research")).toBe(true)
  // a research machine's own site (a run brings it up) is seen, started and stopped there
  expect(offered("research", "site")).toBe(true)
  for (const own of [["up"], ["up", "--personal"], ["down"], ["status", "--json"], ["help"]])
    expect(offered("research", "site", own)).toBe(true)
  // a site for others, and what runs one, isn't
  for (const shared of [
    ["up", "--shared"],
    ["init"],
    ["enrol"],
    ["run"],
    ["hold", "--unit", "rig-1"],
    ["rotate"],
    ["conformance", "rig:Rig"],
    ["service", "install"],
  ])
    expect(offered("research", "site", shared)).toBe(false)
  expect(offered("site", "site", ["enrol"]) && offered("all", "site", ["enrol"])).toBe(true)
  expect(offered("all", "site") && offered("all", "research")).toBe(true)
})

test("the role is kept beside the sign-ins, and an unknown one is no role", () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  writeConfig(path, { role: "site", current: null, profiles: {} })
  expect(readConfig(path).role).toBe("site")
  writeConfig(path, { role: "nonsense" as never, current: null, profiles: {} })
  expect(readConfig(path).role).toBeUndefined()
})

test("on a site, help lists only its commands and a research command says why it isn't one", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  writeConfig(path, { role: "site", current: null, profiles: {} })
  const help = await onyx(["help", "--human"], path)
  expect(help.out).toContain("  site ")
  expect(help.out).toContain("  status ")
  expect(help.out).not.toContain("  research ")
  expect(help.out).not.toContain("  ingest ")
  expect(help.out).toContain("set up for a site")
  const refused = await onyx(["research", "help"], path)
  expect(refused.code).toBe(2)
  expect(refused.err + refused.out).toContain("onyx setup --role all")
})

test("with no role, a machine has every command, as before", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  const help = await onyx(["help", "--human"], path)
  for (const cmd of ["site", "research", "ingest", "status"])
    expect(help.out).toContain(`  ${cmd} `)
})

test("onyx setup --role site remembers it, and asks nothing of research's", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  const r = await onyx(["setup", "--role", "site"], path)
  const body = JSON.parse(r.out) as { role: string; steps: { step: string }[] }
  expect(body.role).toBe("site")
  expect(body.steps.map((s) => s.step)).toEqual(["git", "site runner"])
  expect(readConfig(path).role).toBe("site")
  // no sign-in is asked of a site, so none missing is no failure
  expect(r.code).toBe(0)
  expect((await onyx(["setup", "--role", "lab"], path)).code).toBe(2)
})

test("onyx status says what's here without changing anything", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  const r = await onyx(["status"], path)
  expect(r.code).toBe(0)
  const s = JSON.parse(r.out) as Record<string, unknown>
  expect(s.role).toBe("all")
  expect(s.signedIn).toBeNull()
  expect(s.onyxSite).toBeNull() // none on this PATH
  expect(s.site).toBeNull()
})

/** A folder with an onyx-site that says what it was given. */
function fakeSite(): string {
  const bin = mkdtempSync(join(tmpdir(), "onyx-role-bin-"))
  writeFileSync(
    join(bin, "onyx-site"),
    '#!/bin/sh\n[ "$1" = --version ] && { echo "onyx-site 0"; exit 0; }\necho "args: $*"\n'
  )
  chmodSync(join(bin, "onyx-site"), 0o755)
  return bin
}

test("on a research machine, every onyx site command a run's messages name runs; a shared site's are refused, with what to do", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  writeConfig(path, { role: "research", current: null, profiles: {} })
  const bin = fakeSite()
  const site = (...args: string[]) => onyx(["site", ...args], path, `${bin}:/usr/bin:/bin`)
  // what the research runtime tells its user to run (research/site.ts, greedy.ts, supervisor.ts)
  const named = new Set<string>()
  for (const f of ["site.ts", "greedy.ts", "supervisor.ts"])
    for (const m of readFileSync(join(ROOT, "src/research", f), "utf8").matchAll(
      /onyx site ([a-z]+(?: --[a-z]+)?)/g
    ))
      named.add(m[1]!)
  expect([...named].sort()).toEqual(["down", "status", "up", "up --personal"])
  for (const cmd of named) {
    const r = await site(...cmd.split(" "))
    expect(r.code).toBe(0)
    expect(r.out).toContain(`args: ${cmd.split(" ")[0]}`)
  }
  // its own site, never a shared one
  expect((await site("up")).out).toContain("args: up --personal")
  for (const shared of [["up", "--shared"], ["enrol"], ["hold", "--unit", "rig-1"]]) {
    const r = await site(...shared)
    expect(r.code).toBe(2)
    expect(r.err + r.out).toContain("onyx setup --role site")
    expect(r.out).not.toContain("args:")
  }
  const help = await onyx(["help", "--human"], path)
  expect(help.out).toContain("  site ")
  expect(help.out).toContain("  research ")
  // ten runs of the command: past the default five seconds on a slow machine
}, 30_000)
