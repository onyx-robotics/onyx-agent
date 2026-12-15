/** This machine's site, as a run uses it (site.ts): brought up if it isn't running. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ensureSite, ensureSiteFor, COMPUTE, siteFolder, siteWatch } from "./site"

const env = { ...process.env }
let dir: string

/** A stand-in site runner: down until `up`, which records how it was asked; then `slots` slots. */
function fakeSite(slots: number, upExit = 0, server = "http://localhost:3000", capacity?: number) {
  const status = JSON.stringify({
    sync: { state: "ok", server },
    units: Array.from({ length: slots }, (_, i) => ({
      id: `slot-${i + 1}`,
      unit_type: COMPUTE,
      capacity,
      state: "free",
    })),
  })
  writeFileSync(
    join(dir, "bin", "onyx-site"),
    `#!/bin/sh
if [ "$1" = --version ]; then echo "onyx-site 0.0.0"; exit 0; fi
if [ "$1" = status ]; then [ -f "${dir}/up" ] || exit 1; echo '${status}'; exit 0; fi
if [ "$1" = up ]; then
  echo "$* server=$ONYX_SITE_SERVER token=$ONYX_TOKEN" > "${dir}/asked"
  [ ${upExit} = 0 ] && touch "${dir}/up"
  echo "onyx site up: said this"; exit ${upExit}
fi
`
  )
  chmodSync(join(dir, "bin", "onyx-site"), 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "onyx-site-test-"))
  mkdirSync(join(dir, "bin"))
  mkdirSync(join(dir, "state"))
  process.env.PATH = `${join(dir, "bin")}:${env.PATH}`
  process.env.ONYX_SITE_STATE_DIR = join(dir, "state")
})
afterEach(() => {
  process.env.PATH = env.PATH
  delete process.env.ONYX_SITE_STATE_DIR
})

const me = { url: "http://localhost:3000", token: "onyx_pt_me" }

test("a site that isn't running is brought up as the user's own, with their sign-in; one that is, is left alone", async () => {
  fakeSite(4)
  const said: string[] = []
  expect((await ensureSite(me, (m) => said.push(m))).slots).toBe(4)
  expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe(
    "up --personal server=http://localhost:3000 token=onyx_pt_me"
  )
  expect(said.join("\n")).toContain("onyx site up: said this")
  // running: nothing is asked of it again
  writeFileSync(join(dir, "asked"), "")
  expect((await ensureSite(me, () => {})).slots).toBe(4)
  expect(readFileSync(join(dir, "asked"), "utf8")).toBe("")
})

test("what stops a run's experiments from reaching the site is said before the run starts", async () => {
  // a site that runs no experiments on the computer itself
  fakeSite(0)
  await expect(ensureSite(me, () => {})).rejects.toThrow(/doesn't run experiments on the computer/)
  // one that didn't come up
  rmSync(join(dir, "up"), { force: true })
  fakeSite(2, 1)
  await expect(ensureSite(me, () => {})).rejects.toThrow(/didn't come up.*said this/)
  // one running for another onyx-app: never asked to come up
  fakeSite(2, 0, "https://app.onyxresearch.ai")
  writeFileSync(join(dir, "up"), "")
  writeFileSync(join(dir, "asked"), "")
  await expect(ensureSite(me, () => {})).rejects.toThrow(
    /enrolled with https:\/\/app.onyxresearch.ai.*enrollment\.json/
  )
  const legacy = join(dir, "state", "enrolment.json")
  writeFileSync(legacy, "{}")
  await expect(ensureSite(me, () => {})).rejects.toThrow(legacy)
  expect(readFileSync(join(dir, "asked"), "utf8")).toBe("")
})

test("endpoints that are all another machine's bring no site up here, and need no sign-in for one", async () => {
  let asked = 0
  const bringUp = async () => ({ id: "site", slots: ++asked })
  const noSignIn = () => {
    throw new Error("not signed in")
  }
  expect(
    await ensureSiteFor([{ site: true }, { site: true }], noSignIn, () => {}, bringUp)
  ).toBeNull()
  expect(asked).toBe(0)
  // one with a driver command runs on this machine's site
  expect(
    await ensureSiteFor(
      [{ site: true }, { site: false }],
      () => me,
      () => {},
      bringUp
    )
  ).toEqual({ id: "site", slots: 1 })
})

test("a site that stops under a run is said once, tried again at every check, and said once when it's back", async () => {
  const said: string[] = []
  let slots = 2
  let comesUp = false
  let tries = 0
  const found: number[] = []
  const watch = siteWatch({
    slots: async () => slots,
    bringUp: async (log) => {
      tries++
      log("bringing this machine's site up")
      if (!comesUp) throw new Error("it didn't come up")
      return { id: "site", slots: 3 }
    },
    log: (m) => said.push(m),
    up: (s) => found.push(s.slots),
  })
  await watch.check()
  expect(said).toEqual([])
  // down: said once, with why it couldn't be brought up, however many checks find it so
  slots = 0
  await watch.check()
  await watch.check()
  await watch.check()
  expect(tries).toBe(3)
  expect(watch.down).toBe(true)
  expect(said.filter((m) => m.includes("stopped answering"))).toHaveLength(1)
  expect(said.filter((m) => m.includes("bringing this machine's site up"))).toHaveLength(1)
  expect(said.filter((m) => m.includes("it didn't come up"))).toHaveLength(1)
  // a check brings it back: said once, and the run has its slots as they are now
  comesUp = true
  await watch.check()
  expect(watch.down).toBe(false)
  expect(said.filter((m) => m.includes("is back"))).toHaveLength(1)
  expect(found).toEqual([2, 3])
  // or it came back by itself (the user started it)
  slots = 0
  comesUp = false
  await watch.check()
  slots = 2
  await watch.check()
  expect(said.filter((m) => m.includes("stopped answering"))).toHaveLength(2)
  expect(said.filter((m) => m.includes("is back"))).toHaveLength(2)
})

test("a job's files on this machine: the folder its site says, in this machine's site's state folder", () => {
  process.env.ONYX_SITE_STATE_DIR = join(dir, "state")
  expect(siteFolder("files/j/1")).toBe(join(dir, "state", "files", "j", "1"))
  // a site from before said the machine's own folder: used as it is
  expect(siteFolder("/srv/onyx/files/j/1")).toBe("/srv/onyx/files/j/1")
})

test("a single pooled site advertises every slot to the planner", async () => {
  fakeSite(1, 0, me.url, 128)
  expect((await ensureSite(me, () => {})).slots).toBe(128)
})
