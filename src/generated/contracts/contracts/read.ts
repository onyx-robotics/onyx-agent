// Generated from packages/core/src/contracts/read.ts in Onyx's monorepo (bun run agent:contracts): don't edit.
/**
 * Read-path contracts, shared by the API, the agent tools and the SDK.
 */
import { z } from "zod"

import { BIG_DIM, nodeRef, viewSpec, viewWhere } from "../view/spec"
import { plotPick } from "./plots"

const uuid = z.string().uuid()

/** Items behind view elements: a lane, a node, a flow (two keys), a time bucket. */
export const itemsQuery = z.object({
  spec: viewSpec,
  /** element keys of the view (AND): one for a node or lane, two for a flow */
  keys: z.array(z.string().min(1)).max(4).default([]),
  /**
   * lane keys of the view: the items in at least one of them (and in `keys`): a tree drawing the
   * items of its quiet lanes asks for them at once
   */
  lanes: z.array(z.string().min(1)).max(500).optional(),
  /**
   * the element and header keys the view shows (its display frontier), so Other means what the
   * view showed; without it, Other is recounted
   */
  shown: z.array(z.string().min(1)).max(5000).optional(),
  /** bucket start (epoch ms) on the view's time axis */
  bucket: z.number().int().optional(),
  highlighted: z.boolean().default(false),
  /** what a plot picked (docs/plots-design.md §10): each item says whether it's picked */
  pick: plotPick.optional(),
  /** with `pick`: only the picked items */
  picked: z.boolean().default(false),
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(500).default(50),
})
export type ItemsQueryInput = z.input<typeof itemsQuery>

/** An item's neighbours, one edge away, for drawing them on a tree's lanes (items/neighbours.ts). */
export const neighboursQuery = z.object({
  /** relation keys (sub-relations included); default: every relation */
  relations: z.array(z.string()).optional(),
  /** the newest per relation and direction */
  limit: z.number().int().min(1).max(100).default(20),
})
export type NeighboursQueryInput = z.input<typeof neighboursQuery>

/** A series' flow (docs/jobs.md): what's waiting, running and just finished among its items. */
export const flowQuery = z.strictObject({
  spec: viewSpec,
  /** the series' lanes: any of them (none: every item of the view) */
  lanes: z.array(z.string().min(1)).max(500),
  /** the element and header keys the view shows (its display frontier) */
  shown: z.array(z.string().min(1)).max(5000),
  /** how much of the queue's head, how many running and how many of the newest finished to send */
  head: z.number().int().min(1).max(1024).default(256),
  running: z.number().int().min(1).max(1024).default(256),
  done: z.number().int().min(1).max(200).default(100),
})
export type FlowQueryInput = z.input<typeof flowQuery>

/**
 * A card's queue (docs/jobs.md, "The queue"; @onyx/core/view queue.ts): its flow, and what a flow
 * doesn't say (places in line, what finished in the last hour, the units serving it, estimates).
 */
export const queueQuery = z.strictObject({
  ...flowQuery.shape,
  /** how many of what finished in the last hour to send in full, newest first */
  finished: z.number().int().min(1).max(500).default(200),
})
export type QueueQueryInput = z.input<typeof queueQuery>

/**
 * A card's queue over a window of the past (docs/jobs.md, "Runs and busy time"): its units' busy
 * time in bins, their state over it, and with `runs`, the runs on them (the card's marked).
 * `from` and `to` are ms, on `bin`'s boundaries.
 */
export const queueHistoryQuery = z
  .strictObject({
    spec: viewSpec,
    lanes: z.array(z.string().min(1)).max(500),
    shown: z.array(z.string().min(1)).max(5000),
    /** the units to read (the card's: those serving it) */
    units: z.array(uuid).max(200),
    from: z.number().int(),
    to: z.number().int(),
    bin: z.enum(["5m", "15m", "1h", "6h", "1d", "7d", "28d"]),
    runs: z.boolean().default(false),
  })
  .refine((q) => q.to > q.from, { message: "to is after from" })
  .refine((q) => q.to - q.from <= 3 * 366 * 86_400_000, { message: "at most three years at once" })
export type QueueHistoryQueryInput = z.input<typeof queueHistoryQuery>

/**
 * What ended on a site's units (the Sites page's Completed list), newest first, a page at a time:
 * `after` the last run of the page before (none: the newest).
 */
