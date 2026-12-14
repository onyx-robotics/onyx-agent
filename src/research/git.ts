/**
 * Git worktrees, serialized repo-level async git operations, warm worktree pool recycling, and
 * two-phase content-addressed (CAS) code patch submission.
 *
 * By default experiments submit a deterministic gzipped unified diff (`git diff --binary
 * --full-index <remoteBase> HEAD`, with RFC 1952 MTIME/OS header bytes normalized before hashing)
 * uploaded once by SHA-256 via `POST /api/v1/storage/blobs/presign` + S3 PUT (with retry) +
 * `POST /api/v1/storage/blobs/commit` (`props.code`), avoiding permanent `origin/research/...`
 * branch pushes and GitHub secondary rate limits. When org storage is disabled (`bucket === null`)
 * or an older server lacks `/storage/blobs/presign` (HTTP 404/405/501), submission falls back
 * cleanly to `commitAndPush`.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

import { gzipSync } from "fflate"

import { OnyxApiError, type OnyxClient } from "../sdk"

export interface CodePatchRef {
  repo: string
  base_commit: string
  patch_sha256?: string
  patch_encoding?: "gzip" | "zstd" | "plain"
  ref?: string
}

export interface BuiltCodePatch {
  diffBytes: Uint8Array
  compressed: Uint8Array
  sha256: string
  encoding: "gzip"
  empty: boolean
}

export interface SubmittedCode {
  mode: "cas" | "git"
  commit: string
  code?: CodePatchRef
  uploaded?: boolean
  patchSha256?: string
  fallbackReason?: string
}

export interface RemoteBaseResolution {
  commit: string
  ref?: string
  reachable: boolean
}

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

/** Non-blocking git invocation returning raw stdout bytes (safe for binary diffs). */
async function gitBytesAsync(cwd: string, ...args: string[]): Promise<Uint8Array> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [buf, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr.trim()}`)
  return new Uint8Array(buf)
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
 * A clone of the remote the supervisor makes worktrees from, its files at `base` (the run's
 * baseBranch): the base agent and the var-op read them, so not the remote's default branch.
 */
export function ensureClone(remote: string, dir: string, base: string) {
  if (!existsSync(`${dir}/.git`)) {
    const p = Bun.spawnSync(["git", "clone", "--quiet", "--no-tags", remote, dir], {
      stdout: "pipe",
      stderr: "pipe",
    })
    if (p.exitCode !== 0) throw new Error(`git clone ${remote}: ${p.stderr.toString()}`)
  }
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
      if (exitCode !== 0) throw new Error(`git clone ${remote}: ${stderr}`)
    }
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

/**
 * Resolve a verified remote-reachable ancestor commit for `commit` on `origin` so CAS `props.code`
 * and `scoringJob` never reference an unpushed local CAS commit (`unknown_commit` on `site-runner`).
 *
 * - If `commit` is already an ancestor of `origin/<baseBranch>`, returns `{ commit, ref: baseBranch, reachable: true }`.
 * - Else if `commit` is reachable from any `origin/*` remote-tracking branch, returns that ref.
 * - Else computes `git merge-base <commit> origin/<baseBranch>` (the common remote ancestor).
 * - If no remote ancestor exists, returns `{ commit, ref: baseBranch, reachable: false }`.
 */
