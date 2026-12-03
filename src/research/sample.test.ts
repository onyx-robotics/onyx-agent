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
