import OpenAI from 'openai';

import { base64DecodeStrict, sha256Hex, utf8DecodeFatal } from './crypto.js';
import { AloreProtocolError } from './errors.js';
import {
  buildFilePagesPath,
  createBrowserUploadSession,
  fetchFileReadiness,
  inspectUploadSession,
  issueUploadToken,
  parseFilePagesResponse,
  parseFileTextResponse,
  prepareFileFromUrlRequest,
  projectFileStatus,
  startResumableUpload,
  waitForFileReadiness,
} from './files.js';
import { assertIdempotencyKey, mergeHeaders } from './idempotency.js';
import {
  assertAloreMeta,
  DEFAULT_META_CACHE_TTL_MS,
  getMetaCacheEpoch,
  resetMetaCache,
} from './meta.js';
import { assertCompatibleContract, isValidSemver } from './semver.js';
import {
  createAloreTransport,
  stripReservedTenancyHeaders,
  wrapOpenAIWithAlore,
} from './transport.js';
import {
  decodeSearchResponse,
  replayResponseEvents,
  searchVectorStorePage,
  searchVectorStorePages,
  startResponsesTurn,
} from './turns.js';
import {
  type AloreClient,
  type AloreClientConfig,
  type AloreFileExtension,
  type AloreFileObject,
  type AloreMeta,
  type AloreMetaOptions,
  type AloreRequestOptions,
  type AloreWriteOptions,
  type BrowserUploadRequest,
  type BrowserUploadSession,
  buildTenancyHeaders,
  type ConversationForkRequest,
  type Decision,
  type DecisionFeedback,
  type DecisionRequest,
  type DecisionTaskDefinition,
  type DecisionTaskInfo,
  type DecisionTasksResponse,
  type EphemeralResponse,
  type FileFromUrlOptions,
  type FileFromUrlRequest,
  type FilePagesQuery,
  type FilePagesResponse,
  type FileReadiness,
  type FileRegisterRequest,
  type FileTextResponse,
  type FileWaitForOptions,
  type ForkedConversation,
  type Job,
  type JobRequest,
  type JobType,
  type OcrRequest,
  type OcrResponse,
  type PersistedResponse,
  type ReadOnlyResponseRequest,
  type ReadOnlyStreamRequest,
  type ResumableUploadHandle,
  type ResumableUploadOptions,
  type SearchRequest,
  type SearchResponse,
  type StoredResponse,
  type StoredResponseId,
  type StreamTurnRequest,
  type TenancyContext,
  type TurnHandle,
  type TurnState,
  type UploadSession,
  type UploadSource,
  type VectorStoreSearchPage,
  type VectorStoreSearchPaginationOptions,
  type VectorStoreSearchParams,
} from './types.js';

export { assertAloreMeta, getMetaCacheEpoch, resetMetaCache };

/** Check whether a negotiated feature name (with an optional minimum `@rev`) is enabled in an `AloreMeta` response. */
export function hasFeature(meta: AloreMeta, feature: string): boolean {
  const [name = '', revision = '1'] = feature.split('@');
  const served = Object.hasOwn(meta.features, name) ? meta.features[name] : undefined;
  return served !== undefined && served >= Number(revision);
}

