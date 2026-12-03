/**
 * An experiment as the jobs that make it up (docs/stages.md). To the queue a stage is a job that
 * comes after another (docs/jobs.md, "Stages"); what the stages of an experiment are is decided
 * here, from its endpoint:
 *
 * - an experiment is run, then judged: the run is a plain job that leaves a record, and the
 *   experiment itself is the scoring of that record by its endpoint's `scorer`, on compute,
 *   after it. A run never judges itself;
 * - on an endpoint with no scorer, the experiment is its run alone: it leaves a record and has no
 *   metrics. Information, which can be scored later (rescore.ts);
 * - a gate isn't made here: where the run's kind of unit is gated, the app puts the run behind
 *   a run of the same commit on the gate's kind when it's submitted (docs/jobs.md, "Gates"), and
 *   says so in its answer. That run is scored like any other on its endpoint, when the campaign
 *   has that endpoint (`gateScoring`): what it measured there comes back with the experiment.
 *
 * Whatever the stages, the experiment's id is the id of the job that carries its metrics, so
 * everything that reads an experiment reads that one.
 */
import type { ResearchConfig } from "./config"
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
  links?: { rel: string; dst: string }[]
  createdBy?: string
}

export interface ExperimentSpec {
  /** the experiment's id: its last stage's */
  id: string
  endpoint: Endpoint
  remote: string
  /** the commit under test, and a branch it's on (for remotes that refuse fetching by sha) */
  commit: string
  branch: string
  /** the commit a scorer is taken from: never one that could carry the experiment's own change */
  scorer: string
  /** the time limit of an experiment on each endpoint, in seconds, by type */
  timeLimits: Record<string, number>
  name: string
  summary?: string
  /** what every stage's props carry: the packet, the kind, the measurement, the base commit */
  props: Record<string, unknown>
  priority?: number
  links?: { rel: string; dst: string }[]
  createdBy?: string
  newId: () => string
}

/** where an endpoint's experiment runs: a site's unit of its own type, else this machine's compute */
const unitOf = (ep: Endpoint) => (ep.site ? ep.type : COMPUTE)

/** Whether an endpoint's experiments are scored: it names a scorer. */
export const scored = (ep: Endpoint) => ep.scorer.trim() !== ""

/** The jobs of an experiment, in the order they run. The last one is the experiment. */
export function experimentJobs(x: ExperimentSpec): StageJob[] {
  return stages(x, x.endpoint, x.id, undefined, x.name, {})
}

function stages(
  x: ExperimentSpec,
  ep: Endpoint,
  id: string,
  after: string | undefined,
  name: string,
  more: Record<string, unknown>
): StageJob[] {
  const shared = {
    priority: x.priority,
    ...(x.createdBy ? { createdBy: x.createdBy } : {}),
  }
  const props = {
    ...x.props,
    git_sha: x.commit,
    branch: x.branch,
    endpoint: ep.type,
    time_limit_s: x.timeLimits[ep.type] ?? ep.timeoutS,
    ...more,
  }
  // what a site fetches; the ref for remotes that refuse fetching by sha
  const git = (commit: string) => ({ url: x.remote, commit, ref: x.branch })
  const experiment = { type: "experiment", summary: x.summary, links: x.links }
  // no scorer: the experiment is the run itself, with a record and no metrics
  if (!scored(ep))
    return [
      {
        ...shared,
        ...experiment,
        id,
        on: unitOf(ep),
        ...(after ? { after } : {}),
        name,
        props: { ...props, stage: "run", git: git(x.commit) },
      },
    ]
  const run = x.newId()
  return [
    {
      ...shared,
      id: run,
      type: "job",
      on: unitOf(ep),
      ...(after ? { after } : {}),
      name: `run: ${name}`.slice(0, 500),
      props: { ...props, stage: "run", experiment: id, git: git(x.commit) },
    },
    {
      ...shared,
      ...experiment,
      id,
      on: COMPUTE,
      after: run,
      name,
      props: {
        ...props,
        stage: "score",
        run,
        record: { job: run },
        scorer: x.scorer,
        git: git(x.scorer),
      },
    },
  ]
}

/**
 * The scoring of the run the app put in front of a gated experiment: the same commit, on the
 * gate's kind of unit, judged by the campaign's own scorer for that endpoint. A job beside the
 * experiment, not a stage of it: the experiment doesn't wait on it, and passes or fails without it.
 */
export function gateScoring(x: ExperimentSpec, on: Endpoint, gateRun: string): StageJob {
  return {
    priority: x.priority,
    ...(x.createdBy ? { createdBy: x.createdBy } : {}),
    id: x.newId(),
    type: "job",
    on: COMPUTE,
    after: gateRun,
    name: `in ${on.type} first: ${x.name}`.slice(0, 500),
    props: {
      ...x.props,
      git_sha: x.commit,
      branch: x.branch,
      endpoint: on.type,
      time_limit_s: x.timeLimits[on.type] ?? on.timeoutS,
      stage: "score",
      gate_for: x.id,
      run: gateRun,
      record: { job: gateRun },
      scorer: x.scorer,
      git: { url: x.remote, commit: x.scorer, ref: x.branch },
    },
  }
}
