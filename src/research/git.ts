/**
 * Git worktrees, serialized repo-level async git operations and warm worktree pool recycling.
 *
 * Code moves by git alone: a worker commits in its own worktree and pushes its branch to the
 * project's remote, and the site fetches the commit from there. No code, whole or as a diff, goes
 * to Onyx or to the org's storage: that holds what experiments leave, and what's said about them.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

export interface WorktreeLease {
  path: string
  branch: string
  baseCommit: string
  reused: boolean
}

export interface WorktreePoolOptions {
  /** Worktree paths still owned by active/resumed workers (never recycled during rediscovery). */
  activePaths?: Iterable<string>
}

/** Per-repository async mutex preventing concurrent `.git/index.lock` / `packed-refs.lock` races. */
const repoLocks = new Map<string, Promise<void>>()

export async function withRepoLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(repoDir)
  const prev = repoLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const tail = prev.then(() => gate)
  repoLocks.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (repoLocks.get(key) === tail) repoLocks.delete(key)
  }
}

export function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")}: ${p.stderr.toString().trim() || p.stdout.toString().trim()}`
    )
  return p.stdout.toString().trim()
}

/** Non-blocking git invocation via `Bun.spawn`, returning trimmed stdout. */
export async function gitAsync(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr.trim() || stdout.trim()}`)
  return stdout.trim()
}

async function gitExitAsync(cwd: string, ...args: string[]): Promise<number> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return proc.exited
}

const HEX_SHA = /^[0-9a-f]{7,64}$/i

/**
 * Fetch only `base` (narrow refspec) instead of downloading every remote branch (`+refs/heads/*`).
 * Falls back cleanly when `base` is a commit SHA rather than a branch name.
 */
