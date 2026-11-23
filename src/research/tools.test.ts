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

const TRACK = "01a1f989-0000-7000-8000-0000e2f040f9"
const QUEUED = "01a1f989-1111-7000-8000-00000070c090"
const OTHER = "01a1f989-4fc4-7000-a25d-c5fb617638e8"
const proposeBoard: Board = {
  tracks: [{ id: TRACK, name: "t", why: "w", status: "exploring", weight: 1 }],
  hypotheses: [{ id: QUEUED, title: "q", track: TRACK, task: "x", priority: 0, base: null, at: 0 }],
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
