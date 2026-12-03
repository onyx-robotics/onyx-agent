import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { RunDir } from "./state"
import { type Board, runTool } from "./tools"

type Handler = (method: string, path: string, body: unknown) => unknown

/** A research run's directory and an API that answers `handler`: what `onyx research` sees. */
function fakeRun(handler: Handler, board: Board) {
  const calls: { method: string; path: string; body: unknown }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname.replace(/^\/api\/v1/, "") + url.search
      const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined)
      calls.push({ method: req.method, path, body })
      const out = await handler(req.method, path, body)
      return out instanceof Response ? out : Response.json(out ?? {})
    },
  })
  const root = mkdtempSync(join(tmpdir(), "onyx-tools-"))
  mkdirSync(join(root, "onyx"))
  const cfg = join(root, "onyx", "research.json")
  writeFileSync(
    cfg,
    JSON.stringify({
      name: "n",
      goal: "g",
      remote: "r",
      editable: ["a.py"],
      evaluate: "true",
      metrics: [{ key: "bench.time_s", better: "lower" }],
      endpoints: [{ type: "bench.sim", label: "the sim", guide: "g.md", driver: "true" }],
    })
  )
  const run = new RunDir(join(root, "run"))
  run.write("run-key.json", { url: server.url.origin, token: "k", expiresAt: 0, agentId: "a" })
  run.write("state.json", { campaign: "c", workers: {}, results: {} })
  run.write("board.json", board)
  process.env.ONYX_RESEARCH_RUN = run.dir
  process.env.ONYX_RESEARCH_CONFIG = cfg
  process.env.ONYX_AGENT = "01a20000-0000-7000-8000-00000000a6e7"
  cleanup.push(() => server.stop(true))
  return { run, calls }
}

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const f of cleanup.splice(0)) f()
})

/** a command as an agent's shell runs it: what it prints, and its exit code */
async function research(name: string, ...args: string[]) {
  const out: string[] = []
  const log = console.log
  const error = console.error
  console.log = console.error = (s: string) => void out.push(s)
  try {
    const code = await runTool(name, args)
    return { code, out: out.join("\n") }
  } finally {
    console.log = log
    console.error = error
  }
}

const SIEVE = "01a20178-f12c-7000-aae4-86bf14ae7fdd"
const TRACK = "01a20177-99b7-7005-adb6-97dfce7d1110"

/** an org with one aspect, "Sieve memory layout", that gte-small finds near anything */
function graphWithOneAspect() {
  const keys = new Map([["aspect:sieve-memory-layout", SIEVE]])
  return fakeRun(
    (_m, path, body) => {
      const url = new URL(path, "http://x")
      if (url.pathname === "/entities/resolve") {
        const id = keys.get(url.searchParams.get("key")!)
        return id ? { id } : Response.json({ error: { code: "not_found" } }, { status: 404 })
      }
      if (url.pathname === "/kg/related")
        return {
          results: [
            { item: { id: SIEVE, type: "topic", name: "Sieve memory layout" }, similarity: 0.94 },
          ],
        }
      if (url.pathname === "/ingest")
        for (const it of (body as { items?: { source?: { key: string } }[] }).items ?? [])
          if (it.source) keys.set(it.source.key, `id-of-${it.source.key}`)
      return {}
    },
    { tracks: [{ id: TRACK, name: "t", why: "w", status: "exploring", weight: 1 }], hypotheses: [] }
  )
}

test("an aspect with another name is recorded, however near gte-small scores it", async () => {
  const { calls } = graphWithOneAspect()
  const r = await research("aspect", "Algorithm choice", "which algorithm counts the primes")
  expect(r).toEqual({ code: 0, out: "aspect id-of-aspect:algorithm-choice: Algorithm choice" })
  // the same name, however written, is the same aspect
  const again = await research("aspect", "algorithm  CHOICE")
  expect(again.out).toBe(`exists: id-of-aspect:algorithm-choice "algorithm  CHOICE" (use it)`)
  expect(calls.filter((c) => c.path === "/ingest")).toHaveLength(1)
})

