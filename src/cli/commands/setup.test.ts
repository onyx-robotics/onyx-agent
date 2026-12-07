import { describe, expect, test } from "bun:test"
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import { SKILLS } from "../../skills"

import { installSkills, skillDirs } from "./setup"

const SKILLS_DIR = join(import.meta.dir, "../../../skills")

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? files(p) : [p]
  })
}

describe("onyx setup", () => {
  test("the program carries every file in skills/, as it is", () => {
    const onDisk = files(SKILLS_DIR).map((p) => relative(SKILLS_DIR, p))
    expect(Object.keys(SKILLS).sort()).toEqual(onDisk.sort())
    for (const p of onDisk) expect(SKILLS[p]).toBe(readFileSync(join(SKILLS_DIR, p), "utf8"))
  })

  test("installSkills writes them under a folder, and again over an earlier copy", () => {
    const ALL = [
      "onyx",
      "onyx-research-setup",
      "onyx-driver",
      "onyx-research-base",
      "onyx-research-varop",
      "onyx-research-worker",
    ]
    const dir = mkdtempSync(join(tmpdir(), "onyx-skills-"))
    expect(installSkills(dir)).toEqual(ALL)
    expect(installSkills(dir)).toEqual(ALL)
    for (const p of Object.keys(SKILLS)) expect(readFileSync(join(dir, p), "utf8")).toBe(SKILLS[p]!)
  })

  test("each agent's skills go where it reads them", () => {
    const io = (env: Record<string, string>) => ({ env }) as never
    expect(skillDirs(io({ HOME: "/h" }), false)).toEqual({
      claude: "/h/.claude/skills",
      codex: "/h/.codex/skills",
    })
    expect(skillDirs(io({ HOME: "/h", CODEX_HOME: "/c" }), false).codex).toBe("/c/skills")
    expect(skillDirs(io({ HOME: "/h" }), true)).toEqual({
      claude: join(process.cwd(), ".claude", "skills"),
      codex: join(process.cwd(), ".agents", "skills"),
    })
  })
})

test("a skill file that's a link to somewhere gone is replaced, not written through", () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-skills-"))
  mkdirSync(join(dir, "onyx"))
  symlinkSync(join(dir, "a-checkout-since-moved", "SKILL.md"), join(dir, "onyx", "SKILL.md"))
  installSkills(dir)
  expect(lstatSync(join(dir, "onyx", "SKILL.md")).isSymbolicLink()).toBe(false)
  expect(readFileSync(join(dir, "onyx", "SKILL.md"), "utf8")).toBe(SKILLS["onyx/SKILL.md"]!)
})

test("for a site, --json's ready is what the checklist says: a missing site runner isn't ready", async () => {
  const main = [process.execPath, "--no-env-file", join(import.meta.dir, "../main.ts")]
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("ONYX_"))
  )
  const setup = async (path: string, human = false) => {
    const config = join(mkdtempSync(join(tmpdir(), "onyx-setup-")), "config.json")
    const p = Bun.spawn([...main, "setup", "--role", "site", ...(human ? ["--human"] : [])], {
      cwd: tmpdir(),
      env: { ...clean, ONYX_CONFIG: config, PATH: path },
      stdout: "pipe",
      stderr: "pipe",
    })
    return new Response(p.stdout).text()
  }
  type Said = { ready: boolean; steps: { step: string; ok: boolean }[] }
  // git, and no site runner: the human output marks it todo and says not ready, and so does JSON
  const without = JSON.parse(await setup("/usr/bin:/bin")) as Said
  expect(without.steps.find((s) => s.step === "site runner")?.ok).toBe(false)
  expect(without.ready).toBe(false)
  expect(await setup("/usr/bin:/bin", true)).toContain("Not ready yet: site runner")
  // with one: ready, in both
  const bin = mkdtempSync(join(tmpdir(), "onyx-setup-bin-"))
  writeFileSync(join(bin, "onyx-site"), '#!/bin/sh\necho "onyx-site 0"\n')
  chmodSync(join(bin, "onyx-site"), 0o755)
  const withIt = JSON.parse(await setup(`${bin}:/usr/bin:/bin`)) as Said
  expect(withIt.steps.every((s) => s.ok)).toBe(true)
  expect(withIt.ready).toBe(true)
  expect(await setup(`${bin}:/usr/bin:/bin`, true)).not.toContain("Not ready yet")
})
