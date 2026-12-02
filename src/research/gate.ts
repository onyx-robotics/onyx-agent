/**
 * The rules a run's agent works by (AgentTools, Claude Code's vocabulary): `onyx research gate`
 * is its hook before each tool call, for every CLI, and refuses what no rule allows. A shell
 * command passes only if every command in it does, as Claude Code checks them: a part a rule
 * doesn't allow, a command substitution or a redirect into a file is refused, so a rule like
 * `onyx research *` is all such an agent can run.
 *
 * The rules also say where it may look: a file tool's path, and every path a reading shell
 * command takes, must be in its directories (its worktree, its experiments' files), so the rest
 * of the machine (other projects, held-out evaluation data, keys) can't be read. No variable is
 * expanded (`echo $TOKEN`), and git's flags that reach past the repository are refused.
 */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"

import type { AgentRun, AgentTools } from "./agents"
import { selfCommand, shellQuote } from "./self"

/**
 * A turn's rules: the directories it may read (its file tools and its shell's reads; the first is
 * where it works), and for an agent that edits, the directories its edits must stay in. Unset,
 * nowhere is checked: a run always sets them (gateRules).
 */
export type GateRules = AgentTools & { readable?: string[]; writable?: string[] }

export type Verdict = { allow: true } | { allow: false; reason: string }

const EDIT_TOOLS = /^(apply_patch|edit|write|multiedit|notebookedit)$/i
/** tools that read files: Claude Code's, and Codex's way to look at an image */
const READ_TOOLS = /^(read|glob|grep|ls|notebookread|view_image)$/i
/**
 * What no edit may touch, wherever it is: git's metadata (a `.git` pointed at a config of the
 * agent's own would run its programs on the next `git status`) and the coding agents' settings.
 */
const GUARDED = new Set([".git", ".claude", ".codex"])

/** `p`, the deepest part of it that exists resolved through its symlinks */
function real(p: string): string {
  let head = p
  let rest = ""
  while (!existsSync(head)) {
    const up = dirname(head)
    if (up === head) return p
    rest = rest ? join(basename(head), rest) : basename(head)
    head = up
  }
  try {
    return rest ? join(realpathSync(head), rest) : realpathSync(head)
  } catch {
    return p
  }
}

/**
 * Whether `p` (a relative one from `cwd`) is in one of `dirs`, symlinks followed. A `~` path, and
 * a glob that could match `..` (`.*`), never are: the shell would expand them elsewhere.
 */
