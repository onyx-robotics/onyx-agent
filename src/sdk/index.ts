/**
 * Onyx SDK for agents and scripts.
 *
 *   const onyx = new OnyxClient({ baseUrl: "https://onyx.example.com", apiKey: process.env.ONYX_API_KEY! })
 *   const run = onyx.newId()
 *   await onyx.ingest({
 *     items: [{ id: run, type: "sysid_run", name: "fit arm model", status: "running", props: { fidelity: "hil" } }],
 *     edges: [{ rel: "tested", src: run, dst: { source: { system: "plm", key: "arm-2" } } }],
 *   })
 *
 * Every write carries an Idempotency-Key that its retries reuse (network errors, 429/5xx,
 * retryable conflicts), so the server applies it once; the client also mints UUIDv7 ids for
 * new items and for metric reports (a report sent twice is recorded once).
 *
 * Revisions: an item with `identity` is a new revision of it and becomes its head (what
 * `pin: true` edges resolve to) unless `head: false` or an explicit `revision` number is given
 * (importing history).
 *
 * The token is an API key (`onyx_sk_…`: an AI agent) or a member's personal token (`onyx_pat_…`:
 * that member). Records in order, from a file say, go through `stream()` (stream.ts).
 */
import {
  BATCH_JOB_STATUS_MAX,
  CAS_BLOBS_MAX,
  type BatchJobRef,
  type BatchJobStatus,
  type BatchJobStatusResult,
  type CasBlobCommitInput,
  type CasBlobCommitResult,
  type CasBlobKind,
  type CasBlobPresignInput,
  type CasBlobPresignItem,
  type CasBlobPresignResult,
  type CasBlobReadItem,
  type CasBlobReadResult,
  type ExtendRegistryInput,
  type FileUploadQuery,
  type JobSubmit,
  type JobFiles,
  type KgRelated,
  type KgRelatedInput,
  type RunKeysRun,
  type RunnerSyncInput,
  type RunnerSyncResult,
  type SubmitJobsResult,
  type UnitGate,
  type UploadedFile,
} from "../generated/contracts/contracts"
import type {
  IngestBatch,
  IngestEdge,
  IngestItem,
  IngestMetrics,
  IngestRef,
  IngestResult,
  ItemRefInput,
  LineageQueryInput,
  ReassignInput,
  UpdateEntityInput,
} from "../generated/contracts/contracts"

import { OnyxApiError, OnyxNetworkError } from "./errors"
import { uuidv7, withItemDefaults } from "./ids"
import { IngestStream, type IngestStreamOptions } from "./stream"

export { OnyxApiError, OnyxNetworkError, type ApiErrorBody } from "./errors"
export {
  DeviceAuthorizationError,
  pollDeviceToken,
  revokeToken,
  startDeviceAuthorization,
  type DeviceCode,
  type DeviceToken,
} from "./device"
export { canonicalJson, reportId, uuidv7 } from "./ids"
export {
  BATCH_LIMITS,
  IngestStream,
  IngestStreamError,
  type IngestIssue,
  type IngestRecord,
  type IngestStreamOptions,
  type IngestTarget,
  type IngestTotals,
} from "./stream"

export type {
  BatchJobRef,
  BatchJobStatus,
  BatchJobStatusResult,
  CasBlobCommitInput,
  CasBlobCommitResult,
  CasBlobKind,
  CasBlobPresignInput,
  CasBlobPresignItem,
  CasBlobPresignResult,
  CasBlobReadItem,
  CasBlobReadResult,
  JobSubmit,
  KgRelated,
  KgRelatedInput,
  RunKeysRun,
  RunnerSyncInput,
  RunnerSyncResult,
  SubmitJobsResult,
}
export type {
  IngestBatch,
  IngestEdge,
  IngestItem,
  IngestMetrics,
  IngestRef,
  IngestResult,
  ItemRefInput,
  ReassignInput,
  UpdateEntityInput,
}

/** When a metric was measured, and over what. */
export interface MetricOptions {
  context?: ItemRefInput
  step?: number
  observedAt?: string
  n?: number
  stddev?: number
  /** the dense series the values summarize: a ref of the same entity (its id, or system and locator) */
  series?: string | { system: string; locator: string; version?: string }
  /** how it was measured (at most 8 KB) */
  props?: Record<string, unknown>
}

