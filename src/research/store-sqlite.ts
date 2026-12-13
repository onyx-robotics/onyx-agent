/**
 * SQLite-backed ACID store for a research run directory (`<run>/state.db`, WAL mode).
 *
 * Replaces monolithic pretty-printed `state.json` rewrites and `Atomics.wait` busy-spin lockfiles
 * with indexed relational tables (`meta`, `tracks`, `hypotheses`, `workers`, `runs`, `events`,
 * `ghosts`) supporting point updates and concurrent multi-process access via WAL + `busy_timeout`.
 *
 * Runtime compatibility: dynamically loads `bun:sqlite` under Bun and falls back to Node's
 * built-in `node:sqlite` (`DatabaseSync`, Node >= 22.13) so importing or running under Node works
 * without static `bun:` ESM specifiers.
 *
 * Existing run directories that only have legacy JSON files (`state.json`, `board.json`, etc.)
 * are imported atomically ONCE inside a single `BEGIN IMMEDIATE` transaction keyed on a DB
 * metadata flag (never lazily inside read methods).
 */
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"

import type {
  Board,
  ExperimentResult,
  HeldJob,
  HypothesisRecord,
  RunState,
  TrackRecord,
  TurnNote,
  WorkerState,
} from "./state"

export interface RunEvent {
  seq: number
  kind: string
  task: string | null
  entityId: string | null
  payload: Record<string, unknown>
  createdAt: number
}

/** Scalar/run-level fields of `RunState` stored in the `meta` table (excluding `workers`/`results`). */
export type RunMetaPatch = Partial<Omit<RunState, "workers" | "results">>

/** Lightweight indexed projection of a run joined to its track (never reads `runs.data`). */
export interface CampaignRunRow {
  trackId: string
  id: string
  task: string
  endpoint: string
  commit: string
  outcome: string | null
  kind: string
  measurement: string | null
  metrics: Record<string, number>
  endedAt: number
}

/** Bounded failure log head for failed runs only (never deserializes full `runs.data`). */
export interface CampaignFailureRow {
  trackId: string
  id: string
  outcome: string
  logHead: string
}

export type SqliteDriverName = "bun:sqlite" | "node:sqlite"

type SqlParam = string | number | null | Uint8Array

interface SqliteConn {
  readonly driver: SqliteDriverName
  exec(sql: string): void
  get<T>(sql: string, params?: SqlParam[]): T | null
  all<T>(sql: string, params?: SqlParam[]): T[]
  run(
    sql: string,
    params?: SqlParam[]
  ): { lastInsertRowid: number | bigint; changes: number | bigint }
  immediate<T>(fn: () => T): T
  close(): void
}

interface BunSqliteStatement {
  get(...params: SqlParam[]): unknown
  all(...params: SqlParam[]): unknown[]
}

interface BunSqliteDatabase {
  exec(sql: string): void
  query(sql: string): BunSqliteStatement
  run(
    sql: string,
    params?: SqlParam[]
  ): { lastInsertRowid: number | bigint; changes: number | bigint }
  transaction<T>(fn: () => T): { immediate(): T }
  close(): void
}

interface NodeSqliteStatement {
  get(...params: SqlParam[]): unknown
  all(...params: SqlParam[]): unknown[]
  run(...params: SqlParam[]): { lastInsertRowid: number | bigint; changes: number | bigint }
}

interface NodeSqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): NodeSqliteStatement
  close(): void
}

const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
// Non-literal module specifiers prevent `bun build --target=node` from emitting a static
// `import ... from "bun:sqlite"` that fails Node's ESM loader on import.
const BUN_SQLITE_SPEC = ["bun", "sqlite"].join(":")
const NODE_SQLITE_SPEC = ["node", "sqlite"].join(":")

let sqliteOpener: ((dbPath: string) => SqliteConn) | null = null

