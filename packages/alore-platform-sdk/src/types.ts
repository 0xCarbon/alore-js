import type OpenAI from 'openai';

import { utf8ByteLength } from './crypto.js';

export const DATA_CLASSES = ['customer', 'public', 'synthetic'] as const;
export type DataClass = (typeof DATA_CLASSES)[number];

export const DATA_SOURCES = [
  'customer-upload',
  'case-capture',
  'public-corpus',
  'synthetic-fixture',
  'user-feedback',
  'support',
] as const;
export type DataSource = (typeof DATA_SOURCES)[number];

/** Maximum accepted UTF-8 byte length for `orgRef` and `subjectRef` (Rust `tenancy.rs::MAX_REF_LEN`). */
export const MAX_TENANCY_REF_BYTES = 128;

/** Maximum accepted UTF-8 byte length for `grant` (Rust `tenancy.rs::MAX_GRANT_LEN`). */
export const MAX_TENANCY_GRANT_BYTES = 8192;

/**
 * Derive the C7 admission data class from a closed source type.
 * Only credential-less public corpora map to `public`; synthetic fixtures map to `synthetic`;
 * all customer, feedback and support inputs map conservatively to `customer`.
 */
export function deriveDataClass(source: DataSource): DataClass {
  switch (source) {
    case 'public-corpus':
      return 'public';
    case 'synthetic-fixture':
      return 'synthetic';
    case 'customer-upload':
    case 'case-capture':
    case 'user-feedback':
    case 'support':
      return 'customer';
    default: {
      const exhaustive: never = source;
      throw new TypeError(`Unsupported DataSource: ${String(exhaustive)}`);
    }
  }
}

export type SubjectHeaderMode = 'both' | 'alore' | 'legacy';

export interface TenancyContext {
  /** Registered organization reference (`<= 128` UTF-8 bytes), or `null` for clients without org refs. */
  orgRef: string | null;
  /** Acting user reference (`<= 128` UTF-8 bytes), or `null` when system-initiated. */
  subjectRef: string | null;
  /** C7 admission data class (`customer` | `public` | `synthetic`). */
  dataClass: DataClass;
  /** Optional short-lived signed scope grant sent as `X-Alore-Grant`. */
  grant?: string;
}

export type AloreAuthMode = 'bearer' | 'api-key';

export interface AloreClientConfig {
  /** Alore API base URL (for example `https://api.bealore.com/ai/v1`). */
  baseURL: string;
  /** Static client key. */
  apiKey: string;
  /** Minimum contract semver the caller requires (checked against `GET /meta` and `Alore-Contract`). */
  minContract: string;
  /** Optional explicit upper contract semver bound (overrides default `0.minor` / major bound). */
  maxContract?: string;
  /**
   * Authentication header mode:
   * - `'bearer'` (default): sends `Authorization: Bearer <apiKey>`.
   * - `'api-key'` (deprecated transition mode): sends `X-API-KEY: <apiKey>` and omits `Authorization`.
   */
  authMode?: AloreAuthMode;
  /**
   * Which subject header(s) to emit when `tenancy.subjectRef` is non-null.
   * Defaults to `'both'` (`X-Alore-Subject` + legacy `X-USER-ID` transition compat).
   */
  subjectHeaderMode?: SubjectHeaderMode;
  /** Per-client `/meta` cache TTL in milliseconds (default: 60_000 ms). */
  metaCacheTtlMs?: number;
  timeout?: number;
  maxRetries?: number;
  defaultHeaders?: Record<string, string | null | undefined>;
  fetch?: typeof globalThis.fetch;
  dangerouslyAllowBrowser?: boolean;
}

export const ALORE_FILE_STATUSES = [
  'uploading',
  'received',
  'extracting',
  'text_ready',
  'indexing',
  'ready',
  'failed',
  'deleted',
] as const;
export type AloreFileStatusValue = (typeof ALORE_FILE_STATUSES)[number];
export type AloreFileStatusOrUnknown = AloreFileStatusValue | 'unknown';

export type AloreFileErrorCode = 'unsupported_media_type' | 'payload_too_large' | 'unreadable';

export interface AloreFileCapabilities {
  text: boolean;
  pages: boolean;
  search: boolean;
  transcript: boolean;
}

export interface AloreFileExtension {
  status: AloreFileStatusOrUnknown;
}

export interface AloreWireFileExtension {
  status?: string;
  capabilities?: Partial<AloreFileCapabilities>;
  page_count?: number;
  sha256?: string;
  error_code?: AloreFileErrorCode | string;
  revision?: number;
}

