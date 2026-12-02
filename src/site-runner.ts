/**
 * The site runner (the `onyx-site` program, python/site-runner), as the `onyx` command calls it.
 * The one place that does: `onyx site …` passes its arguments through, `onyx status` and `onyx
 * setup` ask what's there, and `onyx research run` brings the machine's site up. Everything a site
 * does (taking jobs, fetching commits, running them, keeping files) is the site runner's own.
 */
import { spawnSync, type SpawnSyncOptions } from "node:child_process"
import { accessSync, constants } from "node:fs"
import { delimiter, join } from "node:path"

export const SITE = "onyx-site"

/** A tool's version line, or null when it isn't on the PATH. */
export function tool(name: string, args = ["--version"]): string | null {
  try {
    const p = spawnSync(name, args, { encoding: "utf8", timeout: 15_000, env: process.env })
    return p.status === 0 ? (p.stdout.trim().split("\n")[0] ?? "") : null
  } catch {
    return null
  }
}

/** Where a program on the PATH is, or null. */
export function where(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue
    try {
      accessSync(join(dir, name), constants.X_OK)
      return join(dir, name)
    } catch {
      // not in this one
    }
  }
  return null
}

export interface SiteStatus {
  /** its service is running (false: only what its journal remembers) */
  running: boolean
  siteId: string | null
  /** the onyx-app it syncs with, and how that's going (running only) */
  server: string | null
  sync: string | null
  units: { id: string; unit_type?: string; state?: string; reason?: string }[]
}

/** This machine's site, as the site runner says; null when it has never run here. */
export function siteStatus(): SiteStatus | null {
  try {
    const p = spawnSync(SITE, ["status", "--json"], {
      encoding: "utf8",
      timeout: 15_000,
      env: process.env,
    })
    const at = p.stdout.indexOf("{")
    if (at < 0) return null
    const st = JSON.parse(p.stdout.slice(at)) as {
      running?: boolean
      site_id?: string | null
      sync?: { server: string | null; state: string }
      units?: SiteStatus["units"]
    }
    return {
      running: st.running !== false,
      siteId: st.site_id ?? null,
      server: st.sync?.server ?? null,
      sync: st.sync?.state ?? null,
      units: st.units ?? [],
    }
  } catch {
    return null
  }
}

/**
 * The site runner on this machine, installed with uv when it's missing: false when it can't be
 * (no uv). `from`: what to install it from instead of PyPI (ONYX_SITE_FROM: a version, a path).
 */
export function ensureSiteRunner(say: (line: string) => void, from = SITE): boolean {
  if (tool(SITE) !== null) return true
  if (tool("uv") === null) return false
  say(`installing ${SITE} (uv tool install ${from})`)
  const p = spawnSync("uv", ["tool", "install", "--quiet", "--force", from], {
    stdio: ["ignore", "ignore", "inherit"],
  })
  return p.status === 0 && tool(SITE) !== null
}

/**
 * Run the site runner with these arguments. What it prints names its commands as they're typed
 * (`onyx site …`); a new site enrols with `url`; and only the command that makes a personal site
 * (`up --personal`) is given the member's sign-in.
 */
export function runSiteRunner(
  args: string[],
  signIn: { url: string | null; token: string | null },
  opts: SpawnSyncOptions = {}
) {
  const personal = args[0] === "up" && args.includes("--personal")
  const { ONYX_TOKEN: _, ...env } = process.env
  return spawnSync(SITE, args, {
    ...opts,
    env: {
      ...env,
      ONYX_SITE_PROG: "onyx site",
      ...(signIn.url ? { ONYX_SITE_SERVER: signIn.url } : {}),
      ...(personal && signIn.token ? { ONYX_TOKEN: signIn.token } : {}),
    },
  })
}
