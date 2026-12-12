import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  recordJobs,
  RunDir,
  type Board,
  type ExperimentResult,
  type RunState,
  type WorkerState,
} from "./state"
import { SQLITE_INIT_PRAGMAS } from "./store-sqlite"

const result = (over: Partial<ExperimentResult>): ExperimentResult => ({
  id: "e",
  task: "t",
  endpoint: "arm.sim",
  commit: "c0ffee",
  status: "succeeded",
  outcome: "succeeded",
  metrics: {},
  logTail: "",
  endedAt: 0,
  ...over,
})

test("the run's kept records are the experiments that left files, however they ended, oldest first, by job", () => {
  expect(
    recordJobs({
      late: result({ id: "job-late", files: ["result.json"], endedAt: 3000 }),
      // a failed one left a record too: what an analysis of failures reads
      failed: result({
        id: "job-failed",
        outcome: "failed",
        files: ["logs/stack.log"],
        endedAt: 2000,
      }),
      early: result({ id: "job-early", files: ["truth.csv", "result.json"], endedAt: 1000 }),
      // nothing was left (it never ran, or its files could not be had): not a record
      none: result({ id: "job-none", endedAt: 500 }),
      empty: result({ id: "job-empty", files: [], endedAt: 600 }),
    })
  ).toEqual(["job-early", "job-failed", "job-late"])
  // ended in the same instant: by id, so the list is the same each time it's made
  expect(
    recordJobs({
      b: result({ id: "job-b", files: ["f"], endedAt: 1 }),
      a: result({ id: "job-a", files: ["f"], endedAt: 1 }),
    })
  ).toEqual(["job-a", "job-b"])
})

test("SQLite RunDir uses WAL mode, performs point updates, and never creates lockfiles", () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-sqlite-state-"))
  const run = new RunDir(dir)
  try {
    expect(existsSync(join(dir, "state.db"))).toBe(true)
    expect(run.store.journalMode()).toBe("wal")

    const initial: RunState = {
      campaign: "camp-1",
      supervisor: "sup-1",
      base: { agent: "base-1", session: "sess-1", cli: "claude" },
      varop: { agent: "varop-1", session: null, lastWake: 0, wakes: 0 },
      startedAt: 1000,
      deadline: 9999,
      workers: {},
      results: {},
      unseen: [],
    }
    run.write("state.json", initial)
    // No monolithic state.json written to disk
    expect(existsSync(join(dir, "state.json"))).toBe(false)

    // Point updates for worker, result, event, and ghost
    const worker: WorkerState = {
      task: "t-1",
      attempt: 1,
      hypothesis: "h-1",
      agent: "agent-1",
      session: null,
      worktree: "/tmp/wt",
      branch: "b-1",
      baseCommit: "abc123",
      phase: "running",
      pending: [],
      experiments: ["exp-1"],
      nudges: 0,
    }
    run.upsertWorker(worker)
    run.upsertResult(result({ id: "exp-1", task: "t-1", metrics: { score: 0.91 }, endedAt: 42 }))
    run.writeGhost("agent-1", "Worker ghost summary")
    const seq = run.appendEvent("experiment_ended", { outcome: "succeeded" }, { task: "t-1" })
    expect(seq).toBeGreaterThan(0)

    const loaded = run.state()
    expect(loaded.campaign).toBe("camp-1")
    expect(loaded.workers["t-1"]?.hypothesis).toBe("h-1")
    expect(loaded.results["exp-1"]?.metrics).toEqual({ score: 0.91 })
    expect(run.readGhost("agent-1")).toBe("Worker ghost summary")
    expect(run.recentEvents(5, "experiment_ended")).toHaveLength(1)

    // Zero lockfiles created anywhere in the run directory
    const locks = readdirSync(dir).filter((f) => f.endsWith(".lock"))
    expect(locks).toEqual([])
  } finally {
    run.close()
  }
})

