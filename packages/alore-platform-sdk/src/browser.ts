// Browser-only entrypoint (`@alore/platform-sdk/browser`).
// Strictly Web APIs only (`fetch`, `Blob`, `ReadableStream`, `AbortSignal`, Web Crypto):
// - Zero `node:*` imports, zero `Buffer`.
// - Grant-supplier-only: NO static `apiKey`, NO server `aloreClient`, NO `verifyWebhook`.
// - Strictly decoupled from PDF extraction WASM modules.
import { AloreProtocolError } from './errors.js';
import {
  buildFilePagesPath,
  DEFAULT_MAX_STREAM_BUFFER_BYTES,
  DEFAULT_UPLOAD_CONCURRENCY,
  DEFAULT_UPLOAD_PART_BYTES,
  fetchFileReadiness,
  inspectUploadSession,
  parseFilePagesResponse,
  parseFileTextResponse,
  projectFileStatus,
  redeemUploadGrant,
  startResumableUpload,
  waitForFileReadiness,
} from './files.js';
import { mergeHeaders } from './idempotency.js';
import {
  assertAloreMeta,
  DEFAULT_META_CACHE_TTL_MS,
  getMetaCacheEpoch,
  resetMetaCache,
} from './meta.js';
import { assertCompatibleContract, isValidSemver } from './semver.js';
import { createAloreTransport, stripTrailingSlashes } from './transport.js';
import {
  convertOffsetToUtf16,
  createTurnReducer,
  extractAssistantsAnswerExtension,
  normalizeCitation,
  normalizeCitations,
  parseSSEStream,
  replayResponseEvents,
  searchVectorStorePage,
  searchVectorStorePages,
  startResponsesTurn,
} from './turns.js';
import {
  type AloreFileExtension,
  type AloreFileObject,
  type AloreMeta,
  type AloreMetaOptions,
  type AloreRequestOptions,
  type AloreWriteOptions,
  buildTenancyHeaders,
  type DataClass,
  type FilePagesQuery,
  type FilePagesResponse,
  type FileReadiness,
  type FileTextResponse,
  type FileWaitForOptions,
  type ResumableUploadHandle,
  type ResumableUploadOptions,
  type StreamTurnRequest,
  type SubjectHeaderMode,
  type TurnHandle,
  type TurnState,
  type UploadSession,
  type UploadSource,
  type VectorStoreSearchPage,
  type VectorStoreSearchPaginationOptions,
  type VectorStoreSearchParams,
} from './types.js';

export interface AloreBrowserClientConfig {
  /** Alore API base URL (for example `https://api.bealore.com/ai/v1`). */
  baseURL: string;
  /** Short-lived scoped grant supplier minted by the authenticated tenant backend. */
  grantSupplier: () => string | Promise<string>;
  /** Minimum contract semver required by this browser bundle. */
  minContract: string;
  /** Optional explicit upper contract semver bound. */
  maxContract?: string;
  /** Per-client `/meta` cache TTL in milliseconds (default: 60_000 ms). */
  metaCacheTtlMs?: number;
  subjectHeaderMode?: SubjectHeaderMode;
  timeout?: number;
  maxRetries?: number;
  defaultHeaders?: Record<string, string | null | undefined>;
  fetch?: typeof globalThis.fetch;
}

export interface BrowserTenancyContext {
  orgRef: string | null;
  subjectRef: string | null;
  dataClass: DataClass;
}

export interface AloreBrowserClient {
  readonly tenancy: Readonly<BrowserTenancyContext>;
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
    waitFor(id: string, opts: FileWaitForOptions): Promise<FileReadiness>;
    upload(source: UploadSource, opts: ResumableUploadOptions): ResumableUploadHandle;
  };
  uploads: {
    inspect(uploadId: string, opts?: AloreRequestOptions): Promise<UploadSession>;
    upload(source: UploadSource, opts: ResumableUploadOptions): ResumableUploadHandle;
    redeemGrant(params: {
      filename: string;
      mimeType: string;
      bytes: number;
      purpose?: string;
      createGrant: string;
      idempotencyKey?: string;
      signal?: AbortSignal;
    }): Promise<{ session: UploadSession; uploadToken: string | undefined }>;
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
  responses: {
    streamTurn(req: StreamTurnRequest, opts?: AloreWriteOptions): TurnHandle;
    replayEvents(
      responseId: string,
      opts?: { afterEventId?: string; signal?: AbortSignal } & AloreRequestOptions,
    ): Promise<TurnState>;
  };
  meta(opts?: AloreMetaOptions): Promise<AloreMeta>;
}

