/** A family expands lazily. Only the current page is submitted. The supervisor
 * owns submission, the CLI writes immutable intent and independent controls. */
import { createHash } from "node:crypto"
import { z } from "zod"
import { uuidv7, type OnyxClient } from "../sdk"
import { experimentJobs, gateScoring, scored, scoringOf, type ExperimentSpec } from "./stages"
import type { RunDir, ExperimentResult } from "./state"

const value = z.union([z.number(), z.string(), z.boolean()])
const variant = z.strictObject({
  name: z.string().min(1),
  packet: z.string().optional(),
  params: z.record(z.string(), value).default({}),
})
export const familyRecipe = z.strictObject({
  version: z.literal(1),
  variants: z
    .array(variant)
    .min(1)
    .default([{ name: "base", params: {} }]),
  grid: z.record(z.string(), z.array(value).min(1)).default({}),
  seeds: z.array(z.number().int()).min(1).default([0]),
  repeats: z.number().int().positive().default(1),
  random: z.strictObject({ seed: z.number().int(), draws: z.number().int().positive() }).optional(),
})
type Recipe = z.output<typeof familyRecipe>
type Spec = Omit<ExperimentSpec, "newId">
interface Trial {
  index: number
  id: string
  score: string
  sim: string
}
interface Family {
  id: string
  task: string
  spec: Spec
  recipe: Recipe
  total: number
  cursor: number
  endpoints: ExperimentSpec["endpoint"][]
  start: number
  page?: Trial[]
  submitted?: boolean
  /** Prefix already acknowledged before a crash or lost refill reply. */
  acknowledged?: number
  complete?: boolean
  cancelled?: boolean
}
const fields = ["endpoints", "stages", "scorings", "gates", "sims"]
const active = (task: string) => `workers/${task}/family`
const key = (id: string) => `families/${id}`
const control = (id: string) => `${key(id)}/control`
const row = (id: string, index: number) => `${key(id)}/trials/${index}`

export function familySize(r: Recipe) {
  const settings = r.random?.draws ?? Object.values(r.grid).reduce((n, v) => n * v.length, 1)
  const total = r.variants.length * settings * r.seeds.length * r.repeats
  if (!Number.isSafeInteger(total)) throw new Error("Trial count exceeds safe integer precision")
  return total
}

export function variation(r: Recipe, index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= familySize(r))
    throw new Error("Unknown trial")
  let n = index
  const take = (radix: number) => {
    const x = n % radix
    n = Math.floor(n / radix)
    return x
  }
  const repeat = take(r.repeats),
    seed = r.seeds[take(r.seeds.length)]!,
    v = r.variants[take(r.variants.length)]!
  const params = { ...v.params }
  for (const [axis, values] of Object.entries(r.grid)) {
    const i = r.random
      ? createHash("sha256")
          .update(JSON.stringify([r.random.seed, n, axis]))
          .digest()
          .readUInt32BE() % values.length
      : take(values.length)
    params[axis] = values[i]!
  }
  return { name: v.name, params, seed, repeat, ...(v.packet ? { packet: v.packet } : {}) }
}

export function openFamily(
  run: RunDir,
  task: string,
  spec: ExperimentSpec,
  recipe: Recipe,
  endpoints: Family["endpoints"],
  start = 0,
  count = familySize(recipe)
) {
  const { newId: _, ...frozen } = spec
  const f: Family = {
    id: spec.id,
    task,
    recipe,
    spec: frozen,
    endpoints,
    total: count,
    cursor: 0,
    start,
  }
  run.store.immediate(() => {
    if (run.read(active(task))) throw new Error("This worker already has an open family")
    run.write(key(f.id), f)
    run.write(active(task), f.id)
    run.appendEvent(
      "family_opened",
      { total: count, endpoint: spec.endpoint.type, commit: spec.commit },
      { task, entityId: f.id }
    )
  })
  return f
}