export interface OnyxClientOptions {
  baseUrl: string
  /** an API key (`onyx_sk_…`) or a personal token (`onyx_pat_…`) */
  token?: string
  /** the same as `token` (older name) */
  apiKey?: string
  fetch?: typeof fetch
  /** retries for network errors, 429, 5xx and retryable conflicts (default 4) */
  maxRetries?: number
  timeoutMs?: number
  /** max items per request when flushing a BatchBuilder (default 1000) */
  batchSize?: number
  /** waits out a retry's backoff (default: a timer) */
  sleep?: (ms: number) => Promise<void>
  /**
   * A token to go on with when the server refuses this one (401: invalid, expired or revoked),
   * given the one refused; nothing when there's none. Asked at most once per request, and the
   * request is sent once more with what it gives: a second refusal is the request's error. How
   * often a new token may be made is the function's own to limit.
   */
  renewToken?: (refused: string) => Promise<string | undefined>
}

const isMetricOptions = (x: object): x is MetricOptions =>
  !("id" in x) && !("ref" in x) && !("source" in x)

/** Max jobs accepted per `POST /api/v1/jobs` or `POST /api/v1/jobs/cancel` request. */
export const JOB_BATCH_MAX = 1000

/** Upper bound (ms) honored for an HTTP `Retry-After` header to guard against skewed clocks. */
export const RETRY_AFTER_MAX_MS = 60_000

/**
 * Parse an RFC 9110 `Retry-After` header (delta-seconds or HTTP-date) into milliseconds.
 * Never returns `NaN` or negative values, preventing `0 ms` retry storms on HTTP-date headers.
 */
export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number {
  if (!header) return 0
  const trimmed = header.trim()
  if (!trimmed) return 0
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds)) {
    if (seconds <= 0) return 0
    return Math.min(RETRY_AFTER_MAX_MS, Math.round(seconds * 1000))
  }
  const timestamp = Date.parse(trimmed)
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - now
    if (delta <= 0) return 0
    return Math.min(RETRY_AFTER_MAX_MS, delta)
  }
  return 0
}

export class OnyxClient {
  private readonly baseUrl: string
  private token: string
  private readonly renewToken?: (refused: string) => Promise<string | undefined>
  private readonly fetchImpl: typeof fetch
  private readonly maxRetries: number
  private readonly timeoutMs: number
  private readonly sleep: (ms: number) => Promise<void>
  readonly batchSize: number

  constructor(opts: OnyxClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "")
    const token = opts.token ?? opts.apiKey
    if (!token) throw new Error("OnyxClient needs a token (an API key or a personal token)")
    this.token = token
    this.renewToken = opts.renewToken
    this.fetchImpl = opts.fetch ?? fetch
    this.maxRetries = opts.maxRetries ?? 4
    this.timeoutMs = opts.timeoutMs ?? 30_000
    this.batchSize = opts.batchSize ?? 1000
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  newId(): string {
    return uuidv7()
  }

