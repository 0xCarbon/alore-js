import { sha256Hex } from './crypto.js';
import { AloreProblemError, AloreProtocolError } from './errors.js';
import { assertIdempotencyKey } from './idempotency.js';
import type { AloreTransport } from './transport.js';
import {
  ALORE_FILE_STATUSES,
  type AloreFileCapabilities,
  type AloreFileExtension,
  type AloreFileObject,
  type AloreFileStatusOrUnknown,
  type AloreFileStatusValue,
  type AloreRequestOptions,
  type AloreWriteOptions,
  type BrowserUploadRequest,
  type BrowserUploadSession,
  type FileFromUrlOptions,
  type FileFromUrlRequest,
  type FilePageEntry,
  type FilePagesQuery,
  type FilePagesResponse,
  type FileReadiness,
  type FileReadinessMembership,
  type FileTextResponse,
  type FileWaitForOptions,
  type RangeUploadSource,
  type ResumableUploadHandle,
  type ResumableUploadOptions,
  type StreamUploadSource,
  type UploadReceivedPart,
  type UploadSession,
  type UploadSource,
  type VectorStoreFileMembershipStatus,
} from './types.js';

export const DEFAULT_UPLOAD_PART_BYTES = 8 * 1024 * 1024; // 8 MiB aligned BLAKE3 subtree size
export const DEFAULT_UPLOAD_CONCURRENCY = 4;
export const DEFAULT_MAX_STREAM_BUFFER_BYTES = 64 * 1024 * 1024; // 64 MiB cap for unsized streams
const MIN_AIMD_CONCURRENCY = 1;
const MAX_UPLOAD_CONCURRENCY = 8;
const DEFAULT_PART_MAX_RETRIES = 3;
const DEFAULT_OFFLINE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_PART_TIMEOUT_MS = 5 * 60_000;
const MAX_OFFLINE_DELAY_MS = 5000;

const FILE_STATUS_SET = new Set<string>(ALORE_FILE_STATUSES);
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapLegacyOpenAIFileStatus(status: string | undefined): AloreFileStatusValue {
  if (status === 'processed') return 'ready';
  if (status === 'error') return 'failed';
  return 'received';
}

/**
 * Fail-closed file status projection:
 * - When `file.x_alore` is present, ONLY recognized status enum values are returned; any
 *   unrecognized or missing `x_alore.status` returns `{ status: 'unknown' }` (never upgrades
 *   to `'ready'` via legacy `file.status === 'processed'`).
 * - Legacy OpenAI status mapping applies ONLY when `file.x_alore` is absent.
 */
export function projectFileStatus(file: AloreFileObject): AloreFileExtension {
  if (file.x_alore !== undefined && file.x_alore !== null) {
    const rawStatus = file.x_alore.status;
    if (typeof rawStatus === 'string' && FILE_STATUS_SET.has(rawStatus)) {
      return { status: rawStatus as AloreFileStatusValue };
    }
    return { status: 'unknown' };
  }
  return { status: mapLegacyOpenAIFileStatus(file.status) };
}

/**
 * Project authoritative readiness without leaking deprecated `sha256` or private blob roots.
 * Unknown statuses remain `'unknown'` and never imply readiness.
 */
export function projectFileReadiness(
  file: AloreFileObject,
  membership?: FileReadinessMembership,
): FileReadiness {
  const { status } = projectFileStatus(file);
  const rawCaps = file.x_alore?.capabilities;
  let capabilities: AloreFileCapabilities | null = null;
  if (rawCaps && typeof rawCaps === 'object') {
    capabilities = {
      text: rawCaps.text === true,
      pages: rawCaps.pages === true,
      search: rawCaps.search === true,
      transcript: rawCaps.transcript === true,
    };
  }

  const out: FileReadiness = {
    fileId: file.id,
    status,
    capabilities,
  };
  if (typeof file.x_alore?.page_count === 'number' && Number.isInteger(file.x_alore.page_count)) {
    out.pageCount = file.x_alore.page_count;
  }
  if (typeof file.x_alore?.error_code === 'string' && file.x_alore.error_code.length > 0) {
    out.errorCode = file.x_alore.error_code;
  }
  if (typeof file.x_alore?.revision === 'number' && Number.isInteger(file.x_alore.revision)) {
    out.revision = file.x_alore.revision;
  }
  if (membership) {
    out.membership = membership;
  }
  return out;
}

/**
 * Validate `POST /files/from_url` inputs before transport, matching Rust `CreateFileFromUrlRequest`
 * (`url`, `sha256`, `filename`, `mime_type`, `bytes` required) and reconciling header/body
 * `idempotencyKey`.
 */
export function prepareFileFromUrlRequest(
  req: FileFromUrlRequest,
  opts?: FileFromUrlOptions,
): { body: FileFromUrlRequest; idempotencyKey?: string } {
  if (!isPlainObject(req)) {
    throw new TypeError('FileFromUrlRequest must be an object');
  }
  if (typeof req.url !== 'string' || req.url.trim().length === 0) {
    throw new TypeError('FileFromUrlRequest.url must be a non-empty URL string');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(req.url);
  } catch {
    throw new TypeError(`Invalid FileFromUrlRequest.url: ${req.url}`);
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new TypeError('FileFromUrlRequest.url must use https or http');
  }
  if (typeof req.sha256 !== 'string' || !SHA256_HEX_RE.test(req.sha256)) {
    throw new TypeError('FileFromUrlRequest.sha256 must be a 64-character hex SHA-256 digest');
  }
  if (
    typeof req.filename !== 'string' ||
    req.filename.trim().length === 0 ||
    req.filename.length > 255
  ) {
    throw new TypeError('FileFromUrlRequest.filename must be a non-empty string (<= 255 chars)');
  }
  if (typeof req.mime_type !== 'string' || req.mime_type.trim().length === 0) {
    throw new TypeError(
      'FileFromUrlRequest.mime_type is required and must be a non-empty MIME type',
    );
  }
  if (typeof req.bytes !== 'number' || !Number.isSafeInteger(req.bytes) || req.bytes <= 0) {
    throw new TypeError('FileFromUrlRequest.bytes is required and must be a positive safe integer');
  }

  const bodyKey =
    req.idempotency_key !== undefined ? assertIdempotencyKey(req.idempotency_key) : undefined;
  const optKey =
    opts?.idempotencyKey !== undefined ? assertIdempotencyKey(opts.idempotencyKey) : undefined;
  if (bodyKey !== undefined && optKey !== undefined && bodyKey !== optKey) {
    throw new TypeError(
      'Divergent idempotency keys: FileFromUrlRequest.idempotency_key and opts.idempotencyKey must match',
    );
  }
  const resolvedKey = optKey ?? bodyKey;

  const body: FileFromUrlRequest = {
    url: req.url,
    sha256: req.sha256.toLowerCase(),
    filename: req.filename,
    mime_type: req.mime_type,
    bytes: req.bytes,
    ...(req.purpose !== undefined ? { purpose: req.purpose } : {}),
    ...(resolvedKey !== undefined ? { idempotency_key: resolvedKey } : {}),
  };

  return { body, idempotencyKey: resolvedKey };
}

