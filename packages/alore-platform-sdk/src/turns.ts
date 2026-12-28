import { AloreProblemError, AloreProtocolError } from './errors.js';
import { sleepAbortable } from './files.js';
import type { AloreTransport } from './transport.js';
import type {
  AloreRequestOptions,
  AssistantsAnswerExtension,
  CitationOffsetUnit,
  NormalizedCitation,
  RawFileCitationAnnotation,
  ResolveFileFn,
  SearchHit,
  SearchResponse,
  SSEFrame,
  StreamTurnRequest,
  TurnHandle,
  TurnOutputItemState,
  TurnState,
  VectorStoreSearchPage,
  VectorStoreSearchPaginationOptions,
  VectorStoreSearchParams,
  VectorStoreSearchResultItem,
} from './types.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------- Raw SSE Stream Parser

/**
 * Chunk-safe raw SSE byte-stream parser (handles split multi-byte UTF-8 sequences, `\r\n` / `\n`,
 * `id:`, `event:`, multi-line `data:`, and `retry:`). Never relies on `openai`'s
 * `responses.stream().finalResponse()`.
 */
export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SSEFrame, void, void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';
  let eventName: string | undefined;
  let eventId: string | undefined;
  let retryMs: number | undefined;
  let dataLines: string[] = [];

  const flushFrame = (): SSEFrame | null => {
    if (dataLines.length === 0 && eventName === undefined && eventId === undefined) {
      return null;
    }
    const frame: SSEFrame = {
      ...(eventId !== undefined ? { id: eventId } : {}),
      ...(eventName !== undefined ? { event: eventName } : {}),
      data: dataLines.join('\n'),
      ...(retryMs !== undefined ? { retry: retryMs } : {}),
    };
    eventName = undefined;
    eventId = undefined;
    retryMs = undefined;
    dataLines = [];
    return frame;
  };

  const processLine = (rawLine: string): SSEFrame | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      return flushFrame();
    }
    if (line.startsWith(':')) {
      return null; // SSE comment / keepalive
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      eventName = value;
    } else if (field === 'id') {
      if (!value.includes('\0')) eventId = value;
    } else if (field === 'data') {
      dataLines.push(value);
    } else if (field === 'retry') {
      if (/^\d+$/.test(value)) retryMs = Number(value);
    }
    return null;
  };

  try {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const frame = processLine(line);
        if (frame) yield frame;
        newlineIndex = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      const trailingLines = buffer.split('\n');
      for (const line of trailingLines) {
        const frame = processLine(line);
        if (frame) yield frame;
      }
    }
    const trailing = flushFrame();
    if (trailing && trailing.data.length > 0) {
      yield trailing;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors on already closed streams
    }
    reader.releaseLock();
  }
}

// ---------------------------------------------------------------- Turn Reducer

export interface TurnReducer {
  readonly state: TurnState;
  applyFrame(frame: SSEFrame): { id?: string; event?: string; data: unknown } | null;
  finalizeOnEOF(): TurnState;
  reconcileSnapshot(snapshot: Record<string, unknown>): TurnState;
}

function getOrCreateItem(
  items: Map<number, TurnOutputItemState>,
  outputIndex: number,
  defaults?: { itemId?: string; type?: string; callId?: string; name?: string },
): TurnOutputItemState {
  let item = items.get(outputIndex);
  if (!item) {
    item = {
      outputIndex,
      itemId: defaults?.itemId,
      type: defaults?.type ?? 'message',
      callId: defaults?.callId,
      name: defaults?.name,
      argumentsText: '',
      parts: new Map(),
    };
    items.set(outputIndex, item);
  } else {
    if (defaults?.itemId) item.itemId = defaults.itemId;
    if (defaults?.type) item.type = defaults.type;
    if (defaults?.callId) item.callId = defaults.callId;
    if (defaults?.name) item.name = defaults.name;
  }
  return item;
}

function getOrCreatePart(item: TurnOutputItemState, contentIndex: number) {
  let part = item.parts.get(contentIndex);
  if (!part) {
    part = { contentIndex, text: '', annotations: [] };
    item.parts.set(contentIndex, part);
  }
  return part;
}

function isTerminalStatus(status: TurnState['status']): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'incomplete' ||
    status === 'cancelled'
  );
}

/**
 * Shared TypeScript turn reducer consuming raw SSE frames.
 * - Clean EOF without a terminal event transitions to `'interrupted'` (never `'completed'` or `in_progress`).
 * - `response.failed` transitions to `'failed'` with the event's error payload.
 * - Tracks `Last-Event-ID`, sequence numbers, output/content part identities, tool calls (`call_id`),
 *   and streamed citation/grounding annotation revisions (`annotation.added` & `x_alore.annotation.updated`).
 */
