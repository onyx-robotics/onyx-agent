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