function fetchNarrowSync(dir: string, base: string) {
  if (!HEX_SHA.test(base)) {
    const p = Bun.spawnSync(
      [
        "git",
        "fetch",
        "--quiet",
        "--no-tags",
        "origin",
        `+refs/heads/${base}:refs/remotes/origin/${base}`,
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe" }
    )
    if (p.exitCode === 0) return
  }
  const has = Bun.spawnSync(["git", "cat-file", "-e", `${base}^{commit}`], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (has.exitCode === 0) return
  const bySha = Bun.spawnSync(["git", "fetch", "--quiet", "--no-tags", "origin", base], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (bySha.exitCode === 0) return
  git(dir, "fetch", "--quiet", "--no-tags", "origin")
}

async function fetchNarrowAsync(dir: string, base: string, baseCommitHint?: string) {
  if (!HEX_SHA.test(base)) {
    try {
      await gitAsync(
        dir,
        "fetch",
        "--quiet",
        "--no-tags",
        "origin",
        `+refs/heads/${base}:refs/remotes/origin/${base}`
      )
      if (baseCommitHint && HEX_SHA.test(baseCommitHint)) {
        const hasHint = await hasCommitAsync(dir, baseCommitHint)
        if (!hasHint) {
          await gitAsync(dir, "fetch", "--quiet", "--no-tags", "origin", baseCommitHint).catch(
            () => undefined
          )
        }
      }
      return
    } catch {
      // fall through to SHA / default fetch
    }
  }
  if (await hasCommitAsync(dir, base)) return
  try {
    await gitAsync(dir, "fetch", "--quiet", "--no-tags", "origin", base)
    return
  } catch {
    // remote may not allow fetching bare SHAs
  }
  await gitAsync(dir, "fetch", "--quiet", "--no-tags", "origin")
}

async function hasCommitAsync(dir: string, ref: string): Promise<boolean> {
  return (await gitExitAsync(dir, "cat-file", "-e", `${ref}^{commit}`)) === 0
}

/**
 * Point the clone at the config's remote when that has changed since it was made (https to ssh,
 * say): branches are pushed to the clone's `origin`, and jobs tell sites to fetch from the config's.
 */
async function followRemoteAsync(dir: string, remote: string) {
  const url = await gitAsync(dir, "config", "--get", "remote.origin.url").catch(() => "")
  if (url !== remote) await gitAsync(dir, "remote", "set-url", "origin", remote)
}

/**
 * A clone of the remote the supervisor makes worktrees from, its files at `base` (the run's
 * baseBranch): the base agent and the var-op read them, so not the remote's default branch.
 */
export function ensureClone(remote: string, dir: string, base: string) {
  if (!existsSync(`${dir}/.git`)) {
    const p = Bun.spawnSync(["git", "clone", "--quiet", "--no-tags", remote, dir], {
      stdout: "pipe",
      stderr: "pipe",
    })
    if (p.exitCode !== 0)
      throw new Error(`git clone ${shownRemote(remote)}: ${p.stderr.toString()}`)
  } else if (git(dir, "config", "--default", "", "--get", "remote.origin.url") !== remote)
    git(dir, "remote", "set-url", "origin", remote) // followRemoteAsync
  fetchNarrowSync(dir, base)
  const commit = resolveCommit(dir, base)
  // detached, so a worktree can still take the branch; forced, since no one edits this checkout
  if (headOf(dir) !== commit) git(dir, "checkout", "--quiet", "--force", "--detach", commit)
}

/**
 * Non-blocking async variant of `ensureClone`, serialized per repo directory via `withRepoLock`
 * so concurrent `startWorker` calls never race on `.git/index.lock`.
 */
export async function ensureCloneAsync(
  remote: string,
  dir: string,
  base: string,
  baseCommitHint?: string
): Promise<string> {
  return withRepoLock(dir, async () => {
    if (!existsSync(`${dir}/.git`)) {
      const proc = Bun.spawn(["git", "clone", "--quiet", "--no-tags", remote, dir], {
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
      if (exitCode !== 0) throw new Error(`git clone ${shownRemote(remote)}: ${stderr}`)
    } else await followRemoteAsync(dir, remote)
    await fetchNarrowAsync(dir, base, baseCommitHint)
    const commit = await resolveCommitAsync(dir, base)
    if ((await headOfAsync(dir)) !== commit) {
      await gitAsync(dir, "checkout", "--quiet", "--force", "--detach", commit)
    }
    return commit
  })
}

/**
 * The commit checked out in `dir`, or "" when there is none: a clone of a remote whose default
 * branch doesn't exist (a bare repository made with `git init --bare` names `master`, pushed only
 * `main`) has nothing checked out until ensureClone detaches it onto the base.
 */
function headOf(dir: string): string {
  const p = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  })
  return p.exitCode === 0 ? p.stdout.toString().trim() : ""
}

async function headOfAsync(dir: string): Promise<string> {
  const proc = Bun.spawn(["git", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return exitCode === 0 ? stdout.trim() : ""
}

/**
 * The commit a ref names (a branch on the remote, a sha, or `HEAD`). The remote's branch first:
 * the clone's own branch of that name (its default branch, made by the clone) is never fetched.
 */
export function resolveCommit(repo: string, ref: string): string {
  for (const r of [`origin/${ref}`, ref]) {
    try {
      return git(repo, "rev-parse", "--verify", `${r}^{commit}`)
    } catch {
      // try the next form
    }
  }
  throw new Error(`no commit ${ref}`)
}

export async function resolveCommitAsync(repo: string, ref: string): Promise<string> {
  for (const r of [`origin/${ref}`, ref]) {
    try {
      return await gitAsync(repo, "rev-parse", "--verify", `${r}^{commit}`)
    } catch {
      // try the next form
    }
  }
  throw new Error(`no commit ${ref}`)
}

/** A new worktree on a new branch at `base`. */
export function addWorktree(repo: string, path: string, branch: string, base: string) {
  if (existsSync(path)) return
  git(repo, "worktree", "add", "--quiet", "-B", branch, path, base)
}

export function removeWorktree(repo: string, path: string) {
  try {
    git(repo, "worktree", "remove", "--force", path)
  } catch {
    rmSync(path, { recursive: true, force: true })
  }
}

export async function removeWorktreeAsync(repo: string, path: string): Promise<void> {
  await withRepoLock(repo, async () => {
    try {
      await gitAsync(repo, "worktree", "remove", "--force", path)
    } catch {
      rmSync(path, { recursive: true, force: true })
      await gitAsync(repo, "worktree", "prune").catch(() => undefined)
    }
  })
}

async function currentBranchAsync(worktree: string): Promise<string | null> {
  if (!existsSync(join(worktree, ".git"))) return null
  const name = await gitAsync(worktree, "symbolic-ref", "--short", "HEAD").catch(() => "")
  return name || null
}

/**
 * Bounded pool of reusable git worktrees:
 * - Rediscovers pre-existing `slot-*` worktrees on resume (protecting active resumed workers)
 * - Uses synchronous slot reservation (`reservedIdle`) to eliminate TOCTOU `maxSize` overflows
 * - Tracks in-flight async releases so `dispose()` awaits them cleanly
 * - Uses `git clean -ffdx` to remove untracked nested `.git` directories
 * - Prunes finished `research/*` local branches after detaching/removing worktrees
 * - Serializes repo-level git mutations via `withRepoLock`
 */
export class WorktreePool {
  private readonly idle: string[] = []
  private readonly idleSet = new Set<string>()
  private readonly active = new Set<string>()
  private readonly releasing = new Map<string, Promise<"pooled" | "removed">>()
  private readonly leaseBranches = new Map<string, string>()
  private readonly pendingReleases = new Set<Promise<unknown>>()
  private reservedIdle = 0
  private nextSlot = 0
  private disposing = false
  private discoverPromise: Promise<void> | null = null

  constructor(
    private readonly repo: string,
    private readonly rootDir: string,
    private readonly maxSize: number,
    opts?: WorktreePoolOptions
  ) {
    if (opts?.activePaths) {
      for (const p of opts.activePaths) {
        if (p) this.active.add(resolve(p))
      }
    }
  }

  private ensureDiscovered(): Promise<void> {
    if (!this.discoverPromise) {
      this.discoverPromise = this.rediscover()
    }
    return this.discoverPromise
  }

  private isTracked(norm: string): boolean {
    return this.active.has(norm) || this.idleSet.has(norm) || this.releasing.has(norm)
  }

  private async rediscover(): Promise<void> {
    if (!existsSync(this.rootDir)) return
    const entries = readdirSync(this.rootDir, { withFileTypes: true })
    const candidates: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = /^slot-(\d+)$/.exec(entry.name)
      if (match) {
        const n = Number(match[1])
        if (n > this.nextSlot) this.nextSlot = n
      }
      const fullPath = join(this.rootDir, entry.name)
      if (this.isTracked(resolve(fullPath))) continue
      candidates.push(fullPath)
    }

    for (const path of candidates) {
      const norm = resolve(path)
      if (this.isTracked(norm)) continue
      if (!existsSync(join(path, ".git"))) {
        rmSync(path, { recursive: true, force: true })
        continue
      }
      const oldBranch = await currentBranchAsync(path)
      if (this.isTracked(norm)) continue
      let reserved = false
      if (!this.disposing && this.idle.length + this.reservedIdle < this.maxSize) {
        this.reservedIdle++
        reserved = true
      }
      if (reserved) {
        try {
          await gitAsync(path, "checkout", "--quiet", "--force", "--detach", "HEAD")
          await gitAsync(path, "reset", "--quiet", "--hard")
          await gitAsync(path, "clean", "-ffdx", "--quiet")
          this.reservedIdle--
          if (this.isTracked(norm)) continue
          if (!this.disposing) {
            this.idle.push(path)
            this.idleSet.add(norm)
            await this.pruneResearchBranch(oldBranch)
            continue
          }
        } catch {
          this.reservedIdle--
        }
      }
      if (this.isTracked(norm)) continue
      await removeWorktreeAsync(this.repo, path)
      await this.pruneResearchBranch(oldBranch)
    }

    await withRepoLock(this.repo, () =>
      gitAsync(this.repo, "worktree", "prune").catch(() => undefined)
    )
  }

  /** Delete a finished worker's local branch, unless it has commits the remote doesn't: a push
   * that kept failing left them nowhere else. */
  private async pruneResearchBranch(branch: string | null): Promise<void> {
    if (!branch || !branch.startsWith("research/")) return
    const unpushed = await gitAsync(
      this.repo,
      ...["rev-list", "-n1", `refs/heads/${branch}`, "--not", "--remotes=origin"]
    ).catch(() => "")
    if (unpushed) return
    for (const activeBranch of this.leaseBranches.values()) {
      if (activeBranch === branch) return
    }
    await withRepoLock(this.repo, () =>
      gitAsync(this.repo, "branch", "-D", branch).catch(() => undefined)
    )
  }

  async acquire(baseCommit: string, branch: string): Promise<WorktreeLease> {
    await this.ensureDiscovered()

    while (this.idle.length > 0) {
      const path = this.idle.pop()!
      const norm = resolve(path)
      this.idleSet.delete(norm)
      if (!existsSync(join(path, ".git"))) {
        await withRepoLock(this.repo, () =>
          gitAsync(this.repo, "worktree", "prune").catch(() => undefined)
        )
        continue
      }
      this.active.add(norm)
      this.leaseBranches.set(norm, branch)
      try {
        await withRepoLock(this.repo, () =>
          gitAsync(path, "checkout", "--quiet", "--force", "-B", branch, baseCommit)
        )
        await gitAsync(path, "reset", "--quiet", "--hard", baseCommit)
        await gitAsync(path, "clean", "-ffdx", "--quiet")
        return { path, branch, baseCommit, reused: true }
      } catch {
        this.active.delete(norm)
        this.leaseBranches.delete(norm)
        await removeWorktreeAsync(this.repo, path)
      }
    }

    mkdirSync(this.rootDir, { recursive: true })
    let path: string
    let norm: string
    do {
      path = join(this.rootDir, `slot-${++this.nextSlot}`)
      norm = resolve(path)
    } while (existsSync(path) || this.isTracked(norm))

    // Mark active immediately before yielding so concurrent acquires never pick the same slot path
    this.active.add(norm)
    this.leaseBranches.set(norm, branch)
    try {
      await withRepoLock(this.repo, () =>
        gitAsync(this.repo, "worktree", "add", "--quiet", "-B", branch, path, baseCommit)
      )
      return { path, branch, baseCommit, reused: false }
    } catch (err) {
      this.active.delete(norm)
      this.leaseBranches.delete(norm)
      throw err
    }
  }

  release(path: string): Promise<"pooled" | "removed"> {
    const norm = resolve(path)
    const inflight = this.releasing.get(norm)
    if (inflight) return inflight
    const p = this.releaseInternal(path, norm)
    this.releasing.set(norm, p)
    this.pendingReleases.add(p)
    void p
      .finally(() => {
        if (this.releasing.get(norm) === p) this.releasing.delete(norm)
        this.pendingReleases.delete(p)
      })
      .catch(() => undefined)
    return p
  }

  private async releaseInternal(path: string, norm: string): Promise<"pooled" | "removed"> {
    // Wait for initial rediscovery BEFORE removing `norm` from `this.active` so a resumed worker
    // releasing a slot before the first `acquire()` can never cause `rediscover()` to push the
    // same path into `this.idle` twice or delete it out from under the pool.
    await this.ensureDiscovered()

    this.active.delete(norm)
    const trackedBranch = this.leaseBranches.get(norm) ?? null
    this.leaseBranches.delete(norm)

    if (this.idleSet.has(norm)) {
      return "pooled"
    }

    if (!existsSync(path)) {
      await withRepoLock(this.repo, () =>
        gitAsync(this.repo, "worktree", "prune").catch(() => undefined)
      )
      await this.pruneResearchBranch(trackedBranch)
      return "removed"
    }

    // Reserve an idle slot synchronously BEFORE any `await` so concurrent `release()` calls
    // can never overflow `this.maxSize` (eliminating the TOCTOU check-then-push race).
    let reserved = false
    if (!this.disposing && this.idle.length + this.reservedIdle < this.maxSize) {
      this.reservedIdle++
      reserved = true
    }

    const branch = trackedBranch ?? (await currentBranchAsync(path))

    if (reserved) {
      try {
        await gitAsync(path, "checkout", "--quiet", "--force", "--detach", "HEAD")
        await gitAsync(path, "reset", "--quiet", "--hard")
        await gitAsync(path, "clean", "-ffdx", "--quiet")
        this.reservedIdle--
        if (!this.disposing && !this.idleSet.has(norm)) {
          this.idle.push(path)
          this.idleSet.add(norm)
          await this.pruneResearchBranch(branch)
          return "pooled"
        }
      } catch {
        this.reservedIdle--
        // fall through to remove corrupted worktree
      }
    }

    await removeWorktreeAsync(this.repo, path)
    await this.pruneResearchBranch(branch)
    return "removed"
  }

  async dispose(): Promise<void> {
    this.disposing = true
    await this.ensureDiscovered().catch(() => undefined)
    while (this.pendingReleases.size > 0) {
      await Promise.allSettled([...this.pendingReleases])
    }
    const paths = this.idle.splice(0)
    this.idleSet.clear()
    for (const path of paths) {
      const branch = await currentBranchAsync(path)
      await removeWorktreeAsync(this.repo, path)
      await this.pruneResearchBranch(branch)
    }
    await withRepoLock(this.repo, () =>
      gitAsync(this.repo, "worktree", "prune").catch(() => undefined)
    )
  }

  stats(): { active: number; idle: number; maxSize: number } {
    return { active: this.active.size, idle: this.idle.length, maxSize: this.maxSize }
  }
}

/** Commit everything in the worktree locally (if anything changed) without pushing; returns HEAD. */
async function commitLocal(worktree: string, message: string): Promise<string> {
  await gitAsync(worktree, "add", "-A")
  const dirty = (await gitExitAsync(worktree, "diff", "--cached", "--quiet")) !== 0
  if (dirty) {
    await gitAsync(
      worktree,
      "-c",
      "user.name=onyx-research",
      "-c",
      "user.email=research@onyx.local",
      "commit",
      "--quiet",
      "-m",
      message
    )
  }
  return gitAsync(worktree, "rev-parse", "HEAD")
}

/**
 * How long a push may take, tries and waits together, and the waits between tries. Under the two
 * minutes a coding agent's shell gives a command by default, so a worker reads why it failed.
 */
const PUSH_LIMIT_MS = 90_000
const PUSH_WAITS_MS = [2_000, 8_000]

/** Git fails with why instead of asking for a login: no one is there to answer a run's git. */
export const NO_PROMPT = { GIT_TERMINAL_PROMPT: "0" }

/** A remote as messages show it: without the user and token an https URL can have. */
export function shownRemote(remote: string): string {
  return remote.replace(/^(https?:\/\/)[^/]*@/i, "$1")
}

export interface PushOptions {
  limitMs?: number
  waitsMs?: number[]
}

/**
 * Push `commit` to `branch` on `remote`. Every experiment needs its push, so one that fails is
 * tried again: a network that drops for a moment, or the remote's rate limit, isn't the
 * experiment's failure. One that hangs is stopped when the limit is up.
 */
export async function pushAsync(
  worktree: string,
  remote: string,
  commit: string,
  branch: string,
  opts: PushOptions = {}
): Promise<void> {
  const { limitMs = PUSH_LIMIT_MS, waitsMs = PUSH_WAITS_MS } = opts
  const until = Date.now() + limitMs
  for (let attempt = 0; ; attempt++) {
    try {
      await followRemoteAsync(worktree, remote)
      return await pushOnce(worktree, `${commit}:refs/heads/${branch}`, until - Date.now())
    } catch (e) {
      const wait = waitsMs[attempt]
      if (wait === undefined || Date.now() + wait >= until) {
        const why = (e as Error).message.replaceAll(remote, shownRemote(remote))
        throw new Error(
          `couldn't push ${branch} to ${shownRemote(remote)}: ${why}. The commit ${commit.slice(0, 10)} is kept on that branch in this machine's clone`
        )
      }
      await Bun.sleep(wait)
    }
  }
}

async function pushOnce(worktree: string, refspec: string, timeoutMs: number): Promise<void> {
  const proc = Bun.spawn(["git", "push", "--quiet", "--force", "origin", refspec], {
    cwd: worktree,
    env: { ...process.env, ...NO_PROMPT },
    stdout: "ignore",
    stderr: "pipe",
  })
  const reader = proc.stderr.getReader()
  let said = ""
  const read = (async () => {
    const decoder = new TextDecoder()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      said += decoder.decode(value, { stream: true })
    }
  })().catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), timeoutMs)
  })
  // git's own exit says how it went: what it started (ssh, a hook's background process) can
  // outlive it with the pipe open, so the rest of what it said is waited for only briefly
  const exitCode = await Promise.race([proc.exited, late])
  clearTimeout(timer)
  if (exitCode === null) proc.kill()
  else if (exitCode !== 0) await Promise.race([read, Bun.sleep(1_000)])
  await reader.cancel().catch(() => undefined)
  if (exitCode === 0) return
  const words = said.trim()
  if (exitCode === null)
    throw new Error(`no answer in ${Math.round(timeoutMs / 1000)} s${words ? ` (${words})` : ""}`)
  throw new Error(words || `git push exited ${exitCode}`)
}

