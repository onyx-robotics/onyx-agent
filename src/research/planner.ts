/**
 * Hierarchical per-track var-op planning:
 *
 * 1. `buildTrackFrontierDigest`: produces a high-signal, strictly size-bounded frontier digest
 *    for a single track (top-K best runs per metric, recent M outcomes, active hypotheses, and
 *    clustered failure summaries) so var-op prompts stay O(1) even with thousands of runs.
 * 2. `buildCampaignFrontierDigest`: produces a strictly size-bounded portfolio overview across
 *    all tracks for campaign-level planning wakes by querying SQLite indexed columns directly in
 *    O(N + H + T) without full `runs.data` deserialization or O(T × N) scans.
 * 3. `allocateTrackBudgets`: lightweight portfolio allocator balancing worker slots across active
 *    tracks by UCB1 exploration + recent improvement velocity + exploitation + track weights.
 */
import type { LoadedConfig, ResearchConfig } from "./config"
import { limitsText, timeLimits } from "./limits"
import type {
  Board,
  ExperimentResult,
  HypothesisRecord,
  RunDir,
  TrackRecord,
  WorkerState,
} from "./state"
import type { CampaignFailureRow, CampaignRunRow } from "./store-sqlite"

export const DEFAULT_TRACK_DIGEST_MAX_CHARS = 8_000
export const DEFAULT_CAMPAIGN_DIGEST_MAX_CHARS = 16_000
export const DEFAULT_TOP_K = 5
export const DEFAULT_RECENT_M = 10
const DEFAULT_MAX_ACTIVE_HYPOTHESES = 20
const DEFAULT_MAX_FAILURE_CLUSTERS = 6
const TRUNCATION_SUFFIX = "\n... (truncated to budget)"

const INACTIVE_TRACK_STATUSES = new Set(["closed", "paused", "archived", "abandoned", "done"])

/** Whether a track is active and eligible to receive worker slot budgets. */
export function isTrackEligible(track: Pick<TrackRecord, "status" | "weight">): boolean {
  return !INACTIVE_TRACK_STATUSES.has(track.status.toLowerCase()) && track.weight > 0
}

const short = (id: string) => id.slice(-8)

function fmtNum(v: number): string {
  return Number.isFinite(v) ? String(+v.toPrecision(4)) : String(v)
}

function fmtMetrics(metrics: Record<string, number>, maxKeys = 6): string {
  const entries = Object.entries(metrics)
  if (!entries.length) return ""
  const shown = entries
    .slice(0, maxKeys)
    .map(([k, v]) => `${k}=${fmtNum(v)}`)
    .join(" ")
  return entries.length > maxKeys ? `${shown} (+${entries.length - maxKeys})` : shown
}

/** Normalize an experiment's failure signature so repetitive crashes cluster cleanly. */
function failureSignatureFromHead(outcome: string | null, logHead: string): string {
  const firstLine =
    logHead
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? ""
  const clean = firstLine
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{8,40}\b/gi, "<id>")
    .replace(/\b\d+(\.\d+)?\b/g, "<n>")
    .slice(0, 120)
  return clean ? `${outcome ?? "failed"}: ${clean}` : (outcome ?? "failed")
}

/** Enforce a strict maximum character budget, truncating cleanly at line boundaries when possible. */
export function enforceCharBudget(
  text: string,
  maxChars: number
): { text: string; truncated: boolean } {
  const cap = Math.max(0, Math.floor(maxChars))
  if (text.length <= cap) return { text, truncated: false }
  if (cap <= TRUNCATION_SUFFIX.length) {
    return { text: text.slice(0, cap), truncated: true }
  }
  const keep = cap - TRUNCATION_SUFFIX.length
  const slice = text.slice(0, keep)
  const nl = slice.lastIndexOf("\n")
  const trimmed = nl > keep * 0.5 ? slice.slice(0, nl) : slice
  return { text: `${trimmed}${TRUNCATION_SUFFIX}`, truncated: true }
}

export interface FrontierDigestOptions {
  track: TrackRecord
  hypotheses: HypothesisRecord[]
  workers: Record<string, WorkerState>
  results: Record<string, ExperimentResult>
  pendingByTask?: Record<string, string[]>
  metrics: ResearchConfig["metrics"]
  /** max best runs per metric (default 5) */
  topK?: number
  /** max recent outcomes (default 10) */
  recentM?: number
  /** strict character budget for rendered digest (default 8000) */
  maxChars?: number
  /** optional worker slot allocation for this track */
  allocatedSlots?: number
}

