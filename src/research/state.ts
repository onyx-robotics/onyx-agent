/**
 * A run's directory on the user's machine (`<repo>/.onyx-research/<run>/`): SQLite WAL store
 * (`state.db`) for the supervisor's state, board, worker queues, experiment results, events and
 * ghosts, plus folders for logs, worktrees and downloaded experiment files. Legacy `state.json`
 * directories are migrated into `state.db` automatically on first open.
 */
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { ResearchStore, type RunEvent, type RunMetaPatch } from "./store-sqlite"

export { ResearchStore, type RunEvent, type RunMetaPatch } from "./store-sqlite"

export interface TrackRecord {
  id: string
  name: string
  why: string
  status: string
  weight: number
}

export interface HypothesisRecord {
  id: string
  title: string
  track: string
  task: string
  priority: number
  base: string | null
  at: number
  /** a measurement hypothesis: it may change how results are measured */
  measurement?: boolean
}

export interface Board {
  tracks: TrackRecord[]
  hypotheses: HypothesisRecord[]
}

export interface TurnNote {
  task: string
  turn: number
  text: string
}

/** Local admission decision. A timestamp here records a change, not a lease. */
export interface WorkerAdmission {
  campaign: string
  requested: number
  capacity: number
  reason: string | null
  since: number
}

export interface WorkerState {
  waitingSince?: number
  queuedSince?: number
  /** the worker's id: the var-op's worker_task, its first turn */
  task: string
  attempt: number
  hypothesis: string
  /** the hypothesis's title, for its later turns' jobs */
  title?: string
  /** a measurement hypothesis: its worker may change the measurement paths */
  measurement?: boolean
  /** what it said at the end of its latest turn */
  lastText?: string
  /** the commands its latest turn had refused */
  denied?: string[]
  /** how it ended: the var-op is told, a failure with its reason */
  ended?: { outcome: string; reason?: string }
  /** the worker's ai_agent entity */
  agent: string
  session: string | null
  worktree: string
  branch: string
  baseCommit: string
  /** verified remote-reachable ancestor of `baseCommit` (diff base for CAS `props.code`) */
  originBaseCommit?: string
  /** remote branch ref from which `originBaseCommit` is reachable (e.g. `main`) */
  originBaseRef?: string
  /** optional space ID for scoping CAS patch uploads */
  spaceId?: string
  /**
   * running: a turn of its session runs in a slot; waiting: on experiments, holding no slot;
   * queued: its experiments have ended and its next turn is a job in line for a slot; done: reported
   */
  phase: "starting" | "running" | "waiting" | "queued" | "done"
  /**
   * Each turn is a worker_task job, holding its slot only while the turn runs (docs/research.md,
   * "The queue"): the job of the turn running now, or of the one queued. The first is `task`.
   */
  turnJob?: string | null
  /** turns started so far */
  turns?: number
  /** a queued turn's first message, and whether its job has reached the platform */
  nextPrompt?: string
  submitted?: boolean
  /** experiments it has submitted that haven't been shown to it yet */
  pending: string[]
  experiments: string[]
  nudges: number
  /** what it was first told: a worker interrupted before its first turn ended starts from it again */
  prompt?: string
}

export interface ExperimentResult {
  id: string
  task: string
  endpoint: string
  commit: string
  status: string | null
  outcome: string | null
  metrics: Record<string, number>
  /** what it was for (tools.ts EXPERIMENT_KINDS): measure, diagnose, repeat, ablate, variant */
  kind?: string
  /** which measurement it ran with (git.ts measurementOf): only results with the same compare */
  measurement?: string
  logTail: string
  /**
   * about its run, from the record (the site's `_onyx/run.json`): how long it took, and what its
   * driver measured when a scorer judges it. Information, never the experiment's metrics
   */
  ran?: { durationS: number | null; numbers: Record<string, number>; staged: boolean }
  /**
   * its endpoint is gated: the run of the same commit on the gate's kind of unit that came first
   * (docs/jobs.md, "Gates"), how it ended, and its metrics when the campaign scores that endpoint
   */
  sim?: { on: string; outcome: string; metrics: Record<string, number>; note?: string }
  /** its endpoint has no scorer: it's its run alone, with a record and no metrics (stages.ts) */
  unscored?: true
  /** a site's experiment: where its files were downloaded to, and their paths in it */
  filesDir?: string
  files?: string[]
  endedAt: number
}