export type AloreFileObject = OpenAI.Files.FileObject & {
  x_alore?: AloreWireFileExtension;
};

export interface FileTextResponse {
  id: string;
  object: 'file.text';
  status: AloreFileStatusOrUnknown;
  text: string;
  page_count?: number;
  /** Legacy v1 digest; deprecated in negotiated profiles. */
  sha256?: string;
}

export interface FilePageEntry {
  layout_id: string;
  /** Zero-based page index within the file layout (distinct from 1-based citation `pages[]`). */
  page_index: number;
  text: string;
  spans: Record<string, unknown>[];
}

export interface FilePagesResponse {
  id: string;
  object: 'file.pages';
  status: AloreFileStatusOrUnknown;
  layout_id?: string;
  page_count: number;
  has_more?: boolean;
  next_cursor?: string | null;
  pages: FilePageEntry[];
}

export interface FilePagesQuery {
  limit?: number;
  after?: string;
}

export type VectorStoreFileMembershipStatus = 'indexing' | 'completed' | 'failed' | 'not_attached';

export interface FileReadinessMembership {
  vectorStoreId: string;
  status: VectorStoreFileMembershipStatus;
  generation?: number;
  indexedPages?: number;
  totalPages?: number;
}

export interface FileReadiness {
  fileId: string;
  status: AloreFileStatusOrUnknown;
  capabilities: AloreFileCapabilities | null;
  pageCount?: number;
  errorCode?: string;
  revision?: number;
  membership?: FileReadinessMembership;
}

export interface FileWaitForPollStrategy {
  initialDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
}

export interface FileWaitForOptions {
  target: 'text_ready' | 'ready' | 'search_ready';
  /** Required when `target === 'search_ready'`. */
  vectorStoreId?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  pollStrategy?: FileWaitForPollStrategy;
  onUpdate?: (readiness: FileReadiness) => void;
}

export interface AloreMeta {
  contract: string;
  /** Enabled capabilities and the revision served, for example `{ 'search.aggregate': 1 }`. */
  features: Record<string, number>;
}

export const ALORE_PROBLEM_TYPES = [
  'not_found',
  'invalid_request',
  'rate_limited',
  'unavailable',
  'conflict',
  'payload_too_large',
  'unsupported_media_type',
  'contract_version',
  'not_implemented',
] as const;
export type AloreProblemType = (typeof ALORE_PROBLEM_TYPES)[number];

export interface AloreOpenAIErrorObject {
  type: string;
  message: string;
  code: string | null;
  param?: string | null;
}

export interface AloreProblem {
  type: AloreProblemType;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  error: AloreOpenAIErrorObject;
}

export const ALORE_EVENT_TYPES = [
  'file.received',
  'file.text_ready',
  'file.ready',
  'file.failed',
  'file.deleted',
  'vector_store.file.indexing',
  'vector_store.file.completed',
  'vector_store.file.failed',
  /** @deprecated Use `vector_store.file.completed`. */
  'vector_store.file_ready',
  'job.progress',
  'job.completed',
  'job.failed',
  'job.cancelled',
  'job.expired',
  'response.completed',
  'response.verified',
  'usage.recorded',
  'org.erased',
] as const;
export type AloreEventType = (typeof ALORE_EVENT_TYPES)[number];

export interface AloreEventSubject {
  kind: string;
  id: string;
}

export interface AloreEvent<TData extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  type: AloreEventType;
  time: string;
  client: string;
  org_ref: string | null;
  subject: AloreEventSubject;
  seq: number;
  data: TData;
  /** Present only under `envelopeProfile: 'rust-v1'`. */
  schema?: string;
  /** Present only under `envelopeProfile: 'rust-v1'`. */
  generation?: number;
}

export interface AloreRequestOptions {
  headers?: Record<string, string | null | undefined>;
  signal?: AbortSignal;
  timeout?: number;
  maxRetries?: number;
  /** Zero-RTT fail-closed capability preconditions sent in `X-Alore-Require-Features`. */
  requireFeatures?: readonly string[];
}

export interface AloreWriteOptions extends AloreRequestOptions {
  idempotencyKey?: string;
}

export interface FileFromUrlOptions extends AloreWriteOptions {
  /**
   * Explicitly opt into automatic retries ONLY when targeting a server known to enforce
   * ownership-safe `Idempotency-Key` header replay on `POST /files/from_url`.
   * Defaults to `false` (retries disabled to prevent duplicate files on legacy Rust).
   */
  allowLegacyRetry?: boolean;
}