export interface TrackFrontierDigest {
  trackId: string
  trackName: string
  totalRuns: number
  succeededRuns: number
  failedRuns: number
  inFlightRuns: number
  activeHypotheses: number
  bestMetricValue: number | null
  text: string
  truncated: boolean
}

function taskPhaseLabel(phase: WorkerState["phase"] | undefined): string {
  if (!phase) return "queued"
  if (phase === "done") return "done"
  if (phase === "waiting") return "waiting"
  if (phase === "queued") return "back-in-line"
  return "running"
}

interface LightweightRun {
  id: string
  task: string
  endpoint: string
  commit: string
  outcome: string | null
  kind?: string
  measurement?: string | null
  metrics: Record<string, number>
  endedAt: number
}

interface FormatTrackInput {
  track: TrackRecord
  trackHyps: HypothesisRecord[]
  trackRuns: LightweightRun[]
  failureEntries: { id: string; outcome: string | null; logHead: string }[]
  activeHyps: {
    hyp: HypothesisRecord
    phase: string
    doneCount: number
    pendingCount: number
  }[]
  inFlightRuns: number
  metrics: ResearchConfig["metrics"]
  topK: number
  recentM: number
  maxChars: number
  allocatedSlots?: number
}

function formatTrackFrontierDigest(input: FormatTrackInput): TrackFrontierDigest {
  const { track, trackHyps, trackRuns, failureEntries, activeHyps, inFlightRuns } = input
  const taskToHyp = new Map<string, HypothesisRecord>()
  for (const h of trackHyps) taskToHyp.set(h.task, h)

  let succeededRuns = 0
  let failedRuns = 0
  const okScored: LightweightRun[] = []

  for (const r of trackRuns) {
    if (r.outcome === "succeeded") {
      succeededRuns++
      if ((r.kind ?? "measure") !== "diagnose") okScored.push(r)
    } else if (r.outcome !== null) {
      failedRuns++
    }
  }

  const failureCounts = new Map<string, { count: number; exampleId: string }>()
  for (const f of failureEntries) {
    const sig = failureSignatureFromHead(f.outcome, f.logHead)
    const prev = failureCounts.get(sig)
    if (prev) prev.count++
    else failureCounts.set(sig, { count: 1, exampleId: f.id })
  }

  // Primary metric best value (across non-diagnose succeeded runs)
  const primary = input.metrics[0]
  let bestMetricValue: number | null = null
  if (primary) {
    for (const r of okScored) {
      const v = r.metrics?.[primary.key]
      if (typeof v !== "number" || !Number.isFinite(v)) continue
      if (
        bestMetricValue === null ||
        (primary.better === "higher" ? v > bestMetricValue : v < bestMetricValue)
      ) {
        bestMetricValue = v
      }
    }
  }

  const lines: string[] = []
  const slotNote = input.allocatedSlots !== undefined ? `, slot budget ${input.allocatedSlots}` : ""
  lines.push(
    `### Track ${track.id} (${track.name}) [${track.status}, weight ${track.weight}${slotNote}]`
  )
  if (track.why) lines.push(`Why: ${track.why.replace(/\s+/g, " ").slice(0, 300)}`)
  lines.push(
    `Summary: ${trackRuns.length} runs (${succeededRuns} succeeded, ${failedRuns} failed, ${inFlightRuns} in flight); ${activeHyps.length} active / ${trackHyps.length} total hypotheses.`
  )

  // 1. Top-K best runs per metric (grouped by measurement hash if multiple)
  const measurements = new Set(okScored.map((r) => r.measurement ?? "-"))
  const several = measurements.size > 1
  const byMeasurement = new Map<string, LightweightRun[]>()
  for (const r of okScored) {
    const key = r.measurement ?? "-"
    const list = byMeasurement.get(key)
    if (list) list.push(r)
    else byMeasurement.set(key, [r])
  }
  lines.push(`\n#### Top-${input.topK} frontier${several ? " (grouped by measurement)" : ""}`)
  if (!byMeasurement.size) {
    lines.push("- (no succeeded non-diagnostic runs yet)")
  } else {
    for (const [measured, rs] of byMeasurement) {
      if (several) lines.push(`Measurement ${measured}:`)
      for (const m of input.metrics) {
        const best = rs
          .filter(
            (r) => typeof r.metrics?.[m.key] === "number" && Number.isFinite(r.metrics[m.key])
          )
          .sort((a, b) =>
            m.better === "higher"
              ? b.metrics[m.key]! - a.metrics[m.key]!
              : a.metrics[m.key]! - b.metrics[m.key]!
          )
          .slice(0, input.topK)
        if (!best.length) {
          lines.push(`- ${m.key} (${m.better}): none yet`)
        } else {
          const items = best.map((r) => {
            const title = taskToHyp.get(r.task)?.title
            const label = title ? ` "${title.slice(0, 48)}"` : ""
            return `${fmtNum(r.metrics[m.key]!)} @${(r.commit || "").slice(0, 10)} (${short(r.id)})${label}`
          })
          lines.push(`- ${m.key} (${m.better}): ${items.join("; ")}`)
        }
      }
    }
  }

  // 2. Failure summary (high-signal, clustered by normalized failure signature)
  if (failureCounts.size > 0) {
    const clusters = [...failureCounts.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, DEFAULT_MAX_FAILURE_CLUSTERS)
    lines.push(`\n#### Failure summary (${failedRuns} total)`)
    for (const [sig, info] of clusters) {
      lines.push(`- ${info.count}x ${sig} (e.g. ${short(info.exampleId)})`)
    }
    if (failureCounts.size > DEFAULT_MAX_FAILURE_CLUSTERS) {
      lines.push(`- ... +${failureCounts.size - DEFAULT_MAX_FAILURE_CLUSTERS} more failure types`)
    }
  }

  // 3. Active hypotheses (capped)
  lines.push(`\n#### Active hypotheses (${activeHyps.length})`)
  if (!activeHyps.length) {
    lines.push("- (none)")
  } else {
    for (const item of activeHyps.slice(0, DEFAULT_MAX_ACTIVE_HYPOTHESES)) {
      const mTag = item.hyp.measurement ? " [measurement]" : ""
      lines.push(
        `- ${item.hyp.id} [${item.phase}]${mTag} p=${item.hyp.priority} (${item.doneCount} done, ${item.pendingCount} pending): ${item.hyp.title.slice(0, 140)}`
      )
    }
    if (activeHyps.length > DEFAULT_MAX_ACTIVE_HYPOTHESES) {
      lines.push(
        `- ... +${activeHyps.length - DEFAULT_MAX_ACTIVE_HYPOTHESES} more active hypotheses`
      )
    }
  }

  // 4. Recent M outcomes (newest first)
  const recent = [...trackRuns]
    .sort((a, b) => b.endedAt - a.endedAt || b.id.localeCompare(a.id))
    .slice(0, input.recentM)
  lines.push(`\n#### Recent outcomes (latest ${recent.length} of ${trackRuns.length})`)
  if (!recent.length) {
    lines.push("- (none yet)")
  } else {
    for (const r of recent) {
      const mStr = fmtMetrics(r.metrics ?? {})
      lines.push(
        `- ${short(r.id)} [${r.kind ?? "measure"}] ${r.outcome ?? "?"} on ${r.endpoint} @${(r.commit || "").slice(0, 10)}${mStr ? ` ${mStr}` : ""}`
      )
    }
  }

  const raw = lines.join("\n")
  const bounded = enforceCharBudget(raw, input.maxChars)
  return {
    trackId: track.id,
    trackName: track.name,
    totalRuns: trackRuns.length,
    succeededRuns,
    failedRuns,
    inFlightRuns,
    activeHypotheses: activeHyps.length,
    bestMetricValue,
    text: bounded.text,
    truncated: bounded.truncated,
  }
}

