import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { git } from "./git"
import { sample, scored } from "./sample"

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

test("sample awaits ensureSite before requesting a client or submitting jobs", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-sample-await-"))
  const remote = join(root, "remote.git")
  const src = join(root, "src")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "a.py"), "x = 1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "init")
  git(root, "clone", "--quiet", "--bare", src, remote)

  const repoRoot = join(root, "proj")
  mkdirSync(join(repoRoot, "onyx"), { recursive: true })
  const cfgPath = join(repoRoot, "onyx", "research.json")
  writeFileSync(
    cfgPath,
    JSON.stringify({
      name: "sample-test",
      goal: "g",
      remote,
      baseBranch: "main",
      editable: ["a.py"],
      metrics: [{ key: "bench.score", better: "higher" }],
      endpoints: [{ type: "bench.cpu", label: "l", guide: "g.md", run: "true" }],
    })
  )

  const order: string[] = []
  await expect(
    sample(cfgPath, [], {
      signIn: () => ({ url: "http://localhost:3000", token: "tok" }),
      ensureSite: async () => {
        await Promise.resolve()
        order.push("ensureSite:done")
        throw new Error("site unavailable")
      },
      sideClient: async () => {
        order.push("sideClient")
        throw new Error("sideClient should never run before ensureSite settles")
      },
    })
  ).rejects.toThrow("site unavailable")
  expect(order).toEqual(["ensureSite:done"])
})
