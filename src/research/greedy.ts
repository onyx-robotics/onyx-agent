/**
 * A greedy baseline to compare runs against: one agent, one change at a time. Each change is
 * measured on the run's first endpoint, as an experiment is, and kept only if it beats the best
 * so far on the first metric by `--margin` (3%); otherwise the code goes back to the best. Same
 * model, same tools and the same base agent as the run, so what differs is the search.
 *
 *   onyx research greedy <config> [--minutes 15] [--margin 0.03]
 *
 * Its changes are measured where a run's experiments are: on this machine's site, off the queue
 * (site.ts), never by this process. Its log and its best commit are in
 * `.onyx-research/<run>/greedy/`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"

import { runAgent, workerTools } from "./agents"
import { OnyxClient } from "../sdk"
import { loadConfig, modelFor } from "./config"
import { addWorktree, commitAndPush, ensureClone, git, resolveCommit } from "./git"
import { exchangeRunKey, signIn, WORK_SCOPE } from "./platform"
import { preflight } from "./preflight"
import { ensureSite } from "./site"
import { experimentJobs } from "./stages"
import { baseSession } from "./state"
import { runDirFor } from "./supervisor"

export async function runGreedy(cfgPath: string, argv: string[]) {
  const { values: o } = parseArgs({
    args: argv,
    options: { minutes: { type: "string" }, margin: { type: "string" } },
  })
  const cfg = loadConfig(cfgPath)
  preflight(cfg)
  const run = runDirFor(cfg)
  const state = run.state()
  const baseAgent = baseSession(state, cfg)
  const minutes = Number(o.minutes ?? cfg.minutes)
  const margin = Number(o.margin ?? 0.03)
  const metric = cfg.metrics[0]!
  const ep = cfg.endpoints[0]!
  if (!ep.scorer.trim())
    throw new Error(`${ep.type} has no scorer: a baseline compares commits by a metric`)
  const better = (a: number, b: number) =>
    metric.better === "higher" ? a > b * (1 + margin) : a < b * (1 - margin)

  const dir = run.path("greedy")
  mkdirSync(dir, { recursive: true })
  const repo = run.path("repo")
  ensureClone(cfg.remote, repo, cfg.baseBranch)
  const base = resolveCommit(repo, cfg.baseBranch)
  const worktree = join(dir, "work")
  const branch = `greedy/${Date.now()}`
  addWorktree(repo, worktree, branch, base)
  const log = (msg: string) => {
    const line = `${new Date().toISOString().slice(11, 19)} ${msg}`
    console.log(line)
    appendFileSync(join(dir, "greedy.log"), `${line}\n`)
  }

  ensureSite(signIn(), log)
  /**
   * A commit on the endpoint, as an experiment of this baseline's own run: queued, run by a site,
   * and looked up until it has ended. Its metrics and its log's end.
   */
  const measure = async (commit: string, ref: string) => {
    // a key for each measurement: a long baseline outlives one
    const key = await exchangeRunKey(`${cfg.name} (greedy baseline)`, WORK_SCOPE)
    const onyx = new OnyxClient({ baseUrl: key.url, token: key.token })
    const id = onyx.newId()
    await onyx.submitJobs(
      experimentJobs({
        id,
        endpoint: ep,
        remote: cfg.remote,
        commit,
        branch: ref,
        // the baseline is judged by the measurement it started from
        scorer: base,
        timeLimits: { [ep.type]: ep.timeoutS },
        name: `greedy baseline at ${commit.slice(0, 10)}`,
        props: { kind: "measure" },
        newId: () => onyx.newId(),
      })
    )
    let job: { attempt: number; state: string; outcome: string | null }
    do {
      await Bun.sleep(2000)
      job = (await onyx.getJob(id)) as typeof job
    } while (job.state !== "ended")
    // its metrics are recorded a moment after its end is visible
    let metrics: Record<string, number> = {}
    for (let look = 0; look < 5 && !Object.keys(metrics).length; look++) {
      if (look) await Bun.sleep(2000)
      const item = (await onyx.getEntity(id)) as {
        metrics?: { property: string; value: number }[]
      }
      metrics = Object.fromEntries((item.metrics ?? []).map((m) => [m.property, m.value]))
      if (job.outcome !== "succeeded") break
    }
    // its log, in the folder the site says holds the experiment's files (this machine's site)
    const { dir } = await onyx.jobFiles(id)
    const logPath = dir ? join(dir, "_onyx", "driver.log") : null
    const tail = logPath && existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-4000) : ""
    return { ok: job.outcome === "succeeded" && metric.key in metrics, metrics, tail }
  }

  const ref = await measure(base, cfg.baseBranch)
  let best = { commit: base, value: ref.ok ? ref.metrics[metric.key]! : NaN }
  log(`start at ${base.slice(0, 10)}: ${metric.key}=${best.value}`)
  // the clock starts once the reference is measured, as a run's starts after setup
  const deadline = Date.now() + minutes * 60_000
  const history: Record<string, unknown>[] = []
  let session: string | null = null
  let prompt = `You are now running a greedy search on this repository, on your own. Your worktree is ${worktree}, your working directory: work only there, and edit only: ${cfg.editable.join(", ")}.

Each turn, make ONE change you expect to improve ${metric.key} (${metric.better} is better). Then end your turn. Your change is then measured on the endpoint (${ep.label}): it's kept if it beats the best so far by ${margin * 100}%, otherwise the code goes back to the best version. You'll be told which, and asked for the next change.

The best so far: ${metric.key}=${best.value}.`
  let n = 0
  while (Date.now() < deadline) {
    const r = await runAgent({
      agent: cfg.agent,
      prompt,
      model: modelFor(cfg, "worker"),
      cwd: worktree,
      env: {},
      resume: session ?? baseAgent,
      fork: !session,
      addDirs: [worktree],
      log: join(dir, "agent.log"),
      // a run's worker's tools: its change is measured by the endpoint, not by itself
      tools: workerTools(),
      // a change in progress at the deadline is still measured, as a run lets its workers finish
      timeoutMs: Math.max(60_000, deadline - Date.now()) + 15 * 60_000,
    })
    session = r.session ?? session
    n++
    const commit = commitAndPush(worktree, branch, `greedy change ${n}`)
    const m = await measure(commit, branch)
    const value = m.metrics[metric.key]
    const keep =
      m.ok && value !== undefined && (Number.isNaN(best.value) || better(value, best.value))
    history.push({ n, commit, ok: m.ok, metrics: m.metrics, kept: keep, at: Date.now() })
    if (keep) best = { commit, value: value! }
    else git(worktree, "reset", "--quiet", "--hard", best.commit)
    log(
      `change ${n} at ${commit.slice(0, 10)}: ${m.ok ? `${metric.key}=${value}` : "invalid"} -> ${keep ? "kept" : "reverted"}`
    )
    writeFileSync(
      join(dir, "summary.json"),
      JSON.stringify({ minutes, margin, metric: metric.key, best, changes: n, history }, null, 2)
    )
    prompt = `${m.ok ? `Measured: ${JSON.stringify(m.metrics)}.` : "Your change was invalid on the endpoint."} ${keep ? "Kept" : "Reverted: the code is back to the best version"}. Best so far: ${metric.key}=${best.value}.\nThe end of its log:\n${m.tail}\n\nMake your next change.`
  }
  log(`done: ${n} changes, best ${metric.key}=${best.value} at ${best.commit}`)
  // the best commit stays reachable on the remote for scoring
  git(worktree, "push", "--quiet", "--force", "origin", `${best.commit}:refs/heads/${branch}-best`)
}
