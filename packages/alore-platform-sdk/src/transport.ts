import type OpenAI from 'openai';

import {
  adaptLegacyFromUrlError,
  AloreProblemError,
  AloreProtocolError,
  isAloreProblem,
  parseRetryAfterMs,
  problemToError,
  unwrapAloreError,
} from './errors.js';
import { assertIdempotencyKey } from './idempotency.js';
import { assertCompatibleContract, isValidSemver } from './semver.js';
import type { AloreAuthMode, AloreRequestOptions } from './types.js';

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RESERVED_TENANCY_HEADERS = new Set([
  'x-alore-org',
  'x-org-id',
  'x-user-id',
  'x-alore-subject',
  'x-alore-data-class',
  'x-alore-grant',
]);

const DEFAULT_MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 100;
const RETRY_MAX_DELAY_MS = 2000;

export interface RetryPolicyDecision {
  allowTransientRetry: boolean;
  reason: string;
}

/** Strip reserved tenancy headers so callers cannot spoof or null out bound client tenancy. */
export function stripReservedTenancyHeaders(
  headers: Headers | Record<string, string | null | undefined> | [string, string][] | undefined,
): Record<string, string | null | undefined> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string | null | undefined> = {};
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      if (!RESERVED_TENANCY_HEADERS.has(key.toLowerCase())) {
        out[key] = value;
      }
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (Array.isArray(entry) && typeof entry[0] === 'string') {
        const [key, value] = entry as [string, string | null | undefined];
        if (!RESERVED_TENANCY_HEADERS.has(key.toLowerCase())) {
          out[key] = value;
        }
      }
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (!RESERVED_TENANCY_HEADERS.has(key.toLowerCase())) {
      out[key] = value;
    }
  }
  return out;
}

/** Linear-time trailing-slash strip (avoids polynomial `/\/+$/` regex backtracking). */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeRelativePath(urlString: string, baseURL: string): string {
  try {
    const parsed = new URL(urlString);
    const base = new URL(baseURL);
    const basePath = stripTrailingSlashes(base.pathname);
    if (parsed.pathname.startsWith(basePath)) {
      const rel = parsed.pathname.slice(basePath.length);
      return rel.startsWith('/') ? rel : `/${rel}`;
    }
    return parsed.pathname;
  } catch {
    return urlString;
  }
}

/**
 * Per-operation retry classification:
 * - Idempotent HTTP methods (`GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE`) allow transient retries.
 * - Read-only search POSTs (`/vector_stores/{id}/search`, `/search`) allow transient retries.
 * - Never auto-retries: legacy `POST /files/from_url` (unless opted in), turn creates
 *   (`POST /responses`, `POST /threads`, `POST /threads/.../runs`), streams (`text/event-stream`),
 *   tool output submissions (`.../submit_tool_outputs`), upload completions (`.../complete`),
 *   or non-idempotent POST/PATCH without a valid `Idempotency-Key`.
 * - HTTP `409` is NEVER retried regardless of operation or `Idempotency-Key`.
 */
