import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { NO_TOOLS, agentEnvironment, readOnlyTools, runAgent, workerTools } from "./agents"

/** A `claude` first on PATH that runs `body` (sh), and the run options to use it. */
function fakeClaude(body: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "onyx-agents-")))
  const bin = join(dir, "claude")
  writeFileSync(bin, `#!/bin/sh\n${body}\n`)
  chmodSync(bin, 0o755)
  process.env.PATH = `${dir}:${process.env.PATH}`
  return {
    agent: "claude",
    prompt: "hi",
    model: "sonnet",
    cwd: dir,
    env: {},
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

/** The arguments `claude` was called with, one per line, and where it ran. */
async function argsFor(tools: Parameters<typeof runAgent>[0]["tools"]) {
  const run = fakeClaude(
    `printf '%s\\n' "$@" > "$(dirname "$0")/args"; echo '{"session_id":"s","result":"","is_error":false}'`
  )
  await runAgent({ ...run, tools })
  return { args: readFileSync(join(run.cwd, "args"), "utf8").trimEnd().split("\n"), dir: run.cwd }
}

const after = (args: string[], flag: string) => {
  const i = args.indexOf(flag)
  const next = args.findIndex((a, j) => j > i && a.startsWith("--"))
  return args.slice(i + 1, next === -1 ? args.length : next)
}

// a worker edits the code, but its shell runs only onyx research and read-only git: a program, a
// script or a search of its own is refused, so it's an experiment
test("a worker edits code in its directories, and runs only onyx research and read-only git", async () => {
  const { args, dir } = await argsFor(workerTools())
  expect(after(args, "--tools")).toEqual(["Bash", "Read", "Edit", "Write", "Glob", "Grep"])
  const allow = after(args, "--allowedTools")
  expect(allow).toEqual([
    // its file tools only where it works: bare, Read would read any file on the machine
    `Read(/${dir}/**)`,
    `Edit(/${dir}/**)`,
    "Bash(onyx research *)",
    "Bash(git status)",
    "Bash(git status *)",
    "Bash(git diff)",
    "Bash(git diff *)",
    "Bash(git log)",
    "Bash(git log *)",
    "Bash(git show)",
    "Bash(git show *)",
    // helpers that read or print, so `cd x && …`, `… | tail` and `…; echo $?` still pass
    "Bash(cd *)",
    "Bash(ls)",
    "Bash(ls *)",
    "Bash(cat *)",
    "Bash(head)",
    "Bash(head *)",
    "Bash(tail)",
    "Bash(tail *)",
    "Bash(wc *)",
    "Bash(grep *)",
    "Bash(echo)",
    "Bash(echo *)",
    "Bash(pwd)",
  ])
  // a prefix with no space before its `*` would match another command (`ls*` lets `lsof` run)
  expect(allow.filter((r) => /[^ (]\*\)$/.test(r) && r.startsWith("Bash("))).toEqual([])
  // nothing that runs a program: no python, no interpreter, no wildcard Bash
  expect(allow.some((r) => /python(?! run\.py)|Bash\(\*\)/.test(r))).toBe(false)
  expect(after(args, "--permission-mode")).toEqual(["dontAsk"])
})

// the base agent and the var-op: no Edit or Write at all, and a shell for only their commands, each
// rule one argument though it has spaces in it
test("a read-only agent can't write, and runs only its own commands", async () => {
  const { args, dir } = await argsFor(
    readOnlyTools(["python bench.py --samples 8", "onyx research *"])
  )
  expect(after(args, "--tools")).toEqual(["Read", "Glob", "Grep", "Bash"])
  expect(after(args, "--allowedTools")).toEqual([
    `Read(/${dir}/**)`,
    "Bash(python bench.py --samples 8)",
    "Bash(onyx research *)",
  ])
  // acceptEdits would let a shell command that writes a file (a redirect) run unasked
  expect(after(args, "--permission-mode")).toEqual(["dontAsk"])
})

// the user's and the repository's settings (a `.claude/settings.json` in the worktree, say) could
// allow anything or add hooks and MCP servers: none apply, and the run's gate is the hook
test("no settings but the run's: its gate as the hook, file tools confined to its directories", async () => {
  const { args } = await argsFor(workerTools())
  expect(after(args, "--setting-sources")).toEqual([""])
  expect(args).toContain("--strict-mcp-config")
  expect(args).toContain("--restricted")
  const settings = JSON.parse(after(args, "--settings")[0]!) as {
    hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] }
  }
  expect(settings.hooks.PreToolUse).toHaveLength(1)
  expect(settings.hooks.PreToolUse[0]!.matcher).toBe("*")
  expect(settings.hooks.PreToolUse[0]!.hooks[0]!.command).toContain("'research' 'gate' ")
})

