import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { OnyxApiError, OnyxClient, uuidv7, type BatchJobStatus } from "../sdk"

import { researchConfig, type LoadedConfig } from "./config"
import { git } from "./git"
import { boardText } from "./tools"
import type { StageJob } from "./stages"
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
  return { sup: new Supervisor(cfg, run, { onyx }), run, cfg, onyx, cancelled }
}

test("the board distinguishes held capacity from spare slots and preserves results across measurements", () => {
  const { sup } = runWithExperimentsOut()
  const run = sup["run"],
    cfg = sup["cfg"]
  try {
    cfg.workers = 128
    sup["state"].deadline = Date.now() + 60000
    sup["siteSlots"] = 1
    sup["save"]()
    run.write("board.json", { tracks: [], hypotheses: [] })
    run.write("workers/w1/pending.json", ["a", "b"])
    for (const [id, measurement, score, kind] of [
      ["a1", "first", 1, "measure"],
      ["b2", "second", 2, "measure"],
      ["ab", "first", 91, "diagnose"],
    ] as const)
      run.upsertResult({
        id,
        task: "w1",
        endpoint: "t.bench",
        commit: id,
        status: "ended",
        outcome: "succeeded",
        measurement,
        metrics: { "t.score": score },
        logTail: "not a metric",
        kind,
        endedAt: 1,
      })
    expect(sup["units"]()[0]!.free).toBe(0)
    const blocked = boardText(run, cfg)
    expect(blocked).toContain("t.bench 2 in flight for 1 at once")
    expect(blocked).not.toContain("slots will sit idle")
    expect(blocked).toContain("experiment a1")
    expect(blocked).toContain("experiment b2")
    expect(blocked).not.toContain("experiment ab")
    run.write("workers/w1/pending.json", [])
    expect(sup["units"]()[0]!.free).toBe(128)
    expect(boardText(run, cfg)).toContain("128 slots will sit idle")
  } finally {
    run.close()
  }
})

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

