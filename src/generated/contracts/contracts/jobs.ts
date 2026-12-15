// Generated from packages/core/src/contracts/jobs.ts in Onyx's monorepo (bun run agent:contracts): don't edit.
/**
 * Jobs (docs/jobs.md): work a unit carries out. To the platform a job says what it is (a type of
 * activity), what kind of unit it waits for, and nothing about what it means: props are the job's
 * own, handed to the unit as given, and links are edges like any other.
 */
import { z } from "zod"

import { ingestMetrics, ingestRef, itemRef } from "./write"
import { iconName } from "../registry/pack-format"

const uuid = z.string().uuid()
const isoDate = z.string().datetime({ offset: true })

/** A job's props travel with it to its runner: small, with what's large behind a pointer. */
export const JOB_PROPS_MAX = 16 * 1024
const bounded = (max: number) =>
  z
    .record(z.string(), z.unknown())
    .refine(
      (p) => new TextEncoder().encode(JSON.stringify(p)).length <= max,
      `at most ${max} bytes`
    )

export const jobLink = z.object({
  rel: z.string().min(1),
  dst: itemRef,
  props: z.record(z.string(), z.unknown()).optional(),
})

export const JOB_PRIORITY_MAX = 1_000_000

export const jobSubmit = z.object({
  /** client-minted UUIDv7 (the SDK mints one): the same id again is the same job */
  id: uuid.optional(),
  /** an activity type (default: `job`) */
  type: z.string().min(1).optional(),
  /** the type of unit it runs on: that asset type or any subtype of it */
  on: z.string().min(1),
  name: z.string().min(1).max(500).optional(),
  summary: z.string().max(4000).optional(),
  /** space key or id; defaults to the org's default space */
  space: z.string().min(1).optional(),
  props: bounded(JOB_PROPS_MAX).optional(),
  /** edges from the job, recorded with it */
  links: z.array(jobLink).max(32).optional(),
  /** how much of its unit it occupies */
  units: z.number().int().min(1).max(100_000).default(1),
  /** higher goes first; among equals, oldest first */
  priority: z.number().int().min(-JOB_PRIORITY_MAX).max(JOB_PRIORITY_MAX).default(0),
  /** only this unit will do */
  pin: itemRef.optional(),
  /**
   * a job it comes after (in this call or an earlier one): it isn't offered to a unit until that
   * one has succeeded, and ends with it if it fails or is cancelled (docs/jobs.md, "Stages")
   */
  after: uuid.optional(),
  /** how many times to try again after a failure that isn't the job's own (default: none) */
  retries: z.number().int().min(0).max(100).default(0),
  /** give up waiting after this long */
  ttlS: z.number().int().min(1).max(31_536_000).optional(),
  /** who it's by (a person or AI agent); defaults to the caller */
  createdBy: itemRef.optional(),
})
export type JobSubmit = z.input<typeof jobSubmit>

export const submitJobsInput = z.object({ jobs: z.array(jobSubmit).min(1).max(1000) })
export type SubmitJobsInput = z.input<typeof submitJobsInput>

export interface SubmitJobsResult {
  jobs: {
    id: string
    duplicate: boolean
    /**
     * its kind of unit is gated (docs/jobs.md, "Gates"): it was put behind a run of the same job on
     * the gate's kind (`run`), and starts only if that run succeeds
     */
    gate?: { on: string; run: string; description: string }
  }[]
}

/** A gate (docs/jobs.md, "Gates"): what runs on `type` first has to run on `on` without failing. */
export interface UnitGate {
  type: string
  on: string
  /** what passing means, as the site that declared it says */
  description: string
}

export const jobIds = z.array(uuid).min(1).max(1000)

export const setJobPriorityInput = z
  .object({
    ids: jobIds,
    priority: z.number().int().min(-JOB_PRIORITY_MAX).max(JOB_PRIORITY_MAX).optional(),
    /** ahead of everything waiting for the same kind of unit */
    bump: z.literal(true).optional(),
  })
  .refine((x) => (x.priority === undefined) !== (x.bump === undefined), {
    message: "either a priority or bump",
  })

export const cancelJobsInput = z.object({
  ids: jobIds,
  reason: z.string().max(500).optional(),
})

export const JOB_STATES = ["queued", "assigned", "running", "ended"] as const
export const listJobsQuery = z.object({
  state: z.enum(JOB_STATES).optional(),
  on: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  after: uuid.optional(),
})

