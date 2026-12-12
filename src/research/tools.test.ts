import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ensureCloneAsync, git, submitCodePatch, WorktreePool } from "./git"
import { research as researchMain, RESEARCH_USAGE } from "./main"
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
      endpoints: [
        { type: "bench.sim", label: "the sim", guide: "g.md", driver: "true", scorer: "true" },
      ],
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

test("MCP subcommand has been removed cleanly from CLI usage and dispatch", async () => {
  expect(RESEARCH_USAGE.toLowerCase()).not.toContain("mcp")
  const out: string[] = []
  const log = console.log
  const err = console.error
  console.log = console.error = (s: string) => void out.push(s)
  try {
    const code = await researchMain(["mcp"])
    expect(code).toBe(2)
  } finally {
    console.log = log
    console.error = err
  }
})

test("onyx research experiment on a stacked hypothesis (--base <local_CAS_commit>) submits remote-reachable base_commit and scorer", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-tools-stacked-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(join(src, "onyx", "endpoints"), { recursive: true })
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "solver.py"), "x = 1\n")
  writeFileSync(join(src, "onyx", "endpoints", "judge.py"), "score = 1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "remote base")
  const c0 = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)

  await ensureCloneAsync(remote, clone, "main")
  const pool = new WorktreePool(clone, join(root, "worktrees"), 2)

  // Local fake S3 + API server
  const blobs = new Map<string, Uint8Array>()
  const submittedBatches: { jobs: { id: string; props: Record<string, unknown> }[] }[] = []
  const committedShas: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.startsWith("/s3/")) {
        const sha = url.pathname.slice("/s3/".length)
        blobs.set(sha, new Uint8Array(await req.arrayBuffer()))
        return new Response(null, { status: 200 })
      }
      const path = url.pathname.replace(/^\/api\/v1/, "")
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
      if (path === "/storage/blobs/presign") {
        const reqBlobs = body.blobs as { sha256: string; size: number }[]
        return Response.json({
          bucket: "onyx-cas",
          blobs: reqBlobs.map((b) => ({
            sha256: b.sha256,
            exists: blobs.has(b.sha256),
            locator: `s3://onyx-cas/${b.sha256}`,
            upload: {
              url: `${url.origin}/s3/${b.sha256}`,
              headers: { "content-length": String(b.size) },
            },
          })),
          expiresAt: "2026-12-12T00:00:00.000Z",
        })
      }
      if (path === "/storage/blobs/commit") {
        const reqBlobs = body.blobs as { sha256: string }[]
        for (const b of reqBlobs) committedShas.push(b.sha256)
        return Response.json({ committed: reqBlobs.map((b) => b.sha256), missing: [] })
      }
      if (path === "/jobs") {
        const batch = body as { jobs: { id: string; props: Record<string, unknown> }[] }
        submittedBatches.push(batch)
        return Response.json({ jobs: batch.jobs.map((j) => ({ id: j.id, duplicate: false })) })
      }
      return Response.json({})
    },
  })
  cleanup.push(() => server.stop(true))

  // Create local CAS commit C1 (NOT pushed to remote)
  const w1 = await pool.acquire(c0, "research/run/w1")
  writeFileSync(join(w1.path, "solver.py"), "x = 2\n")
  const sub1 = await submitCodePatch({
    onyx: {
      presignCasBlobs: async (bs) => ({
        bucket: "onyx-cas",
        blobs: bs.map((b) => ({
          sha256: b.sha256,
          exists: false,
          locator: `s3://onyx-cas/${b.sha256}`,
          upload: { url: `${server.url.origin}/s3/${b.sha256}`, headers: {} },
        })),
        expiresAt: null,
      }),
    },
    repo: remote,
    baseCommit: c0,
    baseBranch: "main",
    worktree: w1.path,
    branch: w1.branch,
    message: "local hop 1",
  })
  const c1 = sub1.commit
  await pool.release(w1.path)

  // Worker 2 starts stacked on local commit C1
  const w2 = await pool.acquire(c1, "research/run/w2")
  writeFileSync(join(w2.path, "solver.py"), "x = 3\n")

  mkdirSync(join(root, "cfg", "onyx"), { recursive: true })
  const cfgPath = join(root, "cfg", "onyx", "research.json")
  writeFileSync(
    cfgPath,
    JSON.stringify({
      name: "stacked-tools",
      goal: "g",
      remote,
      baseBranch: "main",
      editable: ["solver.py"],
      measurement: ["onyx/endpoints"],
      metrics: [{ key: "bench.score", better: "higher" }],
      endpoints: [
        { type: "bench.sim", label: "sim", guide: "g.md", run: "true", scorer: "python judge.py" },
      ],
    })
  )

  const run = new RunDir(join(root, "run"))
  cleanup.push(() => run.close())
  run.write("run-key.json", { url: server.url.origin, token: "k", expiresAt: 0, agentId: "a" })
  run.write("board.json", { tracks: [], hypotheses: [] })
  run.write("state.json", {
    campaign: "c",
    supervisor: "s",
    base: { agent: "b", session: "s0" },
    varop: { agent: "v", session: null, lastWake: 0, wakes: 0 },
    startedAt: 1,
    deadline: Date.now() + 60_000,
    workers: {
      "task-w2": {
        task: "task-w2",
        attempt: 1,
        hypothesis: "01a20000-0000-7000-8000-000000000001",
        agent: "01a20000-0000-7000-8000-00000000a6e7",
        session: "s2",
        worktree: w2.path,
        branch: w2.branch,
        baseCommit: c1,
        originBaseCommit: c0,
        originBaseRef: "main",
        phase: "running",
        pending: [],
        experiments: [],
        nudges: 0,
      },
    },
    results: {},
    unseen: [],
  })

  process.env.ONYX_RESEARCH_RUN = run.dir
  process.env.ONYX_RESEARCH_CONFIG = cfgPath
  process.env.ONYX_AGENT = "01a20000-0000-7000-8000-00000000a6e7"
  process.env.ONYX_TASK = "task-w2"

  const res = await research(
    "experiment",
    "--endpoint",
    "bench.sim",
    "--kind",
    "measure",
    "-m",
    "stacked hop 2"
  )
  expect(res.code).toBe(0)
  expect(submittedBatches).toHaveLength(1)
  const [runJob, scoreJob] = submittedBatches[0]!.jobs
  // Run job preserves lineage (`base_commit: c1`) while using remote-reachable `code.base_commit: c0`!
  expect(runJob!.props.base_commit).toBe(c1)
  expect(runJob!.props.code).toMatchObject({
    repo: remote,
    base_commit: c0,
    patch_encoding: "gzip",
    ref: "main",
  })
  // Scoring job MUST use remote-reachable C0 (never local-only C1)!
  expect(scoreJob!.props.git).toEqual({ url: remote, commit: c0, ref: "main" })
  expect(scoreJob!.props.code).toBeUndefined()
  expect(committedShas).toContain((runJob!.props.code as { patch_sha256: string }).patch_sha256)

  // Also test stacking on top of a LOCAL MEASUREMENT hypothesis (C1m modified onyx/endpoints/judge.py)
  const wMeas = await pool.acquire(c0, "research/run/w-meas")
  writeFileSync(join(wMeas.path, "onyx", "endpoints", "judge.py"), "score = 2\n")
  git(wMeas.path, "add", "-A")
  git(
    wMeas.path,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "--quiet",
    "-m",
    "local meas"
  )
  const c1Meas = git(wMeas.path, "rev-parse", "HEAD")
  await pool.release(wMeas.path)

  const w3 = await pool.acquire(c1Meas, "research/run/w3")
  writeFileSync(join(w3.path, "solver.py"), "x = 9\n")
  run.upsertWorker({
    task: "task-w3",
    attempt: 1,
    hypothesis: "01a20000-0000-7000-8000-000000000002",
    agent: "01a20000-0000-7000-8000-00000000a6e7",
    session: "s3",
    worktree: w3.path,
    branch: w3.branch,
    baseCommit: c1Meas,
    originBaseCommit: c0,
    originBaseRef: "main",
    phase: "running",
    pending: [],
    experiments: [],
    nudges: 0,
  })
  process.env.ONYX_TASK = "task-w3"
  const res3 = await research(
    "experiment",
    "--endpoint",
    "bench.sim",
    "--kind",
    "measure",
    "-m",
    "stacked on meas"
  )
  expect(res3.code).toBe(0)
  const [, scoreJob3] = submittedBatches[1]!.jobs
  // Scoring job receives a CAS patch from remote C0 -> C1Meas so it runs the updated scorer without unknown_commit!
  expect(scoreJob3!.props.git).toBeUndefined()
  expect(scoreJob3!.props.code).toMatchObject({
    repo: remote,
    base_commit: c0,
    patch_encoding: "gzip",
    ref: "main",
  })

  await pool.release(w2.path)
  await pool.release(w3.path)
  await pool.dispose()
})

