export class EngineFetchError extends Error {}

export class EngineClientError extends Error {
  public readonly status: number
  public readonly detail: string
  public readonly code?: string
  public readonly problemDetail?: string
  public readonly retryAfterSeconds?: number

  constructor(
    status: number,
    detail: string,
    code?: string,
    problemDetail?: string,
    retryAfterSeconds?: number,
  ) {
    super(formatEngineClientError(status, detail, code, problemDetail))
    this.name = 'EngineClientError'
    this.status = status
    this.detail = detail
    this.code = code
    this.problemDetail = problemDetail
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export class EngineReadHttpError extends EngineClientError {
  override name = 'EngineReadHttpError'

  static withoutDetail(status: number, message: string): EngineReadHttpError {
    const error = new EngineReadHttpError(status, '')
    error.message = message
    return error
  }
}

/** Repeats a read after a lost connection, a 5xx or a 429, at most five times. Never use it for a request that changes something. */
export async function retryEngineRead<T>(get: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await get()
    } catch (e) {
      const answer = e instanceof EngineClientError ? e : null
      const isShort = answer
        ? answer.status === 429 || answer.status >= 500
        : e instanceof EngineFetchError || e instanceof TypeError
      if (!isShort || tries === 5) throw e
      const seconds = Math.min(answer?.retryAfterSeconds ?? 1, 5)
      await new Promise((done) => setTimeout(done, 1_000 * seconds))
      signal?.throwIfAborted()
    }
  }
}

function formatEngineClientError(
  status: number,
  detail: string,
  code?: string,
  problemDetail?: string,
): string {
  if (problemDetail) {
    return code
      ? `Engine request failed: ${status} ${code}: ${problemDetail}`
      : `Engine request failed: ${status} ${problemDetail}`
  }
  const trimmed = detail.trim()
  return trimmed
    ? `Engine request failed: ${status} ${trimmed}`
    : `Engine request failed: ${status}`
}
