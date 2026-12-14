import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

import { OnyxApiError } from "../sdk"

import {
  buildCodePatch,
  changedPaths,
  deterministicGzip,
  ensureClone,
  ensureCloneAsync,
  git,
  measurementOf,
  resolveCommit,
  resolveRemoteBaseAsync,
  submitCodePatch,
  submitCommitPatch,
  WorktreePool,
} from "./git"

test("a change to the measurement is seen, and only it changes a commit's measurement", () => {
  const repo = mkdtempSync(join(tmpdir(), "onyx-git-"))
  git(repo, "init", "--quiet")
  mkdirSync(join(repo, "onyx", "endpoints"), { recursive: true })
  writeFileSync(join(repo, "onyx", "endpoints", "bench.py"), "score = time\n")
  writeFileSync(join(repo, "solver.py"), "v1\n")
  const commit = (m: string) => {
    git(repo, "add", "-A")
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", m)
    return git(repo, "rev-parse", "HEAD")
  }
  const base = commit("base")
  const paths = ["onyx/endpoints"]

  // the method changes: not the measurement
  writeFileSync(join(repo, "solver.py"), "v2\n")
  expect(changedPaths(repo, base, paths)).toEqual([])
  const method = commit("method")
  expect(measurementOf(repo, method, paths)).toBe(measurementOf(repo, base, paths))

  // a file edited, and one added, under the measurement: both seen before they're committed
  writeFileSync(join(repo, "onyx", "endpoints", "bench.py"), "score = time * 2\n")
  writeFileSync(join(repo, "onyx", "endpoints", "data.json"), "{}\n")
  expect(changedPaths(repo, base, paths).sort()).toEqual([
    "onyx/endpoints/bench.py",
    "onyx/endpoints/data.json",
  ])
  const measured = commit("measurement")
  expect(measurementOf(repo, measured, paths)).not.toBe(measurementOf(repo, base, paths))
})

test("the clone's files are the base branch's, and follow it as the remote moves", () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-clone-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  const commit = (file: string, text: string) => {
    writeFileSync(join(src, file), text)
    git(src, "add", "-A")
    git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", text)
    return git(src, "rev-parse", "HEAD")
  }
  commit("a.txt", "main v1\n")
  git(root, "clone", "--quiet", "--bare", src, remote)
  git(src, "checkout", "--quiet", "-b", "base")
  const b1 = commit("a.txt", "base v1\n")
  git(src, "push", "--quiet", remote, "base")

  // the remote's default branch is main; the run's base is `base`
  ensureClone(remote, clone, "base")
  expect(git(clone, "rev-parse", "HEAD")).toBe(b1)
  expect(readFileSync(join(clone, "a.txt"), "utf8")).toBe("base v1\n")

  const b2 = commit("a.txt", "base v2\n")
  git(src, "push", "--quiet", remote, "base")
  ensureClone(remote, clone, "base")
  expect(git(clone, "rev-parse", "HEAD")).toBe(b2)

  // a base that is the default branch: the remote's, not the clone's stale branch of that name
  git(src, "checkout", "--quiet", "main")
  const m2 = commit("a.txt", "main v2\n")
  git(src, "push", "--quiet", remote, "main")
  ensureClone(remote, clone, "main")
  expect(resolveCommit(clone, "main")).toBe(m2)
  expect(readFileSync(join(clone, "a.txt"), "utf8")).toBe("main v2\n")
  // a sha still resolves
  expect(resolveCommit(clone, b1)).toBe(b1)
})

test("a remote whose default branch doesn't exist still clones onto the base", () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-clone-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "a.txt"), "main\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "main")
  const m = git(src, "rev-parse", "HEAD")
  // `git init --bare` names a default branch (master) that is never pushed: the clone has no HEAD
  git(root, "init", "--quiet", "--bare", "-b", "master", remote)
  git(src, "push", "--quiet", remote, "main")

  ensureClone(remote, clone, "main")
  expect(git(clone, "rev-parse", "HEAD")).toBe(m)
  expect(readFileSync(join(clone, "a.txt"), "utf8")).toBe("main\n")
  ensureClone(remote, clone, "main") // and again, now that it has one
  expect(git(clone, "rev-parse", "HEAD")).toBe(m)
})

