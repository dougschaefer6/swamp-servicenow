import { z } from "npm:zod@4.3.6";

/**
 * Shared ServiceNow REST client and OAuth helpers for extension models.
 *
 * Credentials are passed via globalArguments, typically resolved from vault:
 *   instanceUrl:  ${{ vault.get(<client-vault>, instance-url) }}
 *   clientId:     ${{ vault.get(<client-vault>, client-id) }}
 *   clientSecret: ${{ vault.get(<client-vault>, client-secret) }}
 *
 * Auth: OAuth 2.0 client_credentials grant against {instanceUrl}/oauth_token.do.
 * The instance must have `glide.oauth.inbound.client.credential.grant_type.enabled`
 * set to true for the grant flow to succeed.
 */

export const ServicenowGlobalArgsSchema = z.object({
  instanceUrl: z.string().refine((v) => /^https:\/\//i.test(v.trim()), {
    message: "instanceUrl must be an https:// URL",
  }).describe(
    "ServiceNow instance base URL, https only (e.g., https://venXXXXX.service-now.com). Use: ${{ vault.get(<client-vault>, instance-url) }}",
  ),
  clientId: z.string().meta({ sensitive: true }).describe(
    "OAuth client ID. Use: ${{ vault.get(<client-vault>, client-id) }}",
  ),
  clientSecret: z.string().meta({ sensitive: true }).describe(
    "OAuth client secret. Use: ${{ vault.get(<client-vault>, client-secret) }}",
  ),
  scope: z
    .string()
    .optional()
    .describe(
      "OAuth scope value (defaults to 'useraccount' which matches the standard ServiceNow inbound integration scope)",
    ),
  timeoutMs: z.number().int().positive().optional().describe(
    "Per-request timeout in milliseconds (default 60000). Attachment transfers get five times this.",
  ),
});

/** Default per-request timeout when globalArguments.timeoutMs is not set. */
export const DEFAULT_TIMEOUT_MS = 60_000;

/** Attachment transfers move up to 250 MiB, so they get a longer deadline. */
const ATTACHMENT_TIMEOUT_FACTOR = 5;

/** The configured per-request timeout, or the default. */
function timeoutFor(globalArgs: ServicenowGlobalArgs): number {
  return globalArgs.timeoutMs ?? DEFAULT_TIMEOUT_MS;
}

/**
 * The instance base URL, refusing anything but https: the bearer token and,
 * on the token request, the client secret travel to it.
 */
function instanceBase(globalArgs: ServicenowGlobalArgs): URL {
  let base: URL;
  try {
    base = new URL(stripTrailingSlash(globalArgs.instanceUrl.trim()));
  } catch {
    throw new Error(
      `pre-flight [format]: instanceUrl '${globalArgs.instanceUrl}' is not a URL`,
    );
  }
  if (base.protocol !== "https:") {
    throw new Error(
      `pre-flight [policy]: instanceUrl must use https (got ${base.protocol}); credentials would travel in clear text`,
    );
  }
  return base;
}

/**
 * fetch with a deadline. An abort (or stall mid-body when the caller reads
 * the body under the same signal) becomes a plain "timed out" error that names
 * the method and path but never the query string.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw timeoutError(err, init.method || "GET", url, timeoutMs);
  }
}

/** Map an abort/timeout to a descriptive error; pass other errors through. */
function timeoutError(
  err: unknown,
  method: string,
  url: string,
  timeoutMs: number,
): unknown {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return new Error(
      `ServiceNow ${method} ${
        new URL(url).pathname
      } timed out after ${timeoutMs}ms`,
    );
  }
  return err;
}

export type ServicenowGlobalArgs = z.infer<typeof ServicenowGlobalArgsSchema>;

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

/**
 * Tokens cached per instance, client and scope. Keying matters: one process
 * can run several model instances, and a single shared slot would send one
 * tenant's (or one client's) token to another.
 */
const tokenCache = new Map<string, CachedToken>();

