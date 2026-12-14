import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { researchConfig, type LoadedConfig } from "./config"
import {
  allocateTrackBudgets,
  buildCampaignFrontierDigest,
  buildTrackFrontierDigest,
  summarizeTracksForAllocation,
} from "./planner"
import {
  RunDir,
  type Board,
  type ExperimentResult,
  type HypothesisRecord,
  type RunState,
  type TrackRecord,
  type WorkerState,
} from "./state"

test("buildTrackFrontierDigest enforces strict maxChars budget even with 5,000 runs and clusters failures", () => {
  const track: TrackRecord = {
    id: "tr-big",
    name: "Large Scale Track",
    why: "explore kernel fusion and memory layouts",
    status: "exploring",
    weight: 2,
  }
  const hypotheses: HypothesisRecord[] = Array.from({ length: 120 }, (_, i) => ({
    id: `hyp-${i}`,
    title: `Hypothesis ${i}: fuse tile size ${i}`,
    track: track.id,
    task: `task-${i}`,
    priority: i,
    base: null,
    at: 1000 + i,
  }))
  const workers: Record<string, WorkerState> = {}
  for (let i = 0; i < 120; i++) {
    workers[`task-${i}`] = {
      task: `task-${i}`,
      attempt: 1,
      hypothesis: `hyp-${i}`,
      agent: `ag-${i}`,
      session: null,
      worktree: `/tmp/wt-${i}`,
      branch: `b-${i}`,
      baseCommit: "00000000",
      phase: i < 30 ? "running" : "done",
      pending: [],
      experiments: [],
      nudges: 0,
    }
  }

  // Generate 5,000 runs across this track: successes, repetitive crashes, and a diagnostic outlier
  const results: Record<string, ExperimentResult> = {}
  for (let i = 0; i < 5_000; i++) {
    const id = `exp-${String(i).padStart(5, "0")}`
    const task = `task-${i % 120}`
    const isFailed = i % 5 === 0
    const isDiag = i === 4_999
    results[id] = {
      id,
      task,
      endpoint: "bench.gpu",
      commit: `${i.toString(16).padStart(10, "0")}abcdef`,
      status: isFailed ? "failed" : "succeeded",
      outcome: isFailed ? "failed" : "succeeded",
      // Diagnostic run has a bogus huge score that MUST be excluded from the top-K frontier!
      metrics: isFailed ? {} : { "bench.tps": isDiag ? 999_999 : i * 0.5 },
      kind: isDiag ? "diagnose" : "measure",
      logTail: isFailed
        ? `CUDA out of memory at step ${i} on tensor 0x${i.toString(16)}\n${"stack ".repeat(200)}`
        : "done",
      endedAt: 10_000 + i,
    }
  }

  const maxChars = 3_500
  const digest = buildTrackFrontierDigest({
    track,
    hypotheses,
    workers,
    results,
    metrics: [{ key: "bench.tps", better: "higher" }],
    topK: 5,
    recentM: 8,
    maxChars,
    allocatedSlots: 3,
  })

  expect(digest.totalRuns).toBe(5_000)
  expect(digest.succeededRuns).toBe(4_000)
  expect(digest.failedRuns).toBe(1_000)
  expect(digest.activeHypotheses).toBe(30)
  // Best non-diagnostic succeeded run is i=4998 -> 4998 * 0.5 = 2499 (NOT diagnostic 999999!)
  expect(digest.bestMetricValue).toBe(2499)
  // Strictly respects size cap even with 5,000 runs
  expect(digest.text.length).toBeLessThanOrEqual(maxChars)
  expect(digest.text).toContain("2499")
  expect(digest.text).not.toContain("999999")
  // Repetitive OOM failures are clustered into a single 1000x summary line
  expect(digest.text).toContain("1000x failed: CUDA out of memory")
})