test("WorktreePool acquires, resets/recycles idle worktrees, removes overflow, and disposes cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-wt-pool-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "model.py"), "v1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "v1")
  const c1 = git(src, "rev-parse", "HEAD")
  writeFileSync(join(src, "model.py"), "v2\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "v2")
  const c2 = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)

  const resolved = await ensureCloneAsync(remote, clone, "main")
  expect(resolved).toBe(c2)

  const pool = new WorktreePool(clone, join(root, "worktrees"), 1)

  // Acquire two concurrent worktrees
  const l1 = await pool.acquire(c1, "research/t1")
  const l2 = await pool.acquire(c2, "research/t2")
  expect(l1.reused).toBe(false)
  expect(l2.reused).toBe(false)
  expect(l1.path).not.toBe(l2.path)
  expect(pool.stats()).toEqual({ active: 2, idle: 0, maxSize: 1 })

  // Dirty l1 with tracked edit and untracked junk
  writeFileSync(join(l1.path, "model.py"), "dirty\n")
  writeFileSync(join(l1.path, "junk.tmp"), "untracked\n")

  // Releasing l1 cleans and returns it to the warm pool
  expect(await pool.release(l1.path)).toBe("pooled")
  expect(existsSync(join(l1.path, "junk.tmp"))).toBe(false)

  // Releasing l2 overflows maxSize=1 -> cleanly removed from disk!
  expect(await pool.release(l2.path)).toBe("removed")
  expect(existsSync(l2.path)).toBe(false)
  expect(pool.stats()).toEqual({ active: 0, idle: 1, maxSize: 1 })

  // Next acquire recycles l1 cleanly reset to c2
  const l3 = await pool.acquire(c2, "research/t3")
  expect(l3.reused).toBe(true)
  expect(l3.path).toBe(l1.path)
  expect(readFileSync(join(l3.path, "model.py"), "utf8")).toBe("v2\n")
  expect(existsSync(join(l3.path, "junk.tmp"))).toBe(false)

  await pool.release(l3.path)
  await pool.dispose()
  expect(existsSync(l1.path)).toBe(false)
  expect(pool.stats()).toEqual({ active: 0, idle: 0, maxSize: 1 })
})

