/**
 * A sample record, and its scorer checked on the site (docs/stages.md): `onyx research sample`
 * and `onyx research score`.
 *
 * Whoever writes an endpoint's `scorer` command has to know exactly what a run leaves: its files,
 * their columns and units. The surest way is to have one. `sample` runs the endpoint's run stage
 * once, on the base branch as the remote has it, and keeps what it left in the run's folder. The
 * scorer is then written against those files by running it directly (`ONYX_RECORD=<that folder>`),
 * which takes seconds and commits nothing. `score` is the check that follows: the committed and
 * pushed scorer, run on the site as an experiment's scoring is, on the sample's record.
 *
 * Both work with whichever site runs the endpoint, on this machine or another: the record is read
 * from this disk when its site is here and downloaded from the site's file server when it isn't,
 * and the scoring runs on the site that holds the record. This machine needs a site of its own
 * only for an endpoint with a `run` command, which runs on its compute.
 */
import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { parseArgs } from "node:util"

import { OnyxClient, recordFiles } from "../sdk"
import { loadConfig, type LoadedConfig } from "./config"
import { ensureClone, resolveCommit } from "./git"
import { timeLimits } from "./limits"
import { sideClient, signIn } from "./platform"
import { COMPUTE, ensureSite, siteFolder } from "./site"
import { recordsProps, scoringLink } from "./stages"
import { recordJobs, type RunState } from "./state"
import { downloadFiles, runDirFor, runDirPathFor, runFacts, slug } from "./supervisor"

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

const sampleDir = (cfg: LoadedConfig, ep: Endpoint) => join(runDirPathFor(cfg), "samples", ep.type)
/** which job a sample is: kept beside its folder, since a site that serves no files leaves none */
const sampleJob = (cfg: LoadedConfig, ep: Endpoint) =>
  join(runDirPathFor(cfg), "samples", `${ep.type}.json`)

type Listed = Awaited<ReturnType<OnyxClient["jobFiles"]>>

/** A job's file list, once the app has recorded where its files are (a moment after it ends). */
async function filesOf(onyx: OnyxClient, id: string): Promise<Listed> {
  let listed = await onyx.jobFiles(id)
  for (let i = 0; i < 20 && listed.site === null; i++) {
    await Bun.sleep(500)
    listed = await onyx.jobFiles(id)
  }
  return listed
}

/** A job's files into dir: copied when its site's folder is on this disk, downloaded when not. */
async function fetchInto(
  onyx: OnyxClient,
  id: string,
  listed: Listed,
  dir: string
): Promise<string[]> {
  mkdirSync(dir, { recursive: true })
  const here = listed.dir === null ? null : siteFolder(listed.dir)
  if (here !== null && existsSync(here))
    try {
      cpSync(here, dir, { recursive: true })
      return filesIn(dir)
    } catch {
      // there, but not this user's to read (a site run by another user): download it instead
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
    }
  return downloadFiles(recordFiles(onyx, id, listed), dir, (path, why) =>
    console.error(`couldn't download ${path}: ${why}`)
  )
}

/** Until a job has ended; says once, when it's still waiting for a unit, what it waits for. */
async function ended(onyx: OnyxClient, id: string, waitingFor: string) {
  type Job = {
    state: string
    outcome: string | null
    failure: string | null
    reason: string | null
  }
  let job: Job
  for (let i = 0; ; i++) {
    await Bun.sleep(1000)
    job = (await onyx.getJob(id)) as Job
    if (job.state === "ended") return job
    if (i === 30 && job.state === "queued") console.error(`still waiting in line: ${waitingFor}`)
  }
}

const filesIn = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => relative(dir, join(d.parentPath, d.name)))
    .sort()

export interface SampleDeps {
  ensureSite?: typeof ensureSite
  signIn?: typeof signIn
  sideClient?: typeof sideClient
}