export interface AloreMetaOptions extends AloreRequestOptions {
  /** Force a fresh `GET /meta` call instead of returning the per-client cached result. */
  refresh?: boolean;
}

export interface FileFromUrlRequest {
  url: string;
  sha256: string;
  filename: string;
  mime_type: string;
  bytes: number;
  purpose?: string;
  idempotency_key?: string;
}

export interface FileRegisterRequest {
  storageRef: string;
  sha256: string;
  filename: string;
  purpose?: string;
}

export interface RangeUploadSource {
  kind: 'range';
  size: number;
  filename?: string;
  mimeType?: string;
  slice(
    start: number,
    end: number,
  ): Blob | Uint8Array | ReadableStream<Uint8Array> | Promise<Uint8Array | Blob>;
}

export interface StreamUploadSource {
  kind: 'stream';
  stream: ReadableStream<Uint8Array>;
  size?: number;
  filename?: string;
  mimeType?: string;
}

export type UploadSource = Blob | Uint8Array | RangeUploadSource | StreamUploadSource;

export interface UploadReceivedPart {
  id: string;
  part_number: number;
  part_ordinal?: number;
  bytes: number | null;
  created_at?: number;
  sha256?: string;
}

export interface UploadSession {
  id: string;
  object: 'upload';
  bytes: number;
  created_at: number;
  expires_at: number;
  filename: string;
  purpose: string;
  mime_type?: string;
  status: 'pending' | 'completed' | 'cancelled' | 'expired';
  file_id?: string;
  file?: AloreFileObject | null;
  x_alore?: {
    parts?: UploadReceivedPart[];
    upload_token?: string;
    part_size_bytes?: number;
    max_part_bytes?: number;
  };
}

export interface BrowserUploadRequest {
  filename: string;
  mimeType: string;
  bytes: number;
  purpose?: ResumableUploadOptions['purpose'];
}

/** What a backend hands to its user's browser. It gives access to this upload only. */
export interface BrowserUploadSession {
  uploadId: string;
  uploadToken: string;
  /** Unix seconds. */
  expiresAt: number;
  partSizeBytes: number;
}

export interface ResumableUploadOptions {
  filename: string;
  mimeType: string;
  purpose?: 'assistants' | 'batch' | 'fine-tune' | 'vision' | 'user_data' | 'evals';
  /** Existing upload ID to inspect and resume via `GET /uploads/{id}`. */
  uploadId?: string;
  /** Default: 8 MiB (`8_388_608` bytes). */
  partSizeBytes?: number;
  /** Default: 4 concurrent part uploads (bounded 1..8, adaptive AIMD backoff on 429/503). */
  concurrency?: number;
  /** Optional `Idempotency-Key` for create/complete operations. */
  idempotencyKey?: string;
  /** Optional abort signal (interrupts local I/O only; call `cancel()` for remote abort). */
  signal?: AbortSignal;
  /** Token for this upload only, from `uploads.createForBrowser()` or `uploads.issueToken()`. */
  uploadToken?: string;
  /** Get a new token from your backend: when the current one expires, or after a page reload. */
  refreshUploadToken?: (uploadId: string) => Promise<string>;
  /**
   * Maximum bytes buffered in memory when uploading an unsized one-shot `StreamUploadSource`
   * (default: 64 MiB). Sized streams upload sequentially in `O(partSizeBytes)` without full buffering.
   */
  maxStreamBufferBytes?: number;
  /** Retries of one request that Alore answered with a transient error (default: 3). */
  partMaxRetries?: number;
  /** How long to keep trying while the connection is down (default: 5 minutes). */
  offlineTimeoutMs?: number;
  /** Give up on one part request after this long and send it again (default: 5 minutes). */
  partTimeoutMs?: number;
  /** Optional progress callback. */
  onProgress?: (progress: {
    uploadId: string;
    uploadedBytes: number;
    totalBytes: number;
    completedParts: number;
    totalParts: number;
  }) => void;
}

export interface ResumableUploadHandle {
  readonly uploadIdPromise: Promise<string>;
  readonly result: Promise<{ uploadId: string; fileId: string; file?: AloreFileObject }>;
  /** Abort local transfer loop without cancelling the remote upload session. */
  detach(): void;
  /** Explicitly cancel the remote upload via `POST /uploads/{id}/cancel` and stop locally. */
  cancel(): Promise<void>;
}

export interface SearchSource {
  vector_store_id: string;
  source_id?: string;
  label?: string;
  filters?: Record<string, unknown>;
  max_num_results?: number;
}

