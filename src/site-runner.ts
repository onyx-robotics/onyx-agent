/**
 * The site runner (the `onyx-site` program, python/site-runner), as the `onyx` command calls it.
 * The one place that does: `onyx site …` passes its arguments through, `onyx status` and `onyx
 * setup` ask what's there, and `onyx research run` brings the machine's site up. Everything a site
 * does (taking jobs, fetching commits, running them, keeping files) is the site runner's own.
 */
import { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process"
import { accessSync, constants, existsSync } from "node:fs"
import { delimiter, join } from "node:path"

export const SITE = "onyx-site"
/** how long a question to a tool or the site runner may take (ms) */
const ASK_MS = 15_000
/** how long installing the site runner, and bringing a site up, may take (ms) */
export const INSTALL_MS = 5 * 60_000
export const UP_MS = 3 * 60_000

/** Match the runner's choice of record, including sites created before 0.1.3. */
export function enrollmentPath(dir: string): string {
  const path = join(dir, "enrollment.json")
  const legacy = join(dir, "enrolment.json")
  return !existsSync(path) && existsSync(legacy) ? legacy : path
}

/**
 * A program run without blocking the caller (a run's loops go on meanwhile), killed at `timeout`:
 * its exit status (null: it couldn't start, or was killed) and what it printed.
 */
export function runAsync(
  cmd: string,
  args: string[],
  opts: { timeout: number; env?: NodeJS.ProcessEnv; quiet?: boolean }
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    let stdout = ""
    let stderr = ""
    const p = spawn(cmd, args, {
      env: opts.env ?? process.env,
      stdio: ["ignore", opts.quiet ? "ignore" : "pipe", "pipe"],
      timeout: opts.timeout,
      killSignal: "SIGKILL",
    })
    p.stdout?.on("data", (d: Buffer) => (stdout += d.toString()))
    p.stderr?.on("data", (d: Buffer) => (stderr += d.toString()))
    p.on("error", () => done({ status: null, stdout, stderr }))
    p.on("close", (status) => done({ status, stdout, stderr }))
  })
}

/** A tool's version line, or null when it isn't on the PATH. */
export function tool(name: string, args = ["--version"]): string | null {
  try {
    const env = name === SITE ? siteRunnerEnv(args, { url: null, token: null }) : process.env
    const p = spawnSync(name, args, { encoding: "utf8", timeout: ASK_MS, env })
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
  units: { id: string; unit_type?: string; capacity?: number; state?: string; reason?: string }[]
}

/** What `onyx-site status --json` printed, read; null when it printed no status. */
function readStatus(stdout: string): SiteStatus | null {
  try {
    const at = stdout.indexOf("{")
    if (at < 0) return null
    const st = JSON.parse(stdout.slice(at)) as {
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

/** This machine's site, as the site runner says; null when it has never run here. */
export function siteStatus(): SiteStatus | null {
  try {
    const p = spawnSync(SITE, ["status", "--json"], {
      encoding: "utf8",
      timeout: ASK_MS,
      env: process.env,
    })
    return readStatus(p.stdout)
  } catch {
    return null
  }
}

/** The same, without blocking the caller: what a run's loops ask while it runs. */
export async function siteStatusAsync(): Promise<SiteStatus | null> {
  return readStatus((await runAsync(SITE, ["status", "--json"], { timeout: ASK_MS })).stdout)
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
    timeout: INSTALL_MS,
  })
  return p.status === 0 && tool(SITE) !== null
}

/** The same, without blocking the caller (a run that finds its site gone installs nothing in its way). */
export async function ensureSiteRunnerAsync(
  say: (line: string) => void,
  from = SITE
): Promise<boolean> {
  const has = async (name: string) =>
    (await runAsync(name, ["--version"], { timeout: ASK_MS })).status === 0
  if (await has(SITE)) return true
  if (!(await has("uv"))) return false
  say(`installing ${SITE} (uv tool install ${from})`)
  const p = await runAsync("uv", ["tool", "install", "--quiet", "--force", from], {
    timeout: INSTALL_MS,
    quiet: true,
  })
  for (const line of p.stderr.split("\n")) if (line.trim()) say(`  ${line}`)
  return p.status === 0 && (await has(SITE))
}

/**
 * Run the site runner with these arguments. What it prints names its commands as they're typed
 * (`onyx site …`); a new site enrolls with `url`; and only the command that makes a personal site
 * (`up --personal`) is given the member's sign-in.
 */
export function runSiteRunner(
  args: string[],
  signIn: { url: string | null; token: string | null },
  opts: SpawnSyncOptions = {}
) {
  return spawnSync(SITE, args, { ...opts, env: siteRunnerEnv(args, signIn) })
}

function siteRunnerEnv(args: string[], signIn: { url: string | null; token: string | null }) {
  const personal = args[0] === "up" && args.includes("--personal")
  const { ONYX_TOKEN: _, ...env } = process.env
  return {
    ...env,
    ONYX_SITE_PROG: "onyx site",
    ...(signIn.url ? { ONYX_SITE_SERVER: signIn.url } : {}),
    ...(personal && signIn.token ? { ONYX_TOKEN: signIn.token } : {}),
  }
}

/** The same, without blocking the caller, and stopped at `timeout`: what it printed, and its exit. */
export function runSiteRunnerAsync(
  args: string[],
  signIn: { url: string | null; token: string | null },
  timeout: number
) {
  return runAsync(SITE, args, { timeout, env: siteRunnerEnv(args, signIn) })
}
