/**
 * A run's directory on the user's machine (`<repo>/.onyx-research/<run>/`): the supervisor's state,
 * and a folder per worker that its tool calls write to. Everything the platform needs is on the
 * platform; this is what lets the supervisor pick up where it was after a restart.
 */
import { randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

/** a lock older than this was left by a process that died holding it */
const LOCK_STALE_MS = 30_000
const LOCK_WAIT_MS = 60_000

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export interface WorkerState {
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
  turnNotes?: { task: string; turn: number; text: string }[]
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

export class RunDir {
  constructor(readonly dir: string) {
    for (const d of ["", "workers", "inbox", "bin", "checkouts", "worktrees", "logs", "ghosts"])
      mkdirSync(join(dir, d), { recursive: true })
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
    const p = this.path(file)
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : null
  }

  /**
   * written whole, then renamed: a reader never sees half a file. Each write has a temp file of
   * its own, so two writers at once never share one.
   */
  write(file: string, value: unknown) {
    const p = this.path(file)
    const tmp = `${p}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2))
    renameSync(tmp, p)
  }

  /**
   * Read, change and write a file as one step, under a lock on it: the agents' commands run in
   * processes of their own, often several at once, and each writing back the copy it read would
   * drop the others' changes. `change` runs with the lock held, so it reads the file as it is now:
   * do anything slow (an API call) before, never inside it.
   */
  update<T>(file: string, change: (value: T | null) => T): T {
    const lock = `${this.path(file)}.lock`
    const until = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        closeSync(openSync(lock, "wx"))
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
        const age = (() => {
          try {
            return Date.now() - statSync(lock).mtimeMs
          } catch {
            return 0
          }
        })()
        if (age > LOCK_STALE_MS) rmSync(lock, { force: true })
        else if (Date.now() > until) throw new Error(`${file} is locked (${lock})`)
        else pause(10)
      }
    }
    try {
      const value = change(this.read<T>(file))
      this.write(file, value)
      return value
    } finally {
      rmSync(lock, { force: true })
    }
  }

  state(): RunState {
    const s = this.read<RunState>("state.json")
    if (!s) throw new Error(`no run in ${this.dir}: run setup first`)
    return s
  }
}

/** A run directory named by the environment (agents' tool calls) */
export function runFromEnv(): RunDir {
  const dir = process.env.ONYX_RESEARCH_RUN
  if (!dir) throw new Error("ONYX_RESEARCH_RUN isn't set: this command runs inside a research run")
  return new RunDir(dir)
}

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
