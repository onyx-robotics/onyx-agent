/**
 * Scoring a run's kept records again (docs/stages.md): `onyx research rescore <config>`.
 *
 * An experiment is its run, which leaves a record on the site; its scoring is a job of its own
 * that reads that record (stages.ts). So when the measurement changes, the records needn't be made
 * again, and no new experiment is: each experiment gets another scoring, by the measurement as it
 * is now on the base branch. The experiment's record then carries the new scores as its current
 * ones; every scoring keeps what it found, with the measurement it had.
 */
import { loadConfig, type LoadedConfig } from "./config"
import { ensureClone, measurementOf, resolveCommit } from "./git"
import { timeLimits } from "./limits"
import { sideClient, signIn } from "./platform"
import { COMPUTE, ensureSite } from "./site"
import { scored, scoringLink, type StageJob } from "./stages"
import type { ExperimentResult, RunState } from "./state"
import { runDirFor, slug } from "./supervisor"

/** An experiment as its record says: what a rescoring needs of it. */
export interface Scored {
  id: string
  name: string
  props: Record<string, unknown>
}

/**
 * The job that scores an experiment again, or why there's none: its endpoint isn't in the config
 * or has no scorer now, or it was already judged by this measurement.
 */
export function rescoreJob(
  x: Scored,
  to: { id: string; scorer: string; measurement: string; branch: string },
  cfg: Pick<LoadedConfig, "endpoints" | "remote">,
  limits: Record<string, number>,
  /** the measurements it has been judged by already */
  judgedBy: string[] = []
): StageJob | string {
  const ep = cfg.endpoints.find((e) => e.type === x.props.endpoint)
  if (!ep) return `${String(x.props.endpoint)} isn't in the config now`
  if (!scored(ep)) return `${ep.type} has no scorer`
  if (judgedBy.includes(to.measurement)) return "already judged by this measurement"
  // what the experiment says of itself, but for what was its run's alone — including any CAS `code`
  // patch so rescoring never silently runs old CAS code instead of the new scorer commit
  const {
    git: _,
    code: _code,
    patch_sha256: _patchSha,
    stage: __,
    driver: ___,
    attempt: ____,
    log_tail: _____,
    ...kept
  } = x.props
  return {
    id: to.id,
    type: "job",
    on: COMPUTE,
    name: `score: ${x.name}`.slice(0, 500),
    links: [scoringLink(x.id)],
    props: {
      ...kept,
      stage: "score",
      scores: x.id,
      record: { job: x.id },
      scorer: to.scorer,
      measurement: to.measurement,
      time_limit_s: limits[ep.type] ?? ep.timeoutS,
      git: { url: cfg.remote, commit: to.scorer, ref: to.branch },
    },
  }
}

const numbers = (m: Record<string, number>) =>
  Object.entries(m)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ") || "-"

export interface RescoreDeps {
  ensureSite?: typeof ensureSite
  signIn?: typeof signIn
  sideClient?: typeof sideClient
}

export async function rescore(cfgPath: string, deps: RescoreDeps = {}): Promise<number> {
  const cfg = loadConfig(cfgPath)
  const run = runDirFor(cfg)
  try {
    const state = run.read<RunState>("state.json")
    if (!state) throw new Error("no run here yet: there's nothing to score again")
    // the measurement as the remote's base branch has it: what a site can fetch
    const repo = run.path("repo")
    ensureClone(cfg.remote, repo, cfg.baseBranch)
    const scorer = resolveCommit(repo, cfg.baseBranch)
    const measurement = measurementOf(repo, scorer, cfg.measurement)
    await (deps.ensureSite ?? ensureSite)((deps.signIn ?? signIn)(), (m) => console.error(m))
    // a key of its own: the run's stays as it is, whether or not the run is going
    const onyx = await (deps.sideClient ?? sideClient)(slug(cfg.name), "rescore")
    const limits = timeLimits(run, cfg)

    const before = Object.values(state.results) as ExperimentResult[]
    // what each experiment was scored by again, in earlier rescorings of this run
    const rescored = run.read<Record<string, string[]>>("rescored.json") ?? {}
    const sent: { was: ExperimentResult; id: string }[] = []
    const jobs: StageJob[] = []
    for (const was of before) {
      // one that ended with its run has no record worth judging
      if (was.outcome !== "succeeded" && was.logTail.includes("what it waited on")) {
        console.log(`${was.id.slice(-8)}  skipped: its run didn't succeed`)
        continue
      }
      const item = (await onyx.getEntity(was.id)) as {
        name: string
        props: Record<string, unknown>
      }
      const job = rescoreJob(
        { id: was.id, name: item.name, props: item.props ?? {} },
        { id: onyx.newId(), scorer, measurement, branch: cfg.baseBranch },
        cfg,
        limits,
        // by the measurement its worker had, when it was scored then, and by any rescoring since
        [...(was.unscored ? [] : [was.measurement ?? ""]), ...(rescored[was.id] ?? [])]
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
      `scoring ${jobs.length} experiment(s) again by measurement ${measurement} (${cfg.baseBranch} at ${scorer.slice(0, 10)})`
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
        const item = (await onyx.getEntity(id)) as {
          metrics?: { property: string; value: number }[]
        }
        metrics = Object.fromEntries((item.metrics ?? []).map((m) => [m.property, m.value]))
        if (Object.keys(metrics).length) break
        await Bun.sleep(1000)
      }
      if (job.outcome !== "succeeded") failed++
      else
        run.update<Record<string, string[]>>("rescored.json", (of) => ({
          ...(of ?? {}),
          [was.id]: [...new Set([...((of ?? {})[was.id] ?? []), measurement])],
        }))
      console.log(
        `${was.id.slice(-8)} -> ${id.slice(-8)}  @${was.commit.slice(0, 10)}  ${numbers(was.metrics)}  ->  ${
          job.outcome === "succeeded"
            ? numbers(metrics)
            : `${job.outcome}: ${job.failure ?? ""} ${job.reason ?? ""}`.trim()
        }`
      )
    }
    return failed ? 1 : 0
  } finally {
    run.close()
  }
}
