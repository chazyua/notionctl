/**
 * http.ts — The single file in the codebase that makes network calls.
 *
 * Every command module calls notionRequest() and nothing else for I/O.
 * Base URL is hardcoded to https://api.notion.com/v1 — there is no flag
 * to override it (that would be a token-exfiltration footgun).
 *
 * Security properties:
 *   - Only https://api.notion.com is reachable from this module
 *   - The token is loaded once via a pluggable provider (auth.ts in prod,
 *     mocks in tests) and attached to the Authorization header
 *   - The token is never included in thrown errors or log output
 *   - Retries are deterministic: same inputs + same transient errors
 *     produce the same retry sequence
 *
 * This file is split across Tasks 9, 10, and 11 — read them together
 * when reviewing.
 */

import { loadToken, type LoadedToken } from "./auth.js";
import { NotionCliError, ErrorCode } from "./errors.js";
import { VERSION } from "./version.js";

const API_BASE = "https://api.notion.com/v1";
const NOTION_VERSION = "2026-03-11";
const DEFAULT_TIMEOUT_MS = 30_000;
const USER_AGENT = `notionctl/${VERSION}`;

const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [250, 500, 1000, 2000, 4000] as const;

function shouldRetry(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

/**
 * Notion publishes no idempotency-key header, so a write repeated after an
 * ambiguous failure lands twice and the CLI reports one success.
 *
 * Classification is per endpoint, not per method: POST /search and
 * POST /{databases,data_sources}/{id}/query are reads that must keep retrying,
 * while PATCH /blocks/{id}/children appends rather than sets. Unknown POST
 * paths (reachable via `notionctl api`) are treated as writes.
 *
 * Exported for unit testing.
 */
export function isNonIdempotent(method: string, path: string): boolean {
  if (method === "POST") {
    return !/^\/(?:search|(?:databases|data_sources)\/[^/?#]+\/query)(?:[?#]|$)/.test(path);
  }
  if (method === "PATCH") {
    // Deliberately unanchored: an unrecognised append endpoint must classify as a
    // write, since the fallthrough below assumes PATCH sets rather than appends.
    // The optional trailing slash matters — Notion accepts `/children/` and
    // appends normally, so missing it would blind-retry a real duplicate.
    return /\/(?:children|send)\/?(?:[?#]|$)/.test(path);
  }
  return false;
}

const NO_RETRY_HINT =
  "Check whether it was applied before running the command again — Notion cannot deduplicate a repeated write, so notionctl does not retry this automatically.";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type TokenProvider = () => Promise<LoadedToken>;

let tokenProvider: TokenProvider = loadToken;
let cachedToken: string | undefined;

let debugMode = false;
let verboseMode = false;
let quietMode = false;
let requestCount = 0;

export function setDebugMode(on: boolean): void { debugMode = on; }
export function setVerboseMode(on: boolean): void { verboseMode = on; }
export function isVerboseMode(): boolean { return verboseMode; }
/** --quiet silences retry progress notices. Truncation and data-loss warnings
 *  are not progress and stay on regardless. */
export function setQuietMode(on: boolean): void { quietMode = on; }
export function getRequestCount(): number { return requestCount; }

export function setTokenProvider(provider: TokenProvider): void {
  tokenProvider = provider;
  cachedToken = undefined;
}

export function resetForTesting(): void {
  tokenProvider = loadToken;
  cachedToken = undefined;
  debugMode = false;
  verboseMode = false;
  quietMode = false;
  requestCount = 0;
}

async function getToken(): Promise<string> {
  if (cachedToken !== undefined) return cachedToken;
  const loaded = await tokenProvider();
  cachedToken = loaded.token;
  return cachedToken;
}

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

async function notionRequestSingle<T = unknown>(
  method: HttpMethod,
  path: string,
  body?: unknown,
): Promise<T> {
  if (path.startsWith("http://") || path.startsWith("https://")) {
    throw new NotionCliError(
      ErrorCode.USAGE,
      `notionRequest path must be a relative API path (got: ${path})`,
    );
  }
  if (!path.startsWith("/")) {
    throw new NotionCliError(
      ErrorCode.USAGE,
      `notionRequest path must start with '/' (got: ${path})`,
    );
  }

  const url = `${API_BASE}${path}`;
  if (!url.startsWith("https://api.notion.com/")) {
    throw new NotionCliError(
      ErrorCode.GENERIC,
      "Internal error: computed URL escaped api.notion.com base",
    );
  }

  const token = await getToken();
  const headers: Record<string, string> = {
    "Authorization": `Bearer ${token}`,
    "Notion-Version": NOTION_VERSION,
    "User-Agent": USER_AGENT,
  };

  // Notion's API never redirects, so following one can only mean something
  // else answered. `fetch` follows by default, and the api.notion.com check
  // above only ever saw the *original* URL — so a 3xx would have carried the
  // request body to whatever host the Location named, which is the one thing
  // this module promises cannot happen. Refuse instead.
  const init: RequestInit = { method, headers, redirect: "manual" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  const timeoutMs = parseTimeoutEnv() ?? DEFAULT_TIMEOUT_MS;

  let response: Response | undefined;
  let lastError: Error | undefined;
  const unsafeToRepeat = isNonIdempotent(method, path);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    init.signal = controller.signal;

    requestCount++;
    if (debugMode) {
      process.stderr.write(`[debug] ${method} ${path}${attempt > 0 ? ` (retry ${attempt})` : ""}\n`);
    }

    try {
      response = await fetch(url, init);
    } catch (err) {
      clearTimeout(timer);
      lastError = err as Error;
      const timedOut = (err as Error).name === "AbortError";

      // No response arrived, so whether Notion applied the write is unknowable.
      // Retrying here is what silently creates the duplicate.
      if (unsafeToRepeat) {
        throw new NotionCliError(
          ErrorCode.NETWORK_ERROR,
          `${method} ${path} ${timedOut ? `timed out after ${timeoutMs}ms` : `failed: ${describeFetchError(err)}`} before a response arrived. The request may still have been applied.`,
          { suggestions: [NO_RETRY_HINT], ...(timedOut ? {} : { cause: err }) },
        );
      }

      if (timedOut) {
        if (attempt === MAX_ATTEMPTS - 1) {
          throw new NotionCliError(
            ErrorCode.NETWORK_ERROR,
            `Request to ${path} timed out after ${timeoutMs}ms (attempt ${attempt + 1}/${MAX_ATTEMPTS})`,
          );
        }
      } else {
        if (attempt === MAX_ATTEMPTS - 1) {
          throw new NotionCliError(
            ErrorCode.NETWORK_ERROR,
            `Network error calling ${path}: ${describeFetchError(err)}`,
            { cause: err, suggestions: [NETWORK_HINT] },
          );
        }
      }
      await sleep(BACKOFF_MS[attempt] ?? 4000);
      continue;
    }
    // Deliberately no `finally: clearTimeout` here. fetch() resolves as soon as
    // the response headers arrive, so cancelling the deadline at that point
    // left the body read unbounded — a peer that sends headers and then stops
    // writing hung the command forever and NOTION_TIMEOUT_MS had no effect.
    // Every branch below either reads the body (and clears the timer once it
    // has) or clears it before sleeping.

    if (debugMode) {
      process.stderr.write(`[debug] ${response.status} ${response.statusText}\n`);
    }

    // A captive portal or intercepting proxy is the realistic way this happens.
    // Say so, rather than letting it fall through as a bare "HTTP 302".
    if (isRedirect(response)) {
      clearTimeout(timer);
      throw new NotionCliError(
        ErrorCode.NETWORK_ERROR,
        `${path} was redirected away from api.notion.com (HTTP ${response.status}) — refusing to follow. A proxy or captive portal is probably intercepting the request.`,
      );
    }

    if (response.ok) {
      // A 200 carrying a non-JSON body means something between us and Notion
      // answered instead (an intercepting proxy, a captive portal). Without
      // this guard the raw SyntaxError escaped as "Internal error: Unexpected
      // token '<'", which reads like a notionctl bug rather than a network one.
      try {
        return (await response.json()) as T;
      } catch (err) {
        if (isAbort(err)) {
          throw new NotionCliError(
            ErrorCode.NETWORK_ERROR,
            `Notion sent headers for ${path} but stopped before the body finished (timed out after ${timeoutMs}ms).`,
          );
        }
        throw new NotionCliError(
          ErrorCode.NETWORK_ERROR,
          `Notion returned a non-JSON response for ${path} (HTTP ${response.status}). A proxy or captive portal may be intercepting the request.`,
        );
      } finally {
        clearTimeout(timer);
      }
    }

    if (!shouldRetry(response.status)) {
      return parseResponse<T>(response, path, undefined, timer);
    }

    // A 5xx (or 529 service_overload) means Notion received the request; whether
    // it applied it before failing is unknowable, unlike a 429 rejection.
    if (unsafeToRepeat && response.status !== 429) {
      return parseResponse<T>(response, path, [NO_RETRY_HINT], timer);
    }

    if (attempt === MAX_ATTEMPTS - 1) {
      return parseResponse<T>(response, path, undefined, timer);
    }

    clearTimeout(timer);
    const backoff = retryDelay(response, attempt);
    // Announce waits the user would otherwise experience as a frozen terminal.
    // Rate-limit backoff can legitimately run to a minute per attempt.
    if (backoff >= 1000 && !quietMode) {
      process.stderr.write(`notionctl: rate limited or transient error — retrying in ${Math.round(backoff / 1000)}s\n`);
    }
    await sleep(backoff);
  }

  // Should be unreachable — the loop always returns or throws.
  throw new NotionCliError(
    ErrorCode.GENERIC,
    `Internal error: retry loop exhausted without resolution (${lastError?.message ?? "unknown"})`,
  );
}

async function parseResponse<T>(
  response: Response,
  path: string,
  suggestions?: string[],
  timer?: ReturnType<typeof setTimeout>,
): Promise<T> {
  try {
    if (response.ok) {
      return (await response.json()) as T;
    }

    let apiMessage = `HTTP ${response.status}`;
    try {
      const errBody = (await response.json()) as { code?: string; message?: string };
      if (errBody.message) apiMessage = errBody.message;
    } catch {
      // non-JSON (or truncated) error body, fall through with status code only
    }

    const code = mapStatusToErrorCode(response.status);
    const hints = suggestions ?? (code === ErrorCode.AUTH_INVALID ? [TOKEN_HINT] : undefined);
    throw new NotionCliError(code, `${path}: ${apiMessage}`, hints ? { suggestions: hints } : undefined);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** With `redirect: "manual"` a 3xx arrives as-is (or as an opaque redirect). */
function isRedirect(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

/** `fetch failed` on its own says nothing; the reason (ENOTFOUND, …) is in the cause. */
function describeFetchError(err: unknown): string {
  const e = err as Error & { cause?: { message?: string; code?: string } };
  const why = e.cause?.message || e.cause?.code;
  return why ? `${e.message} (${why})` : e.message;
}

const TOKEN_HINT =
  "Run 'notionctl auth set' to store a valid token, or check the NOTION_TOKEN environment variable if it is set.";
const NETWORK_HINT = "Check your internet connection, VPN or proxy, then run the command again.";

function isAbort(err: unknown): boolean {
  const name = (err as Error)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

const MAX_RETRY_AFTER_MS = 60_000;
const MIN_RETRY_AFTER_MS = 250;

/**
 * How long to wait before the next attempt.
 *
 * Retry-After is attacker-controllable by anything sitting between us and
 * Notion. It is clamped at both ends: a negative or sub-250ms value used to
 * pass straight through to setTimeout, which fires immediately, so a hostile
 * `Retry-After: -1` removed backoff entirely and turned the retry ladder into
 * five back-to-back requests. A non-numeric value (an HTTP-date is legal) or a
 * zero falls back to the fixed ladder.
 */
function retryDelay(response: Response, attempt: number): number {
  const raw = response.headers.get("retry-after");
  const ms = raw ? Number(raw) * 1000 : NaN;
  if (Number.isFinite(ms) && ms > 0) {
    return Math.min(Math.max(ms, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
  }
  return BACKOFF_MS[attempt] ?? 4000;
}

function mapStatusToErrorCode(status: number): ErrorCode {
  if (status === 401) return ErrorCode.AUTH_INVALID;
  if (status === 403) return ErrorCode.PERMISSION_DENIED;
  if (status === 404) return ErrorCode.NOT_FOUND;
  if (status === 429) return ErrorCode.RATE_LIMITED;
  if (status >= 500) return ErrorCode.API_ERROR;
  return ErrorCode.API_ERROR;
}

const MAX_TIMEOUT_MS = 300_000;

function parseTimeoutEnv(): number | undefined {
  const raw = process.env.NOTION_TIMEOUT_MS;
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(n, MAX_TIMEOUT_MS);
}

interface PaginatedResponse<T> {
  object: "list";
  results: T[];
  has_more: boolean;
  next_cursor: string | null;
}

function isPaginated(body: unknown): body is PaginatedResponse<unknown> {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as PaginatedResponse<unknown>).object === "list" &&
    Array.isArray((body as PaginatedResponse<unknown>).results) &&
    typeof (body as PaginatedResponse<unknown>).has_more === "boolean"
  );
}

export async function notionRequest<T = unknown>(
  method: HttpMethod,
  path: string,
  body?: unknown,
  opts: { maxPages?: number } = {},
): Promise<T> {
  const first = await notionRequestSingle<T>(method, path, body);
  if (!isPaginated(first)) return first;

  const maxPages = opts.maxPages ?? 100;
  const allResults: unknown[] = [...first.results];
  // Only reads page. An append also answers with a list, and following a cursor
  // there would mean sending the write again.
  const canPage = method === "GET" || method === "POST";
  let cursor = canPage && first.has_more ? first.next_cursor : null;
  let page = 1;

  while (cursor && page < maxPages) {
    // A POST with no body still has to carry the cursor: without it every
    // request returned page one again, and the result was a hundred copies.
    const nextBody = method === "POST"
      ? { ...((body ?? {}) as object), start_cursor: cursor }
      : undefined;
    const nextPath = method === "GET"
      ? setQuery(path, "start_cursor", cursor)
      : path;

    const next = await notionRequestSingle<unknown>(method, nextPath, nextBody);
    // The first page is shape-checked by isPaginated; later ones were trusted,
    // so a page that came back without `results` spread `undefined` and escaped
    // as an opaque "Internal error".
    if (!isPaginated(next)) {
      throw new NotionCliError(
        ErrorCode.API_ERROR,
        `Pagination for ${path} returned a non-list page after ${allResults.length} item(s).`,
      );
    }
    allResults.push(...next.results);
    cursor = next.has_more ? next.next_cursor : null;
    page++;
  }

  // If the loop stopped because it hit the page cap while Notion still had
  // more, say so instead of reporting a complete result set. Claiming
  // has_more:false here made a truncated read look authoritative, so a caller
  // processing a large database silently acted on partial data.
  if (cursor) {
    // Only warn when the cap was ours. A caller that asked for a bounded probe
    // (auth doctor requests a single page) already knows the result is partial,
    // and warning there is just noise on a healthy run.
    if (opts.maxPages === undefined) {
      process.stderr.write(
        `notionctl: results truncated at ${allResults.length} items (${maxPages}-page limit) — more remain. Narrow the query with a filter to see the rest.\n`,
      );
    }
    return { ...first, results: allResults, has_more: true, next_cursor: cursor } as T;
  }

  return { ...first, results: allResults, has_more: false, next_cursor: null } as T;
}

/**
 * Notion's limits on one request that carries blocks, each verified against the
 * live API: 100 entries per `children` array, 1000 blocks in total, 500 KB of
 * JSON, and two levels of `children` below the top level. Exceeding any of them
 * rejects the whole request, so a single 150-row table used to fail a document.
 */
const MAX_CHILDREN = 100;
const MAX_REQUEST_BLOCKS = 1000;
const MAX_REQUEST_BYTES = 450_000;   // headroom for the envelope around the blocks
const MAX_CHILD_DEPTH = 2;

type RawBlock = { type?: string; [key: string]: unknown };

function childrenOf(block: RawBlock): RawBlock[] {
  const data = block.type ? (block[block.type] as { children?: RawBlock[] } | undefined) : undefined;
  return data?.children ?? [];
}

/**
 * The leading children that can travel in the same request as their parent. A
 * table carries its rows as children, so it needs one level more than others;
 * a column layout is only accepted at the top level of a request.
 */
function sendableChildren(block: RawBlock, limit: number, depth: number): RawBlock[] {
  if (depth >= MAX_CHILD_DEPTH) return [];
  const kids = childrenOf(block);
  const tooDeep = kids.findIndex((k) =>
    k.type === "column_list" || (k.type === "table" && depth === MAX_CHILD_DEPTH - 1));
  return kids.slice(0, tooDeep === -1 ? limit : Math.min(tooDeep, limit));
}

/**
 * The block with only the children that fit, at most `limit` in each array;
 * `appendRemainder` writes the rest. Returns `block` itself when all of it fits.
 */
function trim(block: RawBlock, limit: number, depth = 0): RawBlock {
  const kids = childrenOf(block);
  const sent = sendableChildren(block, limit, depth).map((k) => trim(k, limit, depth + 1));
  if (sent.length === kids.length && sent.every((k, i) => k === kids[i])) return block;
  const type = block.type!;
  const { children: _all, ...data } = block[type] as { children?: RawBlock[] };
  // A column must state its children even when they all have to follow later.
  const keep = sent.length > 0 || type === "column";
  return { ...block, [type]: keep ? { ...data, children: sent } : data };
}

function countBlocks(block: RawBlock): number {
  return childrenOf(block).reduce((n, k) => n + countBlocks(k), 1);
}

interface Fitted { sent: RawBlock; limit: number; count: number; bytes: number }

/** Trim one block until it fits a request on its own. */
function fit(block: RawBlock): Fitted {
  for (let limit = MAX_CHILDREN; ; limit = Math.ceil(limit / 2)) {
    const sent = trim(block, limit);
    const count = countBlocks(sent);
    const bytes = Buffer.byteLength(JSON.stringify(sent));
    if (limit === 1 || (count <= MAX_REQUEST_BLOCKS && bytes <= MAX_REQUEST_BYTES)) return { sent, limit, count, bytes };
  }
}

/** The leading blocks one request can carry; always at least one. */
function nextRequest(blocks: RawBlock[]): Fitted[] {
  const out: Fitted[] = [];
  let count = 0;
  let bytes = 0;
  for (const block of blocks.slice(0, MAX_CHILDREN)) {
    const fitted = fit(block);
    count += fitted.count;
    bytes += fitted.bytes;
    if (out.length > 0 && (count > MAX_REQUEST_BLOCKS || bytes > MAX_REQUEST_BYTES)) break;
    out.push(fitted);
  }
  return out;
}

/** Write what `trim` left out of a block that now exists as `id`. */
async function appendRemainder(id: string, block: RawBlock, limit: number, depth = 0): Promise<void> {
  const kids = childrenOf(block);
  const sendable = sendableChildren(block, limit, depth);
  const cut = (k: RawBlock): boolean => trim(k, limit, depth + 1) !== k;
  if (sendable.some(cut)) {
    const created = await notionRequest<{ results: Array<{ id: string }> }>("GET", `/blocks/${id}/children`);
    for (let i = 0; i < sendable.length; i++) {
      if (cut(sendable[i]!)) await appendRemainder(created.results[i]!.id, sendable[i]!, limit, depth + 1);
    }
  }
  if (sendable.length < kids.length) await appendAll(id, kids.slice(sendable.length), []);
}

/**
 * Split blocks for a `POST /pages`: what can be sent with it, and what has to
 * be appended after. Creating a page does not return its blocks' ids, so the
 * first part stops before any block that needs finishing afterwards.
 */
export function splitForCreate<T>(blocks: T[]): { first: T[]; rest: T[] } {
  const fitted = nextRequest(blocks as unknown as RawBlock[]);
  const partial = fitted.findIndex((f, i) => f.sent !== blocks[i]);
  const n = partial === -1 ? fitted.length : partial;
  return { first: blocks.slice(0, n), rest: blocks.slice(n) };
}

/**
 * Append blocks to a page/block in as many requests as Notion's limits need,
 * finishing any block whose children did not fit alongside it. Returns the
 * top-level blocks created.
 */
export async function appendBlocksChunked(
  parentId: string,
  blocks: unknown[],
  opts?: { after?: string },
): Promise<{ results: unknown[] }> {
  const results: unknown[] = [];
  try {
    await appendAll(parentId, blocks, results, opts?.after);
  } catch (err) {
    // Without this a failure on the second request read as "nothing happened",
    // and running the command again wrote the first hundred blocks twice.
    if (results.length === 0 || !(err instanceof NotionCliError)) throw err;
    throw new NotionCliError(
      err.code,
      `${err.message} — stopped part-way: ${results.length} of ${blocks.length} top-level blocks were already written, and what is nested in them may be incomplete.`,
      { suggestions: err.suggestions, cause: err },
    );
  }
  return { results };
}

async function appendAll(
  parentId: string,
  blocks: unknown[],
  allResults: unknown[],
  after?: string,
): Promise<void> {
  let afterId = after;
  let remaining = blocks as RawBlock[];

  while (remaining.length > 0) {
    const request = nextRequest(remaining);
    const chunk = remaining.slice(0, request.length);
    remaining = remaining.slice(chunk.length);
    const body: Record<string, unknown> = { children: request.map((f) => f.sent) };
    if (afterId) {
      body.position = { type: "after_block", after_block: { id: afterId } };
    }
    const res = await notionRequest<{ results: Array<{ id: string }> }>(
      "PATCH",
      `/blocks/${parentId}/children`,
      body,
    );
    allResults.push(...res.results);
    if (res.results.length > 0) {
      afterId = res.results[res.results.length - 1]!.id;
    }
    for (let i = 0; i < chunk.length; i++) {
      const { sent, limit } = request[i]!;
      if (sent !== chunk[i]) await appendRemainder(res.results[i]!.id, chunk[i]!, limit);
    }
  }
}

/**
 * Upload a file to Notion. Two-step process:
 *   1. POST /file_uploads (JSON) — create upload session
 *   2. POST /file_uploads/{id}/send (multipart) — send file data
 *
 * This is the only other outbound HTTP function besides notionRequest.
 * Same auth, same URL enforcement, same domain restriction.
 */
export async function notionUploadFile(
  filePath: string,
  fileName: string,
  contentType: string,
): Promise<{ id: string; status: string; [key: string]: unknown }> {
  // Step 1: create upload session
  const session = await notionRequestSingle<{ id: string; status: string; [key: string]: unknown }>(
    "POST",
    "/file_uploads",
    { file_name: fileName, content_type: contentType },
  );

  // Step 2: send file data with retry and timeout
  const { readFile } = await import("node:fs/promises");
  const fileBuffer = await readFile(filePath);

  const uploadUrl = `${API_BASE}/file_uploads/${session.id}/send`;
  if (!uploadUrl.startsWith("https://api.notion.com/")) {
    throw new NotionCliError(ErrorCode.GENERIC, "Internal error: upload URL escaped api.notion.com");
  }

  const token = await getToken();
  const timeoutMs = parseTimeoutEnv() ?? DEFAULT_TIMEOUT_MS;

  let response: Response | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const formData = new FormData();
    const blob = new Blob([fileBuffer], { type: contentType });
    formData.append("file", blob, fileName);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      response = await fetch(uploadUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Notion-Version": NOTION_VERSION,
          "User-Agent": USER_AGENT,
        },
        body: formData,
        signal: controller.signal,
        redirect: "manual",   // see notionRequestSingle: never carry the file off-host
      });
    } catch (err) {
      clearTimeout(timer);
      // Sending file data is not idempotent and no response arrived, so the part
      // may already be stored. Fail rather than risk sending it twice.
      throw new NotionCliError(
        ErrorCode.NETWORK_ERROR,
        `File upload to /file_uploads/${session.id}/send failed: ${(err as Error).message}. The upload may have partially completed.`,
        { suggestions: [NO_RETRY_HINT] },
      );
    }
    // No `finally: clearTimeout` — see notionRequestSingle. The deadline has to
    // outlive the headers so a stalled body cannot hang the upload.

    if (response.ok) {
      // Same deadline reasoning as notionRequestSingle: keep the timer alive
      // until the body has actually been read, then stop.
      try {
        return (await response.json()) as { id: string; status: string; [key: string]: unknown };
      } catch (err) {
        throw new NotionCliError(
          ErrorCode.NETWORK_ERROR,
          isAbort(err)
            ? `Upload of ${fileName} completed but the response body stalled (timed out after ${timeoutMs}ms).`
            : `Upload of ${fileName} returned a non-JSON response.`,
          { suggestions: [NO_RETRY_HINT] },
        );
      } finally {
        clearTimeout(timer);
      }
    }

    // Same reasoning as notionRequestSingle: only a 429 is provably safe to repeat.
    if (response.status !== 429 || attempt === MAX_ATTEMPTS - 1) {
      let message = `HTTP ${response.status}`;
      try {
        const errBody = (await response.json()) as { message?: string };
        if (errBody.message) message = errBody.message;
      } catch { /* non-JSON error */ }
      clearTimeout(timer);
      throw new NotionCliError(
        mapStatusToErrorCode(response.status),
        `/file_uploads/${session.id}/send: ${message}`,
        // Matches the network-error path above: the send is not repeated, so say so.
        { suggestions: [NO_RETRY_HINT] },
      );
    }

    clearTimeout(timer);
    const backoff = retryDelay(response, attempt);
    // Announce waits the user would otherwise experience as a frozen terminal.
    // Rate-limit backoff can legitimately run to a minute per attempt.
    if (backoff >= 1000 && !quietMode) {
      process.stderr.write(`notionctl: rate limited or transient error — retrying in ${Math.round(backoff / 1000)}s\n`);
    }
    await sleep(backoff);
  }

  throw new NotionCliError(
    ErrorCode.API_ERROR,
    `Upload of ${fileName} was rate limited on every attempt.`,
    { suggestions: [NO_RETRY_HINT] },
  );
}

/**
 * OAuth token exchange — POST /v1/oauth/token with Basic auth.
 * This is the only non-Bearer outbound call. Same domain restriction:
 * only api.notion.com, credentials never logged.
 */
export async function exchangeOAuthCode(
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string,
): Promise<string> {
  const url = `${API_BASE}/oauth/token`;
  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const timeoutMs = parseTimeoutEnv() ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${credentials}`,
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
      signal: controller.signal,
      // The single-use authorization code is in this body. Following a
      // redirect would hand it to whatever host the Location named.
      redirect: "manual",
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new NotionCliError(ErrorCode.NETWORK_ERROR, `OAuth token exchange timed out after ${timeoutMs}ms`);
    }
    throw new NotionCliError(
      ErrorCode.NETWORK_ERROR,
      `OAuth token exchange failed: ${describeFetchError(err)}`,
      { cause: err, suggestions: [NETWORK_HINT] },
    );
  } finally {
    clearTimeout(timer);
  }

  if (isRedirect(response)) {
    throw new NotionCliError(
      ErrorCode.NETWORK_ERROR,
      `OAuth token exchange was redirected away from api.notion.com (HTTP ${response.status}) — refusing to follow.`,
    );
  }

  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const errBody = (await response.json()) as { error?: string; message?: string };
      message = errBody.message ?? errBody.error ?? message;
    } catch { /* non-JSON error body */ }
    throw new NotionCliError(ErrorCode.AUTH_INVALID, `Token exchange failed: ${message}`);
  }

  const data = (await response.json().catch(() => {
    throw new NotionCliError(
      ErrorCode.NETWORK_ERROR,
      "OAuth token exchange returned a non-JSON response. A proxy or captive portal may be intercepting the request.",
    );
  })) as { access_token?: string };
  if (!data.access_token) {
    throw new NotionCliError(ErrorCode.AUTH_INVALID, "Token exchange response missing access_token");
  }

  return data.access_token;
}

/** Set a query parameter, replacing any value the caller already supplied. */
function setQuery(path: string, key: string, value: string): string {
  const [base, query = ""] = path.split("?", 2);
  const params = new URLSearchParams(query);
  params.set(key, value);
  return `${base}?${params.toString()}`;
}
