import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { score, scored } from "./sample"

test("what a scorer reported: its last METRICS line, against the config's metrics", () => {
  const out = 'reading\nMETRICS {"a": 1}\nMETRICS {"a": 2.5, "c": 9, "d": "x"}\n'
  expect(scored(out, ["a", "b"])).toEqual({
    said: true,
    metrics: { a: 2.5 },
    undeclared: ["c"],
    missing: ["b"],
  })
  expect(scored("nothing\n", ["a"]).said).toBe(false)
  expect(scored("METRICS not json\n", ["a"])).toMatchObject({ said: true, metrics: {} })
})

test("a scorer in the working tree is tried on a record, before anything is committed", () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-score-test-"))
  const record = join(root, "record")
  mkdirSync(join(root, "onyx"))
  mkdirSync(record)
  writeFileSync(join(record, "took.json"), '{"s": 4}')
  const config = (scorer: string) =>
    writeFileSync(
      join(root, "onyx", "research.json"),
      JSON.stringify({
        name: "n",
        goal: "g",
        remote: "r",
        editable: ["a.py"],
        evaluate: "true",
        metrics: [{ key: "bench.speedup", better: "higher" }],
        endpoints: [{ type: "bench.rig", label: "the rig", guide: "g.md", site: true, scorer }],
      })
    )
  const cfg = join(root, "onyx", "research.json")
  config(
    `python3 -c 'import json,os; print("METRICS", json.dumps({"bench.speedup": 10 / json.load(open(os.environ["ONYX_RECORD"] + "/took.json"))["s"]}))'`
  )
  expect(score(cfg, ["--record", record])).toBe(0)
  // a scorer that fails, or says nothing, is an experiment that would have failed
  config("false")
  expect(score(cfg, ["--record", record])).toBe(1)
  config("true")
  expect(score(cfg, ["--record", record])).toBe(1)
})
