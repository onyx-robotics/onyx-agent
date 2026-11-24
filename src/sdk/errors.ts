/** The API's error envelope: `{ error: { code, message, issues?, retryable?, requestId } }`. */
export interface ApiErrorBody {
  error?: {
    code?: string
    message?: string
    issues?: { path: string; message: string }[]
    retryable?: boolean
    requestId?: string
  }
}

export class OnyxApiError extends Error {
  readonly status: number
  readonly code: string
  readonly issues?: { path: string; message: string }[]
  readonly retryable: boolean
  readonly requestId?: string

  constructor(status: number, body: ApiErrorBody) {
    const e = body.error ?? {}
    const detail = e.issues?.length
      ? `: ${e.issues.map((i) => `${i.path} ${i.message}`).join("; ")}`
      : ""
    super(`${e.message ?? `HTTP ${status}`}${detail}`)
    this.name = "OnyxApiError"
    this.status = status
    this.code = e.code ?? "error"
    this.issues = e.issues
    this.retryable = e.retryable ?? (status === 429 || status >= 500)
    this.requestId = e.requestId
  }
}

/**
 * No answer from the server, after the client's retries: it couldn't be reached (down or
 * unreachable), or it was reached but didn't answer in time (`timedOut`), which says so rather
 * than "couldn't reach" (#234).
 */
export class OnyxNetworkError extends Error {
  readonly timedOut: boolean

  constructor(
    readonly url: string,
    cause: unknown,
    timeoutMs?: number
  ) {
    const timedOut = (cause as Error)?.name === "TimeoutError"
    const origin = new URL(url).origin
    super(
      timedOut
        ? `${origin} didn't answer${timeoutMs ? ` in ${timeoutMs / 1000} s` : " in time"} (timed out: slow or stuck, not refused)`
        : `couldn't reach ${origin}: ${(cause as Error)?.message ?? String(cause)}`,
      { cause }
    )
    this.name = "OnyxNetworkError"
    this.timedOut = timedOut
  }
}