export const siteRunsQuery = z.strictObject({
  units: z.array(uuid).min(1).max(200),
  after: z
    .strictObject({
      end: z.number().int(),
      unit: uuid,
      start: z.number().int(),
      attempt: z.number().int(),
    })
    .nullable()
    .default(null),
  /**
   * only those that ended at or after this (µs since the epoch: the newest a list has, which comes
   * again), the newest `limit`: what's new at its head (`after` is then not given)
   */
  since: z.number().int().nullable().default(null),
  limit: z.number().int().min(1).max(200).default(50),
})
export type SiteRunsQueryInput = z.input<typeof siteRunsQuery>

/**
 * Sites Semantic Zoom Level 0 (`GET /views/sites/fleet`): compact fleet snapshot + 1-min
 * `unit_busy_minute` utilization bins + queue aggregates + recent done.
 */
export const sitesFleetQuery = z.object({
  minutes: z.coerce.number().int().min(1).max(1440).default(60),
  since: z.string().max(128).optional(),
})
export type SitesFleetQueryInput = { minutes?: number; since?: string }

/**
 * Sites Semantic Zoom zoomed/open cards (`POST /views/sites/jobs`): filtered slice of live jobs
 * directly from `onyx.job`.
 */
export const SITES_ACTIVE_STATES = ["queued", "assigned", "running"] as const
export const sitesActiveJobsQuery = z.strictObject({
  runner: uuid.optional(),
  unitIds: z.array(uuid).max(500).optional(),
  states: z.array(z.enum(SITES_ACTIVE_STATES)).min(1).max(3).optional(),
  limit: z.number().int().min(1).max(2000).default(500),
  afterId: uuid.optional(),
})
export type SitesActiveJobsQueryInput = z.input<typeof sitesActiveJobsQuery>

/**
 * Single-snapshot relational `/graph` load (`POST /views/graph/snapshot`): campaigns summary,
 * chosen campaign detail (unlimited tracks + paginated/searchable hypotheses), fields, and
 * zoom-adaptive LOD (`grid` + `best` above `lodThreshold`, or `frame` at/below it).
 */
export const graphSnapshotQuery = z.strictObject({
  campaign: uuid.optional(),
  track: uuid.optional(),
  search: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0),
  to: z.number().int().min(0).optional(),
  x: z.string().min(1).max(200).optional(),
  y: z.string().min(1).max(200).optional(),
  viewport: z
    .strictObject({
      xMin: z.number().finite(),
      xMax: z.number().finite(),
      yMin: z.number().finite(),
      yMax: z.number().finite(),
    })
    .refine((v) => v.xMax >= v.xMin && v.yMax >= v.yMin, "viewport min must be <= max")
    .optional(),
  lodThreshold: z.number().int().min(0).max(50_000).default(2500),
})
export type GraphSnapshotQueryInput = z.input<typeof graphSnapshotQuery>

/** On-demand N-hop lineage chain for a single run (`GET /runs/[id]/lineage`). */
export const runLineageQuery = z.object({
  depth: z.coerce.number().int().min(1).max(100).default(40),
})
export type RunLineageQueryInput = { depth?: number }

/**
 * Who's on a campaign's work right now (the Graph's Agents and Units): the hypotheses and tracks
 * (entity ids) to say it for.
 */
export const graphResourcesQuery = z.strictObject({
  keys: z.array(z.guid()).min(1).max(500),
})
export type GraphResourcesQueryInput = z.input<typeof graphResourcesQuery>

/**
 * How much of who's time a campaign's rows have had (the Graph's Agents and Units, all along): each
 * row's key and what it counts (a closed row: it and what's under it), hypothesis and track ids.
 */
export const graphAttentionQuery = z.strictObject({
  rows: z
    .array(z.strictObject({ key: z.guid(), members: z.array(z.guid()).min(1).max(500) }))
    .min(1)
    .max(500),
})
export type GraphAttentionQueryInput = z.input<typeof graphAttentionQuery>

/**
 * The Graph's hypotheses and tracks, as it reads them (their names, how they stand, what they're
 * in and came of): the items, and the relations of theirs to read (keys). As many as a lane group
 * shows: the org's tracks are read as one (`BIG_DIM`; a group shows every value up to it).
 */
export const graphRecordsQuery = z.strictObject({
  ids: z.array(z.guid()).min(1).max(BIG_DIM),
  rels: z.array(z.string().min(1)).min(1).max(10),
})
export type GraphRecordsQueryInput = z.input<typeof graphRecordsQuery>

