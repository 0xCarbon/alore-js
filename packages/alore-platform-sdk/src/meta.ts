// Shared zero-dependency `/meta` validation and monotonic cache epoch helper.
// Imported by both `client.ts` and `browser.ts` without pulling `openai` into browser bundles.
import { isValidSemver } from './semver.js';
import type { AloreMeta } from './types.js';

export const DEFAULT_META_CACHE_TTL_MS = 60_000;

/**
 * Monotonic cache invalidation epoch for `resetMetaCache()`.
 * Using an integer epoch keeps zero global references to client instances, preventing memory
 * and credential retention leaks in multi-tenant servers.
 */
let metaCacheEpoch = 0;

/** Read the current `/meta` invalidation epoch. */
export function getMetaCacheEpoch(): number {
  return metaCacheEpoch;
}

/** Invalidate all per-client `meta()` compatibility caches without retaining client references. */
export function resetMetaCache(): void {
  metaCacheEpoch += 1;
}

/** Validate a decoded `GET /meta` response payload. */
export function assertAloreMeta(value: unknown): asserts value is AloreMeta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Invalid GET /meta response: expected JSON object');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.contract !== 'string' || !isValidSemver(record.contract)) {
    throw new TypeError(`Invalid GET /meta contract semver: ${String(record.contract)}`);
  }
  const { features } = record;
  if (
    typeof features !== 'object' ||
    features === null ||
    Array.isArray(features) ||
    Object.values(features).some((revision) => !Number.isInteger(revision) || revision < 1)
  ) {
    throw new TypeError('Invalid GET /meta features: expected an object of feature revisions');
  }
}
