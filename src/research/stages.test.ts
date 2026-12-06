import { expect, test } from "bun:test"

import { researchConfig } from "./config"
import { experimentJobs, gateScoring, scoringOf } from "./stages"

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

test("an endpoint without a scorer isn't scored: its experiment is its run alone, with no metrics", () => {
  for (const [ep, on] of [
    [{ type: "bench.cpu", run: "python bench.py" }, "onyx.compute"],
    [{ type: "arm.sim", site: true }, "arm.sim"],
    // its earlier name isn't read
    [{ type: "bench.cpu", run: "python bench.py", score: "python judge.py" }, "onyx.compute"],
  ] as const) {
    const [exp, ...rest] = jobsOf([ep], ep.type)
    expect(rest).toEqual([])
    // one job: the experiment, at the commit under test, as a run (which reports no metrics)
    expect(exp).toMatchObject({ id: "exp", type: "experiment", on })
    expect(exp!.after).toBeUndefined()
    expect(exp!.props).toMatchObject({ stage: "run", git: { commit: "c0ffee" } })
    expect(exp!.props.record).toBeUndefined()
    expect(exp!.links).toEqual([{ rel: "tests", dst: "hyp" }])
  }
})

test("an experiment is its run; its scoring is a job of its own after it, which names it and is linked to it", () => {
  const [exp, score, ...rest] = jobsOf(
    [{ type: "arm.sim", site: true, scorer: "python judge.py" }],
    "arm.sim"
  )
  expect(rest).toEqual([])
  // the experiment: on the driver's unit, at the commit under test, testing the hypothesis
  expect(exp).toMatchObject({ id: "exp", type: "experiment", on: "arm.sim", name: "raise kp" })
  expect(exp!.after).toBeUndefined()
  expect(exp!.props).toMatchObject({ stage: "run", git: { commit: "c0ffee" } })
  expect(exp!.props.record).toBeUndefined()
  expect(exp!.links).toEqual([{ rel: "tests", dst: "hyp" }])
  // its scoring: after it, on compute, from the commit the scorer is taken from
  expect(score).toMatchObject({
    id: "new-1",
    type: "job",
    on: "onyx.compute",
    after: "exp",
    name: "score: raise kp",
  })
  expect(score!.props).toMatchObject({
    stage: "score",
    scores: "exp",
    record: { job: "exp" },
    git_sha: "c0ffee",
    git: { commit: "ba5e", ref: "worker/1" },
  })
  // linked to what it scores, and to nothing the experiment is: it tests no hypothesis itself
  expect(score!.links).toEqual([{ rel: "used", dst: "exp", props: { role: "scoring" } }])
  expect(scoringOf([exp!, score!], "exp")).toBe("new-1")
  expect(scoringOf([exp!], "exp")).toBeNull()
})

test("a gate isn't the campaign's to set: an admin sets it, and the app applies it", () => {
  expect(() =>
    config([
      { type: "arm.sim", site: true, scorer: "python judge.py" },
      { type: "arm.real", site: true, scorer: "python judge.py", gate: "arm.sim" },
    ])
  ).toThrow("an admin sets it")
})

test("the run in front of a gated experiment is scored by the campaign's scorer for that endpoint, beside the experiment: it scores that run", () => {
  const cfg = config([
    { type: "arm.real", site: true, scorer: "python judge.py" },
    { type: "arm.sim", site: true, scorer: "python judge.py", timeoutS: 90 },
  ])
  const job = gateScoring(
    {
      id: "exp",
      endpoint: cfg.endpoints[0]!,
      remote: cfg.remote,
      commit: "c0ffee",
      branch: "worker/1",
      scorer: "ba5e",
      timeLimits: {},
      name: "raise kp",
      props: { kind: "measure", packet: "p.json" },
      newId: () => "sim-score",
    },
    cfg.endpoints[1]!,
    "gate-run"
  )
  // a plain job after the app's run on the gate's kind: nothing waits on it
  expect(job).toMatchObject({ id: "sim-score", type: "job", on: "onyx.compute", after: "gate-run" })
  expect(job.links).toEqual([{ rel: "used", dst: "gate-run", props: { role: "scoring" } }])
  expect(job.props).toMatchObject({
    stage: "score",
    endpoint: "arm.sim",
    scores: "gate-run",
    record: { job: "gate-run" },
    gate_for: "exp",
    time_limit_s: 90,
    packet: "p.json",
    // judged from the commit the experiment's own scorer is taken from, not the commit under test
    git: { commit: "ba5e" },
  })
})