/**
 * Build a strictly bounded, high-signal frontier digest for a single track.
 * Formats only top-K best runs, recent M outcomes, active hypotheses, and clustered failure
 * summaries — keeping both CPU work and prompt size O(1) even at 5,000+ runs.
 */
export function buildTrackFrontierDigest(opts: FrontierDigestOptions): TrackFrontierDigest {
  const topK = Math.max(1, opts.topK ?? DEFAULT_TOP_K)
  const recentM = Math.max(1, opts.recentM ?? DEFAULT_RECENT_M)
  const maxChars = Math.max(64, opts.maxChars ?? DEFAULT_TRACK_DIGEST_MAX_CHARS)

  const trackHyps = opts.hypotheses.filter((h) => h.track === opts.track.id)
  const taskSet = new Set(trackHyps.map((h) => h.task))

  const trackRuns: LightweightRun[] = []
  const failureEntries: { id: string; outcome: string | null; logHead: string }[] = []
  for (const r of Object.values(opts.results)) {
    if (!taskSet.has(r.task)) continue
    trackRuns.push(r)
    if (r.outcome !== null && r.outcome !== "succeeded") {
      failureEntries.push({ id: r.id, outcome: r.outcome, logHead: r.logTail.slice(0, 256) })
    }
  }

  let inFlightRuns = 0
  const activeHyps: {
    hyp: HypothesisRecord
    phase: string
    doneCount: number
    pendingCount: number
  }[] = []
  for (const h of trackHyps) {
    const w = opts.workers[h.task]
    const pending =
      opts.pendingByTask?.[h.task]?.filter((id) => !opts.results[id]) ??
      w?.pending.filter((id) => !opts.results[id]) ??
      []
    if (!w || w.phase !== "done") {
      inFlightRuns += pending.length
      activeHyps.push({
        hyp: h,
        phase: taskPhaseLabel(w?.phase),
        doneCount: w?.experiments.length ?? 0,
        pendingCount: pending.length,
      })
    }
  }

  return formatTrackFrontierDigest({
    track: opts.track,
    trackHyps,
    trackRuns,
    failureEntries,
    activeHyps,
    inFlightRuns,
    metrics: opts.metrics,
    topK,
    recentM,
    maxChars,
    allocatedSlots: opts.allocatedSlots,
  })
}

