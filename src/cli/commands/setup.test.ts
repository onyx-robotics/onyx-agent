import { describe, expect, test } from "bun:test"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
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