function tokenCacheKey(globalArgs: ServicenowGlobalArgs): string {
  return [
    instanceBase(globalArgs).origin,
    globalArgs.clientId,
    globalArgs.scope ?? "",
  ].join("|");
}

/**
 * Acquire an OAuth access token via client_credentials grant.
 * Caches the token within the current process for its lifetime, keyed by
 * instance origin, client id and scope; subsequent calls for the same key
 * reuse the cached value until ~60s before expiry.
 */
export async function getAccessToken(
  globalArgs: ServicenowGlobalArgs,
): Promise<string> {
  const now = Date.now();
  const key = tokenCacheKey(globalArgs);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > now + 60_000) {
    return cached.accessToken;
  }

  const tokenUrl = new URL("/oauth_token.do", instanceBase(globalArgs))
    .toString();
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("client_id", globalArgs.clientId);
  body.set("client_secret", globalArgs.clientSecret);
  if (globalArgs.scope) {
    body.set("scope", globalArgs.scope);
  }

  const resp = await fetchWithTimeout(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json",
    },
    body: body.toString(),
  }, timeoutFor(globalArgs));

  if (!resp.ok) {
    // The body read is covered by the same timeout signal; a timeout here is
    // reported like one on the request itself.
    let errBody: string;
    try {
      errBody = await resp.text();
    } catch (err) {
      throw timeoutError(err, "POST", tokenUrl, timeoutFor(globalArgs));
    }
    throw new Error(
      `ServiceNow OAuth token request failed: ${resp.status} ${resp.statusText} — ${
        capErrorBody(errBody)
      }`,
    );
  }

  let json: { access_token?: unknown; expires_in?: unknown };
  try {
    json = await resp.json();
  } catch (err) {
    const timedOut = timeoutError(
      err,
      "POST",
      tokenUrl,
      timeoutFor(globalArgs),
    );
    if (timedOut !== err) throw timedOut;
    throw new Error(
      `ServiceNow OAuth token response (HTTP ${resp.status}) was not JSON; check instanceUrl points at a ServiceNow instance`,
    );
  }
  if (typeof json.access_token !== "string" || json.access_token === "") {
    throw new Error(
      "ServiceNow OAuth token response did not include an access_token",
    );
  }
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 0;

  tokenCache.set(key, {
    accessToken: json.access_token,
    expiresAt: now + (expiresIn * 1000),
  });

  return json.access_token;
}

/**
 * Error thrown by {@link snApi} and {@link snBinary} on a non-2xx response.
 * Carries the HTTP status so callers can branch on it (e.g. 404 = already
 * gone) without matching message text, which would also hit sys_ids or
 * response bodies that happen to contain "404".
 */
export class ServiceNowApiError extends Error {
  /** HTTP status code of the failed response. */
  readonly status: number;

  /**
   * @param status - HTTP status code of the failed response
   * @param message - full error message
   */
  constructor(status: number, message: string) {
    super(message);
    this.name = "ServiceNowApiError";
    this.status = status;
  }
}

/** Most characters of a response body quoted in a {@link ServiceNowApiError}. */
export const ERROR_BODY_MAX_CHARS = 500;

/**
 * Trim a response body for an error message so a large HTML error page (or a
 * body echoing record data) never floods logs or step output.
 *
 * @param body - raw response body
 * @returns the body, cut to {@link ERROR_BODY_MAX_CHARS} with a marker
 */
export function capErrorBody(body: string): string {
  return body.length > ERROR_BODY_MAX_CHARS
    ? `${body.slice(0, ERROR_BODY_MAX_CHARS)}… [${
      body.length - ERROR_BODY_MAX_CHARS
    } more chars truncated]`
    : body;
}

/**
 * True when `err` is a ServiceNow API error with HTTP status 404.
 *
 * @param err - any caught value
 * @returns whether the failed call returned 404 Not Found
 */
