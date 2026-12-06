import { expect, test } from "bun:test"

import { researchConfig } from "./config"
import { rescoreJob } from "./rescore"

const cfg = researchConfig.parse({
  name: "n",
  goal: "g",
  remote: "git@example.com:a/b.git",
  editable: ["a.py"],
  metrics: [{ key: "arm.rmse_m", better: "lower" }],
  endpoints: [
    { type: "arm.sim", label: "l", guide: "g.md", site: true, scorer: "python judge.py" },
    {
      type: "bench.cpu",
      label: "l",
      guide: "g.md",
      run: "python bench.py",
      scorer: "python judge.py",
    },
  ],
})
const to = { id: "new", scorer: "5c0re", measurement: "m2", branch: "main" }
// an experiment's record: its run's props, as it was submitted and as its site ended it
const experiment = {
  git_sha: "c0ffee",
  endpoint: "arm.sim",
  kind: "measure",
  stage: "run",
  measurement: "m1",
  driver: { duration_s: 3 },
  attempt: 1,
  git: { url: "x", commit: "c0ffee", ref: "worker/1" },
}

test("an experiment is scored again by the measurement as it is now: another scoring of it, not another experiment", () => {
  const job = rescoreJob({ id: "exp", name: "raise kp", props: experiment }, to, cfg, {}, ["m1"])
  expect(job).toMatchObject({
    id: "new",
    type: "job",
    on: "onyx.compute",
    name: "score: raise kp",
  })
  if (typeof job === "string") throw new Error(job)
  expect(job.after).toBeUndefined() // its run is long over
  expect(job.props).toMatchObject({
    git_sha: "c0ffee",
    stage: "score",
    scores: "exp",
    record: { job: "exp" },
    scorer: "5c0re",
    measurement: "m2",
    git: { url: "git@example.com:a/b.git", commit: "5c0re", ref: "main" },
  })
  // what was the run's alone isn't the scoring's
  expect(job.props.driver).toBeUndefined()
  expect(job.props.attempt).toBeUndefined()
  // linked to the experiment it scores; it tests no hypothesis itself
  expect(job.links).toEqual([{ rel: "used", dst: "exp", props: { role: "scoring" } }])
})

test("an experiment that wasn't scored is scored once its endpoint has a scorer", () => {
  const job = rescoreJob({ id: "exp", name: "n", props: experiment }, to, cfg, {})
  expect(typeof job !== "string" && job.props).toMatchObject({
    stage: "score",
    scores: "exp",
    record: { job: "exp" },
  })
  const bare = researchConfig.parse({
    ...cfg,
    endpoints: [{ type: "arm.sim", label: "l", guide: "g.md", site: true }],
  })
  expect(rescoreJob({ id: "exp", name: "n", props: experiment }, to, bare, {})).toContain(
    "no scorer"
  )
})

test("what can't be scored again says why", () => {
  const no = (props: Record<string, unknown>, judgedBy: string[] = []) =>
    rescoreJob({ id: "exp", name: "n", props }, to, cfg, {}, judgedBy)
  expect(no({ ...experiment, endpoint: "bench.gone" })).toContain("isn't in the config")
  // by the measurement its worker had, or by a rescoring since
  expect(no(experiment, ["m1", "m2"])).toContain("already judged")
})
