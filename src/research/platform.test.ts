import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  cachedClient,
  cachedRunnerClient,
  client,
  REKEY_MIN_MS,
  rekeying,
  renewRunKey,
  sideClient,
  sideRun,
  WORK_SCOPE,
} from "./platform"

const realFetch = globalThis.fetch
const env = { ...process.env }
afterEach(() => {
  globalThis.fetch = realFetch
  process.env = { ...env }
})

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const refused = () =>
  json(401, { error: { code: "unauthorized", message: "invalid, expired or revoked API key" } })

/** A server: token exchanges answered with k1, k2, …; every other request by `api`. */
function server(api: (token: string, n: number) => Response) {
  const exchanges: { audience: string | null; scope: string | null }[] = []
  const calls: string[] = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/api/v1/oauth/token")) {
      const body = init.body as URLSearchParams
      exchanges.push({ audience: body.get("audience"), scope: body.get("scope") })
      return json(200, {
        access_token: `k${exchanges.length}`,
        expires_in: 14400,
        agent_id: "agent",
        per_scope_keys: true,
      })
    }
    const token = (init.headers as Record<string, string>).authorization!.replace("Bearer ", "")
    calls.push(token)
    return api(token, calls.length)
  }) as unknown as typeof fetch
  process.env.ONYX_API_URL = "http://x"
  process.env.ONYX_TOKEN = "onyx_pat_me"
  return { exchanges, calls }
}

test("a refused key is exchanged for once, however many requests were refused, and not again within the minute", async () => {
  let at = 1_000_000
  let made = 0
  const renew = rekeying(
    async () => `k${++made}`,
    () => at
  )
  // refused together: one exchange
  expect(await Promise.all([renew("k0"), renew("k0"), renew("k0")])).toEqual(["k1", "k1", "k1"])
  expect(made).toBe(1)
  // one still holding the earlier key goes on with the new one; the new one refused gets nothing
  at += REKEY_MIN_MS - 1
  expect(await renew("k0")).toBe("k1")
  expect(await renew("k1")).toBeUndefined()
  expect(made).toBe(1)
  // past the minute, one more
  at += 1
  expect(await renew("k1")).toBe("k2")
  expect(made).toBe(2)
})

test("an exchange that fails is not tried again within the minute", async () => {
  let at = 0
  let tried = 0
  const renew = rekeying(
    async () => {
      tried++
      throw new Error("not signed in")
    },
    () => at
  )
  expect(await renew("k0")).toBeUndefined()
  at += 1000
  expect(await renew("k0")).toBeUndefined()
  expect(tried).toBe(1)
})

test("rescore and sample exchange under their own names, never the run's", async () => {
  expect(sideRun("my-run", "rescore")).toBe("my-run.rescore")
  expect(sideRun("my-run", "sample")).toBe("my-run.sample")
  // a run's name is at most 100 characters on the server
  expect(sideRun("r".repeat(100), "rescore").length).toBeLessThanOrEqual(100)
  const s = server(() => json(200, { ok: true }))
  const onyx = await sideClient("my-run", "rescore")
  await onyx.me()
  expect(s.exchanges).toEqual([{ audience: "my-run.rescore", scope: WORK_SCOPE }])
  expect(s.calls).toEqual(["k1"])
})

test("a side command whose key is refused exchanges again under its own name and goes on; refused again, it stops", async () => {
  const s = server((token) => (token === "k2" ? json(200, { ok: true }) : refused()))
  const onyx = await sideClient("my-run", "sample")
  await onyx.me()
  expect(s.exchanges.map((e) => e.audience)).toEqual(["my-run.sample", "my-run.sample"])
  expect(s.calls).toEqual(["k1", "k2"])

  // a key that is refused whatever is exchanged: one more exchange, then the error, and nothing
  // more inside the minute
  const dead = server(() => refused())
  const gone = await sideClient("my-run", "sample")
  await expect(gone.me()).rejects.toMatchObject({ status: 401 })
  await expect(gone.me()).rejects.toMatchObject({ status: 401 })
  expect(dead.exchanges).toHaveLength(2)
  expect(dead.calls).toEqual(["k1", "k2", "k2"])
})

test("the run's client goes on with a key renewed in its file; only the supervisor's renews it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-run-"))
  process.env.XDG_STATE_HOME = join(dir, "state")
  const file = join(dir, "run-key.json")
  const write = (token: string) =>
    writeFileSync(file, JSON.stringify({ url: "http://x", token, expiresAt: 0, agentId: "a" }))
  write("cut")
  // an agent's command: the key was renewed by the run since it was read
  let s = server((token) => (token === "cut" ? refused() : json(200, { ok: true })))
  const tool = client(dir)
  write("fresh")
  await tool.me()
  expect(s.calls).toEqual(["cut", "fresh"])
  expect(s.exchanges).toEqual([])
  // not renewed: it has no sign-in to exchange, and the refusal is its error
  write("cut")
  s = server((token) => (token === "cut" ? refused() : json(200, { ok: true })))
  await expect(client(dir).me()).rejects.toMatchObject({ status: 401 })
  expect(s.exchanges).toEqual([])
  // the supervisor's: the run's keys renewed (its work key and its runner's), and the request
  // sent again with the one now in the file
  cachedRunnerClient(dir, "my-run") // before the exchange the runner shares the old key
  await cachedClient(dir, "my-run").me()
  // Both clients must use their newly scoped keys on the first try.
  await cachedRunnerClient(dir, "my-run").me()
  await cachedClient(dir, "my-run").me()
  expect(s.exchanges).toEqual([
    { audience: "my-run", scope: WORK_SCOPE },
    { audience: "my-run", scope: "run" },
  ])
  expect(s.calls).toEqual(["cut", "cut", "k1", "k2", "k1"])
})

test("concurrent renewRunKey calls write unique temp files atomically with zero collisions or leftover .tmp files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-key-conc-"))
  process.env.XDG_STATE_HOME = join(dir, "state")
  server(() => json(200, { ok: true }))
  await Promise.all(Array.from({ length: 10 }, () => renewRunKey(dir, "conc-run")))
  const saved = JSON.parse(readFileSync(join(dir, "run-key.json"), "utf8")) as { token: string }
  expect(saved.token).toMatch(/^k\d+$/)
  expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([])
  expect(
    readdirSync(join(dir, "state", "onyx", "runs", "conc-run")).filter((f) => f.endsWith(".tmp"))
  ).toEqual([])
})
