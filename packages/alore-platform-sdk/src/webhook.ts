import {
  base64DecodeStrict,
  concatBytes,
  hmacSha256Bytes,
  timingSafeEqualBytes,
  utf8DecodeFatal,
  utf8Encode,
} from './crypto.js';
import { AloreWebhookVerificationError, getHeaderValue, type HeaderBag } from './errors.js';
import { ALORE_EVENT_TYPES, type AloreEvent, type AloreEventType } from './types.js';

export type WebhookSecretEncoding = 'whsec_base64' | 'raw_utf8_legacy';

export interface WebhookSecretDescriptor {
  secret: string;
  encoding: WebhookSecretEncoding;
}

export type WebhookSecret = string | WebhookSecretDescriptor;

export type WebhookEnvelopeProfile = 'alore.evt/1' | 'rust-v1';

export interface VerifyWebhookOptions {
  /** Allowed clock skew / replay window in seconds (default: 300 = 5 minutes). */
  toleranceSeconds?: number;
  /** Override current time in Unix seconds (intended for deterministic tests). */
  nowSeconds?: number;
  /** Expected `client` field in the verified envelope; rejects deliveries for other clients. */
  expectedClient?: string;
  /** Expected `org_ref` field in the verified envelope when specified. */
  expectedOrgRef?: string | null;
  /**
   * Envelope validation profile:
   * - `'alore.evt/1'` (default): closed 8-key contract envelope.
   * - `'rust-v1'`: additionally accepts Rust's `schema: "alore.evt/1"` and `generation` fields.
   */
  envelopeProfile?: WebhookEnvelopeProfile;
}

const DEFAULT_TOLERANCE_SECONDS = 300;
const EVENT_TYPE_SET = new Set<string>(ALORE_EVENT_TYPES);
const ALLOWED_EVENT_KEYS = new Set([
  'id',
  'type',
  'time',
  'client',
  'org_ref',
  'subject',
  'seq',
  'data',
]);
const ALLOWED_RUST_EVENT_KEYS = new Set([...ALLOWED_EVENT_KEYS, 'schema', 'generation']);
const ALLOWED_SUBJECT_KEYS = new Set(['kind', 'id']);
const STRICT_RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

/**
 * Normalize deprecated webhook event aliases to their canonical event type.
 * Maps deprecated `vector_store.file_ready` -> `vector_store.file.completed`.
 */
export function normalizeWebhookEventType(
  type: AloreEventType,
): Exclude<AloreEventType, 'vector_store.file_ready'> {
  if (type === 'vector_store.file_ready') {
    return 'vector_store.file.completed';
  }
  return type;
}

function isStrictRfc3339DateTime(value: string): boolean {
  const match = STRICT_RFC3339_RE.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetSign = match[8];
  const offsetHour = match[9] ? Number(match[9]) : 0;
  const offsetMinute = match[10] ? Number(match[10]) : 0;

  if (month < 1 || month > 12) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  if (day < 1 || day > daysInMonth) return false;
  if (hour > 23 || minute > 59 || second > 60) return false;
  if (offsetSign && (offsetHour > 23 || offsetMinute > 59)) return false;

  return true;
}

