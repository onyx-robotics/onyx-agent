import { familyRecipe, openFamily, familyCommand, activeFamily, getFamily } from "./family"
/**
 * The commands agents use (`onyx research <command>`), run from their shells inside a run. Each
 * writes to the platform with the run's key, naming the agent that asked as the author
 * (`ONYX_AGENT`), and to the run's directory what the supervisor needs to see.
 */
import { appendFileSync, existsSync, realpathSync, readFileSync } from "node:fs"
import { basename, isAbsolute, join, relative, sep } from "node:path"
import { parseArgs } from "node:util"

import { FILE_MAX_BYTES } from "../generated/contracts/contracts"
import type { KgResult } from "../generated/contracts/contracts"
import type { OnyxClient } from "../sdk"

import { NO_TOOLS, runAgent } from "./agents"
import { loadConfig, type LoadedConfig, modelFor } from "./config"
import {
  changedPaths,
  measurementOf,
  resolveRemoteBaseAsync,
  submitCodePatch,
  submitCommitPatch,
  type CodePatchRef,
} from "./git"
import { client, SOURCE, upsert } from "./platform"
import { limitsText, timeLimits } from "./limits"
import { ghostPrompt, PACKETS_DIR } from "./prompts"
import { experimentJobs, gateScoring, scored, scoringOf } from "./stages"
import { runFromEnv, type Board, type WorkerAdmission, type RunDir } from "./state"

export type { Board } from "./state"

/**
 * At or above this, an insight is close enough that its writer should say how theirs relates: the
 * embedding model scores unrelated notes about 0.8 (docs/knowledge-graph.md), so a lower bar shows
 * a worker nearly everything. At most SIMILAR_SHOWN of them, nearest first.
 */
const SIMILAR = 0.88
const SIMILAR_SHOWN = 3
const NOTE_KINDS = ["insight", "dead_end", "promising_direction", "risk", "transfer_note"]
/** what an experiment is for (skills/onyx-research-worker, "Common experiment shapes") */
export const EXPERIMENT_KINDS = ["measure", "diagnose", "repeat", "ablate", "variant"]

class Usage extends Error {}

const list = (s: string | undefined) =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
const short = (id: string) => id.slice(-8)

interface Env {
  run: RunDir
  cfg: LoadedConfig
  onyx: OnyxClient
  agent: string
}

function env(): Env {
  const run = runFromEnv()
  const cfgPath = process.env.ONYX_RESEARCH_CONFIG
  if (!cfgPath) throw new Error("ONYX_RESEARCH_CONFIG isn't set")
  const agent = process.env.ONYX_AGENT
  if (!agent) throw new Error("ONYX_AGENT isn't set")
  return { run, cfg: loadConfig(cfgPath), onyx: client(), agent }
}

const board = (run: RunDir) => run.read<Board>("board.json") ?? { tracks: [], hypotheses: [] }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The ids this run knows: its board's hypotheses and tracks, and its experiments. */
function runIds(run: RunDir, b: Board): string[] {
  const s = run.state()
  return [
    ...b.hypotheses.map((h) => h.id),
    ...b.tracks.map((t) => t.id),
    ...Object.keys(s.results ?? {}),
    ...Object.values(s.workers ?? {}).flatMap((w) => [
      ...w.experiments,
      ...(run.read<string[]>(`workers/${w.task}/pending.json`) ?? []),
    ]),
  ]
}

/**
 * An id as an agent gives it, the way `--track` and `withdraw` take one: whole (anything in the
 * graph), or the end of one of `known`. What doesn't resolve is a usage error naming the flag,
 * not an ingest's unknown ref.
 */
function resolveRef(known: string[], ref: string, flag: string, what: string): string {
  if (UUID.test(ref)) return ref
  const hits = [...new Set(known.filter((id) => id.endsWith(ref)))]
  if (hits.length === 1) return hits[0]!
  throw new Usage(
    hits.length
      ? `${flag} ${ref}: the end of ${hits.length} ids (${hits.join(", ")}): give more of it`
      : `${flag} ${ref}: no ${what} of this run's id ends with it: give its full id`
  )
}

/** A change to the board as it is now (another command may have changed it meanwhile). */
const updateBoard = (run: RunDir, change: (b: Board) => void) =>
  run.update<Board>("board.json", (b) => {
    const now = b ?? { tracks: [], hypotheses: [] }
    change(now)
    return now
  })

/**
 * An aspect is the same aspect by its name, normalized (case, spaces and punctuation aside), never
 * by its embedding: gte-small scores unrelated short names about 0.8 against each other
 * (docs/knowledge-graph.md), so "Algorithm choice" came out a duplicate of "Sieve memory layout".
 */
const aspectKey = (name: string) => `aspect:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`

/** An aspect's id by name: the one of the same name, or a new one. */
async function aspectId(onyx: OnyxClient, name: string, author: string): Promise<string> {
  return upsert(onyx, aspectKey(name), { type: "topic", name, createdBy: author })
}