  /** A JSON body, or a file's bytes (sent as they are: `uploadFile`). */
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const raw = body instanceof Uint8Array
    let attempt = 0
    // one key per write, reused by every retry: the server runs it once and replays the answer
    const idempotencyKey = method === "GET" ? undefined : uuidv7()
    let renewed = false
    for (;;) {
      let res: Response | undefined
      let networkError: unknown
      const token = this.token
      try {
        res = await this.fetchImpl(`${this.baseUrl}/api/v1${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined
              ? { "content-type": raw ? "application/octet-stream" : "application/json" }
              : {}),
            ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
          },
          body: raw
            ? (body as Uint8Array<ArrayBuffer>)
            : body !== undefined
              ? JSON.stringify(body)
              : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        })
      } catch (e) {
        networkError = e
      }
      if (res?.ok) return (res.status === 204 ? undefined : await res.json()) as T
      const err = res ? new OnyxApiError(res.status, await res.json().catch(() => ({}))) : undefined
      // a token that stopped working (a run's key cut short or run out): once per request, go on
      // with another, when there is one
      if (res?.status === 401 && this.renewToken && !renewed) {
        renewed = true
        // another request of this client may have changed it meanwhile
        const next =
          this.token !== token ? this.token : await this.renewToken(token).catch(() => undefined)
        if (next && next !== token) {
          this.token = next
          continue
        }
      }
      const retryable = networkError !== undefined || err!.retryable
      if (!retryable || attempt >= this.maxRetries)
        throw (
          err ?? new OnyxNetworkError(`${this.baseUrl}/api/v1${path}`, networkError, this.timeoutMs)
        )
      const retryAfter = parseRetryAfterMs(res?.headers.get("retry-after"))
      await this.sleep(
        Math.max(retryAfter, Math.min(8000, 250 * 2 ** attempt) * (0.5 + Math.random() / 2))
      )
      attempt++
    }
  }

  /**
   * Items without an id or source key, and metric reports without an id, get client-minted
   * ids, so a batch sent again is recognised.
   */
  ingest(batch: IngestBatch, opts: { dryRun?: boolean } = {}): Promise<IngestResult> {
    const items = batch.items?.map(withItemDefaults)
    const metrics = batch.metrics?.map((m) => (m.id ? m : { ...m, id: uuidv7() }))
    return this.request("POST", opts.dryRun ? "/ingest?dryRun=1" : "/ingest", {
      ...batch,
      ...(items ? { items } : {}),
      ...(metrics ? { metrics } : {}),
    })
  }

  /**
   * What a batch would do, checked as a write and rolled back: nothing is kept (its `txid` is
   * null). It takes a write's locks while it runs.
   */
  dryRun(batch: IngestBatch): Promise<Omit<IngestResult, "txid"> & { txid: null; dryRun: true }> {
    return this.ingest(batch, { dryRun: true }) as never
  }

  /** Send records in order, in chunks of one request each (stream.ts). */
  stream<O = number>(opts: IngestStreamOptions<O> = {}): IngestStream<O> {
    return new IngestStream<O>(this, opts)
  }

  async createEntity(item: IngestItem): Promise<{ id: string }> {
    const withId = withItemDefaults(item)
    const r = await this.ingest({ items: [withId] })
    return { id: Object.values(r.ids)[0]! }
  }

  link(edge: IngestEdge): Promise<IngestResult> {
    return this.ingest({ edges: [edge] })
  }

  /** Report metric values (one observation each; a context is what they're relative to). */
  logMetrics(
    entity: ItemRefInput,
    values: Record<string, number>,
    opts: MetricOptions | ItemRefInput = {}
  ): Promise<IngestResult> {
    const o: MetricOptions =
      typeof opts === "string" || !isMetricOptions(opts) ? { context: opts as ItemRefInput } : opts
    return this.ingest({ metrics: [{ entity, values, ...o }] })
  }

  /** Attach a ref: `content` (pinned by version or hash), `mirror` (a copy) or `annotation`. */
  attachRef(entity: ItemRefInput, ref: Omit<IngestRef, "entity">): Promise<IngestResult> {
    return this.ingest({ refs: [{ entity, ...ref }] })
  }

  /**
   * Upload an image to an item (PNG, JPEG, GIF or WebP, at most 4 MB): a checkpoint's screenshot,
   * a GIF of a rollout. Anyone who can see the item sees it on its page, at `GET /files/:id`.
   */
  uploadFile(
    entity: string,
    bytes: Uint8Array,
    opts: Omit<FileUploadQuery, "entity"> = {}
  ): Promise<UploadedFile> {
    const q = new URLSearchParams({ entity })
    if (opts.name !== undefined) q.set("name", opts.name)
    if (opts.caption !== undefined) q.set("caption", opts.caption)
    if (opts.step !== undefined) q.set("step", String(opts.step))
    return this.request("POST", `/files?${q}`, bytes)
  }

  /** Seal an artifact: its props and content refs are frozen (it's used as evidence). */
  seal(id: string) {
    return this.request<{ id: string; sealedAt: string }>("POST", `/entities/${id}/seal`)
  }

  /** Make a revision its identity's head: what `pin: true` edges resolve to. */
  setHead(identity: string, revision: string) {
    return this.request<{ identity: string; head: string; revision: number }>(
      "PUT",
      `/entities/${identity}/head`,
      { revision }
    )
  }

  /** Reject a reported value (it's kept, marked; the current value falls back) or restore it. */
  setObservationQuality(id: string, quality: "ok" | "rejected", reason?: string) {
    return this.request<{ id: string; quality: "ok" | "rejected" }>(
      "PATCH",
      `/observations/${id}`,
      { quality, ...(reason ? { reason } : {}) }
    )
  }

  updateEntity(id: string, patch: UpdateEntityInput) {
    return this.request<Record<string, unknown>>("PATCH", `/entities/${id}`, patch)
  }

  setStatus(id: string, status: string) {
    return this.updateEntity(id, { status })
  }

  archive(id: string) {
    return this.request<void>("POST", `/entities/${id}/archive`)
  }

  getEntity(id: string) {
    return this.request<Record<string, unknown>>("GET", `/entities/${id}`)
  }

  // ---------------------------------------------------------------- jobs (docs/jobs.md)

  /** Queue jobs, chunking at 1,000 per request. Each gets an id here: the same id is the same job. */
  async submitJobs(jobs: JobSubmit[]): Promise<SubmitJobsResult> {
    if (!jobs.length) return { jobs: [] }
    const all: SubmitJobsResult["jobs"] = []
    for (let i = 0; i < jobs.length; i += JOB_BATCH_MAX) {
      const res = await this.request<SubmitJobsResult>("POST", "/jobs", {
        jobs: jobs.slice(i, i + JOB_BATCH_MAX).map((j) => ({ id: uuidv7(), ...j })),
      })
      if (Array.isArray(res?.jobs)) all.push(...res.jobs)
    }
    return { jobs: all }
  }

  /**
   * The org's gates (docs/jobs.md, "Gates"): a job for `type` first runs on `on`, and goes no
   * further if that run fails. The app applies them when a job is submitted; this is to know before.
   */
  listGates() {
    return this.request<{ gates: UnitGate[] }>("GET", "/units/gates")
  }

  /** Set a gate on a kind of unit, or lift it (`on: null`). Admins only. */
  setGate(type: string, on: string | null, description?: string) {
    return this.request<{ gates: UnitGate[] }>("POST", "/units/gates", {
      type,
      on,
      ...(description ? { description } : {}),
    })
  }

  /** What's in flight. */
  listJobs(q: { state?: string; on?: string; limit?: number; after?: string } = {}) {
    const p = new URLSearchParams(
      Object.entries(q).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]]))
    )
    return this.request<{ jobs: Record<string, unknown>[]; after: string | null }>(
      "GET",
      `/jobs${p.size ? `?${p}` : ""}`
    )
  }

  /** A job while it's in flight (afterwards, its record: `getEntity`). */
  getJob(id: string) {
    return this.request<Record<string, unknown>>("GET", `/jobs/${id}`)
  }

  /**
   * Batch status lookup for up to 500 job IDs per request (`POST /api/v1/jobs/status`), returning
   * live state, outcome, metrics, manifest locator, and refs in a single DB read per chunk.
   */
  async jobsStatus(ids: string[]): Promise<BatchJobStatusResult> {
    const unique = [...new Set(ids)]
    if (!unique.length) return { jobs: [] }
    const jobs: BatchJobStatus[] = []
    for (let i = 0; i < unique.length; i += BATCH_JOB_STATUS_MAX) {
      const res = await this.request<BatchJobStatusResult>("POST", "/jobs/status", {
        ids: unique.slice(i, i + BATCH_JOB_STATUS_MAX),
      })
      jobs.push(...res.jobs)
    }
    return { jobs }
  }

  /** Alias for `jobsStatus`. */
  batchJobStatus(ids: string[]): Promise<BatchJobStatusResult> {
    return this.jobsStatus(ids)
  }

  /**
   * Deduplicate and presign PUT URLs for content-addressed blobs (`POST /api/v1/storage/blobs/presign`).
   * Returns `bucket: null` when org storage is disabled.
   */
  async presignCasBlobs(
    blobs: CasBlobPresignInput["blobs"],
    opts: { spaceId?: string; job?: string } = {}
  ): Promise<CasBlobPresignResult> {
    if (!blobs.length) return { bucket: null, blobs: [], expiresAt: null }
    let bucket: string | null = null
    let expiresAt: string | null = null
    const all: CasBlobPresignItem[] = []
    for (let i = 0; i < blobs.length; i += CAS_BLOBS_MAX) {
      const res = await this.request<CasBlobPresignResult>("POST", "/storage/blobs/presign", {
        ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
        ...(opts.job ? { job: opts.job } : {}),
        blobs: blobs.slice(i, i + CAS_BLOBS_MAX),
      })
      bucket = res.bucket
      expiresAt = res.expiresAt
      all.push(...res.blobs)
      if (res.bucket === null) break
    }
    return { bucket, blobs: all, expiresAt }
  }

  /**
   * Confirm uploaded content-addressed blobs via server-side S3 `HeadObject` verification
   * (`POST /api/v1/storage/blobs/commit`), marking them committed for future deduplication.
   */
  async commitCasBlobs(
    blobs: CasBlobCommitInput["blobs"],
    opts: { spaceId?: string; job?: string } = {}
  ): Promise<CasBlobCommitResult> {
    if (!blobs.length) return { committed: [], missing: [] }
    const committed: string[] = []
    const missing: string[] = []
    for (let i = 0; i < blobs.length; i += CAS_BLOBS_MAX) {
      const res = await this.request<CasBlobCommitResult>("POST", "/storage/blobs/commit", {
        ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
        ...(opts.job ? { job: opts.job } : {}),
        blobs: blobs.slice(i, i + CAS_BLOBS_MAX),
      })
      if (Array.isArray(res?.committed)) committed.push(...res.committed)
      if (Array.isArray(res?.missing)) missing.push(...res.missing)
    }
    return { committed, missing }
  }

  /** Presign GET URLs for existing content-addressed blobs by SHA-256 (`POST /api/v1/storage/blobs/read`). */
  async readCasBlobs(sha256s: string[]): Promise<CasBlobReadResult> {
    const unique = [...new Set(sha256s)]
    if (!unique.length) return { blobs: [], expiresAt: "" }
    const all: CasBlobReadItem[] = []
    let expiresAt = ""
    for (let i = 0; i < unique.length; i += CAS_BLOBS_MAX) {
      const res = await this.request<CasBlobReadResult>("POST", "/storage/blobs/read", {
        sha256s: unique.slice(i, i + CAS_BLOBS_MAX),
      })
      expiresAt = res.expiresAt
      all.push(...res.blobs)
    }
    return { blobs: all, expiresAt }
  }

  /**
   * A job's files, on the site that ran it: the folder on the site's own machine that holds them
   * (`dir`, as the site said), and each file with a link to download it (good for minutes) when
   * the site has a file server.
   */
  jobFiles(id: string) {
    return this.request<JobFiles>("GET", `/jobs/${id}/files`)
  }

  /** Cancel queued or running jobs, chunking at 1,000 IDs per request. */
  async cancelJobs(
    ids: string[],
    reason?: string
  ): Promise<{ jobs: { id: string; state: string }[] }> {
    const unique = [...new Set(ids)]
    if (!unique.length) return { jobs: [] }
    const all: { id: string; state: string }[] = []
    for (let i = 0; i < unique.length; i += JOB_BATCH_MAX) {
      const res = await this.request<{ jobs: { id: string; state: string }[] }>(
        "POST",
        "/jobs/cancel",
        {
          ids: unique.slice(i, i + JOB_BATCH_MAX),
          reason,
        }
      )
      if (Array.isArray(res?.jobs)) all.push(...res.jobs)
    }
    return { jobs: all }
  }

  /** While they wait: a priority (higher first), or ahead of everything waiting for their unit type. */
  setJobPriority(ids: string[], to: { priority: number } | { bump: true }) {
    return this.request<{ jobs: { id: string; priority: number }[] }>("POST", "/jobs/priority", {
      ids,
      ...to,
    })
  }

  /** One tick of a runner: a site's key (docs/jobs.md, "Sites"). */
  runnerSync(body: RunnerSyncInput) {
    return this.request<RunnerSyncResult>("POST", "/runners/sync", body)
  }

  listUnits() {
    return this.request<{ units: Record<string, unknown>[] }>("GET", "/units")
  }

  holdUnits(ids: string[], reason?: string) {
    return this.request<{ units: string[] }>("POST", "/units/hold", { ids, reason })
  }

  resumeUnits(ids: string[]) {
    return this.request<{ units: string[] }>("POST", "/units/resume", { ids })
  }

  /** The id of the item a source key names (not found: none, or one you can't see). */
  resolve(source: { system: string; key: string }) {
    const p = new URLSearchParams(source)
    return this.request<{ id: string }>("GET", `/entities/resolve?${p}`)
  }

  /**
   * Close the current edge between two items (by id or source key); it stays in history.
   * `ended`: it was true until now (temporal relations); `retracted`: recorded in error.
   */
  unlink(edge: {
    src: ItemRefInput
    rel: string
    dst: ItemRefInput
    kind?: "ended" | "retracted"
  }) {
    return this.request<{ edge: string }>("POST", "/edges/close", edge)
  }

  /** What an item came from and what came from it, `depth` steps each way. */
  lineage(id: string, q: LineageQueryInput = {}) {
    const p = new URLSearchParams()
    if (q.direction) p.set("direction", q.direction)
    if (q.depth) p.set("depth", String(q.depth))
    if (q.limit) p.set("limit", String(q.limit))
    if (q.relations?.length) p.set("relations", q.relations.join(","))
    return this.request<Record<string, unknown>>("GET", `/entities/${id}/lineage?${p}`)
  }

  /**
   * Items, newest first: of some types (subtypes included), status classes, spaces and recent
   * time. A page at a time; pass the previous page's cursor.
   */
  listItems(f: ListItemsFilter = {}) {
    return this.request<{ items: ListedItem[]; cursor: string | null }>("POST", "/views/items", {
      spec: {
        itemTypes: f.types ?? [],
        statusClasses: f.statusClasses ?? [],
        spaces: f.spaces ?? [],
        time: f.since ? { last: f.since } : {},
        // the item set needs a view; its column doesn't narrow it
        columns: [{ dims: [{ dim: "@type" }] }],
      },
      limit: f.limit ?? 50,
      ...(f.cursor ? { cursor: f.cursor } : {}),
    })
  }

  /**
   * The org's vocabulary: types, relations, properties and dimensions, and whether its serving
   * rows are being rebuilt after a change.
   */
  registry() {
    return this.request<Record<string, unknown> & { version: number; rebuilding: boolean }>(
      "GET",
      "/registry"
    )
  }

  /**
   * What loading packs (YAML text, or built-in pack keys) would do, without doing it: every
   * definition, every refusal, the rebuild it causes, and the registry version it read (admins).
   */
  planPacks(packs: string[]) {
    return this.request<PackPlan>("POST", "/registry/plan", { packs })
  }

  /**
   * Load packs (admins). With the version a plan read, refused (409) if the registry has moved
   * since: what's applied is what was planned.
   */
  applyPacks(packs: string[], opts: { expectedRegistryVersion?: number } = {}) {
    return this.request<{
      registryVersion: number
      rebuilt: boolean
      rebuildPending: boolean
      plan: PackPlan
    }>("POST", "/registry/packs", { packs, ...opts })
  }

  /**
   * Add types and properties to the org's own packs, each `<pack>.<key>`: what's new is added,
   * what exists is left as it is (`added` names what was new).
   */
  extendRegistry(input: ExtendRegistryInput) {
    return this.request<{ added: string[]; registryVersion: number }>(
      "POST",
      "/registry/extend",
      input
    )
  }

  /** A loaded pack: its text as loaded (when it came as text) and its body. */
  getPack(key: string) {
    return this.request<{
      key: string
      version: string
      checksum: string
      source: string | null
      body: unknown
    }>("GET", `/registry/packs/${encodeURIComponent(key)}`)
  }

  /**
   * Your runs and their keys (docs/auth.md, "Run keys"); `all`: every member's (admins). Signed in
   * with a personal token, not a run key.
   */
  listRunKeys(opts: { all?: boolean } = {}) {
    return this.request<RunKeysRun[]>("GET", `/run-keys${opts.all ? "?all=1" : ""}`)
  }

  /** Stop a run's keys now, by its agent: yours, an admin's, or the run's own as it ends. */
  revokeRunKeys(agent: string) {
    return this.request<{ revoked: number }>("POST", "/run-keys/revoke", { agent })
  }

  /**
   * What's related to a text (`q`) or an item (`item`): nearest by embedding and by name, each
   * with its links one hop along the graph (docs/knowledge-graph.md).
   */
  related(input: KgRelatedInput) {
    return this.request<KgRelated>("POST", "/kg/related", input)
  }

  /** Items by name, best match first; `types` narrows it (subtypes included). */
  search(q: string, limit = 20, types: string[] = []) {
    const p = new URLSearchParams({ q, limit: String(limit) })
    if (types.length) p.set("types", types.join(","))
    return this.request<
      {
        id: string
        name: string
        type: string
        typeLabel: string
        status: string | null
        score: number
      }[]
    >("GET", `/search?${p}`)
  }

  reassign(input: ReassignInput) {
    return this.request<{ moved: { agent: string; from: string[]; to: string }[] }>(
      "POST",
      "/actions/reassign",
      input
    )
  }

  /**
   * The event log in commit-safe order: pass the previous page's cursor (stored with what you
   * did with its events); an empty page with `caughtUp` means nothing new yet.
   */
  changes(after?: string | null, limit = 200) {
    const q = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) })
    return this.request<{
      events: {
        id: string
        type: string
        occurredAt: number
        txid: string
        entity: { id: string; name: string; type: string } | null
        data: unknown
      }[]
      cursor: string | null
      caughtUp: boolean
    }>("GET", `/events/changes?${q}`)
  }

  /**
   * Who the token acts as (a member, or an AI agent for an API key), in which org, and an
   * agent's current assignment (what it should be working on).
   */
  me() {
    return this.request<{
      orgId: string
      org: { id: string; name: string; slug: string }
      via: "session" | "api_key" | "personal_token"
      agentId: string | null
      actor: { id: string; name: string; type: string } | null
      role: string
      scopes: string[]
      assignment: { id: string; name: string; type: string } | null
      /** the personal token the caller came with: a CLI sign-in ("cli") or one made by hand */
      token: { id: string; name: string; kind: "token" | "cli"; expiresAt: string } | null
    }>("GET", "/agents/me")
  }

  /** Accumulate writes and send them in batches. */
  batch(): BatchBuilder {
    return new BatchBuilder(this)
  }
}

/** What loading packs would do (core `PackPlan`). */
export interface PackPlan {
  registryVersion: number
  packs: { pack: string; from: string | null; to: string; changed: boolean }[]
  entries: {
    pack: string
    what: "type" | "relation" | "property" | "dim"
    key: string
    change: "added" | "changed" | "restated" | "unchanged" | "refused" | "blocked" | "dropped"
    detail?: string
  }[]
  issues: { path: string; message: string; code?: string }[]
  rebuild: {
    needed: boolean
    reasons: string[]
    items: number
    mode: "none" | "in_transaction" | "background"
  }
}

export interface ListItemsFilter {
  types?: string[]
  statusClasses?: (
    | "pending"
    | "running"
    | "blocked"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "unknown"
    | "none"
  )[]
  /** space ids */
  spaces?: string[]
  since?: "1d" | "7d" | "30d" | "90d" | "365d"
  limit?: number
  cursor?: string
}

export interface ListedItem {
  id: string
  name: string
  type: string
  [k: string]: unknown
}

export class BatchBuilder {
  private items: NonNullable<IngestBatch["items"]> = []
  private edges: NonNullable<IngestBatch["edges"]> = []
  private metrics: NonNullable<IngestBatch["metrics"]> = []
  private refs: NonNullable<IngestBatch["refs"]> = []
  /**
   * batch-local ref -> how any request can name the item, so refs keep working when a flush is
   * split into chunks: its id, or for a source-keyed item its source key (the server resolves the
   * key to the entity it names, which may be an existing one with another id)
   */
  private ids = new Map<string, ItemRefInput>()

  constructor(private readonly client: OnyxClient) {}

  /**
   * Adds an item. Returns its id (given, or minted here), or for a source-keyed item the
   * `{ source }` reference: the server decides its id (an existing entity with that key keeps its
   * own), so the key is how later writes should name it.
   */
  item(item: IngestItem & { source: NonNullable<IngestItem["source"]> }): ItemRefInput
  item(item: IngestItem): string
  item(item: IngestItem): string | ItemRefInput {
    const ref: ItemRefInput = item.source ? { source: item.source } : { id: item.id ?? uuidv7() }
    this.items.push(withItemDefaults("id" in ref ? { ...item, id: ref.id } : item))
    if (item.ref) this.ids.set(item.ref, ref)
    return "id" in ref ? ref.id : ref
  }
  edge(edge: IngestEdge): this {
    this.edges.push(edge)
    return this
  }
  metric(entity: ItemRefInput, values: Record<string, number>, opts: MetricOptions = {}): this {
    this.metrics.push({ id: uuidv7(), entity, values, ...opts })
    return this
  }
  ref(ref: NonNullable<IngestBatch["refs"]>[number]): this {
    this.refs.push(ref)
    return this
  }
  get size(): number {
    return this.items.length + this.edges.length + this.metrics.length + this.refs.length
  }

  private resolve(r: ItemRefInput): ItemRefInput
  private resolve(r: ItemRefInput | undefined): ItemRefInput | undefined
  private resolve(r: ItemRefInput | undefined): ItemRefInput | undefined {
    if (typeof r === "string" && this.ids.has(r)) return this.ids.get(r)!
    if (r && typeof r === "object" && "ref" in r && this.ids.has(r.ref)) return this.ids.get(r.ref)!
    return r
  }

  /**
   * Send everything: one request (one transaction) when it fits, otherwise in chunks, in the
   * order later chunks depend on: items, then refs (a metric can name one as its series, and an
   * edge that uses an artifact as evidence seals it, freezing its content refs), then edges, then
   * metrics. Batch-local refs are rewritten to ids or source keys, so they also name items added
   * before an earlier flush. A split flush isn't atomic, and an item's `identity` or `createdBy`
   * must name an item in the same or an earlier chunk (or one that already exists).
   */
  async flush(): Promise<IngestResult[]> {
    const n = this.client.batchSize
    const take = <T>(xs: T[]) => xs.splice(0, xs.length)
    const items = take(this.items).map((x) => ({
      ...x,
      identity: this.resolve(x.identity),
      createdBy: this.resolve(x.createdBy),
    }))
    const refs = take(this.refs).map((x) => ({ ...x, entity: this.resolve(x.entity) }))
    const edges = take(this.edges).map((x) => ({
      ...x,
      src: this.resolve(x.src),
      dst: this.resolve(x.dst),
    }))
    const metrics = take(this.metrics).map((x) => ({
      ...x,
      entity: this.resolve(x.entity),
      context: this.resolve(x.context),
    }))
    if (items.length + edges.length + metrics.length + refs.length === 0) return []
    if (items.length <= n && edges.length <= n * 4 && metrics.length <= n && refs.length <= n)
      return [await this.client.ingest({ items, edges, metrics, refs })]
    const results: IngestResult[] = []
    for (let i = 0; i < items.length; i += n)
      results.push(await this.client.ingest({ items: items.slice(i, i + n) }))
    for (let i = 0; i < refs.length; i += n)
      results.push(await this.client.ingest({ refs: refs.slice(i, i + n) }))
    for (let i = 0; i < edges.length; i += n * 4)
      results.push(await this.client.ingest({ edges: edges.slice(i, i + n * 4) }))
    for (let i = 0; i < metrics.length; i += n)
      results.push(await this.client.ingest({ metrics: metrics.slice(i, i + n) }))
    return results
  }
}

/** Expand stored records lazily. Each page is authorized and signed by the
 * server just before use. Direct file listings remain usable with older APIs. */
export async function* recordFiles(
  client: OnyxClient,
  job: string,
  listing: JobFiles
): AsyncGenerator<JobFiles["files"][number]> {
  const manifest = listing.files.find(
    (f) => f.stored && f.path === "_onyx/manifest.json" && f.contentHash
  )
  const hash = manifest?.contentHash
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) {
    yield* listing.files
    return
  }
  const seen = new Set<string>()
  let offset = 0
  for (;;) {
    const page: JobFiles & { nextOffset?: number | null } = await client.request(
      "GET",
      `/jobs/${job}/files?manifest=${hash}&offset=${offset}`
    )
    // Earlier APIs can ignore unknown query parameters and return the listing again.
    if (page.nextOffset === undefined && offset === 0) {
      yield* listing.files
      return
    }
    for (const file of page.files) {
      if (seen.has(file.path)) continue
      seen.add(file.path)
      yield file
    }
    if (page.nextOffset === null) break
    if (
      page.nextOffset === undefined ||
      !Number.isSafeInteger(page.nextOffset) ||
      page.nextOffset <= offset
    )
      throw new Error("Invalid stored record cursor")
    offset = page.nextOffset
  }
  for (const file of listing.files) if (file !== manifest && !seen.has(file.path)) yield file
}