export function classifyRetryPolicy(params: {
  method: string;
  relativePath: string;
  headers: Headers;
  allowLegacyFromUrlRetry?: boolean;
  isStreaming?: boolean;
}): RetryPolicyDecision {
  const method = params.method.toUpperCase();
  const path = stripTrailingSlashes(params.relativePath) || '/';

  if (params.isStreaming || /text\/event-stream/i.test(params.headers.get('accept') ?? '')) {
    return { allowTransientRetry: false, reason: 'streaming_operation' };
  }

  if (IDEMPOTENT_METHODS.has(method)) {
    return { allowTransientRetry: true, reason: 'idempotent_method' };
  }

  // Read-only search POSTs are safely retryable on transient 429/503/network failures.
  if (method === 'POST' && (/^\/vector_stores\/[^/]+\/search$/.test(path) || path === '/search')) {
    return { allowTransientRetry: true, reason: 'read_only_search_post' };
  }

  // Legacy from_url ignores Idempotency-Key header on older Rust -> never auto-retry unless opted in.
  if (method === 'POST' && path === '/files/from_url') {
    if (params.allowLegacyFromUrlRetry && params.headers.has('idempotency-key')) {
      return { allowTransientRetry: true, reason: 'from_url_explicit_retry_opt_in' };
    }
    return { allowTransientRetry: false, reason: 'from_url_legacy_no_auto_retry' };
  }

  // Never auto-retry turn creates, run creates, tool submissions, or upload completion.
  if (
    method === 'POST' &&
    (path === '/responses' ||
      path === '/threads' ||
      path === '/threads/runs' ||
      /^\/threads\/[^/]+\/runs$/.test(path) ||
      /^\/threads\/[^/]+\/runs\/[^/]+\/submit_tool_outputs$/.test(path) ||
      /^\/uploads\/[^/]+\/complete$/.test(path))
  ) {
    return { allowTransientRetry: false, reason: 'non_retryable_create_or_submit' };
  }

  // Numbered upload part writes (`X-Alore-Part-Number`) are idempotent per ordinal when body is replayable.
  if (
    method === 'POST' &&
    /^\/uploads\/[^/]+\/parts$/.test(path) &&
    params.headers.has('x-alore-part-number')
  ) {
    return { allowTransientRetry: true, reason: 'numbered_upload_part' };
  }

  const key = params.headers.get('idempotency-key');
  if (key && key.trim().length > 0) {
    return { allowTransientRetry: true, reason: 'keyed_post_or_patch' };
  }

  return { allowTransientRetry: false, reason: 'unkeyed_non_idempotent_method' };
}

function isNonReplayableBody(body: FetchBody | null | undefined): boolean {
  if (body == null || typeof body !== 'object') return false;
  return 'getReader' in body || Symbol.asyncIterator in body;
}

function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeRetryDelayMs(attempt: number, headers?: Headers): number {
  if (headers) {
    const retryAfterMsHeader = headers.get('retry-after-ms');
    if (retryAfterMsHeader !== null) {
      const parsed = Number(retryAfterMsHeader.trim());
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.min(parsed, RETRY_MAX_DELAY_MS);
      }
    }
    const retryAfter = parseRetryAfterMs(headers.get('retry-after') ?? undefined);
    if (retryAfter !== undefined) {
      return Math.min(retryAfter, RETRY_MAX_DELAY_MS);
    }
  }
  const exp = RETRY_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(exp, RETRY_MAX_DELAY_MS);
}

export interface TransportConfig {
  baseURL: string;
  apiKey?: string;
  authMode?: AloreAuthMode;
  grantSupplier?: () => string | Promise<string>;
  minContract: string;
  maxContract?: string;
  tenancyHeaders: Record<string, string>;
  defaultHeaders?: Record<string, string | null | undefined>;
  maxRetries?: number;
  timeout?: number;
  fetch?: typeof globalThis.fetch;
  onFeaturesEtag?: (etag: string) => void;
  onFeatureUnsupported?: () => void;
}

type FetchInit = NonNullable<Parameters<typeof globalThis.fetch>[1]>;
type FetchBody = FetchInit['body'];

export interface TransportRequestOptions extends AloreRequestOptions {
  method?: string;
  body?: unknown;
  rawBody?: FetchBody | null;
  idempotencyKey?: string;
  allowLegacyFromUrlRetry?: boolean;
  isStreaming?: boolean;
  /** Optional explicit bearer/upload-token override (used by upload session credentials). */
  authorizationOverride?: string;
  /** Optional explicit one-use `X-Alore-Grant` override (used by `redeemUploadGrant`). */
  grantOverride?: string;
}

