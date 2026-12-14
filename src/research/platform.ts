/**
 * The platform, as the runtime uses it: the SDK with the run's key. A run's key is a run key
 * (docs/auth.md, "Run keys"): the supervisor trades the user's sign-in (`onyx login`'s, or
 * ONYX_TOKEN) for it, keeps it in the run's directory and renews it, and every agent's command
 * reads it from there. Everything the run does is by that key: its jobs are its own, taken only by
 * its own runner. ONYX_API_KEY instead uses that key as it is.
 *
 * Items the runtime makes carry a source key under `research` (`onyx.` systems are the platform's
 * own), so making one again (a restart, a retried tool call) is the same item.
 */
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { OnyxClient } from "../sdk"

import { AGENT_CLIS, type AgentModelRole } from "./agents"
import { modelFor, type ResearchConfig } from "./config"

export const SOURCE = "research"
const KEY_FILE = "run-key.json"
/** a run key works 4 hours: renewed once an hour, so a missed renewal or two costs nothing */
export const RENEW_EVERY_MS = 60 * 60_000

export interface RunKeyFile {
  url: string
  token: string
  expiresAt: number
  agentId: string
}

/** The user's sign-in: ONYX_TOKEN with ONYX_API_URL, or the CLI's current profile (`onyx login`). */
export function signIn(): { url: string; token: string } {
  const url = process.env.ONYX_API_URL
  if (process.env.ONYX_TOKEN && url) return { url, token: process.env.ONYX_TOKEN }
  const path =
    process.env.ONYX_CONFIG ??
    join(
      process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? homedir(), ".config"),
      "onyx",
      "config.json"
    )
  if (existsSync(path)) {
    const cfg = JSON.parse(readFileSync(path, "utf8")) as {
      current?: string | null
      profiles?: Record<string, { url?: string; token?: string }>
    }
    const p = cfg.current ? cfg.profiles?.[cfg.current] : undefined
    if (p?.url && p.token) return { url: url ?? p.url, token: p.token }
  }
  throw new Error("not signed in: run `onyx login` (or set ONYX_API_URL and ONYX_TOKEN)")
}

/** what the run's agents work with: everything but running a job */
export const WORK_SCOPE = "read ingest jobs"
/** what the run's runner needs, and nothing else: claiming its jobs and reporting their ends */
const RUNNER_SCOPE = "run"

/**
 * A run key for `run`, for the signed-in user (RFC 8693 token exchange); `scope`: only these
 * scopes (all a run's, when unset). `perScope`: the server keeps a run's live key per set of
 * scopes, so the run can hold two.
 */
export async function exchangeRunKey(
  run: string,
  scope?: string
): Promise<RunKeyFile & { perScope: boolean }> {
  const { url, token } = signIn()
  const res = await fetch(`${url.replace(/\/$/, "")}/api/v1/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: token,
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      audience: run,
      ...(scope ? { scope } : {}),
    }),
  })
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string
    expires_in?: number
    agent_id?: string
    per_scope_keys?: boolean
    error_description?: string
  }
  if (!res.ok || !body.access_token)
    throw new Error(`couldn't get a key for the run: ${body.error_description ?? res.status}`)
  return {
    url,
    token: body.access_token,
    expiresAt: Date.now() + (body.expires_in ?? 0) * 1000,
    agentId: body.agent_id ?? "",
    perScope: body.per_scope_keys === true,
  }
}

/**
 * The name a side command of a run exchanges under (`rescore`, `sample`): its own, never the
 * run's. The server keeps one live key per name and set of scopes, and cuts the earlier one to
 * ten minutes at each exchange: under the run's name a side command cut the key the run's agents
 * were working with (and the run's next renewal cut the command's). Its own name is its own
 * agent of the same member: it reads what the member reads, and its jobs are taken by the
 * member's personal site and by shared sites as the run's are (docs/jobs.md, "Personal runners").
 */
export const sideRun = (run: string, command: "rescore" | "sample") =>
  `${run.slice(0, 90)}.${command}`

/**
 * The SDK for a side command of a run, with a key of its own (`sideRun`), exchanged for again
 * when it's refused: a command that waits on jobs for longer than its key lasts goes on.
 */
export async function sideClient(run: string, command: "rescore" | "sample"): Promise<OnyxClient> {
  const name = sideRun(run, command)
  const key = await exchangeRunKey(name, WORK_SCOPE)
  return new OnyxClient({
    baseUrl: key.url,
    token: key.token,
    renewToken: rekeying(async () => (await exchangeRunKey(name, WORK_SCOPE)).token),
  })
}

/**
 * Where a run's runner key is kept: in the user's home folder, which the agents' sandbox hides,
 * never in the run's directory, which they read.
 */
export const runnerKeyPath = (run: string) =>
  join(
    process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? homedir(), ".local", "state"),
    "onyx",
    "runs",
    run,
    "runner-key.json"
  )

