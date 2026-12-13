import { test, expect, spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { uuidv7 } from "../sdk"
import { researchConfig } from "./config"
import {
  activeFamily,
  advanceFamily,
  finishFamily,
  familyCommand,
  familyRecipe,
  familySize,
  openFamily,
  variation,
} from "./family"
import { RunDir, type ExperimentResult } from "./state"
import type { StageJob } from "./stages"

test("mixed radix variants, repeats and seeded draws are addressable without expanding the grid", () => {
  const r = familyRecipe.parse({
    version: 1,
    variants: [{ name: "v" }],
    grid: { a: [1, 2], b: ["x", "y"] },
    repeats: 2,
    seeds: [11, 12],
  })
  expect(familySize(r)).toBe(16)
  expect(new Set(Array.from({ length: 16 }, (_, i) => JSON.stringify(variation(r, i)))).size).toBe(
    16
  )
  const large = { ...r, random: { seed: 3, draws: 2 ** 32 } }
  expect(variation(large, 2 ** 33)).toEqual(variation(JSON.parse(JSON.stringify(large)), 2 ** 33))
})

for (const total of [32, 128, 513])
  test(`a ${total} trial family recovers lost acknowledgements, preserving gates and independent scorers`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "family-"))
    let run = new RunDir(dir)
    try {
      const id = uuidv7(),
        task = uuidv7()
      const endpoints = researchConfig.parse({
        name: "n",
        goal: "g",
        remote: "r",
        editable: ["x"],
        metrics: [{ key: "x.s", better: "higher" }],
        endpoints: ["x.bench", "x.sim"].map((type) => ({
          type,
          site: true,
          label: "test",
          guide: "g.md",
          scorer: "score",
        })),
      }).endpoints
      const recipe = familyRecipe.parse({
        version: 1,
        seeds: Array.from({ length: total }, (_, i) => i),
      })
      openFamily(
        run,
        task,
        {
          id,
          endpoint: endpoints[0]!,
          name: "try",
          remote: "r",
          branch: "main",
          commit: "trial",
          scorer: "approved",
          props: { measurement: "m" },
          timeLimits: {},
          newId: uuidv7,
        },
        recipe,
        endpoints
      )
      const cancellations: string[][] = []
      const seen = new Map<string, StageJob>(),
        gate = new Map<string, string>()
      let drop = true
      const client = {
        submitJobs: async (jobs: StageJob[]) => {
          const ack = jobs.map((j) => {
            const duplicate = seen.has(j.id)
            if (duplicate) expect(j).toEqual(seen.get(j.id)!)
            seen.set(j.id, j)
            if (j.type === "experiment" && !gate.has(j.id)) gate.set(j.id, uuidv7())
            return {
              id: j.id,
              duplicate,
              ...(gate.has(j.id)
                ? { gate: { run: gate.get(j.id)!, on: "x.sim", description: "test" } }
                : {}),
            }
          })
          if (drop) {
            drop = false
            throw new Error("lost ack")
          }
          return { jobs: ack }
        },
        cancelJobs: async (ids: string[]) => {
          cancellations.push(ids)
          return { jobs: [] }
        },
      }
      const results: Record<string, ExperimentResult> = {}
      await expect(advanceFamily(run, client, id, results, 2)).rejects.toThrow("lost ack")
      run.close()
      run = new RunDir(dir)
      const initial = (await advanceFamily(run, client, id, results, 0)).page!
      expect(initial).toHaveLength(2)
      // The slow first trial must not prevent another seed from using the
      // second slot. Lose the refill acknowledgement after remote commit.
      const fast = initial[1]!
      results[fast.id] = {
        id: fast.id,
        outcome: "succeeded",
        metrics: { s: fast.index },
      } as unknown as ExperimentResult
      run.upsertResult(results[fast.id]!)
      expect(JSON.parse(familyCommand(run, id, "inspect", task))).toMatchObject({
        completed: 1,
        outstanding: [initial[0]!.id],
      })
      const printed = spyOn(console, "log").mockImplementation(() => {})
      try {
        familyCommand(run, id, "export", task)
        expect(printed.mock.calls.map(([line]) => JSON.parse(String(line)).result.id)).toEqual([
          fast.id,
        ])
      } finally {
        printed.mockRestore()
      }
      familyCommand(run, id, "pause", task)
      expect((await advanceFamily(run, client, id, results, 1)).page).toHaveLength(2)
      familyCommand(run, id, "resume", task)
      drop = true
      await expect(advanceFamily(run, client, id, results, 1)).rejects.toThrow("lost ack")
      const refillIds = [...seen.keys()]
      expect(refillIds.length).toBe(8) // two original triples and one new run/scorer pair
      run.close()
      run = new RunDir(dir)
      const recovered = await advanceFamily(run, client, id, results, 0)
      expect(recovered.page?.map((t) => t.index)).toEqual([0, 1, 2])
      expect(seen.size).toBe(9)
      expect([...seen.keys()].slice(0, 8)).toEqual(refillIds)
      expect(run.read<string[]>(`workers/${task}/pending.json`)).toEqual(
        recovered.page!.map((t) => t.id)
      )
      for (let sweep = 0; sweep < 10; sweep++) {
        const f = await advanceFamily(run, client, id, results)
        if (f.complete) break
        for (const t of f.page ?? []) {
          expect(seen.get(t.id)!.props.seed).toBe(t.index)
          expect(seen.get(t.score)!.props.scores).toBe(t.id)
          expect(seen.get(t.sim)!.props.scores).toBe(gate.get(t.id))
          expect(seen.get(t.score)!.props.scorer).toBe("approved")
          results[t.id] = {
            id: t.id,
            outcome: "succeeded",
            metrics: { s: t.index },
          } as unknown as ExperimentResult
        }
        if (f.page) {
          familyCommand(run, id, "pause", task)
          await advanceFamily(run, client, id, results)
          expect(run.read<string[]>(`workers/${task}/pending.json`)).toEqual([])
          expect(run.read<Record<string, string[]>>(`workers/${task}/stages.json`)).toEqual({})
          if (f.cursor + f.page.length < total) {
            const paused = await advanceFamily(run, client, id, results)
            expect(paused.page).toBeUndefined()
            familyCommand(run, id, "resume", task)
          }
        }
      }
      expect(seen.size).toBe(total * 3)
      expect(JSON.parse(familyCommand(run, id, "inspect", task))).toMatchObject({
        state: "complete",
        completed: total,
      })
      expect(() => familyCommand(run, id, "inspect", uuidv7())).toThrow("another worker")
      finishFamily(run, task)
      const original = Object.keys(results).at(-1)!
      expect(() => familyCommand(run, id, "retry", task, total)).toThrow("completed trial")
      familyCommand(run, id, "retry", task, total - 1)
      const retry = activeFamily(run, task)!
      const page = (await advanceFamily(run, client, retry, results)).page!
      expect(page).toHaveLength(1)
      const t = page[0]!
      expect(t.id).not.toBe(original)
      expect(seen.get(t.id)!.props).toMatchObject({ retry_of: original, seed: total - 1 })
      familyCommand(run, retry, "cancel", task)
      await advanceFamily(run, client, retry, results)
      expect(new Set(cancellations[0])).toEqual(new Set([t.id, t.score, t.sim, gate.get(t.id)!]))
      expect(() => familyCommand(run, retry, "resume", task)).toThrow()
      results[t.id] = { id: t.id, outcome: "cancelled" } as ExperimentResult
      const cancelled = await advanceFamily(run, client, retry, results)
      expect(cancelled.complete).toBe(true)
      expect(cancelled.cancelled).toBe(true)
      expect(seen.size).toBe((total + 1) * 3)
    } finally {
      run.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
