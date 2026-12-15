import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadConfig, researchConfig } from "./config"
import { research } from "./main"
import { runDirFor, runDirPathFor } from "./supervisor"
import { RESEARCH_COMMANDS } from "./usage"

const RUN_ENV = ["ONYX_RESEARCH_RUN", "ONYX_RESEARCH_CONFIG", "ONYX_AGENT"] as const
const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  // a person's shell: not inside a run
  for (const k of RUN_ENV) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})
afterEach(() => {
  for (const k of RUN_ENV)
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
})

async function shell(...args: string[]) {
  const out: string[] = []
  const { log, error } = console
  console.log = console.error = (s: string) => void out.push(s)
  try {
    return { code: await research(args), out: out.join("\n") }
  } finally {
    console.log = log
    console.error = error
  }
}

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "onyx-main-"))
  mkdirSync(join(root, "onyx"))
  const cfg = join(root, "onyx", "research.json")
  writeFileSync(
    cfg,
    JSON.stringify({
      name: "a run",
      goal: "g",
      remote: "r",
      editable: ["a.py"],
      metrics: [{ key: "bench.time_s", better: "lower" }],
      endpoints: [{ type: "bench.sim", label: "the sim", guide: "g.md", run: "true" }],
    })
  )
  return cfg
}

test("every command a person runs prints its own usage for --help, wherever it is", async () => {
  for (const cmd of Object.keys(RESEARCH_COMMANDS))
    for (const args of [["--help"], ["-h"], ["no/such/research.json", "--help"]]) {
      const r = await shell(cmd, ...args)
      expect(r.code).toBe(0)
      expect(r.out).toStartWith(`onyx research ${cmd} <`)
    }
})

test("a person reads a run's board from its config, with nothing of the run's in the environment", async () => {
  const path = project()
  const cfg = loadConfig(path)
  const run = runDirFor(cfg)
  const track = "01a20177-99b7-7005-adb6-97dfce7d1110"
  run.write("state.json", { campaign: "c", deadline: 0, workers: {}, results: {} })
  run.write("board.json", {
    tracks: [{ id: track, name: "caching", why: "w", status: "exploring", weight: 1 }],
    hypotheses: [],
  })
  run.close()
  const r = await shell("board", path)
  expect(r.code).toBe(0)
  expect(r.out).toContain(`- ${track} [exploring, weight 1] caching: w`)
})

test("the board of a config that was never run says so, and makes no run", async () => {
  const path = project()
  await expect(shell("board", path)).rejects.toThrow("no run here yet")
  expect(existsSync(runDirPathFor(loadConfig(path)))).toBe(false)
  expect((await shell("board")).code).toBe(2)
})

test("the setup skill's config.md names every field of the config", () => {
  const md = readFileSync(
    join(import.meta.dir, "../../skills/onyx-research-setup/config.md"),
    "utf8"
  )
  const cfg = loadConfig(project())
  const ep = cfg.endpoints[0]!
  // gate is refused, and driver is run's older name
  const fields = [...Object.keys(researchConfig.shape), ...Object.keys(ep), "icon"]
  for (const f of fields.filter((f) => f !== "gate" && f !== "driver"))
    expect(md).toContain(`| \`${f}\` |`)
})