function writeKey(path: string, key: RunKeyFile) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(key), { mode: 0o600 })
  renameSync(tmp, path)
}

/**
 * The run's keys, renewed (each written whole, then renamed). Two, where the server keeps one
 * per set of scopes: the one the run's agents work with, in the run's directory, which can't
 * claim or report a job; and its runner's, which can do nothing else, kept out of their sight.
 * So nothing an agent can read reports an experiment's result. An older server replaces a run's
 * key at every exchange: there the run has one key for everything, as before.
 */
export async function renewRunKey(dir: string, run: string): Promise<RunKeyFile> {
  const p = join(dir, KEY_FILE)
  const { perScope, ...work } = await exchangeRunKey(run, WORK_SCOPE)
  if (!perScope) {
    const { perScope: _, ...all } = await exchangeRunKey(run)
    writeKey(p, all)
    rmSync(runnerKeyPath(run), { force: true })
    invalidateClientCache(dir)
    return all
  }
  const { perScope: __, ...runner } = await exchangeRunKey(run, RUNNER_SCOPE)
  writeKey(runnerKeyPath(run), runner)
  writeKey(p, work)
  invalidateClientCache(dir)
  return work
}

/** a refused key is exchanged for again at most this often, however many requests are refused */
export const REKEY_MIN_MS = 60_000

/**
 * What a client does when its key is refused (the SDK's `renewToken`): `exchange` for a new one,
 * once for all the requests refused together, and not again within REKEY_MIN_MS, so a key that
 * keeps being refused (a sign-in revoked, a member blocked) costs one exchange a minute and never
 * a loop. A request refused inside that minute goes on with the last key made, if it isn't the
 * one it was refused with.
 */
export function rekeying(
  exchange: () => Promise<string>,
  now: () => number = Date.now
): (refused: string) => Promise<string | undefined> {
  let last: number | null = null
  let latest: string | undefined
  let going: Promise<string | undefined> | null = null
  return async (refused) => {
    if (!going) {
      if (last !== null && now() - last < REKEY_MIN_MS)
        return latest !== refused ? latest : undefined
      last = now()
      going = exchange()
        .then(
          (token) => (latest = token),
          () => undefined
        )
        .finally(() => (going = null))
    }
    const token = await going
    return token !== refused ? token : undefined
  }
}

const tokenIn = (path: string) =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RunKeyFile).token : undefined

/** one per run directory: the supervisor makes a client per call, and they share the limit */
const renewals = new Map<string, (refused: string) => Promise<string | undefined>>()

/**
 * What a client of the run does when the key it read is refused: the key in `path` now, when the
 * run has renewed it since; else, where this process may renew the run's keys (`run`: the
 * supervisor), a renewal, no more often than `rekeying` allows. An agent's command (no `run`)
 * only reads: the sign-in isn't its to exchange.
 */
function healed(path: string, dir: string, run?: string) {
  return async (refused: string): Promise<string | undefined> => {
    const there = tokenIn(path)
    if (there && there !== refused) return there
    if (!run) return undefined
    let renew = renewals.get(dir)
    if (!renew) {
      renew = rekeying(async () => (await renewRunKey(dir, run)).token)
      renewals.set(dir, renew)
    }
    // the renewal wrote both of the run's keys: this client's is the one in its file
    if (!(await renew(refused))) return undefined
    const now = tokenIn(path)
    return now !== refused ? now : undefined
  }
}

const workClientCache = new Map<string, OnyxClient>()
const runnerClientCache = new Map<string, OnyxClient>()