export function isNotFoundError(err: unknown): boolean {
  return err instanceof ServiceNowApiError && err.status === 404;
}

/**
 * Timing knobs for retries and polling. Exported so tests can make waits
 * instantaneous; production code never changes them.
 */
export const clientTiming = {
  /** Retries after the first attempt for an idempotent request. */
  maxRetries: 3,
  /** Backoff base when the server sends no Retry-After (doubles per retry). */
  baseDelayMs: 1000,
  /** Ceiling on any single wait, including a server-sent Retry-After. */
  maxDelayMs: 30_000,
  /** Sleep used by retries and by the polling loops in the model. */
  sleep: (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms)),
};

/** HTTP methods safe to repeat: a retry cannot create a second record. */
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);

/** Statuses worth retrying: rate limiting and transient server failures. */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * Milliseconds to wait before retry `attempt` (0-based): the server's
 * Retry-After (delta-seconds or HTTP-date) when present, else exponential
 * backoff from {@link clientTiming.baseDelayMs}; capped at maxDelayMs.
 *
 * @param retryAfter - raw Retry-After header value, or null
 * @param attempt - 0 for the first retry
 * @returns delay in milliseconds
 */
export function retryDelayMs(
  retryAfter: string | null,
  attempt: number,
): number {
  let ms = clientTiming.baseDelayMs * 2 ** attempt;
  if (retryAfter) {
    const secs = Number(retryAfter.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      ms = secs * 1000;
    } else {
      const at = Date.parse(retryAfter);
      if (Number.isFinite(at)) ms = Math.max(0, at - Date.now());
    }
  }
  return Math.min(ms, clientTiming.maxDelayMs);
}

/**
 * fetch with bounded retry on 429 and 5xx, for idempotent methods only. A
 * POST (or PATCH) is sent exactly once: retrying it could create a second
 * record. The body of a response that is retried is discarded first.
 */
async function fetchWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  const retryable = IDEMPOTENT_METHODS.has(method);
  for (let attempt = 0;; attempt++) {
    const resp = await fetchWithTimeout(url, init, timeoutMs);
    if (
      !retryable || !RETRYABLE_STATUSES.has(resp.status) ||
      attempt >= clientTiming.maxRetries
    ) {
      return resp;
    }
    await resp.body?.cancel();
    await clientTiming.sleep(
      retryDelayMs(resp.headers.get("retry-after"), attempt),
    );
  }
}

/**
 * Make a JSON REST call to the ServiceNow instance with bearer auth.
 * Resolves the OAuth token automatically. Idempotent requests are retried on
 * 429/5xx (honouring Retry-After); POST and PATCH are never retried.
 */
export async function snApi(
  path: string,
  globalArgs: ServicenowGlobalArgs,
  options?: {
    method?: string;
    body?: unknown;
    params?: Record<string, string | undefined>;
    contentType?: string;
  },
): Promise<unknown> {
  return (await snApiWithHeaders(path, globalArgs, options)).data;
}

/**
 * {@link snApi}, but also returns the HTTP status and response headers, for
 * callers that read paging metadata (the Table API's `Link` and
 * `X-Total-Count`) or must record the real status.
 *
 * @returns the parsed JSON body (null for 204 or an empty body), the HTTP
 *   status and the headers
 */
