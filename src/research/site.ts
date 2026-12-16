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
import { isAbsolute, join } from "node:path"

import {
  enrollmentPath,
  ensureSiteRunnerAsync,
  runSiteRunnerAsync,
  siteStatusAsync,
  type SiteStatus,
  UP_MS,
} from "../site-runner"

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

/**
 * Where a job's files are on this machine, from the folder its site says holds them (`dir`, under
 * the site's state folder: `files/<job>/<attempt>`): in this machine's site's state folder. A site
 * from before said the machine's own folder, which is used as it is.
 */
export const siteFolder = (dir: string) => (isAbsolute(dir) ? dir : join(siteStateDir(), dir))

const slotsOf = (st: SiteStatus | null) =>
  st?.running && st.sync === "ok"
    ? st.units.reduce((n, u) => {
        const cap = u.capacity ?? 1
        return n + (u.unit_type === COMPUTE && Number.isSafeInteger(cap) && cap > 0 ? cap : 0)
      }, 0)
    : 0

const same = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "")

/**
 * This machine's site, up and running experiments: which site it is, and how many at a time. Brought up if it isn't running
 * (as the user's own site, with their sign-in, if the machine isn't a site yet). Throws with what
 * to do when it can't be: no site runner and no uv, a site that belongs to another onyx-app, one
 * that runs no experiments on the computer. It never blocks the caller (a run's loops go on while
 * it asks, installs and starts), and each program it runs has a time limit.
 */
export async function ensureSite(
  signIn: { url: string; token: string },
  log: (m: string) => void
): Promise<{ id: string | null; slots: number }> {
  const check = (st: SiteStatus | null) => {
    if (st?.server && !same(st.server, signIn.url))
      throw new Error(
        `this machine's site is enrolled with ${st.server}, and this run is on ${signIn.url}: its experiments would never reach it. Run on that app, or move the site (onyx site down, then remove ${enrollmentPath(siteStateDir())})`
      )
    return slotsOf(st)
  }
  let st = await siteStatusAsync()
  let slots = check(st)
  if (slots) return { id: st?.siteId ?? null, slots }
  log("bringing this machine's site up (onyx site up --personal)")
  if (!(await ensureSiteRunnerAsync(log, process.env.ONYX_SITE_FROM))) throw new Error(SITE_MISSING)
  const p = await runSiteRunnerAsync(["up", "--personal"], signIn, UP_MS)
  const said = `${p.stdout}${p.stderr}`.trim()
  for (const line of said.split("\n")) if (line.trim()) log(`  ${line}`)
  if (p.status !== 0)
    throw new Error(
      `this machine's site didn't come up (onyx site up --personal): ${said.split("\n").pop() || "it didn't answer in time"}`
    )
  st = await siteStatusAsync()
  slots = check(st)
  if (!slots)
    throw new Error(
      "this machine's site doesn't run experiments on the computer itself: set slots under [site] in its site file (how many at a time; onyx site status says where the file is). The running site takes the change up by itself: then start the run again"
    )
  return { id: st?.siteId ?? null, slots }
}

/** Whether any of these endpoints runs on this machine's own site (a `driver` command), not another machine's. */
export const needsOwnSite = (endpoints: { site: boolean; scorer?: string }[]) =>
  // one that's scored too: its scoring is a job on compute (stages.ts)
  endpoints.some((e) => !e.site || (e.scorer ?? "").trim() !== "")

/**
 * This machine's site for these endpoints, brought up if it isn't running; null, with nothing
 * asked or started (not even the sign-in), when they're all another machine's.
 */
export async function ensureSiteFor(
  endpoints: { site: boolean; scorer?: string }[],
  signIn: () => { url: string; token: string },
  log: (m: string) => void,
  bringUp: typeof ensureSite = ensureSite
): Promise<{ id: string | null; slots: number } | null> {
  return needsOwnSite(endpoints) ? bringUp(signIn(), log) : null
}

/** how many experiments this machine's site runs at a time now; 0 when it isn't answering */
export const siteSlotsNow = async () => slotsOf(await siteStatusAsync())

/**
 * A run's watch on its machine's site: `check`, called every minute or two, asks how it is (a
 * status read, nothing installed). When it stops answering that's said once, and it's brought up
 * again (`bringUp`: ensureSite), tried at every check until it's back, which is said once too. A
 * reason it can't be brought up is said when it changes, not at every check.
 */
export function siteWatch(deps: {
  slots: () => Promise<number>
  /** `log`: what it says of its steps, which a later try of the same outage doesn't repeat */
  bringUp: (log: (m: string) => void) => Promise<{ id: string | null; slots: number }>
  log: (m: string) => void
  /** told the site as it is whenever it's found (or brought) up */
  up?: (site: { id: string | null; slots: number } | { slots: number }) => void
}) {
  let down = false
  let said = ""
  return {
    get down() {
      return down
    },
    async check() {
      const slots = await deps.slots().catch(() => 0)
      if (slots) {
        if (down) deps.log("this machine's site is back: its experiments run again")
        down = false
        said = ""
        deps.up?.({ slots })
        return
      }
      const first = !down
      if (first)
        deps.log(
          "this machine's site has stopped answering: the run's experiments wait in the queue until it's back (onyx site status); trying to bring it up"
        )
      down = true
      try {
        const site = await deps.bringUp(first ? deps.log : () => {})
        down = false
        said = ""
        deps.up?.(site)
        deps.log("this machine's site is back: its experiments run again")
      } catch (e) {
        const why = (e as Error).message
        if (why !== said) deps.log(`this machine's site: ${why}`)
        said = why
      }
    },
  }
}