function formatResult(r: KgResult): string {
  const it = r.item
  const kind = it.noteKind ? ` ${it.noteKind}` : ""
  const sim = r.similarity !== null ? ` sim ${r.similarity.toFixed(2)}` : ""
  const sup = r.superseded ? " [SUPERSEDED]" : ""
  const links = r.links
    .slice(0, 6)
    .map(
      (l) =>
        `${l.dir === "out" ? "" : "<-"}${l.rel} ${l.item.type} "${l.item.name}" (${l.item.id}${l.item.status ? `, ${l.item.status}` : ""})`
    )
    .join("; ")
  return `- ${it.id} ${it.type}${kind}${sim}${sup}: ${it.name}${it.summary ? `\n    ${it.summary.replace(/\s+/g, " ").slice(0, 400)}` : ""}${links ? `\n    links: ${links}` : ""}`
}

/** The related read, as text an agent reads. */
export async function relatedText(onyx: OnyxClient, input: Parameters<OnyxClient["related"]>[0]) {
  const r = await onyx.related(input)
  return r.results.map(formatResult).join("\n")
}

/** The board as the var-op reads it: slots, tracks, hypotheses with their results, best commits. */
export function boardText(run: RunDir, cfg: LoadedConfig): string {
  const b = board(run)
  const meta = run.store.readMetaFields()
  if (!meta) throw new Error("No research run")
  const s = {
    workers: Object.fromEntries(run.listWorkers().map((w) => [w.task, w] as const)),
    results: run.store.boardResults(),
  }
  const lines: string[] = []
  const now = Date.now()
  const left = Math.max(0, Math.round((Number(meta.deadline) - now) / 60_000))
  const last = run.read<WorkerAdmission>("worker-admission.json")
  const admission =
    last && last.campaign === meta.campaign && last.requested === cfg.workers ? last : null
  const capacity = admission?.capacity ?? cfg.workers
  // only a turn running holds a slot: a worker waiting on its experiments holds none
  const workers = Object.values(s.workers)
  const inSlots = workers.filter((w) => w.phase === "running" || w.phase === "starting").length
  const backInLine = workers.filter((w) => w.phase === "queued").length
  const waiting = workers.filter((w) => w.phase === "waiting").length
  const queuedNew = b.hypotheses.filter((h) => !s.workers[h.task]).length
  const free =
    admission?.reason || now >= Number(meta.deadline)
      ? 0
      : Math.max(0, capacity - inSlots - backInLine - queuedNew)
  lines.push(`Time limit per experiment (a hard cutoff): ${limitsText(timeLimits(run, cfg))}.`)
  lines.push(
    `${left} minutes of proposing left. ${cfg.workers} worker slots requested, ${capacity} effective. ${inSlots} running or starting, ${backInLine} resuming, ${queuedNew} new hypotheses queued. ${waiting} waiting for experiments hold no slot.${free ? ` ${free} slots will sit idle. Queue at least ${free} more hypotheses.` : ""}`
  )
  if (admission?.reason)
    lines.push(
      `New turns held back as of ${new Date(admission.since).toISOString()} due to ${admission.reason}.`
    )
  let oldest = now
  for (const w of workers) {
    if (w.phase === "queued") oldest = Math.min(oldest, w.queuedSince ?? now)
    if (w.phase !== "waiting") continue
    oldest = Math.min(oldest, w.waitingSince ?? now)
    const id = activeFamily(run, w.task)
    if (id) {
      const f = getFamily(run, id)
      const finished = f.cursor + (f.page?.filter((t) => s.results[t.id]).length ?? 0)
      const action = run.read<string>(`families/${id}/control`)
      lines.push(
        `Family ${id} has ${finished} of ${f.total} results${action ? ` (${action} requested)` : ""}.`
      )
    }
  }
  if (oldest < now)
    lines.push(
      `Oldest observed wait for results or a resumed turn is ${Math.floor((now - oldest) / 1000)} s.`
    )
  const taskState = (task: string) => {
    const w = s.workers[task]
    return w
      ? w.phase === "done"
        ? "done"
        : w.phase === "waiting"
          ? "waiting on an experiment (holds no slot)"
          : w.phase === "queued"
            ? "back in line for a slot, with its results"
            : "running a turn in a slot"
      : "queued"
  }
  lines.push("\n## Tracks")
  for (const t of b.tracks)
    lines.push(`- ${t.id} [${t.status}, weight ${t.weight}] ${t.name}: ${t.why}`)
  if (!b.tracks.length) lines.push("(none yet)")
  const measurements = new Set(Object.values(s.results).map((r) => r.measurement ?? "-"))
  const several = measurements.size > 1
  lines.push("\n## Hypotheses")
  for (const h of b.hypotheses) {
    const w = s.workers[h.task]
    const ids = w
      ? [...w.experiments, ...(run.read<string[]>(`workers/${w.task}/pending.json`) ?? [])]
      : []
    const res = ids
      .map((x) => {
        const r = s.results[x]
        if (!r) return `${short(x)} in flight`
        const m = Object.entries(r.metrics)
          .map(([k, v]) => `${k}=${+v.toPrecision(4)}`)
          .join(" ")
        return `${short(r.id)} ${r.kind ?? "measure"} ${r.outcome ?? "?"} ${m} @${r.commit.slice(0, 10)}${several ? ` (measurement ${r.measurement ?? "-"})` : ""}`
      })
      .join("; ")
    lines.push(
      `- ${h.id} [${taskState(h.task)}]${h.measurement ? " [measurement]" : ""} track ${short(h.track)}: ${h.title}${res ? `\n    experiments: ${res}` : ""}`
    )
  }
  if (!b.hypotheses.length) lines.push("(none yet)")
  lines.push(
    `\n## Best commits (diagnostic runs left out${several ? "; results measured differently are never compared" : ""})`
  )
  const ok = Object.values(s.results).filter(
    (r) => r.outcome === "succeeded" && (r.kind ?? "measure") !== "diagnose"
  )
  const byMeasurement = new Map<string, typeof ok>()
  for (const r of ok) {
    const key = r.measurement ?? "-"
    const group = byMeasurement.get(key)
    if (group) group.push(r)
    else byMeasurement.set(key, [r])
  }
  if (!byMeasurement.size) byMeasurement.set("-", [])
  for (const [measured, rs] of byMeasurement) {
    if (several) lines.push(`Measured by ${measured}:`)
    for (const m of cfg.metrics) {
      const best = rs
        .filter((r) => m.key in r.metrics)
        .sort((a, b) =>
          m.better === "higher"
            ? b.metrics[m.key]! - a.metrics[m.key]!
            : a.metrics[m.key]! - b.metrics[m.key]!
        )
        .slice(0, 3)
      lines.push(
        `- ${m.key} (${m.better}): ${best.map((r) => `${+r.metrics[m.key]!.toPrecision(4)} @${r.commit} (experiment ${r.id})`).join(", ") || "none yet"}`
      )
    }
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------- commands

const COMMANDS: Record<
  string,
  { help: string; run: (args: string[], openEnv: () => Env) => Promise<string> }
> = {
  aspect: {
    help: 'aspect "<name>" "<description>": an aspect of the system (base agent)',
    async run(args, openEnv) {
      const [name, description] = args
      if (!name) throw new Usage("aspect needs a name")
      const e = openEnv()
      const key = aspectKey(name)
      const there = await e.onyx.resolve({ system: SOURCE, key }).catch(() => null)
      if (there) return `exists: ${there.id} "${name}" (use it)`
      const id = await upsert(e.onyx, key, {
        type: "topic",
        name,
        summary: description,
        createdBy: e.agent,
      })
      return `aspect ${id}: ${name}`
    },
  },

  board: {
    help: "board: tracks, hypotheses, results and the best commits (var-op)",
    async run(_args, openEnv) {
      const e = openEnv()
      return boardText(e.run, e.cfg)
    },
  },

  track: {
    help: 'track open "<name>" --why "<text>" [--weight w] | track set <track> [--weight w] [--status s] (var-op)',
    async run(args, openEnv) {
      const [verb, ...rest] = args
      const { values: o, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          why: { type: "string" },
          weight: { type: "string" },
          status: { type: "string" },
        },
      })
      const e = openEnv()
      const s = e.run.state()
      const b = board(e.run)
      if (verb === "open") {
        const name = positionals[0]
        if (!name || !o.why) throw new Usage('track open "<name>" --why "<rationale>"')
        const weight = Number(o.weight ?? 1)
        const id = e.onyx.newId()
        await e.onyx.ingest({
          items: [
            {
              id,
              type: "track",
              name,
              summary: o.why,
              status: "exploring",
              props: { weight },
              createdBy: e.agent,
            },
          ],
          edges: [{ rel: "in_campaign", src: id, dst: s.campaign }],
        })
        updateBoard(e.run, (now) => {
          now.tracks.push({ id, name, why: o.why!, status: "exploring", weight })
        })
        return `track ${id}: ${name}`
      }
      if (verb === "set") {
        const t = b.tracks.find(
          (x) => x.id === positionals[0] || x.id.endsWith(positionals[0] ?? "-")
        )
        if (!t) throw new Usage(`no track ${positionals[0]}`)
        const patch: { status?: string; props?: Record<string, unknown> } = {}
        if (o.weight !== undefined) {
          t.weight = Number(o.weight)
          patch.props = { weight: t.weight }
        }
        if (o.status) t.status = patch.status = o.status
        if (patch.props) await e.onyx.updateEntity(t.id, { props: patch.props })
        if (patch.status) await e.onyx.setStatus(t.id, patch.status)
        updateBoard(e.run, (now) => {
          const there = now.tracks.find((x) => x.id === t.id)
          if (there) Object.assign(there, { weight: t.weight, status: t.status })
        })
        return `track ${t.id}: ${t.status}, weight ${t.weight}`
      }
      throw new Usage("track open | track set")
    },
  },

  propose: {
    help: 'propose --track <track> --title "<hypothesis>" --why "<text>" [--base <commit>] [--informed-by ids] [--reworks <hypothesis>] [--about "aspect,..."] [--priority n] [--measurement] (var-op; --measurement: it changes how results are measured)',
    async run(args, openEnv) {
      const { values: o } = parseArgs({
        args,
        options: {
          track: { type: "string" },
          title: { type: "string" },
          why: { type: "string" },
          base: { type: "string" },
          "informed-by": { type: "string" },
          reworks: { type: "string" },
          about: { type: "string" },
          priority: { type: "string" },
          measurement: { type: "boolean" },
        },
      })
      if (!o.track || !o.title || !o.why)
        throw new Usage("propose needs --track, --title and --why")
      const e = openEnv()
      const b = board(e.run)
      const track = b.tracks.find((t) => t.id === o.track || t.id.endsWith(o.track!))
      if (!track) throw new Usage(`no track ${o.track}: open one first`)
      const id = e.onyx.newId()
      const task = e.onyx.newId()
      const priority = Math.round(Number(o.priority ?? 0))
      const base = o.base ?? null
      const known = runIds(e.run, b)
      const informedBy = list(o["informed-by"]).map((x) =>
        resolveRef(known, x, "--informed-by", "hypothesis, track or experiment")
      )
      const reworks = o.reworks
        ? resolveRef(
            b.hypotheses.map((h) => h.id),
            o.reworks,
            "--reworks",
            "hypothesis"
          )
        : null
      const edges = [
        { rel: "in_track", src: id, dst: track.id },
        // and its run, so the campaign's plot (onyx research plot) finds its experiments
        { rel: "in_campaign", src: id, dst: e.run.state().campaign },
        ...informedBy.map((x) => ({ rel: "informed_by", src: id, dst: x })),
        ...(reworks ? [{ rel: "reworks", src: id, dst: reworks }] : []),
      ]
      for (const name of list(o.about))
        edges.push({ rel: "about", src: id, dst: await aspectId(e.onyx, name, e.agent) })
      await e.onyx.ingest({
        items: [
          {
            id,
            type: "hypothesis",
            name: o.title.slice(0, 500),
            summary: o.why.slice(0, 4000),
            status: "proposed",
            ...(o.measurement ? { props: { measurement: true } } : {}),
            createdBy: e.agent,
          },
        ],
        edges,
      })
      await e.onyx.submitJobs([
        {
          id: task,
          type: "worker_task",
          on: "agent_worker",
          name: o.title.slice(0, 500),
          summary: o.why.slice(0, 4000),
          priority,
          props: {
            hypothesis: id,
            base_commit: base ?? e.cfg.baseBranch,
            track: track.id,
            ...(o.measurement ? { measurement: true } : {}),
          },
          links: [{ rel: "tests", dst: id }],
          createdBy: e.agent,
        },
      ])
      updateBoard(e.run, (now) => {
        now.hypotheses.push({
          id,
          title: o.title!,
          track: track.id,
          task,
          priority,
          base,
          at: Date.now(),
          ...(o.measurement ? { measurement: true } : {}),
        })
      })
      return `${o.measurement ? "measurement " : ""}hypothesis ${id} queued (task ${task})`
    },
  },

  withdraw: {
    help: "withdraw <hypothesis>: drop one that's still queued (var-op)",
    async run(args, openEnv) {
      const e = openEnv()
      const b = board(e.run)
      const h = b.hypotheses.find((x) => x.id === args[0] || x.id.endsWith(args[0] ?? "-"))
      if (!h) throw new Usage(`no hypothesis ${args[0]}`)
      const res = await e.onyx.cancelJobs([h.task], "withdrawn by the variational operator")
      // only a task still waiting is withdrawn: one a worker has taken runs on (its first turn
      // isn't stopped by a cancel), and one already over or not the run's to cancel stays as it is
      const job = res.jobs.find((j) => j.id === h.task)
      if (job?.state !== "ended")
        return job
          ? `not withdrawn: ${h.id} has already started (a worker took its task ${h.task}); it runs to its end`
          : `not withdrawn: ${h.task}, the task of ${h.id}, isn't waiting in the queue any more`
      await e.onyx.setStatus(h.id, "abandoned")
      // off the board, as the deadline's cancel does: it won't run, so it isn't queued
      updateBoard(e.run, (now) => {
        now.hypotheses = now.hypotheses.filter((x) => x.task !== h.task)
      })
      return `withdrawn ${h.id}`
    },
  },

  related: {
    help: 'related "<text>" | related --item <id> [--types note,hypothesis] [--limit n]',
    async run(args, openEnv) {
      const { values: o, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { item: { type: "string" }, types: { type: "string" }, limit: { type: "string" } },
      })
      const e = openEnv()
      const text = await relatedText(e.onyx, {
        ...(o.item ? { item: o.item } : { q: positionals.join(" ") }),
        types: list(o.types),
        limit: Number(o.limit ?? 8),
      })
      return text || "nothing related yet"
    },
  },

  ask: {
    help: 'ask <insight or agent> "<question>": ask the worker that wrote it',
    async run(args, openEnv) {
      const [ref, ...q] = args
      const question = q.join(" ")
      if (!ref || !question) throw new Usage('ask <insight or agent> "<question>"')
      const e = openEnv()
      const s = e.run.state()
      const item = (await e.onyx.getEntity(ref)) as {
        id: string
        type?: string
        createdBy?: string | null
        created_by?: string | null
      }
      const author =
        item.type === "ai_agent" ? item.id : (item.createdBy ?? item.created_by ?? null)
      if (!author) return "that item has no author to ask"
      const state = e.run.readGhost(author)
      if (state === null)
        return "its author left no state to answer from (it may still be working, or be from another machine's run)"
      const agentItem = (await e.onyx.getEntity(author)) as { name?: string }
      const r = await runAgent({
        agent: e.cfg.agent,
        prompt: ghostPrompt(agentItem.name ?? author, state, question),
        model: modelFor(e.cfg, "ghost"),
        cwd: e.run.path("repo"),
        env: {},
        resume: s.base.session ?? undefined,
        fork: true,
        log: e.run.path("logs", "ghosts.log"),
        timeoutMs: 300_000,
        // it answers from its state, which is in the prompt
        tools: NO_TOOLS,
      })
      return r.ok ? r.text : `the ghost couldn't answer: ${r.text.slice(0, 500)}`
    },
  },

  journal: {
    help: 'journal "<note>": the var-op\'s own notes',
    async run(args, openEnv) {
      const e = openEnv()
      appendFileSync(
        e.run.path("journal.md"),
        `\n- ${new Date().toISOString().slice(11, 16)} ${args.join(" ")}`
      )
      return "noted"
    },
  },

  family: {
    help: "family <id> inspect|export|pause|resume|cancel|retry [trial index]",
    async run([id, action, index], openEnv) {
      if (!id || !action) throw new Usage("Specify the family ID and action")
      return familyCommand(
        openEnv().run,
        id,
        action,
        process.env.ONYX_TASK,
        index === undefined ? undefined : Number(index)
      )
    },
  },

  experiment: {
    help: `experiment --endpoint <type> --kind ${EXPERIMENT_KINDS.join("|")} -m "<what it tests>" [--packet <repo path>] [--family <recipe.json>] (worker)`,
    async run(args, openEnv) {
      const { values: o } = parseArgs({
        args,
        options: {
          endpoint: { type: "string" },
          m: { type: "string", short: "m" },
          packet: { type: "string" },
          family: { type: "string" },
          kind: { type: "string" },
        },
      })
      const kind = o.kind ?? "measure"
      if (!EXPERIMENT_KINDS.includes(kind))
        throw new Usage(`--kind: ${EXPERIMENT_KINDS.join(", ")}`)
      const e = openEnv()
      const task = process.env.ONYX_TASK
      if (!task) throw new Usage("experiment is a worker's command")
      const ep =
        e.cfg.endpoints.find((x) => x.type === o.endpoint) ??
        (e.cfg.endpoints.length === 1 ? e.cfg.endpoints[0] : undefined)
      if (!ep)
        throw new Usage(`--endpoint: one of ${e.cfg.endpoints.map((x) => x.type).join(", ")}`)
      if (!o.m) throw new Usage('-m "<what this experiment tests>"')
      const w = e.run.getWorker(task)
      if (!w) throw new Error(`no worker for task ${task}`)
      const localFile = (path: string) => {
        const root = realpathSync(w.worktree)
        const target = join(root, path)
        if (isAbsolute(path) || !existsSync(target))
          throw new Usage(`Missing worktree file ${path}`)
        const actual = realpathSync(target)
        if (!actual.startsWith(root + sep))
          throw new Usage(`Expected a file inside the worktree: ${path}`)
        return actual
      }
      const recipe = o.family
        ? familyRecipe.parse(JSON.parse(readFileSync(localFile(o.family), "utf8")))
        : null
      for (const v of recipe?.variants ?? []) if (v.packet) localFile(v.packet)
      const rawSpaceId = w.spaceId ?? (e.run.store.readMetaFields()?.spaceId as string | undefined)
      const casSpaceId = rawSpaceId && UUID.test(rawSpaceId) ? rawSpaceId : undefined
      const casJobId = UUID.test(task) ? task : undefined
      const pending = e.run.read<string[]>(`workers/${task}/pending.json`) ?? []
      if (o.packet && !existsSync(join(w.worktree, o.packet)))
        throw new Usage(
          `--packet ${o.packet}: no such file in your worktree (write packets in ${PACKETS_DIR}/)`
        )
      // the config is part of the measurement: the site runs an endpoint as the commit's config says
      const measured = [...e.cfg.measurement, relative(e.cfg.root, e.cfg.path)]
      const scorerPaths = [...new Set([...measured, "onyx/research.json"])]
      const touched = w.measurement ? [] : changedPaths(w.worktree, w.baseCommit, measured)
      if (touched.length)
        throw new Usage(
          `your change touches the measurement (${touched.join(", ")}): only a measurement hypothesis may change how results are measured. Put those files back as they were at ${w.baseCommit.slice(0, 10)} (git diff shows what changed), and if you think the measurement should change, say why in an insight or at the end of your turn: the var-op can propose it`
        )
      const resolvedRemoteBase = w.originBaseCommit
        ? {
            commit: w.originBaseCommit,
            ref: w.originBaseRef ?? e.cfg.baseBranch,
            reachable: true,
          }
        : await resolveRemoteBaseAsync(w.worktree, w.baseCommit, e.cfg.baseBranch)
      const submitted = await submitCodePatch({
        onyx: e.onyx,
        repo: e.cfg.remote,
        baseCommit: w.baseCommit,
        ...(resolvedRemoteBase.reachable ? { remoteBaseCommit: resolvedRemoteBase.commit } : {}),
        baseBranch: resolvedRemoteBase.ref ?? e.cfg.baseBranch,
        worktree: w.worktree,
        branch: w.branch,
        message: o.m,
        ...(casSpaceId ? { spaceId: casSpaceId } : {}),
        ...(casJobId ? { job: casJobId } : {}),
      })
      const commit = submitted.commit
      const measurement = measurementOf(w.worktree, commit, e.cfg.measurement)
      // Ensure `scoringJob` always references a remote-reachable commit or CAS patch (never an
      // unpushed local CAS base commit from a stacked hypothesis).
      let scorer = w.measurement ? commit : w.baseCommit
      let scorerCode: CodePatchRef | undefined
      let scorerRef: string | undefined =
        submitted.mode === "cas" ? (submitted.code?.ref ?? e.cfg.baseBranch) : w.branch
      if (!w.measurement && submitted.mode === "cas" && resolvedRemoteBase.reachable) {
        if (w.baseCommit === resolvedRemoteBase.commit) {
          scorer = resolvedRemoteBase.commit
          scorerRef = resolvedRemoteBase.ref ?? e.cfg.baseBranch
        } else {
          const baseMeas = measurementOf(w.worktree, w.baseCommit, scorerPaths)
          const originMeas = measurementOf(w.worktree, resolvedRemoteBase.commit, scorerPaths)
          if (baseMeas === originMeas) {
            scorer = resolvedRemoteBase.commit
            scorerRef = resolvedRemoteBase.ref ?? e.cfg.baseBranch
          } else {
            const patchRef = await submitCommitPatch({
              onyx: e.onyx,
              repo: e.cfg.remote,
              remoteBaseCommit: resolvedRemoteBase.commit,
              baseBranch: resolvedRemoteBase.ref ?? e.cfg.baseBranch,
              worktree: w.worktree,
              targetCommit: w.baseCommit,
              ...(casSpaceId ? { spaceId: casSpaceId } : {}),
              ...(casJobId ? { job: casJobId } : {}),
            })
            if (!patchRef) {
              throw new Error(
                `failed to upload CAS scorer patch for stacked base commit ${w.baseCommit.slice(0, 10)} (measurement or onyx/research.json differs from remote base ${resolvedRemoteBase.commit.slice(0, 10)}); refusing to fall back to stale remote scorer`
              )
            }
            scorer = w.baseCommit
            scorerCode = patchRef
          }
        }
      }
      // the campaign's limit as it is now, sent with the experiment: its driver stops it there
      const timeLimit = timeLimits(e.run, e.cfg)[ep.type]!
      const id = e.onyx.newId()
      // Fair share of a shared endpoint: the more experiments this run has in flight, the lower the
      // priority of its next one, so a run using little of the endpoint goes ahead of one using a
      // lot. (Two runs on one site's bench, at equal priority, were served first come: one run's
      // slow experiments held 7 of 8 slots and the other's waited behind them.)
      const inFlight = e.run.store.pendingCount()
      // the experiment is its run (stages.ts), with its scoring by the endpoint's scorer, when it
      // has one, as a job of its own after it. An endpoint with a run command runs on this
      // machine's site's compute, which reads the command from the commit; a site's endpoint,
      // on a unit of its own type
      const spec = {
        id,
        endpoint: ep,
        remote: e.cfg.remote,
        commit,
        branch: w.branch,
        ...(submitted.mode === "cas" && submitted.code ? { code: submitted.code } : {}),
        // judged by the measurement it started from (resolved to remote-reachable ref/patch);
        // a measurement hypothesis, by its own
        scorer,
        ...(scorerCode ? { scorerCode } : {}),
        ...(scorerRef ? { scorerRef } : {}),
        timeLimits: timeLimits(e.run, e.cfg),
        name: o.m.slice(0, 500),
        summary: o.m.slice(0, 4000),
        props: {
          base_commit: w.baseCommit,
          packet: o.packet ?? null,
          kind,
          measurement,
          ...(submitted.patchSha256 ? { patch_sha256: submitted.patchSha256 } : {}),
        },
        // for an endpoint that reads the run's records: which there are, as of now
        ...(ep.records ? { records: e.run.store.recordIds() } : {}),
        priority: -inFlight,
        links: [
          { rel: "tests", dst: w.hypothesis },
          { rel: "performed_by", dst: e.agent },
        ],
        createdBy: e.agent,
        newId: () => e.onyx.newId(),
      }
      if (recipe) {
        const f = openFamily(e.run, task, spec, recipe, e.cfg.endpoints)
        return `Family ${f.id} accepted with ${f.total} trials. End your turn to release the slot. Inspect with onyx research family ${f.id} inspect.`
      }
      const jobs = experimentJobs(spec)
      const sent = await e.onyx.submitJobs(jobs)
      // which endpoint each is on, for the supervisor's backpressure (endpoint by endpoint), and
      // the jobs around it (its scoring, the gate's run the app put before it), so a run that
      // ends can cancel all of them and not only the experiment
      e.run.update<Record<string, string>>(`workers/${task}/endpoints.json`, (on) => ({
        ...(on ?? {}),
        [id]: ep.type,
      }))
      const stages = [
        ...jobs.map((j) => j.id),
        ...sent.jobs.flatMap((j) => (j.gate ? [j.gate.run] : [])),
      ].filter((j) => j !== id)
      if (stages.length)
        e.run.update<Record<string, string[]>>(`workers/${task}/stages.json`, (of) => ({
          ...(of ?? {}),
          [id]: stages,
        }))
      // its scoring, which the supervisor waits for and reads its metrics from
      const scoring = scoringOf(jobs, id)
      if (scoring)
        e.run.update<Record<string, string>>(`workers/${task}/scorings.json`, (of) => ({
          ...(of ?? {}),
          [id]: scoring,
        }))
      // a gate on the endpoint's kind of unit: the app put the run behind a run of this commit on
      // the gate's kind. Record it so the supervisor batch-polls it without extra getEntity calls
      const gate = sent.jobs.find((j) => j.gate)?.gate
      if (gate)
        e.run.update<Record<string, { run: string; on: string }>>(
          `workers/${task}/gates.json`,
          (of) => ({
            ...(of ?? {}),
            [id]: { run: gate.run, on: gate.on },
          })
        )
      e.run.write(`workers/${task}/pending.json`, [...pending, id])
      e.run.appendEvent(
        "experiment_submitted",
        {
          endpoint: ep.type,
          commit,
          mode: submitted.mode,
          ...(submitted.patchSha256 ? { patchSha256: submitted.patchSha256 } : {}),
        },
        { task, entityId: id }
      )
      const simEp = gate && e.cfg.endpoints.find((x) => x.type === gate.on && scored(x))
      let simScored = false
      if (gate && simEp) {
        const scoring = gateScoring(spec, simEp, gate.run)
        simScored = await e.onyx.submitJobs([scoring]).then(
          () => true,
          () => false
        )
        if (simScored) {
          const sims = e.run.read<Record<string, string>>(`workers/${task}/sims.json`) ?? {}
          e.run.write(`workers/${task}/sims.json`, { ...sims, [id]: scoring.id })
        }
      }
      const gated = gate
        ? ` ${ep.type} is gated: this commit first runs on ${gate.on}${gate.description ? ` (${gate.description})` : ""}. If that run fails, for example because it was stopped at a limit, this experiment will NOT run on ${ep.type} at all: you'll be told why, with the ${gate.on} run's files.${simScored ? ` The ${gate.on} run is scored too, and you'll get its metrics with the result.` : ""}`
        : ""
      const judged = scored(ep)
        ? "(then scored)"
        : `(not scored: ${ep.type} has no scorer, so it comes back with its files and no metrics, as information)`
      return `experiment ${id} queued on ${ep.type} ${judged} at commit ${commit.slice(0, 10)}, time limit ${timeLimit} s.${gated} End your turn now: you'll be resumed with its result.`
    },
  },

  insight: {
    help: 'insight --claim "<sentence>" --detail "<evidence>" --kind insight|dead_end|promising_direction|risk --from <experiment,...> [--about "aspect,..."] [--informed-by ids] [--rel <relation>:<id>[:confidence] ...] [--checked]',
    async run(args, openEnv) {
      const { values: o } = parseArgs({
        args,
        options: {
          claim: { type: "string" },
          detail: { type: "string" },
          kind: { type: "string" },
          from: { type: "string" },
          about: { type: "string" },
          "informed-by": { type: "string" },
          rel: { type: "string", multiple: true },
          checked: { type: "boolean" },
        },
      })
      if (!o.claim || !o.kind || !o.from)
        throw new Usage("insight needs --claim, --kind and --from")
      if (!NOTE_KINDS.includes(o.kind)) throw new Usage(`--kind: ${NOTE_KINDS.join(", ")}`)
      const e = openEnv()
      if (!o.checked) {
        // every similar insight goes to the worker, who judges how it relates (docs/research.md)
        const near = await e.onyx.related({
          q: `${o.claim}\n${o.detail ?? ""}`,
          types: ["note"],
          limit: 8,
        })
        const similar = near.results
          .filter((r) => (r.similarity ?? 0) >= SIMILAR)
          .slice(0, SIMILAR_SHOWN)
        if (similar.length)
          return `Similar insights are already in the graph:\n${similar.map(formatResult).join("\n")}\n\nDecide how yours relates to each (supports, contradicts, refines, supersedes; or none), then run the same command again with --checked and a --rel <relation>:<id>[:confidence] for each that relates.`
      }
      const id = e.onyx.newId()
      const known = runIds(e.run, board(e.run))
      const ref = (x: string, flag: string) =>
        resolveRef(known, x, flag, "hypothesis, track or experiment")
      const rels = (o.rel ?? []).map((r) => {
        const [rel, dst, conf] = r.split(":")
        if (!rel || !dst || !["supports", "contradicts", "refines", "supersedes"].includes(rel))
          throw new Usage(`--rel ${r}: <supports|contradicts|refines|supersedes>:<id>[:confidence]`)
        return {
          rel,
          src: id,
          dst: ref(dst, "--rel"),
          assertion: "inferred" as const,
          ...(conf ? { confidence: Number(conf) } : {}),
        }
      })
      const edges = [
        ...list(o.from).map((x) => ({ rel: "generated_by", src: id, dst: ref(x, "--from") })),
        ...list(o["informed-by"]).map((x) => ({
          rel: "informed_by",
          src: id,
          dst: ref(x, "--informed-by"),
        })),
        ...rels,
      ]
      for (const name of list(o.about))
        edges.push({ rel: "about", src: id, dst: await aspectId(e.onyx, name, e.agent) })
      await e.onyx.ingest({
        items: [
          {
            id,
            type: "note",
            name: o.claim.slice(0, 500),
            summary: o.detail?.slice(0, 4000),
            props: { note_kind: o.kind },
            createdBy: e.agent,
          },
        ],
        edges,
      })
      return `insight ${id} recorded`
    },
  },

  image: {
    help: 'image <file> [<file> ...] [--on <item>] [--caption "<what it shows>"] [--step <n>]: put screenshots or GIFs (PNG, JPEG, GIF, WebP; at most 4 MB each) on an item\'s page for people to see: your hypothesis by default, or an experiment or insight',
    async run(args, openEnv) {
      const { values: o, positionals: files } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          on: { type: "string" },
          caption: { type: "string" },
          step: { type: "string" },
        },
      })
      if (!files.length) throw new Usage("image <file> [<file> ...] [--on <item>]")
      const step = o.step === undefined ? undefined : Number(o.step)
      if (step !== undefined && !(Number.isInteger(step) && step >= 0))
        throw new Usage("--step: a whole number, 0 or more")
      const e = openEnv()
      const task = process.env.ONYX_TASK
      const on = o.on ?? (task ? e.run.state().workers[task]?.hypothesis : undefined)
      if (!on) throw new Usage("--on <item>: the hypothesis, experiment or insight it belongs to")
      const lines: string[] = []
      for (const file of files) {
        if (!existsSync(file)) throw new Usage(`${file}: no such file`)
        const bytes = new Uint8Array(readFileSync(file))
        if (bytes.byteLength > FILE_MAX_BYTES)
          throw new Usage(
            `${file} is ${(bytes.byteLength / 1e6).toFixed(1)} MB; at most ${FILE_MAX_BYTES / 2 ** 20} MB. Make it smaller: fewer frames or a lower resolution for a GIF (ffmpeg -i in.gif -vf "fps=8,scale=480:-1" out.gif), a JPEG or WebP for a screenshot`
          )
        const f = await e.onyx.uploadFile(on, bytes, {
          name: basename(file).slice(0, 200),
          ...(o.caption !== undefined && { caption: o.caption.slice(0, 2000) }),
          ...(step !== undefined && { step }),
        })
        lines.push(`image ${f.id} (${f.mediaType}) on ${on}`)
      }
      return lines.join("\n")
    },
  },

  finish: {
    help: "finish --state <file> --verdict supported|refuted|unclear: your state, for your ghost; then stop (worker)",
    async run(args, openEnv) {
      const { values: o } = parseArgs({
        args,
        options: { state: { type: "string" }, verdict: { type: "string" } },
      })
      const e = openEnv()
      const task = process.env.ONYX_TASK
      if (!task) throw new Usage("finish is a worker's command")
      if (!o.verdict || !["supported", "refuted", "unclear"].includes(o.verdict))
        throw new Usage("--verdict supported|refuted|unclear")
      if (!o.state || !existsSync(o.state))
        throw new Usage("finish --state <file>: write your state first")
      const text = readFileSync(o.state, "utf8")
      if (text.trim().length < 200)
        throw new Usage("your state is too short to answer questions from: fill in every section")
      // a hypothesis can be answered without an experiment (a thought experiment, reading the
      // code): the state says how it was answered
      const id = e.onyx.newId()
      await e.onyx.ingest({
        items: [
          {
            id,
            type: "agent_state",
            name: `state of ${short(e.agent)}`,
            summary: text.slice(0, 4000),
            props: {
              state_text: text.slice(0, 60_000),
              model: modelFor(e.cfg, "worker") ?? `${e.cfg.agent} default`,
            },
            createdBy: e.agent,
          },
        ],
        edges: [{ rel: "state_of", src: id, dst: e.agent }],
      })
      const w = e.run.state().workers[task]
      if (w && o.verdict !== "unclear") await e.onyx.setStatus(w.hypothesis, o.verdict)
      e.run.writeGhost(e.agent, text)
      e.run.markWorkerFinished(task, id)
      e.run.appendEvent("worker_finished", { stateId: id, verdict: o.verdict }, { task })
      return "Finished. Your state is saved; end your turn."
    },
  },
}