test("a sweep batches 100 experiments, their scores and a gate into one status request", async () => {
  const run = new RunDir(join(mkdtempSync(join(tmpdir(), "onyx-batch-poll-")), "run"))
  const cfg = {
    ...researchConfig.parse({
      name: "batch-poll",
      goal: "g",
      remote: "/nowhere",
      editable: ["src"],
      metrics: [{ key: "t.score", better: "higher" }],
      endpoints: [{ type: "t.bench", label: "l", guide: "g.md", driver: "true", scorer: "true" }],
    }),
    root: run.dir,
    path: join(run.dir, "research.json"),
  } satisfies LoadedConfig

  const pendingIds = Array.from(
    { length: 100 },
    (_, i) => `01a20000-0000-7000-8000-${String(i).padStart(12, "0")}`
  )
  const scoringMap: Record<string, string> = {}
  const gateMap: Record<string, { run: string; on: string }> = {}
  for (let i = 0; i < 100; i++) {
    scoringMap[pendingIds[i]!] = `01a20001-0000-7000-8000-${String(i).padStart(12, "0")}`
  }
  const gateRunId = "01a20002-0000-7000-8000-000000000000"
  gateMap[pendingIds[0]!] = { run: gateRunId, on: "t.sim" }

  run.write("state.json", {
    campaign: "c",
    supervisor: "s",
    base: { agent: "b", session: "x" },
    varop: { agent: "v", session: null, lastWake: 0, wakes: 1 },
    startedAt: 1,
    deadline: Date.now() + 60_000,
    workers: {
      w1: {
        task: "w1",
        attempt: 1,
        hypothesis: "h1",
        agent: "a1",
        session: "s1",
        worktree: "/tmp/w1",
        branch: "b1",
        baseCommit: "c0ffee",
        phase: "waiting",
        pending: pendingIds,
        experiments: [],
        nudges: 0,
      },
    },
    results: {},
    unseen: [],
  } satisfies RunState)
  run.write("workers/w1/pending.json", pendingIds)
  run.write("workers/w1/scorings.json", scoringMap)
  run.write("workers/w1/gates.json", gateMap)

  const httpCalls: { method: string; path: string }[] = []
  let endedFirst = false
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/api\/v1/, "")
    const method = init.method ?? "GET"
    httpCalls.push({ method, path })
    if (method === "POST" && path === "/jobs/status") {
      const body = JSON.parse(init.body as string) as { ids: string[] }
      const jobs: BatchJobStatus[] = body.ids.map((id): BatchJobStatus => {
        if (endedFirst && id === pendingIds[0]) {
          return {
            id,
            status: "ended",
            attempt: 1,
            outcome: "succeeded",
            failure: null,
            reason: null,
            unitId: null,
            startedAt: null,
            endedAt: null,
            folded: false,
            research: {
              endpoint: "t.bench",
              git_sha: "c0ffee1234",
              kind: "measure",
              gate_run: gateRunId,
              gate_on: "t.sim",
            },
            metrics: {},
            manifestLocator: null,
            refs: [],
          }
        }
        if (endedFirst && id === scoringMap[pendingIds[0]!]) {
          return {
            id,
            status: "ended",
            attempt: 1,
            outcome: "succeeded",
            failure: null,
            reason: null,
            unitId: null,
            startedAt: null,
            endedAt: null,
            folded: true,
            research: {},
            metrics: { "t.score": 42.5 },
            manifestLocator: null,
            refs: [],
          }
        }
        if (endedFirst && id === gateRunId) {
          return {
            id,
            status: "ended",
            attempt: 1,
            outcome: "succeeded",
            failure: null,
            reason: null,
            unitId: null,
            startedAt: null,
            endedAt: null,
            folded: true,
            research: {},
            metrics: {},
            manifestLocator: null,
            refs: [],
          }
        }
        return {
          id,
          status: "running",
          attempt: 1,
          outcome: null,
          failure: null,
          reason: null,
          unitId: null,
          startedAt: null,
          endedAt: null,
          folded: false,
          metrics: {},
          manifestLocator: null,
          refs: [],
        }
      })
      return Response.json({ jobs })
    }
    if (method === "GET" && path === `/entities/${pendingIds[0]}`) {
      return Response.json({
        props: {
          endpoint: "t.bench",
          git_sha: "c0ffee1234",
          kind: "measure",
          gate_run: gateRunId,
          gate_on: "t.sim",
        },
      })
    }
    if (method === "GET" && path.endsWith("/files")) {
      return Response.json({ site: null, dir: null, files: [] })
    }
    return new Response("unexpected call: " + method + " " + path, { status: 500 })
  }) as unknown as typeof fetch

  const onyx = new OnyxClient({ baseUrl: "http://x", token: "k", fetch: fakeFetch })
  const sup = new Supervisor(cfg, run, { onyx })

  // Sweep 1: all 100 pending experiments still running -> EXACTLY 1 POST /jobs/status call!
  await sup.pollSiteOnce()
  expect(httpCalls).toEqual([{ method: "POST", path: "/jobs/status" }])

  // Sweep 2: experiment 0 + its scoring + its gate run end -> resolved using batch status
  // with ZERO getJob calls and ZERO getEntity calls for scoring or gate run!
  httpCalls.length = 0
  endedFirst = true
  await sup.pollSiteOnce()
  expect(httpCalls.filter((c) => c.path === "/jobs/status")).toHaveLength(1)
  expect(
    httpCalls.filter(
      (c) => c.path.startsWith("/jobs/") && c.method === "GET" && !c.path.endsWith("/files")
    )
  ).toHaveLength(0)
  expect(httpCalls).toEqual([{ method: "POST", path: "/jobs/status" }])
  expect(run.getResult(pendingIds[0]!)?.commit).toBe("c0ffee1234")
  const saved = run.getResult(pendingIds[0]!)
  expect(saved).toMatchObject({
    id: pendingIds[0],
    outcome: "succeeded",
    metrics: { "t.score": 42.5 },
    sim: { on: "t.sim", outcome: "succeeded", metrics: {} },
  })
  run.close()
})