test("SQLite RunDir handles concurrent multi-connection reads and updates without lost writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-sqlite-conc-"))
  const seed = new RunDir(dir)
  seed.write("board.json", { tracks: [], hypotheses: [] } satisfies Board)
  seed.close()

  const readersAndWriters = Array.from({ length: 12 }, async (_, i) => {
    const conn = new RunDir(dir)
    try {
      conn.update<Board>("board.json", (b) => {
        const now = b ?? { tracks: [], hypotheses: [] }
        now.tracks.push({
          id: `tr-${i}`,
          name: `Track ${i}`,
          why: "parallel",
          status: "exploring",
          weight: 1,
        })
        return now
      })
      conn.upsertResult(result({ id: `exp-${i}`, task: `t-${i}`, endedAt: 100 + i }))
      expect(conn.read<Board>("board.json")?.tracks.length).toBeGreaterThan(0)
    } finally {
      conn.close()
    }
  })

  await Promise.all(readersAndWriters)

  const check = new RunDir(dir)
  try {
    const board = check.read<Board>("board.json")!
    expect(board.tracks).toHaveLength(12)
    expect(check.listResults()).toHaveLength(12)
    expect(readdirSync(dir).filter((f) => f.endsWith(".lock"))).toEqual([])
  } finally {
    check.close()
  }
})

test("legacy state.json, board.json, worker aux files, and ghosts auto-migrate into state.db on first open", () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-legacy-migrate-"))
  mkdirSync(join(dir, "workers", "w-legacy"), { recursive: true })
  mkdirSync(join(dir, "ghosts"), { recursive: true })

  const legacyState: RunState = {
    campaign: "legacy-camp",
    supervisor: "legacy-sup",
    base: { agent: "legacy-base", session: "s-0" },
    varop: { agent: "legacy-varop", session: "s-1", lastWake: 500, wakes: 2 },
    startedAt: 100,
    deadline: 900,
    workers: {
      "w-legacy": {
        task: "w-legacy",
        attempt: 1,
        hypothesis: "h-legacy",
        agent: "ag-legacy",
        session: "ws-1",
        worktree: "/tmp/old-wt",
        branch: "research/old",
        baseCommit: "deadbeef",
        phase: "waiting",
        pending: ["exp-legacy"],
        experiments: ["exp-done"],
        nudges: 0,
      },
    },
    results: {
      "exp-done": result({
        id: "exp-done",
        task: "w-legacy",
        metrics: { acc: 0.85 },
        endedAt: 300,
      }),
    },
    unseen: ["w-prev"],
  }
  const legacyBoard: Board = {
    tracks: [{ id: "tr-old", name: "Legacy Track", why: "w", status: "exploring", weight: 2 }],
    hypotheses: [
      {
        id: "h-legacy",
        title: "Old hyp",
        track: "tr-old",
        task: "w-legacy",
        priority: 5,
        base: null,
        at: 200,
      },
    ],
  }
  writeFileSync(join(dir, "state.json"), JSON.stringify(legacyState, null, 2))
  writeFileSync(join(dir, "board.json"), JSON.stringify(legacyBoard, null, 2))
  writeFileSync(join(dir, "workers", "w-legacy", "pending.json"), JSON.stringify(["exp-legacy"]))
  writeFileSync(join(dir, "ghosts", "ag-legacy.md"), "# Legacy ghost notes\n")

  // First open creates state.db and imports all legacy data automatically
  const run = new RunDir(dir)
  try {
    expect(existsSync(join(dir, "state.db"))).toBe(true)
    const migrated = run.state()
    expect(migrated.campaign).toBe("legacy-camp")
    expect(migrated.varop.wakes).toBe(2)
    expect(migrated.unseen).toEqual(["w-prev"])
    expect(migrated.workers["w-legacy"]?.hypothesis).toBe("h-legacy")
    expect(migrated.results["exp-done"]?.metrics).toEqual({ acc: 0.85 })
    expect(run.read<Board>("board.json")).toEqual(legacyBoard)
    expect(run.read<string[]>("workers/w-legacy/pending.json")).toEqual(["exp-legacy"])
    expect(run.readGhost("ag-legacy")).toBe("# Legacy ghost notes\n")
  } finally {
    run.close()
  }
})

