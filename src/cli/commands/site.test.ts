/** `onyx site`: onyx-site through the onyx command (site.ts). */
import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "../../..")
const MAIN = [process.execPath, "--no-env-file", join(ROOT, "src/cli/main.ts")]
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("ONYX_"))
)

async function onyx(args: string[], env: Record<string, string>) {
  const p = Bun.spawn([...MAIN, ...args], {
    cwd: tmpdir(),
    env: { ...clean, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { code: await p.exited, out, err }
}

/** A folder with an onyx-site that says what it was given. */
function fakeSite(): string {
  const bin = mkdtempSync(join(tmpdir(), "onyx-site-bin-"))
  const file = join(bin, "onyx-site")
  writeFileSync(
    file,
    '#!/bin/sh\n[ "$1" = --version ] && { echo "onyx-site 0"; exit 0; }\necho "args: $*"\necho "prog: $ONYX_SITE_PROG"\necho "server: $ONYX_SITE_SERVER"\nexit 3\n'
  )
  chmodSync(file, 0o755)
  return bin
}

test("every argument goes to onyx-site, its flags too, with the name it's called by and its exit code", async () => {
  const config = join(mkdtempSync(join(tmpdir(), "onyx-cfg-")), "config.json")
  writeFileSync(config, JSON.stringify({ current: null, profiles: {}, role: "site" }))
  const r = await onyx(["site", "up", "--name", "Bench", "--json"], {
    PATH: `${fakeSite()}:/usr/bin:/bin`,
    ONYX_CONFIG: config,
    ONYX_URL: "http://localhost:3000",
  })
  expect(r.out).toContain("args: up --name Bench --json")
  expect(r.out).toContain("prog: onyx site")
  // a new site enrols with the app this person uses
  expect(r.out).toContain("server: http://localhost:3000")
  expect(r.code).toBe(3)
})

test("on a machine that isn't a site for others, up makes the user's own site, with the sign-in they have", async () => {
  const config = join(mkdtempSync(join(tmpdir(), "onyx-cfg-")), "config.json")
  const env = { PATH: `${fakeSite()}:/usr/bin:/bin`, ONYX_CONFIG: config }
  expect((await onyx(["site", "up"], env)).out).toContain("args: up --personal")
  // unless it's asked to be one for others: an admin approves that
  const shared = (await onyx(["site", "up", "--shared", "--name", "Rig"], env)).out
  expect(shared).toContain("args: up --name Rig\n")
  // other commands go as they are
  expect((await onyx(["site", "status"], env)).out).toContain("args: status\n")
})

test("without onyx-site or uv to install it with, it says how to get it", async () => {
  const config = join(mkdtempSync(join(tmpdir(), "onyx-cfg-")), "config.json")
  const empty = mkdtempSync(join(tmpdir(), "onyx-empty-"))
  const r = await onyx(["site", "up"], { PATH: empty, ONYX_CONFIG: config })
  expect(r.code).not.toBe(0)
  expect(r.err).toContain("uv tool install onyx-site")
})