export function within(p: string, dirs: string[], cwd: string): boolean {
  if (p.startsWith("~")) return false
  if (p.split("/").some((seg) => seg.startsWith(".") && /[*?[]/.test(seg))) return false
  const abs = real(resolve(cwd, p))
  return dirs.some((d) => {
    const r = relative(real(resolve(d)), abs)
    return r === "" || (!r.startsWith("..") && !isAbsolute(r))
  })
}

/** `Bash(git status*)` as a whole-command pattern: `*` is anything, the rest is itself */
function shellRules(t: AgentTools): RegExp[] {
  return t.allow
    .map((r) => /^Bash\((.*)\)$/s.exec(r)?.[1])
    .filter((c): c is string => c !== undefined)
    .map((c) => new RegExp(`^${c.split("*").map(escape).join(".*")}$`, "s"))
}
const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")

/**
 * A shell command's simple commands, split at `&&`, `||`, `;`, `|`, `&` and newlines outside
 * quotes; null when it has something no rule can vouch for (a substitution, a subshell, a
 * redirect into a file).
 */
export function simpleCommands(cmd: string): string[] | null {
  const parts: string[] = []
  let cur = ""
  let quote: "'" | '"' | null = null
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!
    if (quote === "'") {
      cur += c
      if (c === "'") quote = null
      continue
    }
    if (c === "\\") {
      cur += c + (cmd[i + 1] ?? "")
      i++
      continue
    }
    // a substitution runs a command even in double quotes
    if (c === "`" || (c === "$" && cmd[i + 1] === "(")) return null
    if (quote === '"') {
      cur += c
      if (c === '"') quote = null
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      cur += c
      continue
    }
    if (c === "(" || c === ")" || c === "{" || c === "}") return null
    if (c === "<") return null
    if (c === ">") {
      // only `>&2`, `2>&1` and `> /dev/null`: output joined or thrown away, never into a file
      if (/(^|\s)\d$/.test(cur)) cur = cur.slice(0, -1)
      const m = /^>>?(&\d|\s*\/dev\/null(?=$|[\s;&|]))/.exec(cmd.slice(i))
      if (!m) return null
      i += m[0].length - 1
      continue
    }
    if (c === "&" || c === "|" || c === ";" || c === "\n") {
      if ((c === "&" || c === "|") && cmd[i + 1] === c) i++
      parts.push(cur)
      cur = ""
      continue
    }
    cur += c
  }
  if (quote) return null
  parts.push(cur)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** A tool call's shell command: its text, or a `bash -lc <script>` argv's script. */
function commandOf(input: unknown): string | null {
  const c = (input as { command?: unknown } | null)?.command
  if (typeof c === "string") return c
  if (Array.isArray(c) && c.every((x) => typeof x === "string")) {
    const argv = c as string[]
    if (argv.length === 3 && /(^|\/)(ba|z)?sh$/.test(argv[0]!) && /^-l?c$/.test(argv[1]!))
      return argv[2]!
    return argv
      .map((a) => (/^[\w./=:@%+-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`))
      .join(" ")
  }
  return null
}

/**
 * A simple command's words, quotes taken off, and whether the shell would expand anything in it
 * (a `$` outside single quotes, or an unquoted glob) into words no one checked.
 */
function words(part: string): { words: string[]; expands: boolean } {
  const out: string[] = []
  let cur: string | null = null
  let quote: "'" | '"' | null = null
  let expands = false
  for (let i = 0; i < part.length; i++) {
    const c = part[i]!
    if (quote === "'") {
      if (c === "'") quote = null
      else cur += c
      continue
    }
    if (c === "\\") {
      cur = (cur ?? "") + (part[i + 1] ?? "")
      i++
      continue
    }
    if (c === "$") expands = true
    if (quote === '"') {
      if (c === '"') quote = null
      else cur += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      cur ??= ""
      continue
    }
    if (/\s/.test(c)) {
      if (cur !== null) out.push(cur)
      cur = null
      continue
    }
    if (c === "*" || c === "?" || c === "[") expands = true
    cur = (cur ?? "") + c
  }
  if (cur !== null) out.push(cur)
  return { words: out, expands }
}

/** commands that only read or print, whatever their arguments */
const READS = new Set([
  "cat",
  "head",
  "tail",
  "nl",
  "wc",
  "ls",
  "grep",
  "stat",
  "pwd",
  "cd",
  "echo",
])
/** `sed -n` scripts that print lines: `1,200p`, `$p`, `10,20p;40,60p` */
const SED_PRINT = /^(\d+|\$)(,(\d+|\$))?p(;(\d+|\$)(,(\d+|\$))?p)*$/
/** what turns find from reading to running or writing */
const FIND_ACTS = /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/

/**
 * Whether a simple command only reads files: what an agent whose only way to read is its shell
 * (Codex) runs in place of Read, Glob and Grep. find, rg and sed take arguments that run programs
 * or write files (`-exec`, `--pre`, `-i`), so theirs are checked, and must expand to nothing.
 */
export function onlyReads(part: string): boolean {
  const { words: w, expands } = words(part)
  const [cmd, ...args] = w
  if (cmd === undefined) return false
  if (READS.has(cmd)) return true
  if (expands) return false
  if (cmd === "find") return !args.some((a) => FIND_ACTS.test(a))
  if (cmd === "rg") return !args.some((a) => a === "--pre" || a.startsWith("--pre="))
  if (cmd === "sed") {
    // sed -n <script> <file...>: only -n, and a script that prints lines
    const [n, script, ...files] = args
    return (
      n === "-n" &&
      script !== undefined &&
      SED_PRINT.test(script) &&
      files.every((f) => !f.startsWith("-"))
    )
  }
  return false
}

/** the files a patch (`*** Begin Patch`) adds, updates, deletes or moves to */
export function patchPaths(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) =>
    m[1]!.trim()
  )
}

/** the first of these files outside every one of these directories, relative ones from `cwd` */
function outside(files: string[], dirs: string[], cwd: string): string | undefined {
  return files.find((f) => !within(f, dirs, cwd))
}

/** a `$` the shell would expand into words no one checked: `$TOKEN`, `${X}`, `$1` (not `$?`, a status) */
export function expandsVariable(part: string): boolean {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < part.length; i++) {
    const c = part[i]!
    if (quote === "'") {
      if (c === "'") quote = null
      continue
    }
    if (c === "\\") {
      i++
      continue
    }
    if (c === "$" && i + 1 < part.length && !/[?\s"]/.test(part[i + 1]!)) return true
    if (c === '"') quote = quote ? null : '"'
    else if (c === "'" && !quote) quote = "'"
  }
  return false
}

/** commands that read the paths they're given: each must be in the agent's directories */
const PATH_READS = new Set(
  [...READS, "rg", "find", "sed"].filter((c) => c !== "echo" && c !== "pwd")
)
/** commands whose first argument is a pattern or a script, unless an option gives it (`-e`, `-f`) */
const TAKES_PATTERN = new Set(["grep", "rg", "sed"])
/**
 * git's flags that reach past the repository: `--no-index` diffs any two files on the machine,
 * `--output` writes a file, `-O` reads an order file, `--ext-diff` runs a program
 */
const GIT_REFUSED = /^(--no-index|--output(=.*)?|-O.*|--ext-diff|--open-files-in-pager.*)$/

/**
 * The paths a reading command takes: its arguments but its options and a pattern or script, and
 * an option's value (`--file=x`, `-f/x`).
 */
function pathsOf(cmd: string, args: string[]): string[] {
  const out: string[] = []
  let pattern =
    TAKES_PATTERN.has(cmd) &&
    !args.some((a) => /^(-[^-]*[ef]|--(regexp|file|expression)\b)/.test(a))
  let options = true
  for (const a of args) {
    if (options && a === "--") {
      options = false
      continue
    }
    if (options && a.startsWith("--")) {
      const eq = a.indexOf("=")
      if (eq !== -1) out.push(a.slice(eq + 1))
      continue
    }
    // find's tests (`-name`, `-path`) are words; another short option's attached value (`-f/etc/x`) may be a path
    if (options && a.startsWith("-") && a.length > 1) {
      if (cmd !== "find" && a.length > 2) out.push(a.slice(2))
      continue
    }
    if (pattern) {
      pattern = false
      continue
    }
    out.push(a)
  }
  return out
}

/**
 * Whether a simple command, run in `cwd`, stays in these directories: what it reads, where it
 * `cd`s (the directory it leaves the next part in), no variable expanded, no git flag that
 * reaches past the repository.
 */
function confined(
  part: string,
  dirs: string[] | undefined,
  cwd: string
): { reason: string } | { cwd: string } {
  if (expandsVariable(part))
    return { reason: `\`${part}\` expands a variable: write out what you mean` }
  const [cmd, ...args] = words(part).words
  if (cmd === "git") {
    const bad = args.find((a) => GIT_REFUSED.test(a))
    if (bad) return { reason: `git's \`${bad}\` reaches past the repository` }
  }
  if (!dirs?.length || cmd === undefined || !PATH_READS.has(cmd)) return { cwd }
  if (cmd === "cd") {
    // a bare `cd` goes home, `cd -` back to wherever it was
    const to = args.find((a) => !a.startsWith("-") || a === "-")
    if (to === undefined || to === "-" || !within(to, dirs, cwd))
      return { reason: `\`${part}\` leaves the directories this agent works in` }
    return { cwd: resolve(cwd, to) }
  }
  const out = pathsOf(cmd, args).find((p) => !within(p, dirs, cwd))
  return out === undefined
    ? { cwd }
    : { reason: `\`${out}\` is outside the directories this agent reads` }
}

/** the paths a file tool's call names (a file, a directory, a glob's fixed start); null for a glob that climbs out */
function toolPaths(toolName: string, input: unknown): string[] | null {
  const i = (input ?? {}) as Record<string, unknown>
  const paths = ["file_path", "notebook_path", "path"]
    .map((k) => i[k])
    .filter((v): v is string => typeof v === "string" && v !== "")
  // Glob's pattern says where it looks (Grep's is a regex)
  if (/^glob$/i.test(toolName) && typeof i.pattern === "string") {
    const segs = i.pattern.split("/")
    if (segs.includes("..") || i.pattern.startsWith("~")) return null
    const glob = segs.findIndex((x) => /[*?[{]/.test(x))
    if (isAbsolute(i.pattern))
      paths.push(segs.slice(0, glob === -1 ? undefined : glob).join("/") || "/")
  }
  return paths
}

/**
 * Whether these rules let this tool call run, the agent's shell in `cwd` (where it works, unless
 * the hook says where its session is now).
 */
export function judge(t: GateRules, toolName: string, toolInput: unknown, cwd?: string): Verdict {
  const here = cwd ?? t.readable?.[0] ?? t.writable?.[0] ?? process.cwd()
  const command = commandOf(toolInput)
  if (EDIT_TOOLS.test(toolName) || command?.startsWith("*** Begin Patch")) {
    if (!(t.allow.includes("Edit") && t.allow.includes("Write")))
      return { allow: false, reason: "this agent doesn't edit files" }
    // a patch names its files; another edit tool its file_path (a notebook's, notebook_path)
    const i = (toolInput ?? {}) as { file_path?: unknown; notebook_path?: unknown }
    const fp = typeof i.file_path === "string" ? i.file_path : i.notebook_path
    const files = command ? patchPaths(command) : typeof fp === "string" ? [fp] : []
    const own = files.find((f) => f.split(/[\\/]/).some((seg) => GUARDED.has(seg)))
    if (own)
      return {
        allow: false,
        reason: `\`${own}\` is git's or a coding agent's own, not yours to edit`,
      }
    if (!t.writable?.length) return { allow: true }
    if (!files.length) return { allow: false, reason: "an edit that names no file" }
    const out = outside(files, t.writable, here)
    return out === undefined
      ? { allow: true }
      : { allow: false, reason: `\`${out}\` is outside the directories this agent edits in` }
  }
  if (READ_TOOLS.test(toolName)) {
    if (!t.allow.includes("Read")) return { allow: false, reason: "this agent doesn't read files" }
    if (!t.readable?.length) return { allow: true }
    const paths = toolPaths(toolName, toolInput)
    if (!paths) return { allow: false, reason: "a pattern that climbs out of where it searches" }
    const out = outside(paths, t.readable, here)
    return out === undefined
      ? { allow: true }
      : { allow: false, reason: `\`${out}\` is outside the directories this agent reads` }
  }
  if (command === null)
    return { allow: false, reason: `${toolName} isn't one of this agent's tools` }
  const rules = shellRules(t)
  // an agent that may read files may read them with its shell
  const reads = t.allow.includes("Read")
  if (!rules.length && !reads) return { allow: false, reason: "this agent runs no commands" }
  const parts = simpleCommands(command)
  if (!parts)
    return {
      allow: false,
      reason: "no command substitution, subshell or redirect into a file: run each command plainly",
    }
  // Codex says where a command runs: one of the agent's directories, as a `cd` must be
  const workdir = (toolInput as { workdir?: unknown } | null)?.workdir
  let at = here
  if (typeof workdir === "string" && workdir) {
    if (t.readable?.length && !within(workdir, t.readable, here))
      return {
        allow: false,
        reason: `\`${workdir}\` is outside the directories this agent works in`,
      }
    at = resolve(here, workdir)
  }
  for (const p of parts) {
    if (!rules.some((r) => r.test(p)) && !(reads && onlyReads(p)))
      return { allow: false, reason: `\`${p}\` isn't a command this agent may run` }
    const c = confined(p, t.readable, at)
    if ("reason" in c) return { allow: false, reason: c.reason }
    at = c.cwd
  }
  return { allow: true }
}

/** where a turn's gate keeps what it refused (one JSON line each) and how many it let run */
export const gateFiles = (rulesPath: string) => ({
  denied: `${rulesPath}.denied`,
  allowed: `${rulesPath}.allowed`,
})

/** The directories an agent works in, and the only ones it reads or edits: where it runs, and those it's given. */
export function agentDirs(a: Pick<AgentRun, "cwd" | "addDirs">): string[] {
  return [...new Set([a.cwd, ...(a.addDirs ?? [])])]
}

/**
 * A turn's gate: its rules beside its log (what it reads: its directories; for an agent that
 * edits, where), what it saw from this turn only, and the hook command that runs it.
 */
export function turnGate(a: AgentRun) {
  const rulesPath = `${a.log}.gate.json`
  const dirs = agentDirs(a)
  const edits = a.tools.allow.includes("Edit")
  const rules: GateRules = { ...a.tools, readable: dirs, ...(edits ? { writable: dirs } : {}) }
  writeFileSync(rulesPath, JSON.stringify(rules))
  const files = gateFiles(rulesPath)
  rmSync(files.denied, { force: true })
  rmSync(files.allowed, { force: true })
  const hook = [...selfCommand(), "research", "gate", rulesPath].map(shellQuote).join(" ")
  return { rulesPath, files, hook, dirs }
}

/** the commands a turn's gate refused, as it kept them */
export function gateDenied(files: ReturnType<typeof gateFiles>): string[] {
  return existsSync(files.denied)
    ? readFileSync(files.denied, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { command?: string | null }).command)
        .filter((c): c is string => typeof c === "string")
    : []
}

/**
 * `onyx research gate <rules>`: a PreToolUse hook. The tool call is the JSON on stdin; exit 0
 * lets it run, exit 2 refuses it with the reason on stderr, for the agent to read.
 */
export function runGate(rulesPath: string, stdin: string): { exit: number; stderr: string } {
  const files = gateFiles(rulesPath)
  let t: GateRules
  let call: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }
  try {
    t = JSON.parse(readFileSync(rulesPath, "utf8")) as GateRules
    call = JSON.parse(stdin) as typeof call
  } catch (e) {
    // a gate that can't read its rules or the call lets nothing through
    return { exit: 2, stderr: `the run's gate couldn't check this: ${(e as Error).message}` }
  }
  // where the agent's session is now: its shell's `cd`s carry over from one call to the next
  const cwd = typeof call.cwd === "string" && call.cwd ? call.cwd : undefined
  const v = judge(t, String(call.tool_name ?? ""), call.tool_input, cwd)
  if (v.allow) {
    appendFileSync(files.allowed, "1\n")
    return { exit: 0, stderr: "" }
  }
  appendFileSync(
    files.denied,
    `${JSON.stringify({ tool: call.tool_name, command: commandOf(call.tool_input) })}\n`
  )
  return { exit: 2, stderr: `refused by the run: ${v.reason}` }
}
