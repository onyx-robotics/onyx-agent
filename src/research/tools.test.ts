import { afterEach, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { checkout, ensureCloneAsync, git, WorktreePool } from "./git"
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

test("an update removes a legacy lock and persists the new value", () => {
  const run = new RunDir(mkdtempSync(join(tmpdir(), "onyx-lock-")))
  run.write("n.json", 1)
  writeFileSync(run.path("n.json.lock"), "")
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

test("a command outside a run says so, and makes no folder", async () => {
  fakeRun(() => ({}), proposeBoard)
  const nowhere = join(mkdtempSync(join(tmpdir(), "onyx-tools-")), "some-run")
  process.env.ONYX_RESEARCH_RUN = nowhere
  const r = await research("board")
  expect(r.code).toBe(1)
  expect(r.out).toContain(`there's no research run in ${nowhere}`)
  expect(existsSync(nowhere)).toBe(false)
})

test("an unknown flag is a usage error with the command's usage, exit 2 (#255)", async () => {
  const { calls } = fakeRun(() => ({}), proposeBoard)
  const r = await research("insight", "--bogus", "x")
  expect(r.code).toBe(2)
  expect(r.out).toStartWith("usage: Unknown option '--bogus'")
  expect(r.out).toContain("\nonyx research insight --claim")
  expect(calls).toEqual([])
})

test("an experiment is fetched by git: its branch is pushed with what it's stacked on and the scorer it's judged by, and nothing goes to storage", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-tools-stacked-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  const commitAll = (dir: string, message: string) => {
    git(dir, "add", "-A")
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", message)
    return git(dir, "rev-parse", "HEAD")
  }
  mkdirSync(join(src, "onyx", "endpoints"), { recursive: true })
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "solver.py"), "x = 1\n")
  writeFileSync(join(src, "onyx", "endpoints", "judge.py"), "score = 1\n")
  const c0 = commitAll(src, "remote base")
  git(root, "clone", "--quiet", "--bare", src, remote)
  await ensureCloneAsync(remote, clone, "main")
  const pool = new WorktreePool(clone, join(root, "worktrees"), 2)

  type Job = { id: string; props: Record<string, unknown> }
  const batches: Job[][] = []
  const paths: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname.replace(/^\/api\/v1/, "")
      paths.push(path)
      if (path !== "/jobs") return Response.json({})
      const { jobs } = (await req.json()) as { jobs: Job[] }
      batches.push(jobs)
      return Response.json({ jobs: jobs.map((j) => ({ id: j.id, duplicate: false })) })
    },
  })
  cleanup.push(() => server.stop(true))

  // a measurement hypothesis's commit that was never pushed, as onyx 0.4.1 left them in a run
  const measured = await pool.acquire(c0, "research/run/measured")
  writeFileSync(join(measured.path, "onyx", "endpoints", "judge.py"), "score = 2\n")
  const base = commitAll(measured.path, "a new scorer")
  await pool.release(measured.path)

  const w = await pool.acquire(base, "research/run/w2")
  writeFileSync(join(w.path, "solver.py"), "x = 3\n")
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
  const worker = {
    task: "task-w2",
    attempt: 1,
    hypothesis: "01a20000-0000-7000-8000-000000000001",
    agent: "01a20000-0000-7000-8000-00000000a6e7",
    session: "s2",
    worktree: w.path,
    branch: w.branch,
    baseCommit: base,
    phase: "running" as const,
    pending: [],
    experiments: [],
    nudges: 0,
  }
  run.write("state.json", {
    campaign: "c",
    supervisor: "s",
    base: { agent: "b", session: "s0" },
    varop: { agent: "v", session: null, lastWake: 0, wakes: 0 },
    startedAt: 1,
    deadline: Date.now() + 60_000,
    workers: { "task-w2": worker },
    results: {},
    unseen: [],
  })
  process.env.ONYX_RESEARCH_RUN = run.dir
  process.env.ONYX_RESEARCH_CONFIG = cfgPath
  process.env.ONYX_AGENT = worker.agent
  process.env.ONYX_TASK = worker.task
  const experiment = (m: string) =>
    research("experiment", "--endpoint", "bench.sim", "--kind", "measure", "-m", m)

  expect((await experiment("stacked on a new scorer")).code).toBe(0)
  const [ran, scoring] = batches[0]!
  const head = git(w.path, "rev-parse", "HEAD")
  expect(ran!.props).toMatchObject({
    base_commit: base,
    git_sha: head,
    git: { url: remote, commit: head, ref: w.branch },
  })
  // judged by the scorer it started from, which the same branch has
  expect(scoring!.props.git).toEqual({ url: remote, commit: base, ref: w.branch })
  // the remote has the branch, so a site fetches both commits from it
  const site = join(root, "site")
  checkout(remote, site, w.branch, base)
  expect(readFileSync(join(site, "onyx", "endpoints", "judge.py"), "utf8")).toBe("score = 2\n")
  checkout(remote, site, w.branch, head)
  expect(readFileSync(join(site, "solver.py"), "utf8")).toBe("x = 3\n")

  // a measurement hypothesis is judged by its own commit
  run.upsertWorker({ ...worker, measurement: true })
  writeFileSync(join(w.path, "onyx", "endpoints", "judge.py"), "score = 3\n")
  expect((await experiment("another scorer")).code).toBe(0)
  const own = git(w.path, "rev-parse", "HEAD")
  expect(batches[1]![1]!.props.git).toEqual({ url: remote, commit: own, ref: w.branch })

  // neither the code nor a diff of it went anywhere but the remote
  for (const j of batches.flat()) {
    expect(j.props.code).toBeUndefined()
    expect(j.props.patch_sha256).toBeUndefined()
  }
  expect(paths.filter((p) => p.startsWith("/storage"))).toEqual([])

  // the config's remote changed: the branch is pushed where the job says to fetch it
  const moved = join(root, "moved.git")
  git(root, "clone", "--quiet", "--bare", remote, moved)
  const cfg = readFileSync(cfgPath, "utf8")
  writeFileSync(cfgPath, cfg.replace(remote, moved))
  writeFileSync(join(w.path, "solver.py"), "x = 4\n")
  expect((await experiment("to the new remote")).code).toBe(0)
  const there = git(w.path, "rev-parse", "HEAD")
  expect(batches[2]![0]!.props.git).toEqual({ url: moved, commit: there, ref: w.branch })
  expect(git(moved, "rev-parse", w.branch)).toBe(there)
  expect(git(remote, "rev-parse", w.branch)).toBe(own)

  // a push that keeps failing is the experiment's failure: no job is sent, and its commit is kept
  renameSync(moved, join(root, "gone.git"))
  writeFileSync(join(w.path, "solver.py"), "x = 5\n")
  const failed = await experiment("can't be pushed")
  expect(failed.code).toBe(1)
  expect(failed.out).toContain("couldn't push research/run/w2")
  expect(batches).toHaveLength(3)
  const kept = git(w.path, "rev-parse", "HEAD")

  await pool.release(w.path)
  await pool.dispose()
  expect(git(clone, "rev-parse", w.branch)).toBe(kept)
}, 30_000)

test("ask finds an insight's author, which the app names as {id, name}", async () => {
  const { run, calls } = fakeRun(
    (_m, path) =>
      path === "/entities/insight-1"
        ? { id: "insight-1", type: "note", createdBy: { id: "author-1", name: "worker 1" } }
        : Response.json({ error: { code: "not_found", message: "stop here" } }, { status: 404 }),
    { tracks: [], hypotheses: [] }
  )
  run.writeGhost("author-1", "what it learned")
  const { out } = await research("ask", "insight-1", "why?")
  // past its state, to its name for the prompt
  expect(out).not.toContain("left no state")
  expect(calls.map((c) => c.path)).toEqual(["/entities/insight-1", "/entities/author-1"])
})