export async function resolveRemoteBaseAsync(
  cwd: string,
  commit: string,
  baseBranch?: string
): Promise<RemoteBaseResolution> {
  const fullCommit = await gitAsync(cwd, "rev-parse", "--verify", `${commit}^{commit}`).catch(
    () => commit
  )
  const baseRef = baseBranch ? `refs/remotes/origin/${baseBranch}` : undefined
  if (baseRef) {
    const onBase =
      (await gitExitAsync(cwd, "merge-base", "--is-ancestor", fullCommit, baseRef)) === 0
    if (onBase) return { commit: fullCommit, ref: baseBranch, reachable: true }
  }

  // Check if the commit is reachable from any other remote-tracking branch on `origin`
  const containing = await gitAsync(
    cwd,
    "for-each-ref",
    "--contains",
    fullCommit,
    "--format=%(refname:short)",
    "refs/remotes/origin"
  ).catch(() => "")
  const remoteBranch = containing
    .split("\n")
    .map((s) => s.trim())
    .find((r) => r && r !== "origin/HEAD" && r.startsWith("origin/"))
  if (remoteBranch) {
    return {
      commit: fullCommit,
      ref: remoteBranch.slice("origin/".length),
      reachable: true,
    }
  }

  // Local-only commit (e.g. stacked hypothesis `--base <prior_CAS_commit>`): walk back to the
  // nearest remote-reachable ancestor on `origin/<baseBranch>` (or `origin/HEAD`).
  for (const target of [baseRef, "refs/remotes/origin/HEAD"]) {
    if (!target) continue
    const ancestor = await gitAsync(cwd, "merge-base", fullCommit, target).catch(() => "")
    if (ancestor && HEX_SHA.test(ancestor)) {
      return {
        commit: ancestor,
        ref: target === baseRef ? baseBranch : undefined,
        reachable: true,
      }
    }
  }

  return { commit: fullCommit, ref: baseBranch, reachable: false }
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

  private async pruneResearchBranch(branch: string | null): Promise<void> {
    if (!branch || !branch.startsWith("research/")) return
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
export async function commitLocal(worktree: string, message: string): Promise<string> {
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

/** Commit everything in the worktree (if anything changed) and push its branch; the commit. */
export function commitAndPush(worktree: string, branch: string, message: string): string {
  git(worktree, "add", "-A")
  const dirty =
    Bun.spawnSync(["git", "diff", "--cached", "--quiet"], { cwd: worktree }).exitCode !== 0
  if (dirty)
    git(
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
  git(worktree, "push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`)
  return git(worktree, "rev-parse", "HEAD")
}

export async function commitAndPushAsync(
  worktree: string,
  branch: string,
  message: string
): Promise<string> {
  const commit = await commitLocal(worktree, message)
  await gitAsync(worktree, "push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`)
  return commit
}

/**
 * Compress bytes deterministically using pure-JS `fflate` (`level: 6`, `mtime: 0`) and normalize
 * RFC 1952 header fields (`MTIME` bytes 4..7 = 0, `OS` byte 9 = 255 / unknown) BEFORE computing
 * SHA-256 and uploading. Produces 100% bit-for-bit identical deflate output and SHA-256 digests
 * across Bun, Node, and OSes while preserving full compatibility with S3 `x-amz-checksum-sha256`
 * and `site-runner`'s gzip decompression.
 */
export function deterministicGzip(data: Uint8Array): Uint8Array {
  const compressed = gzipSync(data, { level: 6, mtime: 0 })
  if (compressed.byteLength >= 10 && compressed[0] === 0x1f && compressed[1] === 0x8b) {
    compressed[4] = 0
    compressed[5] = 0
    compressed[6] = 0
    compressed[7] = 0
    compressed[9] = 0xff
  }
  return compressed
}

/**
 * Compute a deterministic gzipped unified binary diff against `baseCommit` and its SHA-256 digest
 * over the normalized compressed body bytes (matching S3 `ChecksumSHA256` and `onyx-site`'s
 * `Fetcher._apply_cached_patch_sync`).
 *
 * Isolates `git diff` from user `~/.gitconfig` / `GIT_CONFIG_PARAMETERS` (`diff.noprefix`,
 * `diff.mnemonicPrefix`, `diff.external`) so `git apply` on `site-runner` always receives standard
 * `a/` `b/` unified diffs.
 */
export async function buildCodePatch(
  worktree: string,
  baseCommit: string,
  targetRef = "HEAD"
): Promise<BuiltCodePatch> {
  const diffBytes = await gitBytesAsync(
    worktree,
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.mnemonicPrefix=false",
    "-c",
    "diff.external=",
    "diff",
    "--no-ext-diff",
    "--binary",
    "--full-index",
    baseCommit,
    targetRef
  )
  const compressed = deterministicGzip(diffBytes)
  const sha256 = createHash("sha256").update(compressed).digest("hex")
  return {
    diffBytes,
    compressed,
    sha256,
    encoding: "gzip",
    empty: diffBytes.byteLength === 0,
  }
}

const DEFAULT_PUT_MAX_ATTEMPTS = 3
const DEFAULT_PUT_BASE_DELAY_MS = 250

function isRetryablePutStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

async function putCasBlobWithRetry(
  url: string,
  headers: Record<string, string>,
  body: Uint8Array,
  opts: {
    fetch?: typeof fetch
    maxAttempts?: number
    sleep?: (ms: number) => Promise<unknown>
  }
): Promise<void> {
  const putFetch = opts.fetch ?? fetch
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_PUT_MAX_ATTEMPTS)
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))

  // Pass upload headers verbatim (preserving signed `x-amz-checksum-sha256` and `content-length` /
  // `Content-Length` whenever provided by the server).
  const reqHeaders: Record<string, string> = { ...headers }

  let lastError: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let retryable = false
    try {
      const res = await putFetch(url, {
        method: "PUT",
        headers: reqHeaders,
        body: body as Uint8Array<ArrayBuffer>,
      })
      if (res.ok) return
      lastError = new Error(`CAS code patch upload failed (HTTP ${res.status})`)
      retryable = isRetryablePutStatus(res.status)
    } catch (err) {
      lastError =
        err instanceof Error ? err : new Error(`CAS code patch upload failed: ${String(err)}`)
      retryable = true
    }
    if (!retryable || attempt >= maxAttempts) throw lastError
    await sleep(DEFAULT_PUT_BASE_DELAY_MS * 2 ** (attempt - 1))
  }
}

interface UploadPatchResult {
  ok: true
  code: CodePatchRef
  uploaded: boolean
  patchSha256?: string
}

interface UploadPatchUnavailable {
  ok: false
  reason: string
}

async function uploadBuiltPatch(opts: {
  onyx: Partial<Pick<OnyxClient, "presignCasBlobs" | "commitCasBlobs">>
  repo: string
  baseCommit: string
  baseBranch?: string
  patch: BuiltCodePatch
  spaceId?: string
  job?: string
  fetch?: typeof fetch
  putMaxAttempts?: number
  sleep?: (ms: number) => Promise<unknown>
}): Promise<UploadPatchResult | UploadPatchUnavailable> {
  if (typeof opts.onyx.presignCasBlobs !== "function") {
    return { ok: false, reason: "client does not support CAS blob presign" }
  }

  const casOpts =
    opts.spaceId || opts.job
      ? {
          ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
          ...(opts.job ? { job: opts.job } : {}),
        }
      : undefined
  const patchBlob = {
    sha256: opts.patch.sha256,
    size: opts.patch.compressed.byteLength,
    kind: "patch" as const,
  }

  let presigned: Awaited<ReturnType<OnyxClient["presignCasBlobs"]>>
  try {
    presigned = casOpts
      ? await opts.onyx.presignCasBlobs([patchBlob], casOpts)
      : await opts.onyx.presignCasBlobs([patchBlob])
  } catch (err) {
    if (
      err instanceof OnyxApiError &&
      (err.status === 404 || err.status === 405 || err.status === 501)
    ) {
      return { ok: false, reason: `CAS blob presign unavailable (HTTP ${err.status})` }
    }
    throw err
  }

  if (presigned.bucket === null) {
    return { ok: false, reason: "org storage disabled" }
  }

  // Only emit `props.code` on empty diffs AFTER confirming CAS storage is available!
  if (opts.patch.empty) {
    return {
      ok: true,
      code: {
        repo: opts.repo,
        base_commit: opts.baseCommit,
        ...(opts.baseBranch ? { ref: opts.baseBranch } : {}),
      },
      uploaded: false,
    }
  }

  const item = presigned.blobs.find((b) => b.sha256 === opts.patch.sha256)
  if (!item) {
    return { ok: false, reason: "presign response missing patch entry" }
  }

  if (!item.exists) {
    if (!item.upload?.url) return { ok: false, reason: "presign response missing upload URL" }
    await putCasBlobWithRetry(item.upload.url, item.upload.headers, opts.patch.compressed, {
      fetch: opts.fetch,
      maxAttempts: opts.putMaxAttempts,
      sleep: opts.sleep,
    })
    if (typeof opts.onyx.commitCasBlobs === "function") {
      try {
        const committed = casOpts
          ? await opts.onyx.commitCasBlobs([patchBlob], casOpts)
          : await opts.onyx.commitCasBlobs([patchBlob])
        if (committed.missing.includes(opts.patch.sha256)) {
          throw new Error(
            `CAS code patch commit verification failed: blob ${opts.patch.sha256} missing in storage`
          )
        }
      } catch (err) {
        if (
          err instanceof OnyxApiError &&
          (err.status === 404 || err.status === 405 || err.status === 501)
        ) {
          // Older server lacking two-phase `/storage/blobs/commit`: PUT itself succeeded
        } else {
          throw err
        }
      }
    }
  }

  return {
    ok: true,
    code: {
      repo: opts.repo,
      base_commit: opts.baseCommit,
      patch_sha256: opts.patch.sha256,
      patch_encoding: opts.patch.encoding,
      ...(opts.baseBranch ? { ref: opts.baseBranch } : {}),
    },
    uploaded: !item.exists,
    patchSha256: opts.patch.sha256,
  }
}

/**
 * Submit a worker's changes as a content-addressed code patch (`props.code`) via two-phase
 * `POST /api/v1/storage/blobs/presign` -> S3 PUT (with retry) -> `POST /api/v1/storage/blobs/commit`,
 * skipping upload on dedup hits (`exists: true`).
 *
 * Always diffs against a verified remote-reachable ancestor commit (`remoteBaseCommit` or resolved
 * via `resolveRemoteBaseAsync`) so stacked hypotheses (`--base <local_CAS_commit>`) never emit a
 * local-only `base_commit` that causes `unknown_commit` on `site-runner`.
 *
 * Falls back cleanly to `commitAndPush` when org storage is disabled (`bucket === null`), when no
 * remote-reachable base commit exists, or when an older server returns HTTP 404/405/501.
 */
export async function submitCodePatch(opts: {
  onyx: Partial<Pick<OnyxClient, "presignCasBlobs" | "commitCasBlobs">>
  repo: string
  baseCommit: string
  /** Optional verified remote-reachable base commit (auto-resolved from `baseCommit` if omitted). */
  remoteBaseCommit?: string
  baseBranch?: string
  worktree: string
  branch: string
  message: string
  spaceId?: string
  job?: string
  fetch?: typeof fetch
  putMaxAttempts?: number
  sleep?: (ms: number) => Promise<unknown>
  pushFallback?: (worktree: string, branch: string, message: string) => Promise<string> | string
}): Promise<SubmittedCode> {
  const commit = await commitLocal(opts.worktree, opts.message)

  const fallback = async (fallbackReason: string): Promise<SubmittedCode> => {
    const pushed = await (opts.pushFallback ?? commitAndPushAsync)(
      opts.worktree,
      opts.branch,
      opts.message
    )
    return { mode: "git", commit: pushed, fallbackReason }
  }

  const remoteBase: RemoteBaseResolution = opts.remoteBaseCommit
    ? { commit: opts.remoteBaseCommit, ref: opts.baseBranch, reachable: true }
    : await resolveRemoteBaseAsync(opts.worktree, opts.baseCommit, opts.baseBranch)

  if (!remoteBase.reachable) {
    return fallback("no remote-reachable base commit for CAS patch")
  }

  const patch = await buildCodePatch(opts.worktree, remoteBase.commit, "HEAD")
  const uploaded = await uploadBuiltPatch({
    onyx: opts.onyx,
    repo: opts.repo,
    baseCommit: remoteBase.commit,
    baseBranch: remoteBase.ref ?? opts.baseBranch,
    patch,
    ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
    ...(opts.job ? { job: opts.job } : {}),
    fetch: opts.fetch,
    putMaxAttempts: opts.putMaxAttempts,
    sleep: opts.sleep,
  })
  if (!uploaded.ok) return fallback(uploaded.reason)

  return {
    mode: "cas",
    commit,
    code: uploaded.code,
    uploaded: uploaded.uploaded,
    ...(uploaded.patchSha256 ? { patchSha256: uploaded.patchSha256 } : {}),
  }
}

/**
 * Upload a CAS code patch representing a specific local commit (e.g. a prior local measurement
 * hypothesis's scorer commit) relative to a verified remote-reachable ancestor commit.
 * Returns `null` if CAS storage is unavailable.
 */
export async function submitCommitPatch(opts: {
  onyx: Partial<Pick<OnyxClient, "presignCasBlobs" | "commitCasBlobs">>
  repo: string
  remoteBaseCommit: string
  baseBranch?: string
  worktree: string
  targetCommit: string
  spaceId?: string
  job?: string
  fetch?: typeof fetch
  putMaxAttempts?: number
  sleep?: (ms: number) => Promise<unknown>
}): Promise<CodePatchRef | null> {
  const patch = await buildCodePatch(opts.worktree, opts.remoteBaseCommit, opts.targetCommit)
  const uploaded = await uploadBuiltPatch({
    onyx: opts.onyx,
    repo: opts.repo,
    baseCommit: opts.remoteBaseCommit,
    baseBranch: opts.baseBranch,
    patch,
    ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
    ...(opts.job ? { job: opts.job } : {}),
    fetch: opts.fetch,
    putMaxAttempts: opts.putMaxAttempts,
    sleep: opts.sleep,
  })
  return uploaded.ok ? uploaded.code : null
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