/**
 * The run's kept records, oldest first, each by the job whose record it is (an experiment is its
 * own run: stages.ts): every experiment that ended and left files, however it ended. By
 * reference only. No folder of this machine is named: the site that runs whatever reads them
 * finds each one, in its own store or the org's storage.
 */
export function recordJobs(results: Record<string, ExperimentResult>): string[] {
  return Object.values(results)
    .filter((r) => (r.files?.length ?? 0) > 0)
    .sort((a, b) => a.endedAt - b.endedAt || a.id.localeCompare(b.id))
    .map((r) => r.id)
}

export interface RunState {
  campaign: string
  /** optional space ID of the campaign (for space-scoped CAS patch uploads) */
  spaceId?: string
  /** the supervisor's own agent (its API key's) */
  supervisor: string
  /** cli: the coding agent its session is of (unset: claude, from before a run could choose) */
  base: { agent: string; session: string | null; cli?: string }
  varop: {
    agent: string
    /** its last wake's session (each wake is a fresh fork of the base agent's) */
    session: string | null
    lastWake: number
    wakes: number
    /** its last wake queued no new hypothesis: a short queue alone doesn't wake it again */
    idle?: boolean
    /** the commands its last wake had refused: its next wake is told */
    refused?: string[]
  }
  startedAt: number
  deadline: number
  workers: Record<string, WorkerState>
  results: Record<string, ExperimentResult>
  /** tasks that ended since the var-op last looked */
  unseen: string[]
  /** what workers said at the end of a turn (mid-hypothesis), since the var-op last looked */
  turnNotes?: TurnNote[]
  /**
   * The runner's journal: every worker's turn it holds (docs/jobs.md, "The runner's protocol"). Kept here
   * so a supervisor that restarts says it still holds them, and carries them on, rather than
   * the platform finding them lost.
   */
  held?: Record<string, HeldJob>
}

export interface HeldJob {
  attempt: number
  /** the worker slot it occupies (worker-1 …) */
  unit: string
  /** a task that's a worker's later turn: the worker it continues (a first turn is its own id) */
  worker?: string
  /** its end, reported and not yet acknowledged: sent again after a restart */
  report?: Record<string, unknown>
}

/** Files kept as plain files on disk (secrets read directly by `platform.ts`). */
const DISK_FILES = new Set(["run-key.json"])

export class RunDir {
  readonly store: ResearchStore

  constructor(readonly dir: string) {
    for (const d of ["", "workers", "inbox", "bin", "checkouts", "worktrees", "logs", "ghosts"])
      mkdirSync(join(dir, d), { recursive: true })
    this.store = new ResearchStore(dir)
  }

  path(...parts: string[]) {
    return join(this.dir, ...parts)
  }

  workerDir(task: string) {
    const d = this.path("workers", task)
    mkdirSync(d, { recursive: true })
    return d
  }

  read<T>(file: string): T | null {
    if (DISK_FILES.has(file)) {
      const p = this.path(file)
      return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : null
    }
    if (file === "state.json") return this.store.readState() as T | null
    if (file === "board.json") return this.store.readBoard() as T | null
    return this.store.getKv<T>(file)
  }