test("submitCodePatch uploads deterministic gzipped diff to CAS, skips dedup hits, and falls back to git push on disabled storage or 404", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-cas-patch-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "solver.py"), "def solve():\n    return 1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base")
  const baseCommit = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)

  await ensureCloneAsync(remote, clone, "main")
  const pool = new WorktreePool(clone, join(root, "worktrees"), 2)
  const lease = await pool.acquire(baseCommit, "research/run/w1")
  writeFileSync(join(lease.path, "solver.py"), "def solve():\n    return 42\n")

  const uploadedBodies: Uint8Array[] = []
  const putFetch = (async (_url: string, init: RequestInit) => {
    uploadedBodies.push(new Uint8Array(init.body as Uint8Array))
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch

  // 1. Fresh upload (`exists: false`): uploads gzipped diff, pushes ZERO branches to remote
  const first = await submitCodePatch({
    onyx: {
      presignCasBlobs: async (blobs) => ({
        bucket: "onyx-cas",
        blobs: blobs.map((b) => ({
          sha256: b.sha256,
          exists: false,
          locator: `s3://onyx-cas/${b.sha256}`,
          upload: { url: "https://s3.example/put", headers: { "x-test": "1" } },
        })),
        expiresAt: "2026-12-10T21:00:00.000Z",
      }),
    },
    repo: remote,
    baseCommit,
    baseBranch: "main",
    worktree: lease.path,
    branch: lease.branch,
    message: "return 42",
    fetch: putFetch,
  })
  expect(first.mode).toBe("cas")
  expect(first.uploaded).toBe(true)
  expect(first.code).toEqual({
    repo: remote,
    base_commit: baseCommit,
    patch_sha256: first.patchSha256,
    patch_encoding: "gzip",
    ref: "main",
  })
  expect(uploadedBodies).toHaveLength(1)
  expect(createHash("sha256").update(uploadedBodies[0]!).digest("hex")).toBe(first.patchSha256!)
  const plainDiff = gunzipSync(uploadedBodies[0]!).toString("utf8")
  expect(plainDiff).toContain("-    return 1")
  expect(plainDiff).toContain("+    return 42")
  // Confirm NO branch was pushed to remote!
  expect(git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")

  // 2. Dedup hit (`exists: true`): skips PUT upload completely!
  const second = await submitCodePatch({
    onyx: {
      presignCasBlobs: async (blobs) => ({
        bucket: "onyx-cas",
        blobs: blobs.map((b) => ({
          sha256: b.sha256,
          exists: true,
          locator: `s3://onyx-cas/${b.sha256}`,
        })),
        expiresAt: "2026-12-10T21:00:00.000Z",
      }),
    },
    repo: remote,
    baseCommit,
    baseBranch: "main",
    worktree: lease.path,
    branch: lease.branch,
    message: "return 42 again",
    fetch: putFetch,
  })
  expect(second.mode).toBe("cas")
  expect(second.uploaded).toBe(false)
  expect(second.patchSha256).toBe(first.patchSha256)
  expect(uploadedBodies).toHaveLength(1)

  // 3. Fallback when org storage is disabled (`bucket: null`): pushes branch via git
  const disabled = await submitCodePatch({
    onyx: {
      presignCasBlobs: async () => ({ bucket: null, blobs: [], expiresAt: null }),
    },
    repo: remote,
    baseCommit,
    baseBranch: "main",
    worktree: lease.path,
    branch: lease.branch,
    message: "fallback disabled",
  })
  expect(disabled.mode).toBe("git")
  expect(disabled.fallbackReason).toContain("disabled")
  expect(git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toContain(
    lease.branch
  )

  // 4. Fallback when talking to an older server returning HTTP 404
  let pushed404 = false
  const older = await submitCodePatch({
    onyx: {
      presignCasBlobs: async () => {
        throw new OnyxApiError(404, { error: { code: "not_found", message: "Not found" } })
      },
    },
    repo: remote,
    baseCommit,
    baseBranch: "main",
    worktree: lease.path,
    branch: lease.branch,
    message: "fallback 404",
    pushFallback: () => {
      pushed404 = true
      return first.commit
    },
  })
  expect(older.mode).toBe("git")
  expect(pushed404).toBe(true)

  await pool.release(lease.path)
  await pool.dispose()
})

test("deterministicGzip zeros MTIME (bytes 4-7) and OS (byte 9), hashes identically, and decompresses cleanly", () => {
  const payload = new Uint8Array([
    0,
    1,
    2,
    255,
    ...Buffer.from("diff --git a/x.py b/x.py\n+return 7\n"),
  ])
  const gz1 = deterministicGzip(payload)
  const gz2 = deterministicGzip(payload)
  expect(gz1[0]).toBe(0x1f)
  expect(gz1[1]).toBe(0x8b)
  expect([gz1[4], gz1[5], gz1[6], gz1[7]]).toEqual([0, 0, 0, 0])
  expect(gz1[9]).toBe(0xff)
  expect(gz1).toEqual(gz2)
  expect(createHash("sha256").update(gz1).digest("hex")).toBe(
    createHash("sha256").update(gz2).digest("hex")
  )
  expect(new Uint8Array(gunzipSync(gz1))).toEqual(payload)
})

test("submitCodePatch retries transient S3 PUT failures with backoff, forwards Content-Length, calls commitCasBlobs, and checks CAS availability on empty diffs", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-cas-2phase-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "solver.py"), "return 1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base")
  const baseCommit = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)

  await ensureCloneAsync(remote, clone, "main")
  const pool = new WorktreePool(clone, join(root, "worktrees"), 2)
  const lease = await pool.acquire(baseCommit, "research/run/w1")

  // 1. Empty diff MUST check CAS availability before emitting props.code
  const emptyDisabled = await submitCodePatch({
    onyx: { presignCasBlobs: async () => ({ bucket: null, blobs: [], expiresAt: null }) },
    repo: remote,
    baseCommit,
    baseBranch: "main",
    worktree: lease.path,
    branch: lease.branch,
    message: "noop disabled",
    pushFallback: () => baseCommit,
  })
  expect(emptyDisabled.mode).toBe("git")
  expect(emptyDisabled.code).toBeUndefined()

  let putCalls = 0
  const emptyEnabled = await submitCodePatch({
    onyx: {
      presignCasBlobs: async (blobs) => ({
        bucket: "onyx-cas",
        blobs: blobs.map((b) => ({
          sha256: b.sha256,
          exists: false,
          locator: `s3://b/${b.sha256}`,
        })),
        expiresAt: null,
      }),
    },
    repo: remote,
    baseCommit,
    baseBranch: "main",
    worktree: lease.path,
    branch: lease.branch,
    message: "noop enabled",
    fetch: (async () => {
      putCalls++
      return new Response(null, { status: 200 })
    }) as unknown as typeof fetch,
  })
  expect(emptyEnabled.mode).toBe("cas")
  expect(emptyEnabled.code).toEqual({ repo: remote, base_commit: baseCommit, ref: "main" })
  expect(putCalls).toBe(0)

  // 2. Non-empty diff: transient network + 503 retry -> succeeds on attempt 3, forwards Content-Length, calls commitCasBlobs
  writeFileSync(join(lease.path, "solver.py"), "return 99\n")
  const slept: number[] = []
  const putHeaders: Record<string, string>[] = []
  const uploadedBodies: Uint8Array[] = []
  const committedCalls: { sha256: string; size: number; kind?: string }[][] = []
  let attempt = 0
  const flakyPut = (async (_url: string, init: RequestInit) => {
    attempt++
    putHeaders.push({ ...(init.headers as Record<string, string>) })
    if (attempt === 1) throw new TypeError("connection reset")
    if (attempt === 2) return new Response("unavailable", { status: 503 })
    uploadedBodies.push(new Uint8Array(init.body as Uint8Array))
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch

  const res = await submitCodePatch({
    onyx: {
      presignCasBlobs: async (blobs) => ({
        bucket: "onyx-cas",
        blobs: blobs.map((b) => ({
          sha256: b.sha256,
          exists: false,
          locator: `s3://onyx-cas/${b.sha256}`,
          upload: {
            url: "https://s3.example/put",
            headers: {
              "x-amz-checksum-sha256": Buffer.from(b.sha256, "hex").toString("base64"),
              "content-length": String(b.size),
            },
          },
        })),
        expiresAt: "2026-12-11T21:00:00.000Z",
      }),
      commitCasBlobs: async (blobs) => {
        committedCalls.push(blobs)
        return { committed: blobs.map((b) => b.sha256), missing: [] }
      },
    },
    repo: remote,
    baseCommit,
    baseBranch: "main",
    worktree: lease.path,
    branch: lease.branch,
    message: "return 99",
    fetch: flakyPut,
    sleep: async (ms) => void slept.push(ms),
  })

  expect(res.mode).toBe("cas")
  expect(res.uploaded).toBe(true)
  expect(attempt).toBe(3)
  expect(slept).toEqual([250, 500])
  expect(uploadedBodies).toHaveLength(1)
  // Uploaded body has zeroed RFC 1952 header and matches SHA-256 & Content-Length verbatim
  expect([
    uploadedBodies[0]![4],
    uploadedBodies[0]![5],
    uploadedBodies[0]![6],
    uploadedBodies[0]![7],
  ]).toEqual([0, 0, 0, 0])
  expect(uploadedBodies[0]![9]).toBe(0xff)
  expect(createHash("sha256").update(uploadedBodies[0]!).digest("hex")).toBe(res.patchSha256!)
  expect(putHeaders[2]!["content-length"]).toBe(String(uploadedBodies[0]!.byteLength))
  expect(committedCalls).toEqual([
    [{ sha256: res.patchSha256!, size: uploadedBodies[0]!.byteLength, kind: "patch" }],
  ])

  // 3. Permanent HTTP 403 does NOT retry, and commitCasBlobs reporting missing throws
  let calls403 = 0
  await expect(
    submitCodePatch({
      onyx: {
        presignCasBlobs: async (blobs) => ({
          bucket: "onyx-cas",
          blobs: blobs.map((b) => ({
            sha256: b.sha256,
            exists: false,
            locator: `s3://onyx-cas/${b.sha256}`,
            upload: { url: "https://s3.example/put", headers: {} },
          })),
          expiresAt: null,
        }),
      },
      repo: remote,
      baseCommit,
      baseBranch: "main",
      worktree: lease.path,
      branch: lease.branch,
      message: "forbidden",
      fetch: (async () => {
        calls403++
        return new Response("forbidden", { status: 403 })
      }) as unknown as typeof fetch,
      sleep: async () => {},
    })
  ).rejects.toThrow("HTTP 403")
  expect(calls403).toBe(1)

  await expect(
    submitCodePatch({
      onyx: {
        presignCasBlobs: async (blobs) => ({
          bucket: "onyx-cas",
          blobs: blobs.map((b) => ({
            sha256: b.sha256,
            exists: false,
            locator: `s3://onyx-cas/${b.sha256}`,
            upload: { url: "https://s3.example/put", headers: {} },
          })),
          expiresAt: null,
        }),
        commitCasBlobs: async (blobs) => ({
          committed: [],
          missing: blobs.map((b) => b.sha256),
        }),
      },
      repo: remote,
      baseCommit,
      baseBranch: "main",
      worktree: lease.path,
      branch: lease.branch,
      message: "missing commit",
      fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
      sleep: async () => {},
    })
  ).rejects.toThrow("commit verification failed")

  await pool.release(lease.path)
  await pool.dispose()
})