test("batch siteLoop gracefully falls back to per-job polling when an older server returns 404", async () => {
  let batchCalls = 0
  let getJobCalls = 0
  const { sup } = runWithExperimentsOut(undefined, {
    jobsStatus: async () => {
      batchCalls++
      throw new OnyxApiError(404, { error: { code: "not_found", message: "Not found" } })
    },
    getJob: async () => {
      getJobCalls++
      return { attempt: 1, state: "running", outcome: null, failure: null, reason: null }
    },
  })
  // First sweep hits 404 on /jobs/status and falls back immediately to getJob
  await sup.pollSiteOnce()
  expect(batchCalls).toBe(1)
  expect(getJobCalls).toBe(1)
  // Second sweep skips /jobs/status and uses per-job polling directly
  await sup.pollSiteOnce()
  expect(batchCalls).toBe(1)
  expect(getJobCalls).toBe(2)
})

test("hierarchical planner guards portfolio wakes with planningTracks.size===0, keeps v.idle=false while per-track planning is active, and restores trackSeen/trackNotes on non-ok wakes", async () => {
  const run = new RunDir(join(mkdtempSync(join(tmpdir(), "onyx-planner-guard-")), "run"))
  try {
    const cfg = {
      ...researchConfig.parse({
        name: "plan-guard",
        goal: "g",
        remote: "/nowhere",
        editable: ["src"],
        workers: 2,
        metrics: [{ key: "t.score", better: "higher" }],
        endpoints: [{ type: "t.bench", label: "l", guide: "g.md", driver: "true" }],
      }),
      root: run.dir,
      path: join(run.dir, "research.json"),
    } satisfies LoadedConfig

    run.write("board.json", {
      tracks: [
        { id: "tr-1", name: "Track 1", why: "w", status: "exploring", weight: 1 },
        { id: "tr-2", name: "Track 2", why: "w", status: "exploring", weight: 1 },
      ],
      hypotheses: [
        { id: "h-1", title: "H1", track: "tr-1", task: "task-1", priority: 1, base: null, at: 1 },
      ],
    })
    run.write("state.json", {
      campaign: "c",
      supervisor: "s",
      base: { agent: "b", session: "base-sess" },
      varop: { agent: "v", session: null, lastWake: Date.now(), wakes: 1 },
      startedAt: 1,
      deadline: Date.now() + 60_000,
      workers: {
        "task-1": {
          task: "task-1",
          attempt: 1,
          hypothesis: "h-1",
          agent: "a-1",
          session: "s-1",
          worktree: "/tmp/w1",
          branch: "b1",
          baseCommit: "c0ffee",
          phase: "done",
          pending: [],
          experiments: [],
          nudges: 0,
          ended: { outcome: "succeeded" },
        },
      },
      results: {},
      unseen: ["task-1"],
      turnNotes: [{ task: "task-1", turn: 1, text: "found something" }],
    } satisfies RunState)

    const agentCalls: { log: string }[] = []
    let nextOk = false
    const fakeAgent = async (a: { log: string }) => {
      agentCalls.push({ log: a.log })
      return {
        session: "sess-x",
        text: nextOk ? "ok" : "transient CLI error",
        ok: nextOk,
        aborted: false,
        denied: [],
      }
    }

    const sup = new Supervisor(cfg, run, {
      onyx: {
        runnerSync: async () => ({
          assign: [],
          cancel: [],
          stale: [],
          rejected: [],
          nextInMs: 1000,
        }),
        cancelJobs: async () => ({ jobs: [] }),
      } as unknown as OnyxClient,
      runAgent: fakeAgent as unknown as typeof import("./agents").runAgent,
    })

    // 1. Portfolio wake MUST NOT run while a track planner is active (`planningTracks.size > 0`)
    sup["planningTracks"].add("tr-2")
    writeFileSync(run.path("inbox", "steer.md"), "adjust weights")
    sup["planTick"](Date.now())
    expect(sup["varopBusy"]).toBe(false)
    expect(agentCalls).toHaveLength(0)

    // Once track planner finishes (`planningTracks.size === 0`), portfolio wake runs and does NOT set v.idle = true
    sup["planningTracks"].delete("tr-2")
    nextOk = true
    sup["planTick"](Date.now())
    expect(sup["varopBusy"]).toBe(true)
    await Promise.allSettled([...sup["inflight"]])
    expect(sup["varopBusy"]).toBe(false)
    // Even though portfolio wake proposed 0 new hypotheses, active tracks keep `v.idle = false`!
    expect(sup["state"].varop.idle).toBe(false)

    // 2. Non-ok `wakeTrackPlanner` result (NOT aborted!) MUST restore `trackSeen` and `trackNotes`
    sup["state"].unseen = ["task-1"]
    sup["state"].turnNotes = [{ task: "task-1", turn: 2, text: "mid-turn insight" }]
    sup["save"]()
    nextOk = false
    sup["planTick"](Date.now())
    await Promise.allSettled([...sup["inflight"]])
    expect(sup["state"].unseen).toContain("task-1")
    expect(sup["state"].turnNotes).toEqual([{ task: "task-1", turn: 2, text: "mid-turn insight" }])

    // 3. Supervisor.finish() closes the SQLite RunDir cleanly
    await sup["finish"]()
    expect(run.store.isClosed()).toBe(true)
  } finally {
    run.close()
  }
})

