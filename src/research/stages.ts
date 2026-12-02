/**
 * An experiment as the jobs that make it up (docs/stages.md). To the queue a stage is a job that
 * comes after another (docs/jobs.md, "Stages"); what the stages of an experiment are is decided
 * here, from its endpoint:
 *
 * - an endpoint with a `score` is run, then judged: the run is a plain job that leaves a record,
 *   and the experiment itself is the scoring of that record, on compute, after it;
 * - an endpoint with a `gate` waits for the same commit to pass on the gate's endpoint, which is
 *   an experiment of its own (kind `gate`), with its own run and scoring.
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
  /** every endpoint of the config: a gate is one of them */
  endpoints: Endpoint[]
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

/** The jobs of an experiment, in the order they run. The last one is the experiment. */
export function experimentJobs(x: ExperimentSpec): StageJob[] {
  const gate = x.endpoint.gate ? x.endpoints.find((e) => e.type === x.endpoint.gate) : undefined
  const jobs: StageJob[] = []
  let after: string | undefined
  if (gate) {
    const id = x.newId()
    jobs.push(
      ...stages(x, gate, id, undefined, `gate: ${x.name}`.slice(0, 500), {
        kind: "gate",
        gate_for: x.id,
      })
    )
    after = id
  }
  jobs.push(...stages(x, x.endpoint, x.id, after, x.name, after ? { gate: after } : {}))
  return jobs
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
  if (!ep.score)
    return [
      {
        ...shared,
        ...experiment,
        id,
        on: unitOf(ep),
        ...(after ? { after } : {}),
        name,
        props: { ...props, git: git(x.commit) },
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