function getSqliteOpener(): (dbPath: string) => SqliteConn {
  if (sqliteOpener) return sqliteOpener
  const req = createRequire(import.meta.url)
  if (isBunRuntime) {
    const mod = req(BUN_SQLITE_SPEC) as {
      Database: new (path: string, opts?: { create?: boolean }) => BunSqliteDatabase
    }
    sqliteOpener = (dbPath: string): SqliteConn => {
      const db = new mod.Database(dbPath, { create: true })
      return {
        driver: "bun:sqlite",
        exec: (sql) => db.exec(sql),
        get: <T>(sql: string, params: SqlParam[] = []) =>
          (db.query(sql).get(...params) as T | null | undefined) ?? null,
        all: <T>(sql: string, params: SqlParam[] = []) => db.query(sql).all(...params) as T[],
        run: (sql, params = []) => db.run(sql, params),
        immediate: <T>(fn: () => T) => db.transaction(fn).immediate(),
        close: () => db.close(),
      }
    }
    return sqliteOpener
  }

  const mod = req(NODE_SQLITE_SPEC) as {
    DatabaseSync: new (path: string) => NodeSqliteDatabase
  }
  sqliteOpener = (dbPath: string): SqliteConn => {
    const db = new mod.DatabaseSync(dbPath)
    let txDepth = 0
    return {
      driver: "node:sqlite",
      exec: (sql) => db.exec(sql),
      get: <T>(sql: string, params: SqlParam[] = []) =>
        (db.prepare(sql).get(...params) as T | null | undefined) ?? null,
      all: <T>(sql: string, params: SqlParam[] = []) => db.prepare(sql).all(...params) as T[],
      run: (sql, params = []) => db.prepare(sql).run(...params),
      immediate: <T>(fn: () => T) => {
        const depth = txDepth
        if (depth === 0) {
          db.exec("BEGIN IMMEDIATE;")
        } else {
          db.exec(`SAVEPOINT sp_${depth};`)
        }
        txDepth++
        try {
          const out = fn()
          if (depth === 0) {
            db.exec("COMMIT;")
          } else {
            db.exec(`RELEASE SAVEPOINT sp_${depth};`)
          }
          return out
        } catch (err) {
          try {
            if (depth === 0) {
              db.exec("ROLLBACK;")
            } else {
              db.exec(`ROLLBACK TO SAVEPOINT sp_${depth}; RELEASE SAVEPOINT sp_${depth};`)
            }
          } catch {
            // ignore rollback failure if transaction/savepoint was already closed
          }
          throw err
        } finally {
          txDepth--
        }
      },
      close: () => db.close(),
    }
  }
  return sqliteOpener
}

const META_STATE_PRESENT = "__state_present"
const META_BOARD_PRESENT = "__board_present"
const META_STATE_FIELDS = "__state_meta"
const META_LEGACY_MIGRATED = "__legacy_migrated"
const KV_PREFIX = "kv:"

/** Pragmas executed on every SQLite open, strictly in order (`busy_timeout` FIRST!). */
export const SQLITE_INIT_PRAGMAS = [
  "PRAGMA busy_timeout = 5000;",
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = NORMAL;",
] as const

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tracks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  why TEXT NOT NULL,
  status TEXT NOT NULL,
  weight REAL NOT NULL,
  ord INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tracks_status ON tracks(status);

CREATE TABLE IF NOT EXISTS hypotheses (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  track_id TEXT NOT NULL,
  task TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  base TEXT,
  at INTEGER NOT NULL DEFAULT 0,
  measurement INTEGER NOT NULL DEFAULT 0,
  ord INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hypotheses_track ON hypotheses(track_id);
CREATE INDEX IF NOT EXISTS idx_hypotheses_task ON hypotheses(task);

CREATE TABLE IF NOT EXISTS workers (
  task TEXT PRIMARY KEY,
  attempt INTEGER NOT NULL DEFAULT 1,
  hypothesis TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL DEFAULT 'starting',
  agent TEXT NOT NULL DEFAULT '',
  session TEXT,
  worktree TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  base_commit TEXT NOT NULL DEFAULT '',
  turn_job TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workers_phase ON workers(phase);
CREATE INDEX IF NOT EXISTS idx_workers_hypothesis ON workers(hypothesis);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL DEFAULT '',
  endpoint TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  status TEXT,
  outcome TEXT,
  kind TEXT NOT NULL DEFAULT 'measure',
  measurement TEXT,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  ended_at INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task);
CREATE INDEX IF NOT EXISTS idx_runs_endpoint ON runs(endpoint);
CREATE INDEX IF NOT EXISTS idx_runs_outcome ON runs(outcome);
CREATE INDEX IF NOT EXISTS idx_runs_ended_at ON runs(ended_at DESC);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  task TEXT,
  entity_id TEXT,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_kind_seq ON events(kind, seq);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task, seq);

