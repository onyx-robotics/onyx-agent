/**
 * The supervisor (docs/research.md, "The queue"): plain code on the user's machine. It sets a
 * run up (the base agent studies the repository), then is a runner (docs/jobs.md) offering worker
 * slots, which runs a worker's turn for each worker_task it's given. It runs no experiment: those
 * run on a site, this machine's own (site.ts: started here, for the endpoints with a driver
 * command) or another machine's, and their results are read from the platform. Between turns it
 * wakes the var-op, and puts a worker whose experiments have ended back in the queue.
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createHash } from "node:crypto"
import { availableParallelism, hostname } from "node:os"
import { dirname, join, normalize, relative } from "node:path"

import {
  JOB_PRIORITY_MAX,
  type BatchJobStatus,
  type JobFiles,
  type RunnerAssignment,
} from "../generated/contracts/contracts"
import { OnyxApiError, type OnyxClient, recordFiles } from "../sdk"

import { type AgentResult, readOnlyTools, runAgent, workerTools } from "./agents"
import {
  loadConfig,
  type LoadedConfig,
  modelFor,
  type ResearchConfig,
  vocabularyOf,
} from "./config"
import { ensureCloneAsync, resolveCommitAsync, resolveRemoteBaseAsync, WorktreePool } from "./git"
import { limitsText, setTimeLimit, timeLimits } from "./limits"
import {
  agentItem,
  cachedClient,
  cachedRunnerClient,
  client,
  invalidateClientCache,
  RENEW_EVERY_MS,
  renewRunKey,
  signIn,
  upsert,
} from "./platform"
import {
  allocateTrackBudgets,
  buildCampaignFrontierDigest,
  buildTrackFrontierDigest,
  isTrackEligible,
  summarizeTracksForAllocation,
  type TrackBudgetAllocation,
} from "./planner"
import { preflight } from "./preflight"
import { basePrompt, gateText, varopPrompt, workerPrompt } from "./prompts"
import {
  baseSession,
  type Board,
  type ExperimentResult,
  type HeldJob,
  RunDir,
  type RunState,
  type TrackRecord,
  type TurnNote,
  type WorkerState,
  type WorkerAdmission,
} from "./state"
import { selfCommand, shellQuote } from "./self"
import {
  COMPUTE,
  ensureSite,
  ensureSiteFor,
  needsOwnSite,
  siteFolder,
  siteSlotsNow,
  siteWatch,
} from "./site"
import {
  completedTrials,
  activeFamily,
  advanceFamily,
  familyRoom,
  finishFamily,
  getFamily,
} from "./family"
import { relatedText } from "./tools"

export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
const short = (id: string) => id.slice(-8)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function extractSpaceId(entity: unknown): string | undefined {
  if (!entity || typeof entity !== "object") return undefined
  const e = entity as { spaceId?: unknown; space?: { id?: unknown } }
  if (typeof e.spaceId === "string" && e.spaceId) return e.spaceId
  if (typeof e.space?.id === "string" && e.space.id) return e.space.id
  return undefined
}

/**
 * After the deadline, what's running gets this long to finish. Turns have no time limit of their
 * own: a turn still running when this is up is cut short, as a stop cuts it.
 */
const GRACE_MS = 15 * 60_000
/** on a stop, the turns it cuts short get this long to wind up before the last sync */
const SETTLE_MS = 20_000
/** the var-op is woken at least this often while the run proposes */
const VAROP_TICK_MS = 10 * 60_000
/** workers' mid-turn notes wake the var-op at most this often: they're batched */
const VAROP_NOTES_MS = 3 * 60_000
/**
 * How much of the var-op's journal each wake shows it. Each wake is a fresh fork of the base agent
 * (a resumed session's context grew with every wake), so the journal and the
 * board are its memory from one wake to the next.
 */
const JOURNAL_LINES = 40
/** an endpoint's experiments in flight, in multiples of what it runs at once, at which it has a backlog */
export const EXPERIMENT_BACKLOG = 2
/** how often this machine's site is asked whether it's still there (a status read) */
const SITE_CHECK_MS = 90_000
const LOG_TAIL = 6_000
/** how often a site's experiments are looked up, and how many looks an end gets for its metrics */
const SITE_POLL_MS = 3_000
const SITE_METRIC_LOOKS = 5
/**
 * how long an experiment that has ended waits for the scoring of its gate run, which is beside it
 * and can still be in line: twice that scoring's time limit, and at least this. A worker is told
 * of an experiment once every job of it has ended; past this, it's told that one hadn't
 */
const SIM_SCORING_WAIT_MS = 10 * 60_000
/** a site's experiment's files are downloaded for its worker up to these sizes (bytes) */
const SITE_FILE_MAX = 20 * 1024 * 1024
const SITE_FILES_MAX = 100 * 1024 * 1024
/** the log a site's driver keeps beside a job's own files */
const SITE_LOG = "_onyx/driver.log"
/** how a run went, as the site says in its record */
const RUN_FILE = "_onyx/run.json"
/** how much of a worker's end-of-turn message the var-op is shown */
const TURN_NOTE_MAX = 2_000
/** how many related insights from the graph a resumed worker is shown */
const RELATED_ON_RESUME = 6
/** a worker's next turn goes ahead of every new hypothesis (theirs are the var-op's, far lower) */
const TURN_PRIORITY = JOB_PRIORITY_MAX

/**
 * How many experiments an endpoint really runs at once: one this machine's site runs (a `driver`
 * command) no more than the site has slots, whatever capacity it declares; another machine's, what
 * it declares.
 */
export const effectiveCapacity = (ep: { site: boolean; capacity: number }, siteSlots: number) =>
  ep.site ? ep.capacity : Math.max(1, Math.min(ep.capacity, siteSlots))

/**
 * Backpressure, endpoint by endpoint: one has a backlog once its experiments in flight (queued or
 * running) number EXPERIMENT_BACKLOG times what it runs at once. Worker slots are held back only
 * while every endpoint has one (`holding`): a worker can still use an endpoint with room, so a
 * line at a slow simulator doesn't idle the workers a quick analysis endpoint could serve. `why`
 * says each endpoint's line, for the log.
 */
export function backpressure(
  endpoints: { type: string; site: boolean; capacity: number }[],
  inFlight: Record<string, number>,
  siteSlots: number
): { holding: boolean; why: string } {
  const lines = endpoints.map((e) => {
    const n = inFlight[e.type] ?? 0
    const at = effectiveCapacity(e, siteSlots)
    return { full: n >= EXPERIMENT_BACKLOG * at, say: `${e.type} ${n} in flight for ${at} at once` }
  })
  return { holding: lines.every((l) => l.full), why: lines.map((l) => l.say).join(", ") }
}

/** Pure path to a run's directory (never opens SQLite or creates files). */
export function runDirPathFor(cfg: Pick<LoadedConfig, "root" | "name">): string {
  return join(cfg.root, ".onyx-research", slug(cfg.name))
}

export function runDirFor(cfg: LoadedConfig) {
  return new RunDir(runDirPathFor(cfg))
}

function agentEnv(
  run: RunDir,
  cfg: LoadedConfig,
  agent: string,
  task?: string
): Record<string, string> {
  return {
    ONYX_RESEARCH_RUN: run.dir,
    ONYX_RESEARCH_CONFIG: cfg.path,
    ONYX_AGENT: agent,
    ...(task ? { ONYX_TASK: task } : {}),
    PATH: `${run.path("bin")}:${process.env.PATH}`,
  }
}

/**
 * Agents call `onyx research …` from their shells: the `onyx` first on their PATH runs this same
 * onyx, and only its research commands, so what they do is by the run's key. Written whenever a
 * supervisor starts, so it follows the onyx that runs it.
 */
export function writeShim(run: RunDir, self = selfCommand()) {
  const bin = run.path("bin", "onyx")
  const refuse = `echo "in a research run, onyx runs only onyx research <command> (onyx research help)" >&2; exit 2`
  writeFileSync(
    bin,
    `#!/bin/sh\n[ "$1" = research ] || { ${refuse}; }\nexec ${self.map(shellQuote).join(" ")} "$@"\n`
  )
  chmodSync(bin, 0o755)
}

// ---------------------------------------------------------------- setup

/** The gates on this config's endpoints, as the app has them now (none if it can't say). */
async function gatesOf(onyx: OnyxClient, cfg: ResearchConfig) {
  const { gates } = await onyx.listGates().catch(() => ({ gates: [] }))
  return gates.filter((g) => cfg.endpoints.some((e) => e.type === g.type))
}

/** The config's endpoint types and metrics, in the org's registry (what's there stays as it is). */
async function declareVocabulary(onyx: OnyxClient, cfg: ResearchConfig, log: (m: string) => void) {
  const mine = vocabularyOf(cfg)
  // and compute, which every experiment's scoring runs on: a site that offers it (its slots) is
  // refused by an org that doesn't have the type, and only a personal site's making declares it
  const { added } = await onyx.extendRegistry({
    ...mine,
    types: [
      ...mine.types,
      {
        key: COMPUTE,
        kind: "asset" as const,
        parent: "research_endpoint",
        label: "Compute",
        description:
          "Compute for research experiments: a slot on a computer. It runs an experiment's endpoint, and its scoring, the way the experiment's commit says, in its onyx/research.json.",
      },
    ],
  })
  if (added.length) log(`added to the org's registry: ${added.join(", ")}`)
  return added
}

/** Only the config's types and metrics, in the org: what a site's check needs before setup. */
export async function declare(cfgPath: string) {
  const cfg = loadConfig(cfgPath)
  const run = runDirFor(cfg)
  try {
    await renewRunKey(run.dir, slug(cfg.name))
    if (!(await declareVocabulary(client(run.dir), cfg, console.log)).length)
      console.log("the org has them all")
  } finally {
    run.close()
  }
}

export async function setup(cfgPath: string) {
  const cfg = loadConfig(cfgPath)
  preflight(cfg)
  const run = runDirFor(cfg)
  try {
    // the run's key, for everything it does (docs/auth.md, "Run keys"): its jobs are its own
    await renewRunKey(run.dir, slug(cfg.name))
    const onyx = client(run.dir)
    await declareVocabulary(onyx, cfg, console.log)
    const repo = run.path("repo")
    await ensureCloneAsync(cfg.remote, repo, cfg.baseBranch)
    writeShim(run)

    const me = await onyx.me()
    const campaign = await upsert(onyx, `run:${slug(cfg.name)}`, {
      type: "campaign",
      name: cfg.name,
      summary: cfg.goal.slice(0, 4000),
      status: "active",
    })
    const campaignSpaceId = extractSpaceId(await onyx.getEntity(campaign).catch(() => null))
    const base = await upsert(
      onyx,
      `agent:${slug(cfg.name)}:base`,
      agentItem(cfg.name, "base agent", "base", cfg, "base")
    )
    const varop = await upsert(
      onyx,
      `agent:${slug(cfg.name)}:varop`,
      agentItem(cfg.name, "variational operator", "var_op", cfg, "varop")
    )
    const prior = run.read<RunState>("state.json")
    const spaceId = campaignSpaceId ?? prior?.spaceId
    const state: RunState = prior
      ? { ...prior, ...(spaceId ? { spaceId } : {}) }
      : {
          campaign,
          ...(spaceId ? { spaceId } : {}),
          supervisor: me.actor?.id ?? "",
          base: { agent: base, session: null },
          varop: { agent: varop, session: null, lastWake: 0, wakes: 0 },
          startedAt: 0,
          deadline: 0,
          workers: {},
          results: {},
          unseen: [],
        }
    run.write("state.json", state)
    const link = plotLink(run)
    if (link) console.log(`its plot: ${link}`)

    console.log(
      `base agent (${cfg.agent}, ${modelFor(cfg, "base") ?? "its default model"}) is studying ${cfg.root} ...`
    )
    const r = await runAgent({
      agent: cfg.agent,
      prompt: basePrompt(cfg, await gatesOf(onyx, cfg)),
      model: modelFor(cfg, "base"),
      cwd: repo,
      env: agentEnv(run, cfg, base),
      log: run.path("logs", "base.log"),
      // it reads: the quick evaluation (once) and recording aspects are all it can run
      tools: readOnlyTools(["onyx research aspect *"]),
    })
    if (!r.ok || !r.session) throw new Error(`the base agent failed: ${r.text.slice(0, 1000)}`)
    state.base.session = r.session
    state.base.cli = cfg.agent
    run.write("state.json", state)
    writeFileSync(run.path("base-summary.md"), r.text)
    console.log(
      `${r.text}\n\nbase session ${r.session}. Start the run: onyx research run ${cfgPath}`
    )
  } finally {
    run.close()
  }
}

