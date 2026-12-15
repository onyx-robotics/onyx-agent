import { expect, test } from "bun:test"

import {
  JOB_BATCH_MAX,
  OnyxApiError,
  OnyxClient,
  OnyxNetworkError,
  parseRetryAfterMs,
  recordFiles,
  RETRY_AFTER_MAX_MS,
  uuidv7,
} from "./index"

function fakeFetch(responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = []
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const next = responses.shift()
    if (!next) throw new Error("no more responses")
    if (next instanceof Error) throw next
    return next
  }) as unknown as typeof fetch
  return { impl, calls }
}

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
const fail = (status: number, body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers })
const result = {
  ids: {},
  items: { created: 1, updated: 0, unchanged: 0 },
  edges: { created: 0, unchanged: 0, closed: 0 },
  metrics: 0,
  refs: 0,
  txid: "1",
}

test("uuidv7 ids are version 7 and time-ordered", () => {
  const ids = Array.from({ length: 1000 }, () => uuidv7())
  expect(ids.every((id) => id[14] === "7")).toBe(true)
  expect([...ids].sort()).toEqual(ids)
})

test("ingest mints ids for items without one, and sends the bearer key", async () => {
  const f = fakeFetch([ok(result)])
  const c = new OnyxClient({ baseUrl: "http://x/", apiKey: "onyx_sk_k", fetch: f.impl })
  await c.ingest({
    items: [
      { type: "experiment", name: "a" },
      { type: "experiment", name: "b", source: { system: "s", key: "k" } },
    ],
  })
  const sent = JSON.parse(f.calls[0]!.init.body as string)
  expect(sent.items[0].id).toMatch(/^[0-9a-f-]{36}$/)
  expect(sent.items[1].id).toBeUndefined()
  expect(f.calls[0]!.url).toBe("http://x/api/v1/ingest")
  expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBe(
    "Bearer onyx_sk_k"
  )
})

test("retries network errors, 429, 503 and retryable conflicts: the same request, one key", async () => {
  const f = fakeFetch([
    new TypeError("fetch failed"),
    fail(503, { error: { message: "unavailable" } }),
    fail(429, { error: { message: "slow down" } }, { "retry-after": "3" }),
    fail(409, {
      error: { message: "concurrent update, retry", code: "conflict", retryable: true },
    }),
    ok(result),
  ])
  const slept: number[] = []
  const sleep = async (ms: number) => void slept.push(ms)
  const c = new OnyxClient({
    baseUrl: "http://x",
    apiKey: "k",
    fetch: f.impl,
    maxRetries: 5,
    sleep,
  })
  const r = await c.ingest({ items: [{ type: "experiment", name: "a" }] })
  expect(r.items.created).toBe(1)
  // the same minted id every time, under the same Idempotency-Key: the server applies it once
  expect(new Set(f.calls.map((x) => x.init.body)).size).toBe(1)
  const keys = f.calls.map((x) => (x.init.headers as Record<string, string>)["idempotency-key"])
  expect(keys).toHaveLength(5)
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/)
  expect(new Set(keys).size).toBe(1)
  // a backoff before each retry, and a 429's Retry-After waited out
  expect(slept).toHaveLength(4)
  expect(slept[2]).toBe(3000)
})

test("does not retry validation errors or semantic conflicts", async () => {
  const f = fakeFetch([
    fail(400, {
      error: {
        message: "invalid ingest batch",
        code: "validation_failed",
        issues: [{ path: "items.0.type", message: "unknown type" }],
      },
    }),
  ])
  const c = new OnyxClient({ baseUrl: "http://x", apiKey: "k", fetch: f.impl })
  const err = await c.ingest({ items: [{ type: "nope", name: "a" }] }).catch((e) => e)
  expect(err).toBeInstanceOf(OnyxApiError)
  expect(err.issues[0].path).toBe("items.0.type")
  expect(f.calls.length).toBe(1)
  const g = fakeFetch([fail(409, { error: { message: "cycle", code: "conflict" } })])
  const c2 = new OnyxClient({ baseUrl: "http://x", apiKey: "k", fetch: g.impl })
  await expect(c2.link({ rel: "part_of", src: uuidv7(), dst: uuidv7() })).rejects.toThrow("cycle")
  expect(g.calls.length).toBe(1)
})