export function createTurnReducer(): TurnReducer {
  const state: TurnState = {
    status: 'in_progress',
    sequenceGapDetected: false,
    items: new Map(),
    rawEvents: [],
  };

  function reconcileSnapshot(snapshot: Record<string, unknown>): TurnState {
    if (typeof snapshot.id === 'string' && snapshot.id.length > 0) {
      state.responseId = snapshot.id;
    }
    state.finalResponse = snapshot;
    state.sequenceGapDetected = false;

    const { status } = snapshot;
    if (
      status === 'completed' ||
      status === 'failed' ||
      status === 'incomplete' ||
      status === 'cancelled' ||
      status === 'in_progress'
    ) {
      state.status = status;
    }
    if (snapshot.error !== undefined && snapshot.error !== null) {
      state.error = snapshot.error;
    }

    if (Array.isArray(snapshot.output)) {
      state.items.clear();
      snapshot.output.forEach((rawItem, outputIndex) => {
        if (!isPlainObject(rawItem)) return;
        const item = getOrCreateItem(state.items, outputIndex, {
          itemId: typeof rawItem.id === 'string' ? rawItem.id : undefined,
          type: typeof rawItem.type === 'string' ? rawItem.type : 'message',
          callId: typeof rawItem.call_id === 'string' ? rawItem.call_id : undefined,
          name: typeof rawItem.name === 'string' ? rawItem.name : undefined,
        });
        if (typeof rawItem.arguments === 'string') {
          item.argumentsText = rawItem.arguments;
        }
        if (Array.isArray(rawItem.content)) {
          rawItem.content.forEach((rawPart, contentIndex) => {
            if (!isPlainObject(rawPart)) return;
            const part = getOrCreatePart(item, contentIndex);
            if (typeof rawPart.text === 'string') part.text = rawPart.text;
            if (Array.isArray(rawPart.annotations)) {
              part.annotations = rawPart.annotations as RawFileCitationAnnotation[];
            }
          });
        }
      });
    }
    return state;
  }

  function applyFrame(frame: SSEFrame): { id?: string; event?: string; data: unknown } | null {
    if (frame.id !== undefined) {
      state.lastEventId = frame.id;
    }
    if (frame.data === '[DONE]' || frame.data.trim().length === 0) {
      return null;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(frame.data);
    } catch {
      throw new AloreProtocolError(
        'invalid_sse_json',
        `SSE frame "${frame.event ?? 'message'}" contained invalid JSON.`,
      );
    }

    const record = { id: frame.id, event: frame.event, data: payload };
    state.rawEvents.push(record);

    if (!isPlainObject(payload)) return record;
    const type = typeof payload.type === 'string' ? payload.type : frame.event;

    if (typeof payload.sequence_number === 'number' && Number.isInteger(payload.sequence_number)) {
      const seq = payload.sequence_number;
      if (state.lastSequenceNumber !== undefined) {
        if (seq <= state.lastSequenceNumber) {
          // Duplicate / reordered replay event: do not double-apply deltas.
          return record;
        }
        if (seq > state.lastSequenceNumber + 1) {
          state.sequenceGapDetected = true;
        }
      }
      state.lastSequenceNumber = seq;
    }

    if (isPlainObject(payload.response)) {
      const resp = payload.response;
      if (typeof resp.id === 'string' && resp.id.length > 0) {
        state.responseId = resp.id;
      }
    }

    if (type === 'error') {
      state.status = 'failed';
      state.error = payload.error;
      return record;
    }

    // Terminal events always reconcile regardless of prior gaps.
    if (type === 'response.completed') {
      if (isPlainObject(payload.response)) {
        reconcileSnapshot({ ...payload.response, status: 'completed' });
      } else {
        state.status = 'completed';
      }
      return record;
    }

    if (type === 'response.failed') {
      if (isPlainObject(payload.response)) {
        reconcileSnapshot({ ...payload.response, status: 'failed' });
      } else {
        state.status = 'failed';
      }
      if (payload.error !== undefined) {
        state.error = payload.error;
      }
      return record;
    }

    if (type === 'response.incomplete') {
      if (isPlainObject(payload.response)) {
        reconcileSnapshot({ ...payload.response, status: 'incomplete' });
      } else {
        state.status = 'incomplete';
      }
      return record;
    }

    if (state.sequenceGapDetected) {
      // Suspend incremental projection until a verified terminal/snapshot arrives.
      return record;
    }

    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : 0;
      const rawItem = isPlainObject(payload.item) ? payload.item : undefined;
      const item = getOrCreateItem(state.items, outputIndex, {
        itemId: typeof rawItem?.id === 'string' ? rawItem.id : undefined,
        type: typeof rawItem?.type === 'string' ? rawItem.type : undefined,
        callId: typeof rawItem?.call_id === 'string' ? rawItem.call_id : undefined,
        name: typeof rawItem?.name === 'string' ? rawItem.name : undefined,
      });
      if (typeof rawItem?.arguments === 'string') {
        item.argumentsText = rawItem.arguments;
      }
      return record;
    }

    if (type === 'response.output_text.delta') {
      const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : 0;
      const contentIndex = typeof payload.content_index === 'number' ? payload.content_index : 0;
      const item = getOrCreateItem(state.items, outputIndex, {
        itemId: typeof payload.item_id === 'string' ? payload.item_id : undefined,
      });
      const part = getOrCreatePart(item, contentIndex);
      if (typeof payload.delta === 'string') {
        part.text += payload.delta;
      }
      return record;
    }

    if (type === 'response.output_text.done') {
      const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : 0;
      const contentIndex = typeof payload.content_index === 'number' ? payload.content_index : 0;
      const item = getOrCreateItem(state.items, outputIndex, {
        itemId: typeof payload.item_id === 'string' ? payload.item_id : undefined,
      });
      const part = getOrCreatePart(item, contentIndex);
      if (typeof payload.text === 'string') {
        part.text = payload.text;
      }
      return record;
    }

    if (type === 'response.function_call_arguments.delta') {
      const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : 0;
      const item = getOrCreateItem(state.items, outputIndex, {
        itemId: typeof payload.item_id === 'string' ? payload.item_id : undefined,
        type: 'function_call',
      });
      if (typeof payload.delta === 'string') {
        item.argumentsText += payload.delta;
      }
      return record;
    }

    if (type === 'response.function_call_arguments.done') {
      const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : 0;
      const item = getOrCreateItem(state.items, outputIndex, {
        itemId: typeof payload.item_id === 'string' ? payload.item_id : undefined,
        type: 'function_call',
      });
      if (typeof payload.arguments === 'string') {
        item.argumentsText = payload.arguments;
      }
      return record;
    }

    if (
      type === 'response.output_text.annotation.added' ||
      type === 'response.x_alore.annotation.updated'
    ) {
      const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : 0;
      const contentIndex = typeof payload.content_index === 'number' ? payload.content_index : 0;
      const item = getOrCreateItem(state.items, outputIndex, {
        itemId: typeof payload.item_id === 'string' ? payload.item_id : undefined,
      });
      const part = getOrCreatePart(item, contentIndex);
      const annotation = payload.annotation as RawFileCitationAnnotation | undefined;
      if (annotation && typeof annotation === 'object') {
        const annotationIndex =
          typeof payload.annotation_index === 'number' && payload.annotation_index >= 0
            ? payload.annotation_index
            : -1;
        if (
          type === 'response.x_alore.annotation.updated' &&
          annotationIndex >= 0 &&
          annotationIndex < part.annotations.length
        ) {
          part.annotations[annotationIndex] = annotation;
        } else {
          part.annotations.push(annotation);
        }
      }
      return record;
    }

    return record;
  }

  function finalizeOnEOF(): TurnState {
    if (!isTerminalStatus(state.status)) {
      state.status = 'interrupted';
    }
    return state;
  }

  return {
    state,
    applyFrame,
    finalizeOnEOF,
    reconcileSnapshot,
  };
}