// ---------------------------------------------------------------- the run

export class Supervisor {
  private state: RunState
  private cachedOnyx: OnyxClient | null = null
  private cachedRunnerOnyx: OnyxClient | null = null
  /** the SDK with the run's current key (pooled per run, invalidated on renewal) */
  private get onyx(): OnyxClient {
    if (this.opts.onyx) return this.opts.onyx
    return (this.cachedOnyx ??= cachedClient(this.run.dir, slug(this.cfg.name)))
  }
  /**
   * the SDK with the run's runner key, which claims the run's jobs and reports their ends: kept
   * where the run's agents can't read it, and the only key of the run's that can
   */
  private get runnerOnyx(): OnyxClient {
    if (this.opts.onyx) return this.opts.onyx
    return (this.cachedRunnerOnyx ??= cachedRunnerClient(this.run.dir, slug(this.cfg.name)))
  }
  private readonly repo: string
  private readonly worktrees: WorktreePool
  private readonly journal = new Map<string, HeldJob>()
  private outbox: Record<string, unknown>[] = []
  private readonly running = new Map<string, number>()
  private readonly workReady = new Wake()
  private readonly resultsReady = new Wake()
  private readonly statusDue = new Wake()
  private lastActivity = 0

  private experimentsAdded() {
    this.lastActivity = performance.now()
    this.statusDue.signal()
  }
  private varopBusy = false
  /** tracks currently running an independent per-track planning wake */
  private readonly planningTracks = new Set<string>()
  private readonly trackLastWake = new Map<string, number>()
  private trackAllocations: TrackBudgetAllocation[] = []
  private lastBudgetAt = 0
  /** flips to false if talking to an older server that returns 404 for POST /api/v1/jobs/status */
  private batchStatusSupported = true
  /** cached `time_limit_s` per in-flight scoring job so batch polling never hardcodes `limitS: 0` */
  private readonly scoringLimits = new Map<string, number>()
  private stopping = false
  /** aborted on a stop: cuts every agent's turn short, so a stop doesn't wait on them */
  private readonly halt = new AbortController()
  /** what's under way (turns, experiments, var-op wakes): a stop lets it settle before its last sync */
  private readonly inflight = new Set<Promise<unknown>>()
  /** the queue's new hypotheses were cancelled at the deadline: slots now only take later turns */
  private queueClosed = false
  private readonly instance = `research-${hostname()}`
  /** how many experiments this machine's site runs at a time, for the endpoints with a driver command (0: none) */
  private siteSlots = 0
  /** this machine's site, as the app knows it: its experiments' files are on this disk */
  private siteId: string | null = null
  /** worker slots are held back, every endpoint having a backlog: said once when it starts and ends */
  private holding = false
  private admission?: WorkerAdmission

  constructor(
    private readonly cfg: LoadedConfig,
    private readonly run: RunDir,
    /**
     * minutes: resumed with this many more to propose (`onyx research run --minutes`); onyx: the
     * platform, in place of the run's keys' clients (tests); runAgent: override agent CLI (tests)
     */
    private readonly opts: {
      minutes?: number
      onyx?: OnyxClient
      runAgent?: typeof runAgent
    } = {}
  ) {
    this.state = run.state()
    this.repo = run.path("repo")
    const activeWorktrees = Object.values(this.state.workers)
      .filter((w) => w.phase !== "done" && w.worktree)
      .map((w) => w.worktree)
    this.worktrees = new WorktreePool(
      this.repo,
      this.run.path("worktrees"),
      Math.min(availableParallelism(), this.cfg.workers),
      { activePaths: activeWorktrees }
    )
  }

  private invalidateClients() {
    this.cachedOnyx = null
    this.cachedRunnerOnyx = null
    invalidateClientCache(this.run.dir)
  }

  /** Point-update run-level metadata + held journal in SQLite without rewriting all workers/runs. */
  private save() {
    this.state.held = Object.fromEntries(this.journal)
    this.run.saveMeta({
      campaign: this.state.campaign,
      ...(this.state.spaceId ? { spaceId: this.state.spaceId } : {}),
      supervisor: this.state.supervisor,
      base: this.state.base,
      varop: this.state.varop,
      startedAt: this.state.startedAt,
      deadline: this.state.deadline,
      unseen: this.state.unseen,
      turnNotes: this.state.turnNotes,
      held: this.state.held,
    })
  }

  /** Point-update one worker row in SQLite. */
  private saveWorker(w: WorkerState) {
    this.run.upsertWorker(w)
  }

  /** Point-update one experiment result row in SQLite. */
  private saveResult(r: ExperimentResult) {
    this.run.upsertResult(r)
  }

  /** A job taken: in the journal, its unit busy, on disk before anything runs. */
  private hold(id: string, h: HeldJob) {
    this.journal.set(id, h)
    this.running.set(h.unit, (this.running.get(h.unit) ?? 0) + 1)
    this.save()
  }

  /** A job let go once its end is acknowledged (its unit was freed when it ended). */
  private release(id: string) {
    if (!this.journal.delete(id)) return
    this.save()
  }

  /**
   * After a restart: the jobs it held are held again (its first sync says so, so none is found
   * lost), and each carries on. A worker whose turn is held: one that had finished reports its
   * end; one waiting on experiments ends the turn, freeing its slot; one that was working resumes
   * its session in the same slot, or starts its first turn again if it never finished one. A
   * worker whose next turn was queued has it sent again (the same id, so the same job). An
   * experiment runs again from its commit.
   */
  private async resume() {
    for (const w of Object.values(this.state.workers)) if (w.phase === "queued") w.submitted = false
    let held = this.state.held
    if (!held) {
      // a run from before the journal was kept: its unfinished workers are what it held
      const open = Object.values(this.state.workers).filter((w) => w.phase !== "done")
      held = Object.fromEntries(
        open.map((w, i) => [w.task, { attempt: w.attempt, unit: `worker-${i + 1}` }])
      )
    }
    const all = Object.entries(held)
    if (!all.length) return
    this.log(`resuming: ${all.length} jobs held when it stopped`)
    // ended, with the end unacknowledged: only the report goes again
    for (const [id, h] of all.filter(([, h]) => h.report)) {
      this.journal.set(id, h)
      this.outbox.push(h.report!)
    }
    const entries = all.filter(([, h]) => !h.report)
    for (const [id, h] of entries) this.hold(id, h)
    for (const [id, h] of entries) {
      this.track(this.resumeWorker(id, h)).catch((e: Error) => {
        this.log(`turn ${short(id)} couldn't resume: ${e.message}`)
        this.end(id, "failed", {
          failure: "infra",
          reason: `couldn't resume: ${e.message}`.slice(0, 900),
        })
      })
    }
  }

  /** A held turn job after a restart (job: its id; h.worker: the worker, when it's a later turn). */
  private async resumeWorker(job: string, h: HeldJob) {
    const task = h.worker ?? job
    const w = this.state.workers[task]
    if (!w) throw new Error("it was taken but never set up")
    // a run from before turns were jobs: the worker's one job is its first
    w.turnJob ??= task
    w.turns ??= 1
    if (w.turnJob !== job) {
      // not the worker's turn now (its later turn has replaced it): nothing runs it
      this.end(job, "cancelled", { reason: "a later turn of its worker replaced it" })
      return
    }
    if (this.run.isWorkerFinished(task)) return this.endTask(task, "succeeded")
    if (this.pendingOf(task).length || activeFamily(this.run, task))
      return this.waitOnExperiments(task)
    this.log(`worker ${short(task)} resumes in ${h.unit}`)
    if (w.session)
      return this.workerTurn(
        task,
        "The run was interrupted and has restarted. Carry on where you left off: check your worktree's state, then continue (submit an experiment, or record your insights and finish).",
        false,
        h.unit
      )
    return this.workerTurn(task, w.prompt ?? (await this.firstPrompt(w)), true, h.unit)
  }

  /** A worker's first message, from its hypothesis as the graph has it. */
  private async firstPrompt(w: WorkerState, why?: string): Promise<string> {
    const h = (await this.onyx.getEntity(w.hypothesis)) as {
      name?: string
      summary?: string | null
    }
    const title = h.name ?? w.hypothesis
    const [related, cited] = await Promise.all([
      relatedText(this.onyx, {
        q: `${title}\n${h.summary ?? ""}`,
        types: ["note"],
        limit: 6,
      }).catch(() => ""),
      relatedText(this.onyx, { item: w.hypothesis, types: ["note"], limit: 6 }).catch(() => ""),
    ])
    return workerPrompt({
      hypothesis: title,
      why: why ?? h.summary ?? "",
      baseCommit: w.baseCommit,
      worktree: w.worktree,
      cited,
      related,
      ...(w.measurement ? { measurement: this.cfg.measurement } : {}),
      limits: timeLimits(this.run, this.cfg),
      gates: (await gatesOf(this.onyx, this.cfg))
        .map((g) => `- \`${g.type}\`:${gateText([g], g.type)}`)
        .join("\n"),
    })
  }

  /** The run key, renewed well before it runs out (a failed renewal is tried again next time). */
  private async keyLoop() {
    let next = Date.now() + RENEW_EVERY_MS
    while (!this.done()) {
      if (Date.now() >= next) {
        next = Date.now() + RENEW_EVERY_MS
        await renewRunKey(this.run.dir, slug(this.cfg.name))
          .then(() => this.invalidateClients())
          .catch((e: Error) => this.log(`renewing the run key: ${e.message}`))
      }
      await sleep(5000)
    }
  }

