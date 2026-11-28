import type http from 'node:http'

export const DEFAULT_MAX_HTTP_BODY_BYTES = 32 * 1024 * 1024 // 32 MiB

const CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/

export class HttpRequestError extends Error {
  readonly statusCode: number

  constructor(statusCode: number, message: string) {
    super(message)
    this.name = 'HttpRequestError'
    this.statusCode = statusCode
  }
}

/**
 * Strictly validates an HTTP `Origin` header for local Daemon CORS responses.
 * - Allows loopback HTTP(S) origins (`127.0.0.1`, `localhost`, `[::1]`) using parsed URL hostname checks
 *   so prefix spoofs like `http://localhost.evil.com` are always rejected.
 * - Allows `chrome-extension://<id>` ONLY when `<id>` is a valid 32-char extension ID present in
 *   the daemon's allowlist (the deterministic stable install ID + authenticated connected extensions).
 */
export function isAllowedCorsOrigin(
  origin: string | undefined,
  allowedExtensionIds: ReadonlySet<string> = new Set(),
): boolean {
  if (!origin || typeof origin !== 'string') return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  }

  if (parsed.protocol === 'chrome-extension:') {
    const extId = parsed.hostname.toLowerCase()
    return CHROME_EXTENSION_ID_RE.test(extId) && allowedExtensionIds.has(extId)
  }

  return false
}

/**
 * Streams and parses a JSON HTTP request body while enforcing a hard byte cap
 * (returning HTTP 413 on oversized payloads and HTTP 400 on malformed JSON).
 */
export async function readJsonBodyWithLimit<T = Record<string, unknown>>(
  req: http.IncomingMessage,
  options: { maxBytes?: number; emptyValue?: T } = {},
): Promise<T> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_HTTP_BODY_BYTES
  const contentLengthHeader = req.headers['content-length']
  const declaredLen =
    typeof contentLengthHeader === 'string' && contentLengthHeader.trim() !== ''
      ? Number(contentLengthHeader)
      : Number.NaN

  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    req.resume()
    throw new HttpRequestError(413, `Request body exceeds maximum allowed size (${maxBytes} bytes)`)
  }

  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buf.length
    if (totalBytes > maxBytes) {
      req.resume()
      throw new HttpRequestError(413, `Request body exceeds maximum allowed size (${maxBytes} bytes)`)
    }
    chunks.push(buf)
  }

  const raw = Buffer.concat(chunks, totalBytes).toString('utf8').trim()
  if (!raw) {
    return (options.emptyValue !== undefined ? options.emptyValue : ({} as T))
  }

  try {
    return JSON.parse(raw) as T
  } catch {
    throw new HttpRequestError(400, 'Invalid JSON request body')
  }
}
