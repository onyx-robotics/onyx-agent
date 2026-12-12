/**
 * An experiment as the jobs that make it up (docs/stages.md). To the queue a stage is a job that
 * comes after another (docs/jobs.md, "Stages"); what the stages of an experiment are is decided
 * here, from its endpoint:
 *
 * - an experiment is its run: the job on the endpoint's unit that leaves a record. It tests the
 *   hypothesis, and it's what everything reads as the experiment. A run never judges itself;
 * - its scoring is a job of its own after it, on compute: the endpoint's `scorer` on that record.
 *   It says what it scores (`scores`, docs/jobs.md, "Scoring") and is linked to it (`used`), so
 *   what it reports is on the experiment's record as well as its own. An experiment can be scored
 *   any number of times, each by its own scorer (rescore.ts);
 * - on an endpoint with no scorer, the experiment has no scoring: it leaves a record and has no
 *   metrics. Information, which can be scored later;
 * - a gate isn't made here: where the run's kind of unit is gated, the app puts the run behind
 *   a run of the same commit on the gate's kind when it's submitted (docs/jobs.md, "Gates"), and
 *   says so in its answer. That run is scored like any other on its endpoint, when the campaign
 *   has that endpoint (`gateScoring`): what it measured there comes back with the experiment.
 */
import type { ResearchConfig } from "./config"
import type { CodePatchRef } from "./git"
import { COMPUTE } from "./site"

type Endpoint = ResearchConfig["endpoints"][number]

export interface StageJob {
  id: string
  type: string
  on: string
  after?: string
  priority?: number
  name: string
  summary?: string
  props: Record<string, unknown>
  links?: { rel: string; dst: string; props?: Record<string, unknown> }[]
  createdBy?: string
}

/**
 * How a scoring is linked to what it scores: it used that job's record, as its scoring (what the
 * app lists under an experiment as its scorings).
 */
export const scoringLink = (of: string) => ({ rel: "used", dst: of, props: { role: "scoring" } })

export interface ExperimentSpec {
  /** the experiment's id: its run's */
  id: string
  endpoint: Endpoint
  remote: string
  /** the commit under test, and a branch it's on (for remotes that refuse fetching by sha) */
  commit: string
  branch: string
  /**
   * optional content-addressed code patch (ARCHITECTURE.md §3.3): when present, the run job
   * carries `props.code` instead of pushing a permanent branch to the git remote
   */
  code?: CodePatchRef
  /** the commit a scorer is taken from: never one that could carry the experiment's own change */
  scorer: string
  /** optional CAS code patch for the scorer (used when stacked on a local measurement commit) */
  scorerCode?: CodePatchRef
  /** remote branch ref from which `scorer` is reachable (defaults to `code.ref ?? branch`) */
  scorerRef?: string
  /** the time limit of an experiment on each endpoint, in seconds, by type */
  timeLimits: Record<string, number>
  name: string
  summary?: string
  /** what every stage's props carry: the packet, the kind, the measurement, the base commit */
  props: Record<string, unknown>
  /**
   * the run's kept records, oldest first, by job (state.ts recordJobs): sent with the run of an
   * endpoint that reads them (`records` in its config) and with no other. The site that runs it
   * finds each before it starts
   */
  records?: string[]
  priority?: number
  links?: { rel: string; dst: string }[]
  createdBy?: string
  newId: () => string
}

/** where an endpoint's experiment runs: a site's unit of its own type, else this machine's compute */
const unitOf = (ep: Endpoint) => (ep.site ? ep.type : COMPUTE)

/** Whether an endpoint's experiments are scored: it names a scorer. */
export const scored = (ep: Endpoint) => ep.scorer.trim() !== ""

/**
 * How many records one experiment can name. A job's props are small (the app's JOB_PROPS_MAX,
 * 16 KiB) and a job id is 39 bytes of them, so a few hundred fit beside the rest.
 */
export const RECORDS_MAX = 300

/**
 * The records an experiment reads, as its props name them: the newest RECORDS_MAX when the run
 * has kept more, with how many older ones were left out said beside them, so whatever reads the
 * list knows it isn't the whole run's and never takes it for that.
 */
export function recordsProps(jobs: string[]) {
  const left = Math.max(0, jobs.length - RECORDS_MAX)
  return { records: jobs.slice(left), ...(left ? { records_left_out: left } : {}) }
}

/** The jobs of an experiment, in the order they run: the experiment (its run), then its scoring. */
export function experimentJobs(x: ExperimentSpec): StageJob[] {
  const ep = x.endpoint
  const experiment: StageJob = {
    ...shared(x),
    id: x.id,
    type: "experiment",
    on: unitOf(ep),
    name: x.name,
    summary: x.summary,
    links: x.links,
    props: {
      ...propsOn(x, ep),
      stage: "run",
      ...(ep.records ? recordsProps(x.records ?? []) : {}),
      // CAS code patch when storage is enabled, otherwise git branch/commit fetch
      ...(x.code ? { code: x.code } : { git: { url: x.remote, commit: x.commit, ref: x.branch } }),
    },
  }
  return scored(ep) ? [experiment, scoringJob(x, ep, x.id, x.name)] : [experiment]
}

/** The scoring of an experiment, when it has one: the job of `experimentJobs` that isn't it. */
export const scoringOf = (jobs: StageJob[], experiment: string) =>
  jobs.find((j) => j.props.scores === experiment)?.id ?? null

const shared = (x: ExperimentSpec) => ({
  priority: x.priority,
  ...(x.createdBy ? { createdBy: x.createdBy } : {}),
})

/** what every job of an experiment on an endpoint says: the commit, the endpoint, its time limit */
const propsOn = (x: ExperimentSpec, ep: Endpoint) => ({
  ...x.props,
  git_sha: x.commit,
  branch: x.branch,
  endpoint: ep.type,
  time_limit_s: x.timeLimits[ep.type] ?? ep.timeoutS,
})

/**
 * The scoring of a run's record by an endpoint's scorer: a job on compute after the run, which
 * names the run as what it scores and reads its record. Its metrics are the run's.
 */
function scoringJob(
  x: ExperimentSpec,
  ep: Endpoint,
  run: string,
  name: string,
  more: Record<string, unknown> = {}
): StageJob {
  return {
    ...shared(x),
    id: x.newId(),
    type: "job",
    on: COMPUTE,
    after: run,
    name: `score: ${name}`.slice(0, 500),
    links: [scoringLink(run)],
    props: {
      ...propsOn(x, ep),
      ...more,
      stage: "score",
      scores: run,
      record: { job: run },
      scorer: x.scorer,
      // a scorer is taken from a remote-reachable commit or CAS patch, never an unpushed local
      // commit (except a measurement hypothesis whose own patch edited the scorer)
      ...(x.code && x.scorer === x.commit
        ? { code: x.code }
        : x.scorerCode
          ? { code: x.scorerCode }
          : {
              git: {
                url: x.remote,
                commit: x.scorer,
                ref: x.scorerRef ?? x.code?.ref ?? x.branch,
              },
            }),
    },
  }
}

/**
 * The scoring of the run the app put in front of a gated experiment: the same commit, on the
 * gate's kind of unit, judged by the campaign's own scorer for that endpoint. It scores that run,
 * not the experiment: the experiment doesn't wait on it, and passes or fails without it.
 */
export function gateScoring(x: ExperimentSpec, on: Endpoint, gateRun: string): StageJob {
  return scoringJob(x, on, gateRun, `in ${on.type} first: ${x.name}`, { gate_for: x.id })
}