  private log(msg: string) {
    console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`)
  }

  /** Kept in `inflight` until it settles, so a stop can wait for it; returns it. */
  private track<T>(p: Promise<T>): Promise<T> {
    this.inflight.add(p)
    void p.finally(() => this.inflight.delete(p)).catch(() => undefined)
    return p
  }

  async start() {
    baseSession(this.state, this.cfg)
    if (!this.state.startedAt) {
      this.state.startedAt = Date.now()
      this.state.deadline = Date.now() + this.cfg.minutes * 60_000
      this.save()
    } else if (this.opts.minutes) {
      // resumed with more time: it proposes again from now
      this.state.deadline = Date.now() + this.opts.minutes * 60_000
      this.state.varop.idle = false
      this.save()
    } else if (this.past())
      this.log("its time is up: onyx research run <config> --minutes <n> gives it more")
    const onStop = () => {
      this.stopping = true
      this.halt.abort()
    }
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, onStop)
    try {
      writeShim(this.run)
      // a fresh run key (the same run's agent and runner as before a restart), then renewed hourly
      await renewRunKey(this.run.dir, slug(this.cfg.name))
      this.invalidateClients()
      // the config may have changed since setup: a new metric, another endpoint
      await declareVocabulary(this.onyx, this.cfg, (m) => this.log(m))
      await this.startSite()
      await this.resume()
      this.log(
        `run "${this.cfg.name}": ${this.cfg.workers} workers, proposing until ${new Date(this.state.deadline).toISOString().slice(11, 19)}`
      )
      await Promise.all([
        this.runnerLoop(),
        this.varopLoop(),
        this.waitingLoop(),
        this.siteLoop(),
        this.siteWatchLoop(),
        this.keyLoop(),
      ])
      this.log("stopped.")
    } finally {
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.off(sig, onStop)
      this.run.close()
    }
  }

  /**
   * This machine's site, for the endpoints with a driver command: brought up if it isn't running
   * (site.ts), and left running after the run, since it is the machine's. It takes the run's
   * experiments off the queue itself. A run whose endpoints are all another machine's has none.
   */
  private async startSite() {
    const site = await ensureSiteFor(this.cfg.endpoints, signIn, (m) => this.log(m))
    if (site) this.siteIs(site)
  }

  /** The machine's site as it was just found: how many experiments it runs at a time, said when that changes. */
  private siteIs(site: { id?: string | null; slots: number }) {
    const was = this.siteSlots
    this.siteSlots = site.slots
    if (site.id !== undefined) this.siteId = site.id
    if (was !== this.siteSlots)
      this.log(
        `this machine's site runs ${this.cfg.endpoints
          .filter((e) => !e.site)
          .map((e) => `${e.type} (${e.capacity} at once)`)
          .join(
            ", "
          )}, ${this.siteSlots} experiments at a time, taking the run's experiments off the queue itself`
      )
  }

  /**
   * The site is the machine's and outlives runs, but it can stop under one (a reboot, `onyx site
   * down`, a crash): its experiments then wait in the queue, and so do their workers. So it's asked
   * how it is every minute or two (a status read: site.ts siteWatch), which says once that it's
   * gone, starts it again, and says once that it's back.
   */
  private async siteWatchLoop() {
    if (!needsOwnSite(this.cfg.endpoints)) return
    const watch = siteWatch({
      slots: siteSlotsNow,
      bringUp: (log) => ensureSite(signIn(), log),
      log: (m) => this.log(m),
      up: (site) => this.siteIs(site),
    })
    let next = Date.now() + SITE_CHECK_MS
    while (!this.done()) {
      if (Date.now() >= next) {
        await watch.check()
        next = Date.now() + SITE_CHECK_MS
      }
      await sleep(5000)
    }
  }

  // ------------------------------------------------------------ runner

  // An attempt owns its workspace and worker identity. Homogeneous execution
  // capacity needs just one inventory entry, even for a very large target.
  private units() {
    const active = [...this.running.values()].reduce((n, count) => n + count, 0)
    const capacity = Math.min(this.cfg.workers, 10_000)
    let free = Math.max(0, Math.min(capacity - active, 10_000 - this.journal.size))
    const closing = this.past() && !this.queueClosed
    const backlog = closing ? null : this.backlog()
    if (closing) free = 0
    else if (backlog) {
      // Later turns have queue priority. They must drain even at endpoint saturation.
      free = Math.min(
        free,
        Object.values(this.state.workers).filter((w) => w.phase === "queued" && w.submitted).length
      )
    }
    const reason = closing
      ? "closing the queue"
      : this.journal.size >= 10_000
        ? "waiting for report acknowledgements"
        : backlog
    // One small persistent record on transitions only. The board cannot infer
    // these limits from worker phases, especially while results are in flight.
    if (
      !this.admission ||
      this.admission.reason !== reason ||
      this.admission.requested !== this.cfg.workers
    ) {
      const next: WorkerAdmission = {
        campaign: this.state.campaign,
        requested: this.cfg.workers,
        capacity,
        reason,
        since: Date.now(),
      }
      this.run.write("worker-admission.json", next)
      this.admission = next
    }
    return [
      {
        key: "workers",
        type: "agent_worker",
        name: `${hostname()} workers`,
        capacity: Math.max(capacity, active),
        free,
      },
    ]
  }

  private acknowledge(
    sent: Record<string, unknown>[],
    rejected: { index: number; reason: string }[]
  ) {
    const failed = new Set(rejected.map((r) => r.index))
    for (const r of rejected) this.log(`report ${sent[r.index]?.id} rejected: ${r.reason}`)
    sent.forEach((r, i) => {
      if (failed.has(i)) this.outbox.push(r)
      else if (r.state === "ended") this.release(String(r.id))
    })
  }

  private past() {
    return Date.now() > this.state.deadline
  }

  /**
   * Experiments this run has submitted that haven't ended (queued or running, anywhere), each with
   * its endpoint (as `onyx research experiment` noted it beside the worker's pending ones; one
   * sent before that was kept counts for the first endpoint).
   */
  private inFlightExperiments(): { id: string; endpoint: string }[] {
    const all: { id: string; endpoint: string }[] = []
    for (const w of Object.values(this.state.workers)) {
      if (w.phase === "done") continue
      const pending = this.pendingOf(w.task).filter((id) => !this.state.results[id])
      if (!pending.length) continue
      const on = this.run.read<Record<string, string>>(`workers/${w.task}/endpoints.json`) ?? {}
      for (const id of pending) all.push({ id, endpoint: on[id] ?? this.cfg.endpoints[0]!.type })
    }
    return all
  }

  /**
   * Whether worker slots are held back now (every endpoint has a backlog), said when it starts and
   * when it ends: a run whose workers sit idle behind a line of experiments isn't stalled.
   */
  private backlog(): string | null {
    const inFlight: Record<string, number> = {}
    for (const e of this.inFlightExperiments())
      inFlight[e.endpoint] = (inFlight[e.endpoint] ?? 0) + 1
    const { holding, why } = backpressure(this.cfg.endpoints, inFlight, this.siteSlots)
    if (holding !== this.holding) {
      this.holding = holding
      this.log(
        holding
          ? `holding workers back until experiments end: every endpoint has a backlog (${why})`
          : `workers' slots take turns again (${why})`
      )
    }
    return holding ? why : null
  }

  private done() {
    const active = Object.values(this.state.workers).some((w) => w.phase !== "done")
    return (
      (this.past() && !active && !this.journal.size) ||
      Date.now() > this.state.deadline + GRACE_MS ||
      this.stopping
    )
  }

  /** At the deadline: what's still queued won't run in this run. */
  private async closeQueue() {
    const b = this.run.read<Board>("board.json") ?? { tracks: [], hypotheses: [] }
    const queued = b.hypotheses.filter((h) => !this.state.workers[h.task]).map((h) => h.task)
    // only what the cancel ended: one a worker took meanwhile runs, and stays on the board
    const cancelled = queued.length
      ? (await this.onyx.cancelJobs(queued, "the run's time was up")).jobs
          .filter((j) => j.state === "ended")
          .map((j) => j.id)
      : []
    if (cancelled.length) {
      // off the board, so a resumed run proposes again rather than wait on them
      this.run.update<Board>("board.json", (now) => ({
        ...(now ?? b),
        hypotheses: (now ?? b).hypotheses.filter((h) => !cancelled.includes(h.task)),
      }))
    }
    const kept = queued.length - cancelled.length
    this.log(
      `proposing is over: ${cancelled.length} queued hypotheses cancelled${kept ? ` (${kept} more had already been taken, and run)` : ""}; letting what's running finish`
    )
  }

  private async runnerLoop() {
    let closed = false
    while (!this.done()) {
      let wait = 1000
      if (this.past() && !closed) {
        closed = true
        await this.closeQueue().catch((e: Error) => this.log(`closing the queue: ${e.message}`))
        this.queueClosed = true
      }
      // what's sent leaves the outbox now: a job that ends while the sync is out reports in the
      // next one (sharing the array, its report was dropped unsent and the job counted as lost)
      const sent = this.outbox.splice(0, 1000)
      const units = this.units()
      const maxAssign = Math.min(500, units[0]!.free)
      try {
        const res = await this.runnerOnyx.runnerSync({
          instance: this.instance,
          version: "research-0.1",
          units,
          maxAssign,
          held: this.heldList(),
          reports: sent,
        })
        this.acknowledge(sent, res.rejected)
        for (const id of [...res.stale, ...res.cancel]) {
          // a queued task the var-op withdrew, or one gone elsewhere: nothing of ours runs it yet
          const h = this.journal.get(id)
          if (h && this.state.workers[h.worker ?? id]?.turnJob !== id) this.end(id, "cancelled")
        }
        for (const a of res.assign) {
          if (this.journal.has(a.id)) continue
          // it offers only worker slots, so it's given only turns
          if (a.type !== "worker_task") {
            this.log(`given ${a.type} ${short(a.id)}, which isn't a worker's turn: not run`)
            continue
          }
          // a worker's later turn names the worker it continues; a first turn is a new worker
          const worker = typeof a.props.continues === "string" ? a.props.continues : a.id
          this.hold(a.id, {
            attempt: a.attempt,
            unit: a.unit,
            ...(worker !== a.id ? { worker } : {}),
          })
          // a turn has its slot from now: setting a worker up takes seconds, and a slot still
          // offered meanwhile would be given a second task (and the platform would show both there)
          const work = worker === a.id ? this.startWorker(a) : this.continueWorker(a, worker)
          this.track(work).catch((e: Error) => {
            this.log(`turn ${short(a.id)} failed: ${e.message}`)
            this.end(a.id, "failed", { failure: "infra", reason: e.message.slice(0, 900) })
          })
        }
        wait =
          !res.rejected.length &&
          (this.outbox.length || (maxAssign && res.assign.length >= maxAssign))
            ? 0
            : res.assign.length || sent.length
              ? 200
              : Math.min(res.nextInMs, 2000)
      } catch (e) {
        // not acknowledged: sent again, ahead of what's come since
        this.outbox = [...sent, ...this.outbox]
        this.log(`sync: ${(e as Error).message}`)
      }
      if (wait) await this.workReady.wait(wait)
    }
    await this.finish()
  }

  /**
   * The supervisor is leaving. When the run is over for good (its time and the grace period are
   * gone) nothing of it carries on: its experiments still out are cancelled. A run the user
   * stopped (Ctrl+C) is one they start again: its experiments run on at their sites, and the
   * restart reads what ended meanwhile. Not what the deadline does (closeQueue: what's running
   * finishes), nor a renewal.
   */
  private async finish() {
    // what's still running is cut short now
    this.halt.abort()
    // a stop has cut the agents' turns short: let them settle, so what they end is reported below
    await Promise.race([Promise.allSettled([...this.inflight]), sleep(SETTLE_MS)])
    // over for good (not stopped to restart): its experiments still out, and later turns still
    // in the queue, won't run
    if (this.stopping) this.sayExperimentsOut()
    else {
      await this.cancelExperiments()
      const queued = Object.values(this.state.workers).filter(
        (w) => w.phase === "queued" && w.turnJob
      )
      if (queued.length)
        await this.onyx
          .cancelJobs(
            queued.map((w) => w.turnJob!),
            "the run is over"
          )
          .then((res) => {
            const cancelled = res.jobs.filter((j) => j.state === "ended").length
            this.log(
              `the run is over: ${cancelled} of ${queued.length} queued later turns cancelled`
            )
            // a resume (onyx research run --minutes) sends each again, as a new job
            for (const w of queued) {
              w.turnJob = null
              w.submitted = false
              this.saveWorker(w)
            }
            this.save()
          })
          .catch((e: Error) => this.log(`cancelling queued turns: ${e.message}`))
    }
    // recycle/remove idle pooled worktrees so disk stays bounded
    await this.worktrees.dispose().catch(() => undefined)
    // the last sync: what ended goes in, and it leaves, so its slots are archived (but one still
    // holding a turn cut short, which the restart takes back up). What it acknowledges leaves the
    // journal, as in any sync
    do {
      const sent = this.outbox.splice(0, 1000)
      const leaving = !this.outbox.length
      try {
        const res = await this.runnerOnyx.runnerSync({
          instance: this.instance,
          units: this.units(),
          maxAssign: 0,
          held: this.heldList(),
          reports: sent,
          leaving,
        })
        this.acknowledge(sent, res.rejected)
        if (leaving || res.rejected.length) break
      } catch (e) {
        this.outbox.unshift(...sent)
        this.log(`the last sync: ${(e as Error).message}`)
        break
      }
    } while (this.outbox.length)
    this.run.close()
  }

  /** A stopped run's experiments still out: said, since they run on with nobody watching. */
  private sayExperimentsOut() {
    const n = this.inFlightExperiments().length
    if (n)
      this.log(
        `stopped with ${n} experiment${n === 1 ? "" : "s"} still out at ${n === 1 ? "its site" : "their sites"}: onyx research run carries the run on and reads them; onyx jobs cancel <id> stops one`
      )
  }

  /**
   * The run's experiments still queued or running, cancelled: nobody is left to read them, and a
   * site would run them all the same (hours of a simulator, for nothing). A run started again
   * finds each ended (cancelled, with why, or with its result if it ended first) and its worker
   * is told, as of any experiment's end. One that couldn't be cancelled is said, and left.
   */
  private async cancelExperiments() {
    const out = this.inFlightExperiments().map((e) => e.id)
    if (!out.length) return
    // an experiment's scoring (and a gate's run before it) are jobs of their own, which go on at
    // their sites unless they're cancelled too (tools.ts notes them)
    const ids = [...out]
    for (const w of Object.values(this.state.workers)) {
      const stages = this.run.read<Record<string, string[]>>(`workers/${w.task}/stages.json`) ?? {}
      for (const id of out) ids.push(...(stages[id] ?? []))
    }
    const why = "the run's time was up"
    await this.onyx
      .cancelJobs(ids, why)
      .then((res) => {
        const ended = res.jobs.filter((j) => j.state === "ended").length
        const stopping = res.jobs.length - ended
        this.log(
          `the run is over: its ${out.length} experiment${out.length === 1 ? "" : "s"} still out cancelled (${ended} of ${ids.length} jobs ended${stopping ? `, ${stopping} being stopped by their site` : ""})`
        )
      })
      .catch((e: Error) =>
        this.log(
          `cancelling the run's ${out.length} experiments still out: ${e.message} (onyx jobs cancel <id> stops one)`
        )
      )
  }

  /**
   * Report a job's end and free its unit. It stays in the journal, with its report, until a sync
   * acknowledges it: a restart in between sends the report again rather than losing the job.
   */
  private end(id: string, outcome: string, extra: Record<string, unknown> = {}) {
    const h = this.journal.get(id)
    if (!h || h.report) return
    h.report = {
      id,
      attempt: h.attempt,
      state: "ended",
      outcome,
      at: new Date().toISOString(),
      ...extra,
    }
    this.outbox.push(h.report)
    this.workReady.signal()
    this.running.set(h.unit, Math.max(0, (this.running.get(h.unit) ?? 1) - 1))
    this.save()
  }

  /** Keep the complete inventory across report pages, including unacknowledged ends. */
  private heldList() {
    return [...this.journal.entries()].map(([id, h]) => ({ id, attempt: h.attempt }))
  }

  private started(id: string) {
    const h = this.journal.get(id)
    if (h)
      this.outbox.push({ id, attempt: h.attempt, state: "started", at: new Date().toISOString() })
  }

  // ------------------------------------------------------------ workers

  private async startWorker(a: RunnerAssignment) {
    this.started(a.id)
    const task = a.id
    const hypothesis = String(a.props.hypothesis)
    const h = (await this.onyx.getEntity(hypothesis)) as {
      name?: string
      summary?: string | null
      spaceId?: string
      space?: { id?: string }
    }
    const spaceId = extractSpaceId(h) ?? this.state.spaceId
    if (spaceId && !this.state.spaceId) {
      this.state.spaceId = spaceId
      this.save()
    }
    const requestedBase =
      typeof a.props.base_commit === "string" && a.props.base_commit.trim()
        ? a.props.base_commit.trim()
        : undefined
    await ensureCloneAsync(this.cfg.remote, this.repo, this.cfg.baseBranch, requestedBase)
    const targetRef = requestedBase ?? this.cfg.baseBranch
    let baseCommit: string
    try {
      baseCommit = await resolveCommitAsync(this.repo, targetRef)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      const reason =
        requestedBase && requestedBase !== this.cfg.baseBranch
          ? `cannot resolve stacked base_commit "${requestedBase}" in repo (refusing to fall back to "${this.cfg.baseBranch}"): ${detail}`
          : `cannot resolve base commit "${targetRef}" in repo: ${detail}`
      this.run.appendEvent(
        "worker_failed",
        {
          hypothesis,
          requestedBase: targetRef,
          baseBranch: this.cfg.baseBranch,
          reason,
        },
        { task, entityId: hypothesis }
      )
      this.end(task, "failed", { failure: "invalid", reason: reason.slice(0, 900) })
      throw new Error(reason)
    }
    const remoteBase = await resolveRemoteBaseAsync(this.repo, baseCommit, this.cfg.baseBranch)
    const agent = await upsert(
      this.onyx,
      `agent:${slug(this.cfg.name)}:worker:${task}`,
      agentItem(this.cfg.name, `worker ${short(task)}`, "worker", this.cfg, "worker")
    )
    await this.onyx
      .ingest({ edges: [{ rel: "performed_by", src: task, dst: agent }] })
      .catch(() => undefined)
    const branch = `research/${slug(this.cfg.name)}/${short(task)}`
    const lease = await this.worktrees.acquire(baseCommit, branch)
    const worktree = lease.path
    this.run.workerDir(task)
    await this.onyx.setStatus(hypothesis, "active").catch(() => undefined)
    const w: WorkerState = {
      task,
      attempt: a.attempt,
      hypothesis,
      title: (h.name ?? a.name ?? "").slice(0, 400),
      ...(a.props.measurement === true ? { measurement: true } : {}),
      turnJob: task,
      turns: 1,
      agent,
      session: null,
      worktree,
      branch,
      baseCommit,
      ...(remoteBase.reachable ? { originBaseCommit: remoteBase.commit } : {}),
      ...(remoteBase.ref ? { originBaseRef: remoteBase.ref } : {}),
      ...(spaceId ? { spaceId } : {}),
      phase: "running",
      pending: [],
      experiments: [],
      nudges: 0,
    }
    this.state.workers[task] = w
    this.saveWorker(w)
    w.prompt = await this.firstPrompt(w, h.summary ?? a.summary ?? undefined)
    this.saveWorker(w)
    this.run.appendEvent(
      "worker_started",
      { hypothesis, baseCommit, worktree, reusedWorktree: lease.reused },
      { task, entityId: hypothesis }
    )
    this.log(`worker ${short(task)} starts in ${a.unit}: ${h.name ?? a.name}`)
    await this.workerTurn(task, w.prompt, true, a.unit)
  }

  /** A worker's later turn, given a slot by the queue: its session resumes there. */
  private async continueWorker(a: RunnerAssignment, task: string) {
    const w = this.state.workers[task]
    if (!w || w.phase !== "queued" || w.turnJob !== a.id || !w.nextPrompt) {
      // a turn its worker no longer waits for (sent again, or the worker has ended): let it go
      this.end(a.id, "cancelled", { reason: "its worker isn't waiting for this turn" })
      return
    }
    this.started(a.id)
    w.turns = (w.turns ?? 1) + 1
    const prompt = w.nextPrompt
    w.nextPrompt = undefined
    this.saveWorker(w)
    this.log(`worker ${short(task)} resumes in ${a.unit} (turn ${w.turns})`)
    await this.workerTurn(task, prompt, false, a.unit)
  }

  /**
   * One turn of a worker's session, in the slot its turn's job holds (a new worker is a fork of
   * the base agent; any other turn resumes its session). The slot stays its own until afterTurn
   * ends the job: a nudge runs in the same job and slot.
   */
  private async workerTurn(task: string, prompt: string, fork: boolean, slot: string) {
    const w = this.state.workers[task]!
    w.phase = "running"
    this.saveWorker(w)
    const r = await (this.opts.runAgent ?? runAgent)({
      agent: this.cfg.agent,
      prompt,
      model: modelFor(this.cfg, "worker"),
      cwd: w.worktree,
      env: agentEnv(this.run, this.cfg, w.agent, task),
      resume: fork ? this.state.base.session! : w.session!,
      fork,
      addDirs: [w.worktree, this.experimentsDir(task)],
      log: join(this.run.workerDir(task), "agent.log"),
      signal: this.halt.signal,
      // it edits and checks its code; every computation is an experiment
      tools: workerTools(),
    })
    if (r.session) w.session = r.session
    w.lastText = r.text.trim().slice(0, TURN_NOTE_MAX)
    w.denied = r.denied
    if (r.aborted) {
      // stopped, not ended: its job stays held, and a restart resumes the turn (resumeWorker)
      this.saveWorker(w)
      this.log(`worker ${short(task)} stopped mid-turn; a restart carries it on`)
      return
    }
    // what it said at the end of the turn goes to the var-op at its next wake, so a finding
    // mid-hypothesis reaches the run without waiting for the worker to finish (a finish is
    // reported as one, with the worker's state)
    if (r.text.trim() && !this.run.isWorkerFinished(task)) {
      ;(this.state.turnNotes ??= []).push({
        task,
        turn: w.turns ?? 1,
        text: r.text.trim().slice(0, TURN_NOTE_MAX),
      })
      this.save()
    }
    this.saveWorker(w)
    await this.afterTurn(task, r.ok ? null : r.text, slot)
  }

  /** End the worker's turn job: the platform frees its slot, and so does this. */
  private endTurn(task: string, outcome: string, extra: Record<string, unknown> = {}) {
    const w = this.state.workers[task]!
    if (w.turnJob) this.end(w.turnJob, outcome, extra)
    w.turnJob = null
  }

  /** A turn ended with experiments in flight: its job ends, and the worker waits holding no slot. */
  private waitOnExperiments(task: string) {
    const w = this.state.workers[task]!
    const job = w.turnJob
    this.endTurn(task, "succeeded", {
      props: {
        turn: w.turns ?? 1,
        then: "waiting on its experiments",
        experiments: this.pendingOf(task),
      },
    })
    w.phase = "waiting"
    w.waitingSince = Date.now()
    this.saveWorker(w)
    this.resultsReady.signal()
    this.experimentsAdded()
    this.log(
      `worker ${short(task)} waits on its experiment; its turn ${job ? short(job) : ""} ended, freeing its slot`
    )
  }

  /**
   * A waiting worker's experiments have all ended: its next turn, with their results, is a new
   * worker_task in the queue, ahead of every new hypothesis. The queue gives it the next free slot.
   * Minted and saved before it's sent, so a restart sends the same job again rather than another.
   */
  private async queueTurn(w: WorkerState) {
    if (!w.turnJob) {
      w.turnJob = this.onyx.newId()
      w.submitted = false
      w.phase = "queued"
      w.queuedSince = Date.now()
      this.saveWorker(w)
    }
    const turn = (w.turns ?? 1) + 1
    // a worker from before titles were kept: its hypothesis's, for its turns' names
    if (!w.title) {
      const h = (await this.onyx.getEntity(w.hypothesis).catch(() => null)) as {
        name?: string
      } | null
      if (h?.name) w.title = h.name.slice(0, 400)
    }
    await this.onyx.submitJobs([
      {
        id: w.turnJob,
        type: "worker_task",
        on: "agent_worker",
        name: `${w.title || "worker"} (turn ${turn})`.slice(0, 500),
        summary: `Worker ${short(w.task)} carries on with its hypothesis, with its experiments' results.`,
        priority: TURN_PRIORITY,
        props: {
          hypothesis: w.hypothesis,
          continues: w.task,
          turn,
          base_commit: w.baseCommit,
        },
        links: [
          { rel: "tests", dst: w.hypothesis },
          { rel: "performed_by", dst: w.agent },
        ],
        createdBy: w.agent,
      },
    ])
    w.submitted = true
    this.workReady.signal()
    this.saveWorker(w)
    this.log(`worker ${short(w.task)} is back in the queue for a slot (turn ${turn})`)
  }

  /** where a worker's site experiments' files are downloaded, one folder per experiment */
  private experimentsDir(task: string) {
    const dir = join(this.run.workerDir(task), "experiments")
    mkdirSync(dir, { recursive: true })
    return dir
  }

  private pendingOf(task: string): string[] {
    return this.run.read<string[]>(`workers/${task}/pending.json`) ?? []
  }

  private async afterTurn(task: string, error: string | null, slot: string) {
    const w = this.state.workers[task]!
    if (this.run.isWorkerFinished(task)) return this.endTask(task, "succeeded")
    if (this.pendingOf(task).length || activeFamily(this.run, task))
      return this.waitOnExperiments(task)
    // a worker whose command was refused can take it for its whole shell refused, and stop: say
    // which was refused, and that the rest works (in one run, 3 of 25 hypotheses ended so)
    const refused = (w.denied ?? []).map((c) => `\`${c.replace(/\s+/g, " ").slice(0, 200)}\``)
    const refusedWords = refused.length
      ? ` These commands were refused: ${refused.join("; ")}. A refused command is refused on its own: the rest of your shell still works, \`onyx research\` included, and \`onyx research experiment\` commits and submits your worktree for you.`
      : ""
    if (w.nudges < 2 && w.session) {
      w.nudges++
      this.saveWorker(w)
      return this.workerTurn(
        task,
        `You ended your turn without an experiment in flight and without finishing${error ? ` (${error.slice(0, 300)})` : ""}.${refusedWords} If you have something to test, submit it with \`onyx research experiment\`. If you're done, record your insights (\`onyx research insight\`) and \`onyx research finish --state <file>\`.`,
        false,
        slot
      )
    }
    return this.endTask(task, "failed", {
      failure: "job",
      reason:
        `the worker stopped without finishing${refused.length ? `; its last turn had these commands refused: ${refused.join("; ")}` : ""}`.slice(
          0,
          900
        ),
    })
  }

  private endTask(task: string, outcome: string, extra: Record<string, unknown> = {}) {
    const w = this.state.workers[task]!
    w.phase = "done"
    w.ended = {
      outcome,
      ...(typeof extra.reason === "string" ? { reason: extra.reason } : {}),
    }
    this.state.unseen.push(task)
    // the worker's end is its last turn's: the job it ends in
    this.endTurn(task, outcome, extra)
    this.saveWorker(w)
    this.save()
    this.run.appendEvent(
      "worker_ended",
      { outcome, experiments: w.experiments.length, reason: w.ended.reason ?? null },
      { task, entityId: w.hypothesis }
    )
    // recycle or clean up the worker's git worktree now that it's done
    if (w.worktree) {
      void this.worktrees.release(w.worktree).catch(() => undefined)
    }
    this.log(`worker ${short(task)} ${outcome} after ${w.experiments.length} experiments`)
  }

  private readonly nextFamily = new Map<string, string>()

  /** Reserve each endpoint's open slots once per sweep. An unacknowledged
   * page can already be running remotely and still consumes its reservation. */
  private planFamilies(workers: WorkerState[]) {
    const waiting = new Map<string, { family: ReturnType<typeof getFamily>; room: number }>()
    for (const w of workers) {
      if (w.phase !== "waiting") continue
      const id = activeFamily(this.run, w.task)
      if (id) waiting.set(w.task, { family: getFamily(this.run, id), room: 0 })
    }
    if (!waiting.size) return waiting
    const used = new Map<string, number>()
    for (const { endpoint } of this.inFlightExperiments())
      used.set(endpoint, (used.get(endpoint) ?? 0) + 1)

    const ready = new Map<string, ReturnType<typeof getFamily>[]>()
    for (const { family: f } of waiting.values()) {
      const type = f.spec.endpoint.type
      if (f.page && !f.submitted)
        used.set(type, (used.get(type) ?? 0) + f.page.length - (f.acknowledged ?? 0))
      if (!familyRoom(f, this.state.results)) continue
      const control = this.run.read<string>(`families/${f.id}/control`)
      if (control === "pause" || control === "cancel") continue
      const group = ready.get(type) ?? []
      group.push(f)
      ready.set(type, group)
    }
    for (const [type, group] of ready) {
      const ep = group[0]!.spec.endpoint
      let free = EXPERIMENT_BACKLOG * effectiveCapacity(ep, this.siteSlots) - (used.get(type) ?? 0)
      const start = Math.max(
        0,
        group.findIndex((f) => f.id === this.nextFamily.get(type))
      )
      for (let i = 0; i < group.length && free > 0; i++) {
        const f = group[(start + i) % group.length]!
        const quota = Math.min(
          familyRoom(f, this.state.results),
          Math.ceil(free / (group.length - i))
        )
        waiting.get(f.task)!.room = quota
        free -= quota
        // If fewer slots than families were available, start with the first
        // family that missed out when a completion frees a slot.
        if (!free) this.nextFamily.set(type, group[(start + i + 1) % group.length]!.id)
      }
    }
    return waiting
  }

  /**
   * Workers waiting on experiments: once all of theirs have ended, the next turn (with their
   * results) goes in the queue (queueTurn). One that couldn't be sent is sent again.
   */
  private async waitingLoop() {
    while (!this.done()) {
      const workers = Object.values(this.state.workers)
      const planned = this.planFamilies(workers)
      for (const w of workers) {
        if (w.phase === "queued" && !w.submitted) {
          await this.queueTurn(w).catch((e: Error) =>
            this.log(`worker ${short(w.task)}: queueing its next turn: ${e.message}`)
          )
          continue
        }
        if (w.phase !== "waiting") continue
        const plan = planned.get(w.task)
        const family = plan?.family.id
        if (plan && family) {
          const { family: before, room } = plan
          const next = await advanceFamily(
            this.run,
            this.onyx,
            family,
            this.state.results,
            room
          ).catch((e: Error) => {
            this.log(`family ${family} still pending: ${e.message}`)
            return null
          })
          if (
            next?.submitted &&
            (!before.submitted || next.page!.length > (before.page?.length ?? 0))
          )
            this.experimentsAdded()
          if (!next?.complete) {
            if (
              next &&
              !next.page &&
              (room > 0 || before.page) &&
              this.run.read(`families/${family}/control`) !== "pause"
            )
              this.resultsReady.signal()
            continue
          }
        }
        const pending = this.pendingOf(w.task)
        if (!pending.every((id) => this.state.results[id])) continue
        const digest = [
          ...(family ? [this.familyDigest(family, completedTrials(this.run, family))] : []),
          ...pending.map((id) => this.describe(this.state.results[id]!)),
        ].join("\n\n")
        // the graph as it is now: what others (and earlier runs) have learned since this worker began
        const related = await relatedText(this.onyx, {
          q: `${w.title ?? ""}\n${digest.slice(0, 1500)}`,
          types: ["note"],
          limit: RELATED_ON_RESUME,
        }).catch(() => "")
        const next = this.past()
          ? "The run's time is up: record your insights and finish now."
          : "Read the log and the files (open the images), record what this result teaches as insights now, then decide: iterate until the hypothesis is answered, or finish if it is."
        w.nextPrompt = `Your experiment${pending.length === 1 ? " has" : "s have"} ended.\n\n${digest}\n\nTime limit per experiment now: ${limitsText(timeLimits(this.run, this.cfg))}.\n\n${
          related
            ? `Insights in the knowledge graph related to your work now, other workers' included (\`onyx research ask <id> "<question>"\` asks their author):\n${related}\n\n`
            : ""
        }${next}`
        w.phase = "queued"
        w.queuedSince = Date.now()
        w.pending = []
        if (family) for (const id of completedTrials(this.run, family)) w.experiments.push(id)
        for (const id of pending) w.experiments.push(id)
        w.turnJob = this.onyx.newId()
        w.submitted = false
        this.run.store.immediate(() => {
          this.saveWorker(w)
          if (family) finishFamily(this.run, w.task)
          this.run.write(`workers/${w.task}/pending.json`, [])
        })
        await this.queueTurn(w).catch((e: Error) =>
          this.log(`worker ${short(w.task)}: queueing its next turn: ${e.message}`)
        )
      }
      await this.resultsReady.wait(2000)
    }
  }

  private familyDigest(id: string, pending: Iterable<string>) {
    const f = getFamily(this.run, id)
    const lines = [
      `Family ${id}. ${f.cursor} of ${f.total} trials ended${f.cancelled ? " (cancelled)" : ""}. Full evidence: onyx research family ${id} export`,
    ]
    const groups = new Map<
      string,
      {
        n: number
        min: number
        max: number
        mean: number
        m2: number
        minId: string
        maxId: string
      }
    >()
    let failed = 0
    for (const job of pending) {
      const result = this.state.results[job]!
      if (result.outcome !== "succeeded") {
        failed++
        continue
      }
      for (const [metric, x] of Object.entries(result.metrics)) {
        const key = JSON.stringify([result.endpoint, result.measurement, metric])
        const g = groups.get(key) ?? {
          n: 0,
          min: x,
          max: x,
          mean: 0,
          m2: 0,
          minId: job,
          maxId: job,
        }
        if (x < g.min) {
          g.min = x
          g.minId = job
        }
        if (x > g.max) {
          g.max = x
          g.maxId = job
        }
        const d = x - g.mean
        g.mean += d / ++g.n
        g.m2 += d * (x - g.mean)
        groups.set(key, g)
      }
    }
    lines.push(`${failed} unsuccessful. Scores grouped by endpoint, measurement and metric.`)
    for (const [k, g] of groups)
      lines.push(
        `${k} n=${g.n} mean=${g.mean} sd=${g.n > 1 ? Math.sqrt(g.m2 / (g.n - 1)) : "unknown"} min=${g.min} (${g.minId}) max=${g.max} (${g.maxId})`
      )
    return lines.join("\n")
  }

  private describe(r: ExperimentResult): string {
    const m = Object.entries(r.metrics)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")
    const files = r.filesDir
      ? r.files?.length
        ? `\nIts files (its log is ${SITE_LOG}), downloaded to ${r.filesDir}:\n${r.files.map((f) => `- ${f}`).join("\n")}`
        : `\nIt left no files.`
      : ""
    // about the run, apart from what it scored: these aren't what the experiment is judged by
    const about = r.ran
      ? [
          r.ran.durationS !== null ? `it took ${r.ran.durationS} s` : "",
          ...Object.entries(r.ran.numbers).map(([k, v]) => `${k}=${v}`),
        ].filter(Boolean)
      : []
    const run = about.length
      ? `\nAbout the run${r.ran?.staged && Object.keys(r.ran.numbers).length ? ", from its driver" : ""} (information, not its metrics): ${about.join(", ")}.`
      : ""
    const staged =
      r.ran?.staged && !r.unscored ? ` They are the run's record; score/ holds its scoring's.` : ""
    const notScored =
      r.unscored && r.outcome === "succeeded"
        ? `; not scored (${r.endpoint} has no scorer): it has no metrics, and what it left is information`
        : ""
    // the run that came first, on the kind of unit its endpoint is gated on
    const simMetrics = Object.entries(r.sim?.metrics ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")
    const sim = r.sim
      ? `\nOn ${r.sim.on} first (${r.endpoint} is gated on it): ${r.sim.outcome}${simMetrics ? `; ${simMetrics}` : ""}. What it left there is in gate/${simMetrics ? ", its scoring's in gate/score/" : ""}.${r.sim.note ? ` But ${r.sim.note}.` : ""}`
      : ""
    return `Experiment ${r.id} (${r.kind ?? "measure"}) at ${r.commit.slice(0, 10)} on ${r.endpoint}: ${r.outcome}${m ? `; ${m}` : notScored}.${run}${sim}${files}${files && staged}\nLog (its end):\n${r.logTail}`
  }

  // ------------------------------------------------------------ endpoints

  /**
   * Experiments end on a site (this machine's own, or another's), so their results come from the
   * platform: all pending experiments (plus their scoring/gate jobs) are polled in ONE batch
   * `POST /api/v1/jobs/status` call per sweep (chunks of 500), falling back cleanly to per-job
   * polling if an older server answers 404.
   */
  private async siteLoop() {
    const seen = new Map<string, number>() // ended, but its record not yet complete: looks so far
    while (!this.done()) {
      await this.pollSiteOnce(seen)
      // Short bursts benefit from a fast check. Idle and long-running work
      // retain the original low-frequency reconciliation cost.
      await this.statusDue.wait(
        this.lastActivity && performance.now() - this.lastActivity < 5000 ? 250 : SITE_POLL_MS
      )
    }
  }

  /** One batch-polling sweep over all pending experiments across active workers. */
  async pollSiteOnce(seen = new Map<string, number>()): Promise<void> {
    interface PendingPollItem {
      id: string
      task: string
      endpoint?: string
      scoringId: string | null
      simScoringId: string | null
      gateHint: { run: string; on: string } | null
    }
    const items: PendingPollItem[] = []
    const batchIds: string[] = []
    for (const w of Object.values(this.state.workers)) {
      if (w.phase === "done") continue
      const pending = this.pendingOf(w.task).filter(
        (id) => !this.state.results[id] && !this.journal.has(id)
      )
      if (!pending.length) continue
      const endpoints =
        this.run.read<Record<string, string>>(`workers/${w.task}/endpoints.json`) ?? {}
      const scorings =
        this.run.read<Record<string, string>>(`workers/${w.task}/scorings.json`) ?? {}
      const sims = this.run.read<Record<string, string>>(`workers/${w.task}/sims.json`) ?? {}
      const gates =
        this.run.read<Record<string, { run: string; on: string }>>(
          `workers/${w.task}/gates.json`
        ) ?? {}
      for (const id of pending) {
        const scoringId = scorings[id] ?? null
        const simScoringId = sims[id] ?? null
        const gateHint = gates[id] ?? null
        items.push({ id, task: w.task, endpoint: endpoints[id], scoringId, simScoringId, gateHint })
        batchIds.push(id)
        if (scoringId) batchIds.push(scoringId)
        if (simScoringId) batchIds.push(simScoringId)
        if (gateHint?.run) batchIds.push(gateHint.run)
      }
    }
    if (!items.length) return

    let batchMap: Map<string, BatchJobStatus> | undefined
    if (this.batchStatusSupported && typeof this.onyx.jobsStatus === "function") {
      try {
        const res = await this.onyx.jobsStatus(batchIds)
        batchMap = new Map(res.jobs.map((j) => [j.id, j]))
      } catch (e) {
        if (e instanceof OnyxApiError && (e.status === 404 || e.status === 405)) {
          this.batchStatusSupported = false
          this.log(
            `batch /jobs/status unavailable (HTTP ${e.status}); falling back to per-job polling`
          )
        } else {
          this.log(`batch job status poll: ${(e as Error).message}`)
          return
        }
      }
    }

    const queue = items.values()
    const drain = async () => {
      for (const item of queue) {
        if (batchMap) {
          const st = batchMap.get(item.id)
          if (!st || st.status !== "ended") continue
          if (item.scoringId && st.outcome === "succeeded") {
            const sc = batchMap.get(item.scoringId)
            if (!sc || sc.status !== "ended") continue
          }
        }
        await this.siteResult(item.id, item.task, seen, batchMap, item).catch((e: Error) =>
          this.log(`experiment ${short(item.id)}: ${e.message}`)
        )
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, items.length) }, drain))
  }

  private async siteResult(
    id: string,
    task: string,
    seen: Map<string, number>,
    batchMap?: Map<string, BatchJobStatus>,
    hint?: {
      endpoint?: string
      scoringId: string | null
      simScoringId: string | null
      gateHint: { run: string; on: string } | null
    }
  ) {
    const batched = batchMap?.get(id)
    const job = batched
      ? {
          attempt: batched.attempt,
          state: batched.status,
          outcome: batched.outcome,
          failure: batched.failure,
          reason: batched.reason,
        }
      : ((await this.onyx.getJob(id)) as {
          attempt: number
          state: string
          outcome: string | null
          failure: string | null
          reason: string | null
        })
    if (job.state !== "ended") return
    const ranOk = job.outcome === "succeeded"
    // the experiment is its run (stages.ts). Its scoring is a job of its own after it, noted when
    // it was submitted (tools.ts): the worker hears of the experiment once that has ended too.
    // One with no scoring isn't scored: its endpoint has no scorer
    const scoringId =
      hint !== undefined
        ? hint.scoringId
        : (this.run.read<Record<string, string>>(`workers/${task}/scorings.json`)?.[id] ?? null)
    // The file authorizer reads projected references. Wait for all required
    // records before listing any, including the scoring's own evidence.
    for (const key of [id, ranOk ? scoringId : null, hint?.gateHint?.run, hint?.simScoringId]) {
      const s = key && batchMap?.get(key)
      if (s && !s.folded && (s.refs.length || s.manifestLocator)) return
    }
    const unscored = scoringId === null
    const scoring =
      scoringId && ranOk
        ? await this.scoringFromBatchOrApi(scoringId, batchMap, { endpoint: hint?.endpoint })
        : null
    if (scoringId && ranOk && !scoring?.ended) return
    // the end can be visible a moment before the fold records its results: look again a few times
    const observed = Date.now()
    const first = seen.get(id) ?? observed
    seen.set(id, first)
    // what the scoring reported is the experiment's metrics: a success without any waits for them
    // (a scoring that failed judged nothing, whatever it reported before it did)
    const metrics: Record<string, number> =
      scoring?.outcome === "succeeded" ? { ...scoring.metrics } : {}
    if (scoring?.outcome === "succeeded" && !Object.keys(metrics).length) {
      const since = seen.get(`${id}:score`) ?? observed
      seen.set(`${id}:score`, since)
      if (observed - since < (SITE_METRIC_LOOKS - 1) * SITE_POLL_MS) return
    }
    seen.delete(`${id}:score`)

    const props =
      batched?.research ??
      ((await this.onyx.getEntity(id)) as { props?: Record<string, unknown> }).props ??
      {}
    // Older servers only expose submitted properties after projection.
    if (!props.git_sha && batched && !batched.folded) return

    // its run's kind of unit may be gated (docs/jobs.md, "Gates"): resolve using batch status
    // directly whenever available so we avoid redundant `getEntity` round-trips
    const gate = await this.resolveGate(props, hint?.gateHint ?? null, batchMap).catch(() => null)
    const simScoring = gate
      ? hint !== undefined
        ? hint.simScoringId
        : (this.run.read<Record<string, string>>(`workers/${task}/sims.json`)?.[id] ?? null)
      : null
    let sim: ExperimentResult["sim"]
    if (gate) {
      const scored = simScoring
        ? await this.scoringFromBatchOrApi(simScoring, batchMap, { endpoint: gate.on }).catch(
            () => null
          )
        : null
      let note: string | undefined
      if (simScoring && !gate.failed) {
        // the experiment can end before the gate run's scoring does: the worker is told once
        // that has ended too, so it hears of the experiment once, with everything
        const wait = Math.max(SIM_SCORING_WAIT_MS, 2000 * (scored?.limitS ?? 0))
        if (!scored?.ended) {
          if (observed - first < wait) return
          note = `its scoring there (job ${simScoring}) hadn't ended ${Math.round(wait / 60_000)} min after the experiment did, so its metrics aren't here`
        } else if (scored.outcome !== "succeeded")
          note = `its scoring there failed (${scored.why}): its log is gate/score/${SITE_LOG}`
        else if (!Object.keys(scored.metrics).length) {
          // its metrics are recorded a moment after its end is visible
          const since = seen.get(`${id}:sim`) ?? observed
          seen.set(`${id}:sim`, since)
          if (observed - since < (SITE_METRIC_LOOKS - 1) * SITE_POLL_MS) return
          note = `its scoring there reported no metrics: its log is gate/score/${SITE_LOG}`
        }
      }
      seen.delete(`${id}:sim`)
      sim = {
        on: gate.on,
        outcome: gate.outcome,
        metrics: scored?.metrics ?? {},
        ...(note ? { note } : {}),
      }
    }

    // how it ended, for the worker: as its run did, and as its scoring did when that ran
    const outcome = scoring ? scoring.outcome : job.outcome
    const ok = outcome === "succeeded"
    const list = async (jobId: string): Promise<JobFiles> => {
      const status = batchMap?.get(jobId)
      if (status?.research && !status.refs.length && !status.manifestLocator)
        return { site: null, dir: null, files: [] }
      // A manifest is not permission to bypass the authorized file reader.
      // Retry on the next sweep while projection or storage is unavailable.
      return this.onyx.jobFiles(jobId)
    }
    const listed = await list(id)
    // this machine's own site: its files are on this disk, in the site's state folder where the
    // site said (it has no file server), and are read there. Another machine's are downloaded
    // ONYX_RESEARCH_FILES=storage reads those in the org's storage from there even here (to
    // check that path end to end)
    const fromStorage = process.env.ONYX_RESEARCH_FILES === "storage"
    const local = (l: JobFiles) =>
      l.site !== null &&
      l.site.id === this.siteId &&
      l.dir !== null &&
      !(fromStorage && l.files.some((f) => f.stored))
        ? siteFolder(l.dir)
        : null
    const here = local(listed)
    const why = !ranOk
      ? `${job.failure ?? "failed"}: ${job.reason ?? "no reason given"}`
      : scoring && !ok
        ? `It ran, but its scoring failed (${scoring.why}), so it has no metrics. What the run left is here; the scoring's log is score/${SITE_LOG}.`
        : ""
    const filesDir = join(this.experimentsDir(task), short(id))
    const into = async (jobId: string, l: JobFiles | null, sub: string) => {
      l ??= await list(jobId)
      const dir = join(filesDir, sub)
      const at = local(l)
      const got = at && existsSync(at) ? copyFiles(at, dir) : await this.download(jobId, l, dir)
      return got.map((f) => (sub ? `${sub}/${f}` : f))
    }
    seen.delete(id)
    // what the run left, the record, is the experiment's files, with its scoring's beside them
    // (score/)
    const files = await into(id, listed, "")
    if (scoringId && scoring) files.push(...(await into(scoringId, null, "score")))
    let gateLine = ""
    if (gate) {
      files.push(...(await into(gate.run, null, "gate")))
      if (simScoring && !gate.failed) files.push(...(await into(simScoring, null, "gate/score")))
      if (gate.failed)
        gateLine = `IT DID NOT RUN ON ${String(props.endpoint)}: everything for ${String(props.endpoint)} first runs on ${gate.on}, and this commit's run there failed, so nothing was sent to ${String(props.endpoint)}. Why: ${gate.why}. What it did on ${gate.on} is in gate/ (its log is gate/${SITE_LOG}).\n`
    }
    // the log that says what happened: the gate's run's, when the experiment ended with what it
    // waited on; its scoring's, when that ran; else its own
    const waited = !ranOk && (job.reason ?? "").startsWith("what it waited on")
    const logs = waited ? [`gate/${SITE_LOG}`] : [scoring ? `score/${SITE_LOG}` : SITE_LOG]
    const logAt = logs.find((f) => files.includes(f))
    const log = logAt ? readFileSync(join(filesDir, logAt), "utf8") : ""
    const ran = runFacts(join(filesDir, RUN_FILE), true)
    // a driver may send its log's end with the run: that's the run's, so not when a scoring says more
    const tail =
      gateLine +
      (!scoring && typeof props.log_tail === "string" && props.log_tail ? props.log_tail : log)
    const result: ExperimentResult = {
      id,
      task,
      endpoint: String(props.endpoint ?? "a site's endpoint"),
      commit: String(props.git_sha ?? ""),
      status: outcome,
      outcome,
      metrics,
      kind: String(props.kind ?? "measure"),
      ...(typeof props.measurement === "string" ? { measurement: props.measurement } : {}),
      logTail: (why ? `${why}\n` : "") + tail.slice(-LOG_TAIL),
      ...(ran ? { ran } : {}),
      ...(sim ? { sim } : {}),
      ...(unscored ? { unscored: true } : {}),
      filesDir,
      files,
      endedAt: Date.now(),
    }
    this.state.results[id] = result
    this.saveResult(result)
    this.lastActivity = performance.now()
    this.resultsReady.signal()
    this.run.appendEvent(
      "experiment_ended",
      { endpoint: result.endpoint, outcome, metrics },
      { task, entityId: id }
    )
    this.log(
      `experiment ${short(id)} ended on ${here ? "this machine's site" : (listed.site?.name ?? "a site")}: ${outcome} ${JSON.stringify(metrics)}, ${files.length} files`
    )
  }

  /**
   * Resolve gate run status from already-fetched props + batch status map without extra
   * `getEntity` round-trips when batch status already carries the gate's outcome/reason.
   */
  private async resolveGate(
    props: Record<string, unknown>,
    hint: { run: string; on: string } | null,
    batchMap?: Map<string, BatchJobStatus>
  ) {
    const gateRun = typeof props.gate_run === "string" ? props.gate_run : (hint?.run ?? null)
    if (!gateRun) return null
    const gateOn =
      typeof props.gate_on === "string"
        ? props.gate_on
        : (hint?.on ?? "the kind of unit it's gated on")
    const batched = batchMap?.get(gateRun)
    if (batched) {
      const outcome = String(
        batched.outcome ?? (batched.status === "ended" ? "unknown" : "not ended")
      )
      return {
        run: gateRun,
        on: gateOn,
        outcome,
        failed: outcome === "failed" || outcome === "cancelled",
        why: String(batched.reason ?? batched.failure ?? outcome),
      }
    }
    const g = (await this.onyx.getEntity(gateRun)) as {
      statusClass?: string
      status?: string
      props?: Record<string, unknown>
    }
    const outcome = String(g.statusClass ?? g.status ?? "not ended")
    return {
      run: gateRun,
      on: gateOn,
      outcome,
      failed: outcome === "failed" || outcome === "cancelled",
      why: String(g.props?.failure_reason ?? g.props?.reason ?? outcome),
    }
  }

  /**
   * Resolve scoring job outcome, metrics, and `time_limit_s` from batch status when available,
   * preserving the scoring's time limit (never hardcoding `limitS: 0`) without redundant entity
   * reads once a scoring has already ended.
   */
  private async scoringFromBatchOrApi(
    id: string,
    batchMap?: Map<string, BatchJobStatus>,
    opts: { endpoint?: string; limitS?: number } = {}
  ) {
    const batched = batchMap?.get(id)
    if (batched) {
      const ended = batched.status === "ended"
      const batchLimit = (batched as { timeLimitS?: unknown }).timeLimitS
      let limitS: number
      if (typeof batchLimit === "number" && Number.isFinite(batchLimit) && batchLimit > 0) {
        limitS = batchLimit
      } else if (
        typeof opts.limitS === "number" &&
        Number.isFinite(opts.limitS) &&
        opts.limitS > 0
      ) {
        limitS = opts.limitS
      } else if (this.scoringLimits.has(id)) {
        limitS = this.scoringLimits.get(id)!
      } else {
        const localLimit = opts.endpoint ? (timeLimits(this.run, this.cfg)[opts.endpoint] ?? 0) : 0
        if (!ended) {
          const item = (await this.onyx.getEntity(id).catch(() => null)) as {
            props?: Record<string, unknown>
          } | null
          const entityLimit = item?.props?.time_limit_s
          limitS =
            typeof entityLimit === "number" && Number.isFinite(entityLimit) && entityLimit > 0
              ? entityLimit
              : localLimit
          if (limitS > 0) this.scoringLimits.set(id, limitS)
        } else {
          limitS = localLimit
        }
      }
      if (ended) this.scoringLimits.delete(id)
      return {
        ended,
        outcome: batched.outcome,
        why: `${batched.failure ?? batched.outcome ?? "failed"}: ${batched.reason ?? "no reason given"}`,
        metrics: { ...batched.metrics },
        limitS,
      }
    }
    return this.scoringOf(id)
  }

  /** A scoring (an experiment's, or a gate run's): whether it has ended, how, and its metrics. */
  private async scoringOf(id: string) {
    const job = (await this.onyx.getJob(id)) as {
      state: string
      outcome: string | null
      failure: string | null
      reason: string | null
    }
    const item = (await this.onyx.getEntity(id)) as {
      props?: Record<string, unknown>
      metrics?: { property: string; value: number }[]
    }
    const metrics: Record<string, number> = {}
    for (const m of item.metrics ?? []) metrics[m.property] = m.value
    const limit = item.props?.time_limit_s
    return {
      ended: job.state === "ended",
      outcome: job.outcome,
      why: `${job.failure ?? job.outcome ?? "failed"}: ${job.reason ?? "no reason given"}`,
      metrics,
      limitS: typeof limit === "number" ? limit : 0,
    }
  }

  /** A site's experiment's files, downloaded into dir (downloadFiles): what it got, by path. */
  private download(id: string, list: JobFiles, dir: string): Promise<string[]> {
    return downloadFiles(recordFiles(this.onyx, id, list), dir, (path, why) =>
      this.log(`experiment ${short(id)}: couldn't download ${path}: ${why}`)
    )
  }

  // ------------------------------------------------------------ the var-op (hierarchical per-track)

  private readBoardSafe(): Board {
    try {
      return this.run.read<Board>("board.json") ?? { tracks: [], hypotheses: [] }
    } catch (e) {
      this.log(`board.json: ${(e as Error).message}`)
      return { tracks: [], hypotheses: [] }
    }
  }

  private activeHypotheses(board = this.readBoardSafe(), trackId?: string): number {
    // the ones that want a slot: queued, or a worker working. One waiting on its experiments has none
    return board.hypotheses.filter((h) => {
      if (trackId && h.track !== trackId) return false
      const phase = this.state.workers[h.task]?.phase
      return phase !== "done" && phase !== "waiting"
    }).length
  }

  /** Recompute UCB + velocity + weight slot allocations across tracks. */
  private refreshTrackBudgets(board = this.readBoardSafe()): TrackBudgetAllocation[] {
    const primary = this.cfg.metrics[0]!
    const summaries = summarizeTracksForAllocation(
      board,
      this.state.workers,
      this.state.results,
      primary.key
    )
    this.trackAllocations = allocateTrackBudgets({
      tracks: summaries,
      totalSlots: this.cfg.workers,
      better: primary.better,
    })
    this.lastBudgetAt = Date.now()
    if (this.trackAllocations.length) {
      this.run.appendEvent("budget_allocated", {
        allocations: this.trackAllocations.map((a) => ({
          trackId: a.trackId,
          slots: a.slots,
          score: Number(a.score.toFixed(4)),
        })),
      })
    }
    return this.trackAllocations
  }

  private async varopLoop() {
    while (!this.done()) {
      if (!this.past()) this.planTick()
      await sleep(3000)
    }
  }

  /** One scheduling tick for portfolio vs. per-track planning wakes. */
  private planTick(now = Date.now()) {
    const v = this.state.varop
    const inbox = readdirSync(this.run.path("inbox"))
    const board = this.readBoardSafe()

    // Portfolio-level wake: first wake, user steering inbox, no tracks yet, or periodic portfolio tick.
    // Guarded with `planningTracks.size === 0` so portfolio wakes never race with active per-track
    // planners on `journal.md` / `proposedBefore`, and `!portfolioWanted` prevents new track wakes
    // from starving a waiting portfolio wake.
    const portfolioWanted =
      v.wakes === 0 ||
      inbox.length > 0 ||
      board.tracks.length === 0 ||
      now - v.lastWake > VAROP_TICK_MS
    const portfolioDue = !this.varopBusy && this.planningTracks.size === 0 && portfolioWanted

    if (portfolioDue) {
      this.varopBusy = true
      void this.track(this.wakeVarop(inbox))
        .catch((e: Error) => this.log(`var-op: ${e.message}`))
        .finally(() => (this.varopBusy = false))
    } else if (v.wakes > 0 && board.tracks.length > 0 && !this.varopBusy && !portfolioWanted) {
      // Hierarchical per-track planning concurrency: each active track plans independently
      // against its own strictly bounded frontier digest coordinated by the portfolio allocator
      if (now - this.lastBudgetAt > 30_000 || !this.trackAllocations.length) {
        this.refreshTrackBudgets(board)
      }
      const taskToTrack = new Map<string, string>()
      for (const h of board.hypotheses) taskToTrack.set(h.task, h.track)
      const trackById = new Map(board.tracks.map((t) => [t.id, t]))

      for (const alloc of this.trackAllocations) {
        if (alloc.slots <= 0 || this.planningTracks.has(alloc.trackId)) continue
        const track = trackById.get(alloc.trackId)
        if (!track) continue
        const lastWake = this.trackLastWake.get(track.id) ?? v.lastWake
        const hasUnseen = this.state.unseen.some((t) => taskToTrack.get(t) === track.id)
        const hasNotes =
          (this.state.turnNotes ?? []).some((n) => taskToTrack.get(n.task) === track.id) &&
          now - lastWake > VAROP_NOTES_MS
        const needsWork =
          !v.idle && this.activeHypotheses(board, track.id) < alloc.slots && now - lastWake > 60_000
        if (!hasUnseen && !hasNotes && !needsWork) continue

        // Claim only this track's unseen tasks and turn notes
        const trackSeen: string[] = []
        this.state.unseen = this.state.unseen.filter((t) => {
          if (taskToTrack.get(t) === track.id) {
            trackSeen.push(t)
            return false
          }
          return true
        })
        const trackNotes: TurnNote[] = []
        this.state.turnNotes = (this.state.turnNotes ?? []).filter((n) => {
          if (taskToTrack.get(n.task) === track.id) {
            trackNotes.push(n)
            return false
          }
          return true
        })
        this.save()
        this.planningTracks.add(track.id)
        this.trackLastWake.set(track.id, now)
        void this.track(this.wakeTrackPlanner(track, alloc, trackSeen, trackNotes))
          .catch((e: Error) => this.log(`track planner ${short(track.id)}: ${e.message}`))
          .finally(() => this.planningTracks.delete(track.id))
      }
    }
  }

  private formatWorkerUpdate(seen: string[], notes: TurnNote[]): string[] {
    const parts: string[] = []
    for (const task of seen) {
      const w = this.state.workers[task]
      if (!w) continue
      const exps = w.experiments
        .map((id) => this.state.results[id])
        .filter((r): r is ExperimentResult => !!r)
      const ghostText = this.run.readGhost(w.agent)
      const stopped = w.ended?.outcome !== "succeeded"
      parts.push(
        `## Worker ${short(task)} ${stopped ? "stopped without finishing" : "finished"} hypothesis ${w.hypothesis}: ${w.title ?? ""}\n\n${
          stopped
            ? `Why: ${w.ended?.reason ?? "it didn't say"}.\nIts last message:\n${w.lastText || "(none)"}\n\n`
            : ""
        }${
          exps
            .map(
              (r) =>
                `- experiment ${r.id} (${r.kind ?? "measure"}) ${r.outcome} ${Object.entries(
                  r.metrics
                )
                  .map(([k, x]) => `${k}=${x}`)
                  .join(" ")} @${r.commit}`
            )
            .join("\n") || "- no experiments"
        }\n\n${ghostText ? `Its state:\n${ghostText.slice(0, 2500)}` : "It left no state."}\n\nIts insights: onyx research related --item ${w.hypothesis}`
      )
    }
    const latest = new Map(notes.map((n) => [n.task, n]))
    for (const n of latest.values()) {
      const w = this.state.workers[n.task]
      if (!w || w.phase === "done") continue
      parts.push(
        `## Worker ${short(n.task)} (hypothesis ${w.hypothesis}: ${w.title ?? ""}), still under way, after its turn ${n.turn}\n\n${n.text}`
      )
    }
    return parts
  }

  /**
   * Per-track planning wake: plans hypotheses for one track against its strictly bounded frontier
   * digest, allowing independent tracks to plan in parallel without head-of-line blocking.
   */
  private async wakeTrackPlanner(
    track: TrackRecord,
    allocation: TrackBudgetAllocation,
    seen: string[],
    notes: TurnNote[]
  ) {
    const v = this.state.varop
    const board = this.readBoardSafe()
    const pendingByTask: Record<string, string[]> = {}
    for (const w of Object.values(this.state.workers)) {
      if (w.phase !== "done") pendingByTask[w.task] = this.pendingOf(w.task)
    }
    const digest = buildTrackFrontierDigest({
      track,
      hypotheses: board.hypotheses,
      workers: this.state.workers,
      results: this.state.results,
      pendingByTask,
      metrics: this.cfg.metrics,
      allocatedSlots: allocation.slots,
    })

    const parts: string[] = [
      `Per-track planning wake for track ${track.id} ("${track.name}"). Allocated slot budget: ${allocation.slots} (score ${allocation.score.toFixed(2)}). Propose or adjust hypotheses for THIS track only.`,
      ...this.formatWorkerUpdate(seen, notes),
      `## Track Frontier Digest\n\n${digest.text}`,
      "Propose hypotheses on this track up to its slot budget, update the track if warranted, write a concise journal note, and end your turn.",
    ]
    this.log(
      `track planner (${short(track.id)} "${track.name}", budget=${allocation.slots}): ${seen.length} finished, ${notes.length} turn notes`
    )
    const restore = () => {
      this.state.unseen.unshift(...seen)
      ;(this.state.turnNotes ??= []).unshift(...notes)
      this.save()
    }
    let r: AgentResult
    try {
      r = await (this.opts.runAgent ?? runAgent)({
        agent: this.cfg.agent,
        prompt: varopPrompt(parts.join("\n\n")),
        model: modelFor(this.cfg, "varop"),
        cwd: this.repo,
        env: agentEnv(this.run, this.cfg, v.agent),
        resume: this.state.base.session!,
        fork: true,
        log: this.run.path("logs", `varop-${short(track.id)}.log`),
        signal: this.halt.signal,
        tools: readOnlyTools(["onyx research *"]),
      })
    } catch (err) {
      restore()
      throw err
    }
    if (r.aborted || !r.ok) {
      restore()
      this.trackLastWake.set(track.id, Date.now())
      this.log(
        r.aborted
          ? `track planner ${short(track.id)} stopped mid-turn; updates kept for restart`
          : `track planner ${short(track.id)} failed; updates restored for next wake (${r.text.replace(/\s+/g, " ").slice(0, 200)})`
      )
      return
    }
    this.trackLastWake.set(track.id, Date.now())
    this.log(`track planner ${short(track.id)}: ${r.text.replace(/\s+/g, " ").slice(0, 240)}`)
  }

  private async wakeVarop(inbox: string[]) {
    const v = this.state.varop
    const seen = this.state.unseen.splice(0)
    const notes = (this.state.turnNotes ?? []).splice(0)
    const steered: [file: string, text: string][] = []
    const restore = () => {
      this.state.unseen.unshift(...seen)
      ;(this.state.turnNotes ??= []).unshift(...notes)
      for (const [f, text] of steered) writeFileSync(this.run.path("inbox", f), text)
      this.save()
    }
    v.lastWake = Date.now()
    v.wakes++
    this.save()
    let proposedBefore = 0
    let r: AgentResult
    try {
      proposedBefore = this.readBoardSafe().hypotheses.length
      const parts: string[] = []
      if (v.wakes === 1) parts.push("Your first wake: plan the run.")
      // a refused command can read as the whole shell refused, and a wake that took it so queued
      // nothing (in one run, the first wake's proposals went out as one command with variables in it)
      if (v.refused?.length)
        parts.push(
          `## Refused at your last wake\n\n${v.refused.map((c) => `- \`${c.replace(/\s+/g, " ").slice(0, 300)}\``).join("\n")}\n\nA command with anything but \`onyx research\` in it (a variable assignment, another program) is refused whole. A refused command is refused on its own: \`onyx research\` commands still work.`
        )
      parts.push(...this.formatWorkerUpdate(seen, notes))
      for (const f of inbox) {
        const text = readFileSync(this.run.path("inbox", f), "utf8")
        parts.push(`## The user says\n\n${text}`)
        steered.push([f, text])
        rmSync(this.run.path("inbox", f))
      }
      const journal = this.run.path("journal.md")
      parts.push(
        `## Your journal${
          existsSync(journal)
            ? ` (its latest ${JOURNAL_LINES} lines)\n${readFileSync(journal, "utf8").trim().split("\n").slice(-JOURNAL_LINES).join("\n")}`
            : "\n\n(empty)"
        }`
      )
      const allocations = this.refreshTrackBudgets()
      const digest = buildCampaignFrontierDigest(this.run, this.cfg, { allocations })
      parts.push(`## The board (bounded frontier digest)\n\n${digest.text}`)
      parts.push(
        "Update the board, write in your journal what your next wake needs, and end your turn."
      )
      this.log(
        `var-op wakes (${v.wakes}): ${seen.length} finished, ${notes.length} turn notes, ${inbox.length} messages`
      )
      r = await (this.opts.runAgent ?? runAgent)({
        agent: this.cfg.agent,
        prompt: varopPrompt(parts.join("\n\n")),
        model: modelFor(this.cfg, "varop"),
        cwd: this.repo,
        env: agentEnv(this.run, this.cfg, v.agent),
        // a fresh fork of the base agent at every wake: what it knows is the codebase, the brief and
        // what this wake shows it, so its context doesn't grow over the run
        resume: this.state.base.session!,
        fork: true,
        log: this.run.path("logs", "varop.log"),
        signal: this.halt.signal,
        // it plans: it reads the code and works the board, and workers do the rest
        tools: readOnlyTools(["onyx research *"]),
      })
    } catch (err) {
      restore()
      throw err
    }
    if (r.session) v.session = r.session
    if (r.aborted || !r.ok) {
      // stopped or failed before acting on them: preserve unseen, turn notes, and inbox for next wake
      restore()
      this.log(
        r.aborted
          ? "var-op stopped mid-turn; it sees the same again after a restart"
          : `var-op failed; updates and inbox restored for next wake (${r.text.replace(/\s+/g, " ").slice(0, 200)})`
      )
      return
    }
    v.refused = r.denied
    // When per-track planning is active (eligible tracks exist), portfolio wakes coordinate tracks
    // rather than proposing directly — never set global `v.idle = true` and starve track wakes.
    const boardAfter = this.readBoardSafe()
    const perTrackActive = boardAfter.tracks.some((t) => isTrackEligible(t))
    v.idle = perTrackActive
      ? false
      : !r.denied.length && boardAfter.hypotheses.length === proposedBefore
    this.save()
    this.log(`var-op: ${r.text.replace(/\s+/g, " ").slice(0, 300)}`)
  }
}

