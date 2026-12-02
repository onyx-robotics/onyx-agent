/** This machine's site, as a run uses it (site.ts): brought up if it isn't running. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ensureSite, COMPUTE } from "./site"

const env = { ...process.env }
let dir: string

/** A stand-in site runner: down until `up`, which records how it was asked; then `slots` slots. */
function fakeSite(slots: number, upExit = 0, server = "http://localhost:3000") {
  const status = JSON.stringify({
    sync: { state: "ok", server },
    units: Array.from({ length: slots }, (_, i) => ({
      id: `slot-${i + 1}`,
      unit_type: COMPUTE,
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

test("a site that isn't running is brought up as the user's own, with their sign-in; one that is, is left alone", () => {
  fakeSite(4)
  const said: string[] = []
  expect(ensureSite(me, (m) => said.push(m)).slots).toBe(4)
  expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe(
    "up --personal server=http://localhost:3000 token=onyx_pt_me"
  )
  expect(said.join("\n")).toContain("onyx site up: said this")
  // running: nothing is asked of it again
  writeFileSync(join(dir, "asked"), "")
  expect(ensureSite(me, () => {}).slots).toBe(4)
  expect(readFileSync(join(dir, "asked"), "utf8")).toBe("")
})

test("what stops a run's experiments from reaching the site is said before the run starts", () => {
  // a site that runs no experiments on the computer itself
  fakeSite(0)
  expect(() => ensureSite(me, () => {})).toThrow(/doesn't run experiments on the computer/)
  // one that didn't come up
  rmSync(join(dir, "up"), { force: true })
  fakeSite(2, 1)
  expect(() => ensureSite(me, () => {})).toThrow(/didn't come up.*said this/)
  // one running for another onyx-app: never asked to come up
  fakeSite(2, 0, "https://app.onyxresearch.ai")
  writeFileSync(join(dir, "up"), "")
  writeFileSync(join(dir, "asked"), "")
  expect(() => ensureSite(me, () => {})).toThrow(/enrolled with https:\/\/app.onyxresearch.ai/)
  expect(readFileSync(join(dir, "asked"), "utf8")).toBe("")
})
