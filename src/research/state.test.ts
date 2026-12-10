import { expect, test } from "bun:test"

import { recordJobs, type ExperimentResult } from "./state"

const result = (over: Partial<ExperimentResult>): ExperimentResult => ({
  id: "e",
  task: "t",
  endpoint: "arm.sim",
  commit: "c0ffee",
  status: "succeeded",
  outcome: "succeeded",
  metrics: {},
  logTail: "",
  endedAt: 0,
  ...over,
})

test("the run's kept records are the experiments that left files, however they ended, oldest first, by job", () => {
  expect(
    recordJobs({
      late: result({ id: "job-late", files: ["result.json"], endedAt: 3000 }),
      // a failed one left a record too: what an analysis of failures reads
      failed: result({
        id: "job-failed",
        outcome: "failed",
        files: ["logs/stack.log"],
        endedAt: 2000,
      }),
      early: result({ id: "job-early", files: ["truth.csv", "result.json"], endedAt: 1000 }),
      // nothing was left (it never ran, or its files could not be had): not a record
      none: result({ id: "job-none", endedAt: 500 }),
      empty: result({ id: "job-empty", files: [], endedAt: 600 }),
    })
  ).toEqual(["job-early", "job-failed", "job-late"])
  // ended in the same instant: by id, so the list is the same each time it's made
  expect(
    recordJobs({
      b: result({ id: "job-b", files: ["f"], endedAt: 1 }),
      a: result({ id: "job-a", files: ["f"], endedAt: 1 }),
    })
  ).toEqual(["job-a", "job-b"])
})