export async function runResearch(cfgPath: string, opts: { minutes?: number } = {}) {
  const cfg = loadConfig(cfgPath)
  preflight(cfg)
  const run = runDirFor(cfg)
  try {
    const link = plotLink(run)
    if (link) console.log(`its plot: ${link}`)
    await new Supervisor(cfg, run, opts).start()
  } finally {
    run.close()
  }
}

/** A job's files, copied from this machine's site's folder into a worker's: what was copied, by path. */
/**
 * How a run went, from its record (`_onyx/run.json`, written by the site): how long it took and,
 * of a run a scorer judges (`staged`), what its driver measured. Null from a site that writes none.
 */
export function runFacts(path: string, staged: boolean) {
  if (!existsSync(path)) return null
  try {
    const said = JSON.parse(readFileSync(path, "utf8")) as {
      duration_s?: unknown
      numbers?: unknown
    }
    const numbers: Record<string, number> = {}
    if (staged && said.numbers && typeof said.numbers === "object")
      for (const [k, v] of Object.entries(said.numbers))
        if (typeof v === "number" && Number.isFinite(v)) numbers[k] = v
    return {
      durationS: typeof said.duration_s === "number" ? said.duration_s : null,
      numbers,
      staged,
    }
  } catch {
    return null
  }
}

