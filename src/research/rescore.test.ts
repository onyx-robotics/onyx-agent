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
const scored = {
  git_sha: "c0ffee",
  endpoint: "arm.sim",
  kind: "measure",
  stage: "score",
  run: "run-1",
  record: { job: "run-1" },
  scorer: "01d",
  measurement: "m1",
  git: { url: "x", commit: "01d", ref: "worker/1" },
}

test("a record is scored again by the measurement as it is now, as a new experiment of the same commit", () => {
  const job = rescoreJob(
    { id: "exp", name: "raise kp", props: scored, hypothesis: "hyp" },
    to,
    cfg,
    {}
  )
  expect(job).toMatchObject({ id: "new", type: "experiment", on: "onyx.compute", name: "raise kp" })
  if (typeof job === "string") throw new Error(job)
  expect(job.after).toBeUndefined() // its run is long over
  expect(job.props).toMatchObject({
    git_sha: "c0ffee",
    stage: "score",
    record: { job: "run-1" },
    scorer: "5c0re",
    measurement: "m2",
    rescores: "exp",
    git: { url: "git@example.com:a/b.git", commit: "5c0re", ref: "main" },
  })
  expect(job.links).toEqual([{ rel: "tests", dst: "hyp" }])
  // again, later: it's still another judging of the first
  const again = rescoreJob(
    { id: "new", name: "raise kp", props: job.props },
    { ...to, id: "newer", measurement: "m3" },
    cfg,
    {}
  )
  expect(typeof again !== "string" && again.props.rescores).toBe("exp")
})

test("an experiment that wasn't scored is scored from its own record, once its endpoint has a scorer", () => {
  const props = { git_sha: "c0ffee", endpoint: "arm.sim", stage: "run", measurement: "m2" }
  const job = rescoreJob({ id: "exp", name: "n", props }, to, cfg, {})
  expect(typeof job !== "string" && job.props).toMatchObject({
    stage: "score",
    run: "exp",
    record: { job: "exp" },
    rescores: "exp",
  })
  const bare = researchConfig.parse({
    ...cfg,
    endpoints: [{ type: "arm.sim", label: "l", guide: "g.md", site: true }],
  })
  expect(rescoreJob({ id: "exp", name: "n", props }, to, bare, {})).toContain("no scorer")
})

test("what can't be scored again says why", () => {
  const no = (props: Record<string, unknown>) =>
    rescoreJob({ id: "exp", name: "n", props }, to, cfg, {})
  expect(no({ endpoint: "bench.cpu", measurement: "m1" })).toContain("no record")
  expect(no({ ...scored, endpoint: "bench.gone" })).toContain("isn't in the config")
  expect(no({ ...scored, measurement: "m2" })).toContain("already judged")
})