/** One run of an endpoint, kept as its sample record: the folder it's in. */
export async function sample(
  cfgPath: string,
  argv: string[],
  deps: SampleDeps = {}
): Promise<number> {
  const { values: o } = parseArgs({
    args: argv,
    options: { endpoint: { type: "string" }, packet: { type: "string" } },
  })
  const cfg = loadConfig(cfgPath)
  const ep = endpointOf(cfg, o.endpoint)
  const run = runDirFor(cfg)
  try {
    // the base branch as the remote has it: what a site can fetch
    const repo = run.path("repo")
    ensureClone(cfg.remote, repo, cfg.baseBranch)
    const commit = resolveCommit(repo, cfg.baseBranch)
    // an endpoint with a run command runs on this machine's own site; a site's, wherever its site is
    if (!ep.site)
      await (deps.ensureSite ?? ensureSite)((deps.signIn ?? signIn)(), (m) => console.error(m))
    // a key of its own: the run's stays as it is, whether or not the run is going
    const onyx = await (deps.sideClient ?? sideClient)(slug(cfg.name), "sample")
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
          // an endpoint that reads the run's records is given them as an experiment is (stages.ts):
          // what the run has kept so far, none before its first run
          ...(ep.records
            ? recordsProps(recordJobs(run.read<RunState>("state.json")?.results ?? {}))
            : {}),
          git: { url: cfg.remote, commit, ref: cfg.baseBranch },
        },
      },
    ])
    console.error(
      `running ${ep.type} once at ${cfg.baseBranch} (${commit.slice(0, 10)}), job ${id}: waiting for it to end`
    )
    const job = await ended(
      onyx,
      id,
      `no ${ep.site ? ep.type : COMPUTE} unit has taken it. Is a site that runs ${ep.type} up (onyx units)?`
    )
    const listed = await filesOf(onyx, id)
    const dir = sampleDir(cfg, ep)
    rmSync(dir, { recursive: true, force: true })
    const got = await fetchInto(onyx, id, listed, dir)
    // which job the sample is: what `score` scores, on the site that holds it
    const jobMetaPath = sampleJob(cfg, ep)
    mkdirSync(dirname(jobMetaPath), { recursive: true })
    writeFileSync(jobMetaPath, JSON.stringify({ job: id, site: listed.site?.name ?? null }))
    if (job.outcome !== "succeeded")
      console.error(`it ended ${job.outcome}: ${job.failure ?? ""} ${job.reason ?? ""}`.trim())
    const ran = runFacts(join(dir, "_onyx", "run.json"), true)
    console.log(`${dir}${listed.site ? `  (from ${listed.site.name})` : ""}`)
    for (const f of got) console.log(`  ${f}`)
    if (ran)
      console.log(
        `about the run: ${[ran.durationS !== null ? `${ran.durationS} s` : "", ...Object.entries(ran.numbers).map(([k, v]) => `${k}=${v}`)].filter(Boolean).join(", ")}`
      )
    return job.outcome === "succeeded" ? 0 : 1
  } finally {
    run.close()
  }
}

/**
 * What a program printed, from a line of a job's log as its site keeps it: each line there is
 * `[LEVEL]  [time] [source]: text` (the site runner's `format_line`). A line that isn't one is
 * itself, so a program's plain output reads the same.
 */
const logText = (line: string) => line.replace(/^\[[A-Z]+\]\s+(?:\[[^\]]*\]\s+)?\[[^\]]*\]:\s*/, "")

/** The metrics on a scorer's last `METRICS {json}` line, and which of the config's are missing. */
export function scored(output: string, declared: string[]) {
  const line = output
    .split("\n")
    .map(logText)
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

const SITE_LOG = join("_onyx", "driver.log")

/** What of the working tree the site won't see: it fetches the base branch from the remote. */
function unpushed(root: string, commit: string): string {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim()
    } catch {
      return ""
    }
  }
  const said: string[] = []
  if (git("status", "--porcelain")) said.push("changes that aren't committed")
  const head = git("rev-parse", "HEAD")
  if (head && head !== commit) said.push(`HEAD (${head.slice(0, 10)}) isn't that commit`)
  return said.join(", and ")
}