export interface SiteFile {
  path: string
  sizeBytes: number | null
  url: string | null
  /** its SHA-256, hex, as the site said: what's downloaded is checked against it */
  contentHash?: string | null
  /** it's in the org's storage, and url reads it from there */
  stored?: boolean
}

/**
 * A job's files, from its site's file server through the links the platform signs, into dir: what
 * it downloaded, by path. A file too large, or past the total, is left on the site and listed as
 * such; so is every file of a site that serves none.
 */
export async function downloadFiles(
  list: SiteFile[] | AsyncIterable<SiteFile>,
  dir: string,
  failed: (path: string, why: string) => void
): Promise<string[]> {
  const got: string[] = []
  let total = 0
  for await (const f of list) {
    const path = normalize(f.path)
    if (path.startsWith("..") || path.startsWith("/")) continue
    const size = f.sizeBytes ?? 0
    if (size > SITE_FILE_MAX || total + size > SITE_FILES_MAX) {
      got.push(`${path} (${Math.round(size / 1024)} KB: left on the site, too large)`)
      continue
    }
    if (!f.url) {
      // a site with no file server: its files stay where they are
      got.push(`${path} (left on the site, which serves no files)`)
      continue
    }
    try {
      const res = await fetch(f.url)
      if (!res.ok) throw new Error(`${f.stored ? "storage" : "the site"} answered ${res.status}`)
      const body = Buffer.from(await res.arrayBuffer())
      if (f.contentHash && createHash("sha256").update(body).digest("hex") !== f.contentHash)
        throw new Error("what came isn't what the site recorded (its SHA-256 differs)")
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), body)
      total += body.length
      got.push(path)
    } catch (e) {
      failed(path, (e as Error).message)
    }
  }
  return got
}

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return []
  cpSync(from, to, { recursive: true })
  return readdirSync(to, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => relative(to, join(d.parentPath, d.name)))
    .sort()
}

