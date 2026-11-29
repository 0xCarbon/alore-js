// Optional Stage 4 BLAKE3 Web Worker helper (`@alore/platform-sdk/worker`).
// Strictly decoupled from PDF extraction WASM modules (never bundled or referenced here).
// Accepts an app-owned `workerFactory` so bundlers (Next.js, webpack, Vite) resolve worker URLs cleanly,
// and falls back silently when Web Workers, WASM, or CSP `wasm-unsafe-eval` are unavailable.
import { DEFAULT_UPLOAD_PART_BYTES } from './files.js';

export const BLAKE3_SUBTREE_PART_BYTES = DEFAULT_UPLOAD_PART_BYTES; // 8 MiB aligned BLAKE3 subtrees

export interface HashWorkerLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  addEventListener(type: 'message' | 'error', listener: (event: unknown) => void): void;
  removeEventListener(type: 'message' | 'error', listener: (event: unknown) => void): void;
  terminate(): void;
}

export type WorkerFactory = () => HashWorkerLike;

export interface Blake3HashRequest {
  type: 'blake3.hash';
  requestId: string;
  partSizeBytes: number;
  source: Blob | Uint8Array;
}

export interface Blake3HashResult {
  supported: true;
  /** Hex-encoded BLAKE3 root kept strictly in memory (never persisted to IndexedDB). */
  rootHex: string;
  /** Per-part subtree hex digests for aligned 8 MiB possession proofs. */
  partDigestsHex: readonly string[];
  bytesHashed: number;
  elapsedMs: number;
}

export interface Blake3FallbackResult {
  supported: false;
  reason: 'worker_unavailable' | 'wasm_unavailable' | 'worker_factory_failed' | 'worker_error';
  detail?: string;
}

export type Blake3ComputeOutcome = Blake3HashResult | Blake3FallbackResult;

export interface Blake3WorkerClientOptions {
  /** App-owned Worker factory (e.g. `() => new Worker(new URL('./blake3.worker', import.meta.url), { type: 'module' })`). */
  workerFactory?: WorkerFactory;
  /** Part subtree size in bytes (default: 8 MiB aligned BLAKE3 subtree). */
  partSizeBytes?: number;
}

export interface Blake3WorkerClient {
  hash(source: Blob | Uint8Array, opts?: { signal?: AbortSignal }): Promise<Blake3ComputeOutcome>;
  terminate(): void;
}

export interface PossessionClaimDecisionInput {
  /** Measured probability of an eligible successful in-org claim (`0..1`). */
  hitProbability: number;
  /** Time saved on a hit relative to streaming the same bytes (ms). */
  hitTimeSavedMs: number;
  /** Extra time paid on a miss (hashing + worker startup + preflight RTT) (ms). */
  missPenaltyMs: number;
  /** Source must be rewindable (Blob/File, Uint8Array, or range reader). */
  isRewindable: boolean;
  /** Server must advertise in-org claim capability for this client/origin. */
  hasInOrgCapability: boolean;
  /** Source byte length. */
  bytes: number;
  /** Working-set cap in bytes (default: 512 MiB). */
  maxWorkingSetBytes?: number;
}

/**
 * Chapter 24 decision rule: attempt an in-org possession claim ONLY when source is rewindable,
 * within the working-set budget, server capability is enabled, `H > 0`, and expected time saved
 * `p * H - (1 - p) * M > 0` (equivalently `p > M / (H + M)`).
 */
export function shouldAttemptPossessionClaim(input: PossessionClaimDecisionInput): boolean {
  if (!input.isRewindable || !input.hasInOrgCapability) return false;
  const maxBytes = input.maxWorkingSetBytes ?? 512 * 1024 * 1024;
  if (!Number.isFinite(input.bytes) || input.bytes <= 0 || input.bytes > maxBytes) return false;
  if (!Number.isFinite(input.hitTimeSavedMs) || input.hitTimeSavedMs <= 0) return false;
  if (!Number.isFinite(input.missPenaltyMs) || input.missPenaltyMs < 0) return false;
  if (
    !Number.isFinite(input.hitProbability) ||
    input.hitProbability <= 0 ||
    input.hitProbability > 1
  ) {
    return false;
  }
  const expectedSavedMs =
    input.hitProbability * input.hitTimeSavedMs - (1 - input.hitProbability) * input.missPenaltyMs;
  return expectedSavedMs > 0;
}

