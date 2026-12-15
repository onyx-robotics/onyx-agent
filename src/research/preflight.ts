/**
 * What `onyx research setup`, `run` and `greedy` need from this machine, checked before they
 * start: git, the coding agent the run's agents are sessions of (installed and signed in),
 * `baseBranch` on the remote, and that branches can be pushed there. Every problem at once, each with its fix, instead of an agent or a
 * clone failing minutes in.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { checkAgent, exec, type Exec } from "./agent-check"
import type { ResearchConfig } from "./config"
import { NO_PROMPT, shownRemote } from "./git"

export type { Exec } from "./agent-check"

/** What's missing, as sentences that say how to fix it; empty when all's well. */
export function problems(
  cfg: Pick<ResearchConfig, "remote" | "baseBranch" | "agent">,
  run: Exec = exec,
  env: Record<string, string | undefined> = process.env
): string[] {
  const out: string[] = []
  const hasGit = run("git", ["--version"]).status === 0
  if (!hasGit) out.push("git isn't installed: install it")

  const a = checkAgent(cfg.agent, run, env)
  if (a.problem) out.push(a.problem)

  if (hasGit) {
    const remote = shownRemote(cfg.remote)
    const r = run("git", ["ls-remote", "--exit-code", "--heads", cfg.remote, cfg.baseBranch])
    if (r.status === 2)
      out.push(
        `${remote} has no branch ${cfg.baseBranch} (baseBranch): commit and push it (git push -u ${remote} ${cfg.baseBranch})`
      )
    else if (r.status !== 0)
      out.push(`can't read ${remote} (remote): check the URL and that git can reach it`)
    else {
      const why = pushProblem(cfg.remote, r.stdout, run)
      if (why !== null)
        out.push(
          `can't push to ${remote} (remote): a run pushes a branch for every experiment, and sites fetch it from there. Give this machine's git write access, or use a remote it can push to${why ? `. git said: ${why}` : ""}`
        )
    }
  }
  return out
}

/**
 * What git says when a run's branches can't be pushed; null when they can, as far as a dry run
 * tells. It signs in to push and sends nothing, so it doesn't see what the remote would refuse only
 * once it's sent (a rule on branch names, a hook). From a repository set up as a run's clone is: the
 * remote is its `origin`, which the user's git config can go by (a key for each organization), and
 * it has the remote's hash format, seen in `refs`, its `ls-remote`.
 */
function pushProblem(remote: string, refs: string, run: Exec): string | null {
  const dir = mkdtempSync(join(tmpdir(), "onyx-push-check-"))
  const git = (...args: string[]) => run("git", ["--git-dir", dir, ...args], NO_PROMPT)
  const hash = (r: { stdout: string }) => /\b[0-9a-f]{40,64}\b/.exec(r.stdout)?.[0]
  try {
    const sha256 = /^[0-9a-f]{64}\s/m.test(refs)
    git("init", "--quiet", "--bare", ...(sha256 ? ["--object-format=sha256"] : []))
    git("remote", "add", "origin", remote)
    const tree = hash(git("hash-object", "-t", "tree", "-w", "/dev/null"))
    const id = ["-c", "user.name=onyx-research", "-c", "user.email=research@onyx.local"]
    const commit = tree && hash(git(...id, "commit-tree", tree, "-m", "can this machine push?"))
    if (!commit) return null // nothing to try it with: the run finds out
    const ref = "refs/heads/research/onyx-push-check"
    const r = git("push", "--dry-run", "--quiet", "origin", `${commit}:${ref}`)
    if (r.status === 0) return null
    return r.stdout
      .replaceAll(remote, shownRemote(remote))
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 300)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Throw if this machine isn't ready for a run on this config. */
export function preflight(cfg: Pick<ResearchConfig, "remote" | "baseBranch" | "agent">) {
  const p = problems(cfg)
  if (p.length) throw new Error(`not ready to run:\n${p.map((s) => `  - ${s}`).join("\n")}`)
}