/**
 * A campaign's Graph in one read (items/graph-campaign.ts): `to`, the day's end its reads end at.
 * With `campaign` (one the page has listed: its conditions and tracks), that one; else the org's
 * campaigns too, and the one asked for (`goal`), or the one worked on last.
 */
export const graphCampaignQuery = z.strictObject({
  to: z.number().int().min(0),
  goal: z.guid().nullable().default(null),
  campaign: z
    .strictObject({
      toward: viewWhere,
      // (the page reads a campaign through at most TRACKS_MOST of them: view/graph-campaign.ts)
      tracks: z.array(z.guid()).max(50),
    })
    .optional(),
})
export type GraphCampaignQueryInput = z.input<typeof graphCampaignQuery>

/** A campaign's lineage (items/graph-lineage.ts): what each of its runs built on. */
export const graphLineageQuery = z.strictObject({ campaign: z.guid() })
export type GraphLineageQueryInput = z.input<typeof graphLineageQuery>

/** What a flow's new items are, past what a delta says. */
export const flowItemsQuery = z.strictObject({ ids: z.array(z.guid()).min(1).max(200) })

/**
 * A queue's items (`/views/queue/items`): those to be filled in (`ids`, as a flow's), and where
 * these and others wait (`places`: what's on show whose details it holds).
 */
export const queueItemsQuery = z
  .strictObject({
    ids: z.array(z.guid()).max(200),
    places: z.array(z.guid()).max(200).default([]),
  })
  .refine((q) => q.ids.length + q.places.length > 0, { message: "ids or places" })

export const lineageQuery = z.object({
  direction: z.enum(["up", "down", "both"]).default("both"),
  depth: z.number().int().min(1).max(6).default(3),
  limit: z.number().int().min(1).max(500).default(200),
  /** lineage relation keys (sub-relations included); default: every lineage relation */
  relations: z.array(z.string()).optional(),
})
export type LineageQueryInput = z.input<typeof lineageQuery>

export const searchQuery = z.object({
  q: z.string().min(1).max(200),
  types: z.array(z.string()).default([]),
  limit: z.number().int().min(1).max(100).default(20),
  /**
   * each item's serving row as the viewer's views count it, so a client keeps only what's in a
   * view's lanes (`contrib`): an Inspector searching its series
   */
  rows: z.boolean().default(false),
})
export type SearchQueryInput = z.input<typeof searchQuery>

export const feedQuery = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  entity: uuid.optional(),
  eventTypes: z.array(z.string()).default([]),
})
export type FeedQueryInput = z.input<typeof feedQuery>

export const changesQuery = z.object({
  /** the cursor of the previous page; omit to read from the start of the log */
  after: z.string().optional(),
  limit: z.number().int().min(1).max(1000).default(200),
})
export type ChangesQueryInput = z.input<typeof changesQuery>

export const facetTreeQuery = z.object({
  dim: z.string().min(1),
  /** children of this node; roots when omitted */
  parent: z.string().optional(),
  /** label search over the whole dimension instead of one level */
  q: z.string().max(200).optional(),
  /** these nodes (to label them), instead of a level or a search */
  keys: z.array(z.string().min(1)).max(200).optional(),
  /** with `keys`: their ancestors too, the branches down to them */
  ancestors: z.boolean().default(false),
  /** counts within this item set (its columns are ignored) */
  spec: viewSpec.partial({ columns: true }).optional(),
  limit: z.number().int().min(1).max(500).default(100),
})
export type FacetTreeQueryInput = z.input<typeof facetTreeQuery>

export const failureRatesQuery = z.object({
  spec: viewSpec.partial({ columns: true }).prefault({}),
  by: z.string().min(1),
  expanded: z.array(z.string()).default([]),
  limit: z.number().int().min(1).max(200).default(30),
})
export type FailureRatesQueryInput = z.input<typeof failureRatesQuery>

export const reusableDataQuery = z.object({
  q: z.string().max(200).optional(),
  /** facet nodes the data should relate to (hardware, topic, ...): all must match */
  near: z.array(nodeRef).default([]),
  types: z.array(z.string()).default(["dataset"]),
  limit: z.number().int().min(1).max(100).default(20),
})
export type ReusableDataQueryInput = z.input<typeof reusableDataQuery>

export const baselineQuery = z.object({
  id: uuid,
  /** metric context (evaluation protocol, dataset); default: every context */
  context: uuid.optional(),
})
export type BaselineQueryInput = z.input<typeof baselineQuery>