export interface AloreTransport {
  readonly baseURL: string;
  /** Custom fetch for pure composition with `new OpenAI({ maxRetries: 0, fetch })`. */
  readonly openaiFetch: typeof globalThis.fetch;
  /** Raw HTTP request returning a validated 2xx `Response` (throws `AloreProblemError` on problem responses). */
  requestRaw(path: string, opts?: TransportRequestOptions): Promise<Response>;
  /** Typed JSON HTTP request. */
  requestJson<T>(path: string, opts?: TransportRequestOptions): Promise<T>;
  /** Execute a request with no response body required (204/200). */
  requestVoid(path: string, opts?: TransportRequestOptions): Promise<void>;
}

function mergeRequireFeaturesHeader(headers: Headers, required?: readonly string[]): void {
  if (!required || required.length === 0) return;
  const existing = headers.get('x-alore-require-features');
  const set = new Set<string>();
  if (existing) {
    for (const part of existing.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) set.add(trimmed);
    }
  }
  for (const feat of required) {
    const trimmed = feat.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  if (set.size > 0) {
    headers.set('X-Alore-Require-Features', [...set].join(','));
  }
}

export function createAloreTransport(cfg: TransportConfig): AloreTransport {
  const baseFetch = cfg.fetch ?? globalThis.fetch;
  if (typeof baseFetch !== 'function') {
    throw new TypeError('Global fetch is unavailable; provide AloreClientConfig.fetch.');
  }
  const defaultMaxRetries = cfg.maxRetries ?? DEFAULT_MAX_RETRIES;
  const cleanedDefaults = stripReservedTenancyHeaders(cfg.defaultHeaders) ?? {};

  function inspectPassiveHeaders(headers: Headers): void {
    const contractHeader = headers.get('alore-contract')?.trim();
    if (contractHeader && isValidSemver(contractHeader)) {
      assertCompatibleContract(contractHeader, cfg.minContract, cfg.maxContract);
    }
    const featuresEtag = headers.get('alore-features-etag')?.trim();
    if (featuresEtag && cfg.onFeaturesEtag) {
      cfg.onFeaturesEtag(featuresEtag);
    }
  }

  async function mapErrorResponse(
    response: Response,
    relativePath: string,
  ): Promise<{ error: AloreProblemError | null; bodyText: string }> {
    const bodyText = await response.text();
    let parsed: unknown = null;
    if (bodyText.length > 0) {
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        parsed = null;
      }
    }
    if (isAloreProblem(parsed)) {
      if (
        (parsed.status === 400 || parsed.status === 501) &&
        parsed.error.code === 'feature_unsupported'
      ) {
        cfg.onFeatureUnsupported?.();
      }
      return { error: problemToError(parsed, response.headers), bodyText };
    }
    if (relativePath === '/files/from_url') {
      const legacy = adaptLegacyFromUrlError(
        response.status,
        parsed,
        response.headers,
        relativePath,
      );
      if (legacy) {
        return { error: legacy, bodyText };
      }
    }
    return { error: null, bodyText };
  }

  async function applyAuthAndTenancy(
    headers: Headers,
    authorizationOverride?: string,
    grantOverride?: string,
  ): Promise<void> {
    // Strip any caller-provided reserved tenancy headers before injecting bound tenancy.
    for (const reserved of RESERVED_TENANCY_HEADERS) {
      headers.delete(reserved);
    }
    for (const [k, v] of Object.entries(cfg.tenancyHeaders)) {
      headers.set(k, v);
    }

    if (grantOverride !== undefined) {
      if (grantOverride.trim().length === 0 || /[\r\n]/.test(grantOverride)) {
        throw new TypeError('grantOverride must be a non-empty single-line string');
      }
      headers.delete('x-api-key');
      headers.delete('authorization');
      headers.set('X-Alore-Grant', grantOverride);
      return;
    }

    if (authorizationOverride) {
      headers.delete('x-api-key');
      headers.delete('x-alore-grant');
      headers.set('Authorization', authorizationOverride);
      return;
    }

    if (cfg.grantSupplier) {
      headers.delete('x-api-key');
      headers.delete('authorization');
      const grant = await cfg.grantSupplier();
      if (typeof grant !== 'string' || grant.trim().length === 0) {
        throw new TypeError('grantSupplier must resolve to a non-empty grant token');
      }
      headers.set('X-Alore-Grant', grant);
      return;
    }

    if (cfg.apiKey !== undefined) {
      if (cfg.authMode === 'api-key') {
        headers.delete('authorization');
        headers.set('X-API-KEY', cfg.apiKey);
      } else {
        headers.delete('x-api-key');
        headers.set('Authorization', `Bearer ${cfg.apiKey}`);
      }
    }
  }

  async function executeFetchWithRetries(
    urlString: string,
    init: FetchInit,
    control: {
      maxRetries?: number;
      allowLegacyFromUrlRetry?: boolean;
      isStreaming?: boolean;
      requireFeatures?: readonly string[];
      authorizationOverride?: string;
      grantOverride?: string;
      throwOnAloreProblem: boolean;
      timeout?: number;
    },
  ): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const relativePath = normalizeRelativePath(urlString, cfg.baseURL);
    const headers = new Headers(init.headers);

    for (const [k, v] of Object.entries(cleanedDefaults)) {
      if (v === null) {
        headers.delete(k);
      } else if (v !== undefined && !headers.has(k)) {
        headers.set(k, v);
      }
    }

    mergeRequireFeaturesHeader(headers, control.requireFeatures);
    await applyAuthAndTenancy(headers, control.authorizationOverride, control.grantOverride);

    const idemKey = headers.get('idempotency-key');
    if (idemKey !== null) {
      assertIdempotencyKey(idemKey);
    }

    const decision = classifyRetryPolicy({
      method,
      relativePath,
      headers,
      allowLegacyFromUrlRetry: control.allowLegacyFromUrlRetry,
      isStreaming: control.isStreaming,
    });
    const bodyIsNonReplayable = isNonReplayableBody(init.body);
    const maxRetries =
      decision.allowTransientRetry && !bodyIsNonReplayable
        ? Math.max(0, control.maxRetries ?? defaultMaxRetries)
        : 0;

    let attempt = 0;
    for (;;) {
      const timeoutMs = control.timeout ?? cfg.timeout;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let combinedController: AbortController | undefined;
      let effectiveSignal = init.signal ?? undefined;
      let onCallerAbort: (() => void) | undefined;

      if (timeoutMs !== undefined && timeoutMs > 0) {
        combinedController = new AbortController();
        if (init.signal?.aborted) {
          combinedController.abort(init.signal.reason);
        } else {
          onCallerAbort = () => combinedController?.abort(init.signal?.reason);
          init.signal?.addEventListener('abort', onCallerAbort, { once: true });
          timeoutId = setTimeout(
            () => combinedController?.abort(new DOMException('Request timed out', 'TimeoutError')),
            timeoutMs,
          );
        }
        effectiveSignal = combinedController.signal;
      }

      let shouldRetry = false;
      let retryDelayMs = 0;
      try {
        const fetchInit: FetchInit & { duplex?: 'half' } = {
          ...init,
          method,
          headers,
          signal: effectiveSignal,
        };
        if (bodyIsNonReplayable && fetchInit.duplex === undefined) {
          fetchInit.duplex = 'half';
        }
        const response = await baseFetch(urlString, fetchInit);

        inspectPassiveHeaders(response.headers);

        if (response.ok) {
          return response;
        }

        // HTTP 409 is NEVER retried even if Idempotency-Key is present.
        const isTransientStatus =
          response.status !== 409 && TRANSIENT_STATUSES.has(response.status);
        if (isTransientStatus && attempt < maxRetries) {
          retryDelayMs = computeRetryDelayMs(attempt, response.headers);
          // Drain error body to free underlying socket before retrying.
          await response.arrayBuffer().catch(() => {});
          shouldRetry = true;
        } else {
          const { error, bodyText } = await mapErrorResponse(response, relativePath);
          if (error && control.throwOnAloreProblem) {
            throw error;
          }

          // Reconstruct unread Response for upstream OpenAI SDK error handling.
          return new Response(bodyText, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        }
      } catch (err) {
        if (
          err instanceof AloreProblemError ||
          err instanceof AloreProtocolError ||
          init.signal?.aborted
        ) {
          throw err;
        }
        if (attempt < maxRetries) {
          retryDelayMs = computeRetryDelayMs(attempt);
          shouldRetry = true;
        } else {
          throw err;
        }
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        if (onCallerAbort) {
          init.signal?.removeEventListener('abort', onCallerAbort);
        }
      }

      if (shouldRetry) {
        await sleepWithSignal(retryDelayMs, init.signal);
        attempt += 1;
      }
    }
  }

  const openaiFetch: typeof globalThis.fetch = async (input, init) => {
    let urlString: string;
    if (typeof input === 'string') {
      urlString = input;
    } else if (input instanceof URL) {
      urlString = input.toString();
    } else {
      urlString = input.url;
    }

    const reqInit: FetchInit =
      input instanceof Request
        ? {
            method: init?.method ?? input.method,
            headers: init?.headers ?? input.headers,
            body: init?.body ?? input.body,
            signal: init?.signal ?? input.signal,
          }
        : (init ?? {});

    // Check if an OpenAI JSON request specifies stream: true so retries are disabled on streams.
    let isStreaming = false;
    if (typeof reqInit.body === 'string' && reqInit.body.includes('"stream"')) {
      try {
        const parsed = JSON.parse(reqInit.body) as { stream?: unknown };
        if (parsed && parsed.stream === true) isStreaming = true;
      } catch {
        // non-JSON body
      }
    }

    return executeFetchWithRetries(urlString, reqInit, {
      isStreaming,
      throwOnAloreProblem: true,
    });
  };

  async function requestRaw(path: string, opts: TransportRequestOptions = {}): Promise<Response> {
    const method = (opts.method ?? 'GET').toUpperCase();
    const fullUrl =
      path.startsWith('http://') || path.startsWith('https://')
        ? path
        : `${cfg.baseURL}${path.startsWith('/') ? path : `/${path}`}`;

    const headers = new Headers();
    const cleaned = stripReservedTenancyHeaders(opts.headers);
    if (cleaned) {
      for (const [k, v] of Object.entries(cleaned)) {
        if (v !== null && v !== undefined) {
          headers.set(k, v);
        }
      }
    }
    if (opts.idempotencyKey !== undefined) {
      headers.set('Idempotency-Key', assertIdempotencyKey(opts.idempotencyKey));
    }

    let bodyInit: FetchBody | null | undefined = opts.rawBody;
    if (bodyInit === undefined && opts.body !== undefined) {
      bodyInit = JSON.stringify(opts.body);
      if (!headers.has('content-type')) {
        headers.set('Content-Type', 'application/json');
      }
    }

    const response = await executeFetchWithRetries(
      fullUrl,
      {
        method,
        headers,
        body: bodyInit,
        signal: opts.signal,
      },
      {
        maxRetries: opts.maxRetries,
        allowLegacyFromUrlRetry: opts.allowLegacyFromUrlRetry,
        isStreaming: opts.isStreaming,
        requireFeatures: opts.requireFeatures,
        authorizationOverride: opts.authorizationOverride,
        grantOverride: opts.grantOverride,
        throwOnAloreProblem: true,
        timeout: opts.timeout,
      },
    );

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new AloreProtocolError(
        `http_${response.status}`,
        `Unexpected HTTP ${response.status} response from ${method} ${path}: ${text.slice(0, 200)}`,
      );
    }

    return response;
  }

  async function requestJson<T>(path: string, opts: TransportRequestOptions = {}): Promise<T> {
    const response = await requestRaw(path, opts);
    const text = await response.text();
    if (text.trim().length === 0) {
      throw new AloreProtocolError(
        'empty_json_body',
        `Expected JSON response from ${path}, received empty body.`,
      );
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new AloreProtocolError(
        'invalid_json_body',
        `Expected valid JSON response from ${path}.`,
      );
    }
  }

  async function requestVoid(path: string, opts: TransportRequestOptions = {}): Promise<void> {
    const response = await requestRaw(path, opts);
    await response.arrayBuffer().catch(() => {});
  }

  return {
    baseURL: cfg.baseURL,
    openaiFetch,
    requestRaw,
    requestJson,
    requestVoid,
  };
}