// ---------------------------------------------------------------- Turn Streaming & Replay

/**
 * Read what `GET /responses/{id}/events` still retains, then the stored response when the events
 * are gone or incomplete. A response that is still running comes back `in_progress` with the text
 * received so far; `TurnHandle.reconnect()` waits for the end.
 */
export async function replayResponseEvents(
  transport: AloreTransport,
  responseId: string,
  opts?: {
    afterEventId?: string;
    signal?: AbortSignal;
    reducer?: TurnReducer;
    headers?: Record<string, string | null | undefined>;
    timeout?: number;
  },
): Promise<TurnState> {
  const reducer = opts?.reducer ?? createTurnReducer();
  reducer.state.responseId = responseId;
  const after = opts?.afterEventId ?? reducer.state.lastEventId;
  const qs = after ? `?after=${encodeURIComponent(after)}` : '';
  const headers: Record<string, string | null | undefined> = {
    ...opts?.headers,
    Accept: 'text/event-stream',
    ...(after ? { 'Last-Event-ID': after } : {}),
  };

  let shouldFallbackToSnapshot = false;
  try {
    const response = await transport.requestRaw(
      `/responses/${encodeURIComponent(responseId)}/events${qs}`,
      {
        method: 'GET',
        headers,
        isStreaming: true,
        maxRetries: 0,
        signal: opts?.signal,
        timeout: opts?.timeout,
      },
    );
    if (!response.body) {
      shouldFallbackToSnapshot = true;
    } else {
      for await (const frame of parseSSEStream(response.body, opts?.signal)) {
        reducer.applyFrame(frame);
      }
      if (!isTerminalStatus(reducer.state.status) || reducer.state.sequenceGapDetected) {
        shouldFallbackToSnapshot = true;
      }
    }
  } catch (err) {
    if (
      err instanceof AloreProblemError &&
      (err.status === 404 || err.status === 410 || err.status === 501)
    ) {
      shouldFallbackToSnapshot = true;
    } else {
      throw err;
    }
  }

  if (shouldFallbackToSnapshot) {
    const snapshot = await transport.requestJson<Record<string, unknown>>(
      `/responses/${encodeURIComponent(responseId)}`,
      {
        method: 'GET',
        signal: opts?.signal,
        timeout: opts?.timeout,
      },
    );
    // The stored row of a running response has no output yet: keep the streamed text.
    if (snapshot.status === 'in_progress' || snapshot.status === 'queued') {
      reducer.state.status = 'in_progress';
      return reducer.state;
    }
    return reducer.reconcileSnapshot(snapshot);
  }

  return reducer.finalizeOnEOF();
}