test("--about names the aspect it says, not the nearest one", async () => {
  const { calls } = graphWithOneAspect()
  const r = await research(
    "propose",
    ...[
      "--track",
      TRACK,
      "--title",
      "t",
      "--why",
      "w",
      "--about",
      "Algorithm choice,Sieve memory layout",
    ]
  )
  expect(r.code).toBe(0)
  const hypothesis = calls.find(
    (c) => c.path === "/ingest" && JSON.stringify(c.body).includes('"hypothesis"')
  )!.body as { edges: { rel: string; dst: string }[] }
  expect(hypothesis.edges.filter((x) => x.rel === "about").map((x) => x.dst)).toEqual([
    "id-of-aspect:algorithm-choice",
    SIEVE,
  ])
})

const slow = () => new Promise((r) => setTimeout(r, 50))

test("tracks and hypotheses written at once all reach the board", async () => {
  const { run } = fakeRun(
    async () => {
      await slow()
      return {}
    },
    { tracks: [{ id: TRACK, name: "t", why: "w", status: "exploring", weight: 1 }], hypotheses: [] }
  )
  // as an agent's shell runs them: started together, each reading the board before its API call
  const log = console.log
  console.log = () => {}
  try {
    const codes = await Promise.all([
      runTool("track", ["open", "A", "--why", "x"]),
      runTool("track", ["open", "B", "--why", "y"]),
      runTool("track", ["set", TRACK, "--weight", "3"]),
      ...["p", "q", "r"].map((t) =>
        runTool("propose", ["--track", TRACK, "--title", t, "--why", "w"])
      ),
    ])
    expect(codes).toEqual([0, 0, 0, 0, 0, 0])
  } finally {
    console.log = log
  }
  const b = run.read<Board>("board.json")!
  expect(b.tracks.map((t) => [t.name, t.weight]).sort()).toEqual([
    ["A", 1],
    ["B", 1],
    ["t", 3],
  ])
  expect(b.hypotheses.map((h) => h.title).sort()).toEqual(["p", "q", "r"])
})

test("an update takes over a lock its holder left behind (a command that died)", () => {
  const run = new RunDir(mkdtempSync(join(tmpdir(), "onyx-lock-")))
  run.write("n.json", 1)
  writeFileSync(run.path("n.json.lock"), "")
  const old = new Date(Date.now() - 60_000)
  utimesSync(run.path("n.json.lock"), old, old)
  expect(run.update<number>("n.json", (n) => n! + 1)).toBe(2)
  expect(existsSync(run.path("n.json.lock"))).toBe(false)
  expect(run.read<number>("n.json")).toBe(2)
})

const PROPOSE_TRACK = "01a1f989-0000-7000-8000-0000e2f040f9"
const QUEUED = "01a1f989-1111-7000-8000-00000070c090"
const OTHER = "01a1f989-4fc4-7000-a25d-c5fb617638e8"
const proposeBoard: Board = {
  tracks: [{ id: PROPOSE_TRACK, name: "t", why: "w", status: "exploring", weight: 1 }],
  hypotheses: [
    { id: QUEUED, title: "q", track: PROPOSE_TRACK, task: "x", priority: 0, base: null, at: 0 },
  ],
}

const ingested = (calls: { path: string; body: unknown }[]) =>
  (calls.find((c) => c.path === "/ingest")?.body as { edges: { rel: string; dst: string }[] })
    ?.edges

test("propose takes the end of a hypothesis's id for --reworks and --informed-by, as --track does", async () => {
  const { calls } = fakeRun(() => ({}), proposeBoard)
  const r = await research(
    "propose",
    ...["--track", "e2f040f9", "--title", "t", "--why", "w"],
    ...["--reworks", "70c090", "--informed-by", `${OTHER},70c090`]
  )
  expect(r.code).toBe(0)
  expect(ingested(calls)).toContainEqual(expect.objectContaining({ rel: "reworks", dst: QUEUED }))
  const informed = ingested(calls).filter((x) => x.rel === "informed_by")
  // a full id is anything in the graph, as it is
  expect(informed.map((x) => x.dst)).toEqual([OTHER, QUEUED])
})

test("an id propose can't resolve is a usage error naming its flag, before anything is written", async () => {
  const { calls } = fakeRun(() => ({}), proposeBoard)
  const r = await research(
    "propose",
    ...["--track", "e2f040f9", "--title", "t", "--why", "w", "--reworks", "abc123"]
  )
  expect(r.code).toBe(2)
  expect(r.out).toStartWith("usage: --reworks abc123:")
  expect(calls).toEqual([])
})