/** A run's plot in the app (`/items/<campaign>/plot`), once it's set up: null before. */
export function plotLink(run: RunDir): string | null {
  const state = run.read<RunState>("state.json")
  const key = run.read<{ url: string }>("run-key.json")
  return state?.campaign && key?.url
    ? `${key.url.replace(/\/+$/, "")}/items/${state.campaign}/plot`
    : null
}

/**
 * `onyx research plot <config>`: the run's plot in the app, and its hypotheses linked to its
 * campaign (as runs since link them when they're proposed), so an older run's plot has them too.
 */
export async function plot(cfgPath: string): Promise<string> {
  const run = runDirFor(loadConfig(cfgPath))
  try {
    const state = run.read<RunState>("state.json")
    const link = plotLink(run)
    if (!state || !link) throw new Error("no run here yet: run `onyx research setup` first")
    const board = run.read<Board>("board.json")
    const edges = (board?.hypotheses ?? []).map((h) => ({
      rel: "in_campaign",
      src: h.id,
      dst: state.campaign,
    }))
    for (let i = 0; i < edges.length; i += 500)
      await client(run.dir).ingest({ items: [], edges: edges.slice(i, i + 500) })
    return link
  } finally {
    run.close()
  }
}

/**
 * The campaign's time limits: printed, or one endpoint's changed for the experiments sent from now
 * on. The var-op is told at its next wake, and each worker when it's next resumed.
 */