test("a timeout says the server didn't answer, not that it couldn't be reached (#234)", async () => {
  const timeout = () => new DOMException("The operation timed out.", "TimeoutError")
  const f = fakeFetch([timeout(), timeout()])
  const c = new OnyxClient({
    baseUrl: "http://localhost:3000",
    apiKey: "k",
    fetch: f.impl,
    maxRetries: 1,
    sleep: async () => {},
  })
  const err = await c.related({ q: "x" }).catch((e) => e)
  expect(err).toBeInstanceOf(OnyxNetworkError)
  expect(err.timedOut).toBe(true)
  expect(err.message).toBe(
    "http://localhost:3000 didn't answer in 30 s (timed out: slow or stuck, not refused)"
  )
  // a connection that failed is still "couldn't reach"
  const g = fakeFetch([new TypeError("fetch failed")])
  const c2 = new OnyxClient({
    baseUrl: "http://localhost:3000",
    apiKey: "k",
    fetch: g.impl,
    maxRetries: 0,
  })
  const err2 = await c2.related({ q: "x" }).catch((e) => e)
  expect(err2.timedOut).toBe(false)
  expect(err2.message).toBe("couldn't reach http://localhost:3000: fetch failed")
})

test("a 503 naming the embed function reaches the caller as it is", async () => {
  const body = {
    error: {
      code: "unavailable",
      message:
        "the embed function at http://127.0.0.1:54321/functions/v1/embed didn't answer in 10 s",
      retryable: true,
    },
  }
  const f = fakeFetch([fail(503, body), fail(503, body)])
  const c = new OnyxClient({
    baseUrl: "http://x",
    apiKey: "k",
    fetch: f.impl,
    maxRetries: 1,
    sleep: async () => {},
  })
  const err = await c.related({ q: "x" }).catch((e) => e)
  expect(err).toBeInstanceOf(OnyxApiError)
  expect(err.status).toBe(503)
  expect(err.message).toContain("the embed function")
})

test("a batch that fits is one request (one transaction)", async () => {
  const f = fakeFetch([ok(result)])
  const c = new OnyxClient({ baseUrl: "http://x", apiKey: "k", fetch: f.impl })
  const b = c.batch()
  b.item({ ref: "a", type: "t", name: "a" })
  b.item({ ref: "b", type: "t", name: "b" })
  b.edge({ rel: "r", src: "a", dst: "b" })
  await b.flush()
  expect(f.calls.length).toBe(1)
  const body = JSON.parse(f.calls[0]!.init.body as string)
  expect(body.items).toHaveLength(2)
  // refs are rewritten to the items' ids, so they'd also work in a later flush
  expect(body.edges[0]).toEqual({
    rel: "r",
    src: { id: body.items[0].id },
    dst: { id: body.items[1].id },
  })
})

test("a split batch names source-keyed items by their key, which the server resolves", async () => {
  const f = fakeFetch([ok(result), ok(result), ok(result), ok(result)])
  const c = new OnyxClient({ baseUrl: "http://x", apiKey: "k", fetch: f.impl, batchSize: 1 })
  const b = c.batch()
  const run = b.item({ ref: "run", type: "t", name: "run" })
  const ds = b.item({ ref: "ds", type: "t", name: "ds", source: { system: "mlflow", key: "d-1" } })
  expect(ds).toEqual({ source: { system: "mlflow", key: "d-1" } })
  b.edge({ rel: "generated_by", src: "ds", dst: "run" })
  b.metric({ ref: "ds" }, { m: 1 })
  await b.flush()
  const bodies = f.calls.map((x) => JSON.parse(x.init.body as string))
  // no id is minted for the source-keyed item: an existing entity with that key keeps its own
  expect(bodies[1].items[0].id).toBeUndefined()
  expect(bodies[2].edges[0]).toEqual({
    rel: "generated_by",
    src: { source: { system: "mlflow", key: "d-1" } },
    dst: { id: run },
  })
  expect(bodies[3].metrics[0].entity).toEqual({ source: { system: "mlflow", key: "d-1" } })
})

test("uploadFile sends the file's bytes as they are, and what it is in the query", async () => {
  const f = fakeFetch([ok({ id: "r" })])
  const c = new OnyxClient({ baseUrl: "http://x", apiKey: "onyx_sk_k", fetch: f.impl })
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  await c.uploadFile("e1", bytes, { caption: "step 3", step: 3 })
  expect(f.calls[0]!.url).toBe("http://x/api/v1/files?entity=e1&caption=step+3&step=3")
  expect(f.calls[0]!.init.body).toBe(bytes)
  expect((f.calls[0]!.init.headers as Record<string, string>)["content-type"]).toBe(
    "application/octet-stream"
  )
})