test("scoringFromBatchOrApi preserves time_limit_s instead of hardcoding limitS: 0", async () => {
  const run = new RunDir(join(mkdtempSync(join(tmpdir(), "onyx-scoring-limit-")), "run"))
  try {
    const cfg = {
      ...researchConfig.parse({
        name: "limit-preserve",
        goal: "g",
        remote: "/nowhere",
        editable: ["src"],
        metrics: [{ key: "t.score", better: "higher" }],
        endpoints: [
          {
            type: "t.bench",
            label: "l",
            guide: "g.md",
            driver: "true",
            scorer: "true",
            timeoutS: 2400,
          },
        ],
      }),
      root: run.dir,
      path: join(run.dir, "research.json"),
    } satisfies LoadedConfig

    run.write("state.json", {
      campaign: "c",
      supervisor: "s",
      base: { agent: "b", session: "x" },
      varop: { agent: "v", session: null, lastWake: 0, wakes: 1 },
      startedAt: 1,
      deadline: Date.now() + 60_000,
      workers: {},
      results: {},
      unseen: [],
    } satisfies RunState)

    let entityCalls = 0
    const sup = new Supervisor(cfg, run, {
      onyx: {
        getEntity: async () => {
          entityCalls++
          return { props: { time_limit_s: 3600 } }
        },
      } as unknown as OnyxClient,
    })

    const runningBatch = new Map<string, BatchJobStatus>([
      [
        "score-running",
        {
          id: "score-running",
          status: "running",
          attempt: 1,
          outcome: null,
          failure: null,
          reason: null,
          unitId: null,
          startedAt: null,
          endedAt: null,
          folded: false,
          metrics: {},
          manifestLocator: null,
          refs: [],
        },
      ],
    ])
    // Running scoring fetches time_limit_s once from entity and caches it
    const first = await sup["scoringFromBatchOrApi"]("score-running", runningBatch, {
      endpoint: "t.bench",
    })
    expect(first.ended).toBe(false)
    expect(first.limitS).toBe(3600)
    expect(entityCalls).toBe(1)

    // Second poll reuses cached limitS without an extra getEntity call
    const second = await sup["scoringFromBatchOrApi"]("score-running", runningBatch, {
      endpoint: "t.bench",
    })
    expect(second.limitS).toBe(3600)
    expect(entityCalls).toBe(1)

    // Already-ended scoring uses endpoint timeLimits locally with ZERO getEntity calls
    const endedBatch = new Map<string, BatchJobStatus>([
      [
        "score-ended",
        {
          id: "score-ended",
          status: "ended",
          attempt: 1,
          outcome: "succeeded",
          failure: null,
          reason: null,
          unitId: null,
          startedAt: null,
          endedAt: null,
          folded: true,
          metrics: { "t.score": 9.5 },
          manifestLocator: null,
          refs: [],
        },
      ],
    ])
    const ended = await sup["scoringFromBatchOrApi"]("score-ended", endedBatch, {
      endpoint: "t.bench",
    })
    expect(ended.ended).toBe(true)
    expect(ended.limitS).toBe(2400)
    expect(entityCalls).toBe(1)
  } finally {
    run.close()
  }
})