/**
 * Single-read parser for `GET /files/{id}/text` (never calls both `response.json()` and `response.text()`).
 */
export async function parseFileTextResponse(
  response: Response,
  fileId: string,
): Promise<FileTextResponse> {
  const rawBody = await response.text();
  const contentType = response.headers.get('content-type') ?? '';

  if (/json/i.test(contentType)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new AloreProtocolError(
        'invalid_file_text_json',
        `GET /files/${fileId}/text returned invalid JSON body.`,
      );
    }
    if (!isPlainObject(parsed) || typeof parsed.text !== 'string') {
      throw new AloreProtocolError(
        'invalid_file_text_envelope',
        `GET /files/${fileId}/text JSON response must include a string "text" field.`,
      );
    }
    const rawStatus = typeof parsed.status === 'string' ? parsed.status : undefined;
    let status: AloreFileStatusOrUnknown = 'unknown';
    if (rawStatus === undefined) {
      status = 'ready';
    } else if (FILE_STATUS_SET.has(rawStatus)) {
      status = rawStatus as AloreFileStatusValue;
    }

    const out: FileTextResponse = {
      id: typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : fileId,
      object: 'file.text',
      status,
      text: parsed.text,
    };
    if (typeof parsed.page_count === 'number' && Number.isInteger(parsed.page_count)) {
      out.page_count = parsed.page_count;
    }
    if (typeof parsed.sha256 === 'string') {
      out.sha256 = parsed.sha256;
    }
    return out;
  }

  return {
    id: fileId,
    object: 'file.text',
    status: 'ready',
    text: rawBody,
  };
}

/**
 * Validate and decode paginated `GET /files/{id}/pages` response.
 * Explicitly verifies 0-based `page_index` (`>= 0`, integer), distinct from 1-based citation `pages[]`.
 */
export function parseFilePagesResponse(raw: unknown, fileId: string): FilePagesResponse {
  if (!isPlainObject(raw)) {
    throw new AloreProtocolError(
      'invalid_file_pages_envelope',
      `GET /files/${fileId}/pages returned a non-object payload.`,
    );
  }
  if (raw.object !== undefined && raw.object !== 'file.pages') {
    throw new AloreProtocolError(
      'invalid_file_pages_object',
      `GET /files/${fileId}/pages returned unexpected object type "${String(raw.object)}".`,
    );
  }
  if (!Array.isArray(raw.pages)) {
    throw new AloreProtocolError(
      'invalid_file_pages_array',
      `GET /files/${fileId}/pages must include a "pages" array.`,
    );
  }

  const pages: FilePageEntry[] = raw.pages.map((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw new AloreProtocolError(
        'invalid_file_page_entry',
        `GET /files/${fileId}/pages entry[${idx}] must be an object.`,
      );
    }
    if (
      typeof entry.page_index !== 'number' ||
      !Number.isInteger(entry.page_index) ||
      entry.page_index < 0
    ) {
      throw new AloreProtocolError(
        'invalid_page_index',
        `GET /files/${fileId}/pages entry[${idx}].page_index must be a 0-based non-negative integer.`,
      );
    }
    if (typeof entry.text !== 'string') {
      throw new AloreProtocolError(
        'invalid_file_page_text',
        `GET /files/${fileId}/pages entry[${idx}].text must be a string.`,
      );
    }
    let layoutId = '';
    if (typeof entry.layout_id === 'string' && entry.layout_id.length > 0) {
      layoutId = entry.layout_id;
    } else if (typeof raw.layout_id === 'string') {
      layoutId = raw.layout_id;
    }
    const spans = Array.isArray(entry.spans) ? (entry.spans as Record<string, unknown>[]) : [];
    return {
      layout_id: layoutId,
      page_index: entry.page_index,
      text: entry.text,
      spans,
    };
  });

  const rawStatus = typeof raw.status === 'string' ? raw.status : undefined;
  const status: AloreFileStatusOrUnknown =
    rawStatus && FILE_STATUS_SET.has(rawStatus) ? (rawStatus as AloreFileStatusValue) : 'unknown';

  const pageCount =
    typeof raw.page_count === 'number' && Number.isInteger(raw.page_count) && raw.page_count >= 0
      ? raw.page_count
      : pages.length;

  return {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : fileId,
    object: 'file.pages',
    status,
    ...(typeof raw.layout_id === 'string' ? { layout_id: raw.layout_id } : {}),
    page_count: pageCount,
    ...(typeof raw.has_more === 'boolean' ? { has_more: raw.has_more } : {}),
    ...(raw.next_cursor !== undefined
      ? { next_cursor: typeof raw.next_cursor === 'string' ? raw.next_cursor : null }
      : {}),
    pages,
  };
}

export function buildFilePagesPath(id: string, query?: FilePagesQuery): string {
  const base = `/files/${encodeURIComponent(id)}/pages`;
  if (!query) return base;
  const params = new URLSearchParams();
  if (query.limit !== undefined) {
    if (!Number.isInteger(query.limit) || query.limit < 1) {
      throw new RangeError('FilePagesQuery.limit must be a positive integer');
    }
    params.set('limit', String(query.limit));
  }
  if (query.after !== undefined && query.after.length > 0) {
    params.set('after', query.after);
  }
  const qs = params.toString();
  return qs.length > 0 ? `${base}?${qs}` : base;
}

