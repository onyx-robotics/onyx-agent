/** A machine's role decides the commands onyx offers on it (run.ts, config.ts). */
import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readConfig, writeConfig } from "./config"
import { offered, run } from "./run"

// Role selection and help are CLI behavior. Only commands probing the actual PATH
// need a child process (commands/site.test.ts).
async function onyx(args: string[], config: string) {
  let out = ""
  let err = ""
  const code = await run(args, {
    env: { ONYX_CONFIG: config },
    isTTY: false,
    stdout: (s) => {
      out += s
    },
    stderr: (s) => {
      err += s
    },
    stdin: async function* () {},
    prompt: async () => null,
    sleep: async () => {},
  })
  return { code, out, err }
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
    ["enroll"],
    ["run"],
    ["hold", "--unit", "rig-1"],
    ["rotate"],
    ["conformance", "rig:Rig"],
    ["service", "install"],
  ])
    expect(offered("research", "site", shared)).toBe(false)
  expect(offered("site", "site", ["enroll"]) && offered("all", "site", ["enroll"])).toBe(true)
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

test("a research machine offers personal sites and research", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  writeConfig(path, { role: "research", current: null, profiles: {} })
  const help = await onyx(["help", "--human"], path)
  expect(help.out).toContain("  site ")
  expect(help.out).toContain("  research ")
})