test("stacked experiment detects onyx/research.json changes, forwards spaceId/job to CAS, and fails closed if scorer patch upload fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-tools-scorer-failclosed-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(join(src, "onyx", "endpoints"), { recursive: true })
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "solver.py"), "x = 1\n")
  writeFileSync(join(src, "onyx", "endpoints", "judge.py"), "score = 1\n")
  const manifestV1 = {
    name: "scorer-manifest-test",
    goal: "g",
    remote,
    baseBranch: "main",
    editable: ["solver.py"],
    measurement: ["onyx/endpoints"],
    metrics: [{ key: "bench.score", better: "higher" }],
    endpoints: [
      { type: "bench.sim", label: "sim", guide: "g.md", run: "true", scorer: "python judge.py v1" },
    ],
  }
  writeFileSync(join(src, "onyx", "research.json"), JSON.stringify(manifestV1))
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "remote base")
  const c0 = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)

  await ensureCloneAsync(remote, clone, "main")
  const pool = new WorktreePool(clone, join(root, "worktrees"), 2)

  // Local measurement commit C1Cfg changes ONLY onyx/research.json (NOT onyx/endpoints/judge.py)
  const wCfg = await pool.acquire(c0, "research/run/w-cfg")
  writeFileSync(
    join(wCfg.path, "onyx", "research.json"),
    JSON.stringify({
      ...manifestV1,
      endpoints: [
        {
          type: "bench.sim",
          label: "sim",
          guide: "g.md",
          run: "true",
          scorer: "python judge.py v2",
        },
      ],
    })
  )
  git(wCfg.path, "add", "-A")
  git(
    wCfg.path,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "--quiet",
    "-m",
    "update scorer command in research.json"
  )
  const c1Cfg = git(wCfg.path, "rev-parse", "HEAD")
  await pool.release(wCfg.path)

  const blobs = new Map<string, Uint8Array>()
  const submittedBatches: { jobs: { id: string; props: Record<string, unknown> }[] }[] = []
  const presignBodies: Record<string, unknown>[] = []
  const commitBodies: Record<string, unknown>[] = []
  let failSecondPresign = false
  let presignCount = 0

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.startsWith("/s3/")) {
        const sha = url.pathname.slice("/s3/".length)
        blobs.set(sha, new Uint8Array(await req.arrayBuffer()))
        return new Response(null, { status: 200 })
      }
      const path = url.pathname.replace(/^\/api\/v1/, "")
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
      if (path === "/storage/blobs/presign") {
        presignCount++
        presignBodies.push(body)
        if (failSecondPresign && presignCount >= 2) {
          return Response.json({ bucket: null, blobs: [], expiresAt: null })
        }
        const reqBlobs = body.blobs as { sha256: string; size: number }[]
        return Response.json({
          bucket: "onyx-cas",
          blobs: reqBlobs.map((b) => ({
            sha256: b.sha256,
            exists: blobs.has(b.sha256),
            locator: `s3://onyx-cas/${b.sha256}`,
            upload: {
              url: `${url.origin}/s3/${b.sha256}`,
              headers: { "content-length": String(b.size) },
            },
          })),
          expiresAt: "2026-12-12T00:00:00.000Z",
        })
      }
      if (path === "/storage/blobs/commit") {
        commitBodies.push(body)
        const reqBlobs = body.blobs as { sha256: string }[]
        return Response.json({ committed: reqBlobs.map((b) => b.sha256), missing: [] })
      }
      if (path === "/jobs") {
        const batch = body as { jobs: { id: string; props: Record<string, unknown> }[] }
        submittedBatches.push(batch)
        return Response.json({ jobs: batch.jobs.map((j) => ({ id: j.id, duplicate: false })) })
      }
      return Response.json({})
    },
  })
  cleanup.push(() => server.stop(true))

  const wStacked = await pool.acquire(c1Cfg, "research/run/w-stacked")
  writeFileSync(join(wStacked.path, "solver.py"), "x = 77\n")

  const cfgPath = join(src, "onyx", "research.json")
  const run = new RunDir(join(root, "run"))
  cleanup.push(() => run.close())
  const spaceId = "01a20000-0000-7000-8000-0000000059ac"
  const taskId = "01a20000-0000-7000-8000-000000007a5c"
  run.write("run-key.json", { url: server.url.origin, token: "k", expiresAt: 0, agentId: "a" })
  run.write("board.json", { tracks: [], hypotheses: [] })
  run.write("state.json", {
    campaign: "01a20000-0000-7000-8000-00000000ca11",
    spaceId,
    supervisor: "s",
    base: { agent: "b", session: "s0" },
    varop: { agent: "v", session: null, lastWake: 0, wakes: 0 },
    startedAt: 1,
    deadline: Date.now() + 60_000,
    workers: {
      [taskId]: {
        task: taskId,
        attempt: 1,
        hypothesis: "01a20000-0000-7000-8000-000000000099",
        agent: "01a20000-0000-7000-8000-00000000a6e7",
        session: "s-cfg",
        worktree: wStacked.path,
        branch: wStacked.branch,
        baseCommit: c1Cfg,
        originBaseCommit: c0,
        originBaseRef: "main",
        spaceId,
        phase: "running",
        pending: [],
        experiments: [],
        nudges: 0,
      },
    },
    results: {},
    unseen: [],
  })

  process.env.ONYX_RESEARCH_RUN = run.dir
  process.env.ONYX_RESEARCH_CONFIG = cfgPath
  process.env.ONYX_AGENT = "01a20000-0000-7000-8000-00000000a6e7"
  process.env.ONYX_TASK = taskId

  // 1. Because C1Cfg changed onyx/research.json, scoreJob MUST get a CAS patch (not C0 git ref)
  //    AND presign/commit MUST receive spaceId and job!
  const okRes = await research(
    "experiment",
    "--endpoint",
    "bench.sim",
    "--kind",
    "measure",
    "-m",
    "stacked on research.json scorer change"
  )
  expect(okRes.code).toBe(0)
  expect(submittedBatches).toHaveLength(1)
  const [, scoreJob] = submittedBatches[0]!.jobs
  expect(scoreJob!.props.git).toBeUndefined()
  expect(scoreJob!.props.code).toMatchObject({
    repo: remote,
    base_commit: c0,
    patch_encoding: "gzip",
    ref: "main",
  })
  expect(presignBodies).toHaveLength(2)
  expect(presignBodies[0]!.spaceId).toBe(spaceId)
  expect(presignBodies[0]!.job).toBe(taskId)
  expect(presignBodies[1]!.spaceId).toBe(spaceId)
  expect(presignBodies[1]!.job).toBe(taskId)
  expect(commitBodies).toHaveLength(2)
  expect(commitBodies[0]!.spaceId).toBe(spaceId)
  expect(commitBodies[1]!.spaceId).toBe(spaceId)

  // 2. Fail closed if submitCommitPatch returns null/unavailable: MUST NOT fall back to C0 scorer!
  presignCount = 0
  failSecondPresign = true
  writeFileSync(join(wStacked.path, "solver.py"), "x = 88\n")
  const failRes = await research(
    "experiment",
    "--endpoint",
    "bench.sim",
    "--kind",
    "measure",
    "-m",
    "must fail closed"
  )
  expect(failRes.code).toBe(1)
  expect(failRes.out).toContain("scorer")
  // No second job batch was submitted!
  expect(submittedBatches).toHaveLength(1)

  await pool.release(wStacked.path)
  await pool.dispose()
})
