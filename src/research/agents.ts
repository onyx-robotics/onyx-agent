/**
 * Agents are sessions of a coding agent's CLI run headless, with the user's own login to it
 * (agent-claude.ts and agent-codex.ts say how for Claude Code and Codex CLI). Every agent but the base is a fork of the base
 * agent's session, so it starts knowing the codebase; a session is resumed by id to carry on (a
 * worker after its experiments end, the var-op when it's woken). Linux and macOS.
 */
import { appendFileSync } from "node:fs"
import { delimiter } from "node:path"

import { claude } from "./agent-claude"
import { codex } from "./agent-codex"
import { agentDirs } from "./gate"

export interface AgentRun {
  /** the CLI it's a session of (AGENT_CLIS: a config's `agent`) */
  agent: string
  prompt: string
  /** unset: the CLI's own default */
  model?: string
  cwd: string
  env: Record<string, string>
  /** carry on this session */
  resume?: string
  /** as a new session, branched from `resume` (that one is left as it was) */
  fork?: boolean
  addDirs?: string[]
  timeoutMs?: number
  /** cuts the turn short, as the timeout would (a supervisor stopping) */
  signal?: AbortSignal
  /** what it may use: always stated (workerTools, readOnlyTools, NO_TOOLS) */
  tools: AgentTools
  /** where its output goes, appended */
  log: string
}

/**
 * What an agent may use: the tools it has at all (`--tools`), the rules that let them run
 * (`--allowedTools`), and what happens to anything else (`--permission-mode`). `dontAsk` refuses
 * whatever no rule allows, so a Bash rule like `onyx research *` is the only shell command such an
 * agent can run. (`acceptEdits` would let any shell command that only writes files run too, a
 * redirect included.)
 */
export interface AgentTools {
  tools: string[]
  /**
   * The rules, with file tools by bare name: where they may look is the run's directories
   * (agentDirs), which each CLI's turn scopes them to, and the gate checks.
   */
  allow: string[]
  mode: "dontAsk"
}

export interface AgentResult {
  session: string | null
  text: string
  ok: boolean
  /** cut short by `signal`: the turn didn't end, it was stopped */
  aborted: boolean
  /** the shell commands its tool rules refused in this turn */
  denied: string[]
}

/** the coding agent a run's agents are sessions of when its config doesn't say (agent-check.ts knows how to check each one) */
export const DEFAULT_AGENT = "claude"

/**
 * read-only git: what a worker may look at in its worktree's history. Each bare, and with
 * arguments after a space: a rule `git log*` would match `git logx` too. The gate refuses their
 * flags that reach past the repository (`--no-index`, `--output`).
 */
const GIT_READ = ["status", "diff", "log", "show"].flatMap((c) => [`git ${c}`, `git ${c} *`])
/**
 * Shell helpers that read or print and run no program. Agents wrap their commands in them (`cd x
 * && …`, `… | tail -30`, `…; echo $?`): every part of a compound command needs a rule, so without
 * them the quick evaluation itself would be refused. A part that runs a program is still refused,
 * and the gate holds the paths they take to the agent's directories. A space before each `*`:
 * `ls*` would let `lsof` run, `echo*` `echo$X`.
 */
const SHELL_READ = [
  "cd *",
  "ls",
  "ls *",
  "cat *",
  "head",
  "head *",
  "tail",
  "tail *",
  "wc *",
  "grep *",
  "echo",
  "echo *",
  "pwd",
]

/**
 * A worker: it reads and edits the code, and its shell runs only `onyx research` and read-only git. Anything else is refused: it can't run
 * a program, a script or a search itself, so every computation is an experiment on an endpoint,
 * where the whole run sees it and it holds no worker slot (in one run, workers ran their searches
 * in their own turns for minutes, and none of it reached the run).
 */
export function workerTools(): AgentTools {
  const files = ["Read", "Edit", "Write", "Glob", "Grep"]
  return {
    tools: ["Bash", ...files],
    allow: [...files, ...["onyx research *", ...GIT_READ, ...SHELL_READ].map((c) => `Bash(${c})`)],
    mode: "dontAsk",
  }
}

/**
 * An agent that reads and doesn't write: the codebase to read, and a shell for only these commands
 * (each a Bash rule, `onyx research *` say). The base agent and the var-op are these: they study
 * and plan, and workers do the work, so they can't write files or run anything else.
 */
export function readOnlyTools(commands: string[]): AgentTools {
  const read = ["Read", "Glob", "Grep"]
  return {
    tools: [...read, ...(commands.length ? ["Bash"] : [])],
    allow: [...read, ...commands.map((c) => `Bash(${c})`)],
    mode: "dontAsk",
  }
}

/** No tools: an agent that answers from what it's told (a ghost) */
export const NO_TOOLS: AgentTools = { tools: [], allow: [], mode: "dontAsk" }
/**
 * What an agent's process gets of the supervisor's environment, by name: what its CLI needs to
 * sign in, and its shell and git to work. Never the user's onyx sign-in (ONYX_TOKEN, ONYX_API_KEY:
 * its `onyx research` uses the run's key) or any other token or secret of theirs, which its shell
 * could print.
 */