test("startWorker fails cleanly with explicit error/event when stacked base_commit cannot be resolved (never falls back to baseBranch)", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-missing-base-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "solver.py"), "x = 1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base")
  git(root, "clone", "--quiet", "--bare", src, remote)

  const run = new RunDir(join(root, "run"))
  try {
    const cfg = {
      ...researchConfig.parse({
        name: "missing-base",
        goal: "g",
        remote,
        baseBranch: "main",
        editable: ["solver.py"],
        metrics: [{ key: "t.score", better: "higher" }],
        endpoints: [{ type: "t.bench", label: "l", guide: "g.md", driver: "true" }],
      }),
      root,
      path: join(root, "onyx", "research.json"),
    } satisfies LoadedConfig

    run.write("state.json", {
      campaign: "c",
      supervisor: "s",
      base: { agent: "b", session: "base-sess" },
      varop: { agent: "v", session: null, lastWake: 0, wakes: 1 },
      startedAt: 1,
      deadline: Date.now() + 60_000,
      workers: {},
      results: {},
      unseen: [],
    } satisfies RunState)

    let agentCalled = false
    const missingSha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
    const sup = new Supervisor(cfg, run, {
      onyx: {
        getEntity: async () => ({ name: "Stacked hypothesis", summary: "depends on missing base" }),
        resolve: async () => ({ id: "agent-1" }),
        ingest: async () => ({}),
        setStatus: async () => ({}),
        listGates: async () => ({ gates: [] }),
      } as unknown as OnyxClient,
      runAgent: (async () => {
        agentCalled = true
        return { session: "s", text: "ok", ok: true, aborted: false, denied: [] }
      }) as unknown as typeof import("./agents").runAgent,
    })

    const taskId = "01a20000-0000-7000-8000-00000000ba5e"
    sup["hold"](taskId, { attempt: 1, unit: "worker-1" })

    await expect(
      sup["startWorker"]({
        id: taskId,
        type: "worker_task",
        unit: "worker-1",
        units: 1,
        attempt: 1,
        retries: 0,
        name: "stacked task",
        summary: "why",
        props: { hypothesis: "hyp-stacked", base_commit: missingSha },
        links: [],
      })
    ).rejects.toThrow(missingSha)

    expect(agentCalled).toBe(false)
    expect(sup["state"].workers[taskId]).toBeUndefined()
    expect(sup["running"].get("worker-1")).toBe(0)
    const events = run.recentEvents(10, "worker_failed")
    expect(events).toHaveLength(1)
    expect(events[0]!.task).toBe(taskId)
    expect(events[0]!.payload.requestedBase).toBe(missingSha)
    const endedReport = sup["outbox"].find((r) => r.id === taskId && r.state === "ended")
    expect(endedReport).toBeDefined()
    expect(endedReport!.outcome).toBe("failed")
    expect(String(endedReport!.reason)).toContain(missingSha)
  } finally {
    run.close()
  }
})