export interface TrackMetricsSummary {
  trackId: string
  name: string
  status: string
  weight: number
  /** completed runs (succeeded + failed) in this track */
  runs: number
  /** active (queued/running) hypotheses currently in this track */
  activeHypotheses: number
  /** chronological (oldest -> newest) primary metric values for succeeded non-diagnose runs */
  primaryValues: number[]
}

export interface BudgetAllocatorOptions {
  tracks: TrackMetricsSummary[]
  totalSlots: number
  better: "higher" | "lower"
  /** UCB1 exploration coefficient (default 1.2) */
  explorationC?: number
  /** weight given to recent improvement velocity (default 0.5) */
  velocityWeight?: number
}

export interface TrackBudgetAllocation {
  trackId: string
  name: string
  slots: number
  score: number
  exploitation: number
  exploration: number
  velocity: number
  weight: number
}

/**
 * Compute recent improvement velocity in `[0, 1]` from chronological metric values:
 * compares the best value achieved in the recent window against the earlier baseline.
 */
function improvementVelocity(values: number[], better: "higher" | "lower"): number {
  if (values.length < 2) return 0
  const window = Math.min(5, Math.max(1, Math.floor(values.length / 2)))
  const earlier = values.slice(0, values.length - window)
  const recent = values.slice(values.length - window)
  const bestOf = (xs: number[]) => (better === "higher" ? Math.max(...xs) : Math.min(...xs))
  const prevBest = bestOf(earlier)
  const recentBest = bestOf(recent)
  const delta = better === "higher" ? recentBest - prevBest : prevBest - recentBest
  if (delta <= 0) return 0
  const scale = Math.max(Math.abs(prevBest), 1e-9)
  // Smooth saturating transform into (0, 1]: 10% relative gain -> ~0.5, 50% -> ~0.83
  const rel = delta / scale
  return rel / (rel + 0.1)
}

/**
 * Allocate worker slot budgets across tracks using UCB1 exploration + recent improvement
 * velocity + normalized exploitation, weighted by each track's configured weight.
 *
 * Guarantees:
 * - Inactive tracks (`closed`/`paused`/`archived`/`abandoned`/`done` or `weight <= 0`) receive 0 slots.
 * - Sum of allocated slots equals `totalSlots` whenever there is at least one eligible track and `totalSlots > 0`.
 * - Deterministic ordering and tie-breaking.
 */
