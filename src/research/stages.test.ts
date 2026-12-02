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

test("a run never judges itself: an endpoint without a scorer is refused, whoever runs it", () => {
  for (const ep of [
    { type: "bench.cpu", run: "python bench.py" },
    { type: "arm.sim", site: true },
    // its earlier name isn't read
    { type: "bench.cpu", run: "python bench.py", score: "python judge.py" },
  ])
    expect(() => config([ep])).toThrow("an endpoint needs a scorer")
})

test("an experiment is run, then judged: the experiment is the scoring of the run's record", () => {
  const [run, exp, ...rest] = jobsOf(
    [{ type: "arm.sim", site: true, scorer: "python judge.py" }],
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

test("a gate isn't the campaign's to set: it's declared with the drivers, and the app applies it", () => {
  expect(() =>
    config([
      { type: "arm.sim", site: true, scorer: "python judge.py" },
      { type: "arm.real", site: true, scorer: "python judge.py", gate: "arm.sim" },
    ])
  ).toThrow("declared with the drivers")
})
