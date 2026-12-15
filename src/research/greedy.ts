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
import { addWorktree, commitAndPushAsync, ensureClone, git, pushAsync, resolveCommit } from "./git"
import { exchangeRunKey, signIn, WORK_SCOPE } from "./platform"
import { preflight } from "./preflight"
import { ensureSiteFor, siteFolder } from "./site"
import { experimentJobs, scoringOf } from "./stages"
import { baseSession } from "./state"
import { runDirFor } from "./supervisor"

/** how long a measurement may wait in the site's queue, on top of its endpoint's time limit */
export const QUEUE_ALLOWANCE_S = 15 * 60
const POLL_MS = 2000
/** this many looks in a row that fail (the network, the app restarting) and the measurement fails */
const POLL_RETRIES = 8
const BACKOFF_MAX_MS = 30_000

type Job = { attempt: number; state: string; outcome: string | null }

/** A push here isn't a command in an agent's shell, so it can take longer than a worker's. */
const PUSH_LIMIT_MS = 5 * 60_000

/**
 * A measurement's job, looked up until it has ended: the job, or why it's given up. It has the
 * endpoint's time limit plus a wait in the queue (QUEUE_ALLOWANCE_S): one still queued or running
 * past that (a site that's down, a driver that ignores its limit) is cancelled, and fails. A look
 * that fails is tried again, further apart each time; POLL_RETRIES in a row give it up too.
 */
export async function waitForJob(
  onyx: Pick<OnyxClient, "getJob" | "cancelJobs">,
  id: string,
  timeLimitS: number,
  io: {
    sleep?: (ms: number) => Promise<unknown>
    now?: () => number
    log?: (m: string) => void
  } = {}
): Promise<{ job: Job } | { failed: string }> {
  const sleep = io.sleep ?? ((ms: number) => Bun.sleep(ms))
  const now = io.now ?? Date.now
  const until = now() + (timeLimitS + QUEUE_ALLOWANCE_S) * 1000
  const giveUp = async (why: string) => {
    const cancelled = await onyx.cancelJobs([id], why).then(
      () => "cancelled",
      (e: Error) => `its cancel failed too: ${e.message}`
    )
    return { failed: `${why} (${cancelled})` }
  }
  let errors = 0
  let state = "queued"
  for (;;) {
    await sleep(errors ? Math.min(POLL_MS * 2 ** errors, BACKOFF_MAX_MS) : POLL_MS)
    try {
      const job = (await onyx.getJob(id)) as Job
      errors = 0
      state = job.state
      if (job.state === "ended") return { job }
    } catch (e) {
      const why = (e as Error).message
      if (++errors > POLL_RETRIES)
        return giveUp(`the measurement couldn't be looked up ${errors} times in a row: ${why}`)
      io.log?.(`looking the measurement up: ${why}; trying again`)
    }
    if (now() > until)
      return giveUp(
        `the measurement was still ${state} after its time limit of ${timeLimitS} s and ${QUEUE_ALLOWANCE_S / 60} minutes for the queue: is the site running (onyx site status)?`
      )
  }
}

export async function runGreedy(cfgPath: string, argv: string[]) {
  const { values: o } = parseArgs({
    args: argv,
    options: { minutes: { type: "string" }, margin: { type: "string" } },
  })
  const cfg = loadConfig(cfgPath)
  preflight(cfg)
  const run = runDirFor(cfg)
  try {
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

    // this machine's site, only if the endpoint runs on it: another machine's needs none here
    await ensureSiteFor([ep], signIn, log)
    /**
     * A commit on the endpoint, as an experiment of this baseline's own run: queued, run by a site,
     * and looked up until it has ended. Its metrics and its log's end.
     */
    const measureOnce = async (commit: string, ref: string) => {
      // a key for each measurement: a long baseline outlives one
      const key = await exchangeRunKey(`${cfg.name} (greedy baseline)`, WORK_SCOPE)
      const onyx = new OnyxClient({ baseUrl: key.url, token: key.token })
      const id = onyx.newId()
      const jobs = experimentJobs({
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
      await onyx.submitJobs(jobs)
      // the experiment (its run), then its scoring when the endpoint has a scorer: a job of its
      // own after it, which carries the metrics (stages.ts)
      const scoring = scoringOf(jobs, id)
      const giveUp = async (why: string): Promise<never> => {
        const others = jobs.map((j) => j.id).filter((j) => j !== id)
        if (others.length) await onyx.cancelJobs(others, why).catch(() => undefined)
        throw new Error(why)
      }
      const ran = await waitForJob(onyx, id, ep.timeoutS, { log })
      if ("failed" in ran) return giveUp(ran.failed)
      let job = ran.job
      /** the job that says how it went: its scoring, once that ran */
      let last = id
      if (scoring && job.outcome === "succeeded") {
        const judged = await waitForJob(onyx, scoring, ep.timeoutS, { log })
        if ("failed" in judged) return giveUp(judged.failed)
        job = judged.job
        last = scoring
      }
      // its metrics are recorded a moment after its end is visible
      let metrics: Record<string, number> = {}
      for (let look = 0; look < 5 && !Object.keys(metrics).length; look++) {
        if (look) await Bun.sleep(2000)
        const item = (await onyx.getEntity(last)) as {
          metrics?: { property: string; value: number }[]
        }
        metrics = Object.fromEntries((item.metrics ?? []).map((m) => [m.property, m.value]))
        if (job.outcome !== "succeeded" || last === id) break
      }
      // its log, in the folder the site says holds the job's files (this machine's site): the
      // scoring's when it was scored, else the run's
      const { dir } = await onyx.jobFiles(last)
      const logPath = dir ? join(siteFolder(dir), "_onyx", "driver.log") : null
      const tail = logPath && existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-4000) : ""
      return { ok: job.outcome === "succeeded" && metric.key in metrics, metrics, tail }
    }
    /** A measurement that couldn't be made (the app or the site unreachable, its time up) is one that failed, with why: the baseline goes on. */
    const measure = (commit: string, ref: string) =>
      measureOnce(commit, ref).catch((e: Error) => {
        log(`measuring ${commit.slice(0, 10)}: ${e.message}`)
        return { ok: false, metrics: {} as Record<string, number>, tail: e.message }
      })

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
      const commit = await commitAndPushAsync(worktree, cfg.remote, branch, `greedy change ${n}`, {
        limitMs: PUSH_LIMIT_MS,
      })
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
    await pushAsync(worktree, cfg.remote, best.commit, `${branch}-best`, { limitMs: PUSH_LIMIT_MS })
  } finally {
    run.close()
  }
}
