import { expect, test } from "bun:test"
import { scored } from "./sample"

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

test("the METRICS line is found in a job's log as its site keeps it, each line said by level, time and source", () => {
  const log = [
    "[INFO]  [2026-12-10 09:10:49.763] [driver]: reading the record",
    '[INFO]  [2026-12-10 09:10:49.763] [driver]: METRICS {"a": 0.05}',
    "[WARN]  [driver]:  a line with no time",
  ].join("\n")
  expect(scored(log, ["a"])).toMatchObject({ said: true, metrics: { a: 0.05 }, missing: [] })
  // a line that only mentions it isn't it
  expect(scored("[INFO]  [t] [driver]: said METRICS {}\n", ["a"]).said).toBe(false)
})