  write(file: string, value: unknown) {
    if (DISK_FILES.has(file)) {
      const p = this.path(file)
      const tmp = `${p}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      writeFileSync(tmp, JSON.stringify(value, null, 2))
      renameSync(tmp, p)
      return
    }
    if (file === "state.json") {
      this.store.writeState(value as RunState)
      return
    }
    if (file === "board.json") {
      this.store.writeBoard(value as Board)
      return
    }
    this.store.setKv(file, value)
  }

  /**
   * Read, modify and write atomically inside a SQLite `BEGIN IMMEDIATE` transaction (zero
   * lockfiles, zero `Atomics.wait` busy-spin). Any stale legacy `.lock` file left by an older
   * version is removed cleanly.
   */
  update<T>(file: string, change: (value: T | null) => T): T {
    // Clean up any legacy lockfile left on disk by an earlier process
    const legacyLock = `${this.path(file)}.lock`
    if (existsSync(legacyLock)) rmSync(legacyLock, { force: true })

    if (DISK_FILES.has(file)) {
      const value = change(this.read<T>(file))
      this.write(file, value)
      return value
    }
    if (file === "state.json") {
      return this.store.updateState(
        change as unknown as (s: RunState | null) => RunState
      ) as unknown as T
    }
    if (file === "board.json") {
      return this.store.updateBoard(change as unknown as (b: Board | null) => Board) as unknown as T
    }
    return this.store.updateKv<T>(file, change)
  }

  state(): RunState {
    const s = this.read<RunState>("state.json")
    if (!s) throw new Error(`no run in ${this.dir}: run setup first`)
    return s
  }

  /** Point-update run-level metadata without rewriting `workers` or `runs` rows. */
  saveMeta(patch: RunMetaPatch) {
    this.store.saveMeta(patch)
  }

  /** Point-update a single worker row. */
  upsertWorker(w: WorkerState) {
    this.store.upsertWorker(w)
  }

  getWorker(task: string): WorkerState | null {
    return this.store.getWorker(task)
  }

  listWorkers(phase?: WorkerState["phase"]): WorkerState[] {
    return this.store.listWorkers(phase)
  }

  /** Point-update a single experiment result row. */
  upsertResult(r: ExperimentResult) {
    this.store.upsertRun(r)
  }

  getResult(id: string): ExperimentResult | null {
    return this.store.getRun(id)
  }

  hasResult(id: string): boolean {
    return this.store.hasRun(id)
  }

  listResults(opts?: { task?: string; limit?: number }): ExperimentResult[] {
    return this.store.listRuns(opts)
  }

  appendEvent(
    kind: string,
    payload: Record<string, unknown>,
    opts?: { task?: string; entityId?: string; createdAt?: number }
  ): number {
    return this.store.appendEvent(kind, payload, opts)
  }

  recentEvents(limit?: number, kind?: string): RunEvent[] {
    return this.store.recentEvents(limit, kind)
  }

  writeGhost(agentId: string, stateText: string) {
    this.store.writeGhost(agentId, stateText)
  }

  readGhost(agentId: string): string | null {
    return this.store.readGhost(agentId)
  }

  isWorkerFinished(task: string): boolean {
    if (this.read<{ state?: string }>(`workers/${task}/finished.json`) !== null) return true
    return existsSync(join(this.dir, "workers", task, "finished.json"))
  }

  markWorkerFinished(task: string, stateId: string) {
    this.write(`workers/${task}/finished.json`, { state: stateId, at: Date.now() })
  }

  close() {
    this.store.close()
  }
}

/** A run directory named by the environment (agents' tool calls) */
export function runFromEnv(): RunDir {
  const dir = process.env.ONYX_RESEARCH_RUN
  if (!dir) throw new Error("ONYX_RESEARCH_RUN isn't set: this command runs inside a research run")
  // opening a run's folder makes it: one that isn't there is a mistake, not a new run
  if (!runExists(dir)) throw new Error(`ONYX_RESEARCH_RUN: there's no research run in ${dir}`)
  return new RunDir(dir)
}

/** Whether a run was set up in this folder (its store, or an older run's files). */
export const runExists = (dir: string) =>
  existsSync(join(dir, "state.db")) || existsSync(join(dir, "state.json"))

/**
 * The base agent's session, to fork the run's agents from: there once setup has run, and of the
 * config's agent (a session of one CLI can't carry on in another).
 */
export function baseSession(state: RunState, cfg: { agent: string }): string {
  if (!state.base.session) throw new Error("no base agent yet: run setup first")
  const cli = state.base.cli ?? "claude"
  if (cli !== cfg.agent)
    throw new Error(
      `the base agent is a ${cli} session and the config's agent is ${cfg.agent}: run onyx research setup again`
    )
  return state.base.session
}