export function limit(cfgPath: string, endpoint?: string, seconds?: string): number {
  const cfg = loadConfig(cfgPath)
  const run = runDirFor(cfg)
  try {
    if (!endpoint) {
      for (const [type, s] of Object.entries(timeLimits(run, cfg))) console.log(`${type}\t${s} s`)
      return 0
    }
    const s = Number(seconds)
    if (!Number.isInteger(s) || s < 1 || s > 86_400) {
      console.error("usage: onyx research limit <config> <endpoint> <seconds, 1 to 86400>")
      return 2
    }
    const { was, now } = setTimeLimit(run, cfg, endpoint, s)
    writeFileSync(
      run.path("inbox", `${Date.now()}-limit.md`),
      `The time limit for each experiment on \`${endpoint}\` is now ${now} s (it was ${was} s): an experiment still running at it is stopped, and fails. It applies to experiments sent from now on.`
    )
    console.log(`${endpoint}: ${was} s -> ${now} s, for experiments sent from now on`)
    return 0
  } finally {
    run.close()
  }
}

/** A message to the var-op from the user or the orchestrator, read when it's next woken. */
export function steer(cfgPath: string, message: string) {
  const inbox = join(runDirPathFor(loadConfig(cfgPath)), "inbox")
  mkdirSync(inbox, { recursive: true })
  writeFileSync(join(inbox, `${Date.now()}.md`), message)
}

// One consumer per latch. A signal during asynchronous work survives until wait().
class Wake {
  private ready = false
  private resume?: () => void
  signal() {
    if (this.resume) this.resume()
    else this.ready = true
  }
  async wait(ms: number) {
    if (this.ready) {
      this.ready = false
      return
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.resume = undefined
        resolve()
      }
      const timer = setTimeout(finish, ms)
      this.resume = finish
    })
  }
}
