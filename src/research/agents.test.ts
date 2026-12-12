import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { watch } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { NO_TOOLS, readOnlyTools, runAgent, workerTools } from "./agents"

/** A `claude` first on PATH that runs `body` (sh), and the run options to use it. */
function fakeClaude(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "onyx-agents-"))
  const bin = join(dir, "claude")
  writeFileSync(bin, `#!/bin/sh\n${body}\n`)
  chmodSync(bin, 0o755)
  return {
    agent: "claude",
    prompt: "hi",
    model: "sonnet",
    cwd: dir,
    env: { PATH: `${dir}:${process.env.PATH}` },
    log: join(dir, "agent.log"),
    tools: NO_TOOLS,
  }
}

test("an agent's turn reports its session, what it said, and the commands it had refused", async () => {
  const run = fakeClaude(
    `echo '{"session_id":"s1","result":"done","total_cost_usd":0.5,"is_error":false,"permission_denials":[{"tool_name":"Bash","tool_input":{"command":"git commit -m x"}}]}'`
  )
  const r = await runAgent(run)
  expect(r).toEqual({
    session: "s1",
    text: "done",
    ok: true,
    aborted: false,
    denied: ["git commit -m x"],
  })
})

/** The arguments `claude` was called with, one per line. */
async function argsFor(tools: Parameters<typeof runAgent>[0]["tools"]) {
  const run = fakeClaude(
    `printf '%s\\n' "$@" > "$(dirname "$0")/args"; echo '{"session_id":"s","result":"","is_error":false}'`
  )
  await runAgent({ ...run, tools })
  return readFileSync(join(run.cwd, "args"), "utf8").trimEnd().split("\n")
}

const after = (args: string[], flag: string) => {
  const i = args.indexOf(flag)
  const next = args.findIndex((a, j) => j > i && a.startsWith("--"))
  return args.slice(i + 1, next === -1 ? args.length : next)
}

// a worker edits the code, but its shell runs only onyx research and read-only git: a program, a
// script or a search of its own is refused, so it's an experiment
test("a worker edits code, and runs only onyx research and read-only git", async () => {
  const args = await argsFor(workerTools())
  expect(after(args, "--tools")).toEqual(["Bash", "Read", "Edit", "Write", "Glob", "Grep"])
  expect(after(args, "--allowedTools")).toEqual([
    "Read",
    "Edit",
    "Write",
    "Glob",
    "Grep",
    "Bash(onyx research *)",
    "Bash(git status*)",
    "Bash(git diff*)",
    "Bash(git log*)",
    "Bash(git show*)",
    // helpers that read or print, so `cd x && …`, `… | tail` and `…; echo $?` still pass
    "Bash(cd *)",
    "Bash(ls*)",
    "Bash(cat *)",
    "Bash(head*)",
    "Bash(tail*)",
    "Bash(wc *)",
    "Bash(grep *)",
    "Bash(echo*)",
    "Bash(pwd)",
  ])
  expect(after(args, "--permission-mode")).toEqual(["dontAsk"])
})

// the base agent and the var-op: no Edit or Write at all, and a shell for only their commands, each
// rule one argument though it has spaces in it
test("a read-only agent can't write, and runs only its own commands", async () => {
  const args = await argsFor(readOnlyTools(["python bench.py --samples 8", "onyx research *"]))
  expect(after(args, "--tools")).toEqual(["Read", "Glob", "Grep", "Bash"])
  expect(after(args, "--allowedTools")).toEqual([
    "Read",
    "Glob",
    "Grep",
    "Bash(python bench.py --samples 8)",
    "Bash(onyx research *)",
  ])
  // acceptEdits would let a shell command that writes a file (a redirect) run unasked
  expect(after(args, "--permission-mode")).toEqual(["dontAsk"])
})

test("a ghost has no tools", async () => {
  const args = await argsFor(NO_TOOLS)
  expect(after(args, "--tools")).toEqual([""])
  expect(args).not.toContain("--allowedTools")
})

// The agent's child holds stdout open until the test releases it. Stopping
// must return without waiting for that child. The timeout only catches hangs.
test("stop returns while a descendant still holds the output pipe", async () => {
  const run = fakeClaude("sleep 30 & echo $! > pid && mv pid ready; wait")
  const halt = new AbortController()
  const events = watch(run.cwd, { signal: AbortSignal.timeout(5000) })
  const ready = async () => {
    for await (const event of events) if (event.filename === "ready") return
    throw new Error("agent exited before launching its child")
  }
  const started = ready()
  const turn = runAgent({ ...run, signal: halt.signal })
  try {
    await started
    halt.abort()
    expect(await turn).toMatchObject({ aborted: true, ok: false })
  } finally {
    halt.abort()
    const child = Bun.file(join(run.cwd, "ready"))
    if (await child.exists()) process.kill(Number(await child.text()))
  }
}, 12_000)

test("a turn started after a stop doesn't run", async () => {
  // A stopped turn needs no installed CLI and must never try to spawn one.
  const run = fakeClaude("exit 1")
  run.env.PATH = run.cwd + "/absent"
  const halt = new AbortController()
  halt.abort()
  const r = await runAgent({ ...run, signal: halt.signal })
  expect(r.aborted).toBe(true)
})