test("SQLite sets busy_timeout=5000 BEFORE journal_mode=WAL and migrates legacy JSON atomically without nested BEGIN IMMEDIATE", async () => {
  expect(SQLITE_INIT_PRAGMAS[0]).toBe("PRAGMA busy_timeout = 5000;")
  expect(SQLITE_INIT_PRAGMAS[1]).toBe("PRAGMA journal_mode = WAL;")

  // Simulate a legacy directory where `board.json` and `state.json` exist and are updated
  // immediately via `updateBoard` / `updateState` (which wrap reads inside `BEGIN IMMEDIATE`).
  const dir = mkdtempSync(join(tmpdir(), "onyx-atomic-migrate-"))
  writeFileSync(
    join(dir, "board.json"),
    JSON.stringify({
      tracks: [{ id: "tr-1", name: "T1", why: "w", status: "exploring", weight: 1 }],
      hypotheses: [],
    } satisfies Board)
  )
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      campaign: "c-legacy",
      supervisor: "s",
      base: { agent: "b", session: "s0" },
      varop: { agent: "v", session: null, lastWake: 0, wakes: 0 },
      startedAt: 1,
      deadline: 99,
      workers: {},
      results: {},
      unseen: [],
    } satisfies RunState)
  )

  // Concurrent opens on a fresh legacy directory must migrate atomically ONCE without SQLITE_BUSY
  await Promise.all(
    Array.from({ length: 8 }, async (_, i) => {
      const r = new RunDir(dir)
      try {
        expect(r.store.busyTimeout()).toBe(5000)
        expect(r.store.journalMode()).toBe("wal")
        r.update<Board>("board.json", (b) => {
          const cur = b ?? { tracks: [], hypotheses: [] }
          cur.tracks.push({
            id: `tr-added-${i}`,
            name: `Added ${i}`,
            why: "w",
            status: "exploring",
            weight: 1,
          })
          return cur
        })
        r.update<RunState>("state.json", (s) => ({
          ...(s as RunState),
          unseen: [...(s?.unseen ?? []), `task-${i}`],
        }))
      } finally {
        r.close()
        expect(r.store.isClosed()).toBe(true)
      }
    })
  )

  const verify = new RunDir(dir)
  try {
    expect(verify.read<Board>("board.json")?.tracks).toHaveLength(9)
    expect(verify.state().unseen).toHaveLength(8)
    expect(verify.state().campaign).toBe("c-legacy")
  } finally {
    verify.close()
  }
})

