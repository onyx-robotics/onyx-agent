import { expect, test } from "bun:test"

import { researchConfig } from "./config"
import { experimentJobs, gateScoring, RECORDS_MAX, scoringOf } from "./stages"

const config = (endpoints: Record<string, unknown>[]) =>
  researchConfig.parse({
    name: "n",
    goal: "g",
    remote: "git@example.com:a/b.git",
    editable: ["a.py"],
    metrics: [{ key: "arm.rmse_m", better: "lower" }],
    endpoints: endpoints.map((e) => ({ label: "l", guide: "g.md", ...e })),
  })

function jobsOf(endpoints: Record<string, unknown>[], type: string, records?: string[]) {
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
    records,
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

test("an endpoint that reads the run's records is sent which there are, by job; no other endpoint, and no scoring, is", () => {
  const kept = ["job-1", "job-2"]
  // it says so in its config: its run names them, for the site that runs it to find
  const [reads, score] = jobsOf(
    [{ type: "bench.analysis", run: "sh analyse.sh", scorer: "python judge.py", records: true }],
    "bench.analysis",
    kept
  )
  expect(reads!.props.records).toEqual(kept)
  expect("records_left_out" in reads!.props).toBe(false)
  // its scoring reads the one record it scores
  expect(score!.props.records).toBeUndefined()
  expect(score!.props.record).toEqual({ job: "exp" })
  // a site's endpoint may read them too: a reference means the same on any machine
  const [onSite] = jobsOf([{ type: "arm.replay", site: true, records: true }], "arm.replay", kept)
  expect(onSite!.props.records).toEqual(kept)
  // one that doesn't say so is sent none, whatever the run has kept: nothing is fetched for it
  const [plain] = jobsOf([{ type: "arm.sim", site: true }], "arm.sim", kept)
  expect("records" in plain!.props).toBe(false)
  // a run with nothing kept yet: an empty list, not a missing one
  const [first] = jobsOf(
    [{ type: "bench.analysis", run: "sh analyse.sh", records: true }],
    "bench.analysis"
  )
  expect(first!.props.records).toEqual([])
})

test("more records than a job's props hold: the newest are named, and how many older ones are not is said", () => {
  const kept = Array.from({ length: RECORDS_MAX + 7 }, (_, i) => `job-${i}`)
  const [reads] = jobsOf(
    [{ type: "bench.analysis", run: "sh analyse.sh", records: true }],
    "bench.analysis",
    kept
  )
  const named = reads!.props.records as string[]
  expect(named).toHaveLength(RECORDS_MAX)
  expect(named[0]).toBe("job-7")
  expect(named.at(-1)).toBe(`job-${RECORDS_MAX + 6}`)
  expect(reads!.props.records_left_out).toBe(7)
  // ids as the app makes them, with the rest of an experiment's props: within what a job may carry
  const ids = kept.map((_, i) => `01a25caf-e35b-7004-a6a1-${String(i).padStart(12, "0")}`)
  const [real] = jobsOf(
    [{ type: "bench.analysis", run: "sh analyse.sh", records: true }],
    "bench.analysis",
    ids
  )
  expect(JSON.stringify(real!.props).length).toBeLessThan(16 * 1024 - 2048)
})

test("CAS code patch replaces git branch reference on run jobs and on measurement-hypothesis scorings", () => {
  const cfg = config([{ type: "arm.sim", site: true, scorer: "python judge.py" }])
  const code = {
    repo: cfg.remote,
    base_commit: "ba5eba5e",
    patch_sha256: "f".repeat(64),
    patch_encoding: "gzip" as const,
    ref: "main",
  }
  // Normal experiment: run uses CAS code patch, scoring fetches baseCommit on main
  const [runJob, scoreJob] = experimentJobs({
    id: "exp-1",
    endpoint: cfg.endpoints[0]!,
    remote: cfg.remote,
    commit: "c0ffee12",
    branch: "research/run/w1",
    code,
    scorer: "ba5eba5e",
    timeLimits: {},
    name: "test cas",
    props: { kind: "measure" },
    newId: () => "score-1",
  })
  expect(runJob!.props.code).toEqual(code)
  expect(runJob!.props.git).toBeUndefined()
  expect(scoreJob!.props.code).toBeUndefined()
  expect(scoreJob!.props.git).toEqual({ url: cfg.remote, commit: "ba5eba5e", ref: "main" })

  // Measurement hypothesis (`scorer === commit`): scoring ALSO gets the CAS code patch!
  const [, measScore] = experimentJobs({
    id: "exp-2",
    endpoint: cfg.endpoints[0]!,
    remote: cfg.remote,
    commit: "c0ffee12",
    branch: "research/run/w1",
    code,
    scorer: "c0ffee12",
    timeLimits: {},
    name: "test meas cas",
    props: { kind: "measure" },
    newId: () => "score-2",
  })
  expect(measScore!.props.code).toEqual(code)
  expect(measScore!.props.git).toBeUndefined()
})
