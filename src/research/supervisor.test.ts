import { expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { RunDir } from "./state"
import { plotLink, runFacts, writeShim } from "./supervisor"

test("agents' onyx is this onyx, for its research commands only", () => {
  // a directory with a quote in it: the shim's command line survives the shell
  const run = new RunDir(join(mkdtempSync(join(tmpdir(), "onyx-it's-")), "run"))
  writeShim(run, [process.execPath, "--no-env-file", join(import.meta.dir, "../cli/main.ts")])
  const env = { ...process.env, PATH: `${run.path("bin")}:${process.env.PATH}` }
  const onyx = (...args: string[]) => {
    const p = Bun.spawnSync(["onyx", ...args], { env, stdout: "pipe", stderr: "pipe" })
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
  }

  const help = onyx("research", "help")
  expect(help.code).toBe(0)
  expect(help.out).toContain("onyx research propose")

  const other = onyx("whoami")
  expect(other.code).toBe(2)
  expect(other.out).toBe("")
  expect(other.err).toContain("only onyx research")
})

test("a run's plot is its campaign's, on the app its key is for, once it's set up", () => {
  const run = new RunDir(join(mkdtempSync(join(tmpdir(), "onyx-plot-")), "run"))
  expect(plotLink(run)).toBeNull()
  run.write("run-key.json", { url: "https://app.example/", token: "k", expiresAt: 0, agentId: "a" })
  expect(plotLink(run)).toBeNull()
  run.write("state.json", { campaign: "01a1e5eb-3b4e-7004-af33-f2325141753f" })
  expect(plotLink(run)).toBe("https://app.example/items/01a1e5eb-3b4e-7004-af33-f2325141753f/plot")
})

test("how a run went is read from its record: its driver's numbers only when a scorer judges it", () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-ran-"))
  const path = join(dir, "run.json")
  writeFileSync(
    path,
    JSON.stringify({ duration_s: 41.2, numbers: { "rig.warmup_s": 4.5, bad: "x" } })
  )
  expect(runFacts(path, true)).toEqual({
    durationS: 41.2,
    numbers: { "rig.warmup_s": 4.5 },
    staged: true,
  })
  // an endpoint that judges itself: those numbers are its metrics already
  expect(runFacts(path, false)).toEqual({ durationS: 41.2, numbers: {}, staged: false })
  expect(runFacts(join(dir, "none.json"), true)).toBeNull()
})