/** POST /jobs/status: batch status lookup for up to 500 job IDs in a single DB read. */
export const BATCH_JOB_STATUS_MAX = 500
export const batchJobStatusInput = z
  .object({
    ids: z.array(uuid).min(1).max(BATCH_JOB_STATUS_MAX),
  })
  .strict()
export type BatchJobStatusInput = z.input<typeof batchJobStatusInput>

export interface BatchJobRef {
  role: string | null
  system: string
  locator: string
  sizeBytes: number | null
  mediaType: string | null
  props: Record<string, unknown> | null
}

export interface BatchJobStatus {
  id: string
  status: (typeof JOB_STATES)[number]
  attempt: number
  outcome: (typeof JOB_OUTCOMES)[number] | null
  failure: string | null
  reason: string | null
  unitId: string | null
  startedAt: string | null
  endedAt: string | null
  research?: Record<string, unknown>
  folded: boolean
  metrics: Record<string, number>
  manifestLocator: string | null
  refs: BatchJobRef[]
}

export interface BatchJobStatusResult {
  jobs: BatchJobStatus[]
}

export const setUnitsInput = z.object({
  ids: z.array(uuid).min(1).max(1000),
  reason: z.string().max(500).optional(),
})

// ---------------------------------------------------------------- a runner's side

export const JOB_OUTCOMES = ["succeeded", "failed", "cancelled", "unknown"] as const
/** The status classes a job can reach: a type needs a status for each to be a job. */
export const JOB_CLASSES = ["pending", "running", ...JOB_OUTCOMES] as const
export const JOB_FAILURES = ["job", "unit", "infra", "invalid", "refused", "lost"] as const

export const runnerUnit = z.object({
  /** its name for the unit, unique to the runner */
  key: z.string().min(1).max(200),
  /**
   * an asset type. One the registry hasn't, named `<pack>.<name>`, is added to it as a research
   * endpoint (a driver's install is what registers its unit type)
   */
  type: z.string().min(1),
  /** what the type is, in a line: its label when this sync adds it to the registry */
  typeLabel: z.string().min(1).max(500).optional(),
  name: z.string().min(1).max(500).optional(),
  capacity: z.number().int().min(1).max(100_000).default(1),
  /** how much of it is free now */
  free: z.number().int().min(0).max(100_000),
  /** whether it's healthy: false takes it offline until it says otherwise */
  ok: z.boolean().default(true),
  reason: z.string().max(500).optional(),
  /**
   * why it can't take a job just now, when nothing is wrong with it (charging, homing): it stays
   * in service and is given nothing while it says so
   */
  busy: z.string().min(1).max(500).optional(),
})

/** Set a gate on a kind of unit (admins), or lift it (`on: null`). */
export const setGateInput = z.object({
  type: z.string().min(1),
  on: z.string().min(1).nullable(),
  description: z.string().max(1000).default(""),
})
export type SetGateInput = z.input<typeof setGateInput>

export const runnerHeld = z.object({ id: uuid, attempt: z.number().int().min(1) })

export const runnerReport = z.object({
  id: uuid,
  attempt: z.number().int().min(1),
  /**
   * `returned`: its site hands it back before anything of it started (its unit turned busy, was
   * held or went out of service as it arrived). It waits again as it was: no retry is spent
   */
  state: z.enum(["started", "ended", "returned"]),
  /** when it happened; clamped to between its assignment and now */
  at: isoDate.optional(),
  outcome: z.enum(JOB_OUTCOMES).optional(),
  failure: z.enum(JOB_FAILURES).optional(),
  reason: z.string().max(1000).optional(),
  /** merged into its record when it ends: what it observed, as it reports it */
  props: bounded(JOB_PROPS_MAX).optional(),
  metrics: z
    .array(ingestMetrics.omit({ entity: true, id: true, series: true }))
    .max(64)
    .optional(),
  /** where what it made is: pointers, never content */
  refs: z
    .array(ingestRef.omit({ entity: true }))
    .max(64)
    .optional(),
})

/** A camera a site offers (docs/cameras.md): it publishes it only while someone watches. */
export const CAMERA_QUALITIES = ["low", "high"] as const
export const runnerCamera = z.object({
  /** its name for the camera, unique to the site */
  key: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,99}$/),
  name: z.string().min(1).max(200).optional(),
  /** the unit it watches, by the site's key for it; none: the site itself */
  unit: z.string().min(1).max(200).optional(),
  qualities: z.array(z.enum(CAMERA_QUALITIES)).min(1).max(2),
  /** whether the site can read it: false says why in `reason` */
  ok: z.boolean().default(true),
  reason: z.string().max(500).optional(),
})
export type RunnerCamera = z.infer<typeof runnerCamera>

