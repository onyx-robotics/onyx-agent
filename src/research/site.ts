/**
 * This machine's site, as a run uses it. A machine is one site (the site runner, `onyx site`): it
 * offers compute (the computer itself), which runs a few experiments at a time, each the way the
 * experiment's own commit says (the endpoint's `driver` in its onyx/research.json). So a run doesn't configure the site and nothing
 * here runs an experiment: they're queued in the app, and the site takes them off the queue
 * itself. A personal site (the user's own, made with their sign-in) takes only the experiments
 * of that user's runs.
 *
 * `onyx research run` brings the site up if it isn't (`onyx site up --personal`: what's missing of
 * the site runner, the site file, the site in the app, its service), and leaves it running: it is
 * the machine's, not the run's.
 *
 * Its state is in the user's home folder, which the agents' sandbox hides: an experiment's files
 * reach them as a copy in the run's folder.
 */
import { homedir } from "node:os"
import { join } from "node:path"

import { ensureSiteRunner, runSiteRunner, siteStatus, type SiteStatus } from "../site-runner"

/** what a site's compute is in the app: experiments for a `driver` endpoint are queued on it */
export const COMPUTE = "onyx.compute"
export const SITE_MISSING =
  "this run's experiments run on this machine's site, and the site runner isn't installed, with no uv to install it: install uv (https://docs.astral.sh/uv/), then onyx site up"

/** Where this machine's site keeps its state, to say in a message: the site runner's default. */
const siteStateDir = () =>
  process.env.ONYX_SITE_STATE_DIR ??
  join(
    process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? homedir(), ".local", "state"),
    "onyx-site"
  )

const slotsOf = (st: SiteStatus | null) =>
  st?.running && st.sync === "ok" ? st.units.filter((u) => u.unit_type === COMPUTE).length : 0

const same = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "")

/**
 * This machine's site, up and running experiments: which site it is, and how many at a time. Brought up if it isn't running
 * (as the user's own site, with their sign-in, if the machine isn't a site yet). Throws with what
 * to do when it can't be: no site runner and no uv, a site that belongs to another onyx-app, one
 * that runs no experiments on the computer.
 */
export function ensureSite(
  signIn: { url: string; token: string },
  log: (m: string) => void
): { id: string | null; slots: number } {
  const check = (st: SiteStatus | null) => {
    if (st?.server && !same(st.server, signIn.url))
      throw new Error(
        `this machine's site is enrolled with ${st.server}, and this run is on ${signIn.url}: its experiments would never reach it. Run on that app, or move the site (onyx site down, then remove ${join(siteStateDir(), "enrolment.json")})`
      )
    return slotsOf(st)
  }
  let st = siteStatus()
  let slots = check(st)
  if (slots) return { id: st?.siteId ?? null, slots }
  log("bringing this machine's site up (onyx site up --personal)")
  if (!ensureSiteRunner(log, process.env.ONYX_SITE_FROM)) throw new Error(SITE_MISSING)
  const p = runSiteRunner(["up", "--personal"], signIn, { encoding: "utf8" })
  const said = `${p.stdout ?? ""}${p.stderr ?? ""}`.trim()
  for (const line of said.split("\n")) if (line.trim()) log(`  ${line}`)
  if (p.status !== 0)
    throw new Error(
      `this machine's site didn't come up (onyx site up --personal): ${said.split("\n").pop()}`
    )
  st = siteStatus()
  slots = check(st)
  if (!slots)
    throw new Error(
      "this machine's site doesn't run experiments on the computer itself: set slots under [site] in its site file (how many at a time; onyx site status says where the file is). The running site takes the change up by itself: then start the run again"
    )
  return { id: st?.siteId ?? null, slots }
}
