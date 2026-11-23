import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { changedPaths, ensureClone, git, measurementOf, resolveCommit } from "./git"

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