test("wakeVarop preserves unseen, turnNotes, and inbox messages on non-abort failure and thrown errors", async () => {
  const run = new RunDir(join(mkdtempSync(join(tmpdir(), "onyx-varop-preserve-")), "run"))
  try {
    const cfg = {
      ...researchConfig.parse({
        name: "varop-preserve",
        goal: "g",
        remote: "/nowhere",
        editable: ["src"],
        metrics: [{ key: "t.score", better: "higher" }],
        endpoints: [{ type: "t.bench", label: "l", guide: "g.md", driver: "true" }],
      }),
      root: run.dir,
      path: join(run.dir, "research.json"),
    } satisfies LoadedConfig

    run.write("board.json", { tracks: [], hypotheses: [] })
    run.write("state.json", {
      campaign: "c",
      supervisor: "s",
      base: { agent: "b", session: "base-sess" },
      varop: { agent: "v", session: null, lastWake: 0, wakes: 1 },
      startedAt: 1,
      deadline: Date.now() + 60_000,
      workers: {},
      results: {},
      unseen: ["task-1"],
      turnNotes: [{ task: "task-1", turn: 1, text: "keep this note" }],
    } satisfies RunState)
    writeFileSync(run.path("inbox", "steer-1.md"), "try quantization")

    let mode: "fail" | "throw" = "fail"
    const sup = new Supervisor(cfg, run, {
      onyx: {
        runnerSync: async () => ({
          assign: [],
          cancel: [],
          stale: [],
          rejected: [],
          nextInMs: 1000,
        }),
        cancelJobs: async () => ({ jobs: [] }),
      } as unknown as OnyxClient,
      runAgent: (async () => {
        if (mode === "throw") throw new Error("spawn ENOENT")
        return {
          session: null,
          text: "transient API error",
          ok: false,
          aborted: false,
          denied: [],
        }
      }) as unknown as typeof import("./agents").runAgent,
    })

    // 1. Non-abort failure (`ok: false, aborted: false`) preserves unseen, turnNotes, and inbox
    await sup["wakeVarop"](["steer-1.md"])
    expect(sup["state"].unseen).toEqual(["task-1"])
    expect(sup["state"].turnNotes).toEqual([{ task: "task-1", turn: 1, text: "keep this note" }])
    expect(existsSync(run.path("inbox", "steer-1.md"))).toBe(true)
    expect(readFileSync(run.path("inbox", "steer-1.md"), "utf8")).toBe("try quantization")
    expect(sup["state"].varop.idle).not.toBe(true)
    expect(run.state().unseen).toEqual(["task-1"])

    // 2. Thrown exception from runAgent ALSO preserves unseen, turnNotes, and inbox
    mode = "throw"
    await expect(sup["wakeVarop"](["steer-1.md"])).rejects.toThrow("spawn ENOENT")
    expect(sup["state"].unseen).toEqual(["task-1"])
    expect(sup["state"].turnNotes).toEqual([{ task: "task-1", turn: 1, text: "keep this note" }])
    expect(existsSync(run.path("inbox", "steer-1.md"))).toBe(true)
    expect(readFileSync(run.path("inbox", "steer-1.md"), "utf8")).toBe("try quantization")
    expect(run.state().unseen).toEqual(["task-1"])
  } finally {
    run.close()
  }
})

test("only acknowledged ends leave the journal, including after restart", async () => {
  const { sup } = runWithExperimentsOut()
  for (const id of ["a", "b", "c"]) {
    sup["hold"](id, { attempt: 1, unit: "workers" })
    sup["end"](id, "succeeded")
  }
  const sent = sup["outbox"].splice(0, 2)
  sup["acknowledge"](sent, [{ index: 1, reason: "try again" }])
  expect(sup["heldList"]().map((h) => h.id)).toEqual(["b", "c"])
  const resumed = new Supervisor(sup["cfg"], sup["run"])
  await resumed["resume"]()
  expect(resumed["outbox"].map((r) => r.id)).toEqual(["b", "c"])
  sup["run"].close()
})

test("a worker resumes once with both experiments even if the turn acknowledgement is lost", async () => {
  const sent: StageJob[] = []
  const { sup, run, cfg, onyx } = runWithExperimentsOut(undefined, {
    newId: uuidv7,
    related: async () => ({ results: [] }),
    submitJobs: async (jobs: StageJob[]) => {
      sent.push(...jobs)
      if (sent.length === 1) throw new Error("reply lost after commit")
      return { jobs: jobs.map(({ id }) => ({ id, duplicate: true })) }
    },
  })
  const score = (id: string, value: number) =>
    run.upsertResult({
      id,
      task: "w1",
      endpoint: "t.bench",
      commit: "abc",
      status: "ended",
      outcome: "succeeded",
      metrics: { "t.score": value },
      logTail: "",
      endedAt: 1,
    })
  try {
    await sup.queueReadyTurns()
    expect(sent).toEqual([])
    run.upsertWorker({ ...run.getWorker("w1")!, title: "fixture" })
    score("exp-ended", 11)
    score("exp-out", 23)
    await new Supervisor(cfg, run, { onyx }).queueReadyTurns()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: "worker_task", props: { continues: "w1" } })
  } finally {
    run.close()
  }

  const reopened = new RunDir(run.dir)
  try {
    const resumed = new Supervisor(cfg, reopened, { onyx })
    await resumed.queueReadyTurns()
    await resumed.queueReadyTurns() // After acknowledgement another sweep must do nothing.
    expect(sent.map((j) => j.id)).toEqual([sent[0]!.id, sent[0]!.id])
    const worker = reopened.getWorker("w1")!
    expect(worker).toMatchObject({
      experiments: ["exp-ended", "exp-out"],
      turnJob: sent[0]!.id,
      submitted: true,
    })
    expect(worker.nextPrompt).toContain("t.score=11")
    expect(worker.nextPrompt).toContain("t.score=23")
    expect(reopened.read<string[]>("workers/w1/pending.json")).toEqual([])
  } finally {
    reopened.close()
  }
})