export async function snApiWithHeaders(
  path: string,
  globalArgs: ServicenowGlobalArgs,
  options?: {
    method?: string;
    body?: unknown;
    params?: Record<string, string | undefined>;
    contentType?: string;
  },
): Promise<{ data: unknown; status: number; headers: Headers }> {
  const token = await getAccessToken(globalArgs);
  const url = instanceUrlFor(path, globalArgs);
  if (options?.params) {
    for (const [k, v] of Object.entries(options.params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
  }

  const headers: Record<string, string> = {
    "Authorization": `Bearer ${token}`,
    "Accept": "application/json",
  };

  const fetchOptions: RequestInit = {
    method: options?.method || "GET",
    headers,
  };

  if (options?.body !== undefined) {
    headers["Content-Type"] = options.contentType || "application/json";
    fetchOptions.body = typeof options.body === "string"
      ? options.body
      : JSON.stringify(options.body);
  }

  const method = options?.method || "GET";
  const timeoutMs = timeoutFor(globalArgs);
  const resp = await fetchWithRetry(url.toString(), fetchOptions, timeoutMs);

  let text: string;
  try {
    text = await resp.text();
  } catch (err) {
    throw timeoutError(err, method, url.toString(), timeoutMs);
  }

  if (!resp.ok) {
    throw new ServiceNowApiError(
      resp.status,
      `ServiceNow API ${resp.status} ${resp.statusText} on ${method} ${url.pathname}: ${
        capErrorBody(text)
      }`,
    );
  }

  if (resp.status === 204 || !text) {
    return { data: null, status: resp.status, headers: resp.headers };
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // A 2xx HTML page usually means a login/SSO redirect, a hibernating
    // developer instance or a proxy, not a ServiceNow API answer.
    const type = resp.headers.get("content-type") ?? "unknown";
    throw new Error(
      `ServiceNow ${method} ${url.pathname} returned HTTP ${resp.status} with a non-JSON body (content-type ${type}); the instance may be hibernating, behind SSO, or instanceUrl may be wrong. Body starts: ${
        text.slice(0, 120)
      }`,
    );
  }
  return { data, status: resp.status, headers: resp.headers };
}

/**
 * Parse an RFC 8288 `Link` header (as the Table API sends for paging) into a
 * map of `rel` to URL, e.g. `{ next: "https://.../incident?sysparm_offset=100" }`.
 *
 * @param header - raw `Link` header value, or null when absent
 * @returns rel → URL; empty when the header is absent or unparseable
 */
export function parseLinkHeader(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const m of header.matchAll(/<([^>]*)>\s*;\s*rel="?([^";,]+)"?/g)) {
    out[m[2].trim().toLowerCase()] = m[1];
  }
  return out;
}

/** Default cap on attachment bytes moved in either direction (25 MiB). */
export const DEFAULT_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/** Hard ceiling a caller may raise the attachment cap to (250 MiB). */
export const ATTACHMENT_MAX_BYTES_CEILING = 250 * 1024 * 1024;

/**
 * Make a binary REST call with bearer auth — for the Attachment API, whose
 * upload takes a raw (non-JSON) body and whose download returns raw bytes.
 * Shares the cached OAuth token with snApi.
 *
 * `maxBytes` bounds the response body: a Content-Length over the cap fails
 * before the body is read, and a body that streams past the cap is cancelled.
 */