const auth = (c: { init: RequestInit }) => (c.init.headers as Record<string, string>).authorization
const refused = () =>
  fail(401, { error: { code: "unauthorized", message: "invalid, expired or revoked API key" } })

test("a refused token is renewed once and the request sent again with the new one", async () => {
  const f = fakeFetch([refused(), ok(result), ok(result)])
  const asked: string[] = []
  const c = new OnyxClient({
    baseUrl: "http://x",
    token: "old",
    fetch: f.impl,
    renewToken: async (was) => {
      asked.push(was)
      return "new"
    },
  })
  await c.ingest({ items: [{ type: "experiment", name: "a" }] })
  expect(asked).toEqual(["old"])
  expect(f.calls.map(auth)).toEqual(["Bearer old", "Bearer new"])
  // the same write both times, under one Idempotency-Key
  expect(new Set(f.calls.map((x) => x.init.body)).size).toBe(1)
  expect(
    new Set(f.calls.map((x) => (x.init.headers as Record<string, string>)["idempotency-key"])).size
  ).toBe(1)
  // and the client goes on with the new one
  await c.ingest({ items: [{ type: "experiment", name: "b" }] })
  expect(auth(f.calls[2]!)).toBe("Bearer new")
  expect(asked).toHaveLength(1)
})

test("a token still refused after its renewal is the request's error: one renewal, no loop", async () => {
  const f = fakeFetch([refused(), refused()])
  let asked = 0
  const c = new OnyxClient({
    baseUrl: "http://x",
    token: "old",
    fetch: f.impl,
    renewToken: async () => `new-${++asked}`,
  })
  await expect(c.me()).rejects.toMatchObject({ status: 401 })
  expect(asked).toBe(1)
  expect(f.calls).toHaveLength(2)
})

test("with no other token to go on with, a refusal isn't sent again", async () => {
  for (const renewToken of [
    undefined,
    async () => undefined,
    async (was: string) => was,
    async () => Promise.reject(new Error("not signed in")),
  ]) {
    const f = fakeFetch([refused()])
    const c = new OnyxClient({ baseUrl: "http://x", token: "old", fetch: f.impl, renewToken })
    await expect(c.me()).rejects.toMatchObject({ status: 401 })
    expect(f.calls).toHaveLength(1)
  }
})

test("jobsStatus deduplicates and chunks requests at 500 IDs per POST /api/v1/jobs/status", async () => {
  const ids = Array.from(
    { length: 650 },
    (_, i) => `01a20000-0000-7000-8000-${String(i).padStart(12, "0")}`
  )
  const f = fakeFetch([
    ok({
      jobs: [
        {
          id: ids[0],
          status: "running",
          attempt: 1,
          outcome: null,
          failure: null,
          reason: null,
          unitId: null,
          startedAt: null,
          endedAt: null,
          folded: false,
          metrics: {},
          manifestLocator: null,
          refs: [],
        },
      ],
    }),
    ok({
      jobs: [
        {
          id: ids[500],
          status: "ended",
          attempt: 1,
          outcome: "succeeded",
          failure: null,
          reason: null,
          unitId: null,
          startedAt: null,
          endedAt: null,
          folded: true,
          metrics: { acc: 0.9 },
          manifestLocator: null,
          refs: [],
        },
      ],
    }),
  ])
  const c = new OnyxClient({ baseUrl: "http://x", token: "k", fetch: f.impl })
  // empty list issues zero requests
  expect(await c.jobsStatus([])).toEqual({ jobs: [] })
  expect(f.calls).toHaveLength(0)

  // duplicate IDs collapsed, 650 unique IDs split into 500 + 150
  const res = await c.jobsStatus([...ids, ids[0]!, ids[1]!])
  expect(f.calls).toHaveLength(2)
  expect(f.calls[0]!.url).toBe("http://x/api/v1/jobs/status")
  expect(JSON.parse(f.calls[0]!.init.body as string).ids).toHaveLength(500)
  expect(JSON.parse(f.calls[1]!.init.body as string).ids).toHaveLength(150)
  expect(res.jobs).toHaveLength(2)
  expect(res.jobs[1]!.metrics).toEqual({ acc: 0.9 })
})