export function activeFamily(run: RunDir, task: string) {
  return run.read<string>(active(task))
}
export function getFamily(run: RunDir, id: string) {
  const f = run.read<Family>(key(id))
  if (!f) throw new Error("Unknown experiment family")
  return f
}
export function familyCommand(
  run: RunDir,
  id: string,
  action: string,
  task?: string,
  index?: number
) {
  const f = getFamily(run, id)
  if (task && task !== f.task) throw new Error("This family belongs to another worker")
  if (action === "inspect") {
    const page = f.page?.map((t) => t.id) ?? []
    const recorded = run.store.filterExistingRunIds(page)
    return JSON.stringify({
      id,
      task: f.task,
      commit: f.spec.commit,
      endpoint: f.spec.endpoint.type,
      measurement: f.spec.props.measurement,
      total: f.total,
      completed: f.cursor + recorded.size,
      outstanding: page.filter((t) => !recorded.has(t)),
      state: f.cancelled
        ? "cancelled"
        : f.complete
          ? "complete"
          : (run.read(control(id)) ?? "running"),
    })
  }
  if (action === "export") {
    const recorded = run.store.filterExistingRunIds(f.page?.map((t) => t.id) ?? [])
    for (let i = f.start; i < f.start + f.cursor + (f.page?.length ?? 0); i++) {
      if (i >= f.start + f.cursor && !recorded.has(f.page![i - f.start - f.cursor]!.id)) continue
      const trial = run.read<Trial>(row(id, i))!
      console.log(
        JSON.stringify({
          ...trial,
          family: id,
          ...variation(f.recipe, i),
          result: run.getResult(trial.id),
        })
      )
    }
    return ""
  }
  if (action === "retry") {
    if (!task || !f.complete || index === undefined || !run.read(row(id, index)))
      throw new Error("Retry a completed trial from its worker")
    const next = openFamily(
      run,
      task,
      {
        ...f.spec,
        id: uuidv7(),
        newId: uuidv7,
        props: { ...f.spec.props, retry_of: run.read<Trial>(row(id, index))!.id },
      },
      f.recipe,
      f.endpoints,
      index,
      1
    )
    return `Retry queued as family ${next.id}`
  }
  if (!["pause", "resume", "cancel"].includes(action))
    throw new Error("Expected inspect, export, retry, pause, resume or cancel")
  return run.store.immediate(() => {
    if (getFamily(run, id).complete || run.read(control(id)) === "cancel")
      throw new Error("Family has stopped")
    run.write(control(id), action === "resume" ? "running" : action)
    return `${action} requested for family ${id}`
  })
}

function trialSpec(f: Family, t: Trial): ExperimentSpec {
  const v = variation(f.recipe, t.index)
  return {
    ...f.spec,
    id: t.id,
    newId: () => t.score,
    name: `${v.name} [${t.index}] ${f.spec.name}`.slice(0, 500),
    props: {
      ...f.spec.props,
      family: f.id,
      trial: t.index,
      variant: v.name,
      seed: v.seed,
      repeat: v.repeat,
      params: v.params,
      ...(v.packet ? { packet: v.packet } : {}),
    },
  }
}
type Sender = Pick<OnyxClient, "submitJobs" | "cancelJobs">
/** Keep the independent scoring pair in the same request. The cursor can
 * advance only over whole pages, so a straggler never grows the journal
 * beyond the 500-job request size. */
export function familyRoom(f: Family, results: Record<string, ExperimentResult>) {
  if (f.complete || (f.page && !f.submitted)) return 0
  const used = f.page?.length ?? 0
  if (f.page && f.page.every((t) => results[t.id])) return 0
  return Math.min(250 - used, f.total - f.cursor - used)
}

/** The page and all run, scoring and gate scoring IDs reach SQLite before the
 * first POST. A retry after lost acknowledgements replays those exact IDs. */