/**
 * One entry of a site's feed (docs/jobs.md, "A unit's feed"): a step it took, what a driver said
 * about its unit, or a batch of a job's log (`kind: "log"`, lines of one level and one source,
 * plain: the card draws both). No unit: the site's own
 */
export const progressWindow = z
  .record(
    z.string().max(100),
    z
      .object({
        first: z.number().optional(),
        min: z.number(),
        max: z.number(),
        last: z.number(),
        count: z.number().int().positive(),
      })
      .refine(
        (v) =>
          v.min <= v.last &&
          v.last <= v.max &&
          (v.first === undefined || (v.min <= v.first && v.first <= v.max))
      )
  )
  .refine((v) => JSON.stringify(v).length <= 20000)
export const runnerFeedEntry = z.object({
  seq: z.number().int().min(1),
  at: isoDate,
  unit: z.string().min(1).max(500).optional(),
  job: uuid.optional(),
  attempt: z.number().int().min(1).optional(),
  kind: z.string().min(1).max(32),
  level: z.enum(["info", "warn", "error"]),
  /** whose it is: the site's, the driver's, or the job's (what a process it runs prints); none
   *  (a site from before): a step is the site's, a log the driver's */
  source: z.enum(["site", "driver", "job"]).optional(),
  text: z.string().max(20_000),
  progress: progressWindow.optional(),
})

/** A sync's feed: numbered in the site's stream, each entry checked on its own */
export const runnerFeed = z.object({
  stream: uuid,
  entries: z.array(z.unknown()).max(1000),
})

export const runnerSyncInput = z.object({
  /** this process: another's on a live lease is refused */
  instance: z.string().min(1).max(128),
  version: z.string().max(64).optional(),
  /** every unit it offers, each call: only a change costs anything */
  units: z.array(runnerUnit).max(1000),
  /** every attempt it holds, in its journal and not finally reported */
  held: z.array(runnerHeld).max(10_000).default([]),
  /** each checked on its own: one that's wrong comes back in `rejected` */
  reports: z.array(z.unknown()).max(1000).default([]),
  /** take at most this many new jobs */
  maxAssign: z.number().int().min(0).max(500).default(100),
  /** every camera it offers, each call (only a change costs anything); absent: it has none to say */
  cameras: z.array(runnerCamera).max(32).optional(),
  /** a clean stop: this sync's reports go in, nothing is assigned, and the lease is given up so
   *  the next process needn't wait it out. Not sent on a crash: the lease protects that */
  leaving: z.boolean().optional(),
  /** what happens on its units and what their drivers say: `runnerFeed` */
  feed: z.unknown().optional(),
})
export type RunnerSyncInput = z.input<typeof runnerSyncInput>

export interface RunnerAssignment {
  id: string
  attempt: number
  type: string
  name: string
  summary: string | null
  unit: string
  units: number
  props: Record<string, unknown>
  /** retries left: while it has any, it must stop if it can't reach the platform for `leaseMs` */
  retries: number
  links: { rel: string; dst: string }[]
}

export interface RunnerSyncResult {
  assign: RunnerAssignment[]
  /** stop these, then report them cancelled */
  cancel: string[]
  /** no longer this runner's: stop them and forget them */
  stale: string[]
  /** reports that couldn't be taken as sent */
  rejected: { index: number; id: string | null; attempt: number | null; reason: string }[]
  /** when to call again */
  nextInMs: number
  /** Idle sites may interrupt the interval with an advisory wait. */
  mayWait?: boolean
  /** how long without a successful sync before its jobs with retries left must stop */
  leaseMs: number
  /**
   * the cameras someone is watching, and in which qualities: publish these (with `token`, into
   * LiveKit at `url`), stop the rest. Absent when this onyx-app has no LiveKit
   */
  streams?: RunnerStream[]
  /** its feed is here up to this number: the site can let it go */
  feedAck?: number
}

export interface RunnerStream {
  /** the site's key for the camera */
  camera: string
  qualities: (typeof CAMERA_QUALITIES)[number][]
  /** LiveKit's address */
  url: string
  /** lets it publish into this camera's room, and nothing else; good to join for 10 minutes */
  token: string
}