test("allocateTrackBudgets balances UCB exploration, improvement velocity, exploitation, and track weights", () => {
  // 1. Unexplored track receives strong UCB exploration bonus; total slots always conserved
  const exploreAlloc = allocateTrackBudgets({
    totalSlots: 6,
    better: "higher",
    tracks: [
      {
        trackId: "tr-mature",
        name: "Mature",
        status: "exploring",
        weight: 1,
        runs: 100,
        activeHypotheses: 2,
        primaryValues: Array.from({ length: 20 }, () => 10), // flat/stagnated
      },
      {
        trackId: "tr-fresh",
        name: "Fresh",
        status: "exploring",
        weight: 1,
        runs: 0,
        activeHypotheses: 0,
        primaryValues: [],
      },
      {
        trackId: "tr-paused",
        name: "Paused",
        status: "paused",
        weight: 5,
        runs: 1,
        activeHypotheses: 0,
        primaryValues: [100],
      },
    ],
  })
  const byId = Object.fromEntries(exploreAlloc.map((a) => [a.trackId, a]))
  expect(byId["tr-paused"]!.slots).toBe(0)
  expect(byId["tr-fresh"]!.exploration).toBeGreaterThan(byId["tr-mature"]!.exploration)
  expect(byId["tr-fresh"]!.slots).toBeGreaterThan(byId["tr-mature"]!.slots)
  expect(exploreAlloc.reduce((s, a) => s + a.slots, 0)).toBe(6)

  // 2. Actively improving track outscores stagnated track at the same best metric (higher is better)
  const velHigher = allocateTrackBudgets({
    totalSlots: 8,
    better: "higher",
    tracks: [
      {
        trackId: "tr-stagnant",
        name: "Stagnant",
        status: "exploring",
        weight: 1,
        runs: 10,
        activeHypotheses: 1,
        primaryValues: [10, 10, 10, 10, 10, 10, 10, 10],
      },
      {
        trackId: "tr-improving",
        name: "Improving",
        status: "exploring",
        weight: 1,
        runs: 10,
        activeHypotheses: 1,
        primaryValues: [5, 5, 5, 5, 7, 8, 9, 10],
      },
    ],
  })
  const vh = Object.fromEntries(velHigher.map((a) => [a.trackId, a]))
  expect(vh["tr-improving"]!.velocity).toBeGreaterThan(0)
  expect(vh["tr-stagnant"]!.velocity).toBe(0)
  expect(vh["tr-improving"]!.score).toBeGreaterThan(vh["tr-stagnant"]!.score)
  expect(velHigher.reduce((s, a) => s + a.slots, 0)).toBe(8)

  // 3. Lower-is-better metric rewards lower values and downward velocity, scaled by track weight
  const lowerAlloc = allocateTrackBudgets({
    totalSlots: 10,
    better: "lower",
    tracks: [
      {
        trackId: "tr-fast",
        name: "Fast",
        status: "exploring",
        weight: 3,
        runs: 10,
        activeHypotheses: 1,
        primaryValues: [20, 18, 15, 12, 8, 5],
      },
      {
        trackId: "tr-slow",
        name: "Slow",
        status: "exploring",
        weight: 1,
        runs: 10,
        activeHypotheses: 1,
        primaryValues: [30, 30, 30, 30, 30, 30],
      },
    ],
  })
  const lo = Object.fromEntries(lowerAlloc.map((a) => [a.trackId, a]))
  expect(lo["tr-fast"]!.exploitation).toBe(1)
  expect(lo["tr-slow"]!.exploitation).toBe(0)
  expect(lo["tr-fast"]!.velocity).toBeGreaterThan(0)
  expect(lo["tr-fast"]!.slots).toBeGreaterThan(lo["tr-slow"]!.slots)
  expect(lowerAlloc.reduce((s, a) => s + a.slots, 0)).toBe(10)
})

test("buildCampaignFrontierDigest integrates SQLite RunDir, portfolio allocation, and strict char cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-camp-digest-"))
  const run = new RunDir(dir)
  try {
    const cfg = {
      ...researchConfig.parse({
        name: "portfolio",
        goal: "maximize throughput",
        remote: "/nowhere",
        editable: ["src"],
        workers: 4,
        metrics: [{ key: "bench.tps", better: "higher" }],
        endpoints: [
          { type: "bench.cpu", label: "cpu", guide: "g.md", run: "true", scorer: "true" },
        ],
      }),
      root: dir,
      path: join(dir, "onyx", "research.json"),
    } satisfies LoadedConfig

    const board: Board = {
      tracks: [
        { id: "tr-a", name: "Track A", why: "cache tiling", status: "exploring", weight: 2 },
        { id: "tr-b", name: "Track B", why: "quantization", status: "exploring", weight: 1 },
      ],
      hypotheses: [
        { id: "h-a", title: "Tile 64", track: "tr-a", task: "w-a", priority: 1, base: null, at: 1 },
        { id: "h-b", title: "INT8", track: "tr-b", task: "w-b", priority: 1, base: null, at: 2 },
      ],
    }
    run.write("board.json", board)
    run.write("state.json", {
      campaign: "c-1",
      supervisor: "s-1",
      base: { agent: "b", session: "s0" },
      varop: { agent: "v", session: null, lastWake: 0, wakes: 1 },
      startedAt: 1,
      deadline: Date.now() + 10 * 60_000,
      workers: {},
      results: {
        "e-1": {
          id: "e-1",
          task: "w-a",
          endpoint: "bench.cpu",
          commit: "aaaaaaaa",
          status: "succeeded",
          outcome: "succeeded",
          metrics: { "bench.tps": 150 },
          logTail: "",
          endedAt: 100,
        },
      },
      unseen: [],
    } satisfies RunState)

    const summaries = summarizeTracksForAllocation(board, {}, run.state().results, "bench.tps")
    expect(summaries).toHaveLength(2)

    const camp = buildCampaignFrontierDigest(run, cfg, { maxChars: 2_000 })
    expect(camp.text.length).toBeLessThanOrEqual(2_000)
    expect(camp.allocations.reduce((s, a) => s + a.slots, 0)).toBe(4)
    expect(camp.tracks).toHaveLength(2)
  } finally {
    run.close()
  }
})