function mapVectorStoreFileStatus(rawStatus: unknown): VectorStoreFileMembershipStatus {
  if (rawStatus === 'completed') return 'completed';
  if (rawStatus === 'in_progress' || rawStatus === 'indexing') return 'indexing';
  if (rawStatus === 'failed' || rawStatus === 'cancelled') return 'failed';
  return 'not_attached';
}

export async function fetchFileReadiness(
  transport: AloreTransport,
  fileId: string,
  opts?: {
    vectorStoreId?: string;
    signal?: AbortSignal;
    headers?: Record<string, string | null | undefined>;
    timeout?: number;
    maxRetries?: number;
    requireFeatures?: readonly string[];
  },
): Promise<FileReadiness> {
  const file = await transport.requestJson<AloreFileObject>(
    `/files/${encodeURIComponent(fileId)}`,
    {
      method: 'GET',
      signal: opts?.signal,
      headers: opts?.headers,
      timeout: opts?.timeout,
      maxRetries: opts?.maxRetries,
      requireFeatures: opts?.requireFeatures,
    },
  );

  let membership: FileReadinessMembership | undefined;
  if (opts?.vectorStoreId) {
    try {
      const storeFile = await transport.requestJson<Record<string, unknown>>(
        `/vector_stores/${encodeURIComponent(opts.vectorStoreId)}/files/${encodeURIComponent(fileId)}`,
        {
          method: 'GET',
          signal: opts.signal,
          headers: opts.headers,
          timeout: opts.timeout,
          maxRetries: opts.maxRetries,
        },
      );
      const xAlore = isPlainObject(storeFile.x_alore) ? storeFile.x_alore : undefined;
      membership = {
        vectorStoreId: opts.vectorStoreId,
        status: mapVectorStoreFileStatus(storeFile.status),
        ...(typeof xAlore?.generation === 'number' ? { generation: xAlore.generation } : {}),
        ...(typeof xAlore?.indexed_pages === 'number'
          ? { indexedPages: xAlore.indexed_pages }
          : {}),
        ...(typeof xAlore?.total_pages === 'number' ? { totalPages: xAlore.total_pages } : {}),
      };
    } catch (err) {
      if (err instanceof AloreProblemError && err.status === 404) {
        membership = {
          vectorStoreId: opts.vectorStoreId,
          status: 'not_attached',
        };
      } else {
        throw err;
      }
    }
  }

  return projectFileReadiness(file, membership);
}

function isReadinessSatisfied(
  readiness: FileReadiness,
  target: FileWaitForOptions['target'],
): boolean {
  if (readiness.status === 'unknown') return false;
  if (target === 'text_ready') {
    if (readiness.capabilities?.text === true) return true;
    return (
      readiness.status === 'text_ready' ||
      readiness.status === 'indexing' ||
      readiness.status === 'ready'
    );
  }
  if (target === 'ready') {
    return readiness.status === 'ready';
  }
  // target === 'search_ready': requires both file readiness and completed vector store membership.
  if (readiness.status !== 'ready') return false;
  if (readiness.capabilities !== null && readiness.capabilities.search === false) return false;
  return readiness.membership?.status === 'completed';
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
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

/**
 * Wait until a file reaches `text_ready`, `ready`, or `search_ready` (which requires `vectorStoreId`
 * and checks both file capabilities and store membership completion).
 */
export async function waitForFileReadiness(
  transport: AloreTransport,
  fileId: string,
  opts: FileWaitForOptions,
): Promise<FileReadiness> {
  if (!opts || typeof opts !== 'object') {
    throw new TypeError('FileWaitForOptions is required');
  }
  if (
    opts.target === 'search_ready' &&
    (!opts.vectorStoreId || opts.vectorStoreId.trim().length === 0)
  ) {
    throw new TypeError('files.waitFor with target "search_ready" requires vectorStoreId');
  }
  if (
    typeof opts.timeoutMs !== 'number' ||
    !Number.isFinite(opts.timeoutMs) ||
    opts.timeoutMs <= 0
  ) {
    throw new RangeError('files.waitFor timeoutMs must be a positive finite number');
  }

  const deadline = Date.now() + opts.timeoutMs;
  const initialDelay = opts.pollStrategy?.initialDelayMs ?? 250;
  const maxDelay = opts.pollStrategy?.maxDelayMs ?? 5000;
  const factor = opts.pollStrategy?.factor ?? 2;
  let delay = Math.max(1, initialDelay);

  for (;;) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const readiness = await fetchFileReadiness(transport, fileId, {
      vectorStoreId: opts.vectorStoreId,
      signal: opts.signal,
    });
    opts.onUpdate?.(readiness);

    if (readiness.status === 'failed' || readiness.status === 'deleted') {
      throw new AloreProtocolError(
        `file_${readiness.status}`,
        `File ${fileId} reached terminal status "${readiness.status}"${readiness.errorCode ? ` (${readiness.errorCode})` : ''}.`,
      );
    }
    if (opts.target === 'search_ready' && readiness.membership?.status === 'failed') {
      throw new AloreProtocolError(
        'vector_store_file_failed',
        `File ${fileId} failed indexing in vector store ${opts.vectorStoreId}.`,
      );
    }

    if (isReadinessSatisfied(readiness, opts.target)) {
      return readiness;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new AloreProtocolError(
        'wait_timeout',
        `Timed out waiting for file ${fileId} to reach "${opts.target}" (last status: "${readiness.status}").`,
      );
    }

    await sleepAbortable(Math.min(delay, remaining), opts.signal);
    delay = Math.min(maxDelay, Math.round(delay * factor));
  }
}

// ---------------------------------------------------------------- resumable uploads & grant exchange

function isRangeSource(source: UploadSource): source is RangeUploadSource {
  return isPlainObject(source) && source.kind === 'range';
}

function isStreamSource(source: UploadSource): source is StreamUploadSource {
  return isPlainObject(source) && source.kind === 'stream';
}

function getRewindableSize(source: UploadSource): number | null {
  if (source instanceof Uint8Array) return source.byteLength;
  if (typeof Blob !== 'undefined' && source instanceof Blob) return source.size;
  if (isRangeSource(source)) return source.size;
  return null;
}