test("presignCasBlobs and readCasBlobs post to the CAS storage endpoints", async () => {
  const sha = "a".repeat(64)
  const f = fakeFetch([
    ok({
      bucket: "onyx-blobs",
      blobs: [
        {
          sha256: sha,
          exists: false,
          locator: `s3://onyx-blobs/${sha}`,
          upload: { url: "https://s3/put", headers: {} },
        },
      ],
      expiresAt: "2026-12-10T20:00:00.000Z",
    }),
    ok({
      blobs: [{ sha256: sha, url: "https://s3/get", locator: `s3://onyx-blobs/${sha}` }],
      expiresAt: "2026-12-10T20:00:00.000Z",
    }),
  ])
  const c = new OnyxClient({ baseUrl: "http://x", token: "k", fetch: f.impl })
  const pre = await c.presignCasBlobs([{ sha256: sha, size: 123, kind: "artifact" }])
  expect(pre.bucket).toBe("onyx-blobs")
  expect(pre.blobs[0]!.exists).toBe(false)
  expect(f.calls[0]!.url).toBe("http://x/api/v1/storage/blobs/presign")

  const rd = await c.readCasBlobs([sha, sha])
  expect(f.calls[1]!.url).toBe("http://x/api/v1/storage/blobs/read")
  expect(JSON.parse(f.calls[1]!.init.body as string).sha256s).toEqual([sha])
  expect(rd.blobs[0]!.url).toBe("https://s3/get")
})

test("commitCasBlobs posts to POST /api/v1/storage/blobs/commit and supports optional spaceId/job", async () => {
  const sha = "b".repeat(64)
  const spaceId = uuidv7()
  const f = fakeFetch([ok({ committed: [sha], missing: [] })])
  const c = new OnyxClient({ baseUrl: "http://x", token: "k", fetch: f.impl })

  expect(await c.commitCasBlobs([])).toEqual({ committed: [], missing: [] })
  expect(f.calls).toHaveLength(0)

  const res = await c.commitCasBlobs([{ sha256: sha, size: 456, kind: "artifact" }], { spaceId })
  expect(res).toEqual({ committed: [sha], missing: [] })
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0]!.url).toBe("http://x/api/v1/storage/blobs/commit")
  expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual({
    spaceId,
    blobs: [{ sha256: sha, size: 456, kind: "artifact" }],
  })
})

test("Retry-After handles HTTP-date, delta-seconds, upper cap, and garbage without NaN retry storm", async () => {
  const now = Date.parse("2026-12-11T12:00:00.000Z")
  expect(parseRetryAfterMs(null, now)).toBe(0)
  expect(parseRetryAfterMs("", now)).toBe(0)
  expect(parseRetryAfterMs("0", now)).toBe(0)
  expect(parseRetryAfterMs("-5", now)).toBe(0)
  expect(parseRetryAfterMs("4", now)).toBe(4000)
  expect(parseRetryAfterMs("9999", now)).toBe(RETRY_AFTER_MAX_MS)
  // Valid RFC 9110 HTTP-date 5 seconds in the future
  expect(parseRetryAfterMs("Fri, 11 Dec 2026 12:00:05 GMT", now)).toBe(5000)
  // HTTP-date far in the future is capped at RETRY_AFTER_MAX_MS
  expect(parseRetryAfterMs("Fri, 11 Dec 2026 14:00:00 GMT", now)).toBe(RETRY_AFTER_MAX_MS)
  // Past HTTP-date or unparseable garbage never produces NaN
  expect(parseRetryAfterMs("Fri, 11 Dec 2026 11:59:00 GMT", now)).toBe(0)
  expect(parseRetryAfterMs("not-a-date", now)).toBe(0)
  expect(parseRetryAfterMs("Infinity", now)).toBe(0)

  // Integration check on OnyxClient.request with HTTP-date and garbage Retry-After headers
  const futureDate = new Date(Date.now() + 5_000).toUTCString()
  const f = fakeFetch([
    fail(429, { error: { message: "rate limited" } }, { "retry-after": futureDate }),
    fail(429, { error: { message: "rate limited" } }, { "retry-after": "garbage-value" }),
    ok(result),
  ])
  const slept: number[] = []
  const c = new OnyxClient({
    baseUrl: "http://x",
    apiKey: "k",
    fetch: f.impl,
    maxRetries: 3,
    sleep: async (ms) => void slept.push(ms),
  })
  await c.ingest({ items: [{ type: "experiment", name: "a" }] })
  expect(slept).toHaveLength(2)
  // HTTP-date honored (~5s, definitely not NaN or 0ms)
  expect(Number.isFinite(slept[0])).toBe(true)
  expect(slept[0]!).toBeGreaterThanOrEqual(3_500)
  expect(slept[0]!).toBeLessThanOrEqual(RETRY_AFTER_MAX_MS)
  // Garbage Retry-After falls back to positive finite exponential backoff (not NaN)
  expect(Number.isFinite(slept[1])).toBe(true)
  expect(slept[1]!).toBeGreaterThan(0)
})

