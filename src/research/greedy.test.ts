/** The greedy baseline's measurements (greedy.ts): each has a deadline, and a look that fails is tried again. */
import { expect, test } from "bun:test"

import { QUEUE_ALLOWANCE_S, waitForJob } from "./greedy"

/** A clock that only sleeping moves, and a platform whose looks answer in turn (the last one for good). */
function fake(looks: (() => unknown)[]) {
  let at = 0
  let n = 0
  const cancelled: { ids: string[]; reason?: string }[] = []
  return {
    cancelled,
    slept: () => at,
    io: {
      now: () => at,
      sleep: async (ms: number) => void (at += ms),
    },
    onyx: {
      getJob: async () => looks[Math.min(n++, looks.length - 1)]!() as Record<string, unknown>,
      cancelJobs: async (ids: string[], reason?: string) => {
        cancelled.push({ ids, reason })
        return { jobs: ids.map((id) => ({ id, state: "ended" })) }
      },
    },
  }
}
const running = () => ({ attempt: 1, state: "running", outcome: null })
const ended = () => ({ attempt: 1, state: "ended", outcome: "succeeded" })
const down = () => {
  throw new Error("fetch failed")
}

test("a measurement still out past its time limit and the queue's allowance is cancelled, and fails with why", async () => {
  const f = fake([running])
  const r = await waitForJob(f.onyx, "job-1", 60, f.io)
  expect(r).toEqual({ failed: expect.stringMatching(/still running after its time limit of 60 s/) })
  expect(f.cancelled.map((c) => c.ids)).toEqual([["job-1"]])
  // not before its time: the limit and the allowance, and a look or so
  expect(f.slept()).toBeGreaterThan((60 + QUEUE_ALLOWANCE_S) * 1000)
  expect(f.slept()).toBeLessThan((60 + QUEUE_ALLOWANCE_S + 10) * 1000)
})

test("a look that fails is tried again: the measurement survives the app being away a moment", async () => {
  const f = fake([running, down, down, running, ended])
  const said: string[] = []
  const r = await waitForJob(f.onyx, "job-1", 60, { ...f.io, log: (m) => said.push(m) })
  expect(r).toEqual({ job: ended() })
  expect(f.cancelled).toEqual([])
  expect(said).toHaveLength(2)
})

test("looks that keep failing give the measurement up, well before its deadline", async () => {
  const f = fake([down])
  const r = await waitForJob(f.onyx, "job-1", 3600, f.io)
  expect(r).toEqual({ failed: expect.stringMatching(/couldn't be looked up.*fetch failed/) })
  expect(f.cancelled).toHaveLength(1)
  expect(f.slept()).toBeLessThan(10 * 60_000)
})