/** A unit's camera, for someone who can see the unit (GET /units/camera). */
export interface UnitCamera {
  id: string
  name: string | null
  qualities: (typeof CAMERA_QUALITIES)[number][]
  ok: boolean
  reason: string | null
}

export const watchCameraInput = z.object({ quality: z.enum(CAMERA_QUALITIES) })

/** POST /cameras/{id}/watch: keep watching for a while more, and how to. */
export interface CameraWatch {
  url: string
  /** lets the viewer watch this camera's room, and nothing else, for 10 minutes */
  token: string
  room: string
  /** when to send the next heartbeat */
  againInMs: number
}

/** POST /jobs/queue/pause: a reason, if given, goes in the org's events */
export const pauseQueueInput = z.object({
  reason: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((r) => r || undefined),
})
/**
 * POST /jobs/queue/clear: cancel every waiting job the caller may cancel (anyone's for an admin,
 * their own otherwise); or only those waiting for one kind of unit (`on`, pinned ones included); or
 * only those pinned to one unit (`unit`, its id), its own line. What's running is left alone:
 * stopping it is a cancel of that job.
 */
export const clearQueueInput = z
  .object({
    on: z.string().min(1).optional(),
    unit: uuid.optional(),
    reason: z
      .string()
      .trim()
      .max(500)
      .optional()
      .transform((r) => r || undefined),
  })
  .refine((x) => !(x.on && x.unit), { message: "a kind of unit or a unit, not both" })
export interface ClearQueueResult {
  /** how many waiting jobs it cancelled */
  cancelled: number
}
/** POST /jobs/queue/resume */
export const resumeQueueInput = z.object({ reason: z.string().trim().max(500).optional() })

export interface QueueState {
  paused: boolean
  pausedAt: string | null
  /** the actor entity that paused it */
  pausedBy: string | null
  reason: string | null
}

/** POST /sites/:id/icon (admins): a site's icon, a Lucide icon's name; null for the app's default */
export const siteIconInput = z.object({ icon: iconName.nullable() })

/** POST /sites/me: what a site says about itself when it starts */
export const siteReportInput = z.object({
  /** where its file server is, as people's browsers reach it */
  filesUrl: z
    .string()
    .url()
    .max(500)
    .regex(/^https?:\/\//, "an http(s) URL")
    .optional(),
  version: z.string().max(64).optional(),
})

/** A key a site checks download links with (Ed25519, as a JWK). */
export interface SiteLinkKey {
  kid: string
  alg: "EdDSA"
  jwk: { kty: "OKP"; crv: "Ed25519"; x: string }
}

/** GET /sites/me */
export interface SiteSelf {
  site: { id: string; name: string }
  org: { id: string; name: string; slug: string }
  linkKeys: SiteLinkKey[]
}

/** GET /sites (admins) */
export interface SiteRow {
  id: string
  name: string
  /** what it is at a glance, a Lucide icon's name (none: the app's default) */
  icon: string | null
  agentEntityId: string
  filesUrl: string | null
  version: string | null
  createdAt: string
  revokedAt: string | null
  /** a personal site's member, by name: it takes only their own and their runs' jobs. null: shared */
  owner: string | null
  /** the runner's last sync: what "online" is judged by */
  lastSyncAt: string | null
}

/** A file a job's run left on its site. */
export interface JobFile {
  locator: string
  /** its path within the run */
  path: string
  contentHash: string | null
  sizeBytes: number | null
  mediaType: string | null
  /** a link to download it, good until expiresAt; null: its site has no file server */
  url: string | null
  expiresAt: string
  /**
   * where it is on its site, under the site's state folder (`files/<job>/<attempt>/<path>`); null:
   * the site didn't say. On the machine that ran it: in the site's state folder, joined with this
   */
  sitePath: string | null
  /** it's in the org's storage (docs/storage.md), and `url` reads it from there */
  stored?: boolean
}

/** GET /jobs/:id/files */
export interface JobFiles {
  /** the site that holds them; null: the job left no files on a site */
  site: { id: string; name: string } | null
  /**
   * the folder on its site that holds them, under the site's state folder (`files/<job>/<attempt>`),
   * never the machine's own folders: a research run on that machine joins it to its site's
   */
  dir: string | null
  files: JobFile[]
}

/** the longest a site may say a file's folder is (a ref's `dir` prop), before it's cut to `files/<job>/<attempt>` */
export const SITE_DIR_MAX = 1000

/** The ref system a site-runner reports its files under: `<job>/<attempt>/<path>` on its file server. */
export const SITE_FILES_SYSTEM = "onyx-site"