test("a run started again with more minutes carries on the turns it held", async () => {
  const prompts: string[] = []
  const { sup, run, cfg, onyx } = runWithExperimentsOut()
  try {
    run.write("workers/w1/pending.json", [])
    run.upsertWorker({
      ...run.getWorker("w1")!,
      phase: "running",
      turnJob: "turn-2",
      session: "its session",
    })
    sup["hold"]("turn-1", { attempt: 1, unit: "workers", worker: "w1" })
    sup["end"]("turn-1", "succeeded")
    sup["hold"]("turn-2", { attempt: 1, unit: "workers", worker: "w1" })
    const again = new Supervisor(cfg, run, {
      onyx,
      minutes: 5,
      runAgent: async (a) => {
        prompts.push(a.prompt)
        return { ok: false, aborted: true, text: "", session: null, denied: [] }
      },
    })
    again["clock"]()
    // another stop, before anything is resumed: still held
    expect(Object.keys(run.state().held!)).toEqual(["turn-1", "turn-2"])
    expect(run.state().deadline).toBeGreaterThan(Date.now())
    await again["resume"]()
    await Promise.all(again["inflight"])
    // its first sync says it holds both, the ended one with its report
    expect(again["heldList"]().map((h) => h.id)).toEqual(["turn-1", "turn-2"])
    expect(again["outbox"].map((r) => r.id)).toEqual(["turn-1"])
    expect(prompts).toEqual([expect.stringContaining("Carry on where you left off")])
    expect(run.getWorker("w1")!.phase).toBe("running")
  } finally {
    run.close()
  }
})

test("a worker mid-turn in a job the run no longer holds ends when the run starts again", async () => {
  const { run, cfg, onyx } = runWithExperimentsOut()
  try {
    const w1 = run.getWorker("w1")!
    run.upsertWorker({ ...w1, task: "lost", phase: "running", turnJob: "gone" })
    run.upsertWorker({ ...w1, task: "finished", phase: "running", turnJob: "gone too" })
    run.markWorkerFinished("finished", "its state")
    run.saveMeta({ held: {} })
    const again = new Supervisor(cfg, run, { onyx })
    await again["resume"]()
    expect(run.getWorker("lost")).toMatchObject({ phase: "done", ended: { outcome: "failed" } })
    expect(run.getWorker("finished")).toMatchObject({
      phase: "done",
      ended: { outcome: "succeeded" },
    })
    expect([...run.state().unseen].sort()).toEqual(["finished", "lost"])
    // one waiting on its experiments holds no job, and goes on waiting
    expect(run.getWorker("w1")!.phase).toBe("waiting")
  } finally {
    run.close()
  }
})

test("a run proposes for the minutes it's started with, else the config's", () => {
  for (const [minutes, want] of [
    [5, 5],
    [undefined, 30],
  ] as const) {
    const { run, cfg, onyx } = runWithExperimentsOut()
    try {
      run.saveMeta({ startedAt: 0, deadline: 0 })
      new Supervisor(cfg, run, { onyx, minutes })["clock"]()
      const s = run.state()
      expect((s.deadline - s.startedAt) / 60_000).toBeCloseTo(want, 1)
    } finally {
      run.close()
    }
  }
})
