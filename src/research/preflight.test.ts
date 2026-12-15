import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AGENT_CLIS } from "./agents"
import { AGENTS } from "./agent-check"
import { problems, type Exec } from "./preflight"

const cfg = { remote: "git@example.com:you/project.git", baseBranch: "main", agent: "claude" }
const SIGNED_IN = { "claude auth": { status: 0, stdout: '{"loggedIn": true}' } }

/** A machine whose commands answer from this table (by "cmd arg"), anything else exit 0. */
function machine(answers: Record<string, { status: number | null; stdout?: string }>): Exec {
  return (cmd, args) => {
    const key = Object.keys(answers).find((k) => `${cmd} ${args.join(" ")}`.startsWith(k))
    const a = key ? answers[key]! : { status: 0 }
    return { status: a.status, stdout: a.stdout ?? "" }
  }
}

describe("research preflight", () => {
  test("it knows how to check exactly the agents a run's agents can be", () => {
    expect(Object.keys(AGENTS).sort()).toEqual(Object.keys(AGENT_CLIS).sort())
  })

  test("a ready machine has no problems", () => {
    expect(problems(cfg, machine(SIGNED_IN), {})).toEqual([])
  })

  test("every problem at once, each with its fix", () => {
    const p = problems(cfg, machine({ git: { status: null }, claude: { status: null } }), {})
    expect(p).toHaveLength(2)
    expect(p[0]).toContain("git isn't installed")
    expect(p[1]).toContain("Claude Code isn't installed")
  })

  for (const [agent, a] of Object.entries(AGENTS))
    test(`${agent}: missing, then installed`, () => {
      const missing = problems({ ...cfg, agent }, machine({ [agent]: { status: null } }), {})
      expect(missing).toEqual([expect.stringContaining(`${a.name} isn't installed`)])
      expect(missing[0]).toContain(a.install)
      expect(problems({ ...cfg, agent }, machine(SIGNED_IN), {})).toEqual([])
    })

  test("a signed-out agent stops it; an API key, or no clear answer, doesn't", () => {
    const claudeOut = machine({ "claude auth": { status: 1, stdout: '{"loggedIn": false}' } })
    expect(problems(cfg, claudeOut, {})).toEqual([
      "Claude Code isn't signed in: run claude auth login",
    ])
    expect(problems(cfg, claudeOut, { ANTHROPIC_API_KEY: "k" })).toEqual([])
    const old = machine({ "claude auth": { status: 1, stdout: "unknown command" } })
    expect(problems(cfg, old, {})).toEqual([])

    const codexOut = machine({ "codex login": { status: 1, stdout: "Not logged in" } })
    expect(problems({ ...cfg, agent: "codex" }, codexOut, {})).toEqual([
      "Codex CLI isn't signed in: run codex login",
    ])
    expect(problems({ ...cfg, agent: "codex" }, codexOut, { CODEX_API_KEY: "k" })).toEqual([])
    const odd = machine({ "codex login": { status: 2, stdout: "unrecognized subcommand" } })
    expect(problems({ ...cfg, agent: "codex" }, odd, {})).toEqual([])
  })

  test("an agent it has no entry for is still checked for", () => {
    expect(problems({ ...cfg, agent: "amp" }, machine({ amp: { status: null } }), {})[0]).toContain(
      "amp isn't installed"
    )
  })

  test("the remote must have baseBranch, and be readable", () => {
    const missing = problems(cfg, machine({ ...SIGNED_IN, "git ls-remote": { status: 2 } }), {})
    expect(missing[0]).toContain("has no branch main")
    const unreachable = problems(
      cfg,
      machine({ ...SIGNED_IN, "git ls-remote": { status: 128 } }),
      {}
    )
    expect(unreachable[0]).toContain("can't read")
  })

  test("against a real repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "onyx-preflight-"))
    const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" })
    g("init", "-q", "-b", "main")
    g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
    const real: Exec = (cmd, args) =>
      cmd === "git"
        ? (({ status, stdout }) => ({ status, stdout }))(spawnSync(cmd, args, { encoding: "utf8" }))
        : { status: 0, stdout: '{"loggedIn": true}' }
    expect(problems({ ...cfg, remote: dir }, real, {})).toEqual([])
    expect(problems({ ...cfg, remote: dir, baseBranch: "dev" }, real, {})[0]).toContain(
      "has no branch dev"
    )
  })

  test("a remote that can be read but not pushed to stops it, and nothing is left there", () => {
    const dir = mkdtempSync(join(tmpdir(), "onyx-preflight-push-"))
    const repo = join(dir, "project.git")
    const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" })
    g("init", "-q", "-b", "main", "src")
    const src = ["-C", "src", "-c", "user.name=t", "-c", "user.email=t@t"]
    g(...src, "commit", "-q", "--allow-empty", "-m", "x")
    g("clone", "-q", "--bare", "src", repo)
    // ssh with a deploy key: read-only, then one that can write
    const ssh = (write: boolean) => {
      const path = join(dir, write ? "ssh-write" : "ssh-read")
      const deny = `case "$*" in *receive-pack*) echo "ERROR: The key you are authenticating with has been marked as read only." >&2; exit 1;; esac\n`
      writeFileSync(path, `#!/bin/sh\n${write ? "" : deny}for last; do :; done\neval "$last"\n`, {
        mode: 0o755,
      })
      return path
    }
    const real =
      (write: boolean): Exec =>
      (cmd, args) => {
        if (cmd !== "git") return { status: 0, stdout: '{"loggedIn": true}' }
        const p = spawnSync(cmd, args, {
          encoding: "utf8",
          env: { ...process.env, GIT_SSH_COMMAND: ssh(write), GIT_SSH_VARIANT: "simple" },
        })
        return { status: p.status, stdout: p.stdout + p.stderr }
      }
    const remote = `git@example.invalid:${repo}`
    const refused = problems({ ...cfg, remote }, real(false), {})
    expect(refused).toHaveLength(1)
    expect(refused[0]).toContain("can't push to")
    expect(refused[0]).toContain("marked as read only")
    expect(problems({ ...cfg, remote }, real(true), {})).toEqual([])
    expect(spawnSync("git", ["-C", repo, "branch", "--list"], { encoding: "utf8" }).stdout).toBe(
      "* main\n"
    )
  })

  test("the push check goes by the user's git config for that remote, and the remote's hash format", () => {
    const dir = mkdtempSync(join(tmpdir(), "onyx-preflight-config-"))
    const write = (name: string, text: string) => {
      writeFileSync(join(dir, name), text, { mode: 0o755 })
      return join(dir, name)
    }
    // one key for this organization's remotes, and another, read-only, for the rest
    const run = `for last; do :; done\neval "$last"\n`
    const readOnly = write(
      "ssh-other",
      `#!/bin/sh\ncase "$*" in *receive-pack*) echo "read only" >&2; exit 1;; esac\n${run}`
    )
    const own = write("ssh-own", `#!/bin/sh\n${run}`)
    const include = write("own.gitconfig", `[core]\n\tsshCommand = ${own}\n`)
    const config = write(
      "gitconfig",
      `[core]\n\tsshCommand = ${readOnly}\n[ssh]\n\tvariant = simple\n[includeIf "hasconfig:remote.*.url:git@own.invalid:*/**"]\n\tpath = ${include}\n`
    )
    const real: Exec = (cmd, args, env) => {
      if (cmd !== "git") return { status: 0, stdout: '{"loggedIn": true}' }
      const p = spawnSync(cmd, args, {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, ...env, GIT_CONFIG_GLOBAL: config },
      })
      return { status: p.status, stdout: p.stdout + p.stderr }
    }
    for (const format of ["sha1", "sha256"]) {
      const repo = join(dir, `${format}.git`)
      const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" })
      g("init", "-q", "-b", "main", `--object-format=${format}`, format)
      const id = ["-c", "user.name=t", "-c", "user.email=t@t"]
      g("-C", format, ...id, "commit", "-q", "--allow-empty", "-m", "x")
      g("clone", "-q", "--bare", format, repo)
      expect(problems({ ...cfg, remote: `git@own.invalid:${repo}` }, real, {})).toEqual([])
      expect(problems({ ...cfg, remote: `git@other.invalid:${repo}` }, real, {})).toEqual([
        expect.stringContaining("read only"),
      ])
    }
  })

  test("a token in the remote's URL isn't shown", () => {
    const remote = "https://me:s3cret@example.com/you/project.git"
    for (const status of [2, 128]) {
      const p = problems({ ...cfg, remote }, machine({ ...SIGNED_IN, "git ls-remote": { status } }))
      expect(p[0]).toContain("https://example.com/you/project.git")
      expect(p.join()).not.toContain("s3cret")
    }
  })
})