test("buildCampaignFrontierDigest queries SQLite indexed columns directly without calling readState() or full runs.data deserialization", () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-camp-indexed-"))
  const run = new RunDir(dir)
  try {
    const cfg = {
      ...researchConfig.parse({
        name: "indexed-portfolio",
        goal: "maximize throughput",
        remote: "/nowhere",
        editable: ["src"],
        workers: 6,
        metrics: [{ key: "bench.tps", better: "higher" }],
        endpoints: [
          { type: "bench.cpu", label: "cpu", guide: "g.md", run: "true", scorer: "true" },
        ],
      }),
      root: dir,
      path: join(dir, "onyx", "research.json"),
    } satisfies LoadedConfig

    const tracks: TrackRecord[] = Array.from({ length: 10 }, (_, t) => ({
      id: `tr-${t}`,
      name: `Track ${t}`,
      why: `explore axis ${t}`,
      status: "exploring",
      weight: 1,
    }))
    const hypotheses: HypothesisRecord[] = tracks.map((tr, t) => ({
      id: `hyp-${t}`,
      title: `Hyp ${t}`,
      track: tr.id,
      task: `task-${t}`,
      priority: 1,
      base: null,
      at: 100 + t,
    }))
    run.write("board.json", { tracks, hypotheses } satisfies Board)
    run.write("state.json", {
      campaign: "c-idx",
      supervisor: "s-idx",
      base: { agent: "b", session: "s0" },
      varop: { agent: "v", session: null, lastWake: 0, wakes: 1 },
      startedAt: 1,
      deadline: Date.now() + 20 * 60_000,
      workers: {},
      results: {},
      unseen: [],
    } satisfies RunState)

    // Populate 500 runs across 10 tracks with large logTail blobs
    const bigLog = "ok line\n".repeat(400)
    run.store.immediate(() => {
      for (let i = 0; i < 500; i++) {
        const t = i % 10
        const failed = i % 10 === 0
        run.store.upsertRun({
          id: `exp-${String(i).padStart(4, "0")}`,
          task: `task-${t}`,
          endpoint: "bench.cpu",
          commit: `${i.toString(16).padStart(10, "0")}`,
          status: failed ? "failed" : "succeeded",
          outcome: failed ? "failed" : "succeeded",
          metrics: failed ? {} : { "bench.tps": 100 + i },
          logTail: failed ? `OOM on batch ${i}\n${bigLog}` : bigLog,
          endedAt: 1000 + i,
        })
      }
    })

    // Guard: `readState()` MUST NOT be called by `buildCampaignFrontierDigest`!
    const origReadState = run.store.readState.bind(run.store)
    run.store.readState = () => {
      throw new Error("readState() must not be called by buildCampaignFrontierDigest")
    }
    try {
      const camp = buildCampaignFrontierDigest(run, cfg, { maxChars: 12_000 })
      expect(camp.tracks).toHaveLength(10)
      expect(camp.text.length).toBeLessThanOrEqual(12_000)
      // Track 0 had 50 failed runs (all i % 10 === 0), Track 9 had 50 succeeded runs ending at 100 + 499 = 599
      const tr0 = camp.tracks.find((d) => d.trackId === "tr-0")!
      const tr9 = camp.tracks.find((d) => d.trackId === "tr-9")!
      expect(tr0.totalRuns).toBe(50)
      expect(tr0.failedRuns).toBe(50)
      expect(tr0.text).toContain("50x failed: OOM on batch <n>")
      expect(tr9.totalRuns).toBe(50)
      expect(tr9.succeededRuns).toBe(50)
      expect(tr9.bestMetricValue).toBe(599)
    } finally {
      run.store.readState = origReadState
    }
  } finally {
    run.close()
  }
})
