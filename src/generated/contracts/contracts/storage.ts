// Generated from packages/core/src/contracts/storage.ts in Onyx's monorepo (bun run agent:contracts): don't edit.
import { z } from "zod"

/** Onyx-provided storage (docs/storage.md): an admin turns it on or off for their org. */
export const setStorageInput = z.object({ enabled: z.boolean() }).strict()
export type SetStorageInput = z.infer<typeof setStorageInput>

/**
 * `off`: never turned on. `ready`: sites put jobs' files under the org's prefix. `disabled`:
 * turned off; what's there stays. `provisioning` and `failed` are for a customer's own bucket,
 * which is checked before it's used (not offered yet).
 */
export const STORAGE_STATES = ["off", "provisioning", "ready", "failed", "disabled"] as const
export type StorageState = (typeof STORAGE_STATES)[number]

export interface OrgStorage {
  /** whether this environment offers storage at all (it's configured with a bucket) */
  offered: boolean
  state: StorageState
  /** whose bucket: Onyx's (shared, the org under its own prefix), or the org's own (not offered yet) */
  provider: "onyx" | "customer" | null
  bucket: string | null
  /** where in the bucket the org's objects go: `orgs/<random>/` in Onyx's */
  keyPrefix: string | null
  region: string | null
  /** why a customer's bucket failed its check (not offered yet) */
  error: string | null
  enabledAt: string | null
  readyAt: string | null
  disabledAt: string | null
}

/** What an org keeps in storage (Admin → Storage). */
export interface StorageStats {
  /** what the org's jobs reported keeping there: each object (and version) once */
  reported: { objects: number; sizeBytes: number; lastAt: string | null }
  /** about what that costs a month, at S3 Standard's list price */
  monthlyUsd: number
}

/** What one campaign's jobs keep in the bucket (or the jobs in none), as reported. */
export interface StorageUsage {
  objects: number
  sizeBytes: number
  lastAt: string | null
}

/**
 * GET /storage/campaigns: what the org keeps by campaign (Admin → Storage), the most
 * first. A job is a campaign's when it reaches it through the graph (its experiment tests a
 * hypothesis in the campaign, or a scoring used that experiment); a job in two campaigns' is in
 * both, so the rows can add up to more than the bucket.
 */
export interface StorageCampaigns {
  campaigns: (StorageUsage & { id: string; name: string })[]
  /** what jobs in no campaign keep there; null when there's none */
  elsewhere: StorageUsage | null
}

/**
 * POST /sites/me/uploads: a runner asks where to put an attempt's files, for an attempt it holds.
 * A file's path is the one it has in the attempt (`out/`'s, and `_onyx/…`).
 */
export const STORAGE_UPLOADS_MAX = 64
export const siteUploadsInput = z
  .object({
    job: z.string().uuid(),
    attempt: z.number().int().min(1),
    files: z
      .array(
        z
          .object({
            path: z
              .string()
              .min(1)
              .max(1024)
              .refine(
                (p) =>
                  !p.startsWith("/") &&
                  !p.includes("\0") &&
                  !p.includes("\\") &&
                  p.split("/").every((s) => s !== "" && s !== "." && s !== ".."),
                "a relative path, without . or .. parts"
              ),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
            size: z.number().int().min(0),
          })
          .strict()
      )
      .max(STORAGE_UPLOADS_MAX),
  })
  .strict()
export type SiteUploadsInput = z.infer<typeof siteUploadsInput>

/** where each file goes: PUT its bytes to `url` with `headers`, then report `locator` with the version S3 answered */
export interface SiteUploads {
  /** null: the org keeps no files in storage (it's off, or not ready): keep them on the site */
  bucket: string | null
  uploads: { path: string; url: string; headers: Record<string, string>; locator: string }[]
  /** when the URLs stop working */
  expiresAt: string | null
}

/**
 * a runner asks for a record a job it holds reads, when it hasn't the files (docs/storage.md):
 * the one the job names (`record`, a scoring), or with `record` here, that one of the several it
 * names (`records`)
 */
export const siteRecordInput = z
  .object({
    job: z.string().uuid(),
    attempt: z.number().int().min(1),
    record: z.string().uuid().optional(),
  })
  .strict()
export type SiteRecordInput = z.infer<typeof siteRecordInput>

/** the record's files: GET each `url`, check its `sha256`, keep it at `path` in the attempt */
export interface SiteRecord {
  /** the job whose record it is, and which of its attempts */
  job: string
  attempt: number
  files: { path: string; url: string; sha256: string | null; size: number | null }[]
  /** when the URLs stop working */
  expiresAt: string
}
