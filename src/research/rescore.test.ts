import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { OnyxClient } from "../sdk"

import { researchConfig } from "./config"
import { git, measurementOf } from "./git"
import { rescore, rescoreJob } from "./rescore"
import { RunDir, type RunState } from "./state"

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

test("rescoreJob strips props.code and props.patch_sha256 so rescore never runs old CAS code", () => {
  const casExperiment = {
    ...experiment,
    git: undefined,
    patch_sha256: "a".repeat(64),
    code: {
      repo: cfg.remote,
      base_commit: "0ldba5e",
      patch_sha256: "a".repeat(64),
      patch_encoding: "gzip",
      ref: "main",
    },
  }
  const job = rescoreJob({ id: "exp-cas", name: "cas exp", props: casExperiment }, to, cfg, {}, [
    "m1",
  ])
  if (typeof job === "string") throw new Error(job)
  expect(job.props.code).toBeUndefined()
  expect(job.props.patch_sha256).toBeUndefined()
  expect(job.props.git).toEqual({ url: cfg.remote, commit: to.scorer, ref: to.branch })
  expect(job.props.scorer).toBe(to.scorer)
  expect(job.props.measurement).toBe(to.measurement)
})

test("rescore awaits ensureSite before requesting a client or submitting jobs", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-rescore-await-"))
  const remote = join(root, "remote.git")
  const src = join(root, "src")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  mkdirSync(join(src, "onyx", "endpoints"), { recursive: true })
  writeFileSync(join(src, "onyx", "endpoints", "judge.py"), "print('ok')\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "init")
  git(root, "clone", "--quiet", "--bare", src, remote)

  const repoRoot = join(root, "proj")
  mkdirSync(join(repoRoot, "onyx"), { recursive: true })
  const cfgPath = join(repoRoot, "onyx", "research.json")
  writeFileSync(
    cfgPath,
    JSON.stringify({
      name: "rescore-test",
      goal: "g",
      remote,
      baseBranch: "main",
      editable: ["a.py"],
      metrics: [{ key: "arm.rmse_m", better: "lower" }],
      endpoints: [
        { type: "bench.cpu", label: "l", guide: "g.md", run: "true", scorer: "python judge.py" },
      ],
    })
  )
  const run = new RunDir(join(repoRoot, ".onyx-research", "rescore-test"))
  run.write("state.json", {
    campaign: "c",
    supervisor: "s",
    base: { agent: "b", session: "x" },
    varop: { agent: "v", session: null, lastWake: 0, wakes: 0 },
    startedAt: 1,
    deadline: 2,
    workers: {},
    results: {},
    unseen: [],
  } satisfies RunState)
  run.close()

  const order: string[] = []
  const code = await rescore(cfgPath, {
    signIn: () => ({ url: "http://localhost:3000", token: "tok" }),
    ensureSite: async () => {
      await Bun.sleep(20)
      order.push("ensureSite:done")
      return { id: "site-1", slots: 2 }
    },
    sideClient: async () => {
      order.push("sideClient")
      return {} as OnyxClient
    },
  })
  expect(code).toBe(0)
  expect(order).toEqual(["ensureSite:done", "sideClient"])

  // Results already judged by this measurement can include private or
  // archived records. Reading any of them would block unrelated new work.
  const current = measurementOf(src, "HEAD", ["onyx/endpoints"])
  const existing = new RunDir(join(repoRoot, ".onyx-research", "rescore-test"))
  try {
    for (const id of ["protected", "rescored", "new", "failed"]) {
      existing.upsertResult({
        id,
        task: "worker",
        endpoint: "bench.cpu",
        commit: "base",
        status: "ended",
        outcome: id === "failed" ? "failed" : "succeeded",
        metrics: {},
        measurement: id === "rescored" || id === "failed" ? "older" : current,
        ...(id === "new" ? { unscored: true as const } : {}),
        logTail: id === "failed" ? "what it waited on failed" : "",
        endedAt: 1,
      })
    }
    existing.write("rescored.json", { rescored: [current] })
  } finally {
    existing.close()
  }
  const fetched: string[] = []
  const submitted: string[] = []
  const client = {
    newId: () => "score",
    getEntity: async (id: string) => {
      fetched.push(id)
      if (id !== "new") throw new Error("unexpected historical read: " + id)
      return { name: "kept record", props: { endpoint: "bench.cpu" } }
    },
    submitJobs: async (jobs: { props: { scores: string } }[]) => {
      submitted.push(...jobs.map((job) => job.props.scores))
    },
    jobsStatus: async (ids: string[]) => ({
      jobs: ids.map((id) => ({ id, status: "ended", outcome: "succeeded", metrics: { score: 7 } })),
    }),
  }
  for (let i = 0; i < 2; i++) {
    const exit = await rescore(cfgPath, {
      signIn: () => ({ url: "http://localhost:3000", token: "tok" }),
      ensureSite: async () => ({ id: "site-1", slots: 2 }),
      sideClient: async () => client as unknown as OnyxClient,
    })
    expect(exit).toBe(0)
  }
  expect(fetched).toEqual(["new"])
  expect(submitted).toEqual(["new"])

  // A failure in ensureSite must reject rescore instead of floating as an unhandled promise
  await expect(
    rescore(cfgPath, {
      signIn: () => ({ url: "http://localhost:3000", token: "tok" }),
      ensureSite: async () => {
        await Bun.sleep(5)
        throw new Error("site failed to boot")
      },
      sideClient: async () => {
        throw new Error("sideClient should never be called when ensureSite fails")
      },
    })
  ).rejects.toThrow("site failed to boot")
})
