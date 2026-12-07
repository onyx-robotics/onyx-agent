import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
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
  downloadFiles,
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
function runWithExperimentsOut(cancel?: () => never, more: Record<string, unknown> = {}) {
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
    ...more,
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

test("an experiment's scoring and its gate's run are cancelled with it", async () => {
  const { sup, cancelled } = runWithExperimentsOut()
  sup["run"].write("workers/w1/stages.json", {
    "exp-out": ["its-scoring", "gate-run"],
    "exp-ended": ["x"],
  })
  await sup["finish"]()
  expect(cancelled).toEqual([["exp-out", "its-scoring", "gate-run"]])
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

/** A platform where an experiment has ended and its scoring is where `scoring` says. */
function scoredExperiment(scoring: () => Record<string, unknown>) {
  const jobs: Record<string, () => Record<string, unknown>> = {
    "exp-out": () => ({ attempt: 1, state: "ended", outcome: "succeeded" }),
    "its-scoring": scoring,
  }
  const items: Record<string, unknown> = {
    "exp-out": { props: { stage: "run", endpoint: "t.bench", git_sha: "c0ffee" }, metrics: [] },
    "its-scoring": { props: { scores: "exp-out" }, metrics: [{ property: "t.score", value: 3 }] },
  }
  const { sup } = runWithExperimentsOut(undefined, {
    getJob: async (id: string) => jobs[id]!(),
    getEntity: async (id: string) => items[id],
    jobFiles: async () => ({ site: null, dir: null, files: [] }),
  })
  sup["run"].write("workers/w1/scorings.json", { "exp-out": "its-scoring" })
  const seen = new Map<string, number>()
  return { sup, look: () => sup["siteResult"]("exp-out", "w1", seen) }
}

test("an experiment is its run; its worker hears of it once its scoring has ended, with the scoring's metrics", async () => {
  let state = "running"
  const { sup, look } = scoredExperiment(() => ({
    state,
    outcome: state === "ended" ? "succeeded" : null,
  }))
  // it has run, and its scoring hasn't ended: not a result yet
  await look()
  expect(sup["state"].results["exp-out"]).toBeUndefined()
  state = "ended"
  await look()
  expect(sup["state"].results["exp-out"]).toMatchObject({
    endpoint: "t.bench",
    commit: "c0ffee",
    outcome: "succeeded",
    metrics: { "t.score": 3 },
  })
  expect(sup["state"].results["exp-out"]!.unscored).toBeUndefined()
})

test("an experiment whose scoring failed comes back failed, saying it ran and why it has no metrics", async () => {
  const { sup, look } = scoredExperiment(() => ({
    state: "ended",
    outcome: "failed",
    failure: "job",
    reason: "the scorer exited 2",
  }))
  await look()
  const r = sup["state"].results["exp-out"]!
  expect(r.outcome).toBe("failed")
  expect(r.metrics).toEqual({})
  expect(r.logTail).toContain("It ran, but its scoring failed (job: the scorer exited 2)")
})

test("an experiment with no scoring is its run alone: not scored, and not waited on", async () => {
  const { sup, look } = scoredExperiment(() => ({ state: "running", outcome: null }))
  sup["run"].write("workers/w1/scorings.json", {})
  await look()
  expect(sup["state"].results["exp-out"]).toMatchObject({ outcome: "succeeded", unscored: true })
})

test("files in the org's storage are downloaded, and one whose bytes aren't what the site recorded isn't kept", async () => {
  const good = Buffer.from("measured\n")
  const server = Bun.serve({
    port: 0,
    fetch: (req) =>
      new Response(new URL(req.url).pathname === "/missing" ? null : good, {
        status: new URL(req.url).pathname === "/missing" ? 404 : 200,
      }),
  })
  try {
    const dir = mkdtempSync(join(tmpdir(), "dl-"))
    const sha = createHash("sha256").update(good).digest("hex")
    const base = `http://127.0.0.1:${server.port}`
    const failed: string[] = []
    const got = await downloadFiles(
      [
        {
          path: "out/a.txt",
          sizeBytes: good.length,
          url: `${base}/a`,
          contentHash: sha,
          stored: true,
        },
        {
          path: "out/b.txt",
          sizeBytes: good.length,
          url: `${base}/b`,
          contentHash: "0".repeat(64),
          stored: true,
        },
        { path: "out/c.txt", sizeBytes: 1, url: `${base}/missing`, stored: true },
      ],
      dir,
      (path, why) => failed.push(`${path}: ${why}`)
    )
    expect(got).toEqual(["out/a.txt"])
    expect(readFileSync(join(dir, "out/a.txt"))).toEqual(good)
    expect(existsSync(join(dir, "out/b.txt"))).toBe(false)
    expect(failed).toEqual([
      "out/b.txt: what came isn't what the site recorded (its SHA-256 differs)",
      "out/c.txt: storage answered 404",
    ])
  } finally {
    server.stop(true)
  }
})