function decodeSecret(entry: WebhookSecret): Uint8Array {
  if (typeof entry === 'string') {
    if (entry.trim().length === 0) {
      throw new AloreWebhookVerificationError(
        'invalid_secret',
        'Webhook secret must be non-empty.',
      );
    }
    const encoded = entry.startsWith('whsec_') ? entry.slice('whsec_'.length) : entry;
    const key = base64DecodeStrict(encoded);
    if (!key || key.byteLength === 0) {
      throw new AloreWebhookVerificationError(
        'invalid_secret',
        'Webhook secret must be valid base64 (optionally prefixed with whsec_), or use a typed { secret, encoding: "raw_utf8_legacy" } descriptor.',
      );
    }
    return key;
  }

  if (!entry || typeof entry !== 'object' || typeof entry.secret !== 'string') {
    throw new AloreWebhookVerificationError(
      'invalid_secret',
      'Webhook secret descriptor must provide a non-empty string secret and encoding.',
    );
  }
  if (entry.secret.length === 0) {
    throw new AloreWebhookVerificationError('invalid_secret', 'Webhook secret must be non-empty.');
  }

  if (entry.encoding === 'raw_utf8_legacy') {
    return utf8Encode(entry.secret);
  }
  if (entry.encoding === 'whsec_base64') {
    const encoded = entry.secret.startsWith('whsec_')
      ? entry.secret.slice('whsec_'.length)
      : entry.secret;
    const key = base64DecodeStrict(encoded);
    if (!key || key.byteLength === 0) {
      throw new AloreWebhookVerificationError(
        'invalid_secret',
        'whsec_base64 webhook secret must be valid base64.',
      );
    }
    return key;
  }

  throw new AloreWebhookVerificationError(
    'invalid_secret',
    `Unsupported webhook secret encoding: ${String((entry as { encoding?: unknown }).encoding)}.`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAloreEvent(
  value: unknown,
  profile: WebhookEnvelopeProfile,
): asserts value is AloreEvent {
  if (!isPlainObject(value)) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook payload must be a JSON object.',
    );
  }
  const allowedKeys = profile === 'rust-v1' ? ALLOWED_RUST_EVENT_KEYS : ALLOWED_EVENT_KEYS;
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new AloreWebhookVerificationError(
        'invalid_payload',
        `Unexpected field in ${profile} envelope: ${key}.`,
      );
    }
  }
  if (profile === 'rust-v1') {
    if (value.schema !== undefined && value.schema !== 'alore.evt/1') {
      throw new AloreWebhookVerificationError(
        'invalid_payload',
        `Unsupported webhook envelope schema: ${String(value.schema)}.`,
      );
    }
    if (
      value.generation !== undefined &&
      (typeof value.generation !== 'number' ||
        !Number.isInteger(value.generation) ||
        value.generation < 0)
    ) {
      throw new AloreWebhookVerificationError(
        'invalid_payload',
        'Webhook envelope field "generation" must be a non-negative integer.',
      );
    }
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook envelope field "id" must be a non-empty string.',
    );
  }
  if (typeof value.type !== 'string' || !EVENT_TYPE_SET.has(value.type)) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      `Unknown webhook event type: ${String(value.type)}.`,
    );
  }
  if (typeof value.time !== 'string' || !isStrictRfc3339DateTime(value.time)) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook envelope field "time" must be a strict RFC 3339 date-time string.',
    );
  }
  if (typeof value.client !== 'string' || value.client.length === 0) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook envelope field "client" must be a non-empty string.',
    );
  }
  if (value.org_ref !== null && typeof value.org_ref !== 'string') {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook envelope field "org_ref" must be a string or null.',
    );
  }
  if (!isPlainObject(value.subject)) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook envelope field "subject" must be an object.',
    );
  }
  for (const key of Object.keys(value.subject)) {
    if (!ALLOWED_SUBJECT_KEYS.has(key)) {
      throw new AloreWebhookVerificationError(
        'invalid_payload',
        `Unexpected field in webhook subject: ${key}.`,
      );
    }
  }
  if (
    typeof value.subject.kind !== 'string' ||
    value.subject.kind.length === 0 ||
    typeof value.subject.id !== 'string' ||
    value.subject.id.length === 0
  ) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook envelope "subject" must contain non-empty "kind" and "id" strings.',
    );
  }
  if (typeof value.seq !== 'number' || !Number.isInteger(value.seq) || value.seq < 0) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook envelope field "seq" must be a non-negative integer.',
    );
  }
  if (!isPlainObject(value.data)) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook envelope field "data" must be a JSON object.',
    );
  }
}

/**
 * Verify a Standard Webhooks delivery (`webhook-id`, `webhook-timestamp`, `webhook-signature`)
 * over exact raw payload bytes and parse the verified `alore.evt/1` event envelope.
 *
 * Supports typed dual-key rotation (`whsec_base64` vs `raw_utf8_legacy`), asserts
 * `parsed.id === webhook-id`, enforces strict RFC 3339 `time`, and optionally verifies
 * `expectedClient` and `expectedOrgRef`.
 */
