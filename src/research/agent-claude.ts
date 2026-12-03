/**
 * Claude Code as a run's agents: `claude -p`, with its tools and the rules that let them run
 * (AgentTools is Claude Code's own vocabulary), and its JSON result.
 *
 * Nothing of the user's or the repository's Claude Code settings applies (their permissions,
 * hooks and MCP servers would widen what an agent may do): only the turn's rules, its file tools
 * scoped to its directories (and `--restricted` confines them there too), and the run's gate as
 * a hook before every tool call, which holds its shell's reads to those directories as well.
 */
import { realpathSync } from "node:fs"

import type { AgentCli } from "./agents"
import { gateDenied, turnGate } from "./gate"

/** a file tool's rule, by the rule that scopes it to a directory: Glob and Grep read, Write edits */
const FILE_RULE: Record<string, string> = {
  Read: "Read",
  Glob: "Read",
  Grep: "Read",
  Edit: "Edit",
  Write: "Edit",
}

/** `p`, and where its symlinks lead (`/tmp` is `/private/tmp` on macOS), for rules that name it */
function spellings(p: string): string[] {
  try {
    return [...new Set([p, realpathSync(p)])]
  } catch {
    return [p]
  }
}

/** The rules, each file tool's scoped to these directories (`//` is an absolute path). */
export function scopedRules(allow: string[], dirs: string[]): string[] {
  const where = dirs.flatMap(spellings)
  return [
    ...new Set(
      allow.flatMap((r) =>
        r in FILE_RULE ? where.map((d) => `${FILE_RULE[r]}(/${d.replace(/\/$/, "")}/**)`) : [r]
      )
    ),
  ]
}

export const claude: AgentCli = {
  provider: "anthropic",
  // the var-op plans the whole run (which hypotheses, how experiments should look) and is a small
  // share of its cost, so it gets the strongest model; workers, most of the cost, a cheaper one
  models: { base: "opus", varop: "opus", worker: "sonnet", ghost: "haiku" },
  turn(a) {
    const t = a.tools
    const gate = turnGate(a)
    const hooks = {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: gate.hook }] }],
    }
    const allow = scopedRules(t.allow, gate.dirs)
    const argv = [
      "claude",
      // the prompt comes on stdin (AgentTurn.stdin)
      "-p",
      "--output-format",
      "json",
      ...(a.model ? ["--model", a.model] : []),
      // no user, project or local settings, and no MCP servers but none
      "--setting-sources",
      "",
      "--strict-mcp-config",
      // its file tools only in its working directories (its --add-dirs included)
      "--restricted",
      "--settings",
      JSON.stringify({ hooks }),
      // each rule its own argument: a rule may have spaces in it (`Bash(onyx research *)`)
      "--tools",
      ...(t.tools.length ? t.tools : [""]),
      ...(allow.length ? ["--allowedTools", ...allow] : []),
      "--permission-mode",
      t.mode,
    ]
    if (a.resume) argv.push("--resume", a.resume)
    if (a.resume && a.fork) argv.push("--fork-session")
    for (const d of a.addDirs ?? []) argv.push("--add-dir", d)
    return {
      argv,
      stdin: a.prompt,
      result(out, err, exitCode) {
        try {
          const r = JSON.parse(out) as {
            session_id?: string
            result?: string
            is_error?: boolean
            permission_denials?: { tool_input?: { command?: unknown } }[]
          }
          return {
            session: r.session_id ?? null,
            text: r.result ?? "",
            ok: !r.is_error && exitCode === 0,
            // what its rules refused, and what the gate did
            denied: [
              ...new Set([
                ...(r.permission_denials ?? [])
                  .map((d) => d.tool_input?.command)
                  .filter((c): c is string => typeof c === "string"),
                ...gateDenied(gate.files),
              ]),
            ],
          }
        } catch {
          return { session: null, text: err || out, ok: false, denied: gateDenied(gate.files) }
        }
      },
    }
  },
}
