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
import { hostname } from "node:os"
import { dirname, join, normalize, relative } from "node:path"

import {
  JOB_PRIORITY_MAX,
  type JobFiles,
  type RunnerAssignment,
} from "../generated/contracts/contracts"
import type { OnyxClient } from "../sdk"

import { readOnlyTools, runAgent, workerTools } from "./agents"
import {
  loadConfig,
  type LoadedConfig,
  modelFor,
  type ResearchConfig,
  vocabularyOf,
} from "./config"
import { addWorktree, ensureClone, resolveCommit } from "./git"
import { limitsText, setTimeLimit, timeLimits } from "./limits"
import {
  agentItem,
  client,
  RENEW_EVERY_MS,
  renewRunKey,
  runnerClient,
  signIn,
  upsert,
} from "./platform"
import { preflight } from "./preflight"
import { basePrompt, gateText, varopPrompt, workerPrompt } from "./prompts"
import {
  baseSession,
  type ExperimentResult,
  type HeldJob,
  RunDir,
  type RunState,
  type WorkerState,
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
import { boardText, relatedText, type Board } from "./tools"

export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
const short = (id: string) => id.slice(-8)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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

export function runDirFor(cfg: LoadedConfig) {
  return new RunDir(join(cfg.root, ".onyx-research", slug(cfg.name)))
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
  await renewRunKey(run.dir, slug(cfg.name))
  if (!(await declareVocabulary(client(run.dir), cfg, console.log)).length)
    console.log("the org has them all")
}

export async function setup(cfgPath: string) {
  const cfg = loadConfig(cfgPath)
  preflight(cfg)
  const run = runDirFor(cfg)
  // the run's key, for everything it does (docs/auth.md, "Run keys"): its jobs are its own
  await renewRunKey(run.dir, slug(cfg.name))
  const onyx = client(run.dir)
  await declareVocabulary(onyx, cfg, console.log)
  const repo = run.path("repo")
  ensureClone(cfg.remote, repo, cfg.baseBranch)
  writeShim(run)

  const me = await onyx.me()
  const campaign = await upsert(onyx, `run:${slug(cfg.name)}`, {
    type: "campaign",
    name: cfg.name,
    summary: cfg.goal.slice(0, 4000),
    status: "active",
  })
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
  const state: RunState = prior ?? {
    campaign,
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
  console.log(`${r.text}\n\nbase session ${r.session}. Start the run: onyx research run ${cfgPath}`)
}

// ---------------------------------------------------------------- the run

export class Supervisor {
  private state: RunState
  /** the SDK with the run's current key (renewed in the run's directory) */
  private get onyx(): OnyxClient {
    return this.opts.onyx ?? client(this.run.dir, slug(this.cfg.name))
  }
  /**
   * the SDK with the run's runner key, which claims the run's jobs and reports their ends: kept
   * where the run's agents can't read it, and the only key of the run's that can
   */
  private get runnerOnyx(): OnyxClient {
    return this.opts.onyx ?? runnerClient(this.run.dir, slug(this.cfg.name))
  }
  private readonly repo: string
  private readonly journal = new Map<string, HeldJob>()
  private outbox: Record<string, unknown>[] = []
  private readonly running = new Map<string, number>()
  /**
   * Worker slots in use: slot -> the worker whose turn runs in it, exactly while that turn's job
   * is held there. A turn that ends with experiments in flight ends its job, so the platform frees
   * the slot too; the worker's next turn is a new job in the queue (queueTurn).
   */
  private readonly slots = new Map<string, string>()
  private varopBusy = false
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

  constructor(
    private readonly cfg: LoadedConfig,
    private readonly run: RunDir,
    /**
     * minutes: resumed with this many more to propose (`onyx research run --minutes`); onyx: the
     * platform, in place of the run's keys' clients (tests)
     */
    private readonly opts: { minutes?: number; onyx?: OnyxClient } = {}
  ) {
    this.state = run.state()
    this.repo = run.path("repo")
  }

  private save() {
    this.state.held = Object.fromEntries(this.journal)
    this.run.write("state.json", this.state)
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
    if (existsSync(join(this.run.workerDir(task), "finished.json")))
      return this.endTask(task, "succeeded")
    this.slots.set(h.unit, task)
    if (this.pendingOf(task).length) return this.waitOnExperiments(task)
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
        await renewRunKey(this.run.dir, slug(this.cfg.name)).catch((e: Error) =>
          this.log(`renewing the run key: ${e.message}`)
        )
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
    for (const sig of ["SIGINT", "SIGTERM"] as const)
      process.on(sig, () => {
        this.stopping = true
        this.halt.abort()
      })
    writeShim(this.run)
    // a fresh run key (the same run's agent and runner as before a restart), then renewed hourly
    await renewRunKey(this.run.dir, slug(this.cfg.name))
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

  private slotKeys() {
    return Array.from({ length: this.cfg.workers }, (_, i) => `worker-${i + 1}`)
  }

  /**
   * Each worker slot is a unit of its own (worker-1 …), free while no turn's job is held in it.
   * The queue fills it: a worker's next turn first (TURN_PRIORITY), then the var-op's hypotheses.
   * Past the deadline, once the hypotheses still queued are cancelled, slots take only later turns.
   */
  private units(): { key: string; type: string; name: string; capacity: number; free: number }[] {
    // Backpressure: while every endpoint has EXPERIMENT_BACKLOG times what it runs at once in
    // experiments queued and not ended, slots take no turn until some end. A worker waiting on its
    // experiments holds no slot, so without it each free slot starts another hypothesis whose
    // experiments join the line: in one run 182 waited on 8 bench slots, most never to run before
    // the run's end. Endpoint by endpoint, by what each really runs at once (backpressure)
    const offering = (!this.past() || this.queueClosed) && !this.heldBack()
    return [
      ...this.slotKeys().map((key, i) => ({
        key,
        type: "agent_worker",
        name: `${hostname()} worker ${i + 1}`,
        capacity: 1,
        free: offering && !this.slots.has(key) ? 1 : 0,
      })),
    ]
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
  private heldBack(): boolean {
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
    return holding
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
      const sent = this.outbox
      this.outbox = []
      try {
        const res = await this.runnerOnyx.runnerSync({
          instance: this.instance,
          version: "research-0.1",
          units: this.units(),
          held: this.heldList(),
          reports: sent,
        })
        for (const r of res.rejected) this.log(`report rejected: ${r.reason}`)
        // acknowledged: the ends it sent are the platform's now
        for (const r of sent) if (r.state === "ended") this.release(String(r.id))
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
          this.slots.set(a.unit, worker)
          const work = worker === a.id ? this.startWorker(a) : this.continueWorker(a, worker)
          this.track(work).catch((e: Error) => {
            if (this.slots.get(a.unit) === worker) this.slots.delete(a.unit)
            this.log(`turn ${short(a.id)} failed: ${e.message}`)
            this.end(a.id, "failed", { failure: "infra", reason: e.message.slice(0, 900) })
          })
        }
        wait = res.assign.length || sent.length ? 200 : Math.min(res.nextInMs, 2000)
      } catch (e) {
        // not acknowledged: sent again, ahead of what's come since
        this.outbox = [...sent, ...this.outbox]
        this.log(`sync: ${(e as Error).message}`)
      }
      await sleep(wait)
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
            }
            this.save()
          })
          .catch((e: Error) => this.log(`cancelling queued turns: ${e.message}`))
    }
    // the last sync: what ended goes in, and it leaves, so its slots are archived (but one still
    // holding a turn cut short, which the restart takes back up). What it acknowledges leaves the
    // journal, as in any sync
    const sent = this.outbox
    this.outbox = []
    await this.runnerOnyx
      .runnerSync({
        instance: this.instance,
        units: this.units(),
        held: this.heldList(),
        reports: sent,
        leaving: true,
      })
      .then(() => {
        for (const r of sent) if (r.state === "ended") this.release(String(r.id))
      })
      .catch((e: Error) => this.log(`the last sync: ${e.message}`))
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
    this.running.set(h.unit, Math.max(0, (this.running.get(h.unit) ?? 1) - 1))
    this.save()
  }

  /** What it holds, as a sync says it: the jobs whose end isn't acknowledged yet aren't held. */
  private heldList() {
    return [...this.journal.entries()]
      .filter(([, h]) => !h.report)
      .map(([id, h]) => ({ id, attempt: h.attempt }))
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
    const h = (await this.onyx.getEntity(hypothesis)) as { name?: string; summary?: string | null }
    ensureClone(this.cfg.remote, this.repo, this.cfg.baseBranch)
    let baseCommit: string
    try {
      baseCommit = resolveCommit(this.repo, String(a.props.base_commit ?? this.cfg.baseBranch))
    } catch {
      baseCommit = resolveCommit(this.repo, this.cfg.baseBranch)
    }
    const agent = await upsert(
      this.onyx,
      `agent:${slug(this.cfg.name)}:worker:${task}`,
      agentItem(this.cfg.name, `worker ${short(task)}`, "worker", this.cfg, "worker")
    )
    await this.onyx
      .ingest({ edges: [{ rel: "performed_by", src: task, dst: agent }] })
      .catch(() => undefined)
    const branch = `research/${slug(this.cfg.name)}/${short(task)}`
    const worktree = this.run.path("worktrees", short(task))
    addWorktree(this.repo, worktree, branch, baseCommit)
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
      phase: "running",
      pending: [],
      experiments: [],
      nudges: 0,
    }
    this.state.workers[task] = w
    this.save()
    w.prompt = await this.firstPrompt(w, h.summary ?? a.summary ?? undefined)
    this.save()
    this.log(`worker ${short(task)} starts in ${a.unit}: ${h.name ?? a.name}`)
    await this.workerTurn(task, w.prompt, true, a.unit)
  }

  /** A worker's later turn, given a slot by the queue: its session resumes there. */
  private async continueWorker(a: RunnerAssignment, task: string) {
    const w = this.state.workers[task]
    if (!w || w.phase !== "queued" || w.turnJob !== a.id || !w.nextPrompt) {
      // a turn its worker no longer waits for (sent again, or the worker has ended): let it go
      if (this.slots.get(a.unit) === task) this.slots.delete(a.unit)
      this.end(a.id, "cancelled", { reason: "its worker isn't waiting for this turn" })
      return
    }
    this.started(a.id)
    w.turns = (w.turns ?? 1) + 1
    const prompt = w.nextPrompt
    w.nextPrompt = undefined
    this.save()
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
    this.slots.set(slot, task)
    this.save()
    const r = await runAgent({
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
      this.save()
      this.log(`worker ${short(task)} stopped mid-turn; a restart carries it on`)
      return
    }
    // what it said at the end of the turn goes to the var-op at its next wake, so a finding
    // mid-hypothesis reaches the run without waiting for the worker to finish (a finish is
    // reported as one, with the worker's state)
    if (r.text.trim() && !existsSync(join(this.run.workerDir(task), "finished.json")))
      (this.state.turnNotes ??= []).push({
        task,
        turn: w.turns ?? 1,
        text: r.text.trim().slice(0, TURN_NOTE_MAX),
      })
    this.save()
    await this.afterTurn(task, r.ok ? null : r.text, slot)
  }

  /** End the worker's turn job: the platform frees its slot, and so does this. */
  private endTurn(task: string, outcome: string, extra: Record<string, unknown> = {}) {
    const w = this.state.workers[task]!
    for (const [slot, t] of this.slots) if (t === task) this.slots.delete(slot)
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
    this.save()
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
      this.save()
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
    this.save()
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
    if (existsSync(join(this.run.workerDir(task), "finished.json")))
      return this.endTask(task, "succeeded")
    if (this.pendingOf(task).length) return this.waitOnExperiments(task)
    // a worker whose command was refused can take it for its whole shell refused, and stop: say
    // which was refused, and that the rest works (in one run, 3 of 25 hypotheses ended so)
    const refused = (w.denied ?? []).map((c) => `\`${c.replace(/\s+/g, " ").slice(0, 200)}\``)
    const refusedWords = refused.length
      ? ` These commands were refused: ${refused.join("; ")}. A refused command is refused on its own: the rest of your shell still works, \`onyx research\` included, and \`onyx research experiment\` commits and pushes your worktree for you.`
      : ""
    if (w.nudges < 2 && w.session) {
      w.nudges++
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
    this.save()
    this.log(`worker ${short(task)} ${outcome} after ${w.experiments.length} experiments`)
  }

  /**
   * Workers waiting on experiments: once all of theirs have ended, the next turn (with their
   * results) goes in the queue (queueTurn). One that couldn't be sent is sent again.
   */
  private async waitingLoop() {
    while (!this.done()) {
      for (const w of Object.values(this.state.workers)) {
        if (w.phase === "queued" && !w.submitted) {
          await this.queueTurn(w).catch((e: Error) =>
            this.log(`worker ${short(w.task)}: queueing its next turn: ${e.message}`)
          )
          continue
        }
        if (w.phase !== "waiting") continue
        const pending = this.pendingOf(w.task)
        if (!pending.every((id) => this.state.results[id])) continue
        w.pending = []
        w.experiments.push(...pending)
        const digest = pending.map((id) => this.describe(this.state.results[id]!)).join("\n\n")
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
        w.turnJob = null
        w.submitted = false
        this.save()
        this.run.write(`workers/${w.task}/pending.json`, [])
        await this.queueTurn(w).catch((e: Error) =>
          this.log(`worker ${short(w.task)}: queueing its next turn: ${e.message}`)
        )
      }
      await sleep(2000)
    }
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
   * platform: each pending one is looked up until it has ended and its record has its metrics.
   */
  private async siteLoop() {
    const seen = new Map<string, number>() // ended, but its record not yet complete: looks so far
    while (!this.done()) {
      for (const w of Object.values(this.state.workers)) {
        if (w.phase === "done") continue
        for (const id of this.pendingOf(w.task)) {
          if (this.state.results[id] || this.journal.has(id)) continue
          await this.siteResult(id, w.task, seen).catch((e: Error) =>
            this.log(`experiment ${short(id)}: ${e.message}`)
          )
        }
      }
      await sleep(SITE_POLL_MS)
    }
  }

  private async siteResult(id: string, task: string, seen: Map<string, number>) {
    const job = (await this.onyx.getJob(id)) as {
      attempt: number
      state: string
      outcome: string | null
      failure: string | null
      reason: string | null
    }
    if (job.state !== "ended") return
    const item = (await this.onyx.getEntity(id)) as { props: Record<string, unknown> }
    const props = item.props ?? {}
    const ranOk = job.outcome === "succeeded"
    // the experiment is its run (stages.ts). Its scoring is a job of its own after it, noted when
    // it was submitted (tools.ts): the worker hears of the experiment once that has ended too.
    // One with no scoring isn't scored: its endpoint has no scorer
    const scoringId =
      this.run.read<Record<string, string>>(`workers/${task}/scorings.json`)?.[id] ?? null
    const unscored = scoringId === null
    const scoring = scoringId && ranOk ? await this.scoringOf(scoringId) : null
    if (scoringId && ranOk && !scoring?.ended) return
    // the end can be visible a moment before the fold records its results: look again a few times
    const looks = (seen.get(id) ?? 0) + 1
    seen.set(id, looks)
    // what the scoring reported is the experiment's metrics: a success without any waits for them
    // (a scoring that failed judged nothing, whatever it reported before it did)
    const metrics: Record<string, number> =
      scoring?.outcome === "succeeded" ? { ...scoring.metrics } : {}
    if (scoring?.outcome === "succeeded" && !Object.keys(metrics).length) {
      const since = (seen.get(`${id}:score`) ?? 0) + 1
      seen.set(`${id}:score`, since)
      if (since < SITE_METRIC_LOOKS) return
    }
    seen.delete(`${id}:score`)
    // how it ended, for the worker: as its run did, and as its scoring did when that ran
    const outcome = scoring ? scoring.outcome : job.outcome
    const ok = outcome === "succeeded"
    const listed = await this.onyx.jobFiles(id).catch((e: Error) => {
      this.log(`experiment ${short(id)}: its files: ${e.message}`)
      return { site: null, dir: null, files: [] } as JobFiles
    })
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
    const into = async (job: string, l: JobFiles | null, sub: string) => {
      l ??= await this.onyx.jobFiles(job).catch(() => ({ site: null, dir: null, files: [] }))
      const dir = join(filesDir, sub)
      const at = local(l)
      const got = at ? copyFiles(at, dir) : await this.download(job, l.files, dir)
      return got.map((f) => (sub ? `${sub}/${f}` : f))
    }
    // its run's kind of unit may be gated (docs/jobs.md, "Gates"): the app then put the run
    // behind a run of the same commit on the gate's kind, and says which on the run. That run's
    // scoring, when the campaign has that endpoint, is a job of this run's own (tools.ts)
    const gate = await this.gateOf(id).catch(() => null)
    const simScoring = gate
      ? (this.run.read<Record<string, string>>(`workers/${task}/sims.json`)?.[id] ?? null)
      : null
    let sim: ExperimentResult["sim"]
    if (gate) {
      const scored = simScoring ? await this.scoringOf(simScoring).catch(() => null) : null
      let note: string | undefined
      if (simScoring && !gate.failed) {
        // the experiment can end before the gate run's scoring does: the worker is told once
        // that has ended too, so it hears of the experiment once, with everything
        const wait = Math.max(SIM_SCORING_WAIT_MS, 2000 * (scored?.limitS ?? 0))
        if (!scored?.ended) {
          if (looks * SITE_POLL_MS < wait) return
          note = `its scoring there (job ${simScoring}) hadn't ended ${Math.round(wait / 60_000)} min after the experiment did, so its metrics aren't here`
        } else if (scored.outcome !== "succeeded")
          note = `its scoring there failed (${scored.why}): its log is gate/score/${SITE_LOG}`
        else if (!Object.keys(scored.metrics).length) {
          // its metrics are recorded a moment after its end is visible
          const since = (seen.get(`${id}:sim`) ?? 0) + 1
          seen.set(`${id}:sim`, since)
          if (since < SITE_METRIC_LOOKS) return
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
    this.state.results[id] = {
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
    this.save()
    this.log(
      `experiment ${short(id)} ended on ${here ? "this machine's site" : (listed.site?.name ?? "a site")}: ${outcome} ${JSON.stringify(metrics)}, ${files.length} files`
    )
  }

  /**
   * The run the app put in front of a run whose kind of unit is gated (docs/jobs.md, "Gates"):
   * on which kind, and how it ended.
   */
  private async gateOf(run: string) {
    const item = (await this.onyx.getEntity(run)) as { props: Record<string, unknown> }
    const p = item.props ?? {}
    if (typeof p.gate_run !== "string") return null
    const g = (await this.onyx.getEntity(p.gate_run)) as {
      statusClass?: string
      status?: string
      props: Record<string, unknown>
    }
    const outcome = String(g.statusClass ?? g.status ?? "not ended")
    return {
      run: p.gate_run,
      on: String(p.gate_on ?? "the kind of unit it's gated on"),
      outcome,
      failed: outcome === "failed" || outcome === "cancelled",
      why: String(g.props?.failure_reason ?? g.props?.reason ?? outcome),
    }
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
  private download(id: string, list: SiteFile[], dir: string): Promise<string[]> {
    return downloadFiles(list, dir, (path, why) =>
      this.log(`experiment ${short(id)}: couldn't download ${path}: ${why}`)
    )
  }

  // ------------------------------------------------------------ the var-op

  private activeHypotheses(): number {
    let b: Board
    try {
      b = this.run.read<Board>("board.json") ?? { tracks: [], hypotheses: [] }
    } catch (e) {
      // the var-op's file, unreadable: it'll be told when it next runs `board`; the run goes on
      this.log(`board.json: ${(e as Error).message}`)
      return 0
    }
    // the ones that want a slot: queued, or a worker working. One waiting on its experiments has none
    return b.hypotheses.filter((h) => {
      const phase = this.state.workers[h.task]?.phase
      return phase !== "done" && phase !== "waiting"
    }).length
  }

  private async varopLoop() {
    while (!this.done()) {
      if (!this.varopBusy && !this.past()) {
        const v = this.state.varop
        const inbox = readdirSync(this.run.path("inbox"))
        const now = Date.now()
        const due =
          // its first wake plans the run
          v.wakes === 0 ||
          this.state.unseen.length > 0 ||
          inbox.length > 0 ||
          // workers' findings mid-hypothesis: batched, not once per turn
          ((this.state.turnNotes?.length ?? 0) > 0 && now - v.lastWake > VAROP_NOTES_MS) ||
          // a short queue, unless its last wake chose to queue nothing: then only an event or
          // the tick wakes it (no point waking it to say nothing changed)
          (!v.idle && this.activeHypotheses() < this.cfg.workers && now - v.lastWake > 60_000) ||
          now - v.lastWake > VAROP_TICK_MS
        if (due) {
          this.varopBusy = true
          void this.track(this.wakeVarop(inbox))
            .catch((e: Error) => this.log(`var-op: ${e.message}`))
            .finally(() => (this.varopBusy = false))
        }
      }
      await sleep(3000)
    }
  }

  private async wakeVarop(inbox: string[]) {
    const v = this.state.varop
    const seen = this.state.unseen.splice(0)
    const notes = (this.state.turnNotes ?? []).splice(0)
    v.lastWake = Date.now()
    v.wakes++
    this.save()
    const proposedBefore = this.run.read<Board>("board.json")?.hypotheses.length ?? 0
    const steered: [file: string, text: string][] = []
    const parts: string[] = []
    if (v.wakes === 1) parts.push("Your first wake: plan the run.")
    // a refused command can read as the whole shell refused, and a wake that took it so queued
    // nothing (in one run, the first wake's proposals went out as one command with variables in it)
    if (v.refused?.length)
      parts.push(
        `## Refused at your last wake\n\n${v.refused.map((c) => `- \`${c.replace(/\s+/g, " ").slice(0, 300)}\``).join("\n")}\n\nA command with anything but \`onyx research\` in it (a variable assignment, another program) is refused whole. A refused command is refused on its own: \`onyx research\` commands still work.`
      )
    for (const task of seen) {
      const w = this.state.workers[task]
      if (!w) continue
      const exps = w.experiments
        .map((id) => this.state.results[id])
        .filter((r): r is ExperimentResult => !!r)
      const ghost = this.run.path("ghosts", `${w.agent}.md`)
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
        }\n\n${existsSync(ghost) ? `Its state:\n${readFileSync(ghost, "utf8").slice(0, 2500)}` : "It left no state."}\n\nIts insights: onyx research related --item ${w.hypothesis}`
      )
    }
    // the latest from each worker still under way: what it said as its turn ended
    const latest = new Map(notes.map((n) => [n.task, n]))
    for (const n of latest.values()) {
      const w = this.state.workers[n.task]
      if (!w || w.phase === "done") continue
      parts.push(
        `## Worker ${short(n.task)} (hypothesis ${w.hypothesis}: ${w.title ?? ""}), still under way, after its turn ${n.turn}\n\n${n.text}`
      )
    }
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
    parts.push(`## The board\n\n${boardText(this.run, this.cfg)}`)
    parts.push(
      "Update the board, write in your journal what your next wake needs, and end your turn."
    )
    this.log(
      `var-op wakes (${v.wakes}): ${seen.length} finished, ${notes.length} turn notes, ${inbox.length} messages`
    )
    const r = await runAgent({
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
    if (r.session) v.session = r.session
    if (r.aborted) {
      // stopped before it could act on them: what it was shown waits for its next wake, after a restart
      this.state.unseen.unshift(...seen)
      ;(this.state.turnNotes ??= []).unshift(...notes)
      for (const [f, text] of steered) writeFileSync(this.run.path("inbox", f), text)
      this.save()
      this.log("var-op stopped mid-turn; it sees the same again after a restart")
      return
    }
    v.refused = r.denied
    // it chose to queue nothing: a short queue alone won't wake it again, an event will. Not when a
    // command was refused: it may not have chosen to, and its next wake is told what was refused
    v.idle =
      !r.denied.length &&
      (this.run.read<Board>("board.json")?.hypotheses.length ?? 0) === proposedBefore
    this.save()
    this.log(`var-op: ${r.text.replace(/\s+/g, " ").slice(0, 300)}`)
  }
}

export async function runResearch(cfgPath: string, opts: { minutes?: number } = {}) {
  const cfg = loadConfig(cfgPath)
  preflight(cfg)
  const run = runDirFor(cfg)
  const link = plotLink(run)
  if (link) console.log(`its plot: ${link}`)
  await new Supervisor(cfg, run, opts).start()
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
  list: SiteFile[],
  dir: string,
  failed: (path: string, why: string) => void
): Promise<string[]> {
  const got: string[] = []
  let total = 0
  for (const f of list) {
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
}

/**
 * The campaign's time limits: printed, or one endpoint's changed for the experiments sent from now
 * on. The var-op is told at its next wake, and each worker when it's next resumed.
 */
export function limit(cfgPath: string, endpoint?: string, seconds?: string): number {
  const cfg = loadConfig(cfgPath)
  const run = runDirFor(cfg)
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
}

/** A message to the var-op from the user or the orchestrator, read when it's next woken. */
export function steer(cfgPath: string, message: string) {
  const run = runDirFor(loadConfig(cfgPath))
  writeFileSync(run.path("inbox", `${Date.now()}.md`), message)
}
