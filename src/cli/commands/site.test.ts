/** `onyx site`: onyx-site through the onyx command (site.ts). */
import { expect, test } from "bun:test"
import { readConfig } from "../config"
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs"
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
function fakeSite(version = "0.1.3"): string {
  const bin = mkdtempSync(join(tmpdir(), "onyx-site-bin-"))
  const file = join(bin, "onyx-site")
  writeFileSync(
    file,
    `#!/bin/sh
if [ "$1" = --version ]; then
  [ -z "$ONYX_TOKEN" ] || exit 1
  echo "onyx-site ${version}"
  exit 0
fi
echo "args: $*"
echo "prog: $ONYX_SITE_PROG"
echo "server: $ONYX_SITE_SERVER"
exit 3
`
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
  // a new site enrolls with the app this person uses
  expect(r.out).toContain("server: http://localhost:3000")
  expect(r.code).toBe(3)
})

test.each([
  ["research", ["up"], "up --personal"],
  ["all", ["up", "--shared", "--name", "Rig"], "up --name Rig"],
  ["research", ["status"], "status"],
  ["site", ["enroll", "--server", "https://example.org"], "enroll --server https://example.org"],
] as const)("site role %s forwards %s", async (role, args, forwarded) => {
  const config = join(mkdtempSync(join(tmpdir(), "onyx-cfg-")), "config.json")
  writeFileSync(config, JSON.stringify({ current: null, profiles: {}, role }))
  const r = await onyx(["site", ...args], {
    PATH: `${fakeSite()}:/usr/bin:/bin`,
    ONYX_CONFIG: config,
  })
  expect(r.out).toContain(`args: ${forwarded}\n`)
})

test("enroll works with a previous runner without rewriting other arguments", async () => {
  const env = {
    PATH: `${fakeSite("0.1.2")}:/usr/bin:/bin`,
    ONYX_CONFIG: join(mkdtempSync(join(tmpdir(), "onyx-cfg-")), "config.json"),
    ONYX_TOKEN: "personal-token",
  }
  const result = await onyx(["site", "--site", "enroll", "enroll", "--help"], env)
  expect(result.out).toContain("args: --site enroll enrol --help\n")
  const driver = await onyx(["site", "driver", "try", "enroll"], env)
  expect(driver.out).toContain("args: driver try enroll\n")
})

test("a research machine refuses a shared site before invoking the executable", async () => {
  const config = join(mkdtempSync(join(tmpdir(), "onyx-cfg-")), "config.json")
  writeFileSync(config, JSON.stringify({ current: null, profiles: {}, role: "research" }))
  const refused = await onyx(["site", "up", "--shared"], {
    PATH: `${fakeSite()}:/usr/bin:/bin`,
    ONYX_CONFIG: config,
  })
  expect(refused.code).toBe(2)
  expect(refused.err + refused.out).toContain("onyx setup --role site")
  expect(refused.out).not.toContain("args:")
})

test("without onyx-site or uv to install it with, it says how to get it", async () => {
  const config = join(mkdtempSync(join(tmpdir(), "onyx-cfg-")), "config.json")
  const empty = mkdtempSync(join(tmpdir(), "onyx-empty-"))
  const r = await onyx(["site", "up"], { PATH: empty, ONYX_CONFIG: config })
  expect(r.code).not.toBe(0)
  expect(r.err).toContain("uv tool install onyx-site")
})

test("without onyx-site, --help on any of its commands is onyx site's own, and installs nothing", async () => {
  const config = join(mkdtempSync(join(tmpdir(), "onyx-cfg-")), "config.json")
  const bin = mkdtempSync(join(tmpdir(), "onyx-uv-"))
  const called = join(bin, "called")
  writeFileSync(join(bin, "uv"), `#!/bin/sh\necho "$*" >> "${called}"\nexit 1\n`)
  chmodSync(join(bin, "uv"), 0o755)
  for (const args of [["-h"], ["up", "--help"], ["up", "-h"], ["driver", "new", "--help"]]) {
    const r = await onyx(["site", ...args], { PATH: `${bin}:/usr/bin:/bin`, ONYX_CONFIG: config })
    expect(r.code).toBe(0)
    expect(r.out).toStartWith("onyx site up ")
  }
  expect(existsSync(called)).toBe(false)
})

test("onyx setup --role site remembers it, and asks nothing of research's", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  const r = await onyx(["setup", "--role", "site"], { ONYX_CONFIG: path, PATH: "/usr/bin:/bin" })
  const body = JSON.parse(r.out) as { role: string; steps: { step: string }[] }
  expect(body.role).toBe("site")
  expect(body.steps.map((s) => s.step)).toEqual(["git", "site runner"])
  expect(readConfig(path).role).toBe("site")
  // no sign-in is asked of a site, so none missing is no failure
  expect(r.code).toBe(0)
  expect(
    (await onyx(["setup", "--role", "lab"], { ONYX_CONFIG: path, PATH: "/usr/bin:/bin" })).code
  ).toBe(2)
})

test("onyx status says what's here without changing anything", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "onyx-role-")), "config.json")
  const r = await onyx(["status"], { ONYX_CONFIG: path, PATH: "/usr/bin:/bin" })
  expect(r.code).toBe(0)
  const s = JSON.parse(r.out) as Record<string, unknown>
  expect(s.role).toBe("all")
  expect(s.signedIn).toBeNull()
  expect(s.onyxSite).toBeNull() // none on this PATH
  expect(s.site).toBeNull()
})
