/**
 * A sample record, and a scorer tried on it (docs/stages.md): `onyx research sample` and
 * `onyx research score`.
 *
 * Whoever writes an endpoint's `scorer` command has to know exactly what a run leaves: its files,
 * their columns and units. The surest way is to have one. `sample` runs the endpoint's run stage
 * once, on the base branch as the remote has it, and keeps what it left in the run's folder;
 * `score` runs the endpoint's scorer from the working tree on that record (or any other), so a
 * scorer is written and tried in seconds, before anything is committed.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"

import { OnyxClient } from "../sdk"
import { loadConfig, type LoadedConfig } from "./config"
import { ensureClone, resolveCommit } from "./git"
import { timeLimits } from "./limits"
import { exchangeRunKey, signIn, WORK_SCOPE } from "./platform"
import { COMPUTE, ensureSite } from "./site"
import { runDirFor, runFacts, slug } from "./supervisor"

type Endpoint = LoadedConfig["endpoints"][number]

/** The endpoint asked for; with none named, the config's only one. */
function endpointOf(cfg: LoadedConfig, type: string | undefined): Endpoint {
  const ep = type
    ? cfg.endpoints.find((e) => e.type === type)
    : cfg.endpoints.length === 1
      ? cfg.endpoints[0]
      : undefined
  if (!ep) throw new Error(`--endpoint: one of ${cfg.endpoints.map((e) => e.type).join(", ")}`)
  return ep
}

const sampleDir = (cfg: LoadedConfig, ep: Endpoint) => runDirFor(cfg).path("samples", ep.type)

const filesIn = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => relative(dir, join(d.parentPath, d.name)))
    .sort()

/** One run of an endpoint, kept as its sample record: the folder it's in. */
export async function sample(cfgPath: string, argv: string[]): Promise<number> {
  const { values: o } = parseArgs({
    args: argv,
    options: { endpoint: { type: "string" }, packet: { type: "string" } },
  })
  const cfg = loadConfig(cfgPath)
  const ep = endpointOf(cfg, o.endpoint)
  const run = runDirFor(cfg)
  // the base branch as the remote has it: what a site can fetch
  const repo = run.path("repo")
  ensureClone(cfg.remote, repo, cfg.baseBranch)
  const commit = resolveCommit(repo, cfg.baseBranch)
  const site = ensureSite(signIn(), (m) => console.error(m))
  const key = await exchangeRunKey(slug(cfg.name), WORK_SCOPE)
  const onyx = new OnyxClient({ baseUrl: key.url, token: key.token })
  const id = onyx.newId()
  await onyx.submitJobs([
    {
      id,
      type: "job",
      on: ep.site ? ep.type : COMPUTE,
      name: `sample record: ${ep.type}`,
      props: {
        // the run alone, as an experiment's is (stages.ts): it leaves a record and is judged later
        stage: "run",
        sample: true,
        endpoint: ep.type,
        packet: o.packet ?? null,
        git_sha: commit,
        branch: cfg.baseBranch,
        time_limit_s: timeLimits(run, cfg)[ep.type] ?? ep.timeoutS,
        git: { url: cfg.remote, commit, ref: cfg.baseBranch },
      },
    },
  ])
  console.error(
    `running ${ep.type} once at ${cfg.baseBranch} (${commit.slice(0, 10)}), job ${id}: waiting for it to end`
  )
  let job: { state: string; outcome: string | null; failure: string | null; reason: string | null }
  do {
    await Bun.sleep(1000)
    job = (await onyx.getJob(id)) as typeof job
  } while (job.state !== "ended")
  // the end can be visible a moment before the app has recorded where its files are: look again
  let listed = await onyx.jobFiles(id)
  for (let i = 0; i < 20 && listed.site === null; i++) {
    await Bun.sleep(500)
    listed = await onyx.jobFiles(id)
  }
  if (listed.dir === null || listed.site === null || listed.site.id !== site.id) {
    console.error(
      `it ended ${job.outcome}, on ${listed.site?.name ?? "a site"}: its files are on that machine, not this one (${listed.files.length} of them). Copy them here and name the folder with onyx research score --record`
    )
    return 1
  }
  const dir = sampleDir(cfg, ep)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  cpSync(listed.dir, dir, { recursive: true })
  if (job.outcome !== "succeeded")
    console.error(`it ended ${job.outcome}: ${job.failure ?? ""} ${job.reason ?? ""}`.trim())
  const ran = runFacts(join(dir, "_onyx", "run.json"), true)
  console.log(dir)
  for (const f of filesIn(dir)) console.log(`  ${f}`)
  if (ran)
    console.log(
      `about the run: ${[ran.durationS !== null ? `${ran.durationS} s` : "", ...Object.entries(ran.numbers).map(([k, v]) => `${k}=${v}`)].filter(Boolean).join(", ")}`
    )
  return job.outcome === "succeeded" ? 0 : 1
}

/** The metrics on a scorer's last `METRICS {json}` line, and which of the config's are missing. */
export function scored(output: string, declared: string[]) {
  const line = output
    .split("\n")
    .filter((l) => l.startsWith("METRICS "))
    .at(-1)
  let metrics: Record<string, number> = {}
  try {
    const said: unknown = line ? JSON.parse(line.slice("METRICS ".length)) : {}
    if (said && typeof said === "object")
      metrics = Object.fromEntries(
        Object.entries(said).filter(
          (e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])
        )
      )
  } catch {
    /* not JSON: no metrics */
  }
  return {
    said: line !== undefined,
    metrics: Object.fromEntries(Object.entries(metrics).filter(([k]) => declared.includes(k))),
    undeclared: Object.keys(metrics).filter((k) => !declared.includes(k)),
    missing: declared.filter((k) => !(k in metrics)),
  }
}

/** An endpoint's scorer, from the working tree, on a record: what it prints and what it reports. */
export function score(cfgPath: string, argv: string[]): number {
  const { values: o } = parseArgs({
    args: argv,
    options: {
      endpoint: { type: "string" },
      record: { type: "string" },
      packet: { type: "string" },
    },
  })
  const cfg = loadConfig(cfgPath)
  const ep = endpointOf(cfg, o.endpoint)
  const record = resolve(o.record ?? sampleDir(cfg, ep))
  if (!existsSync(record))
    throw new Error(
      `no record at ${record}: onyx research sample ${cfgPath} --endpoint ${ep.type} makes one`
    )
  const out = mkdtempSync(join(tmpdir(), "onyx-score-"))
  const p = Bun.spawnSync(
    ["sh", "-c", `${ep.scorer} "$@"`, "score", ...(o.packet ? [o.packet] : [])],
    {
      cwd: cfg.root,
      env: { ...process.env, ONYX_RECORD: record, ONYX_OUT: out, PYTHONUNBUFFERED: "1" },
      stdout: "pipe",
      stderr: "pipe",
    }
  )
  const output = p.stdout.toString() + p.stderr.toString()
  process.stdout.write(output)
  if (p.exitCode !== 0) {
    console.error(
      `the scorer failed (exit ${p.exitCode}): an experiment it judged would have failed`
    )
    return 1
  }
  const got = scored(
    p.stdout.toString(),
    cfg.metrics.map((m) => m.key)
  )
  if (!got.said) {
    console.error("the scorer printed no METRICS line: an experiment it judged would have failed")
    return 1
  }
  if (got.undeclared.length)
    console.error(`not in the config's metrics, so not kept: ${got.undeclared.join(", ")}`)
  if (got.missing.length) console.error(`declared but not reported: ${got.missing.join(", ")}`)
  return Object.keys(got.metrics).length ? 0 : 1
}