/** Commit everything in the worktree (if anything changed) and push its branch; the commit. */
export async function commitAndPushAsync(
  worktree: string,
  remote: string,
  branch: string,
  message: string,
  opts?: PushOptions
): Promise<string> {
  const commit = await commitLocal(worktree, message)
  await pushAsync(worktree, remote, commit, branch, opts)
  return commit
}

/** The paths under `paths` that differ in the worktree from `base`: committed or not, new files too. */
export function changedPaths(worktree: string, base: string, paths: string[]): string[] {
  if (!paths.length) return []
  const diff = git(worktree, "diff", "--name-only", base, "--", ...paths)
  const added = git(worktree, "ls-files", "--others", "--exclude-standard", "--", ...paths)
  return [...new Set([...diff.split("\n"), ...added.split("\n")].filter(Boolean))]
}

/**
 * Which measurement a commit has: one short hash of what's at `paths` in it (a path that isn't
 * there counts as missing), so two commits measure the same way exactly when it's equal.
 */
export function measurementOf(repo: string, commit: string, paths: string[]): string {
  const parts = paths.map((p) => {
    try {
      return `${p}:${git(repo, "rev-parse", `${commit}:${p}`)}`
    } catch {
      return `${p}:none`
    }
  })
  return createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 10)
}

/**
 * A clean checkout of `commit` at `path`, fetched from the remote by its branch (a remote need not
 * serve commits by sha).
 */
export function checkout(remote: string, path: string, branch: string, commit: string) {
  rmSync(path, { recursive: true, force: true })
  const init = Bun.spawnSync(["git", "init", "--quiet", path], { stdout: "pipe", stderr: "pipe" })
  if (init.exitCode !== 0) throw new Error(`git init: ${init.stderr.toString()}`)
  git(path, "fetch", "--quiet", remote, `+refs/heads/${branch}:refs/remotes/origin/${branch}`)
  git(path, "checkout", "--quiet", "--detach", commit)
}