export async function runTool(name: string, args: string[]): Promise<number> {
  if (name === "help" || !COMMANDS[name]) {
    console.log(
      Object.values(COMMANDS)
        .map((c) => `onyx research ${c.help}`)
        .join("\n")
    )
    return name === "help" ? 0 : 2
  }
  const usage = `onyx research ${COMMANDS[name]!.help}`
  // `<command> --help` (before a `--`) is a request for its usage, not a flag it lacks (#255)
  const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args
  if (flags.includes("--help") || flags.includes("-h")) {
    console.log(usage)
    return 0
  }
  const opened: RunDir[] = []
  const openEnv = (): Env => {
    const e = env()
    opened.push(e.run)
    return e
  }
  try {
    console.log(await COMMANDS[name]!.run(args, openEnv))
    return 0
  } catch (err) {
    // a flag parseArgs refuses (unknown, missing its value, ...) is a usage error too
    if (err instanceof Usage || isParseArgsError(err)) {
      console.error(`usage: ${(err as Error).message}\n${usage}`)
      return 2
    }
    console.error(`error: ${(err as Error).message}`)
    return 1
  } finally {
    for (const run of opened) run.close()
  }
}

const isParseArgsError = (e: unknown) =>
  String((e as { code?: unknown })?.code ?? "").startsWith("ERR_PARSE_ARGS_")