export function verifyWebhook(
  rawBody: string | Uint8Array,
  headers: HeaderBag,
  secret: WebhookSecret | readonly WebhookSecret[],
  options: VerifyWebhookOptions = {},
): AloreEvent {
  const secretList: readonly WebhookSecret[] = Array.isArray(secret) ? secret : [secret];
  if (secretList.length === 0) {
    throw new AloreWebhookVerificationError('invalid_secret', 'At least one secret is required.');
  }
  const keys = secretList.map((entry) => decodeSecret(entry));

  const webhookId = getHeaderValue(headers, 'webhook-id')?.trim();
  const webhookTimestamp = getHeaderValue(headers, 'webhook-timestamp')?.trim();
  const webhookSignature = getHeaderValue(headers, 'webhook-signature')?.trim();

  if (!webhookId) {
    throw new AloreWebhookVerificationError('missing_header', 'Missing webhook-id header.');
  }
  if (!webhookTimestamp) {
    throw new AloreWebhookVerificationError('missing_header', 'Missing webhook-timestamp header.');
  }
  if (!webhookSignature) {
    throw new AloreWebhookVerificationError('missing_header', 'Missing webhook-signature header.');
  }

  if (!/^\d+$/.test(webhookTimestamp)) {
    throw new AloreWebhookVerificationError(
      'invalid_timestamp',
      'webhook-timestamp must be an integer Unix timestamp in seconds.',
    );
  }
  const timestamp = Number(webhookTimestamp);
  if (!Number.isSafeInteger(timestamp)) {
    throw new AloreWebhookVerificationError(
      'invalid_timestamp',
      'webhook-timestamp is out of safe integer range.',
    );
  }

  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError('toleranceSeconds must be a non-negative finite number.');
  }
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof nowSeconds !== 'number' || !Number.isFinite(nowSeconds)) {
    throw new RangeError('nowSeconds must be a finite number.');
  }
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    throw new AloreWebhookVerificationError(
      'timestamp_outside_tolerance',
      `webhook-timestamp ${timestamp} is outside tolerance (${tolerance}s) of ${nowSeconds}.`,
    );
  }

  // HMAC exact raw bytes without decoding/re-encoding Uint8Array as UTF-8.
  const rawBodyBytes = typeof rawBody === 'string' ? utf8Encode(rawBody) : rawBody;
  const signedPrefix = utf8Encode(`${webhookId}.${webhookTimestamp}.`);
  const signedBytes = concatBytes(signedPrefix, rawBodyBytes);

  const candidateSignatures: Uint8Array[] = [];
  for (const token of webhookSignature.split(/\s+/)) {
    const comma = token.indexOf(',');
    if (comma > 0) {
      const version = token.slice(0, comma);
      const signatureBase64 = token.slice(comma + 1);
      if (version === 'v1' && signatureBase64.length > 0) {
        const decoded = base64DecodeStrict(signatureBase64);
        if (decoded && decoded.byteLength > 0) {
          candidateSignatures.push(decoded);
        }
      }
    }
  }

  let matched = false;
  for (const key of keys) {
    const expected = hmacSha256Bytes(key, signedBytes);
    for (const candidate of candidateSignatures) {
      if (timingSafeEqualBytes(candidate, expected)) {
        matched = true;
      }
    }
  }

  if (!matched) {
    throw new AloreWebhookVerificationError(
      'invalid_signature',
      'No valid v1 webhook signature matched.',
    );
  }

  let bodyText: string;
  try {
    bodyText = typeof rawBody === 'string' ? rawBody : utf8DecodeFatal(rawBodyBytes);
  } catch {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      'Webhook body is not valid UTF-8 JSON.',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new AloreWebhookVerificationError('invalid_payload', 'Webhook body is not valid JSON.');
  }

  const profile = options.envelopeProfile ?? 'alore.evt/1';
  assertAloreEvent(parsed, profile);

  if (parsed.id !== webhookId) {
    throw new AloreWebhookVerificationError(
      'invalid_payload',
      `Webhook payload id "${parsed.id}" does not match webhook-id header "${webhookId}".`,
    );
  }

  if (options.expectedClient !== undefined && parsed.client !== options.expectedClient) {
    throw new AloreWebhookVerificationError(
      'client_mismatch',
      `Webhook client "${parsed.client}" does not match expected client "${options.expectedClient}".`,
    );
  }

  if (options.expectedOrgRef !== undefined && parsed.org_ref !== options.expectedOrgRef) {
    throw new AloreWebhookVerificationError(
      'client_mismatch',
      `Webhook org_ref "${String(parsed.org_ref)}" does not match expected org_ref "${String(options.expectedOrgRef)}".`,
    );
  }

  return parsed;
}