export async function advanceFamily(
  run: RunDir,
  client: Sender,
  id: string,
  results: Record<string, ExperimentResult>,
  room = Infinity
) {
  const f = getFamily(run, id)
  const worker = `workers/${f.task}/`
  const intent = run.read<string>(control(id))
  if (f.complete) return f
  const n = intent === "pause" || intent === "cancel" ? 0 : Math.min(room, familyRoom(f, results))
  if (n > 0) {
    const offset = f.page?.length ?? 0
    const additions = Array.from({ length: n }, (_, i) => ({
      index: f.start + f.cursor + offset + i,
      id: uuidv7(),
      score: uuidv7(),
      sim: uuidv7(),
    }))
    f.page = [...(f.page ?? []), ...additions]
    f.acknowledged = offset
    f.submitted = false
    run.write(key(id), f)
  }
  if (!f.page && intent !== "cancel") return f
  if (f.page && !f.submitted) {
    const trials = f.page.slice(f.acknowledged ?? 0).map((t) => {
      const spec = trialSpec(f, t)
      return { t, spec, jobs: experimentJobs(spec) }
    })
    const jobs = trials.flatMap((t) => t.jobs)
    const ack = await client.submitJobs(jobs)
    const accepted = new Map(ack.jobs.map((j) => [j.id, j]))
    if (jobs.some((j) => !accepted.has(j.id))) throw new Error("Incomplete family acknowledgement")
    const aux = trials.flatMap(({ t, spec }) => {
      const gate = accepted.get(t.id)!.gate
      const ep = gate && f.endpoints.find((e) => e.type === gate.on && scored(e))
      return gate && ep ? [gateScoring({ ...spec, newId: () => t.sim }, ep, gate.run)] : []
    })
    if (aux.length) {
      const ok = new Set((await client.submitJobs(aux)).jobs.map((j) => j.id))
      if (aux.some((j) => !ok.has(j.id))) throw new Error("Incomplete gate scoring acknowledgement")
    }
    run.store.immediate(() => {
      const maps = Object.fromEntries(
        fields.map((k) => [k, run.read<Record<string, unknown>>(worker + k + ".json") ?? {}])
      )
      for (const { t, jobs } of trials) {
        const gate = accepted.get(t.id)!.gate
        const score = scoringOf(jobs, t.id)
        const sim = aux.find((j) => j.id === t.sim)
        maps.endpoints![t.id] = f.spec.endpoint.type
        maps.stages![t.id] = [score, gate?.run, sim?.id].filter(Boolean)
        if (score) maps.scorings![t.id] = score
        if (gate) maps.gates![t.id] = gate
        if (sim) maps.sims![t.id] = sim.id
        run.write(row(id, t.index), {
          index: t.index,
          id: t.id,
          score: score ?? null,
          sim: sim?.id ?? null,
          gate: gate?.run ?? null,
        })
        run.appendEvent(
          "experiment_submitted",
          { family: id, trial: t.index, endpoint: f.spec.endpoint.type, commit: f.spec.commit },
          { task: f.task, entityId: t.id }
        )
      }
      for (const k of fields) run.write(worker + k + ".json", maps[k])
      run.update<string[]>(worker + "pending.json", (prev) => [
        ...(prev ?? []),
        ...trials.map(({ t }) => t.id),
      ])
      delete f.acknowledged
      f.submitted = true
      run.write(key(id), f)
    })
  }
  if (f.page && intent === "cancel") {
    const stages = run.read<Record<string, string[]>>(worker + "stages.json") ?? {}
    await client.cancelJobs(
      f.page.flatMap((t) => [t.id, ...(stages[t.id] ?? [])]),
      "family cancelled"
    )
  }
  if (f.page && f.page.some((t) => !results[t.id])) return f
  f.cursor += f.page?.length ?? 0
  f.complete = f.cursor === f.total || intent === "cancel"
  f.cancelled = intent === "cancel"
  run.store.immediate(() => {
    // Retain evidence by ID but keep every recurring lookup bounded to active work.
    if (f.page) {
      const done = new Set(f.page.map((t) => t.id))
      for (const field of fields) {
        const k = worker + field + ".json"
        const prev = run.read<Record<string, unknown>>(k) ?? {}
        for (const trial of done) delete prev[trial]
        run.write(k, prev)
      }
      run.update<string[]>(worker + "pending.json", (prev) =>
        (prev ?? []).filter((x) => !done.has(x))
      )
    }
    delete f.page
    delete f.submitted
    run.write(key(id), f)
  })
  return f
}

export function* completedTrials(run: RunDir, id: string) {
  const f = getFamily(run, id)
  for (let i = f.start; i < f.start + f.cursor; i++) {
    const t = run.read<{ id: string }>(row(id, i))
    if (!t) throw new Error(`Missing trial ${i} of family ${id}`)
    yield t.id
  }
}

export function finishFamily(run: RunDir, task: string) {
  run.write(active(task), null)
}