export function normalizeBaseURL(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new TypeError('AloreClientConfig.baseURL must be a non-empty URL string');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`Invalid AloreClientConfig.baseURL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`AloreClientConfig.baseURL must use http or https: ${raw}`);
  }
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return raw.slice(0, end);
}

/** Parse optional JWT `exp` claim (Unix seconds) to bound cache lifetime without storing raw credentials. */
export function parseGrantExpiryMs(grant?: string): number | undefined {
  if (!grant) return undefined;
  const parts = grant.split('.');
  if (parts.length !== 3 || !parts[1]) return undefined;
  const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  const bytes = base64DecodeStrict(padded);
  if (!bytes) return undefined;
  try {
    const payload = JSON.parse(utf8DecodeFatal(bytes)) as { exp?: unknown };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function validateConfig(cfg: AloreClientConfig): {
  baseURL: string;
  apiKey: string;
  minContract: string;
  maxContract?: string;
  authMode: 'bearer' | 'api-key';
  metaCacheTtlMs: number;
} {
  if (!cfg || typeof cfg !== 'object') {
    throw new TypeError('AloreClientConfig is required');
  }
  const baseURL = normalizeBaseURL(cfg.baseURL);
  if (typeof cfg.apiKey !== 'string' || cfg.apiKey.trim().length === 0) {
    throw new TypeError('AloreClientConfig.apiKey must be a non-empty string');
  }
  if (typeof cfg.minContract !== 'string' || !isValidSemver(cfg.minContract)) {
    throw new TypeError(`Invalid AloreClientConfig.minContract semver: ${String(cfg.minContract)}`);
  }
  if (cfg.maxContract !== undefined && !isValidSemver(cfg.maxContract)) {
    throw new TypeError(`Invalid AloreClientConfig.maxContract semver: ${String(cfg.maxContract)}`);
  }
  const authMode = cfg.authMode ?? 'bearer';
  if (authMode !== 'bearer' && authMode !== 'api-key') {
    throw new TypeError(`Invalid AloreClientConfig.authMode: ${String(authMode)}`);
  }
  const metaCacheTtlMs = cfg.metaCacheTtlMs ?? DEFAULT_META_CACHE_TTL_MS;
  if (
    typeof metaCacheTtlMs !== 'number' ||
    !Number.isFinite(metaCacheTtlMs) ||
    metaCacheTtlMs < 0
  ) {
    throw new RangeError('AloreClientConfig.metaCacheTtlMs must be a non-negative finite number');
  }
  return {
    baseURL,
    apiKey: cfg.apiKey,
    minContract: cfg.minContract,
    maxContract: cfg.maxContract,
    authMode,
    metaCacheTtlMs,
  };
}

function mergeRequiredFeatures(
  defaults: readonly string[],
  extra?: readonly string[],
): readonly string[] {
  if (!extra || extra.length === 0) return defaults;
  return [...new Set([...defaults, ...extra])];
}

/**
 * Construct a thin Alore platform client backed by pure composition over the official `openai` SDK.
 * `TenancyContext` is required at compile time and validated at runtime.
 */
export function aloreClient(cfg: AloreClientConfig, tenancy: TenancyContext): AloreClient {
  const validated = validateConfig(cfg);
  const tenancyHeaders = buildTenancyHeaders(tenancy, {
    subjectHeaderMode: cfg.subjectHeaderMode,
  });
  const frozenTenancy: Readonly<TenancyContext> = Object.freeze({ ...tenancy });

  // Scoped per-client cache context key (never stores raw credentials).
  const credentialDigest = sha256Hex(validated.apiKey).slice(0, 16);
  const grantDigest = tenancy.grant ? sha256Hex(tenancy.grant).slice(0, 16) : '';
  const clientScopeKey = `${validated.baseURL}\0${credentialDigest}\0${tenancy.orgRef ?? ''}\0${grantDigest}`;
  const grantExpiryMs = parseGrantExpiryMs(tenancy.grant);

  let cachedMeta: {
    scopeKey: string;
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
    baseURL: validated.baseURL,
    apiKey: validated.apiKey,
    authMode: validated.authMode,
    minContract: validated.minContract,
    maxContract: validated.maxContract,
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

  const defaultHeaders: Record<string, string | null | undefined> = {
    ...stripReservedTenancyHeaders(cfg.defaultHeaders),
    ...(validated.authMode === 'api-key'
      ? { Authorization: null, 'X-API-KEY': validated.apiKey }
      : {}),
    ...tenancyHeaders,
  };

  // Pure composition: stock OpenAI client with maxRetries: 0 + Alore custom fetch + thin error-unwrapping Proxy.
  const rawOpenAI = new OpenAI({
    baseURL: validated.baseURL,
    apiKey: validated.apiKey,
    organization: null,
    project: null,
    timeout: cfg.timeout,
    maxRetries: 0,
    defaultHeaders,
    fetch: transport.openaiFetch as never,
    dangerouslyAllowBrowser: cfg.dangerouslyAllowBrowser,
  });
  const openai = wrapOpenAIWithAlore(rawOpenAI);

  async function readOnlyImpl(
    req: ReadOnlyResponseRequest,
    opts?: AloreWriteOptions,
  ): Promise<EphemeralResponse | StoredResponse> {
    if ((req as { stream?: unknown }).stream === true) {
      throw new TypeError(
        'responses.readOnly forbids stream: true; use responses.readOnlyStream() for streaming previews.',
      );
    }
    const { baseItemId, x_alore: existingExt, store, stream: _stream, ...rest } = req;
    const effectiveStore = store === true;
    const body = {
      ...rest,
      store: effectiveStore,
      x_alore: {
        ...existingExt,
        history: 'read_only' as const,
        ...(baseItemId !== undefined ? { base_item_id: baseItemId } : {}),
      },
    };
    const res = await transport.requestJson<Record<string, unknown>>('/responses', {
      method: 'POST',
      body,
      headers: opts?.headers,
      signal: opts?.signal,
      timeout: opts?.timeout,
      idempotencyKey: opts?.idempotencyKey,
      maxRetries: 0,
      requireFeatures: mergeRequiredFeatures(['responses.read_only@1'], opts?.requireFeatures),
    });
    if (effectiveStore) {
      return { ...res, store: true } as StoredResponse;
    }
    return { ...res, store: false } as EphemeralResponse;
  }

  return {
    openai,
    tenancy: frozenTenancy,

    files: {
      async retrieve(id: string, opts?: AloreRequestOptions): Promise<AloreFileObject> {
        return transport.requestJson<AloreFileObject>(`/files/${encodeURIComponent(id)}`, {
          method: 'GET',
          ...opts,
        });
      },

      async status(id: string, opts?: AloreRequestOptions): Promise<AloreFileExtension> {
        const file = await transport.requestJson<AloreFileObject>(
          `/files/${encodeURIComponent(id)}`,
          {
            method: 'GET',
            ...opts,
          },
        );
        return projectFileStatus(file);
      },

      async readiness(
        id: string,
        opts?: AloreRequestOptions & { vectorStoreId?: string },
      ): Promise<FileReadiness> {
        return fetchFileReadiness(transport, id, opts);
      },

      async text(id: string, opts?: AloreRequestOptions): Promise<string> {
        const response = await transport.requestRaw(`/files/${encodeURIComponent(id)}/text`, {
          method: 'GET',
          ...opts,
          headers: mergeHeaders(opts?.headers, { Accept: 'application/json, text/plain' }),
        });
        const parsed = await parseFileTextResponse(response, id);
        return parsed.text;
      },

      async textResponse(id: string, opts?: AloreRequestOptions): Promise<FileTextResponse> {
        const response = await transport.requestRaw(`/files/${encodeURIComponent(id)}/text`, {
          method: 'GET',
          ...opts,
          headers: mergeHeaders(opts?.headers, { Accept: 'application/json, text/plain' }),
        });
        return parseFileTextResponse(response, id);
      },

      async pages(
        id: string,
        query?: FilePagesQuery,
        opts?: AloreRequestOptions,
      ): Promise<FilePagesResponse> {
        const raw = await transport.requestJson<unknown>(buildFilePagesPath(id, query), {
          method: 'GET',
          ...opts,
        });
        return parseFilePagesResponse(raw, id);
      },

      async fromUrl(req: FileFromUrlRequest, opts?: FileFromUrlOptions): Promise<AloreFileObject> {
        const { body, idempotencyKey } = prepareFileFromUrlRequest(req, opts);
        return transport.requestJson<AloreFileObject>('/files/from_url', {
          method: 'POST',
          body,
          headers: opts?.headers,
          signal: opts?.signal,
          timeout: opts?.timeout,
          idempotencyKey,
          allowLegacyFromUrlRetry: opts?.allowLegacyRetry === true,
          maxRetries: opts?.allowLegacyRetry === true ? opts?.maxRetries : 0,
          requireFeatures: opts?.requireFeatures,
        });
      },

      async register(req: FileRegisterRequest, opts?: AloreWriteOptions): Promise<AloreFileObject> {
        const body = {
          storage_ref: req.storageRef,
          sha256: req.sha256,
          filename: req.filename,
          ...(req.purpose !== undefined ? { purpose: req.purpose } : {}),
        };
        return transport.requestJson<AloreFileObject>('/files/register', {
          method: 'POST',
          body,
          ...opts,
          requireFeatures: mergeRequiredFeatures(['files.register@1'], opts?.requireFeatures),
        });
      },

      async reprocess(id: string, opts?: AloreWriteOptions): Promise<AloreFileObject> {
        return transport.requestJson<AloreFileObject>(
          `/files/${encodeURIComponent(id)}/reprocess`,
          {
            method: 'POST',
            ...opts,
            requireFeatures: mergeRequiredFeatures(['files.reprocess@1'], opts?.requireFeatures),
          },
        );
      },

      async waitFor(id: string, opts: FileWaitForOptions): Promise<FileReadiness> {
        return waitForFileReadiness(transport, id, opts);
      },

      upload(source: UploadSource, opts: ResumableUploadOptions): ResumableUploadHandle {
        return startResumableUpload(transport, source, opts);
      },
    },

    uploads: {
      async inspect(uploadId: string, opts?: AloreRequestOptions): Promise<UploadSession> {
        return inspectUploadSession(transport, uploadId, opts);
      },

      createForBrowser(
        req: BrowserUploadRequest,
        opts?: AloreWriteOptions,
      ): Promise<BrowserUploadSession> {
        return createBrowserUploadSession(transport, req, opts);
      },

      issueToken(uploadId: string, opts?: AloreRequestOptions): Promise<BrowserUploadSession> {
        return issueUploadToken(transport, uploadId, opts);
      },

      upload(source: UploadSource, opts: ResumableUploadOptions): ResumableUploadHandle {
        return startResumableUpload(transport, source, opts);
      },
    },

    vectorStores: {
      async searchPage(
        vectorStoreId: string,
        params: VectorStoreSearchParams,
        opts?: AloreRequestOptions,
      ): Promise<VectorStoreSearchPage> {
        return searchVectorStorePage(transport, vectorStoreId, params, opts);
      },

      search(
        vectorStoreId: string,
        params: VectorStoreSearchParams,
        opts?: VectorStoreSearchPaginationOptions,
      ): AsyncIterable<VectorStoreSearchPage> {
        return searchVectorStorePages(transport, vectorStoreId, params, opts);
      },
    },

    async search(req: SearchRequest, opts?: AloreRequestOptions): Promise<SearchResponse> {
      const raw = await transport.requestJson<unknown>('/search', {
        method: 'POST',
        body: req,
        ...opts,
        requireFeatures: mergeRequiredFeatures(['search.aggregate@1'], opts?.requireFeatures),
      });
      return decodeSearchResponse(raw);
    },

    async ocr(req: OcrRequest, opts?: AloreWriteOptions): Promise<OcrResponse> {
      return transport.requestJson<OcrResponse>('/ocr', {
        method: 'POST',
        body: req,
        ...opts,
        requireFeatures: mergeRequiredFeatures(['ocr@1'], opts?.requireFeatures),
      });
    },

    conversations: {
      sources: {
        async list(convId: string, opts?: AloreRequestOptions): Promise<string[]> {
          const res = await transport.requestJson<unknown>(
            `/conversations/${encodeURIComponent(convId)}/vector_stores`,
            {
              method: 'GET',
              ...opts,
              requireFeatures: mergeRequiredFeatures(
                ['conversations.sources@1'],
                opts?.requireFeatures,
              ),
            },
          );
          if (Array.isArray(res) && res.every((v) => typeof v === 'string')) {
            return res;
          }
          if (res && typeof res === 'object' && !Array.isArray(res)) {
            const record = res as Record<string, unknown>;
            if (
              Array.isArray(record.vector_store_ids) &&
              record.vector_store_ids.every((v) => typeof v === 'string')
            ) {
              return record.vector_store_ids;
            }
            if (
              Array.isArray(record.data) &&
              record.data.every(
                (entry) =>
                  typeof entry === 'object' &&
                  entry !== null &&
                  typeof (entry as Record<string, unknown>).id === 'string',
              )
            ) {
              return record.data.map((entry) => (entry as { id: string }).id);
            }
          }
          throw new AloreProtocolError(
            'invalid_conversation_sources_envelope',
            `GET /conversations/${convId}/vector_stores returned an unrecognized envelope shape.`,
          );
        },

        async attach(
          convId: string,
          vectorStoreId: string,
          opts?: AloreWriteOptions,
        ): Promise<void> {
          await transport.requestVoid(
            `/conversations/${encodeURIComponent(convId)}/vector_stores`,
            {
              method: 'POST',
              body: { vector_store_id: vectorStoreId },
              ...opts,
              requireFeatures: mergeRequiredFeatures(
                ['conversations.sources@1'],
                opts?.requireFeatures,
              ),
            },
          );
        },

        async detach(
          convId: string,
          vectorStoreId: string,
          opts?: AloreRequestOptions,
        ): Promise<void> {
          await transport.requestVoid(
            `/conversations/${encodeURIComponent(convId)}/vector_stores/${encodeURIComponent(vectorStoreId)}`,
            {
              method: 'DELETE',
              ...opts,
              requireFeatures: mergeRequiredFeatures(
                ['conversations.sources@1'],
                opts?.requireFeatures,
              ),
            },
          );
        },
      },

      async fork(
        convId: string,
        forkOpts?: ConversationForkRequest,
        reqOpts?: AloreWriteOptions,
      ): Promise<ForkedConversation> {
        const opts = forkOpts ?? {};
        const body = {
          ...(opts.itemId !== undefined ? { item_id: opts.itemId } : {}),
          ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
          ...(opts.inheritSources !== undefined ? { inherit_sources: opts.inheritSources } : {}),
        };
        return transport.requestJson<ForkedConversation>(
          `/conversations/${encodeURIComponent(convId)}/fork`,
          {
            method: 'POST',
            body,
            ...reqOpts,
            requireFeatures: mergeRequiredFeatures(
              ['conversations.fork@1'],
              reqOpts?.requireFeatures,
            ),
          },
        );
      },

      async persist(
        convId: string,
        response: StoredResponse | StoredResponseId,
        persistOpts?: { allowAdvanced?: boolean },
        reqOpts?: AloreWriteOptions,
      ): Promise<PersistedResponse> {
        let responseId: string;
        if (typeof response === 'string') {
          if (response.trim().length === 0) {
            throw new TypeError('conversations.persist requires a non-empty stored response ID');
          }
          responseId = response;
        } else if (response && typeof response === 'object') {
          if ((response as { store?: unknown }).store === false) {
            throw new TypeError(
              'conversations.persist cannot persist an EphemeralResponse (store: false); rerun with store: true.',
            );
          }
          if (typeof response.id !== 'string' || response.id.trim().length === 0) {
            throw new TypeError('conversations.persist requires a StoredResponse with a valid id');
          }
          responseId = response.id;
        } else {
          throw new TypeError(
            'conversations.persist requires a StoredResponse or stored response ID',
          );
        }

        const opts = persistOpts ?? {};
        const body = {
          x_alore: {
            from_response_id: responseId,
            ...(opts.allowAdvanced !== undefined ? { allow_advanced: opts.allowAdvanced } : {}),
          },
        };
        return transport.requestJson<PersistedResponse>(
          `/conversations/${encodeURIComponent(convId)}/persist`,
          { method: 'POST', body, ...reqOpts },
        );
      },
    },

    responses: {
      readOnly: readOnlyImpl as AloreClient['responses']['readOnly'],

      readOnlyStream(req: ReadOnlyStreamRequest, opts?: AloreWriteOptions): TurnHandle {
        const { baseItemId, x_alore: existingExt, store, ...rest } = req;
        return startResponsesTurn(
          transport,
          {
            ...rest,
            store: store ?? false,
            x_alore: {
              ...existingExt,
              history: 'read_only',
              ...(baseItemId !== undefined ? { base_item_id: baseItemId } : {}),
            },
          },
          {
            ...opts,
            requireFeatures: mergeRequiredFeatures(
              ['responses.read_only@1'],
              opts?.requireFeatures,
            ),
          },
        );
      },

      streamTurn(req: StreamTurnRequest, opts?: AloreWriteOptions): TurnHandle {
        return startResponsesTurn(transport, req, opts);
      },

      async replayEvents(
        responseId: string,
        opts?: { afterEventId?: string; signal?: AbortSignal } & AloreRequestOptions,
      ): Promise<TurnState> {
        return replayResponseEvents(transport, responseId, opts);
      },
    },

    decisions: {
      async create<C extends string>(
        req: DecisionRequest<C>,
        opts?: AloreWriteOptions,
      ): Promise<Decision<C>> {
        return transport.requestJson<Decision<C>>('/decisions', {
          method: 'POST',
          body: req,
          ...opts,
        });
      },

      async feedback(
        id: string,
        feedback: DecisionFeedback,
        opts?: AloreWriteOptions,
      ): Promise<void> {
        await transport.requestVoid(`/decisions/${encodeURIComponent(id)}/feedback`, {
          method: 'POST',
          body: {
            outcome: feedback.outcome,
            corrected_choice: feedback.correctedChoice,
            note_code: feedback.noteCode,
          },
          ...opts,
        });
      },

      async tasks(opts?: AloreRequestOptions): Promise<DecisionTasksResponse> {
        return transport.requestJson<DecisionTasksResponse>('/decisions/tasks', {
          method: 'GET',
          ...opts,
        });
      },

      async registerTask(
        task: DecisionTaskDefinition,
        opts?: AloreRequestOptions,
      ): Promise<DecisionTaskInfo> {
        return transport.requestJson<DecisionTaskInfo>('/decisions/tasks', {
          method: 'PUT',
          body: task,
          ...opts,
        });
      },

      async deleteTask(taskId: string, opts?: AloreRequestOptions): Promise<void> {
        await transport.requestVoid(`/decisions/tasks/${encodeURIComponent(taskId)}`, {
          method: 'DELETE',
          ...opts,
        });
      },
    },

    jobs: {
      submit<T extends JobType = JobType>(
        req: JobRequest<T>,
        idempotencyKey: string,
        opts?: Omit<AloreWriteOptions, 'idempotencyKey'>,
      ): Promise<Job<T>> {
        const validKey = assertIdempotencyKey(idempotencyKey);
        return transport.requestJson<Job<T>>('/jobs', {
          method: 'POST',
          body: req,
          ...opts,
          idempotencyKey: validKey,
          requireFeatures: mergeRequiredFeatures(['jobs@1'], opts?.requireFeatures),
        });
      },

      async get<T extends JobType = JobType>(
        id: string,
        opts?: AloreRequestOptions,
      ): Promise<Job<T>> {
        return transport.requestJson<Job<T>>(`/jobs/${encodeURIComponent(id)}`, {
          method: 'GET',
          ...opts,
          requireFeatures: mergeRequiredFeatures(['jobs@1'], opts?.requireFeatures),
        });
      },

      async cancel(id: string, opts?: AloreRequestOptions): Promise<void> {
        await transport.requestVoid(`/jobs/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          ...opts,
          requireFeatures: mergeRequiredFeatures(['jobs@1'], opts?.requireFeatures),
        });
      },
    },

    async meta(opts?: AloreMetaOptions): Promise<AloreMeta> {
      const now = Date.now();
      const currentEpoch = getMetaCacheEpoch();
      if (
        !opts?.refresh &&
        cachedMeta &&
        cachedMeta.scopeKey === clientScopeKey &&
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
        assertCompatibleContract(res.contract, validated.minContract, validated.maxContract);
        const snapshot: AloreMeta = { contract: res.contract, features: { ...res.features } };

        if (getMetaCacheEpoch() === requestEpoch) {
          const defaultExpiry = Date.now() + validated.metaCacheTtlMs;
          const expiresAt =
            grantExpiryMs !== undefined ? Math.min(defaultExpiry, grantExpiryMs) : defaultExpiry;
          const etag = response.headers.get('alore-features-etag')?.trim() ?? observedFeaturesEtag;
          cachedMeta = {
            scopeKey: clientScopeKey,
            epoch: requestEpoch,
            meta: snapshot,
            expiresAt,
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