test("submitJobs and cancelJobs chunk automatically at 1,000 items max", async () => {
  const total = JOB_BATCH_MAX * 2 + 350
  const jobs = Array.from({ length: total }, (_, i) => ({
    id: `01a30000-0000-7000-8000-${String(i).padStart(12, "0")}`,
    on: "onyx.compute",
    name: `job-${i}`,
  }))
  const fSubmit = fakeFetch([
    ok({ jobs: jobs.slice(0, 1000).map((j) => ({ id: j.id, duplicate: false })) }),
    ok({ jobs: jobs.slice(1000, 2000).map((j) => ({ id: j.id, duplicate: false })) }),
    ok({ jobs: jobs.slice(2000).map((j) => ({ id: j.id, duplicate: false })) }),
  ])
  const cSubmit = new OnyxClient({ baseUrl: "http://x", token: "k", fetch: fSubmit.impl })
  expect(await cSubmit.submitJobs([])).toEqual({ jobs: [] })
  expect(fSubmit.calls).toHaveLength(0)

  const submitted = await cSubmit.submitJobs(jobs)
  expect(fSubmit.calls).toHaveLength(3)
  expect(fSubmit.calls.map((c) => JSON.parse(c.init.body as string).jobs.length)).toEqual([
    1000, 1000, 350,
  ])
  expect(submitted.jobs).toHaveLength(total)

  const ids = jobs.map((j) => j.id)
  const fCancel = fakeFetch([
    ok({ jobs: ids.slice(0, 1000).map((id) => ({ id, state: "ended" })) }),
    ok({ jobs: ids.slice(1000, 2000).map((id) => ({ id, state: "ended" })) }),
    ok({ jobs: ids.slice(2000).map((id) => ({ id, state: "ended" })) }),
  ])
  const cCancel = new OnyxClient({ baseUrl: "http://x", token: "k", fetch: fCancel.impl })
  expect(await cCancel.cancelJobs([])).toEqual({ jobs: [] })
  expect(fCancel.calls).toHaveLength(0)

  // Duplicate IDs collapsed and split into 1000 + 1000 + 350
  const cancelled = await cCancel.cancelJobs([...ids, ids[0]!, ids[1]!], "stop")
  expect(fCancel.calls).toHaveLength(3)
  expect(fCancel.calls.map((c) => JSON.parse(c.init.body as string).ids.length)).toEqual([
    1000, 1000, 350,
  ])
  expect(cancelled.jobs).toHaveLength(total)
})

test("record downloads sign pages on demand, preserve siblings and handle an older listing", async () => {
  const hash = "a".repeat(64)
  const manifest = { path: "_onyx/manifest.json", stored: true, contentHash: hash }
  const sibling = { path: "trace" }
  const list = { site: null, dir: null, files: [manifest, sibling] }
  const f = fakeFetch([
    ok(list),
    ok({ files: [{ path: "a" }], nextOffset: 500 }),
    ok({ files: [{ path: "b" }, sibling], nextOffset: null }),
    ok(list),
    ok({ files: [], nextOffset: 0 }),
  ])
  const client = new OnyxClient({ baseUrl: "http://x", apiKey: "onyx_sk_k", fetch: f.impl })
  const listed = await client.jobFiles("id")
  const files = recordFiles(client, "id", listed)
  expect((await files.next()).value).toEqual({ path: "a" })
  expect(f.calls).toHaveLength(2)
  const rest = []
  for await (const entry of files) rest.push(entry.path)
  expect(rest).toEqual(["b", "trace"])
  expect(f.calls[2]!.url).toEndWith(`?manifest=${hash}&offset=500`)
  expect((await recordFiles(client, "id", listed).next()).value).toEqual(manifest)
  await expect(recordFiles(client, "id", listed).next()).rejects.toThrow("cursor")
})