const PASSED_ENV = new RegExp(
  `^(${[
    // the shell, and the machine
    "PATH|HOME|USER|LOGNAME|SHELL|TERM|COLORTERM|TMPDIR|TZ|LANG|LC_\\w+|XDG_\\w+",
    "(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS",
    // git pushes a worker's commits (`onyx research experiment`) with the user's credentials
    "SSH_AUTH_SOCK|GIT_SSH|GIT_SSH_COMMAND|GH_CONFIG_DIR",
    // Claude Code: its config, a key or a cloud provider's
    "CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_\\w+|CLAUDE_CODE_SKIP_\\w+_AUTH",
    "ANTHROPIC_\\w+|AWS_\\w+|CLOUD_ML_REGION|VERTEX_REGION_\\w+|GOOGLE_APPLICATION_CREDENTIALS",
    // Codex CLI
    "CODEX_HOME|CODEX_API_KEY|OPENAI_API_KEY|OPENAI_BASE_URL",
  ].join("|")})$`
)

/** git config entries an agent's git may get from the environment: URL rewrites, never a value that could be a secret */
const PASSED_GIT_CONFIG = /^url\..+\.(pushinsteadof|insteadof)$/i

/**
 * The URL rewrites of git config set in the environment (GIT_CONFIG_COUNT, GIT_CONFIG_KEY_<n>,
 * GIT_CONFIG_VALUE_<n>), renumbered: how a user points one run's pushes at another transport (an
 * SSH remote over HTTPS, say) without touching their git config. Other entries stay out: a value
 * can be a token (http.extraHeader), and an agent's shell can print its environment.
 */
function gitConfigEnv(from: Record<string, string | undefined>): Record<string, string> {
  const n = Number(from.GIT_CONFIG_COUNT ?? 0)
  const kept: [string, string][] = []
  for (let i = 0; Number.isInteger(n) && i < n; i++) {
    const k = from[`GIT_CONFIG_KEY_${i}`]
    const v = from[`GIT_CONFIG_VALUE_${i}`]
    if (k !== undefined && v !== undefined && PASSED_GIT_CONFIG.test(k)) kept.push([k, v])
  }
  if (!kept.length) return {}
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(kept.length) }
  kept.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k
    env[`GIT_CONFIG_VALUE_${i}`] = v
  })
  return env
}

/**
 * An agent's environment: what passes of `from` (with its git config's URL rewrites), then the
 * run's own (`own`, which wins).
 */
export function agentEnvironment(
  own: Record<string, string>,
  from: Record<string, string | undefined> = process.env
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(from)) if (v !== undefined && PASSED_ENV.test(k)) env[k] = v
  return { ...env, ...gitConfigEnv(from), ...own }
}

/** after an agent exits, how long its output is read for (a command it started may hold it open) */
const OUTPUT_GRACE_MS = 3_000

/**
 * One turn of a coding agent's CLI: the command for it, and what its output says. runAgent runs
 * it, and stops, times out and logs it the same for every CLI.
 */
export interface AgentCli {
  /** whose models it runs, for the agents' items in the graph */
  provider: string
  /** each role's model when the config doesn't say; a role it leaves out gets the CLI's default */
  models: Partial<Record<AgentModelRole, string>>
  turn(a: AgentRun): AgentTurn
}

/** the agents whose models a config can set (`models`) */
export type AgentModelRole = "base" | "varop" | "worker" | "ghost"

export interface AgentTurn {
  argv: string[]
  /** the prompt, piped to the CLI: an argument is capped at 128 KiB on Linux (E2BIG), and a var-op's
   * prompt (the board, its journal, workers' notes) outgrows that in a long run */
  stdin: string
  /** what the turn said: its session, its last message, whether it ended well, what was refused */
  result(out: string, err: string, exitCode: number | null): Omit<AgentResult, "aborted">
}

/** the CLIs a run's agents can be sessions of, by command */
export const AGENT_CLIS: Record<string, AgentCli> = { claude, codex }

export async function runAgent(a: AgentRun): Promise<AgentResult> {
  const cli = AGENT_CLIS[a.agent]
  if (!cli)
    throw new Error(`no coding agent ${a.agent}: one of ${Object.keys(AGENT_CLIS).join(", ")}`)
  const turn = cli.turn(a)
  appendFileSync(
    a.log,
    `\n==== ${new Date().toISOString()} ${a.resume ? (a.fork ? `fork of ${a.resume}` : `resume ${a.resume}`) : "new"}\n${a.prompt}\n----\n`
  )
  const proc = Bun.spawn(turn.argv, {
    cwd: a.cwd,
    stdin: new Response(turn.stdin),
    // its `onyx research` reads only files in its directories (`image`, `finish --state`)
    env: agentEnvironment({ ...a.env, ONYX_READABLE: agentDirs(a).join(delimiter) }),
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = a.timeoutMs ? setTimeout(() => proc.kill(), a.timeoutMs) : null
  const stop = () => proc.kill()
  if (a.signal?.aborted) stop()
  else a.signal?.addEventListener("abort", stop, { once: true })
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  await proc.exited
  // a command the agent started may outlive it and hold its output open: once the agent has
  // exited, what it wrote is there, so don't wait on the command for more
  const [out, err] = await Promise.race([
    output,
    new Promise<[string, string]>((done) => setTimeout(() => done(["", ""]), OUTPUT_GRACE_MS)),
  ])
  if (timer) clearTimeout(timer)
  a.signal?.removeEventListener("abort", stop)
  const aborted = a.signal?.aborted ?? false
  appendFileSync(a.log, `${out}\n${err ? `stderr: ${err}\n` : ""}`)
  return { ...turn.result(out, err, proc.exitCode), aborted }
}