test("stacked hypothesis (--base <local_CAS_commit>) diffs against remote-reachable ancestor and applies cleanly onto remote base", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-cas-stacked-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "a.py"), "A = 1\n")
  writeFileSync(join(src, "b.py"), "B = 1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "remote base")
  const c0 = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)

  await ensureCloneAsync(remote, clone, "main")
  const pool = new WorktreePool(clone, join(root, "worktrees"), 2)

  const uploaded = new Map<string, Uint8Array>()
  const onyx = {
    presignCasBlobs: async (blobs: { sha256: string; size: number }[]) => ({
      bucket: "onyx-cas",
      blobs: blobs.map((b) => ({
        sha256: b.sha256,
        exists: uploaded.has(b.sha256),
        locator: `s3://onyx-cas/${b.sha256}`,
        upload: {
          url: `https://s3.example/${b.sha256}`,
          headers: { "content-length": String(b.size) },
        },
      })),
      expiresAt: null,
    }),
    commitCasBlobs: async (blobs: { sha256: string }[]) => ({
      committed: blobs.map((b) => b.sha256),
      missing: [],
    }),
  }
  const putFetch = (async (url: string, init: RequestInit) => {
    const sha = url.split("/").pop()!
    uploaded.set(sha, new Uint8Array(init.body as Uint8Array))
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch

  // Worker 1 makes local CAS commit C1 (NOT pushed to remote)
  const w1 = await pool.acquire(c0, "research/run/w1")
  writeFileSync(join(w1.path, "a.py"), "A = 2\n")
  const sub1 = await submitCodePatch({
    onyx,
    repo: remote,
    baseCommit: c0,
    baseBranch: "main",
    worktree: w1.path,
    branch: w1.branch,
    message: "hop 1",
    fetch: putFetch,
  })
  const c1 = sub1.commit
  expect(sub1.code?.base_commit).toBe(c0)
  await pool.release(w1.path)

  // Worker 2 starts stacked on local CAS commit C1 (--base C1), makes commit C2
  const w2 = await pool.acquire(c1, "research/run/w2")
  expect(await resolveRemoteBaseAsync(w2.path, c1, "main")).toEqual({
    commit: c0,
    ref: "main",
    reachable: true,
  })
  writeFileSync(join(w2.path, "b.py"), "B = 3\n")
  const sub2 = await submitCodePatch({
    onyx,
    repo: remote,
    baseCommit: c1,
    baseBranch: "main",
    worktree: w2.path,
    branch: w2.branch,
    message: "hop 2",
    fetch: putFetch,
  })
  expect(sub2.mode).toBe("cas")
  // CRITICAL: base_commit MUST be remote-reachable C0 (never local-only C1!)
  expect(sub2.code?.base_commit).toBe(c0)
  expect(sub2.code?.ref).toBe("main")
  expect(git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")

  // Verify applying the uploaded CAS patch onto a clean checkout of remote C0 reproduces C2!
  const verifyDir = join(root, "verify-site")
  git(root, "clone", "--quiet", remote, verifyDir)
  git(verifyDir, "checkout", "--quiet", "--detach", c0)
  const rawPatch = gunzipSync(uploaded.get(sub2.patchSha256!)!)
  const apply = Bun.spawnSync(["git", "apply", "--whitespace=nowarn", "-"], {
    cwd: verifyDir,
    stdin: rawPatch,
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(apply.exitCode).toBe(0)
  expect(readFileSync(join(verifyDir, "a.py"), "utf8")).toBe("A = 2\n")
  expect(readFileSync(join(verifyDir, "b.py"), "utf8")).toBe("B = 3\n")

  await pool.release(w2.path)
  await pool.dispose()
})

test("WorktreePool serializes ensureCloneAsync, fixes TOCTOU overflow, cleans nested .git (-ffdx), prunes research/* branches, rediscovers on resume, and awaits in-flight releases in dispose", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-wt-harden-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "app.py"), "v1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "v1")
  const c1 = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)

  // 1. Concurrent ensureCloneAsync calls serialize cleanly without `.git/index.lock` errors
  const clonedCommits = await Promise.all(
    Array.from({ length: 6 }, () => ensureCloneAsync(remote, clone, "main"))
  )
  expect(clonedCommits).toEqual(Array(6).fill(c1))

  const wtRoot = join(root, "worktrees")
  const pool = new WorktreePool(clone, wtRoot, 1)

  // 2. Acquire 4 concurrent worktrees and release them simultaneously -> TOCTOU guard enforces maxSize=1!
  const leases = await Promise.all([
    pool.acquire(c1, "research/run/w1"),
    pool.acquire(c1, "research/run/w2"),
    pool.acquire(c1, "research/run/w3"),
    pool.acquire(c1, "research/run/w4"),
  ])
  // Put a nested git repo inside w1 to verify `git clean -ffdx` removes nested `.git` directories!
  const nestedRepo = join(leases[0]!.path, "nested-sub")
  mkdirSync(nestedRepo, { recursive: true })
  git(nestedRepo, "init", "--quiet")
  writeFileSync(join(nestedRepo, "inside.txt"), "nested\n")

  const outcomes = await Promise.all(leases.map((l) => pool.release(l.path)))
  expect(outcomes.filter((o) => o === "pooled")).toHaveLength(1)
  expect(outcomes.filter((o) => o === "removed")).toHaveLength(3)
  expect(pool.stats()).toEqual({ active: 0, idle: 1, maxSize: 1 })
  expect(existsSync(nestedRepo)).toBe(false)
  // All finished `research/*` local branches were pruned!
  expect(git(clone, "branch", "--list", "research/*")).toBe("")

  // 3. Resume rediscovery: new WorktreePool rediscovers existing slot + protects active resumed worktrees
  const resumedActive = await pool.acquire(c1, "research/run/active")
  const extraIdle = await pool.acquire(c1, "research/run/leftover")
  // Simulate crash: do NOT release resumedActive or extraIdle; construct a brand-new pool
  const pool2 = new WorktreePool(clone, wtRoot, 1, { activePaths: [resumedActive.path] })
  const reacquired = await pool2.acquire(c1, "research/run/new")
  // Rediscovered `extraIdle` was recycled (`reused: true`), while `resumedActive` stayed untouched!
  expect(reacquired.reused).toBe(true)
  expect(reacquired.path).toBe(extraIdle.path)
  expect(existsSync(resumedActive.path)).toBe(true)
  expect(git(clone, "branch", "--list", "research/run/leftover")).toBe("")

  // 4. dispose() awaits in-flight async releases and cleans up everything
  const inflightRelease1 = pool2.release(reacquired.path)
  const inflightRelease2 = pool2.release(resumedActive.path)
  await pool2.dispose()
  await Promise.all([inflightRelease1, inflightRelease2])
  expect(existsSync(reacquired.path)).toBe(false)
  expect(existsSync(resumedActive.path)).toBe(false)
  expect(pool2.stats()).toEqual({ active: 0, idle: 0, maxSize: 1 })
  expect(git(clone, "branch", "--list", "research/*")).toBe("")
})