const RECONNECT_POLL_MS = 1000;
const DEFAULT_RECONNECT_TIMEOUT_MS = 120_000;

/** Follow a turn to its end across dropped connections, until `timeoutMs`. */
async function followResponse(
  transport: AloreTransport,
  responseId: string,
  reducer: TurnReducer,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<TurnState> {
  const deadline = Date.now() + (opts?.timeoutMs ?? DEFAULT_RECONNECT_TIMEOUT_MS);
  for (;;) {
    try {
      const state = await replayResponseEvents(transport, responseId, {
        afterEventId: reducer.state.lastEventId,
        reducer,
        signal: opts?.signal,
      });
      if (isTerminalStatus(state.status) || Date.now() >= deadline) return state;
    } catch (err) {
      const answered = err instanceof AloreProblemError && err.status !== undefined;
      const retryable = !answered || err.status === 429 || Number(err.status) >= 500;
      const protocolError = err instanceof AloreProtocolError;
      if (opts?.signal?.aborted || protocolError || !retryable || Date.now() >= deadline) throw err;
    }
    await sleepAbortable(RECONNECT_POLL_MS, opts?.signal);
  }
}

export function startResponsesTurn(
  transport: AloreTransport,
  req: StreamTurnRequest,
  opts?: {
    idempotencyKey?: string;
    signal?: AbortSignal;
    headers?: Record<string, string | null | undefined>;
    timeout?: number;
    requireFeatures?: readonly string[];
  },
): TurnHandle {
  const reducer = createTurnReducer();
  const localAbort = new AbortController();
  if (opts?.signal) {
    if (opts.signal.aborted) {
      localAbort.abort(opts.signal.reason);
    } else {
      opts.signal.addEventListener('abort', () => localAbort.abort(opts.signal?.reason), {
        once: true,
      });
    }
  }

  let consumed = false;
  let completionPromise: Promise<TurnState> | null = null;

  async function* streamGenerator(): AsyncGenerator<
    { id?: string; event?: string; data: unknown },
    void,
    void
  > {
    if (consumed) {
      throw new AloreProtocolError(
        'stream_already_consumed',
        'TurnHandle.events can only be iterated once.',
      );
    }
    consumed = true;

    const response = await transport.requestRaw('/responses', {
      method: 'POST',
      body: { ...req, stream: true },
      headers: {
        ...opts?.headers,
        Accept: 'text/event-stream',
      },
      idempotencyKey: opts?.idempotencyKey,
      requireFeatures: opts?.requireFeatures,
      maxRetries: 0, // Never blindly retry turn creation or streaming
      isStreaming: true,
      signal: localAbort.signal,
      timeout: opts?.timeout,
    });

    if (!response.body) {
      reducer.finalizeOnEOF();
      return;
    }

    try {
      for await (const frame of parseSSEStream(response.body, localAbort.signal)) {
        const applied = reducer.applyFrame(frame);
        if (applied) yield applied;
      }
      reducer.finalizeOnEOF();
    } catch (err) {
      // The connection dropped: the server may still finish a stored turn, so this is
      // `interrupted`, not a failure. `reconnect()` picks it up.
      if (err instanceof AloreProtocolError) throw err;
      if (!localAbort.signal.aborted) reducer.state.error = err;
      reducer.finalizeOnEOF();
    }
  }

  const iterator = streamGenerator();

  function done(): Promise<TurnState> {
    if (!completionPromise) {
      completionPromise = (async () => {
        for await (const _ev of iterator) {
          // drain events through reducer
        }
        return reducer.state;
      })();
    }
    return completionPromise;
  }

  return {
    events: iterator,
    get state() {
      return reducer.state;
    },
    done,
    detach() {
      // Abort ONLY the local HTTP/SSE reader; never invokes remote /cancel.
      localAbort.abort(new DOMException('Turn stream detached locally', 'AbortError'));
    },
    async cancel() {
      localAbort.abort(new DOMException('Turn cancelled', 'AbortError'));
      const id = reducer.state.responseId;
      if (!id) {
        reducer.state.status = 'cancelled';
        return;
      }
      await transport.requestJson<Record<string, unknown>>(
        `/responses/${encodeURIComponent(id)}/cancel`,
        {
          method: 'POST',
          maxRetries: 0,
        },
      );
      reducer.state.status = 'cancelled';
    },
    async reconnect(reconnectOpts?: {
      signal?: AbortSignal;
      timeoutMs?: number;
    }): Promise<TurnState> {
      const id = reducer.state.responseId;
      if (!id) {
        throw new AloreProtocolError(
          'missing_response_id',
          'Cannot reconnect turn before a response_id has been observed.',
        );
      }
      reducer.state.error = undefined;
      return followResponse(transport, id, reducer, reconnectOpts);
    },
  };
}

// ---------------------------------------------------------------- Citation Normalization

/**
 * Convert an exact wire offset (`utf8_bytes` or `unicode_scalars`) on `text` into a JS UTF-16
 * code unit index.
 *
 * Rejects negative offsets, out-of-bounds offsets, and interior bytes of multi-byte UTF-8 scalars.
 * Example: for `'A😀e\u0301Z'`, `'Z'` starts at byte 8 (`utf8_bytes`), scalar 4 (`unicode_scalars`),
 * and UTF-16 index 5.
 */
export function convertOffsetToUtf16(
  text: string,
  wireOffset: number,
  unit: CitationOffsetUnit,
): number {
  if (typeof wireOffset !== 'number' || !Number.isInteger(wireOffset) || wireOffset < 0) {
    throw new AloreProtocolError(
      'invalid_citation_offset',
      `Citation offset must be a non-negative integer, received ${String(wireOffset)}.`,
    );
  }
  if (unit !== 'utf8_bytes' && unit !== 'unicode_scalars') {
    throw new AloreProtocolError(
      'invalid_offset_unit',
      `Unsupported citation offset_unit: ${String(unit)}.`,
    );
  }

  let utf16 = 0;
  let utf8 = 0;
  let scalars = 0;

  while (utf16 < text.length) {
    if (unit === 'utf8_bytes' && utf8 === wireOffset) return utf16;
    if (unit === 'unicode_scalars' && scalars === wireOffset) return utf16;

    const codePoint = text.codePointAt(utf16)!;
    const utf16Width = codePoint > 0xffff ? 2 : 1;
    let utf8Width: number;
    if (codePoint <= 0x7f) utf8Width = 1;
    else if (codePoint <= 0x7ff) utf8Width = 2;
    else if (codePoint <= 0xffff) utf8Width = 3;
    else utf8Width = 4;

    if (unit === 'utf8_bytes' && wireOffset > utf8 && wireOffset < utf8 + utf8Width) {
      throw new AloreProtocolError(
        'interior_utf8_offset',
        `Citation UTF-8 byte offset ${wireOffset} lands inside a multi-byte scalar starting at byte ${utf8}.`,
      );
    }

    utf16 += utf16Width;
    utf8 += utf8Width;
    scalars += 1;
  }

  if (unit === 'utf8_bytes' && utf8 === wireOffset) return utf16;
  if (unit === 'unicode_scalars' && scalars === wireOffset) return utf16;

  const limit = unit === 'utf8_bytes' ? utf8 : scalars;
  throw new AloreProtocolError(
    'citation_offset_out_of_bounds',
    `Citation ${unit} offset ${wireOffset} exceeds text length ${limit}.`,
  );
}

/**
 * Normalize a single `file_citation` annotation against its specific canonical output part text.
 * - Requires explicit `x_alore.offset_unit` (`utf8_bytes` | `unicode_scalars`) and half-open `[start_index, end_index)`.
 * - Never coerces point `file_citation.index` into a quote span.
 * - Validates 1-based `pages[]` (rejects 0 or negative page numbers).
 * - Resolves files strictly by `fileId` / `occurrenceId` (NEVER by `filename`).
 * - A citation of case law, a statute or a tool has no file: it is identified by `sourceId`.
 */
export function normalizeCitation<TFile = unknown>(
  text: string,
  annotation: RawFileCitationAnnotation,
  resolveFile?: ResolveFileFn<TFile>,
): NormalizedCitation<TFile> {
  if (!annotation || annotation.type !== 'file_citation' || !annotation.x_alore) {
    throw new AloreProtocolError(
      'missing_citation_extension',
      'file_citation must carry x_alore with offset_unit, start_index and end_index.',
    );
  }
  const ext = annotation.x_alore;
  const fileId = ext.file_id || annotation.file_id || undefined;
  if (fileId === undefined && (!ext.source_id || (ext.kind ?? 'file') === 'file')) {
    throw new AloreProtocolError(
      'missing_citation_file_id',
      'A file citation must carry a non-empty file_id (filename lookup is forbidden).',
    );
  }
  // Alore omits `pages` when the source has none.
  const pages = ext.pages ?? [];
  if (
    typeof ext.start_index !== 'number' ||
    typeof ext.end_index !== 'number' ||
    !Number.isInteger(ext.start_index) ||
    !Number.isInteger(ext.end_index) ||
    ext.start_index < 0 ||
    ext.end_index < ext.start_index
  ) {
    throw new AloreProtocolError(
      'invalid_citation_span',
      `Invalid citation span [${String(ext.start_index)}, ${String(ext.end_index)}).`,
    );
  }
  if (
    !Array.isArray(pages) ||
    pages.some((p) => typeof p !== 'number' || !Number.isInteger(p) || p < 1)
  ) {
    throw new AloreProtocolError(
      'invalid_citation_pages',
      'Citation pages[] must be an array of 1-based positive integers.',
    );
  }

  const utf16Start = convertOffsetToUtf16(text, ext.start_index, ext.offset_unit);
  const utf16End = convertOffsetToUtf16(text, ext.end_index, ext.offset_unit);

  const resolvedFile =
    resolveFile && fileId
      ? resolveFile({
          fileId,
          vectorStoreId: ext.vector_store_id,
          occurrenceId: ext.occurrence_id,
        })
      : undefined;

  return {
    ...(fileId ? { fileId } : {}),
    ...(ext.source_id ? { sourceId: ext.source_id } : {}),
    ...(ext.kind ? { kind: ext.kind } : {}),
    ...(ext.label ? { label: ext.label } : {}),
    ...(ext.locator ? { locator: ext.locator } : {}),
    ...(ext.vector_store_id ? { vectorStoreId: ext.vector_store_id } : {}),
    ...(ext.occurrence_id ? { occurrenceId: ext.occurrence_id } : {}),
    ...(ext.layout_id ? { layoutId: ext.layout_id } : {}),
    offsetUnit: ext.offset_unit,
    wireStart: ext.start_index,
    wireEnd: ext.end_index,
    utf16Start,
    utf16End,
    quotedText: text.slice(utf16Start, utf16End),
    pages: [...pages],
    ...(ext.verification_status ? { verificationStatus: ext.verification_status } : {}),
    ...(resolvedFile !== undefined ? { resolvedFile } : {}),
  };
}

export function normalizeCitations<TFile = unknown>(
  text: string,
  annotations: readonly RawFileCitationAnnotation[],
  resolveFile?: ResolveFileFn<TFile>,
): NormalizedCitation<TFile>[] {
  return annotations.map((ann) => normalizeCitation(text, ann, resolveFile));
}

/**
 * Extract Assistants / Responses top-level `x_alore.answer` extension with canonical fields
 * (`mode`, `context_source`, `scope { pending, searched }`, `rerank`, `effort`, `effort_source`,
 * `calls { answer, retry, regen, repair, final }`, `actions[]`, `evidence_file_ids[]`).
 * Never reads from 512-char `message.metadata`.
 */
export function extractAssistantsAnswerExtension(
  messageOrRun: unknown,
): AssistantsAnswerExtension | null {
  if (!isPlainObject(messageOrRun) || !isPlainObject(messageOrRun.x_alore)) {
    return null;
  }
  const { answer } = messageOrRun.x_alore;
  if (!isPlainObject(answer) || !isPlainObject(answer.calls)) {
    return null;
  }
  const { calls } = answer;
  for (const key of ['answer', 'retry', 'regen', 'repair', 'final'] as const) {
    const val = calls[key];
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
      throw new AloreProtocolError(
        'invalid_assistants_answer_calls',
        `x_alore.answer.calls.${key} must be a non-negative integer.`,
      );
    }
  }

  let scope: AssistantsAnswerExtension['scope'];
  if (answer.scope !== undefined) {
    if (
      !isPlainObject(answer.scope) ||
      typeof answer.scope.pending !== 'number' ||
      !Number.isInteger(answer.scope.pending) ||
      answer.scope.pending < 0 ||
      typeof answer.scope.searched !== 'number' ||
      !Number.isInteger(answer.scope.searched) ||
      answer.scope.searched < 0
    ) {
      throw new AloreProtocolError(
        'invalid_assistants_answer_scope',
        'x_alore.answer.scope must carry non-negative integer pending and searched counts.',
      );
    }
    scope = { pending: answer.scope.pending, searched: answer.scope.searched };
  }

  let rerank: AssistantsAnswerExtension['rerank'];
  if (answer.rerank !== undefined) {
    if (answer.rerank !== 'full' && answer.rerank !== 'partial' && answer.rerank !== 'skipped') {
      throw new AloreProtocolError(
        'invalid_assistants_answer_rerank',
        `x_alore.answer.rerank must be one of "full", "partial", or "skipped", got ${JSON.stringify(answer.rerank)}.`,
      );
    }
    rerank = answer.rerank;
  }

  let actions: AssistantsAnswerExtension['actions'];
  if (answer.actions !== undefined) {
    if (!Array.isArray(answer.actions)) {
      throw new AloreProtocolError(
        'invalid_assistants_answer_actions',
        'x_alore.answer.actions must be an array.',
      );
    }
    actions = answer.actions.map((entry, idx) => {
      if (
        !isPlainObject(entry) ||
        typeof entry.id !== 'string' ||
        entry.id.length === 0 ||
        typeof entry.label !== 'string' ||
        entry.label.length === 0
      ) {
        throw new AloreProtocolError(
          'invalid_assistants_answer_action',
          `x_alore.answer.actions[${idx}] must be an object with non-empty string "id" and "label".`,
        );
      }
      return {
        id: entry.id,
        label: entry.label,
        ...(typeof entry.reason === 'string' && entry.reason.length > 0
          ? { reason: entry.reason }
          : {}),
      };
    });
  }

  const evidenceFileIds = Array.isArray(answer.evidence_file_ids)
    ? answer.evidence_file_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : undefined;

  return {
    ...(typeof answer.mode === 'string' && answer.mode.length > 0 ? { mode: answer.mode } : {}),
    ...(typeof answer.context_source === 'string' && answer.context_source.length > 0
      ? { context_source: answer.context_source }
      : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(rerank !== undefined ? { rerank } : {}),
    ...(typeof answer.effort === 'string' && answer.effort.length > 0
      ? { effort: answer.effort }
      : {}),
    ...(typeof answer.effort_source === 'string' && answer.effort_source.length > 0
      ? { effort_source: answer.effort_source }
      : {}),
    calls: {
      answer: calls.answer as number,
      retry: calls.retry as number,
      regen: calls.regen as number,
      repair: calls.repair as number,
      final: calls.final as number,
    },
    ...(actions !== undefined ? { actions } : {}),
    ...(evidenceFileIds !== undefined ? { evidence_file_ids: evidenceFileIds } : {}),
  };
}

// ---------------------------------------------------------------- Paginated Vector Store Search

export function decodeVectorStoreSearchPage(raw: unknown): VectorStoreSearchPage {
  if (!isPlainObject(raw) || !Array.isArray(raw.data)) {
    throw new AloreProtocolError(
      'invalid_vector_store_search_page',
      'POST /vector_stores/{id}/search must return an object with a "data" array.',
    );
  }
  const hasMore = Boolean(raw.has_more);
  const nextPage =
    typeof raw.next_page === 'string' && raw.next_page.length > 0 ? raw.next_page : null;

  if (hasMore && nextPage === null) {
    throw new AloreProtocolError(
      'missing_search_cursor',
      'Vector store search returned has_more: true without a usable next_page cursor.',
    );
  }

  const data: VectorStoreSearchResultItem[] = raw.data.map((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw new AloreProtocolError(
        'invalid_search_item',
        `Vector store search result[${idx}] must be an object.`,
      );
    }
    if (typeof entry.score !== 'number' || !Number.isFinite(entry.score)) {
      throw new AloreProtocolError(
        'invalid_search_score',
        `Vector store search result[${idx}].score must be a finite number.`,
      );
    }
    const content = Array.isArray(entry.content)
      ? (entry.content as VectorStoreSearchResultItem['content'])
      : [];
    return {
      file_id: typeof entry.file_id === 'string' ? entry.file_id : null,
      ...(typeof entry.filename === 'string' ? { filename: entry.filename } : {}),
      ...(typeof entry.vector_store_id === 'string'
        ? { vector_store_id: entry.vector_store_id }
        : {}),
      ...(typeof entry.occurrence_id === 'string' ? { occurrence_id: entry.occurrence_id } : {}),
      score: entry.score,
      ...(entry.attributes !== undefined
        ? { attributes: isPlainObject(entry.attributes) ? entry.attributes : null }
        : {}),
      content,
    };
  });

  return {
    object: typeof raw.object === 'string' ? raw.object : 'vector_store.search_results.page',
    ...(raw.search_query !== undefined
      ? { search_query: raw.search_query as string | string[] }
      : {}),
    data,
    has_more: hasMore,
    next_page: nextPage,
    ...(isPlainObject(raw.degraded) ? { degraded: raw.degraded } : {}),
    ...(isPlainObject(raw.coverage) ? { coverage: raw.coverage } : {}),
    ...(typeof raw.generation === 'number' ? { generation: raw.generation } : {}),
  };
}

