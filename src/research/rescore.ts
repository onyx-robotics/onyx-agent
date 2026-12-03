/**
 * Scoring a run's kept records again (docs/stages.md): `onyx research rescore <config>`.
 *
 * An experiment is two jobs: its run, which leaves a record on the
 * site, and the scoring of that record (stages.ts). So when the measurement changes, the records
 * needn't be made again: each is scored by the measurement as it is now on the base branch, as a
 * new experiment of the same hypothesis and commit. What was measured before stays as it was,
 * with the measurement it had, and the new results compare with each other.
 */
import { OnyxClient } from "../sdk"
import { loadConfig, type LoadedConfig } from "./config"
import { ensureClone, measurementOf, resolveCommit } from "./git"
import { timeLimits } from "./limits"
import { exchangeRunKey, signIn, WORK_SCOPE } from "./platform"
import { COMPUTE, ensureSite } from "./site"
import { scored, type StageJob } from "./stages"
import type { ExperimentResult, RunState } from "./state"
import { runDirFor, slug } from "./supervisor"

/** An experiment as its record says: what a rescoring needs of it. */
export interface Scored {
  id: string
  name: string
  props: Record<string, unknown>
  /** the hypothesis it tests, when the run knows */
  hypothesis?: string
}

/**
 * The job that scores an experiment's record again, or why there's none: it wasn't scored from a
 * record (its endpoint judged itself), its endpoint has no scorer now, or it was already judged by
 * this measurement.
 */
export function rescoreJob(
  x: Scored,
  to: { id: string; scorer: string; measurement: string; branch: string },
  cfg: Pick<LoadedConfig, "endpoints" | "remote">,
  limits: Record<string, number>
): StageJob | string {
  // the job that left the record: its run, or itself when it wasn't scored (stages.ts)
  const unscored = x.props.stage === "run"
  const run = unscored ? x.id : x.props.run
  if (typeof run !== "string") return "it has no record: its endpoint judged itself"
  const ep = cfg.endpoints.find((e) => e.type === x.props.endpoint)
  if (!ep) return `${String(x.props.endpoint)} isn't in the config now`
  if (!scored(ep)) return `${ep.type} has no scorer`
  if (!unscored && x.props.measurement === to.measurement)
    return "already judged by this measurement"
  const { git: _, record: __, scorer: ___, rescores: ____, ...kept } = x.props
  return {
    id: to.id,
    type: "experiment",
    on: COMPUTE,
    name: x.name,
    props: {
      ...kept,
      stage: "score",
      run,
      record: { job: run },
      scorer: to.scorer,
      measurement: to.measurement,
      // the experiment this is another judging of, and of whichever it was one of before
      rescores: typeof x.props.rescores === "string" ? x.props.rescores : x.id,
      time_limit_s: limits[ep.type] ?? ep.timeoutS,
      git: { url: cfg.remote, commit: to.scorer, ref: to.branch },
    },
    ...(x.hypothesis ? { links: [{ rel: "tests", dst: x.hypothesis }] } : {}),
  }
}

const numbers = (m: Record<string, number>) =>
  Object.entries(m)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ") || "-"

export async function rescore(cfgPath: string): Promise<number> {
  const cfg = loadConfig(cfgPath)
  const run = runDirFor(cfg)
  const state = run.read<RunState>("state.json")
  if (!state) throw new Error("no run here yet: there's nothing to score again")
  // the measurement as the remote's base branch has it: what a site can fetch
  const repo = run.path("repo")
  ensureClone(cfg.remote, repo, cfg.baseBranch)
  const scorer = resolveCommit(repo, cfg.baseBranch)
  const measurement = measurementOf(repo, scorer, cfg.measurement)
  ensureSite(signIn(), (m) => console.error(m))
  const key = await exchangeRunKey(slug(cfg.name), WORK_SCOPE)
  const onyx = new OnyxClient({ baseUrl: key.url, token: key.token })
  const limits = timeLimits(run, cfg)

  const before = Object.values(state.results) as ExperimentResult[]
  const sent: { was: ExperimentResult; id: string }[] = []
  const jobs: StageJob[] = []
  for (const was of before) {
    // one that ended with its run has no record worth judging
    if (was.outcome !== "succeeded" && was.logTail.includes("what it waited on")) {
      console.log(`${was.id.slice(-8)}  skipped: its run didn't succeed`)
      continue
    }
    const item = (await onyx.getEntity(was.id)) as { name: string; props: Record<string, unknown> }
    const job = rescoreJob(
      {
        id: was.id,
        name: item.name,
        props: item.props ?? {},
        hypothesis: state.workers[was.task]?.hypothesis,
      },
      { id: onyx.newId(), scorer, measurement, branch: cfg.baseBranch },
      cfg,
      limits
    )
    if (typeof job === "string") console.log(`${was.id.slice(-8)}  skipped: ${job}`)
    else {
      jobs.push(job)
      sent.push({ was, id: job.id })
    }
  }
  if (!jobs.length) {
    console.log(`nothing to score again by measurement ${measurement}`)
    return 0
  }
  for (let i = 0; i < jobs.length; i += 200) await onyx.submitJobs(jobs.slice(i, i + 200))
  console.error(
    `scoring ${jobs.length} record(s) again by measurement ${measurement} (${cfg.baseBranch} at ${scorer.slice(0, 10)})`
  )
  let failed = 0
  for (const { was, id } of sent) {
    let job: {
      state: string
      outcome: string | null
      failure: string | null
      reason: string | null
    }
    do {
      await Bun.sleep(1000)
      job = (await onyx.getJob(id)) as typeof job
    } while (job.state !== "ended")
    // its metrics are recorded a moment after its end is visible
    let metrics: Record<string, number> = {}
    for (let look = 0; look < 5 && job.outcome === "succeeded"; look++) {
      const item = (await onyx.getEntity(id)) as { metrics?: { property: string; value: number }[] }
      metrics = Object.fromEntries((item.metrics ?? []).map((m) => [m.property, m.value]))
      if (Object.keys(metrics).length) break
      await Bun.sleep(1000)
    }
    if (job.outcome !== "succeeded") failed++
    console.log(
      `${was.id.slice(-8)} -> ${id.slice(-8)}  @${was.commit.slice(0, 10)}  ${numbers(was.metrics)}  ->  ${
        job.outcome === "succeeded"
          ? numbers(metrics)
          : `${job.outcome}: ${job.failure ?? ""} ${job.reason ?? ""}`.trim()
      }`
    )
  }
  return failed ? 1 : 0
}