/** Drop cached SDK instances for a run directory (called automatically after `renewRunKey`). */
export function invalidateClientCache(dir?: string) {
  if (!dir) {
    workClientCache.clear()
    runnerClientCache.clear()
    return
  }
  for (const key of workClientCache.keys())
    if (key.startsWith(`${dir}\0`)) workClientCache.delete(key)
  for (const key of runnerClientCache.keys())
    if (key.startsWith(`${dir}\0`)) runnerClientCache.delete(key)
}

/**
 * Pooled `OnyxClient` for long-lived processes (the supervisor): reads the
 * run key once instead of re-reading `run-key.json` on every request, and automatically picks up
 * renewed keys on 401 via `healed()` or when `invalidateClientCache` is called.
 */
export function cachedClient(dir = process.env.ONYX_RESEARCH_RUN, run?: string): OnyxClient {
  const cacheKey = `${dir ?? ""}\0${run ?? ""}`
  const existing = workClientCache.get(cacheKey)
  if (existing) return existing
  const created = client(dir, run)
  workClientCache.set(cacheKey, created)
  return created
}

/** Pooled runner `OnyxClient` for the supervisor. */
export function cachedRunnerClient(dir: string, run: string): OnyxClient {
  const cacheKey = `${dir}\0${run}`
  const existing = runnerClientCache.get(cacheKey)
  if (existing) return existing
  const created = runnerClient(dir, run)
  runnerClientCache.set(cacheKey, created)
  return created
}

/** The SDK as the run's runner: its runner key; with none (an older server), the run's one key. */
export function runnerClient(dir: string, run: string): OnyxClient {
  const p = runnerKeyPath(run)
  if (!existsSync(p)) return client(dir, run)
  const key = JSON.parse(readFileSync(p, "utf8")) as RunKeyFile
  return new OnyxClient({ baseUrl: key.url, token: key.token, renewToken: healed(p, dir, run) })
}

/**
 * The SDK as the run: its current key (ONYX_RESEARCH_RUN's, or `dir`'s), else ONYX_API_KEY. Read
 * when called, so a command after a renewal has the new key. A key that's refused (cut short by
 * another exchange, or run out) is read again, and with `run` (the supervisor's) renewed: the
 * request goes on with the new one.
 */
export function client(dir = process.env.ONYX_RESEARCH_RUN, run?: string): OnyxClient {
  const p = dir ? join(dir, KEY_FILE) : null
  if (p && dir && existsSync(p)) {
    const key = JSON.parse(readFileSync(p, "utf8")) as RunKeyFile
    return new OnyxClient({ baseUrl: key.url, token: key.token, renewToken: healed(p, dir, run) })
  }
  const baseUrl = process.env.ONYX_API_URL
  const token = process.env.ONYX_API_KEY
  if (!baseUrl || !token)
    throw new Error("no key for this run: start it with `onyx research run` (or set ONYX_API_KEY)")
  return new OnyxClient({ baseUrl, token })
}

/** An item by its source key: made if it isn't there, its id either way. */
export async function upsert(
  onyx: OnyxClient,
  key: string,
  item: {
    type: string
    name: string
    summary?: string
    status?: string
    props?: Record<string, unknown>
    createdBy?: string
  }
): Promise<string> {
  const source = { system: SOURCE, key }
  // one that's there is left as it is: writing it again would change it, and an agent's item can
  // only be changed by an admin or that agent, never the run's key (a setup run again was refused)
  const there = await onyx.resolve(source).catch(() => null)
  if (there) return there.id
  await onyx.ingest({ items: [{ source, ...item }] })
  const found = await onyx.resolve(source)
  return found.id
}

export type AgentRole = "orchestrator" | "base" | "var_op" | "worker"

/** An agent of the run, as an ai_agent the graph can name as an author. */
export function agentItem(
  run: string,
  name: string,
  role: AgentRole,
  cfg: Pick<ResearchConfig, "agent" | "models">,
  modelRole: AgentModelRole
) {
  return {
    type: "ai_agent",
    name: `${run} · ${name}`,
    props: {
      agent_role: role,
      // unset: the CLI's own default, which it doesn't say up front
      model: modelFor(cfg, modelRole) ?? `${cfg.agent} default`,
      provider: AGENT_CLIS[cfg.agent]?.provider ?? cfg.agent,
    },
  }
}