/** `POST /search` over several stores: name them in `vector_store_ids` or, with options, `sources`. */
export interface SearchRequest {
  query: string | readonly string[];
  vector_store_ids?: readonly string[];
  sources?: readonly SearchSource[];
  filters?: Record<string, unknown>;
  max_num_results?: number;
  ranking_options?: Record<string, unknown>;
  after?: string;
}

export interface SearchHit extends VectorStoreSearchResultItem {
  vector_store_id: string;
  source_id?: string;
  label?: string;
  chunk_index: number;
  /** One-based pages; absent when the source has no pages. */
  pages?: number[];
  fused_rank: number;
  rr_score?: number;
}

export interface SearchResponse extends Omit<VectorStoreSearchPage, 'data'> {
  data: SearchHit[];
  rerank_status?: { state: string; scored?: number; total?: number };
  rr_top1?: number;
}

export interface VectorStoreSearchContentPart {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface VectorStoreSearchResultItem {
  file_id?: string | null;
  filename?: string;
  vector_store_id?: string;
  occurrence_id?: string;
  score: number;
  attributes?: Record<string, unknown> | null;
  content: VectorStoreSearchContentPart[];
}

export interface VectorStoreSearchPage {
  object: string;
  search_query?: string | string[];
  data: VectorStoreSearchResultItem[];
  has_more: boolean;
  next_page: string | null;
  degraded?: { semantic_unavailable?: boolean; [key: string]: unknown };
  coverage?: Record<string, unknown>;
  generation?: number;
}

export interface VectorStoreSearchParams {
  query: string | readonly string[];
  max_num_results?: number;
  filters?: Record<string, unknown>;
  ranking_options?: Record<string, unknown>;
  rewrite_query?: boolean;
  after?: string;
}

export interface VectorStoreSearchPaginationOptions extends AloreRequestOptions {
  /** Maximum number of pages to fetch before stopping (default: 100). */
  maxPages?: number;
}

export interface OcrRequest {
  file_id: string;
  pages?: readonly number[];
  model?: string;
  options?: Record<string, unknown>;
}

export interface OcrPage {
  page: number;
  text: string;
  confidence?: number;
  metadata?: Record<string, unknown>;
}

export interface OcrResponse {
  file_id: string;
  pages: OcrPage[];
}

export type DecisionChoiceOption<C extends string = string> = C | { id: C; label: string };

export interface DecisionRequest<C extends string = string> {
  task: string;
  input: unknown;
  /** Only for a task whose choices come from the caller. */
  choices?: readonly DecisionChoiceOption<C>[];
  /** The same per question, for a task with several questions. */
  question_choices?: Record<string, readonly DecisionChoiceOption[]>;
  context?: unknown;
}

export interface DecisionAlternative<C extends string = string> {
  choice: C;
  confidence: number;
}

export interface DecisionAnswer<C extends string = string> {
  choice: C | null;
  confidence: number;
  alternatives: DecisionAlternative<C>[];
  abstain: boolean;
  reason_code: string | null;
}

export interface Decision<C extends string = string> {
  id: string;
  object: string;
  task: string;
  definition_hash: string;
  /** How much the caller may do with the answer. */
  band: 'silent' | 'suggest' | 'act';
  answers: Record<string, DecisionAnswer>;
  /** This and the fields below mirror the only answer of a single-question task. */
  choice?: C | null;
  confidence?: number;
  alternatives?: DecisionAlternative<C>[];
  abstain?: boolean;
  reason_code?: string | null;
  model_version: string;
}

export interface DecisionFeedback {
  outcome: 'accepted' | 'rejected' | 'corrected' | 'undone';
  /** Required when `outcome` is `corrected`. */
  correctedChoice?: string;
  /** Lowercase snake_case, at most 64 characters. */
  noteCode?: string;
}

/** A client-owned task as `PUT /decisions/tasks` takes it; the server validates the definition. */
export interface DecisionTaskDefinition {
  id: string;
  [key: string]: unknown;
}

export interface DecisionTaskInfo {
  id: string;
  definition_hash: string;
  description: string;
  scope: 'builtin' | 'client';
  questions: string[];
  [key: string]: unknown;
}

export interface DecisionTasksResponse {
  object: string;
  data: DecisionTaskInfo[];
}

export type JobType = 'ocr' | 'extract' | 'asr' | 'tts' | 'embed' | 'llm';
export type JobClass = 'interactive' | 'normal' | 'batch';
export type JobStatus =
  | 'queued'
  | 'running'
  | 'cancel_requested'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

export interface JobRequest<T extends JobType = JobType> {
  type: T;
  class: JobClass;
  model_alias?: string;
  not_after?: string;
  input_ref: Record<string, unknown>;
}

export interface Job<T extends JobType = JobType> {
  id: string;
  type: T;
  class: JobClass;
  model_alias?: string | null;
  status: JobStatus;
  attempts?: number;
  not_after?: string | null;
  result_ref?: Record<string, unknown> | null;
  error?: AloreProblem | null;
  created_at?: string;
  updated_at?: string;
}

export interface ConversationForkRequest {
  itemId?: string;
  metadata?: Record<string, string>;
  inheritSources?: boolean;
}

export interface ForkedConversation {
  id: string;
  object?: string;
  metadata?: Record<string, string>;
  x_alore: {
    forked_from: {
      conversation_id: string;
      item_id: string;
    };
    vector_store_ids?: string[];
  };
}

// Branded storage types so `conversations.persist` rejects ephemeral responses and their IDs at compile time.
declare const EPHEMERAL_RESPONSE_BRAND: unique symbol;

export type EphemeralResponseId = string & { readonly [EPHEMERAL_RESPONSE_BRAND]: true };
export type StoredResponseId = string & { readonly [EPHEMERAL_RESPONSE_BRAND]?: never };

export interface BaseResponseRecord {
  object?: string;
  status?: string;
  output?: unknown[];
  output_text?: string;
  [key: string]: unknown;
}

export interface EphemeralResponse extends BaseResponseRecord {
  readonly id: EphemeralResponseId;
  readonly store: false;
}

export interface StoredResponse extends BaseResponseRecord {
  readonly id: StoredResponseId;
  readonly store: true;
}

export interface PersistedResponse {
  object: string;
  conversation_id: string;
  response_id: string;
  position: number;
  persisted: boolean;
  /** The response was already in the conversation. */
  replayed: boolean;
  /** The conversation had moved on since the response was made. */
  head_advanced: boolean;
  head_ordinal: number;
}

export type CanonicalIncludeValue =
  | 'file_search_call.results'
  | 'x_alore.receipt'
  | 'x_alore.timing'
  | 'x_alore.grounding_events';

export type CanonicalContextImagesPolicy =
  | 'none'
  | 'retrieved'
  | 'whole_small'
  | 'edges_and_salient'
  | 'auto';

export type CanonicalReadinessPolicy = 'answer_now' | 'wait_semantic' | 'wait_complete';

export interface CanonicalXAloreSource {
  vector_store_id?: string;
  source_id?: string;
  file_id?: string;
  label?: string;
  filters?: Record<string, unknown>;
  max_num_results?: number;
}

export interface CanonicalXAloreRequestExtension {
  sources?: CanonicalXAloreSource[];
  focus_file_ids?: string[];
  context?: {
    whole_scope?: 'auto' | 'off';
    prewarm?: boolean;
    images?: CanonicalContextImagesPolicy;
    image_budget?: number;
  };
  readiness?: CanonicalReadinessPolicy;
  max_wait_ms?: number;
  require_retrieval?: boolean | 'first_step';
  /** A mode, or the settings of the citation judge. */
  verification?: 'off' | 'shadow' | 'inline' | Record<string, unknown>;
  privacy?: Record<string, unknown>;
  history?: 'append' | 'read_only';
  base_item_id?: string;
  /** Never store anything: the client holds the whole history. */
  stateless?: boolean;
  /** Summarize a client-held history into one `compaction` item instead of answering. */
  compact?: boolean;
  /** Fraction of the context window, in (0, 1], at which a turn compacts. */
  compaction_threshold?: number | 'off';
  [key: string]: unknown;
}

export interface ReadOnlyResponseRequestBase {
  model: string;
  conversation: string;
  input?: unknown;
  baseItemId?: string;
  instructions?: string;
  tools?: unknown[];
  include?: readonly CanonicalIncludeValue[];
  text?: Record<string, unknown>;
  metadata?: Record<string, string>;
  x_alore?: CanonicalXAloreRequestExtension;
  /** Streaming is forbidden on non-streaming `responses.readOnly`; use `responses.readOnlyStream`. */
  stream?: false;
}

export interface ReadOnlyEphemeralRequest extends ReadOnlyResponseRequestBase {
  store?: false;
}

export interface ReadOnlyStoredRequest extends ReadOnlyResponseRequestBase {
  store: true;
}

export type ReadOnlyResponseRequest = ReadOnlyEphemeralRequest | ReadOnlyStoredRequest;

export interface ReadOnlyStreamRequest extends Omit<ReadOnlyResponseRequestBase, 'stream'> {
  store?: boolean;
  stream?: true;
}

export type CitationOffsetUnit = 'utf8_bytes' | 'unicode_scalars';

export type CitationSourceKind = 'file' | 'jurisprudence' | 'law' | 'tool';

export interface RawFileCitationAnnotation {
  type: 'file_citation';
  file_id?: string;
  index?: number;
  filename?: string;
  x_alore?: {
    offset_unit: CitationOffsetUnit;
    start_index: number;
    end_index: number;
    /** One-based; absent when the cited source has no pages. */
    pages?: readonly number[];
    file_id?: string;
    /** The cited source, a key into the response's `x_alore.citations[]`. */
    source_id?: string;
    kind?: CitationSourceKind;
    label?: string;
    locator?: string;
    cited_text?: string;
    grounding?: Record<string, unknown>;
    vector_store_id?: string;
    occurrence_id?: string;
    layout_id?: string;
    verification_status?: 'verified' | 'unverified' | 'failed' | 'repaired';
  };
}

export interface CitationFileRef {
  fileId: string;
  vectorStoreId?: string;
  occurrenceId?: string;
}

export type ResolveFileFn<TFile = unknown> = (ref: CitationFileRef) => TFile | undefined;

export interface NormalizedCitation<TFile = unknown> {
  /** Absent for case law, statutes and tools, which `sourceId` identifies. */
  fileId?: string;
  sourceId?: string;
  kind?: CitationSourceKind;
  label?: string;
  locator?: string;
  vectorStoreId?: string;
  occurrenceId?: string;
  layoutId?: string;
  /** Original wire coordinate unit. */
  offsetUnit: CitationOffsetUnit;
  /** Original wire half-open `[wireStart, wireEnd)`. */
  wireStart: number;
  wireEnd: number;
  /** Validated JS UTF-16 half-open `[utf16Start, utf16End)` on the canonical part text. */
  utf16Start: number;
  utf16End: number;
  /** Exact slice of the canonical part text between `[utf16Start, utf16End)`. */
  quotedText: string;
  /** One-based cited page numbers (distinct from 0-based `files.pages` `page_index`). */
  pages: readonly number[];
  verificationStatus?: 'verified' | 'unverified' | 'failed' | 'repaired';
  resolvedFile?: TFile;
}

export interface AssistantsAnswerCalls {
  answer: number;
  retry: number;
  regen: number;
  repair: number;
  final: number;
}

export interface AssistantsAnswerScope {
  pending: number;
  searched: number;
}

export type AssistantsAnswerRerankStatus = 'full' | 'partial' | 'skipped';

export interface AssistantsAnswerAction {
  id: string;
  label: string;
  reason?: string;
}

export interface AssistantsAnswerExtension {
  mode?: string;
  context_source?: string;
  scope?: AssistantsAnswerScope;
  rerank?: AssistantsAnswerRerankStatus;
  effort?: string;
  effort_source?: string;
  calls: AssistantsAnswerCalls;
  actions?: AssistantsAnswerAction[];
  evidence_file_ids?: string[];
}

export type TurnStatus =
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'incomplete'
  | 'interrupted'
  | 'cancelled';

export interface TurnContentPartState {
  contentIndex: number;
  text: string;
  annotations: RawFileCitationAnnotation[];
}

export interface TurnOutputItemState {
  outputIndex: number;
  itemId?: string;
  type: string;
  callId?: string;
  name?: string;
  argumentsText: string;
  parts: Map<number, TurnContentPartState>;
}

export interface TurnState {
  responseId?: string;
  status: TurnStatus;
  lastEventId?: string;
  lastSequenceNumber?: number;
  sequenceGapDetected: boolean;
  items: Map<number, TurnOutputItemState>;
  finalResponse?: Record<string, unknown>;
  error?: unknown;
  rawEvents: Array<{ id?: string; event?: string; data: unknown }>;
}

export interface SSEFrame {
  id?: string;
  event?: string;
  data: string;
  retry?: number;
}

export interface TurnHandle {
  readonly events: AsyncIterable<{ id?: string; event?: string; data: unknown }>;
  readonly state: TurnState;
  /** Wait for the active stream to settle and return the final projected `TurnState`. */
  done(): Promise<TurnState>;
  /** Abort only the local HTTP/SSE reader; leaves a stored server turn running. */
  detach(): void;
  /**
   * Stop reading, then ask the server to stop with `POST /responses/{id}/cancel`. Rejects when the
   * server cannot cancel this response; it then runs to its end, and `reconnect()` still reads it.
   */
  cancel(): Promise<void>;
  /**
   * Follow the turn to its end after a dropped connection: retained events after the last one seen,
   * then the stored response. After `timeoutMs` (default 120 s) returns the state reached so far.
   */
  reconnect(opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<TurnState>;
}

export interface StreamTurnRequest {
  model: string;
  input?: unknown;
  conversation?: string;
  instructions?: string;
  tools?: unknown[];
  store?: boolean;
  include?: readonly CanonicalIncludeValue[];
  metadata?: Record<string, string>;
  x_alore?: CanonicalXAloreRequestExtension;
  [key: string]: unknown;
}

export interface AloreClient {
  /** Configured official `openai` SDK client (pure composition) for all standard OpenAI surfaces. */
  openai: OpenAI;
  /** Tenancy context bound to this client instance. */
  readonly tenancy: Readonly<TenancyContext>;
  files: {
    retrieve(id: string, opts?: AloreRequestOptions): Promise<AloreFileObject>;
    status(id: string, opts?: AloreRequestOptions): Promise<AloreFileExtension>;
    readiness(
      id: string,
      opts?: AloreRequestOptions & { vectorStoreId?: string },
    ): Promise<FileReadiness>;
    text(id: string, opts?: AloreRequestOptions): Promise<string>;
    textResponse(id: string, opts?: AloreRequestOptions): Promise<FileTextResponse>;
    pages(
      id: string,
      query?: FilePagesQuery,
      opts?: AloreRequestOptions,
    ): Promise<FilePagesResponse>;
    fromUrl(req: FileFromUrlRequest, opts?: FileFromUrlOptions): Promise<AloreFileObject>;
    register(req: FileRegisterRequest, opts?: AloreWriteOptions): Promise<AloreFileObject>;
    reprocess(id: string, opts?: AloreWriteOptions): Promise<AloreFileObject>;
    waitFor(id: string, opts: FileWaitForOptions): Promise<FileReadiness>;
    upload(source: UploadSource, opts: ResumableUploadOptions): ResumableUploadHandle;
  };
  uploads: {
    inspect(uploadId: string, opts?: AloreRequestOptions): Promise<UploadSession>;
    /** Create an upload for a browser to send with `uploadFromBrowser()`. */
    createForBrowser(
      req: BrowserUploadRequest,
      opts?: AloreWriteOptions,
    ): Promise<BrowserUploadSession>;
    /** Renew the token of a pending upload. Check first that the user may still send it. */
    issueToken(uploadId: string, opts?: AloreRequestOptions): Promise<BrowserUploadSession>;
    upload(source: UploadSource, opts: ResumableUploadOptions): ResumableUploadHandle;
  };
  vectorStores: {
    searchPage(
      vectorStoreId: string,
      params: VectorStoreSearchParams,
      opts?: AloreRequestOptions,
    ): Promise<VectorStoreSearchPage>;
    search(
      vectorStoreId: string,
      params: VectorStoreSearchParams,
      opts?: VectorStoreSearchPaginationOptions,
    ): AsyncIterable<VectorStoreSearchPage>;
  };
  search(req: SearchRequest, opts?: AloreRequestOptions): Promise<SearchResponse>;
  ocr(req: OcrRequest, opts?: AloreWriteOptions): Promise<OcrResponse>;
  conversations: {
    sources: {
      list(convId: string, opts?: AloreRequestOptions): Promise<string[]>;
      attach(convId: string, vectorStoreId: string, opts?: AloreWriteOptions): Promise<void>;
      detach(convId: string, vectorStoreId: string, opts?: AloreRequestOptions): Promise<void>;
    };
    fork(
      convId: string,
      opts?: ConversationForkRequest,
      reqOpts?: AloreWriteOptions,
    ): Promise<ForkedConversation>;
    persist(
      convId: string,
      response: StoredResponse | StoredResponseId,
      opts?: { allowAdvanced?: boolean },
      reqOpts?: AloreWriteOptions,
    ): Promise<PersistedResponse>;
  };
  responses: {
    readOnly(req: ReadOnlyStoredRequest, opts?: AloreWriteOptions): Promise<StoredResponse>;
    readOnly(req: ReadOnlyEphemeralRequest, opts?: AloreWriteOptions): Promise<EphemeralResponse>;
    readOnly(
      req: ReadOnlyResponseRequest,
      opts?: AloreWriteOptions,
    ): Promise<EphemeralResponse | StoredResponse>;
    readOnlyStream(req: ReadOnlyStreamRequest, opts?: AloreWriteOptions): TurnHandle;
    streamTurn(req: StreamTurnRequest, opts?: AloreWriteOptions): TurnHandle;
    replayEvents(
      responseId: string,
      opts?: { afterEventId?: string; signal?: AbortSignal } & AloreRequestOptions,
    ): Promise<TurnState>;
  };
  decisions: {
    create<C extends string>(
      req: DecisionRequest<C>,
      opts?: AloreWriteOptions,
    ): Promise<Decision<C>>;
    feedback(id: string, feedback: DecisionFeedback, opts?: AloreWriteOptions): Promise<void>;
    /** Create or replace a task owned by this client. */
    registerTask(
      task: DecisionTaskDefinition,
      opts?: AloreRequestOptions,
    ): Promise<DecisionTaskInfo>;
    deleteTask(taskId: string, opts?: AloreRequestOptions): Promise<void>;
    tasks(opts?: AloreRequestOptions): Promise<DecisionTasksResponse>;
  };
  jobs: {
    submit<T extends JobType = JobType>(
      req: JobRequest<T>,
      idempotencyKey: string,
      opts?: Omit<AloreWriteOptions, 'idempotencyKey'>,
    ): Promise<Job<T>>;
    get<T extends JobType = JobType>(id: string, opts?: AloreRequestOptions): Promise<Job<T>>;
    cancel(id: string, opts?: AloreRequestOptions): Promise<void>;
  };
  meta(opts?: AloreMetaOptions): Promise<AloreMeta>;
}

const DATA_CLASS_SET = new Set<string>(DATA_CLASSES);

function assertSingleLineHeaderValue(name: string, value: string, maxBytes?: number): void {
  if (value.trim().length === 0 || /[\r\n]/.test(value)) {
    throw new TypeError(`Invalid TenancyContext.${name}: must be a non-empty single-line string`);
  }
  if (maxBytes !== undefined && utf8ByteLength(value) > maxBytes) {
    throw new TypeError(
      `Invalid TenancyContext.${name}: exceeds maximum length of ${maxBytes} UTF-8 bytes`,
    );
  }
}

/**
 * Validate a `TenancyContext` (enforcing Rust's 128-byte `MAX_REF_LEN` on `orgRef` and
 * `subjectRef`) and build the corresponding Alore request headers.
 *
 * By default emits both `X-Alore-Subject` and legacy `X-USER-ID` when `subjectRef` is set
 * for seamless transition compatibility.
 */
export function buildTenancyHeaders(
  tenancy: TenancyContext,
  options?: { subjectHeaderMode?: SubjectHeaderMode },
): Record<string, string> {
  if (!tenancy || typeof tenancy !== 'object') {
    throw new TypeError('TenancyContext is required');
  }
  if (!DATA_CLASS_SET.has(tenancy.dataClass)) {
    throw new TypeError(
      `Invalid TenancyContext.dataClass: expected one of ${DATA_CLASSES.join(', ')}`,
    );
  }
  if (tenancy.orgRef !== null && typeof tenancy.orgRef !== 'string') {
    throw new TypeError('Invalid TenancyContext.orgRef: expected string or null');
  }
  if (tenancy.subjectRef !== null && typeof tenancy.subjectRef !== 'string') {
    throw new TypeError('Invalid TenancyContext.subjectRef: expected string or null');
  }
  if (tenancy.grant !== undefined && typeof tenancy.grant !== 'string') {
    throw new TypeError('Invalid TenancyContext.grant: expected string or undefined');
  }

  const subjectMode = options?.subjectHeaderMode ?? 'both';
  const headers: Record<string, string> = {
    'X-Alore-Data-Class': tenancy.dataClass,
  };

  if (tenancy.orgRef !== null) {
    assertSingleLineHeaderValue('orgRef', tenancy.orgRef, MAX_TENANCY_REF_BYTES);
    headers['X-Alore-Org'] = tenancy.orgRef;
  }
  if (tenancy.subjectRef !== null) {
    assertSingleLineHeaderValue('subjectRef', tenancy.subjectRef, MAX_TENANCY_REF_BYTES);
    if (subjectMode === 'both' || subjectMode === 'alore') {
      headers['X-Alore-Subject'] = tenancy.subjectRef;
    }
    if (subjectMode === 'both' || subjectMode === 'legacy') {
      headers['X-USER-ID'] = tenancy.subjectRef;
    }
  }
  if (tenancy.grant !== undefined) {
    assertSingleLineHeaderValue('grant', tenancy.grant, MAX_TENANCY_GRANT_BYTES);
    headers['X-Alore-Grant'] = tenancy.grant;
  }

  return headers;
}
