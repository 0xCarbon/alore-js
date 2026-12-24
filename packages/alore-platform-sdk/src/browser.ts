// Browser entrypoint (`@alore/platform-sdk/browser`): Web APIs only, no `node:*`.
// It holds no Alore credential. A backend creates the upload with its API key and hands over a
// token for that one upload; everything else a page needs goes through that backend.
import {
  DEFAULT_MAX_STREAM_BUFFER_BYTES,
  DEFAULT_UPLOAD_CONCURRENCY,
  DEFAULT_UPLOAD_PART_BYTES,
  startResumableUpload,
} from './files.js';
import { isValidSemver } from './semver.js';
import { createAloreTransport, stripTrailingSlashes } from './transport.js';
import {
  convertOffsetToUtf16,
  createTurnReducer,
  extractAssistantsAnswerExtension,
  normalizeCitation,
  normalizeCitations,
  parseSSEStream,
} from './turns.js';
import type {
  BrowserUploadSession,
  ResumableUploadHandle,
  ResumableUploadOptions,
} from './types.js';

export interface BrowserUploadOptions
  extends Pick<
    ResumableUploadOptions,
    | 'refreshUploadToken'
    | 'concurrency'
    | 'signal'
    | 'onProgress'
    | 'partMaxRetries'
    | 'offlineTimeoutMs'
    | 'partTimeoutMs'
  > {
  /** Alore API base URL (for example `https://api.bealore.com/ai/v1`). */
  baseURL: string;
  /** Minimum contract semver this bundle requires. */
  minContract: string;
  maxContract?: string;
  /**
   * What `uploads.createForBrowser()` returned to your backend. To continue after a page reload,
   * the `uploadId` is enough when `refreshUploadToken` is set: keep the id, never the token.
   */
  session: Pick<BrowserUploadSession, 'uploadId'> &
    Partial<Pick<BrowserUploadSession, 'uploadToken' | 'partSizeBytes'>>;
  fetch?: typeof globalThis.fetch;
}

/**
 * Send `file` straight to Alore in parallel parts. Parts Alore already has are checked against the
 * file and not sent again, so the same call starts an upload, and resumes it with the same file.
 */
export function uploadFromBrowser(
  file: Blob & { name?: string },
  opts: BrowserUploadOptions,
): ResumableUploadHandle {
  const { baseURL, minContract, maxContract, session, fetch, ...uploadOptions } = opts;
  if (!/^https?:$/.test(new URL(baseURL).protocol)) {
    throw new TypeError(`BrowserUploadOptions.baseURL must use http or https: ${baseURL}`);
  }
  if (!isValidSemver(minContract)) {
    throw new TypeError(`Invalid minContract semver: ${String(minContract)}`);
  }
  if (!session?.uploadToken && !uploadOptions.refreshUploadToken) {
    throw new TypeError('uploadFromBrowser needs session.uploadToken or refreshUploadToken');
  }
  const transport = createAloreTransport({
    baseURL: stripTrailingSlashes(baseURL),
    minContract,
    maxContract,
    tenancyHeaders: {},
    fetch,
  });
  return startResumableUpload(transport, file, {
    ...uploadOptions,
    filename: file.name || 'file',
    mimeType: file.type || 'application/octet-stream',
    uploadId: session.uploadId,
    uploadToken: session.uploadToken,
    partSizeBytes: session.partSizeBytes,
  });
}

export {
  convertOffsetToUtf16,
  createTurnReducer,
  DEFAULT_MAX_STREAM_BUFFER_BYTES,
  DEFAULT_UPLOAD_CONCURRENCY,
  DEFAULT_UPLOAD_PART_BYTES,
  extractAssistantsAnswerExtension,
  normalizeCitation,
  normalizeCitations,
  parseSSEStream,
};
export {
  AloreConflictError,
  AloreContractVersionError,
  AloreInvalidRequestError,
  AloreNotFoundError,
  AloreNotImplementedError,
  AlorePayloadTooLargeError,
  AloreProblemError,
  AloreProtocolError,
  AloreRateLimitError,
  AloreUnavailableError,
  AloreUnsupportedMediaTypeError,
} from './errors.js';
export {
  assertIdempotencyKey,
  deriveIdempotencyKey,
  generateIdempotencyKey,
} from './idempotency.js';
export { assertCompatibleContract, compareSemver, isValidSemver, parseSemver } from './semver.js';
export type {
  AloreFileCapabilities,
  AloreFileExtension,
  AloreFileObject,
  AloreFileStatusOrUnknown,
  AloreFileStatusValue,
  BrowserUploadSession,
  AssistantsAnswerAction,
  AssistantsAnswerCalls,
  AssistantsAnswerExtension,
  AssistantsAnswerRerankStatus,
  CitationFileRef,
  CitationOffsetUnit,
  CitationSourceKind,
  DataClass,
  FilePageEntry,
  FilePagesQuery,
  FilePagesResponse,
  FileReadiness,
  FileReadinessMembership,
  FileTextResponse,
  FileWaitForOptions,
  NormalizedCitation,
  RangeUploadSource,
  RawFileCitationAnnotation,
  ResolveFileFn,
  ResumableUploadHandle,
  ResumableUploadOptions,
  SSEFrame,
  StreamTurnRequest,
  StreamUploadSource,
  TurnHandle,
  TurnState,
  UploadReceivedPart,
  UploadSession,
  UploadSource,
  VectorStoreSearchPage,
  VectorStoreSearchParams,
} from './types.js';