async function readChunkAbortable(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array }> {
  const abortError = (): unknown => signal.reason ?? new DOMException('Aborted', 'AbortError');
  if (signal.aborted) {
    reader.cancel(abortError()).catch(() => {});
    throw abortError();
  }
  const readPromise = reader.read();
  // Prevent unhandled rejections if abort wins the race and cancel/releaseLock settles readPromise later.
  readPromise.catch(() => {});
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<{ done: boolean; value?: Uint8Array }>((resolve, reject) => {
      onAbort = () => {
        const err = abortError();
        reader.cancel(err).catch(() => {});
        reject(err);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      readPromise.then(resolve, reject);
    });
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function awaitAbortable<T>(promiseOrValue: Promise<T> | T, signal: AbortSignal): Promise<T> {
  const abortError = (): unknown => signal.reason ?? new DOMException('Aborted', 'AbortError');
  if (signal.aborted) {
    if (promiseOrValue instanceof Promise) {
      promiseOrValue.catch(() => {});
    }
    throw abortError();
  }
  const promise = Promise.resolve(promiseOrValue);
  // Prevent unhandled rejections if abort wins the race and the source settles later.
  promise.catch(() => {});
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => {
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject);
    });
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Uint8Array) &&
    'getReader' in value &&
    typeof value.getReader === 'function' &&
    'cancel' in value &&
    typeof value.cancel === 'function'
  );
}

async function readSliceAsUint8Array(
  source: Blob | Uint8Array | RangeUploadSource,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  if (source instanceof Uint8Array) {
    return source.subarray(start, end);
  }
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return new Uint8Array(await awaitAbortable(source.slice(start, end).arrayBuffer(), signal));
  }
  const sliceResult = source.slice(start, end);
  // If an async range reader resolves with a stream after abort already won, cancel it best-effort.
  if (sliceResult instanceof Promise) {
    sliceResult
      .then((late) => {
        if (signal.aborted && isReadableStream(late)) {
          late.cancel(signal.reason ?? new DOMException('Aborted', 'AbortError')).catch(() => {});
        }
      })
      .catch(() => {});
  }
  const chunk = await awaitAbortable(sliceResult, signal);
  if (signal.aborted) {
    if (isReadableStream(chunk)) {
      chunk.cancel(signal.reason ?? new DOMException('Aborted', 'AbortError')).catch(() => {});
    }
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  if (chunk instanceof Uint8Array) {
    return chunk;
  }
  if (!('getReader' in chunk)) {
    return new Uint8Array(await awaitAbortable(chunk.arrayBuffer(), signal));
  }
  // ReadableStream<Uint8Array> returned by range reader
  const reader = chunk.getReader();
  const pieces: Uint8Array[] = [];
  let total = 0;
  let streamDone = false;
  try {
    for (;;) {
      const { done, value } = await readChunkAbortable(reader, signal);
      if (done) {
        streamDone = true;
        break;
      }
      if (value) {
        pieces.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    if (!streamDone) {
      const reason = signal.aborted
        ? (signal.reason ?? new DOMException('Aborted', 'AbortError'))
        : undefined;
      reader.cancel(reason).catch(() => {});
    }
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    merged.set(piece, offset);
    offset += piece.byteLength;
  }
  return merged;
}

async function readSliceAsBlob(
  source: Blob | Uint8Array | RangeUploadSource,
  start: number,
  end: number,
  mimeType: string,
  signal: AbortSignal,
): Promise<Blob> {
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return source.slice(start, end, mimeType);
  }
  const bytes = await readSliceAsUint8Array(source, start, end, signal);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: mimeType });
}