export async function snBinary(
  path: string,
  globalArgs: ServicenowGlobalArgs,
  options: {
    method?: string;
    params?: Record<string, string | undefined>;
    body?: Uint8Array<ArrayBuffer>;
    contentType?: string;
    accept?: string;
    maxBytes: number;
  },
): Promise<{ status: number; headers: Headers; bytes: Uint8Array }> {
  const token = await getAccessToken(globalArgs);
  const url = instanceUrlFor(path, globalArgs);
  if (options.params) {
    for (const [k, v] of Object.entries(options.params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
  }
  const method = options.method || "GET";
  const headers: Record<string, string> = {
    "Authorization": `Bearer ${token}`,
    "Accept": options.accept || "*/*",
  };
  const fetchOptions: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers["Content-Type"] = options.contentType ||
      "application/octet-stream";
    fetchOptions.body = options.body;
  }

  const timeoutMs = timeoutFor(globalArgs) * ATTACHMENT_TIMEOUT_FACTOR;
  const resp = await fetchWithRetry(url.toString(), fetchOptions, timeoutMs);

  if (!resp.ok) {
    let errBody = "";
    try {
      errBody = await resp.text();
    } catch (err) {
      throw timeoutError(err, method, url.toString(), timeoutMs);
    }
    throw new ServiceNowApiError(
      resp.status,
      `ServiceNow API ${resp.status} ${resp.statusText} on ${method} ${url.pathname}: ${
        capErrorBody(errBody)
      }`,
    );
  }

  const declared = Number(resp.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    await resp.body?.cancel();
    throw new Error(
      `ServiceNow response on ${method} ${url.pathname} is ${declared} bytes, over the ${options.maxBytes}-byte limit`,
    );
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (resp.body) {
    const reader = resp.body.getReader();
    while (true) {
      // The fetch signal also covers the body stream, so a stalled transfer
      // rejects here once the deadline passes.
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        throw timeoutError(err, method, url.toString(), timeoutMs);
      }
      const { done, value } = chunk;
      if (done) break;
      total += value.byteLength;
      if (total > options.maxBytes) {
        await reader.cancel();
        throw new Error(
          `ServiceNow response on ${method} ${url.pathname} exceeded the ${options.maxBytes}-byte limit`,
        );
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { status: resp.status, headers: resp.headers, bytes };
}

/**
 * Build an Attachment API path.
 * @param sysId - optional sys_attachment sys_id; throws on an explicit empty
 *   string for the same reason tablePath does.
 * @param suffix - optional trailing segment (e.g., "file" for the content).
 */
export function attachmentPath(sysId?: string, suffix?: string): string {
  if (sysId !== undefined && sysId === "") {
    throw new Error(
      "attachmentPath called with empty sys_id. A single-attachment operation needs a non-empty sys_id.",
    );
  }
  const base = sysId
    ? `/api/now/attachment/${encodeURIComponent(sysId)}`
    : "/api/now/attachment";
  return suffix ? `${base}/${suffix}` : base;
}

/**
 * Build a Table API path for a given table.
 * @param table - sys_db_object name (e.g., "incident", "sys_user", "sys_app")
 * @param sysId - optional sys_id for single-record paths. If the parameter is
 *   provided as an explicit empty string, throws — empty sys_id silently
 *   falling through to a list path is a frequent caller bug (e.g., a parser
 *   that failed to extract a real id).
 */
export function tablePath(table: string, sysId?: string): string {
  if (sysId !== undefined && sysId === "") {
    throw new Error(
      `tablePath called with empty sys_id for table "${table}". A single-record operation needs a non-empty sys_id.`,
    );
  }
  const safeTable = encodeURIComponent(table);
  return sysId
    ? `/api/now/table/${safeTable}/${encodeURIComponent(sysId)}`
    : `/api/now/table/${safeTable}`;
}

/**
 * Build a Stats (aggregate) API path for a given table.
 */
export function statsPath(table: string): string {
  return `/api/now/stats/${encodeURIComponent(table)}`;
}

/**
 * Sanitize an arbitrary string for use as a swamp resource name.
 * Lowercase, hyphen-separated, alphanumeric only.
 */
export function sanitizeName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(
    /^-+|-+$/g,
    "",
  ).slice(0, 80) || "unnamed";
}

/** A ServiceNow sys_id: 32 hexadecimal characters. */
export const SYS_ID_PATTERN = /^[0-9a-f]{32}$/i;

/**
 * Pre-flight: throw a labelled error unless `value` is a well-formed sys_id.
 *
 * @param label - argument name, quoted in the error
 * @param value - candidate sys_id
 */
export function assertSysId(label: string, value: string): void {
  if (!SYS_ID_PATTERN.test(value)) {
    throw new Error(
      `pre-flight [format]: ${label} '${value}' is not a 32-character hex sys_id`,
    );
  }
}

/**
 * Pre-flight: throw a labelled error unless `table` is a plain table name
 * (letters, digits and underscores).
 *
 * @param table - candidate table name
 */
export function assertTableName(table: string): void {
  if (!/^[a-z0-9_]+$/i.test(table)) {
    throw new Error(
      `pre-flight [format]: table '${table}' is not a valid table name (letters, digits, underscores)`,
    );
  }
}

/** Matches one Unicode Default_Ignorable_Code_Point (invisible when rendered). */
const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;

/**
 * True when `value` holds a C0/C1 control character, U+2028/U+2029, a
 * zero-width character (U+200B-U+200D, U+FEFF), or any other Unicode
 * Default_Ignorable_Code_Point (U+00AD soft hyphen, U+180E, U+2060-U+206F word
 * joiner and invisible operators, bidi overrides U+202A-U+202E, variation
 * selectors, tag characters...). Checked by code point and Unicode property
 * rather than a literal character class so no such character appears in
 * source.
 */
export function hasHiddenCharacter(value: string): boolean {
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (
      c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 ||
      c === 0x2029 || (c >= 0x200b && c <= 0x200d) || c === 0xfeff ||
      c === 0x00ad || c === 0x180e || (c >= 0x2060 && c <= 0x206f) ||
      DEFAULT_IGNORABLE.test(ch)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Guard a value that is interpolated into an encoded query (`field=<value>`).
 *
 * The encoded-query language has no escape for its separator: a `^` in the
 * value opens a new condition (`^OR`, `^NQ`, `^ORDERBY`…), so `Acme^ORname!=`
 * would match a different record. A value starting `javascript:` is evaluated
 * server-side. Both are refused, as are line breaks, C0/C1 control
 * characters, U+2028/U+2029 and zero-width characters (which could hide a
 * `javascript:` prefix from a reader or a trimming check), a blank value, and
 * the literal `NULL` (an operand keyword, not a name).
 *
 * @param label - argument name, quoted in the error
 * @param value - the value to interpolate
 * @returns the value, unchanged
 */
export function encodedQueryValue(label: string, value: string): string {
  if (value.includes("^")) {
    throw new Error(
      `pre-flight [query]: ${label} may not contain '^' (encoded-query separator)`,
    );
  }
  if (/[\r\n]/.test(value)) {
    throw new Error(`pre-flight [query]: ${label} may not contain line breaks`);
  }
  if (hasHiddenCharacter(value)) {
    throw new Error(
      `pre-flight [query]: ${label} may not contain control, line-separator or zero-width characters`,
    );
  }
  if (value.trim() === "") {
    throw new Error(`pre-flight [query]: ${label} may not be blank`);
  }
  if (value.trim().toUpperCase() === "NULL") {
    throw new Error(
      `pre-flight [query]: ${label} may not be 'NULL' (an encoded-query keyword)`,
    );
  }
  if (/^\s*javascript:/i.test(value)) {
    throw new Error(
      `pre-flight [query]: ${label} may not start with 'javascript:'`,
    );
  }
  return value;
}

/**
 * True when an encoded-query term (the text between two `^`) starts with the
 * `OR` or `NQ` operator. ServiceNow parses these operators case-sensitively:
 * a read-only check on a dev instance on 2026-12-14 (tableAggregate count on
 * sys_user) gave `active=true` -> 636, `active=true^orsys_idISNOTEMPTY` -> 636
 * and `active=true^ORsys_idISNOTEMPTY` -> 637, so lower-case `^or` is not an
 * operator and upper-case `^OR` is. NQ was checked the same way:
 * `active=true^nqactive=false` -> 636, `active=true^NQactive=false` -> 637.
 * Lower-case terms such as `order=1` or
 * `nqx_count>1` are therefore field names and pass, and `ORDERBY…` is a sort,
 * not an OR. Upper-case `OR…`/`NQ…`, mixed-case `Or…`/`oR…`/`Nq…`/`nQ…`
 * (field names are lower case, so these can only be an operator attempt), a
 * bare `or`/`nq` term in any case, and `or`/`nq` followed by anything other
 * than a field-name character (e.g. `or sys_id…`) are refused.
 *
 * @param term - one `^`-separated term, untrimmed
 */
export function termIsOrOrNq(term: string): boolean {
  const t = term.trimStart();
  if (!/^(?:or|nq)/i.test(t)) return false;
  if (t.startsWith("ORDERBY")) return false;
  if (/^(?:or|nq)[a-z0-9_]/.test(t)) return false;
  return true;
}

/**
 * Guard a COMPOSED encoded query (scope clauses already joined to the caller's
 * query) before it is sent. Refuses hidden or line-break characters, a leading
 * `^` or an empty term (`^^`, which ServiceNow skips, letting the next term
 * attach to the previous clause), any term that starts with the `OR` or `NQ`
 * operator (either would let a row match without the scope clauses), and a
 * term starting with `javascript:`.
 *
 * @param label - argument name, quoted in the error
 * @param composed - the full sysparm_query that will be sent
 * @returns the composed query, unchanged
 */
export function assertComposedQuery(label: string, composed: string): string {
  if (hasHiddenCharacter(composed) || /[\r\n]/.test(composed)) {
    throw new Error(
      `pre-flight [query]: ${label} may not contain line breaks, control, line-separator or zero-width characters`,
    );
  }
  if (/^\s*\^/.test(composed)) {
    throw new Error(`pre-flight [query]: ${label} may not start with '^'`);
  }
  const terms = composed.split("^");
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i];
    if (term.trim() === "" && terms.length > 1) {
      throw new Error(
        `pre-flight [query]: ${label} has an empty term ('^^' or a trailing '^')`,
      );
    }
    if (termIsOrOrNq(term)) {
      throw new Error(
        `pre-flight [query]: ${label} may not use the OR or NQ operator ('${
          term.trim().slice(0, 20)
        }'); it would escape the scope filters`,
      );
    }
    if (/^\s*javascript:/i.test(term)) {
      throw new Error(
        `pre-flight [query]: ${label} may not contain a 'javascript:' term`,
      );
    }
  }
  return composed;
}

/**
 * Short, stable FNV-1a hash (8 hex chars) for building instance names that
 * distinguish requests without embedding them.
 *
 * @param input - text to hash
 * @returns 8-character lowercase hex digest
 */
export function shortHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Stable instance name: a readable sanitized prefix plus a hash of the full
 * request key, so the same request always maps to one name (and is versioned)
 * while different requests never share one, even when the prefix truncates.
 *
 * @param readable - human-readable part (sanitized, truncated)
 * @param key - full identity of the request
 * @returns a name of at most 80 characters
 */
export function stableName(readable: string, key: string): string {
  return `${sanitizeName(readable).slice(0, 70)}-${shortHash(key)}`;
}

/**
 * Ensure sys_id is included in a sysparm_fields list. Resource names depend on
 * sys_id for uniqueness, so we always retrieve it even if the caller did not
 * request it. Returns undefined if no field list was specified (all fields).
 */
export function ensureSysIdField(fields?: string): string | undefined {
  if (!fields) return undefined;
  const parts = fields.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.includes("sys_id")) parts.push("sys_id");
  return parts.join(",");
}

/**
 * Resolve an API path against the instance and refuse anything that lands on
 * another origin. `new URL("//host/x", base)` and `/\\host/x` both resolve
 * off-host, and every caller attaches the bearer token to the result.
 *
 * @param path - API path on the instance, e.g. `/api/now/table/incident`
 * @param globalArgs - model global arguments (supplies instanceUrl)
 * @returns the resolved URL, guaranteed to share the instance's origin
 */
export function instanceUrlFor(
  path: string,
  globalArgs: ServicenowGlobalArgs,
): URL {
  const base = instanceBase(globalArgs);
  const url = new URL(path.startsWith("/") ? path : `/${path}`, base);
  if (url.origin !== base.origin) {
    throw new Error(
      `Refusing request: path resolves to ${url.origin}, not the instance origin ${base.origin}`,
    );
  }
  return url;
}

function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, "");
}