export function allocateTrackBudgets(opts: BudgetAllocatorOptions): TrackBudgetAllocation[] {
  const totalSlots = Math.max(0, Math.floor(opts.totalSlots))
  const c = opts.explorationC ?? 1.2
  const velocityWeight = opts.velocityWeight ?? 0.5

  if (!opts.tracks.length) return []

  const eligible = opts.tracks.filter((t) => isTrackEligible(t))

  // Compute best primary metric per eligible track
  const bestByTrack = new Map<string, number>()
  for (const t of eligible) {
    if (!t.primaryValues.length) continue
    const best =
      opts.better === "higher" ? Math.max(...t.primaryValues) : Math.min(...t.primaryValues)
    if (Number.isFinite(best)) bestByTrack.set(t.trackId, best)
  }

  const bestValues = [...bestByTrack.values()]
  const minBest = bestValues.length ? Math.min(...bestValues) : 0
  const maxBest = bestValues.length ? Math.max(...bestValues) : 0
  const span = maxBest - minBest

  const totalRuns = eligible.reduce((acc, t) => acc + Math.max(0, t.runs), 0)

  const scored: TrackBudgetAllocation[] = opts.tracks.map((t) => {
    if (!isTrackEligible(t)) {
      return {
        trackId: t.trackId,
        name: t.name,
        slots: 0,
        score: 0,
        exploitation: 0,
        exploration: 0,
        velocity: 0,
        weight: t.weight,
      }
    }
    const rawBest = bestByTrack.get(t.trackId)
    let exploitation = 0.5
    if (rawBest !== undefined) {
      if (span <= 1e-12) exploitation = 0.5
      else {
        const norm = (rawBest - minBest) / span
        exploitation = opts.better === "higher" ? norm : 1 - norm
      }
    }
    const exploration = c * Math.sqrt(Math.log(totalRuns + 2) / (Math.max(0, t.runs) + 1))
    const velocity = improvementVelocity(t.primaryValues, opts.better)
    const weight = Math.max(0.01, t.weight)
    const score = weight * (0.25 + exploitation + velocityWeight * velocity + exploration)
    return {
      trackId: t.trackId,
      name: t.name,
      slots: 0,
      score,
      exploitation,
      exploration,
      velocity,
      weight,
    }
  })

  const eligibleScored = scored.filter((s) => s.score > 0)
  if (!eligibleScored.length || totalSlots === 0) return scored

  // Hamilton / Largest Remainder apportionment proportional to score
  const sumScore = eligibleScored.reduce((acc, s) => acc + s.score, 0)
  const quotas = eligibleScored.map((s) => {
    const exact = (s.score / sumScore) * totalSlots
    const floor = Math.floor(exact)
    return { item: s, floor, rem: exact - floor }
  })

  let assigned = 0
  for (const q of quotas) {
    q.item.slots = q.floor
    assigned += q.floor
  }

  let remaining = totalSlots - assigned
  quotas.sort(
    (a, b) =>
      b.rem - a.rem || b.item.score - a.item.score || a.item.trackId.localeCompare(b.item.trackId)
  )
  for (const q of quotas) {
    if (remaining <= 0) break
    q.item.slots++
    remaining--
  }

  return scored
}

/** Summarize tracks from board + workers + results for `allocateTrackBudgets`. */
export function summarizeTracksForAllocation(
  board: Board,
  workers: Record<string, WorkerState>,
  results: Record<string, ExperimentResult>,
  primaryMetricKey: string
): TrackMetricsSummary[] {
  const taskToTrack = new Map<string, string>()
  const activeCount = new Map<string, number>()
  for (const h of board.hypotheses) {
    taskToTrack.set(h.task, h.track)
    const phase = workers[h.task]?.phase
    if (phase !== "done" && phase !== "waiting") {
      activeCount.set(h.track, (activeCount.get(h.track) ?? 0) + 1)
    }
  }

  const runsByTrack = new Map<string, ExperimentResult[]>()
  for (const r of Object.values(results)) {
    const trackId = taskToTrack.get(r.task)
    if (!trackId) continue
    const list = runsByTrack.get(trackId)
    if (list) list.push(r)
    else runsByTrack.set(trackId, [r])
  }

  return board.tracks.map((t) => {
    const rs = (runsByTrack.get(t.id) ?? []).sort(
      (a, b) => a.endedAt - b.endedAt || a.id.localeCompare(b.id)
    )
    const primaryValues: number[] = []
    for (const r of rs) {
      if (r.outcome !== "succeeded" || (r.kind ?? "measure") === "diagnose") continue
      const v = r.metrics?.[primaryMetricKey]
      if (typeof v === "number" && Number.isFinite(v)) primaryValues.push(v)
    }
    return {
      trackId: t.id,
      name: t.name,
      status: t.status,
      weight: t.weight,
      runs: rs.length,
      activeHypotheses: activeCount.get(t.id) ?? 0,
      primaryValues,
    }
  })
}