test("insight resolves the end of an experiment's or hypothesis's id the same way", async () => {
  const { run, calls } = fakeRun(() => ({}), proposeBoard)
  const EXP = "01a1f989-2222-7000-8000-0000bb67598f"
  run.write("state.json", { campaign: "c", workers: {}, results: { [EXP]: {} } })
  const r = await research(
    "insight",
    ...["--claim", "c", "--kind", "insight", "--checked"],
    ...["--from", "bb67598f", "--informed-by", "70c090", "--rel", `refines:${OTHER}`]
  )
  expect(r.code).toBe(0)
  expect(ingested(calls).map((x) => [x.rel, x.dst])).toEqual([
    ["generated_by", EXP],
    ["informed_by", QUEUED],
    ["refines", OTHER],
  ])
})

const H = "01a20178-18c2-7005-b2a7-e56327f66467"
const TASK = "01a20178-18c3-7000-8000-0000e081af83"
const queuedBoard: Board = {
  tracks: [],
  hypotheses: [{ id: H, title: "t", track: "tr", task: TASK, priority: 0, base: null, at: 0 }],
}

test("withdraw drops a hypothesis only when its task's cancel ended it", async () => {
  const { run, calls } = fakeRun(
    (_m, path) => (path === "/jobs/cancel" ? { jobs: [{ id: TASK, state: "ended" }] } : {}),
    queuedBoard
  )
  const r = await research("withdraw", H.slice(-6))
  expect(r).toEqual({ code: 0, out: `withdrawn ${H}` })
  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
    "POST /jobs/cancel",
    `PATCH /entities/${H}`,
  ])
  expect(run.read<Board>("board.json")!.hypotheses).toEqual([])
})

test("withdraw says so when the cancel didn't take: a worker has the task, or it's gone", async () => {
  for (const jobs of [[{ id: TASK, state: "assigned" }], []]) {
    const { run, calls } = fakeRun(
      (_m, path) => (path === "/jobs/cancel" ? { jobs } : {}),
      queuedBoard
    )
    const r = await research("withdraw", H)
    expect(r.out).toStartWith("not withdrawn:")
    // not abandoned, and still on the board: it runs
    expect(calls.map((c) => c.path)).toEqual(["/jobs/cancel"])
    expect(run.read<Board>("board.json")).toEqual(queuedBoard)
  }
})

test("<command> --help prints the command's usage, exit 0 (#255)", async () => {
  const { calls } = fakeRun(() => ({}), proposeBoard)
  for (const flag of ["--help", "-h"]) {
    const r = await research("experiment", flag)
    expect(r.code).toBe(0)
    expect(r.out).toStartWith("onyx research experiment ")
  }
  expect(calls).toEqual([])
})

test("an unknown flag is a usage error with the command's usage, exit 2 (#255)", async () => {
  const { calls } = fakeRun(() => ({}), proposeBoard)
  const r = await research("insight", "--bogus", "x")
  expect(r.code).toBe(2)
  expect(r.out).toStartWith("usage: Unknown option '--bogus'")
  expect(r.out).toContain("\nonyx research insight --claim")
  expect(calls).toEqual([])
})

// `image` and `finish --state` upload a file the agent names: one outside its directories (a
// held-out recording, a key) would reach the graph through them
test("an agent's onyx research uploads only files in its directories", async () => {
  fakeRun(() => ({}), { tracks: [], hypotheses: [] })
  const mine = mkdtempSync(join(tmpdir(), "onyx-mine-"))
  const other = mkdtempSync(join(tmpdir(), "onyx-other-"))
  writeFileSync(join(other, "heldout.png"), "x")
  writeFileSync(join(other, "state.md"), "x".repeat(300))
  const saved = { readable: process.env.ONYX_READABLE, task: process.env.ONYX_TASK }
  process.env.ONYX_READABLE = mine
  process.env.ONYX_TASK = "t"
  try {
    const img = await research("image", join(other, "heldout.png"), "--on", "x")
    expect([img.code, img.out]).toEqual([2, expect.stringContaining("is outside your worktree")])
    const fin = await research("finish", "--state", join(other, "state.md"), "--verdict", "refuted")
    expect([fin.code, fin.out]).toEqual([2, expect.stringContaining("is outside your worktree")])
  } finally {
    for (const [k, v] of [
      ["ONYX_READABLE", saved.readable],
      ["ONYX_TASK", saved.task],
    ] as const)
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
  }
})