test("WorktreePool resume release() before first acquire() never double-checks out or deletes a slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-wt-resume-race-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "model.py"), "v1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "v1")
  const c1 = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)
  await ensureCloneAsync(remote, clone, "main")

  // Case A (maxSize = 2): release() before first acquire() must NOT cause rediscover() to push
  // slot-1 into idle a second time and hand the exact same worktree to 2 concurrent workers!
  const wtRootA = join(root, "wt-a")
  const seedA = new WorktreePool(clone, wtRootA, 2)
  const activeA = await seedA.acquire(c1, "research/run/w1")
  const resumedA = new WorktreePool(clone, wtRootA, 2, { activePaths: [activeA.path] })
  expect(await resumedA.release(activeA.path)).toBe("pooled")
  const [a1, a2] = await Promise.all([
    resumedA.acquire(c1, "research/run/next1"),
    resumedA.acquire(c1, "research/run/next2"),
  ])
  expect(a1.path).not.toBe(a2.path)
  expect(existsSync(a1.path)).toBe(true)
  expect(existsSync(a2.path)).toBe(true)
  expect(resumedA.stats().active).toBe(2)
  await resumedA.release(a1.path)
  await resumedA.release(a2.path)
  await resumedA.dispose()

  // Case B (maxSize = 1): release() before first acquire() must NOT cause rediscover() to see
  // idle.length === maxSize and delete slot-1 out from under the pool!
  const wtRootB = join(root, "wt-b")
  const seedB = new WorktreePool(clone, wtRootB, 1)
  const activeB = await seedB.acquire(c1, "research/run/w1")
  const resumedB = new WorktreePool(clone, wtRootB, 1, { activePaths: [activeB.path] })
  expect(await resumedB.release(activeB.path)).toBe("pooled")
  const b1 = await resumedB.acquire(c1, "research/run/next1")
  expect(b1.reused).toBe(true)
  expect(b1.path).toBe(activeB.path)
  expect(existsSync(b1.path)).toBe(true)
  await resumedB.release(b1.path)
  await resumedB.dispose()

  // Case C: concurrent release() + acquire() on a resumed pool with both active and leftover slots
  const wtRootC = join(root, "wt-c")
  const seedC = new WorktreePool(clone, wtRootC, 2)
  const activeC = await seedC.acquire(c1, "research/run/active")
  const leftoverC = await seedC.acquire(c1, "research/run/leftover")
  const resumedC = new WorktreePool(clone, wtRootC, 2, { activePaths: [activeC.path] })
  const [relOutcome, cLease1, cLease2] = await Promise.all([
    resumedC.release(activeC.path),
    resumedC.acquire(c1, "research/run/c1"),
    resumedC.acquire(c1, "research/run/c2"),
  ])
  expect(relOutcome).toBe("pooled")
  expect(cLease1.path).not.toBe(cLease2.path)
  expect(existsSync(cLease1.path)).toBe(true)
  expect(existsSync(cLease2.path)).toBe(true)
  expect(existsSync(leftoverC.path)).toBe(true)
  await resumedC.release(cLease1.path)
  await resumedC.release(cLease2.path)
  await resumedC.dispose()
})