/** Decode a `POST /search` page: the single-store page plus what identifies each source. */
export function decodeSearchResponse(raw: unknown): SearchResponse {
  const page = decodeVectorStoreSearchPage(raw);
  const envelope = raw as Record<string, unknown> & { data: Record<string, unknown>[] };
  return {
    ...page,
    data: page.data.map((item, index) => {
      const hit = envelope.data[index]!;
      if (typeof hit.vector_store_id !== 'string') {
        throw new AloreProtocolError(
          'invalid_search_item',
          `Search result[${index}] must carry its vector_store_id.`,
        );
      }
      return { ...hit, ...item } as SearchHit;
    }),
    ...(isPlainObject(envelope.rerank_status)
      ? { rerank_status: envelope.rerank_status as SearchResponse['rerank_status'] }
      : {}),
    ...(typeof envelope.rr_top1 === 'number' ? { rr_top1: envelope.rr_top1 } : {}),
  };
}

export async function searchVectorStorePage(
  transport: AloreTransport,
  vectorStoreId: string,
  params: VectorStoreSearchParams,
  opts?: AloreRequestOptions,
): Promise<VectorStoreSearchPage> {
  const raw = await transport.requestJson<unknown>(
    `/vector_stores/${encodeURIComponent(vectorStoreId)}/search`,
    {
      method: 'POST',
      body: params,
      headers: opts?.headers,
      signal: opts?.signal,
      timeout: opts?.timeout,
      maxRetries: opts?.maxRetries,
      requireFeatures: opts?.requireFeatures,
    },
  );
  return decodeVectorStoreSearchPage(raw);
}

