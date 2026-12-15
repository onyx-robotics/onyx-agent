import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  changedPaths,
  ensureClone,
  ensureCloneAsync,
  git,
  measurementOf,
  pushAsync,
  resolveCommit,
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

test("a push that fails is tried again, one that hangs is stopped, and only pushed branches are deleted", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-push-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  const clone = join(root, "clone")
  const commit = (dir: string, text: string) => {
    writeFileSync(join(dir, "a.txt"), text)
    git(dir, "add", "-A")
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", text)
    return git(dir, "rev-parse", "HEAD")
  }
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  const base = commit(src, "v1")
  git(root, "clone", "--quiet", "--bare", src, remote)
  await ensureCloneAsync(remote, clone, "main")
  const pool = new WorktreePool(clone, join(root, "worktrees"), 1)

  // refused twice, then taken
  const tries = join(root, "tries")
  const hook = join(remote, "hooks", "pre-receive")
  const count = (body: string) =>
    writeFileSync(hook, `#!/bin/sh\necho x >> ${tries}\n${body}\n`, { mode: 0o755 })
  const tried = () => readFileSync(tries, "utf8").split("\n").length - 1
  mkdirSync(join(remote, "hooks"), { recursive: true })
  count(`[ $(wc -l < ${tries}) -ge 3 ]`)
  const pushed = await pool.acquire(base, "research/run/pushed")
  const c1 = commit(pushed.path, "v2")
  await pushAsync(pushed.path, remote, c1, pushed.branch, { waitsMs: [1, 1] })
  expect(tried()).toBe(3)
  expect(git(remote, "rev-parse", pushed.branch)).toBe(c1)
  await pool.release(pushed.path)
  expect(git(clone, "branch", "--list", pushed.branch)).toBe("")

  // refused every time: it says why, and the branch outlives its worktree and a resume
  count("echo read only >&2; exit 1")
  const refused = await pool.acquire(base, "research/run/refused")
  const c2 = commit(refused.path, "v3")
  const err = await pushAsync(refused.path, remote, c2, refused.branch, { waitsMs: [1] }).catch(
    (e: Error) => e.message
  )
  expect(err).toContain("read only")
  expect(err).toContain(c2.slice(0, 10))
  expect(tried()).toBe(5)
  await pool.release(refused.path)
  await pool.dispose()
  expect(git(clone, "rev-parse", refused.branch)).toBe(c2)

  // no answer: stopped at its time, and not tried again
  const ssh = join(root, "ssh")
  writeFileSync(ssh, `#!/bin/sh\necho x >> ${tries}\nsleep 20\n`, { mode: 0o755 })
  git(clone, "config", "core.sshCommand", ssh)
  const t0 = Date.now()
  const hung = await pushAsync(clone, "git@example.invalid:you/project.git", c2, "research/run/x", {
    limitMs: 500,
    waitsMs: [1, 1],
  }).catch((e: Error) => e.message)
  expect(hung).toContain("no answer")
  expect(Date.now() - t0).toBeLessThan(5_000)
  expect(tried()).toBe(6)
})

test("a push goes by git's own exit, never asks for a login, and keeps a URL's token to itself", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-push-say-"))
  const src = join(root, "src")
  const remote = join(root, "remote.git")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  git(
    src,
    ...["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]
  )
  git(root, "clone", "--quiet", "--bare", src, remote)
  git(src, "remote", "add", "origin", remote)
  const head = git(src, "rev-parse", "HEAD")

  // ssh leaves a process behind that keeps git's error output open
  const ssh = join(root, "ssh")
  writeFileSync(ssh, `#!/bin/sh\nsleep 20 >&2 &\nfor last; do :; done\neval "$last"\n`, {
    mode: 0o755,
  })
  git(src, "config", "core.sshCommand", ssh)
  git(src, "config", "ssh.variant", "simple")
  const t0 = Date.now()
  await pushAsync(src, `git@example.invalid:${remote}`, head, "research/run/a", { waitsMs: [] })
  expect(Date.now() - t0).toBeLessThan(5_000)
  expect(git(remote, "rev-parse", "research/run/a")).toBe(head)

  // a remote that wants a login
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response("", { status: 401, headers: { "www-authenticate": 'Basic realm="git"' } }),
  })
  const askpass = [process.env.GIT_ASKPASS, process.env.SSH_ASKPASS]
  delete process.env.GIT_ASKPASS
  delete process.env.SSH_ASKPASS
  git(src, "config", "credential.helper", "")
  const say = (url: string) =>
    pushAsync(src, url, head, "research/run/b", { waitsMs: [] }).catch((e: Error) => e.message)
  try {
    expect(await say(`http://127.0.0.1:${server.port}/p.git`)).toContain(
      "terminal prompts disabled"
    )
    const said = await say(`http://me:s3cret@127.0.0.1:${server.port}/p.git`)
    expect(said).toContain(`to http://127.0.0.1:${server.port}/p.git`)
    expect(said).not.toContain("s3cret")
  } finally {
    server.stop(true)
    if (askpass[0] !== undefined) process.env.GIT_ASKPASS = askpass[0]
    if (askpass[1] !== undefined) process.env.SSH_ASKPASS = askpass[1]
  }
})

test("the clone follows the config's remote when it changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "onyx-remote-"))
  const src = join(root, "src")
  mkdirSync(src)
  git(src, "init", "--quiet", "-b", "main")
  const commit = (m: string) => {
    git(
      src,
      ...["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", m]
    )
    return git(src, "rev-parse", "HEAD")
  }
  commit("v1")
  const [one, two, three] = ["one", "two", "three"].map((n) => join(root, `${n}.git`))
  git(root, "clone", "--quiet", "--bare", src, one!)
  const clone = join(root, "clone")
  await ensureCloneAsync(one!, clone, "main")
  const v2 = commit("v2")
  git(root, "clone", "--quiet", "--bare", src, two!)
  expect(await ensureCloneAsync(two!, clone, "main")).toBe(v2)
  const v3 = commit("v3")
  git(root, "clone", "--quiet", "--bare", src, three!)
  ensureClone(three!, clone, "main")
  expect(resolveCommit(clone, "main")).toBe(v3)
  expect(git(clone, "config", "--get", "remote.origin.url")).toBe(three!)
})
