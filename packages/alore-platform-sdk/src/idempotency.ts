import { randomUuid, sha256Hex } from './crypto.js';

/**
 * Exact Rust `files/v1/model.rs` idempotency key grammar:
 * 1..=128 printable ASCII graphic bytes (0x21..=0x7E) without whitespace or control chars.
 */
export const IDEMPOTENCY_KEY_RE = /^[!-~]{1,128}$/;

/** Maximum namespace length for `deriveIdempotencyKey` (`namespace` + `:` + 64 hex chars <= 128). */
export const MAX_IDEMPOTENCY_NAMESPACE_LEN = 63;

/** Maximum prefix length for `generateIdempotencyKey` (`prefix` + `_` + 36 UUID chars <= 128). */
export const MAX_IDEMPOTENCY_PREFIX_LEN = 91;

const NAMESPACE_RE = /^[!-~]{1,63}$/;
const PREFIX_RE = /^[!-~]{1,91}$/;

/** Generate a fresh cryptographically random idempotency key matching `^[!-~]{1,128}$`. */
export function generateIdempotencyKey(prefix?: string): string {
  const id = randomUuid();
  if (prefix === undefined) return id;
  if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
    throw new TypeError(
      `Idempotency key prefix must match ^[!-~]{1,${MAX_IDEMPOTENCY_PREFIX_LEN}}$ (printable ASCII, no whitespace)`,
    );
  }
  return assertIdempotencyKey(`${prefix}_${id}`);
}

/**
 * Deterministically derive an idempotency key from a domain operation namespace and receipt parts
 * (for example `deriveIdempotencyKey('jobs.submit', [orgId, receiptId])`).
 *
 * `namespace` is capped at 63 printable ASCII graphic characters so `${namespace}:${sha256}`
 * never exceeds Rust's 128-byte limit.
 */
export function deriveIdempotencyKey(
  namespace: string,
  parts: readonly (string | number | boolean | null | undefined)[],
): string {
  if (typeof namespace !== 'string' || !NAMESPACE_RE.test(namespace)) {
    throw new TypeError(
      `Idempotency key namespace must match ^[!-~]{1,${MAX_IDEMPOTENCY_NAMESPACE_LEN}}$ (printable ASCII, no whitespace, <= 63 chars)`,
    );
  }
  // Preserve both the primitive type and the boundary of every receipt part.
  const tuple = parts.map((part) => {
    const value = Object.is(part, -0) ? '-0' : String(part);
    return [typeof part, value];
  });
  const digest = sha256Hex(JSON.stringify([namespace, tuple]));
  return assertIdempotencyKey(`${namespace}:${digest}`);
}

/** Validate an `Idempotency-Key` against Rust's exact `^[!-~]{1,128}$` grammar. */
export function assertIdempotencyKey(key: string): string {
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY_RE.test(key)) {
    throw new TypeError(
      'idempotencyKey must be 1..=128 printable ASCII characters without whitespace (^[!-~]{1,128}$)',
    );
  }
  return key;
}

export function hasHeader(
  headers: Headers | Record<string, string | null | undefined> | undefined,
  name: string,
): boolean {
  if (!headers) return false;
  const target = name.toLowerCase();
  if (typeof (headers as Headers).get === 'function') {
    const value = (headers as Headers).get(target);
    return typeof value === 'string' && value.trim().length > 0;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return typeof v === 'string' && v.trim().length > 0;
    }
  }
  return false;
}

export function mergeHeaders(
  existing: Headers | Record<string, string | null | undefined> | undefined,
  additions: Record<string, string | null | undefined>,
): Record<string, string | null | undefined> {
  const out: Record<string, string | null | undefined> = {};
  if (existing) {
    if (typeof (existing as Headers).forEach === 'function') {
      (existing as Headers).forEach((value, key) => {
        out[key] = value;
      });
    } else {
      Object.assign(out, existing);
    }
  }
  Object.assign(out, additions);
  return out;
}