/**
 * Paginated vector store search iterating past page 1 via `after = next_page`.
 * Guards against repeated cursors and `has_more: true` with missing cursors.
 */
export async function* searchVectorStorePages(
  transport: AloreTransport,
  vectorStoreId: string,
  params: VectorStoreSearchParams,
  opts?: VectorStoreSearchPaginationOptions,
): AsyncGenerator<VectorStoreSearchPage, void, void> {
  const maxPages = opts?.maxPages ?? 100;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new RangeError('maxPages must be a positive integer');
  }

  const seenCursors = new Set<string>();
  let cursor = params.after;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const pageBody: VectorStoreSearchParams =
      cursor !== undefined ? { ...params, after: cursor } : { ...params };
    const page = await searchVectorStorePage(transport, vectorStoreId, pageBody, opts);
    pagesFetched += 1;
    yield page;

    if (!page.has_more) break;
    const nextCursor = page.next_page;
    if (!nextCursor) {
      throw new AloreProtocolError(
        'missing_search_cursor',
        'Vector store search returned has_more: true without next_page.',
      );
    }
    if (seenCursors.has(nextCursor) || nextCursor === cursor) {
      throw new AloreProtocolError(
        'repeated_search_cursor',
        `Vector store search repeated cursor "${nextCursor}".`,
      );
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}