test("Node >=22 build imports cleanly and executes ResearchStore via node:sqlite", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "onyx-node-compat-"))
  const root = join(import.meta.dir, "..", "..")
  try {
    writeFileSync(join(outDir, "package.json"), JSON.stringify({ type: "module" }))
    symlinkSync(join(root, "node_modules"), join(outDir, "node_modules"))
    const build = await Bun.build({
      entrypoints: [
        join(root, "src/index.ts"),
        join(root, "src/sdk/index.ts"),
        join(root, "src/research/store-sqlite.ts"),
      ],
      root: join(root, "src"),
      outdir: outDir,
      target: "node",
      format: "esm",
      splitting: true,
      packages: "external",
    })
    expect(build.success).toBe(true)

    const script = `
      import { mkdtempSync, writeFileSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      const main = await import(${JSON.stringify(join(outDir, "index.js"))});
      const sdk = await import(${JSON.stringify(join(outDir, "sdk/index.js"))});
      const { ResearchStore } = await import(${JSON.stringify(join(outDir, "research/store-sqlite.js"))});
      if (typeof main.run !== "function" || typeof sdk.OnyxClient !== "function") {
        throw new Error("missing exports");
      }
      const dir = mkdtempSync(join(tmpdir(), "onyx-node-store-"));
      writeFileSync(join(dir, "board.json"), JSON.stringify({
        tracks: [{ id: "tr-node", name: "Node Track", why: "w", status: "exploring", weight: 1 }],
        hypotheses: [],
      }));
      const store = new ResearchStore(dir);
      try {
        if (store.driverName() !== "node:sqlite") throw new Error("expected node:sqlite, got " + store.driverName());
        if (store.busyTimeout() !== 5000) throw new Error("expected busy_timeout=5000");
        if (store.journalMode() !== "wal") throw new Error("expected WAL mode");
        const updated = store.updateBoard((b) => ({
          tracks: [...(b?.tracks ?? []), { id: "tr-2", name: "T2", why: "w", status: "exploring", weight: 2 }],
          hypotheses: b?.hypotheses ?? [],
        }));
        if (updated.tracks.length !== 2) throw new Error("expected 2 tracks");

        // Nested immediate() commit: both outer and inner writes commit together
        store.immediate(() => {
          store.setKv("nested-outer.json", { v: 1 });
          store.immediate(() => {
            store.setKv("nested-inner.json", { v: 2 });
          });
        });
        if (store.getKv("nested-outer.json")?.v !== 1 || store.getKv("nested-inner.json")?.v !== 2) {
          throw new Error("nested immediate commit failed");
        }

        // Inner rollback + outer commit: inner write reverts while outer writes survive
        store.immediate(() => {
          store.setKv("kept-before.json", "yes");
          let caught = false;
          try {
            store.immediate(() => {
              store.setKv("rolled-back.json", "should-not-exist");
              throw new Error("boom inner");
            });
          } catch (e) {
            caught = String(e).includes("boom inner");
          }
          if (!caught) throw new Error("inner error was not thrown");
          store.setKv("kept-after.json", "yes");
        });
        if (store.getKv("kept-before.json") !== "yes" || store.getKv("kept-after.json") !== "yes") {
          throw new Error("outer commit after inner rollback lost writes");
        }
        if (store.getKv("rolled-back.json") !== null) {
          throw new Error("inner savepoint rollback did not revert inner write");
        }

        // 3-level deep rollback unwinds cleanly and leaves txDepth usable for subsequent writes
        try {
          store.immediate(() => {
            store.setKv("outer-abort.json", 1);
            store.immediate(() => {
              store.setKv("mid-abort.json", 2);
              store.immediate(() => {
                store.setKv("leaf-abort.json", 3);
                throw new Error("deep abort");
              });
            });
          });
        } catch {}
        if (
          store.getKv("outer-abort.json") !== null ||
          store.getKv("mid-abort.json") !== null ||
          store.getKv("leaf-abort.json") !== null
        ) {
          throw new Error("deep rollback leaked writes");
        }
        store.setKv("post-rollback.json", "ok");
        if (store.getKv("post-rollback.json") !== "ok") {
          throw new Error("store unusable after deep rollback");
        }
      } finally {
        store.close();
      }
      console.log("NODE_COMPAT_OK");
    `
    const proc = Bun.spawnSync(["node", "--input-type=module", "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    })
    if (proc.exitCode !== 0) {
      throw new Error(`node failed (${proc.exitCode}): ${proc.stderr.toString()}`)
    }
    expect(proc.stdout.toString()).toContain("NODE_COMPAT_OK")
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})

test("corrupt legacy state.json logs a warning and is renamed to state.json.corrupt during migration", () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-corrupt-legacy-"))
  const corruptRaw = "{ truncated legacy state"
  writeFileSync(join(dir, "state.json"), corruptRaw)
  writeFileSync(
    join(dir, "board.json"),
    JSON.stringify({
      tracks: [{ id: "tr-ok", name: "Good Track", why: "w", status: "exploring", weight: 1 }],
      hypotheses: [],
    } satisfies Board)
  )

  const warnings: string[] = []
  const prevWarn = console.warn
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))
  let run: RunDir | null = null
  try {
    run = new RunDir(dir)
    expect(existsSync(join(dir, "state.json"))).toBe(false)
    expect(existsSync(join(dir, "state.json.corrupt"))).toBe(true)
    expect(readFileSync(join(dir, "state.json.corrupt"), "utf8")).toBe(corruptRaw)
    expect(warnings.some((w) => w.includes("state.json") && w.includes("corrupt"))).toBe(true)
    // Other valid legacy files still migrate cleanly
    expect(run.read<Board>("board.json")?.tracks).toHaveLength(1)
  } finally {
    console.warn = prevWarn
    run?.close()
  }
})