test("what the gate refused is among a turn's refusals", async () => {
  const run = fakeClaude(
    `echo '{"command":"cat /etc/hosts"}' >> "$(dirname "$0")/agent.log.gate.json.denied"; echo '{"session_id":"s","result":"","is_error":false,"permission_denials":[{"tool_input":{"command":"python x.py"}}]}'`
  )
  const r = await runAgent({ ...run, tools: workerTools() })
  expect(r.denied).toEqual(["python x.py", "cat /etc/hosts"])
})

// a token in the supervisor's environment would be the agent's to print (`echo $TOKEN`, a note)
test("an agent's environment is what it needs, not the supervisor's whole environment", async () => {
  const saved = { ...process.env }
  process.env.ONYX_TOKEN = "user-sign-in"
  process.env.ONYX_API_KEY = "user-key"
  process.env.SOME_SECRET = "s3cret"
  process.env.GITHUB_TOKEN = "gh"
  try {
    const run = fakeClaude(
      `env > "$(dirname "$0")/env"; echo '{"session_id":"s","result":"","is_error":false}'`
    )
    await runAgent({ ...run, env: { ONYX_RESEARCH_RUN: "/runs/r" }, addDirs: ["/exp"] })
    const env = Object.fromEntries(
      readFileSync(join(run.cwd, "env"), "utf8")
        .trimEnd()
        .split("\n")
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
    )
    for (const k of ["ONYX_TOKEN", "ONYX_API_KEY", "SOME_SECRET", "GITHUB_TOKEN"])
      expect([k, env[k]]).toEqual([k, undefined])
    expect(env.HOME).toBe(saved.HOME!)
    expect(env.PATH).toBe(process.env.PATH!)
    expect(env.ONYX_RESEARCH_RUN).toBe("/runs/r")
    // its onyx research reads only files in its directories
    expect(env.ONYX_READABLE).toBe(`${run.cwd}:/exp`)
  } finally {
    for (const k of ["ONYX_TOKEN", "ONYX_API_KEY", "SOME_SECRET", "GITHUB_TOKEN"])
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
  }
})

test("a ghost has no tools", async () => {
  const { args } = await argsFor(NO_TOOLS)
  expect(after(args, "--tools")).toEqual([""])
  expect(args).not.toContain("--allowedTools")
})

// the agent's own command (here sleep) outlives it and holds its output open, as a worker's long
// computation would: the turn still ends soon after the stop
test("a stop cuts an agent's turn short, and says it was stopped", async () => {
  const run = fakeClaude("sleep 30")
  const halt = new AbortController()
  const t0 = Date.now()
  setTimeout(() => halt.abort(), 200)
  const r = await runAgent({ ...run, signal: halt.signal })
  expect(Date.now() - t0).toBeLessThan(6_000)
  expect(r.aborted).toBe(true)
  expect(r.ok).toBe(false)
}, 15_000)

test("a turn started after a stop doesn't run", async () => {
  const run = fakeClaude("sleep 30")
  const halt = new AbortController()
  halt.abort()
  const r = await runAgent({ ...run, signal: halt.signal })
  expect(r.aborted).toBe(true)
})

test("an agent's git gets the environment's URL rewrites, and no other git config", () => {
  const env = agentEnvironment(
    {},
    {
      PATH: "/bin",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: "Authorization: Bearer secret",
      GIT_CONFIG_KEY_1: "url.https://github.com/.insteadOf",
      GIT_CONFIG_VALUE_1: "git@github.com:",
      GIT_CONFIG_KEY_2: "user.name",
      GIT_CONFIG_VALUE_2: "someone",
    }
  )
  expect(env).toEqual({
    PATH: "/bin",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.https://github.com/.insteadOf",
    GIT_CONFIG_VALUE_0: "git@github.com:",
  })
  expect(JSON.stringify(env)).not.toContain("secret")
  // none set: nothing of git's
  expect(agentEnvironment({}, { PATH: "/bin" })).toEqual({ PATH: "/bin" })
})