function normalizeBrowserBaseURL(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new TypeError('AloreBrowserClientConfig.baseURL must be a non-empty URL string');
  }
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`AloreBrowserClientConfig.baseURL must use http or https: ${raw}`);
  }
  return stripTrailingSlashes(raw);
}

/**
 * Construct a browser-safe, grant-supplier-only Alore client.
 * Never accepts a static server `apiKey` or bundles Node-only or PDF WASM modules.
 */
export function aloreBrowserClient(
  cfg: AloreBrowserClientConfig,
  tenancy: BrowserTenancyContext,
): AloreBrowserClient {
  if (!cfg || typeof cfg !== 'object') {
    throw new TypeError('AloreBrowserClientConfig is required');
  }
  if ('apiKey' in cfg) {
    throw new TypeError(
      'aloreBrowserClient does not accept static apiKey; supply a short-lived grantSupplier instead.',
    );
  }
  if (typeof cfg.grantSupplier !== 'function') {
    throw new TypeError('AloreBrowserClientConfig.grantSupplier must be a function');
  }
  const baseURL = normalizeBrowserBaseURL(cfg.baseURL);
  if (typeof cfg.minContract !== 'string' || !isValidSemver(cfg.minContract)) {
    throw new TypeError(`Invalid minContract semver: ${String(cfg.minContract)}`);
  }
  if (cfg.maxContract !== undefined && !isValidSemver(cfg.maxContract)) {
    throw new TypeError(`Invalid maxContract semver: ${String(cfg.maxContract)}`);
  }
  const metaCacheTtlMs = cfg.metaCacheTtlMs ?? DEFAULT_META_CACHE_TTL_MS;
  if (
    typeof metaCacheTtlMs !== 'number' ||
    !Number.isFinite(metaCacheTtlMs) ||
    metaCacheTtlMs < 0
  ) {
    throw new RangeError(
      'AloreBrowserClientConfig.metaCacheTtlMs must be a non-negative finite number',
    );
  }

  const tenancyHeaders = buildTenancyHeaders(tenancy, {
    subjectHeaderMode: cfg.subjectHeaderMode,
  });
  const frozenTenancy = Object.freeze({ ...tenancy });

  let cachedMeta: {
    epoch: number;
    meta: AloreMeta;
    expiresAt: number;
    etag?: string;
  } | null = null;
  let observedFeaturesEtag: string | undefined;
  let inflightMeta: { epoch: number; promise: Promise<AloreMeta> } | null = null;

  const clearClientMetaCache = (): void => {
    cachedMeta = null;
    inflightMeta = null;
  };

  const transport = createAloreTransport({
    baseURL,
    grantSupplier: cfg.grantSupplier,
    minContract: cfg.minContract,
    maxContract: cfg.maxContract,
    tenancyHeaders,
    defaultHeaders: cfg.defaultHeaders,
    maxRetries: cfg.maxRetries,
    timeout: cfg.timeout,
    fetch: cfg.fetch,
    onFeaturesEtag(etag) {
      if (observedFeaturesEtag !== undefined && observedFeaturesEtag !== etag) {
        clearClientMetaCache();
      }
      observedFeaturesEtag = etag;
    },
    onFeatureUnsupported() {
      clearClientMetaCache();
    },
  });

  return {
    tenancy: frozenTenancy,
    files: {
      retrieve(id, opts) {
        return transport.requestJson<AloreFileObject>(`/files/${encodeURIComponent(id)}`, {
          method: 'GET',
          ...opts,
        });
      },
      async status(id, opts) {
        const file = await transport.requestJson<AloreFileObject>(
          `/files/${encodeURIComponent(id)}`,
          { method: 'GET', ...opts },
        );
        return projectFileStatus(file);
      },
      readiness(id, opts) {
        return fetchFileReadiness(transport, id, opts);
      },
      async text(id, opts) {
        const res = await transport.requestRaw(`/files/${encodeURIComponent(id)}/text`, {
          method: 'GET',
          ...opts,
          headers: mergeHeaders(opts?.headers, { Accept: 'application/json, text/plain' }),
        });
        return (await parseFileTextResponse(res, id)).text;
      },
      async textResponse(id, opts) {
        const res = await transport.requestRaw(`/files/${encodeURIComponent(id)}/text`, {
          method: 'GET',
          ...opts,
          headers: mergeHeaders(opts?.headers, { Accept: 'application/json, text/plain' }),
        });
        return parseFileTextResponse(res, id);
      },
      async pages(id, query, opts) {
        const raw = await transport.requestJson<unknown>(buildFilePagesPath(id, query), {
          method: 'GET',
          ...opts,
        });
        return parseFilePagesResponse(raw, id);
      },
      waitFor(id, opts) {
        return waitForFileReadiness(transport, id, opts);
      },
      upload(source, opts) {
        return startResumableUpload(transport, source, opts);
      },
    },
    uploads: {
      inspect(uploadId, opts) {
        return inspectUploadSession(transport, uploadId, opts);
      },
      upload(source, opts) {
        return startResumableUpload(transport, source, opts);
      },
      redeemGrant(params) {
        return redeemUploadGrant(transport, params);
      },
    },
    vectorStores: {
      searchPage(vectorStoreId, params, opts) {
        return searchVectorStorePage(transport, vectorStoreId, params, opts);
      },
      search(vectorStoreId, params, opts) {
        return searchVectorStorePages(transport, vectorStoreId, params, opts);
      },
    },
    responses: {
      streamTurn(req, opts) {
        return startResponsesTurn(transport, req, opts);
      },
      replayEvents(responseId, opts) {
        return replayResponseEvents(transport, responseId, opts);
      },
    },
    async meta(opts) {
      const now = Date.now();
      const currentEpoch = getMetaCacheEpoch();
      if (
        !opts?.refresh &&
        cachedMeta &&
        cachedMeta.epoch === currentEpoch &&
        now < cachedMeta.expiresAt
      ) {
        return { contract: cachedMeta.meta.contract, features: { ...cachedMeta.meta.features } };
      }

      if (!opts?.refresh && inflightMeta && inflightMeta.epoch === currentEpoch) {
        const resolved = await inflightMeta.promise;
        return { contract: resolved.contract, features: { ...resolved.features } };
      }

      const requestEpoch = currentEpoch;
      const fetchMeta = (async (): Promise<AloreMeta> => {
        const response = await transport.requestRaw('/meta', {
          method: 'GET',
          headers: opts?.headers,
          signal: opts?.signal,
          timeout: opts?.timeout,
          maxRetries: opts?.maxRetries,
        });
        const text = await response.text();
        let res: unknown;
        try {
          res = JSON.parse(text);
        } catch {
          throw new AloreProtocolError('invalid_meta_json', 'GET /meta returned invalid JSON.');
        }
        assertAloreMeta(res);
        assertCompatibleContract(res.contract, cfg.minContract, cfg.maxContract);
        const snapshot: AloreMeta = { contract: res.contract, features: { ...res.features } };

        if (getMetaCacheEpoch() === requestEpoch) {
          const etag = response.headers.get('alore-features-etag')?.trim() ?? observedFeaturesEtag;
          cachedMeta = {
            epoch: requestEpoch,
            meta: snapshot,
            expiresAt: Date.now() + metaCacheTtlMs,
            etag,
          };
        }
        return snapshot;
      })();

      if (!opts?.refresh) {
        inflightMeta = { epoch: requestEpoch, promise: fetchMeta };
      }

      try {
        const snapshot = await fetchMeta;
        return { contract: snapshot.contract, features: { ...snapshot.features } };
      } finally {
        if (inflightMeta?.promise === fetchMeta) {
          inflightMeta = null;
        }
      }
    },
  };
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
  redeemUploadGrant,
  resetMetaCache,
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
  AloreMeta,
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
