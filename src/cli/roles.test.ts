/** A machine's role decides the commands onyx offers on it (run.ts, config.ts). */
import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readConfig, writeConfig } from "./config"
import { offered } from "./run"

const ROOT = join(import.meta.dir, "../..")
const MAIN = [process.execPath, "--no-env-file", join(ROOT, "src/cli/main.ts")]
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("ONYX_"))
)

async function onyx(args: string[], config: string) {
  const p = Bun.spawn([...MAIN, ...args], {
    cwd: tmpdir(),
    env: { ...clean, ONYX_CONFIG: config, PATH: "/usr/bin:/bin" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { code: await p.exited, out, err }
}

test("a site has its site's commands, a research machine all but those, and every machine the common ones", () => {
  for (const common of ["setup", "status", "login", "whoami"])
    for (const role of ["all", "research", "site"] as const)
      expect(offered(role, common)).toBe(true)
  expect(offered("site", "site")).toBe(true)
  expect(offered("site", "research")).toBe(false)
  expect(offered("site", "ingest")).toBe(false)
  expect(offered("research", "research")).toBe(true)
  expect(offered("research", "site")).toBe(false)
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
