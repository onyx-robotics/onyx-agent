import { expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { OnyxClient } from "../sdk"

import { researchConfig, type LoadedConfig } from "./config"
import { RunDir, type RunState, type WorkerState } from "./state"
import {
  backpressure,
  effectiveCapacity,
  plotLink,
  runFacts,
  Supervisor,
  writeShim,
} from "./supervisor"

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

const sim = { type: "minimec2.sim", site: false, capacity: 8 }
const analysis = { type: "minimec2.analysis", site: false, capacity: 2 }

test("an endpoint this machine's site runs has the site's slots at most; another machine's, what it declares", () => {
  expect(effectiveCapacity(sim, 2)).toBe(2)
  expect(effectiveCapacity(analysis, 4)).toBe(2)
  expect(effectiveCapacity({ ...sim, site: true }, 2)).toBe(8)
  // a site not answering just now: its endpoints still count for one
  expect(effectiveCapacity(sim, 0)).toBe(1)
})

test("worker slots are held back only while every endpoint has a backlog", () => {
  // the simulator's line is long, the analysis endpoint has room: workers go on
  expect(backpressure([sim, analysis], { "minimec2.sim": 6 }, 2).holding).toBe(false)
  expect(
    backpressure([sim, analysis], { "minimec2.sim": 6, "minimec2.analysis": 3 }, 2).holding
  ).toBe(false)
  // every endpoint at twice what it runs at once: held, and it says each one's line
  const all = backpressure([sim, analysis], { "minimec2.sim": 6, "minimec2.analysis": 4 }, 2)
  expect(all.holding).toBe(true)
  expect(all.why).toBe(
    "minimec2.sim 6 in flight for 2 at once, minimec2.analysis 4 in flight for 2 at once"
  )
  // by the site's slots, not the declared capacity: 4 in flight fill a 2-slot site's line, where
  // the declared 8 at once would have taken 16
  expect(backpressure([sim], { "minimec2.sim": 4 }, 2).holding).toBe(true)
  expect(backpressure([sim], { "minimec2.sim": 3 }, 2).holding).toBe(false)
  expect(backpressure([{ ...sim, site: true }], { "minimec2.sim": 15 }, 2).holding).toBe(false)
})

/** A run with one worker waiting on two experiments, one of which has ended; and a platform that records. */
function runWithExperimentsOut(cancel?: () => never) {
  const run = new RunDir(join(mkdtempSync(join(tmpdir(), "onyx-stop-")), "run"))
  const cfg = {
    ...researchConfig.parse({
      name: "stop",
      goal: "g",
      remote: "/nowhere",
      editable: ["src"],
      metrics: [{ key: "t.score", better: "higher" }],
      endpoints: [{ type: "t.bench", label: "l", guide: "g.md", driver: "true" }],
    }),
    root: run.dir,
    path: join(run.dir, "research.json"),
  } satisfies LoadedConfig
  const worker = {
    task: "w1",
    phase: "waiting",
    pending: [],
    experiments: [],
    turnJob: null,
  } as unknown as WorkerState
  run.write("state.json", {
    campaign: "c",
    supervisor: "s",
    base: { agent: "b", session: "x" },
    varop: { agent: "v", session: null, lastWake: 0, wakes: 1 },
    startedAt: 1,
    deadline: 1,
    workers: { w1: worker },
    results: { "exp-ended": { id: "exp-ended" } },
    unseen: [],
  } as unknown as RunState)
  run.workerDir("w1")
  run.write("workers/w1/pending.json", ["exp-ended", "exp-out"])
  run.write("board.json", { tracks: [], hypotheses: [{ id: "h", task: "queued-hypothesis" }] })
  const cancelled: string[][] = []
  const onyx = {
    cancelJobs: async (ids: string[]) => {
      cancel?.()
      cancelled.push(ids)
      return { jobs: ids.map((id) => ({ id, state: "ended" })) }
    },
    runnerSync: async () => ({ assign: [], cancel: [], stale: [], rejected: [], nextInMs: 1000 }),
  } as unknown as OnyxClient
  return { sup: new Supervisor(cfg, run, { onyx }), cancelled }
}

test("a run that ends cancels the experiments it still has out; the deadline alone doesn't", async () => {
  const { sup, cancelled } = runWithExperimentsOut()
  // the deadline: hypotheses still queued are cancelled, experiments go on (what's running finishes)
  await sup["closeQueue"]()
  expect(cancelled).toEqual([["queued-hypothesis"]])
  // the end, for good: the experiment still out is cancelled, the one that ended isn't asked for
  await sup["finish"]()
  expect(cancelled).toEqual([["queued-hypothesis"], ["exp-out"]])
})

test("an experiment's run and its gate's run are cancelled with it", async () => {
  const { sup, cancelled } = runWithExperimentsOut()
  sup["run"].write("workers/w1/stages.json", {
    "exp-out": ["its-run", "gate-run"],
    "exp-ended": ["x"],
  })
  await sup["finish"]()
  expect(cancelled).toEqual([["exp-out", "its-run", "gate-run"]])
})

test("a run the user stopped leaves its experiments running for the restart", async () => {
  const { sup, cancelled } = runWithExperimentsOut()
  sup["stopping"] = true
  await sup["finish"]()
  expect(cancelled).toEqual([])
})

test("a run whose experiments can't be cancelled still ends", async () => {
  const { sup, cancelled } = runWithExperimentsOut(() => {
    throw new Error("fetch failed")
  })
  await sup["finish"]()
  expect(cancelled).toEqual([])
})