/**
 * Lazily-initialized BLAKE3 worker client using an injectable `workerFactory`.
 * Never hashes large files on the main thread: if Workers, WebAssembly, or the worker factory
 * fail (including CSP `wasm-unsafe-eval` restrictions), resolves cleanly with `{ supported: false }`
 * so callers fall back silently to ordinary streaming upload.
 */
export function createBlake3WorkerClient(
  options: Blake3WorkerClientOptions = {},
): Blake3WorkerClient {
  const partSizeBytes = options.partSizeBytes ?? BLAKE3_SUBTREE_PART_BYTES;
  let worker: HashWorkerLike | null = null;
  let seq = 0;

  function ensureWorker(): { worker: HashWorkerLike } | Blake3FallbackResult {
    if (typeof WebAssembly === 'undefined') {
      return { supported: false, reason: 'wasm_unavailable' };
    }
    if (!options.workerFactory) {
      return {
        supported: false,
        reason: 'worker_unavailable',
        detail: 'No workerFactory provided; falling back to streaming upload.',
      };
    }
    if (worker) return { worker };
    try {
      worker = options.workerFactory();
      return { worker };
    } catch (err) {
      return {
        supported: false,
        reason: 'worker_factory_failed',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    hash(source, opts) {
      const startedAt = Date.now();
      const ready = ensureWorker();
      if ('supported' in ready) {
        return Promise.resolve(ready);
      }

      if (opts?.signal?.aborted) {
        return Promise.reject(opts.signal.reason ?? new DOMException('Aborted', 'AbortError'));
      }

      seq += 1;
      const requestId = `b3_${seq}`;
      const activeWorker = ready.worker;

      return new Promise<Blake3ComputeOutcome>((resolve, reject) => {
        const cleanup = () => {
          activeWorker.removeEventListener('message', onMessage);
          activeWorker.removeEventListener('error', onError);
          opts?.signal?.removeEventListener('abort', onAbort);
        };

        const onAbort = () => {
          cleanup();
          reject(opts?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };

        const onMessage = (rawEvent: unknown) => {
          const data = (rawEvent as { data?: Record<string, unknown> })?.data;
          if (!data || data.requestId !== requestId) return;
          cleanup();
          if (data.error) {
            resolve({
              supported: false,
              reason: 'worker_error',
              detail: String(data.error),
            });
            return;
          }
          if (typeof data.rootHex !== 'string' || !Array.isArray(data.partDigestsHex)) {
            resolve({
              supported: false,
              reason: 'worker_error',
              detail: 'Worker returned malformed BLAKE3 response.',
            });
            return;
          }
          let bytesHashed: number;
          if (typeof data.bytesHashed === 'number') {
            bytesHashed = data.bytesHashed;
          } else if (source instanceof Uint8Array) {
            bytesHashed = source.byteLength;
          } else {
            bytesHashed = source.size;
          }
          resolve({
            supported: true,
            rootHex: data.rootHex,
            partDigestsHex: data.partDigestsHex.map(String),
            bytesHashed,
            elapsedMs: Date.now() - startedAt,
          });
        };

        const onError = (errEvent: unknown) => {
          cleanup();
          // Terminate and clear dead worker so subsequent hash() calls spawn a clean instance.
          try {
            activeWorker.terminate();
          } catch {
            // ignore termination errors on already crashed workers
          }
          if (worker === activeWorker) {
            worker = null;
          }
          const detail =
            errEvent && typeof errEvent === 'object' && 'message' in errEvent
              ? String((errEvent as { message?: unknown }).message)
              : 'Worker execution failed';
          resolve({ supported: false, reason: 'worker_error', detail });
        };

        activeWorker.addEventListener('message', onMessage);
        activeWorker.addEventListener('error', onError);
        opts?.signal?.addEventListener('abort', onAbort, { once: true });

        const req: Blake3HashRequest = {
          type: 'blake3.hash',
          requestId,
          partSizeBytes,
          source,
        };
        try {
          activeWorker.postMessage(req);
        } catch (err) {
          cleanup();
          resolve({
            supported: false,
            reason: 'worker_error',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },

    terminate() {
      if (worker) {
        worker.terminate();
        worker = null;
      }
    },
  };
}