test("buildCodePatch isolates git diff from user gitconfig (diff.noprefix / diff.mnemonicPrefix / diff.external) and GIT_CONFIG_PARAMETERS", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-diff-cfg-"))
  const repo = join(root, "repo")
  mkdirSync(repo)
  git(repo, "init", "--quiet", "-b", "main")
  writeFileSync(join(repo, "solver.py"), "def f():\n    return 1\n")
  git(repo, "add", "-A")
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base")
  const c0 = git(repo, "rev-parse", "HEAD")
  writeFileSync(join(repo, "solver.py"), "def f():\n    return 2\n")
  git(repo, "add", "-A")
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "edit")
  const c1 = git(repo, "rev-parse", "HEAD")

  // 1. Subprocess with GIT_CONFIG_PARAMETERS setting diff.noprefix=true (real inherited env!)
  const gitModulePath = join(import.meta.dir, "git.ts")
  const subProc = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { buildCodePatch } from ${JSON.stringify(gitModulePath)};
       const p = await buildCodePatch(${JSON.stringify(repo)}, ${JSON.stringify(c0)}, ${JSON.stringify(c1)});
       console.log(Buffer.from(p.diffBytes).toString("utf8"));`,
    ],
    {
      env: {
        ...process.env,
        GIT_CONFIG_PARAMETERS: "'diff.noprefix=true' 'diff.mnemonicPrefix=true'",
      },
      stdout: "pipe",
      stderr: "pipe",
    }
  )
  expect(subProc.exitCode).toBe(0)
  const envDiff = subProc.stdout.toString("utf8")
  expect(envDiff).toContain("diff --git a/solver.py b/solver.py")
  expect(envDiff).toContain("--- a/solver.py")
  expect(envDiff).toContain("+++ b/solver.py")

  // 2. Repo-level gitconfig with diff.noprefix=true, diff.mnemonicPrefix=true, diff.external=/bin/false
  git(repo, "config", "diff.noprefix", "true")
  git(repo, "config", "diff.mnemonicPrefix", "true")
  git(repo, "config", "diff.external", "/bin/false")
  const patch = await buildCodePatch(repo, c0, c1)
  const text = gunzipSync(patch.compressed).toString("utf8")
  expect(text).toContain("diff --git a/solver.py b/solver.py")
  expect(text).toContain("--- a/solver.py")
  expect(text).toContain("+++ b/solver.py")

  // Must apply cleanly onto a clean checkout of c0 with standard git apply (-p1)
  const applyDir = join(root, "apply")
  git(root, "clone", "--quiet", repo, applyDir)
  git(applyDir, "checkout", "--quiet", "--detach", c0)
  const apply = Bun.spawnSync(["git", "apply", "--whitespace=nowarn", "-"], {
    cwd: applyDir,
    stdin: patch.diffBytes,
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(apply.exitCode).toBe(0)
  expect(readFileSync(join(applyDir, "solver.py"), "utf8")).toBe("def f():\n    return 2\n")
})

test("deterministicGzip produces bit-for-bit identical bytes and SHA-256 across Bun and Node via fflate", async () => {
  // Multi-KB realistic unified diff payload with repeated patterns + binary tail
  const hunks: string[] = []
  for (let i = 0; i < 120; i++) {
    hunks.push(
      `diff --git a/src/module_${i}.py b/src/module_${i}.py\n` +
        `--- a/src/module_${i}.py\n` +
        `+++ b/src/module_${i}.py\n` +
        `@@ -1,4 +1,5 @@\n` +
        ` def compute_${i}(x):\n` +
        `-    return x * ${i} + ${(i * 17) % 97}\n` +
        `+    acc = (x * ${i + 1}) ^ ${(i * 31) % 251}\n` +
        `+    return acc + ${(i * 13) % 89}\n`
    )
  }
  const textBytes = Buffer.from(hunks.join(""))
  const binTail = Uint8Array.from({ length: 512 }, (_, i) => (i * 73 + 19) & 0xff)
  const payload = new Uint8Array(textBytes.byteLength + binTail.byteLength)
  payload.set(textBytes, 0)
  payload.set(binTail, textBytes.byteLength)
  expect(payload.byteLength).toBeGreaterThan(10_000)

  const bunGz = deterministicGzip(payload)
  const bunSha = createHash("sha256").update(bunGz).digest("hex")
  expect(new Uint8Array(gunzipSync(bunGz))).toEqual(payload)

  const outDir = mkdtempSync(join(tmpdir(), "onyx-fflate-node-"))
  const root = join(import.meta.dir, "..", "..")
  try {
    writeFileSync(join(outDir, "package.json"), JSON.stringify({ type: "module" }))
    symlinkSync(join(root, "node_modules"), join(outDir, "node_modules"))
    const payloadFile = join(outDir, "payload.bin")
    writeFileSync(payloadFile, payload)
    const build = await Bun.build({
      entrypoints: [join(root, "src/research/git.ts")],
      root: join(root, "src"),
      outdir: outDir,
      target: "node",
      format: "esm",
      packages: "external",
    })
    expect(build.success).toBe(true)

    const script = `
      import { createHash } from "node:crypto";
      import { readFileSync } from "node:fs";
      import { deterministicGzip } from ${JSON.stringify(join(outDir, "research/git.js"))};
      const raw = new Uint8Array(readFileSync(${JSON.stringify(payloadFile)}));
      const gz = deterministicGzip(raw);
      const sha = createHash("sha256").update(gz).digest("hex");
      console.log(JSON.stringify({ sha, len: gz.byteLength, b64: Buffer.from(gz).toString("base64") }));
    `
    const proc = Bun.spawnSync(["node", "--input-type=module", "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    })
    if (proc.exitCode !== 0) {
      throw new Error(`node failed (${proc.exitCode}): ${proc.stderr.toString()}`)
    }
    const parsed = JSON.parse(proc.stdout.toString().trim()) as {
      sha: string
      len: number
      b64: string
    }
    expect(parsed.sha).toBe(bunSha)
    expect(parsed.len).toBe(bunGz.byteLength)
    expect(parsed.b64).toBe(Buffer.from(bunGz).toString("base64"))
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})

test("submitCodePatch and submitCommitPatch forward optional spaceId and job to presignCasBlobs and commitCasBlobs", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-cas-space-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  writeFileSync(join(src, "solver.py"), "x = 1\n")
  git(src, "add", "-A")
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base")
  const c0 = git(src, "rev-parse", "HEAD")
  git(root, "clone", "--quiet", "--bare", src, remote)
  await ensureCloneAsync(remote, clone, "main")

  const pool = new WorktreePool(clone, join(root, "worktrees"), 1)
  const lease = await pool.acquire(c0, "research/run/space")
  writeFileSync(join(lease.path, "solver.py"), "x = 2\n")

  const spaceId = "01a20000-0000-7000-8000-0000000059ac"
  const job = "01a20000-0000-7000-8000-00000000070b"
  const presignOpts: unknown[] = []
  const commitOpts: unknown[] = []
  const onyx = {
    presignCasBlobs: async (
      blobs: { sha256: string; size: number }[],
      opts?: { spaceId?: string; job?: string }
    ) => {
      presignOpts.push(opts)
      return {
        bucket: "onyx-cas",
        blobs: blobs.map((b) => ({
          sha256: b.sha256,
          exists: false,
          locator: `s3://onyx-cas/${b.sha256}`,
          upload: { url: "https://s3.example/put", headers: {} },
        })),
        expiresAt: null,
      }
    },
    commitCasBlobs: async (
      blobs: { sha256: string; size: number }[],
      opts?: { spaceId?: string; job?: string }
    ) => {
      commitOpts.push(opts)
      return { committed: blobs.map((b) => b.sha256), missing: [] }
    },
  }
  const okFetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch

  const sub = await submitCodePatch({
    onyx,
    repo: remote,
    baseCommit: c0,
    baseBranch: "main",
    worktree: lease.path,
    branch: lease.branch,
    message: "space scoped",
    spaceId,
    job,
    fetch: okFetch,
  })
  expect(sub.mode).toBe("cas")

  const commitRef = await submitCommitPatch({
    onyx,
    repo: remote,
    remoteBaseCommit: c0,
    baseBranch: "main",
    worktree: lease.path,
    targetCommit: sub.commit,
    spaceId,
    job,
    fetch: okFetch,
  })
  expect(commitRef?.patch_sha256).toBe(sub.patchSha256)

  expect(presignOpts).toEqual([
    { spaceId, job },
    { spaceId, job },
  ])
  expect(commitOpts).toEqual([
    { spaceId, job },
    { spaceId, job },
  ])

  await pool.release(lease.path)
  await pool.dispose()
})
