import { expect, test } from "bun:test"

import { researchConfig } from "./config"
import { experimentJobs } from "./stages"

const config = (endpoints: Record<string, unknown>[]) =>
  researchConfig.parse({
    name: "n",
    goal: "g",
    remote: "git@example.com:a/b.git",
    editable: ["a.py"],
    metrics: [{ key: "arm.rmse_m", better: "lower" }],
    endpoints: endpoints.map((e) => ({ label: "l", guide: "g.md", ...e })),
  })

function jobsOf(endpoints: Record<string, unknown>[], type: string) {
  const cfg = config(endpoints)
  let n = 0
  return experimentJobs({
    id: "exp",
    endpoint: cfg.endpoints.find((e) => e.type === type)!,
    endpoints: cfg.endpoints,
    remote: cfg.remote,
    commit: "c0ffee",
    branch: "worker/1",
    scorer: "ba5e",
    timeLimits: {},
    name: "raise kp",
    props: { kind: "measure", packet: null },
    links: [{ rel: "tests", dst: "hyp" }],
    newId: () => `new-${++n}`,
  })
}

test("an endpoint that judges itself is one job, the experiment, as before", () => {
  const [only, ...rest] = jobsOf([{ type: "bench.cpu", driver: "python bench.py" }], "bench.cpu")
  expect(rest).toEqual([])
  expect(only).toMatchObject({ id: "exp", type: "experiment", on: "onyx.compute" })
  expect(only!.after).toBeUndefined()
  expect(only!.props.git).toEqual({
    url: "git@example.com:a/b.git",
    commit: "c0ffee",
    ref: "worker/1",
  })
})

test("an endpoint with a scorer is run, then judged: the experiment is the scoring of the run's record", () => {
  const [run, exp, ...rest] = jobsOf(
    [{ type: "arm.sim", site: true, score: "python judge.py" }],
    "arm.sim"
  )
  expect(rest).toEqual([])
  // the run: a plain job on the driver's unit, at the commit under test, linked to nothing
  expect(run).toMatchObject({ id: "new-1", type: "job", on: "arm.sim" })
  expect(run!.links).toBeUndefined()
  expect(run!.props).toMatchObject({ stage: "run", experiment: "exp", git: { commit: "c0ffee" } })
  // the experiment: after it, on compute, from the commit the scorer is taken from
  expect(exp).toMatchObject({ id: "exp", type: "experiment", on: "onyx.compute", after: "new-1" })
  expect(exp!.props).toMatchObject({
    stage: "score",
    run: "new-1",
    record: { job: "new-1" },
    git_sha: "c0ffee",
    git: { commit: "ba5e", ref: "worker/1" },
  })
  expect(exp!.links).toEqual([{ rel: "tests", dst: "hyp" }])
})

test("a gated endpoint's run waits for the same commit to pass its gate, an experiment of its own", () => {
  const jobs = jobsOf(
    [
      { type: "arm.sim", run: "sh sim.sh", score: "python judge.py --at-least 0.9" },
      { type: "arm.real", site: true, score: "python judge.py", gate: "arm.sim" },
    ],
    "arm.real"
  )
  expect(jobs.map((j) => [j.id, j.on, j.after, j.props.endpoint, j.props.stage ?? null])).toEqual([
    ["new-2", "onyx.compute", undefined, "arm.sim", "run"],
    ["new-1", "onyx.compute", "new-2", "arm.sim", "score"],
    ["new-3", "arm.real", "new-1", "arm.real", "run"],
    ["exp", "onyx.compute", "new-3", "arm.real", "score"],
  ])
  expect(jobs[1]!.props).toMatchObject({ kind: "gate", gate_for: "exp" })
  expect(jobs[3]!.props).toMatchObject({ kind: "measure", gate: "new-1" })
})

test("a gate is another endpoint of the config, with no gate of its own", () => {
  const sim = { type: "arm.sim", run: "sh sim.sh" }
  for (const endpoints of [
    [sim, { type: "arm.real", site: true, gate: "arm.bench" }],
    [sim, { type: "arm.real", site: true, gate: "arm.real" }],
    [
      { ...sim, gate: "arm.real" },
      { type: "arm.real", site: true, gate: "arm.sim" },
    ],
  ])
    expect(() => config(endpoints)).toThrow()
})