CREATE TABLE IF NOT EXISTS ghosts (
  agent_id TEXT PRIMARY KEY,
  state_text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`

const WORKER_AUX_FILES = [
  "pending.json",
  "endpoints.json",
  "stages.json",
  "scorings.json",
  "sims.json",
  "gates.json",
  "finished.json",
]

function tryReadJson<T>(path: string): T | null {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T
  } catch {
    return null
  }
}

function safeParseMetrics(raw: string): Record<string, number> {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === "object") return parsed as Record<string, number>
  } catch {
    // ignore malformed metrics JSON
  }
  return {}
}

export class ResearchStore {
  readonly dbPath: string
  private db: SqliteConn
  private closed = false

  constructor(readonly dir: string) {
    this.dbPath = join(dir, "state.db")
    this.db = this.openDb()
    this.ensureLegacyMigrated()
  }

  private openDb(): SqliteConn {
    const db = getSqliteOpener()(this.dbPath)
    // CRITICAL: `busy_timeout` MUST be set BEFORE `journal_mode = WAL` so concurrent opens wait
    // instead of crashing with `SQLITE_BUSY` when switching/locking WAL mode.
    for (const pragma of SQLITE_INIT_PRAGMAS) db.exec(pragma)
    db.exec(SCHEMA_SQL)
    return db
  }

  private conn(): SqliteConn {
    if (this.closed) {
      this.db = this.openDb()
      this.closed = false
    }
    return this.db
  }

  /** Execute `fn` inside a `BEGIN IMMEDIATE` ACID write transaction. */
  immediate<T>(fn: () => T): T {
    return this.conn().immediate(fn)
  }

  /** Underlying SQLite driver (`bun:sqlite` under Bun, `node:sqlite` under Node). */
  driverName(): SqliteDriverName {
    return this.conn().driver
  }

  /** Current SQLite journal mode (for diagnostics & tests). */
  journalMode(): string {
    const row = this.conn().get<{ journal_mode: string }>("PRAGMA journal_mode;")
    return String(row?.journal_mode ?? "").toLowerCase()
  }

  /** Current SQLite busy timeout in milliseconds (for diagnostics & tests). */
  busyTimeout(): number {
    const row = this.conn().get<{ timeout?: number; busy_timeout?: number }>("PRAGMA busy_timeout;")
    return Number(row?.timeout ?? row?.busy_timeout ?? 0)
  }

  /** Whether the underlying SQLite handle is currently closed. */
  isClosed(): boolean {
    return this.closed
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  // ---------------------------------------------------------------- meta KV

  private getMetaRaw(key: string): string | null {
    const row = this.conn().get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [key])
    return row ? row.value : null
  }

  private setMetaRaw(key: string, value: string, now = Date.now()) {
    this.conn().run(
      "INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      [key, value, now]
    )
  }

  getKv<T>(file: string): T | null {
    const raw = this.getMetaRaw(`${KV_PREFIX}${file}`)
    return raw !== null ? (JSON.parse(raw) as T) : null
  }

  private setKvUnwrapped(file: string, value: unknown) {
    this.setMetaRaw(`${KV_PREFIX}${file}`, JSON.stringify(value))
  }

  setKv(file: string, value: unknown) {
    this.immediate(() => this.setKvUnwrapped(file, value))
  }

  updateKv<T>(file: string, change: (value: T | null) => T): T {
    return this.immediate(() => {
      const raw = this.getMetaRaw(`${KV_PREFIX}${file}`)
      const current = raw !== null ? (JSON.parse(raw) as T) : null
      const next = change(current)
      this.setKvUnwrapped(file, next)
      return next
    })
  }

  // ---------------------------------------------------------------- state (meta + workers + runs)

  /** Read only run-level metadata (`deadline`, `varop`, etc.) without scanning `workers` or `runs`. */
  readMetaFields(): Record<string, unknown> | null {
    if (this.getMetaRaw(META_STATE_PRESENT) !== "1") return null
    const raw = this.getMetaRaw(META_STATE_FIELDS)
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  }

  hasState(): boolean {
    return this.getMetaRaw(META_STATE_PRESENT) === "1"
  }

  readState(): RunState | null {
    const metaObj = this.readMetaFields()
    if (!metaObj) return null
    const workers: Record<string, WorkerState> = {}
    for (const row of this.conn().all<{ task: string; data: string }>(
      "SELECT task, data FROM workers"
    )) {
      workers[row.task] = JSON.parse(row.data) as WorkerState
    }
    const results: Record<string, ExperimentResult> = {}
    for (const row of this.conn().all<{ id: string; data: string }>("SELECT id, data FROM runs")) {
      results[row.id] = JSON.parse(row.data) as ExperimentResult
    }
    const state = { ...metaObj } as Record<string, unknown>
    if ("workers" in metaObj || Object.keys(workers).length > 0) state.workers = workers
    if ("results" in metaObj || Object.keys(results).length > 0) state.results = results
    return state as unknown as RunState
  }

  writeState(state: RunState) {
    this.immediate(() => this.writeStateUnwrapped(state))
  }

  private writeStateUnwrapped(state: RunState) {
    const now = Date.now()
    const raw = state as unknown as Record<string, unknown>
    const { workers, results, ...rest } = raw
    // Remember whether callers supplied `workers`/`results` keys so partial fixtures round-trip
    const metaPayload: Record<string, unknown> = { ...rest }
    if (workers !== undefined) metaPayload.workers = {}
    if (results !== undefined) metaPayload.results = {}
    this.setMetaRaw(META_STATE_FIELDS, JSON.stringify(metaPayload), now)
    this.setMetaRaw(META_STATE_PRESENT, "1", now)

    const workerMap = (workers as Record<string, WorkerState> | undefined) ?? {}
    const existingWorkerTasks = new Set(
      this.conn()
        .all<{ task: string }>("SELECT task FROM workers")
        .map((r) => r.task)
    )
    for (const task of existingWorkerTasks) {
      if (!(task in workerMap)) this.conn().run("DELETE FROM workers WHERE task = ?", [task])
    }
    for (const [task, w] of Object.entries(workerMap)) {
      this.upsertWorkerUnwrapped(task, w, now)
    }

    const resultMap = (results as Record<string, ExperimentResult> | undefined) ?? {}
    const existingRunIds = new Set(
      this.conn()
        .all<{ id: string }>("SELECT id FROM runs")
        .map((r) => r.id)
    )
    for (const id of existingRunIds) {
      if (!(id in resultMap)) this.conn().run("DELETE FROM runs WHERE id = ?", [id])
    }
    for (const [id, r] of Object.entries(resultMap)) {
      this.upsertRunUnwrapped(id, r)
    }
  }

  updateState(change: (state: RunState | null) => RunState): RunState {
    return this.immediate(() => {
      const current = this.readState()
      const next = change(current)
      this.writeStateUnwrapped(next)
      return next
    })
  }

  /** Point-update run-level metadata (`held`, `varop`, `unseen`, `turnNotes`, `deadline`, etc.) without touching `workers` or `runs`. */
  saveMeta(patch: RunMetaPatch) {
    this.immediate(() => {
      const now = Date.now()
      const current = this.readMetaFields() ?? { workers: {}, results: {} }
      const merged: Record<string, unknown> = { ...current }
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete merged[k]
        else merged[k] = v
      }
      this.setMetaRaw(META_STATE_FIELDS, JSON.stringify(merged), now)
      this.setMetaRaw(META_STATE_PRESENT, "1", now)
    })
  }

  /** Point-update scalar meta fields plus optional `held` journal snapshot. */
  saveHeld(held: Record<string, HeldJob>) {
    this.saveMeta({ held })
  }

  /** Append or replace turn notes in meta. */
  saveTurnNotes(turnNotes: TurnNote[]) {
    this.saveMeta({ turnNotes })
  }

  // ---------------------------------------------------------------- workers (point operations)

  private upsertWorkerUnwrapped(task: string, w: WorkerState, now = Date.now()) {
    const partial = (w ?? {}) as Partial<WorkerState>
    this.conn().run(
      `INSERT INTO workers (task, attempt, hypothesis, phase, agent, session, worktree, branch, base_commit, turn_job, turns, data, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task) DO UPDATE SET
         attempt = excluded.attempt,
         hypothesis = excluded.hypothesis,
         phase = excluded.phase,
         agent = excluded.agent,
         session = excluded.session,
         worktree = excluded.worktree,
         branch = excluded.branch,
         base_commit = excluded.base_commit,
         turn_job = excluded.turn_job,
         turns = excluded.turns,
         data = excluded.data,
         updated_at = excluded.updated_at`,
      [
        task,
        partial.attempt ?? 1,
        partial.hypothesis ?? "",
        partial.phase ?? "starting",
        partial.agent ?? "",
        partial.session ?? null,
        partial.worktree ?? "",
        partial.branch ?? "",
        partial.baseCommit ?? "",
        partial.turnJob ?? null,
        partial.turns ?? 0,
        JSON.stringify(w),
        now,
      ]
    )
  }

  upsertWorker(w: WorkerState) {
    this.immediate(() => this.upsertWorkerUnwrapped(w.task, w))
  }

  getWorker(task: string): WorkerState | null {
    const row = this.conn().get<{ data: string }>("SELECT data FROM workers WHERE task = ?", [task])
    return row ? (JSON.parse(row.data) as WorkerState) : null
  }

  listWorkers(phase?: WorkerState["phase"]): WorkerState[] {
    const rows = phase
      ? this.conn().all<{ data: string }>("SELECT data FROM workers WHERE phase = ?", [phase])
      : this.conn().all<{ data: string }>("SELECT data FROM workers")
    return rows.map((r) => JSON.parse(r.data) as WorkerState)
  }

  /** Indexed scan of `(task, phase)` for all workers without deserializing `workers.data`. */
  listWorkerPhases(): { task: string; phase: WorkerState["phase"] }[] {
    return this.conn().all<{ task: string; phase: WorkerState["phase"] }>(
      "SELECT task, phase FROM workers"
    )
  }

  /** Return only non-done workers (small bounded set, skipping all historical finished workers). */
  listActiveWorkers(): WorkerState[] {
    return this.conn()
      .all<{ data: string }>("SELECT data FROM workers WHERE phase != 'done'")
      .map((r) => JSON.parse(r.data) as WorkerState)
  }

  // ---------------------------------------------------------------- runs / experiments (point operations)

  private upsertRunUnwrapped(id: string, r: ExperimentResult) {
    const partial = (r ?? {}) as Partial<ExperimentResult>
    this.conn().run(
      `INSERT INTO runs (id, task, endpoint, commit_sha, status, outcome, kind, measurement, metrics_json, ended_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         task = excluded.task,
         endpoint = excluded.endpoint,
         commit_sha = excluded.commit_sha,
         status = excluded.status,
         outcome = excluded.outcome,
         kind = excluded.kind,
         measurement = excluded.measurement,
         metrics_json = excluded.metrics_json,
         ended_at = excluded.ended_at,
         data = excluded.data`,
      [
        id,
        partial.task ?? "",
        partial.endpoint ?? "",
        partial.commit ?? "",
        partial.status ?? null,
        partial.outcome ?? null,
        partial.kind ?? "measure",
        partial.measurement ?? null,
        JSON.stringify(partial.metrics ?? {}),
        partial.endedAt ?? 0,
        JSON.stringify(r),
      ]
    )
  }

  upsertRun(r: ExperimentResult) {
    this.immediate(() => this.upsertRunUnwrapped(r.id, r))
  }

  getRun(id: string): ExperimentResult | null {
    const row = this.conn().get<{ data: string }>("SELECT data FROM runs WHERE id = ?", [id])
    return row ? (JSON.parse(row.data) as ExperimentResult) : null
  }

  hasRun(id: string): boolean {
    const row = this.conn().get<{ x: number }>("SELECT 1 as x FROM runs WHERE id = ?", [id])
    return row !== null
  }

  /** Batch PK existence check for pending experiment IDs without scanning `runs`. */
  filterExistingRunIds(ids: string[]): Set<string> {
    const existing = new Set<string>()
    const unique = [...new Set(ids)]
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500)
      const placeholders = chunk.map(() => "?").join(",")
      const rows = this.conn().all<{ id: string }>(
        `SELECT id FROM runs WHERE id IN (${placeholders})`,
        chunk
      )
      for (const r of rows) existing.add(r.id)
    }
    return existing
  }

  // The submission path needs only active wait sets, never historical result payloads.
  pendingCount(): number {
    const row = this.conn().get<{ n: number }>(`SELECT count(*) AS n FROM workers w
      JOIN meta k ON k.key='kv:workers/' || w.task || '/pending.json'
      JOIN json_each(k.value) AS j
      LEFT JOIN runs r ON r.id=j.value
      WHERE w.phase!='done' AND r.id IS NULL`)
    return row!.n
  }

  recordIds(): string[] {
    return this.conn()
      .all<{ id: string }>(
        "SELECT id FROM runs WHERE json_array_length(data,'$.files')>0 ORDER BY ended_at,id"
      )
      .map((r) => r.id)
  }

  listRuns(opts: { task?: string; limit?: number } = {}): ExperimentResult[] {
    if (opts.task && opts.limit) {
      return this.conn()
        .all<{ data: string }>(
          "SELECT data FROM runs WHERE task = ? ORDER BY ended_at DESC, id DESC LIMIT ?",
          [opts.task, opts.limit]
        )
        .map((r) => JSON.parse(r.data) as ExperimentResult)
    }
    if (opts.task) {
      return this.conn()
        .all<{ data: string }>(
          "SELECT data FROM runs WHERE task = ? ORDER BY ended_at ASC, id ASC",
          [opts.task]
        )
        .map((r) => JSON.parse(r.data) as ExperimentResult)
    }
    if (opts.limit) {
      return this.conn()
        .all<{ data: string }>("SELECT data FROM runs ORDER BY ended_at DESC, id DESC LIMIT ?", [
          opts.limit,
        ])
        .map((r) => JSON.parse(r.data) as ExperimentResult)
    }
    return this.conn()
      .all<{ data: string }>("SELECT data FROM runs ORDER BY ended_at ASC, id ASC")
      .map((r) => JSON.parse(r.data) as ExperimentResult)
  }

  /** Candidates only. A matching revision can still need its first
   * judgement if it ran on an endpoint that then had no scorer. */
  rescoreCandidates(measurement: string) {
    return this.conn()
      .all<{
        id: string
        commit_sha: string
        metrics_json: string
      }>(
        `SELECT id, commit_sha, metrics_json FROM runs
        WHERE (measurement IS NOT ? OR json_extract(data, '$.unscored') = 1)
          AND (outcome = 'succeeded' OR
               instr(coalesce(json_extract(data, '$.logTail'), ''), 'what it waited on') = 0)`,
        [measurement]
      )
      .map((r) => ({ id: r.id, commit: r.commit_sha, metrics: safeParseMetrics(r.metrics_json) }))
  }

  /** Board rows include unlinked evidence. Joining through hypotheses would
   * discard results that still belong in the best-per-measurement ranking. */
  boardResults() {
    const rows = this.conn().all<{
      id: string
      commit_sha: string
      outcome: string | null
      kind: string
      measurement: string | null
      metrics_json: string
    }>("SELECT id, commit_sha, outcome, kind, measurement, metrics_json FROM runs")
    return Object.fromEntries(
      rows.map(
        ({ id, commit_sha, outcome, kind, measurement, metrics_json }) =>
          [
            id,
            {
              id,
              commit: commit_sha,
              outcome,
              kind,
              measurement,
              metrics: safeParseMetrics(metrics_json),
            },
          ] as const
      )
    )
  }

  countRuns(): number {
    const row = this.conn().get<{ n: number }>("SELECT COUNT(*) as n FROM runs")
    return Number(row?.n ?? 0)
  }

  /**
   * Indexed campaign-wide (or single-track) query joining `runs` with `hypotheses` over indexed
   * columns only — never reads or deserializes the full `runs.data` blob (`logTail`, `files`, etc.).
   */
  queryCampaignRuns(trackId?: string): CampaignRunRow[] {
    type RawRow = {
      track_id: string
      id: string
      task: string
      endpoint: string
      commit_sha: string
      outcome: string | null
      kind: string
      measurement: string | null
      metrics_json: string
      ended_at: number
    }
    const rows = trackId
      ? this.conn().all<RawRow>(
          `SELECT h.track_id, r.id, r.task, r.endpoint, r.commit_sha, r.outcome, r.kind, r.measurement, r.metrics_json, r.ended_at
           FROM runs r
           INNER JOIN hypotheses h ON h.task = r.task
           WHERE h.track_id = ?
           ORDER BY r.ended_at ASC, r.id ASC`,
          [trackId]
        )
      : this.conn().all<RawRow>(
          `SELECT h.track_id, r.id, r.task, r.endpoint, r.commit_sha, r.outcome, r.kind, r.measurement, r.metrics_json, r.ended_at
           FROM runs r
           INNER JOIN hypotheses h ON h.task = r.task
           ORDER BY r.ended_at ASC, r.id ASC`
        )
    return rows.map((r) => ({
      trackId: r.track_id,
      id: r.id,
      task: r.task,
      endpoint: r.endpoint,
      commit: r.commit_sha,
      outcome: r.outcome,
      kind: r.kind,
      measurement: r.measurement,
      metrics: safeParseMetrics(r.metrics_json),
      endedAt: Number(r.ended_at),
    }))
  }

  /**
   * Indexed query fetching bounded failure log heads (first 256 chars) for failed runs only,
   * avoiding full `runs.data` deserialization across thousands of runs.
   */
  queryCampaignFailureHeads(trackId?: string): CampaignFailureRow[] {
    type RawFail = {
      track_id: string
      id: string
      outcome: string
      log_head: string
    }
    const rows = trackId
      ? this.conn().all<RawFail>(
          `SELECT h.track_id, r.id, r.outcome,
                  substr(COALESCE(json_extract(r.data, '$.logTail'), ''), 1, 256) AS log_head
           FROM runs r
           INNER JOIN hypotheses h ON h.task = r.task
           WHERE h.track_id = ? AND r.outcome IS NOT NULL AND r.outcome != 'succeeded'`,
          [trackId]
        )
      : this.conn().all<RawFail>(
          `SELECT h.track_id, r.id, r.outcome,
                  substr(COALESCE(json_extract(r.data, '$.logTail'), ''), 1, 256) AS log_head
           FROM runs r
           INNER JOIN hypotheses h ON h.task = r.task
           WHERE r.outcome IS NOT NULL AND r.outcome != 'succeeded'`
        )
    return rows.map((r) => ({
      trackId: r.track_id,
      id: r.id,
      outcome: r.outcome,
      logHead: r.log_head ?? "",
    }))
  }

  // ---------------------------------------------------------------- board (tracks + hypotheses)

  readBoard(): Board | null {
    if (this.getMetaRaw(META_BOARD_PRESENT) !== "1") return null
    const tracks = this.conn()
      .all<{ data: string }>("SELECT data FROM tracks ORDER BY ord ASC, id ASC")
      .map((r) => JSON.parse(r.data) as TrackRecord)
    const hypotheses = this.conn()
      .all<{ data: string }>("SELECT data FROM hypotheses ORDER BY ord ASC, at ASC, id ASC")
      .map((r) => JSON.parse(r.data) as HypothesisRecord)
    return { tracks, hypotheses }
  }

  writeBoard(board: Board) {
    this.immediate(() => this.writeBoardUnwrapped(board))
  }

  private writeBoardUnwrapped(board: Board) {
    const now = Date.now()
    const tracks = board.tracks ?? []
    const hypotheses = board.hypotheses ?? []
    this.conn().run("DELETE FROM tracks WHERE id NOT IN (SELECT value FROM json_each(?))", [
      JSON.stringify(tracks.map((t, i) => t.id ?? `track-${i}`)),
    ])
    tracks.forEach((t, i) => {
      const partial = (t ?? {}) as Partial<TrackRecord>
      this.conn().run(
        `INSERT INTO tracks (id, name, why, status, weight, ord, data, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(id) DO UPDATE SET name=excluded.name, why=excluded.why, status=excluded.status, weight=excluded.weight, ord=excluded.ord, data=excluded.data, updated_at=excluded.updated_at WHERE tracks.data<>excluded.data OR tracks.ord<>excluded.ord`,
        [
          partial.id ?? `track-${i}`,
          partial.name ?? "",
          partial.why ?? "",
          partial.status ?? "exploring",
          partial.weight ?? 1,
          i,
          JSON.stringify(t),
          now,
        ]
      )
    })
    this.conn().run("DELETE FROM hypotheses WHERE id NOT IN (SELECT value FROM json_each(?))", [
      JSON.stringify(hypotheses.map((h, i) => h.id ?? `hyp-${i}`)),
    ])
    hypotheses.forEach((h, i) => {
      const partial = (h ?? {}) as Partial<HypothesisRecord>
      this.conn().run(
        `INSERT INTO hypotheses (id, title, track_id, task, priority, base, at, measurement, ord, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(id) DO UPDATE SET title=excluded.title, track_id=excluded.track_id, task=excluded.task, priority=excluded.priority, base=excluded.base, at=excluded.at, measurement=excluded.measurement, ord=excluded.ord, data=excluded.data WHERE hypotheses.data<>excluded.data OR hypotheses.ord<>excluded.ord`,
        [
          partial.id ?? `hyp-${i}`,
          partial.title ?? "",
          partial.track ?? "",
          partial.task ?? "",
          partial.priority ?? 0,
          partial.base ?? null,
          partial.at ?? 0,
          partial.measurement ? 1 : 0,
          i,
          JSON.stringify(h),
        ]
      )
    })
    this.setMetaRaw(META_BOARD_PRESENT, "1", now)
  }

  updateBoard(change: (board: Board | null) => Board): Board {
    return this.immediate(() => {
      const current = this.readBoard()
      const next = change(current)
      this.writeBoardUnwrapped(next)
      return next
    })
  }

  listTracks(status?: string): TrackRecord[] {
    const rows = status
      ? this.conn().all<{ data: string }>(
          "SELECT data FROM tracks WHERE status = ? ORDER BY ord ASC, id ASC",
          [status]
        )
      : this.conn().all<{ data: string }>("SELECT data FROM tracks ORDER BY ord ASC, id ASC")
    return rows.map((r) => JSON.parse(r.data) as TrackRecord)
  }

  listHypotheses(trackId?: string): HypothesisRecord[] {
    const rows = trackId
      ? this.conn().all<{ data: string }>(
          "SELECT data FROM hypotheses WHERE track_id = ? ORDER BY ord ASC, at ASC, id ASC",
          [trackId]
        )
      : this.conn().all<{ data: string }>(
          "SELECT data FROM hypotheses ORDER BY ord ASC, at ASC, id ASC"
        )
    return rows.map((r) => JSON.parse(r.data) as HypothesisRecord)
  }

  // ---------------------------------------------------------------- events

  appendEvent(
    kind: string,
    payload: Record<string, unknown>,
    opts: { task?: string; entityId?: string; createdAt?: number } = {}
  ): number {
    return this.immediate(() => {
      const res = this.conn().run(
        "INSERT INTO events (kind, task, entity_id, payload, created_at) VALUES (?, ?, ?, ?, ?)",
        [
          kind,
          opts.task ?? null,
          opts.entityId ?? null,
          JSON.stringify(payload),
          opts.createdAt ?? Date.now(),
        ]
      )
      return Number(res.lastInsertRowid)
    })
  }

  recentEvents(limit = 50, kind?: string): RunEvent[] {
    type RawEvent = {
      seq: number
      kind: string
      task: string | null
      entity_id: string | null
      payload: string
      created_at: number
    }
    const rows = kind
      ? this.conn().all<RawEvent>(
          "SELECT seq, kind, task, entity_id, payload, created_at FROM events WHERE kind = ? ORDER BY seq DESC LIMIT ?",
          [kind, limit]
        )
      : this.conn().all<RawEvent>(
          "SELECT seq, kind, task, entity_id, payload, created_at FROM events ORDER BY seq DESC LIMIT ?",
          [limit]
        )
    return rows.map((r) => ({
      seq: Number(r.seq),
      kind: r.kind,
      task: r.task,
      entityId: r.entity_id,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
      createdAt: Number(r.created_at),
    }))
  }

  // ---------------------------------------------------------------- ghosts

  writeGhost(agentId: string, stateText: string) {
    this.immediate(() => {
      this.conn().run(
        `INSERT INTO ghosts (agent_id, state_text, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET state_text = excluded.state_text, updated_at = excluded.updated_at`,
        [agentId, stateText, Date.now()]
      )
    })
  }

  readGhost(agentId: string): string | null {
    const row = this.conn().get<{ state_text: string }>(
      "SELECT state_text FROM ghosts WHERE agent_id = ?",
      [agentId]
    )
    return row ? row.state_text : null
  }

  // ---------------------------------------------------------------- atomic one-time legacy migration

  /**
   * Import any legacy JSON/ghost files atomically ONCE inside a single `BEGIN IMMEDIATE`
   * transaction keyed on `META_LEGACY_MIGRATED`. Subsequent opens hit the fast-path read check.
   */
  private ensureLegacyMigrated() {
    if (this.getMetaRaw(META_LEGACY_MIGRATED) === "1") return

    this.immediate(() => {
      if (this.getMetaRaw(META_LEGACY_MIGRATED) === "1") return

      let legacyState: RunState | null = null
      const legacyStatePath = join(this.dir, "state.json")
      if (existsSync(legacyStatePath)) {
        try {
          const parsed = JSON.parse(readFileSync(legacyStatePath, "utf8")) as unknown
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("expected JSON object")
          }
          legacyState = parsed as RunState
        } catch (err) {
          const corruptPath = join(this.dir, "state.json.corrupt")
          try {
            renameSync(legacyStatePath, corruptPath)
          } catch {
            // best-effort quarantine
          }
          console.warn(
            `[onyx] corrupt legacy state.json in ${this.dir}; renamed to ${corruptPath}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
      const legacyBoard = tryReadJson<Board>(join(this.dir, "board.json"))
      const legacyLimits = tryReadJson<Record<string, number>>(join(this.dir, "limits.json"))
      const legacyRescored = tryReadJson<Record<string, string[]>>(join(this.dir, "rescored.json"))

      const workersRoot = join(this.dir, "workers")
      const workerFiles: [string, unknown][] = []
      if (existsSync(workersRoot)) {
        for (const entry of readdirSync(workersRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          for (const name of WORKER_AUX_FILES) {
            const rel = `workers/${entry.name}/${name}`
            const val = tryReadJson<unknown>(join(this.dir, rel))
            if (val !== null) workerFiles.push([rel, val])
          }
        }
      }

      const ghostsRoot = join(this.dir, "ghosts")
      const ghostEntries: [string, string][] = []
      if (existsSync(ghostsRoot)) {
        for (const entry of readdirSync(ghostsRoot, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".md")) continue
          const agentId = entry.name.slice(0, -3)
          ghostEntries.push([agentId, readFileSync(join(ghostsRoot, entry.name), "utf8")])
        }
      }

      const now = Date.now()
      if (legacyState && this.getMetaRaw(META_STATE_PRESENT) !== "1") {
        this.writeStateUnwrapped(legacyState)
      }
      if (legacyBoard && this.getMetaRaw(META_BOARD_PRESENT) !== "1") {
        this.writeBoardUnwrapped(legacyBoard)
      }
      if (legacyLimits && this.getMetaRaw(`${KV_PREFIX}limits.json`) === null) {
        this.setKvUnwrapped("limits.json", legacyLimits)
      }
      if (legacyRescored && this.getMetaRaw(`${KV_PREFIX}rescored.json`) === null) {
        this.setKvUnwrapped("rescored.json", legacyRescored)
      }
      for (const [rel, val] of workerFiles) {
        if (this.getMetaRaw(`${KV_PREFIX}${rel}`) === null) {
          this.setKvUnwrapped(rel, val)
        }
      }
      for (const [agentId, text] of ghostEntries) {
        this.conn().run(
          "INSERT OR IGNORE INTO ghosts (agent_id, state_text, updated_at) VALUES (?, ?, ?)",
          [agentId, text, now]
        )
      }
      this.setMetaRaw(META_LEGACY_MIGRATED, "1", now)
    })
  }
}