/**
 * Build a strictly bounded campaign-wide frontier digest across all tracks (used for portfolio
 * var-op wakes). Queries SQLite indexed columns directly in O(N + H + T) without calling
 * `run.state()` or deserializing full `runs.data` blobs across every track.
 */
export function buildCampaignFrontierDigest(
  run: RunDir,
  cfg: LoadedConfig,
  opts: {
    maxChars?: number
    topK?: number
    recentM?: number
    allocations?: TrackBudgetAllocation[]
  } = {}
): {
  text: string
  truncated: boolean
  tracks: TrackFrontierDigest[]
  allocations: TrackBudgetAllocation[]
} {
  const maxChars = Math.max(128, opts.maxChars ?? DEFAULT_CAMPAIGN_DIGEST_MAX_CHARS)
  const topK = Math.max(1, opts.topK ?? DEFAULT_TOP_K)
  const recentM = Math.max(1, opts.recentM ?? DEFAULT_RECENT_M)

  const meta = run.store.readMetaFields()
  if (!meta) throw new Error(`no run in ${run.dir}: run setup first`)

  const tracks = run.store.listTracks()
  const hypotheses = run.store.listHypotheses()
  const workerPhases = new Map<string, WorkerState["phase"]>()
  let inSlots = 0
  let backInLine = 0
  let waiting = 0
  for (const w of run.store.listWorkerPhases()) {
    workerPhases.set(w.task, w.phase)
    if (w.phase === "running" || w.phase === "starting") inSlots++
    else if (w.phase === "queued") backInLine++
    else if (w.phase === "waiting") waiting++
  }

  // Deserialize ONLY active (non-done) workers and check pending IDs via indexed PK lookup
  const activeWorkerMap = new Map<string, WorkerState>()
  const rawPendingByTask = new Map<string, string[]>()
  const allPendingIds: string[] = []
  for (const w of run.store.listActiveWorkers()) {
    activeWorkerMap.set(w.task, w)
    const pending = run.read<string[]>(`workers/${w.task}/pending.json`) ?? w.pending ?? []
    rawPendingByTask.set(w.task, pending)
    allPendingIds.push(...pending)
  }
  const existingPendingIds = allPendingIds.length
    ? run.store.filterExistingRunIds(allPendingIds)
    : new Set<string>()

  // Group hypotheses by track ONCE in O(H)
  const hypsByTrack = new Map<string, HypothesisRecord[]>()
  const activeCountByTrack = new Map<string, number>()
  let queuedNew = 0
  for (const h of hypotheses) {
    const list = hypsByTrack.get(h.track)
    if (list) list.push(h)
    else hypsByTrack.set(h.track, [h])
    const phase = workerPhases.get(h.task)
    if (!phase) queuedNew++
    if (phase !== "done" && phase !== "waiting") {
      activeCountByTrack.set(h.track, (activeCountByTrack.get(h.track) ?? 0) + 1)
    }
  }

  // Single indexed SQL join over `runs` + `hypotheses` (never reads `runs.data`), grouped in O(N)
  const runsByTrack = new Map<string, CampaignRunRow[]>()
  for (const r of run.store.queryCampaignRuns()) {
    const list = runsByTrack.get(r.trackId)
    if (list) list.push(r)
    else runsByTrack.set(r.trackId, [r])
  }

  // Single indexed SQL query for failed runs' bounded log heads only
  const failuresByTrack = new Map<string, CampaignFailureRow[]>()
  for (const f of run.store.queryCampaignFailureHeads()) {
    const list = failuresByTrack.get(f.trackId)
    if (list) list.push(f)
    else failuresByTrack.set(f.trackId, [f])
  }

  const primary = cfg.metrics[0]!
  const allocations =
    opts.allocations ??
    allocateTrackBudgets({
      tracks: tracks.map((t): TrackMetricsSummary => {
        const rs = runsByTrack.get(t.id) ?? []
        const primaryValues: number[] = []
        for (const r of rs) {
          if (r.outcome !== "succeeded" || r.kind === "diagnose") continue
          const v = r.metrics[primary.key]
          if (typeof v === "number" && Number.isFinite(v)) primaryValues.push(v)
        }
        return {
          trackId: t.id,
          name: t.name,
          status: t.status,
          weight: t.weight,
          runs: rs.length,
          activeHypotheses: activeCountByTrack.get(t.id) ?? 0,
          primaryValues,
        }
      }),
      totalSlots: cfg.workers,
      better: primary.better,
    })
  const allocMap = new Map(allocations.map((a) => [a.trackId, a]))

  const free = Math.max(0, cfg.workers - inSlots - backInLine - queuedNew)
  const deadline = typeof meta.deadline === "number" ? meta.deadline : 0
  const left = Math.max(0, Math.round((deadline - Date.now()) / 60_000))

  const headerLines = [
    `Time limit per experiment (a hard cutoff): ${limitsText(timeLimits(run, cfg))}.`,
    `${left} minutes of proposing left. ${cfg.workers} worker slots: ${inSlots} running, ${backInLine} back in line, ${queuedNew} new hypotheses queued; ${waiting} waiting on experiments.${free ? ` ${free} slots idle: queue at least ${free} more hypotheses.` : ""}`,
  ]

  const header = headerLines.join("\n")
  const perTrackBudget =
    tracks.length > 0
      ? Math.max(400, Math.floor((maxChars - header.length - 200) / tracks.length))
      : maxChars

  const trackDigests: TrackFrontierDigest[] = tracks.map((track) => {
    const trackHyps = hypsByTrack.get(track.id) ?? []
    const trackRuns = runsByTrack.get(track.id) ?? []
    const failureEntries = failuresByTrack.get(track.id) ?? []
    let inFlightRuns = 0
    const activeHyps: {
      hyp: HypothesisRecord
      phase: string
      doneCount: number
      pendingCount: number
    }[] = []
    for (const h of trackHyps) {
      const phase = workerPhases.get(h.task)
      if (phase === "done") continue
      const w = activeWorkerMap.get(h.task)
      const pending = (rawPendingByTask.get(h.task) ?? []).filter(
        (id) => !existingPendingIds.has(id)
      )
      inFlightRuns += pending.length
      activeHyps.push({
        hyp: h,
        phase: taskPhaseLabel(phase),
        doneCount: w?.experiments.length ?? 0,
        pendingCount: pending.length,
      })
    }
    return formatTrackFrontierDigest({
      track,
      trackHyps,
      trackRuns,
      failureEntries,
      activeHyps,
      inFlightRuns,
      metrics: cfg.metrics,
      topK,
      recentM,
      maxChars: perTrackBudget,
      allocatedSlots: allocMap.get(track.id)?.slots,
    })
  })

  const sections = [header]
  if (!trackDigests.length) {
    sections.push("\n## Tracks\n(none yet)")
  } else {
    sections.push(
      "\n## Portfolio Budget Allocation\n" +
        allocations
          .map(
            (a) =>
              `- ${a.trackId} (${a.name}): ${a.slots} slot${a.slots === 1 ? "" : "s"} (score=${a.score.toFixed(2)}, exploit=${a.exploitation.toFixed(2)}, explore=${a.exploration.toFixed(2)}, velocity=${a.velocity.toFixed(2)}, weight=${a.weight})`
          )
          .join("\n")
    )
    sections.push("\n## Track Frontiers\n\n" + trackDigests.map((d) => d.text).join("\n\n"))
  }

  const bounded = enforceCharBudget(sections.join("\n"), maxChars)
  return {
    text: bounded.text,
    truncated: bounded.truncated || trackDigests.some((d) => d.truncated),
    tracks: trackDigests,
    allocations,
  }
}