/**
 * An endpoint's scorer, checked the way a run will use it: as a scoring job on the site, from the
 * base branch as the remote has it, on the sample's record. What it printed and what it reports.
 */
export async function score(cfgPath: string, argv: string[]): Promise<number> {
  const { values: o } = parseArgs({
    args: argv,
    options: { endpoint: { type: "string" }, packet: { type: "string" } },
  })
  const cfg = loadConfig(cfgPath)
  const ep = endpointOf(cfg, o.endpoint)
  if (!ep.scorer.trim())
    throw new Error(
      `${ep.type} has no scorer yet: name its command as "scorer" in ${cfgPath}, then commit and push`
    )
  let sampled: string | null = null
  try {
    const said = JSON.parse(readFileSync(sampleJob(cfg, ep), "utf8")) as { job?: unknown }
    if (typeof said.job === "string") sampled = said.job
  } catch {
    /* no sample yet */
  }
  if (!sampled)
    throw new Error(
      `no sample record for ${ep.type}: onyx research sample ${cfgPath} --endpoint ${ep.type} makes one`
    )
  const run = runDirFor(cfg)
  try {
    const repo = run.path("repo")
    ensureClone(cfg.remote, repo, cfg.baseBranch)
    const commit = resolveCommit(repo, cfg.baseBranch)
    const behind = unpushed(cfg.root, commit)
    // a key of its own: the run's stays as it is, whether or not the run is going
    const onyx = await sideClient(slug(cfg.name), "sample")
    const id = onyx.newId()
    await onyx.submitJobs([
      {
        id,
        type: "job",
        on: COMPUTE,
        name: `scorer check: ${ep.type}`,
        links: [scoringLink(sampled)],
        props: {
          // a scoring, as an experiment's is (stages.ts), of the sample's record
          stage: "score",
          sample: true,
          endpoint: ep.type,
          packet: o.packet ?? null,
          scores: sampled,
          record: { job: sampled },
          scorer: commit,
          git_sha: commit,
          branch: cfg.baseBranch,
          time_limit_s: timeLimits(run, cfg)[ep.type] ?? ep.timeoutS,
          git: { url: cfg.remote, commit, ref: cfg.baseBranch },
        },
      },
    ])
    console.error(
      `scoring the sample record of ${ep.type} on the site that holds it, with the scorer at ${cfg.baseBranch} (${commit.slice(0, 10)}), job ${id}: waiting for it to end`
    )
    if (behind)
      console.error(
        `note: this checks the scorer as the remote's ${cfg.baseBranch} has it. Here there are ${behind}: commit and push to check those`
      )
    const job = await ended(
      onyx,
      id,
      `a scoring runs on the site that holds the record, on its compute. Does that site offer ${COMPUTE} ([site] slots in its site file)?`
    )
    const listed = await filesOf(onyx, id)
    const out = mkdtempSync(join(tmpdir(), "onyx-score-"))
    await fetchInto(onyx, id, listed, out)
    const log = existsSync(join(out, SITE_LOG)) ? readFileSync(join(out, SITE_LOG), "utf8") : ""
    process.stdout.write(log)
    if (job.outcome !== "succeeded") {
      console.error(
        `the scoring ${job.outcome ?? "ended"} on the site (${job.failure ?? "failed"}: ${job.reason ?? "no reason given"}): an experiment it judged would have failed`
      )
      return 1
    }
    const got = scored(
      log,
      cfg.metrics.map((m) => m.key)
    )
    if (got.undeclared.length)
      console.error(`not in the config's metrics, so not kept: ${got.undeclared.join(", ")}`)
    if (got.missing.length) console.error(`declared but not reported: ${got.missing.join(", ")}`)
    console.log(`scored on the site: ${JSON.stringify(got.metrics)}`)
    return Object.keys(got.metrics).length ? 0 : 1
  } finally {
    run.close()
  }
}