function wrapPromiseLike<T>(target: T): T {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
    return target;
  }
  const obj = target as Record<string | symbol, unknown>;
  if (typeof obj.then !== 'function') {
    return target;
  }

  return new Proxy(target as object, {
    get(inner, prop, receiver) {
      if (prop === 'then') {
        return (
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) => {
          const boundThen = (inner as PromiseLike<unknown>).then.bind(inner);
          return boundThen(onFulfilled, (reason: unknown) => {
            const mapped = unwrapAloreError(reason);
            if (onRejected) return onRejected(mapped);
            throw mapped;
          });
        };
      }
      if (prop === 'catch') {
        return (onRejected?: ((reason: unknown) => unknown) | null) => {
          const boundThen = (inner as PromiseLike<unknown>).then.bind(inner);
          return boundThen(undefined, (reason: unknown) => {
            const mapped = unwrapAloreError(reason);
            if (onRejected) return onRejected(mapped);
            throw mapped;
          });
        };
      }
      if (
        prop === Symbol.asyncIterator &&
        typeof (inner as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
      ) {
        return () => {
          const iterator = (inner as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          return {
            async next() {
              try {
                return await iterator.next();
              } catch (err) {
                throw unwrapAloreError(err);
              }
            },
            return: iterator.return?.bind(iterator),
            throw: iterator.throw?.bind(iterator),
            [Symbol.asyncIterator]() {
              return this;
            },
          };
        };
      }

      const value = Reflect.get(inner, prop, inner);
      if (typeof value === 'function') {
        return (...args: unknown[]) => wrapPromiseLike(value.apply(inner, args));
      }
      return value === inner ? receiver : value;
    },
  }) as T;
}

/**
 * Pure composition wrapper around a stock `new OpenAI(...)` instance.
 *
 * - Never subclasses `OpenAI` or overrides protected Stainless internals (`authHeaders`,
 *   `makeStatusError`, `request`), keeping compatibility across `openai` v4, v5, and v6.
 * - Preserves `client.openai instanceof OpenAI === true`.
 * - Unwraps `AloreProblemError` transported through `APIConnectionError.cause`.
 */
export function wrapOpenAIWithAlore(rawClient: OpenAI): OpenAI {
  const cache = new WeakMap<object, object>();

  function wrapObject<T extends object>(obj: T): T {
    const existing = cache.get(obj);
    if (existing) return existing as T;

    const proxy = new Proxy(obj, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            try {
              const result = value.apply(target, args);
              return wrapPromiseLike(result);
            } catch (err) {
              throw unwrapAloreError(err);
            }
          };
        }
        // Recurse into OpenAI sub-resources (files, uploads, vectorStores, chat.completions, etc.)
        if (
          value &&
          typeof value === 'object' &&
          !(value instanceof Headers) &&
          !(value instanceof URL) &&
          !Array.isArray(value) &&
          typeof prop === 'string' &&
          !prop.startsWith('_')
        ) {
          return wrapObject(value as object);
        }
        return value;
      },
    });
    cache.set(obj, proxy);
    return proxy;
  }

  return wrapObject(rawClient);
}