/** Off the main thread where Web Crypto exists: hashing 8 MiB in JavaScript freezes a page. */
async function sha256HexAsync(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return sha256Hex(bytes);
  const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyResumedPartIntegrity(
  uploadId: string,
  ordinal: number,
  existing: UploadReceivedPart,
  localBytes: Uint8Array,
): Promise<void> {
  if (existing.bytes !== localBytes.byteLength) {
    throw new AloreProtocolError(
      'resume_source_mismatch',
      `Upload ${uploadId} part ${ordinal} expects ${String(existing.bytes)} bytes, but local source part has ${localBytes.byteLength} bytes; start a fresh upload.`,
    );
  }
  if (typeof existing.sha256 !== 'string' || existing.sha256.trim().length === 0) {
    throw new AloreProtocolError(
      'resume_source_mismatch',
      `Upload ${uploadId} part ${ordinal} is missing x_alore.parts[].sha256 integrity digest; cannot safely reuse acknowledged part — start a fresh upload.`,
    );
  }
  const localSha256 = await sha256HexAsync(localBytes);
  if (localSha256 !== existing.sha256.trim().toLowerCase()) {
    throw new AloreProtocolError(
      'resume_source_mismatch',
      `Upload ${uploadId} part ${ordinal} content SHA-256 differs from acknowledged server part; start a fresh upload.`,
    );
  }
}

/** Create an upload and a token that lets a browser send only that upload. */
export async function createBrowserUploadSession(
  transport: AloreTransport,
  params: BrowserUploadRequest,
  opts?: AloreWriteOptions,
): Promise<BrowserUploadSession> {
  const session = await transport.requestJson<UploadSession>('/uploads', {
    method: 'POST',
    body: {
      filename: params.filename,
      mime_type: params.mimeType,
      bytes: params.bytes,
      purpose: params.purpose ?? 'assistants',
    },
    ...opts,
  });
  return issueUploadToken(transport, session.id, { ...opts, headers: opts?.headers });
}

/** Issue a new token for a pending upload, after checking that its user may still send it. */
export async function issueUploadToken(
  transport: AloreTransport,
  uploadId: string,
  opts?: AloreRequestOptions,
): Promise<BrowserUploadSession> {
  const issued = await transport.requestJson<{
    upload_token?: unknown;
    expires_at?: unknown;
    part_size_bytes?: unknown;
  }>(`/uploads/${encodeURIComponent(uploadId)}/token`, {
    method: 'POST',
    headers: opts?.headers,
    signal: opts?.signal,
    timeout: opts?.timeout,
  });
  if (
    typeof issued.upload_token !== 'string' ||
    issued.upload_token.length === 0 ||
    typeof issued.expires_at !== 'number' ||
    typeof issued.part_size_bytes !== 'number'
  ) {
    throw new AloreProtocolError(
      'invalid_upload_token_response',
      `POST /uploads/${uploadId}/token returned an invalid token envelope.`,
    );
  }
  return {
    uploadId,
    uploadToken: issued.upload_token,
    expiresAt: issued.expires_at,
    partSizeBytes: issued.part_size_bytes,
  };
}

export async function inspectUploadSession(
  transport: AloreTransport,
  uploadId: string,
  opts?: {
    signal?: AbortSignal;
    headers?: Record<string, string | null | undefined>;
    timeout?: number;
    maxRetries?: number;
    requireFeatures?: readonly string[];
    authorizationOverride?: string;
  },
): Promise<UploadSession> {
  const session = await transport.requestJson<UploadSession>(
    `/uploads/${encodeURIComponent(uploadId)}`,
    {
      method: 'GET',
      signal: opts?.signal,
      headers: opts?.headers,
      timeout: opts?.timeout,
      maxRetries: opts?.maxRetries,
      requireFeatures: opts?.requireFeatures,
      authorizationOverride: opts?.authorizationOverride,
    },
  );
  if (
    !isPlainObject(session) ||
    typeof session.id !== 'string' ||
    typeof session.status !== 'string'
  ) {
    throw new AloreProtocolError(
      'invalid_upload_session',
      `GET /uploads/${uploadId} returned an invalid upload session envelope.`,
    );
  }
  return session;
}

/**
 * Resumable 8 MiB / 4-way parallel numbered upload coordinator supporting `UploadSource`
 * (`Blob`/`File`, `Uint8Array`, range reader, or one-shot stream), `GET /uploads/{id}` recovery,
 * duplicate `part_ids` guard, and `AbortSignal` detach vs explicit `cancel()`.
 *
 * A dropped connection is retried for up to `offlineTimeoutMs`. Resending a numbered part is safe:
 * Alore answers a part it already has with the same id. Completion is not repeated blindly: the
 * upload is inspected first, since the lost answer may have been a success.
 */
export function startResumableUpload(
  transport: AloreTransport,
  source: UploadSource,
  opts: ResumableUploadOptions,
): ResumableUploadHandle {
  const partSizeBytes = opts.partSizeBytes ?? DEFAULT_UPLOAD_PART_BYTES;
  if (!Number.isSafeInteger(partSizeBytes) || partSizeBytes <= 0) {
    throw new RangeError('partSizeBytes must be a positive safe integer');
  }
  const maxStreamBufferBytes = opts.maxStreamBufferBytes ?? DEFAULT_MAX_STREAM_BUFFER_BYTES;
  if (!Number.isSafeInteger(maxStreamBufferBytes) || maxStreamBufferBytes <= 0) {
    throw new RangeError('maxStreamBufferBytes must be a positive safe integer');
  }
  const partMaxRetries = opts.partMaxRetries ?? DEFAULT_PART_MAX_RETRIES;
  if (!Number.isSafeInteger(partMaxRetries) || partMaxRetries < 0) {
    throw new RangeError('partMaxRetries must be a non-negative safe integer');
  }
  const offlineTimeoutMs = opts.offlineTimeoutMs ?? DEFAULT_OFFLINE_TIMEOUT_MS;
  if (!Number.isFinite(offlineTimeoutMs) || offlineTimeoutMs < 0) {
    throw new RangeError('offlineTimeoutMs must be a non-negative finite number');
  }
  const initialConcurrency = Math.min(
    MAX_UPLOAD_CONCURRENCY,
    Math.max(1, opts.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY),
  );

  const localAbort = new AbortController();
  let onOuterAbort: (() => void) | undefined;
  if (opts.signal) {
    if (opts.signal.aborted) {
      localAbort.abort(opts.signal.reason);
    } else {
      onOuterAbort = () => localAbort.abort(opts.signal?.reason);
      opts.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  let activeUploadId: string | undefined = opts.uploadId;
  let { uploadToken } = opts;
  let resolveUploadId!: (id: string) => void;
  let rejectUploadId!: (err: unknown) => void;
  const uploadIdPromise = new Promise<string>((resolve, reject) => {
    resolveUploadId = resolve;
    rejectUploadId = reject;
  });
  // Avoid unhandled rejection if caller awaits `result` directly.
  uploadIdPromise.catch(() => {});

  const authHeaderForUpload = (): string | undefined =>
    uploadToken ? `Bearer ${uploadToken}` : undefined;

  let refreshing: Promise<void> | undefined;
  /** Parts fail together when the token expires; they share one refresh. */
  function refreshToken(uploadId: string): Promise<void> {
    refreshing ??= (async () => {
      try {
        uploadToken = await opts.refreshUploadToken!(uploadId);
      } finally {
        refreshing = undefined;
      }
    })();
    return refreshing;
  }

  async function withUploadTokenRefresh<T>(fn: () => Promise<T>): Promise<T> {
    const usedToken = uploadToken;
    try {
      return await fn();
    } catch (err) {
      const rejected =
        err instanceof AloreProblemError && (err.status === 401 || err.status === 403);
      if (!rejected || !activeUploadId || !opts.refreshUploadToken) throw err;
      if (uploadToken === usedToken) await refreshToken(activeUploadId);
      return fn();
    }
  }

  /** How long to wait before trying again after `err`, or `null` to give up. */
  function createRetryPolicy(): (err: unknown) => number | null {
    let attempt = 0;
    let offlineSince: number | undefined;
    return (err) => {
      if (localAbort.signal.aborted || err instanceof AloreProtocolError) return null;
      if (!(err instanceof AloreProblemError)) {
        // No answer at all: the connection dropped or timed out.
        offlineSince ??= Date.now();
        if (Date.now() - offlineSince >= offlineTimeoutMs) return null;
        attempt += 1;
        return Math.min(MAX_OFFLINE_DELAY_MS, 250 * 2 ** (attempt - 1));
      }
      if (offlineSince !== undefined) {
        offlineSince = undefined;
        attempt = 0;
      }
      const transient =
        [408, 429, 500, 502, 503, 504].includes(Number(err.status)) ||
        // Our own earlier request, still being stored.
        err.problem.error.code === 'part_upload_in_flight';
      if (!transient || attempt >= partMaxRetries) return null;
      attempt += 1;
      if (err.retryAfterMs !== undefined && Number.isFinite(err.retryAfterMs)) {
        return Math.min(5000, Math.max(0, err.retryAfterMs));
      }
      return Math.min(2000, 50 * 2 ** (attempt - 1));
    };
  }

  async function withRetries<T>(fn: () => Promise<T>): Promise<T> {
    const nextDelay = createRetryPolicy();
    for (;;) {
      try {
        return await fn();
      } catch (err) {
        const delayMs = nextDelay(err);
        if (delayMs === null) throw err;
        await sleepAbortable(delayMs, localAbort.signal);
      }
    }
  }

  async function uploadSinglePart(
    uploadId: string,
    partNumber: number,
    blob: Blob,
  ): Promise<string> {
    const form = new FormData();
    form.append('data', blob, `${opts.filename}.part${partNumber}`);
    const partRes = await withUploadTokenRefresh(() =>
      transport.requestJson<{ id: string }>(`/uploads/${encodeURIComponent(uploadId)}/parts`, {
        method: 'POST',
        headers: { 'X-Alore-Part-Number': String(partNumber) },
        rawBody: form,
        maxRetries: 0, // The part coordinator owns retries and slice reopening.
        timeout: opts.partTimeoutMs ?? DEFAULT_PART_TIMEOUT_MS,
        signal: localAbort.signal,
        authorizationOverride: authHeaderForUpload(),
      }),
    );
    if (!partRes || typeof partRes.id !== 'string' || partRes.id.length === 0) {
      throw new AloreProtocolError(
        'invalid_upload_part_response',
        `POST /uploads/${uploadId}/parts did not return a valid part id.`,
      );
    }
    return partRes.id;
  }

  async function completeSession(
    uploadId: string,
    orderedPartIds: string[],
  ): Promise<{ uploadId: string; fileId: string; file?: AloreFileObject }> {
    // Guard against duplicate part_ids before sending completion manifest.
    const seen = new Set<string>();
    for (const partId of orderedPartIds) {
      if (seen.has(partId)) {
        throw new AloreProtocolError(
          'duplicate_part_id',
          `Refusing to complete upload ${uploadId} with duplicate part_id "${partId}".`,
        );
      }
      seen.add(partId);
    }

    let unanswered = false;
    const completed = await withRetries(async () => {
      if (unanswered) {
        const current = await inspect(uploadId);
        if (current.status !== 'pending') return current;
      }
      unanswered = true;
      try {
        return await withUploadTokenRefresh(() =>
          transport.requestJson<UploadSession>(
            `/uploads/${encodeURIComponent(uploadId)}/complete`,
            {
              method: 'POST',
              body: { part_ids: orderedPartIds },
              maxRetries: 0,
              signal: localAbort.signal,
              authorizationOverride: authHeaderForUpload(),
            },
          ),
        );
      } catch (err) {
        // Browsers resend a request by themselves when a reused connection resets, so a conflict
        // can mean that the first copy completed the upload.
        if (err instanceof AloreProblemError && err.status === 409) {
          const current = await inspect(uploadId);
          if (current.status === 'completed') return current;
        }
        throw err;
      }
    });
    return completedResult(completed);
  }

  function inspect(uploadId: string): Promise<UploadSession> {
    return withUploadTokenRefresh(() =>
      inspectUploadSession(transport, uploadId, {
        signal: localAbort.signal,
        maxRetries: 0,
        authorizationOverride: authHeaderForUpload(),
      }),
    );
  }

  function completedResult(session: UploadSession): {
    uploadId: string;
    fileId: string;
    file?: AloreFileObject;
  } {
    if (session.status !== 'completed') {
      throw new AloreProtocolError(
        `upload_${session.status}`,
        `Upload ${session.id} is ${session.status} and cannot be completed.`,
      );
    }
    const fileId = session.file?.id ?? session.file_id;
    if (!fileId) {
      throw new AloreProtocolError(
        'missing_completed_file_id',
        `Completed upload ${session.id} did not return a committed file id.`,
      );
    }
    return { uploadId: session.id, fileId, ...(session.file ? { file: session.file } : {}) };
  }

  async function openOrResumeSession(
    totalBytes: number,
    purpose: string,
  ): Promise<
    | {
        completed: true;
        result: { uploadId: string; fileId: string; file?: AloreFileObject };
      }
    | {
        completed: false;
        session: UploadSession;
        ackedByOrdinal: Map<number, UploadReceivedPart>;
      }
  > {
    let session: UploadSession;
    const ackedByOrdinal = new Map<number, UploadReceivedPart>();

    if (opts.uploadId) {
      const { uploadId } = opts;
      session = await withRetries(async () => {
        // After a page reload only the upload id is known.
        if (!uploadToken && opts.refreshUploadToken) await refreshToken(uploadId);
        return inspect(uploadId);
      });
      activeUploadId = session.id;
      resolveUploadId(session.id);

      if (session.status === 'completed') {
        return { completed: true, result: completedResult(session) };
      }
      if (session.status !== 'pending') {
        throw new AloreProtocolError(
          `upload_${session.status}`,
          `Upload ${session.id} is ${session.status} and cannot be resumed.`,
        );
      }
      if (session.bytes !== totalBytes) {
        throw new AloreProtocolError(
          'upload_source_mismatch',
          `Upload ${session.id} expects ${session.bytes} bytes, but provided source has ${totalBytes} bytes; start a fresh upload.`,
        );
      }
      for (const received of session.x_alore?.parts ?? []) {
        const ordinal = received.part_ordinal ?? received.part_number;
        ackedByOrdinal.set(ordinal, received);
      }
    } else {
      session = await transport.requestJson<UploadSession>('/uploads', {
        method: 'POST',
        idempotencyKey: opts.idempotencyKey,
        signal: localAbort.signal,
        body: {
          filename: opts.filename,
          mime_type: opts.mimeType,
          bytes: totalBytes,
          purpose,
        },
      });
      activeUploadId = session.id;
      resolveUploadId(session.id);
    }

    return { completed: false, session, ackedByOrdinal };
  }

  async function uploadBufferPartWithRetry(
    uploadId: string,
    ordinal: number,
    bytes: Uint8Array,
  ): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: opts.mimeType });
    return withRetries(() => uploadSinglePart(uploadId, ordinal, blob));
  }

  async function runSizedStream(
    streamSource: StreamUploadSource,
    declaredBytes: number,
    purpose: string,
  ): Promise<{ uploadId: string; fileId: string; file?: AloreFileObject }> {
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0) {
      throw new TypeError('StreamUploadSource.size must be a non-negative safe integer');
    }

    const opened = await openOrResumeSession(declaredBytes, purpose);
    if (opened.completed) {
      return opened.result;
    }
    const { session, ackedByOrdinal } = opened;
    const totalParts = Math.max(1, Math.ceil(declaredBytes / partSizeBytes));
    const orderedPartIds: string[] = [];
    let uploadedBytes = 0;
    let totalStreamed = 0;
    let nextOrdinal = 1;

    // Single bounded accumulator of at most `partSizeBytes` bytes — keeps peak memory O(partSizeBytes).
    let pendingChunks: Uint8Array[] = [];
    let pendingLength = 0;

    const flushPart = async (partBytes: Uint8Array): Promise<void> => {
      const ordinal = nextOrdinal;
      nextOrdinal += 1;
      const existing = ackedByOrdinal.get(ordinal);
      if (existing) {
        await verifyResumedPartIntegrity(session.id, ordinal, existing, partBytes);
        orderedPartIds.push(existing.id);
        uploadedBytes += partBytes.byteLength;
      } else {
        const partId = await uploadBufferPartWithRetry(session.id, ordinal, partBytes);
        orderedPartIds.push(partId);
        uploadedBytes += partBytes.byteLength;
      }
      opts.onProgress?.({
        uploadId: session.id,
        uploadedBytes,
        totalBytes: declaredBytes,
        completedParts: orderedPartIds.length,
        totalParts,
      });
    };

    const mergePendingWithPrefix = (prefix: Uint8Array): Uint8Array => {
      const combined = new Uint8Array(pendingLength + prefix.byteLength);
      let offset = 0;
      for (const piece of pendingChunks) {
        combined.set(piece, offset);
        offset += piece.byteLength;
      }
      if (prefix.byteLength > 0) {
        combined.set(prefix, offset);
      }
      pendingChunks = [];
      pendingLength = 0;
      return combined;
    };

    const reader = streamSource.stream.getReader();
    let streamDone = false;
    try {
      for (;;) {
        const { done, value } = await readChunkAbortable(reader, localAbort.signal);
        if (done) {
          streamDone = true;
          break;
        }
        if (value && value.byteLength > 0) {
          totalStreamed += value.byteLength;
          if (totalStreamed > declaredBytes) {
            reader.cancel().catch(() => {});
            throw new AloreProtocolError(
              'stream_length_mismatch',
              `Stream yielded more than declared size ${declaredBytes} bytes.`,
            );
          }

          let cursor = 0;
          while (cursor < value.byteLength) {
            const remainingInChunk = value.byteLength - cursor;
            const needed = partSizeBytes - pendingLength;
            if (remainingInChunk >= needed) {
              const slice = value.subarray(cursor, cursor + needed);
              cursor += needed;
              const partBytes = pendingLength > 0 ? mergePendingWithPrefix(slice) : slice;
              await flushPart(partBytes);
            } else {
              const tail = value.subarray(cursor);
              pendingChunks.push(tail);
              pendingLength += tail.byteLength;
              cursor = value.byteLength;
            }
          }
        }
      }
    } finally {
      if (!streamDone) {
        const reason = localAbort.signal.aborted
          ? (localAbort.signal.reason ?? new DOMException('Aborted', 'AbortError'))
          : undefined;
        reader.cancel(reason).catch(() => {});
      }
      reader.releaseLock();
    }

    if (totalStreamed !== declaredBytes) {
      throw new AloreProtocolError(
        'stream_length_mismatch',
        `Stream yielded ${totalStreamed} bytes but declared size ${declaredBytes}.`,
      );
    }

    if (pendingLength > 0) {
      await flushPart(mergePendingWithPrefix(new Uint8Array(0)));
    } else if (declaredBytes === 0 && orderedPartIds.length === 0) {
      await flushPart(new Uint8Array(0));
    }

    return completeSession(session.id, orderedPartIds);
  }

  async function run(): Promise<{ uploadId: string; fileId: string; file?: AloreFileObject }> {
    const purpose = opts.purpose ?? 'assistants';

    if (isStreamSource(source)) {
      if (source.size !== undefined) {
        return runSizedStream(source, source.size, purpose);
      }
      // Unsized one-shot stream: enforce explicit upper cap so memory stays bounded.
      const chunks: Uint8Array[] = [];
      let totalSize = 0;
      const reader = source.stream.getReader();
      let streamDone = false;
      try {
        for (;;) {
          const { done, value } = await readChunkAbortable(reader, localAbort.signal);
          if (done) {
            streamDone = true;
            break;
          }
          if (value && value.byteLength > 0) {
            if (totalSize + value.byteLength > maxStreamBufferBytes) {
              reader.cancel().catch(() => {});
              throw new AloreProtocolError(
                'stream_buffer_limit_exceeded',
                `Unsized stream exceeded maxStreamBufferBytes (${maxStreamBufferBytes} bytes); provide StreamUploadSource.size or use a rewindable RangeUploadSource/Blob.`,
              );
            }
            chunks.push(value);
            totalSize += value.byteLength;
          }
        }
      } finally {
        if (!streamDone) {
          const reason = localAbort.signal.aborted
            ? (localAbort.signal.reason ?? new DOMException('Aborted', 'AbortError'))
            : undefined;
          reader.cancel(reason).catch(() => {});
        }
        reader.releaseLock();
      }
      const merged = new Uint8Array(totalSize);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.byteLength;
      }
      return runRewindable(merged, purpose);
    }

    return runRewindable(source, purpose);
  }

  async function runRewindable(
    rewindable: Blob | Uint8Array | RangeUploadSource,
    purpose: string,
  ): Promise<{ uploadId: string; fileId: string; file?: AloreFileObject }> {
    const totalBytes = getRewindableSize(rewindable);
    if (totalBytes === null || !Number.isSafeInteger(totalBytes) || totalBytes < 0) {
      throw new TypeError('UploadSource must provide a non-negative safe integer byte size');
    }

    const opened = await openOrResumeSession(totalBytes, purpose);
    if (opened.completed) {
      return opened.result;
    }
    const { session, ackedByOrdinal } = opened;

    const totalParts = Math.max(1, Math.ceil(totalBytes / partSizeBytes));
    const partIdsByOrdinal = new Map<number, string>();
    const missingOrdinals: number[] = [];
    let uploadedBytes = 0;

    for (let ordinal = 1; ordinal <= totalParts; ordinal += 1) {
      const start = (ordinal - 1) * partSizeBytes;
      const end = Math.min(totalBytes, start + partSizeBytes);
      const existing = ackedByOrdinal.get(ordinal);
      if (existing) {
        const localSlice = await readSliceAsUint8Array(rewindable, start, end, localAbort.signal);
        await verifyResumedPartIntegrity(session.id, ordinal, existing, localSlice);
        partIdsByOrdinal.set(ordinal, existing.id);
        uploadedBytes += localSlice.byteLength;
      } else {
        missingOrdinals.push(ordinal);
      }
    }

    let currentConcurrency = Math.min(initialConcurrency, Math.max(1, missingOrdinals.length));
    let consecutiveOk = 0;
    let inFlight = 0;
    let fatalError: unknown = null;
    let hasFatalError = false;
    const waiters: Array<() => void> = [];

    const notifyWaiters = (): void => {
      while (
        waiters.length > 0 &&
        (hasFatalError || localAbort.signal.aborted || inFlight < currentConcurrency)
      ) {
        const wake = waiters.shift();
        wake?.();
      }
    };

    const onLocalAbort = (): void => {
      notifyWaiters();
    };
    localAbort.signal.addEventListener('abort', onLocalAbort, { once: true });

    const acquireSlot = async (): Promise<void> => {
      while (!hasFatalError && !localAbort.signal.aborted && inFlight >= currentConcurrency) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      if (localAbort.signal.aborted) {
        throw localAbort.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      if (hasFatalError) {
        throw fatalError;
      }
      inFlight += 1;
    };

    const releaseSlot = (): void => {
      inFlight = Math.max(0, inFlight - 1);
      notifyWaiters();
    };

    const uploadOrdinalWithAimd = async (ordinal: number): Promise<void> => {
      const start = (ordinal - 1) * partSizeBytes;
      const end = Math.min(totalBytes, start + partSizeBytes);
      const nextDelay = createRetryPolicy();
      let holdingSlot = true;

      try {
        for (;;) {
          if (localAbort.signal.aborted) {
            throw localAbort.signal.reason ?? new DOMException('Aborted', 'AbortError');
          }
          const blob = await readSliceAsBlob(
            rewindable,
            start,
            end,
            opts.mimeType,
            localAbort.signal,
          );
          try {
            const partId = await uploadSinglePart(session.id, ordinal, blob);
            partIdsByOrdinal.set(ordinal, partId);
            uploadedBytes += end - start;
            consecutiveOk += 1;
            if (consecutiveOk >= 2 && currentConcurrency < initialConcurrency) {
              currentConcurrency += 1;
              consecutiveOk = 0;
              notifyWaiters();
            }
            opts.onProgress?.({
              uploadId: session.id,
              uploadedBytes,
              totalBytes,
              completedParts: partIdsByOrdinal.size,
              totalParts,
            });
            return;
          } catch (err) {
            const delayMs = nextDelay(err);
            if (delayMs === null) throw err;
            consecutiveOk = 0;
            currentConcurrency = Math.max(MIN_AIMD_CONCURRENCY, Math.floor(currentConcurrency / 2));
            holdingSlot = false;
            releaseSlot();
            await sleepAbortable(delayMs, localAbort.signal);
            await acquireSlot();
            holdingSlot = true;
          }
        }
      } catch (err) {
        if (!hasFatalError) {
          hasFatalError = true;
          fatalError = err;
          notifyWaiters();
        }
        throw err;
      } finally {
        if (holdingSlot) {
          releaseSlot();
        }
      }
    };

    try {
      const activeTasks: Promise<void>[] = [];
      try {
        for (const ordinal of missingOrdinals) {
          await acquireSlot();
          const task = uploadOrdinalWithAimd(ordinal);
          task.catch(() => {});
          activeTasks.push(task);
        }
      } finally {
        await Promise.allSettled(activeTasks);
      }
      if (hasFatalError) {
        throw fatalError;
      }
      if (localAbort.signal.aborted) {
        throw localAbort.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
    } finally {
      localAbort.signal.removeEventListener('abort', onLocalAbort);
    }

    const orderedPartIds: string[] = [];
    for (let ordinal = 1; ordinal <= totalParts; ordinal += 1) {
      const partId = partIdsByOrdinal.get(ordinal);
      if (!partId) {
        throw new AloreProtocolError(
          'missing_upload_part',
          `Missing acknowledged part_id for ordinal ${ordinal} of upload ${session.id}.`,
        );
      }
      orderedPartIds.push(partId);
    }

    return completeSession(session.id, orderedPartIds);
  }

  const result = run()
    .catch((err) => {
      if (!activeUploadId) {
        rejectUploadId(err);
      }
      throw err;
    })
    .finally(() => {
      if (onOuterAbort && opts.signal) {
        opts.signal.removeEventListener('abort', onOuterAbort);
      }
    });

  return {
    uploadIdPromise,
    result,
    detach() {
      localAbort.abort(new DOMException('Upload detached locally', 'AbortError'));
    },
    async cancel() {
      localAbort.abort(new DOMException('Upload cancelled', 'AbortError'));
      const id = activeUploadId;
      if (!id) return;
      await transport.requestJson<UploadSession>(`/uploads/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        maxRetries: 0,
        authorizationOverride: authHeaderForUpload(),
      });
    },
  };
}
