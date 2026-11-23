import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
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
      return Response.json(handler(req.method, path, body) ?? {})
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
