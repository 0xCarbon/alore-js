import { loadFakeContract } from '@alore/platform-contract/fake';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import OpenAI from 'openai';

import { aloreBrowserClient } from '../src/browser.js';
import {
  aloreClient,
  AloreConflictError,
  AloreContractVersionError,
  AloreNotImplementedError,
  AlorePayloadTooLargeError,
  AloreProblemError,
  AloreUnavailableError,
  assertIdempotencyKey,
  buildTenancyHeaders,
  deriveIdempotencyKey,
  generateIdempotencyKey,
  resetMetaCache,
} from '../src/index.js';
import { createAloreTransport } from '../src/transport.js';
import {
  AloreWebhookVerificationError,
  normalizeWebhookEventType,
  verifyWebhook,
} from '../src/webhooks.js';
import {
  createBlake3WorkerClient,
  type HashWorkerLike,
  shouldAttemptPossessionClaim,
} from '../src/worker.js';

const contract = loadFakeContract();

function problemResponse(
  type: string,
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({
      type,
      title: type,
      status,
      detail: message,
      error: { type, message, code, param: null },
    }),
    {
      status,
      headers: { 'content-type': 'application/problem+json', ...extraHeaders },
    },
  );
}

// ---------------------------------------------------------------- pure composition & retry classification

test('pure composition: client.openai is an OpenAI instance without subclassing internals', () => {
  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      fetch: async () => Response.json({}),
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'synthetic' },
  );
  assert.ok(client.openai instanceof OpenAI);
  assert.equal(Object.getPrototypeOf(client.openai), OpenAI.prototype);
});

test('per-operation retry policy: read-only search POST retries 503; 409, creates, tool submits and legacy fromUrl NEVER retry', async () => {
  const counts = {
    vsSearch: 0,
    aggregateSearch: 0,
    conflict409: 0,
    fromUrlLegacy: 0,
    createResponse: 0,
    submitTools: 0,
  };

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 2,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/ai/v1/vector_stores/vs-1/search') {
          counts.vsSearch += 1;
          if (counts.vsSearch === 1) {
            return problemResponse('unavailable', 503, 'unavailable', 'temp', {
              'retry-after-ms': '1',
            });
          }
          return Response.json({
            object: 'vector_store.search_results.page',
            data: [{ file_id: 'f-1', score: 0.9, content: [{ type: 'text', text: 'ok' }] }],
            has_more: false,
            next_page: null,
          });
        }
        if (path === '/ai/v1/search') {
          counts.aggregateSearch += 1;
          if (counts.aggregateSearch === 1) {
            return problemResponse('rate_limited', 429, 'rate_limited', 'slow down', {
              'retry-after-ms': '1',
            });
          }
          return Response.json({
            data: [{ vector_store_id: 'vs-1', file_id: 'f-1', score: 0.9, content: [] }],
            has_more: false,
            next_page: null,
          });
        }
        if (path === '/ai/v1/jobs') {
          counts.conflict409 += 1;
          return problemResponse('conflict', 409, 'idempotency_in_flight', 'conflict');
        }
        if (path === '/ai/v1/files/from_url') {
          counts.fromUrlLegacy += 1;
          return problemResponse('unavailable', 503, 'unavailable', 'temp', {
            'retry-after-ms': '1',
          });
        }
        if (path === '/ai/v1/responses') {
          counts.createResponse += 1;
          return problemResponse('unavailable', 503, 'unavailable', 'temp', {
            'retry-after-ms': '1',
          });
        }
        if (path === '/ai/v1/threads/t-1/runs/r-1/submit_tool_outputs') {
          counts.submitTools += 1;
          return problemResponse('unavailable', 503, 'unavailable', 'temp', {
            'retry-after-ms': '1',
          });
        }
        return problemResponse('not_found', 404, 'not_found', 'missing');
      },
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'synthetic' },
  );

  // Read-only search POSTs MUST retry transient 429/503 even without Idempotency-Key
  const page = await client.vectorStores.searchPage('vs-1', { query: 'contract' });
  assert.equal(page.data[0]?.file_id, 'f-1');
  assert.equal(counts.vsSearch, 2);

  const aggregated = await client.search({ vector_store_ids: ['vs-1'], query: 'contract' });
  assert.equal(aggregated.data[0]?.file_id, 'f-1');
  assert.equal(counts.aggregateSearch, 2);

  // HTTP 409 MUST NEVER retry even with Idempotency-Key
  await assert.rejects(
    () =>
      client.jobs.submit(
        { type: 'ocr', class: 'normal', input_ref: { file_id: 'f-1' } },
        'valid-key-409',
      ),
    AloreConflictError,
  );
  assert.equal(counts.conflict409, 1);

  // Legacy fromUrl MUST NEVER auto-retry even when idempotencyKey is passed
  await assert.rejects(
    () =>
      client.files.fromUrl(
        {
          url: 'https://storage.example.invalid/doc.pdf',
          sha256: 'a'.repeat(64),
          filename: 'doc.pdf',
          mime_type: 'application/pdf',
          bytes: 100,
        },
        { idempotencyKey: 'from-url-key-1' },
      ),
    AloreProblemError,
  );
  assert.equal(counts.fromUrlLegacy, 1);

  // Turn creation MUST NEVER auto-retry even with Idempotency-Key
  await assert.rejects(
    () =>
      client.openai.post('/responses', {
        body: { model: 'anga-1-saci', input: 'hi' },
        headers: { 'Idempotency-Key': 'resp-key-1' },
      }),
    AloreProblemError,
  );
  assert.equal(counts.createResponse, 1);

  // Tool output submission MUST NEVER auto-retry even with Idempotency-Key
  await assert.rejects(
    () =>
      client.openai.post('/threads/t-1/runs/r-1/submit_tool_outputs', {
        body: { tool_outputs: [] },
        headers: { 'Idempotency-Key': 'tool-key-1' },
      }),
    AloreProblemError,
  );
  assert.equal(counts.submitTools, 1);
});

// ---------------------------------------------------------------- verifyWebhook fixes

test('verifyWebhook: exact raw-byte HMAC, parsed.id === webhook-id, strict RFC 3339, typed dual-key rotation, expectedClient, rust-v1 profile', () => {
  const now = 1_700_000_000;
  const fixture = (
    contract.fixtures['events/response-verified.json'] as {
      instance: Record<string, unknown> & { id: string; client: string };
    }
  ).instance;

  const signRaw = (id: string, ts: number, bodyBytes: Uint8Array, keyBytes: Uint8Array) => {
    const prefix = Buffer.from(`${id}.${ts}.`, 'utf8');
    const signed = Buffer.concat([prefix, Buffer.from(bodyBytes)]);
    const sig = createHmac('sha256', keyBytes).update(signed).digest('base64');
    return {
      'webhook-id': id,
      'webhook-timestamp': String(ts),
      'webhook-signature': `v1,${sig}`,
    };
  };

  // 1. Typed dual-key rotation: unprefixed raw_utf8_legacy ("QUJD" like Rust webhooks.rs) + whsec_base64 #no-spell-check-line
  const rawLegacyKey = 'QUJD'; // #no-spell-check-line
  const prefixedBytes = Buffer.from('rotated-new-secret');
  const prefixedKey = `whsec_${prefixedBytes.toString('base64')}`;
  const body = Buffer.from(JSON.stringify(fixture), 'utf8');

  const legacyHeaders = signRaw(fixture.id, now, body, Buffer.from(rawLegacyKey, 'utf8'));
  const rotationKeys = [
    { secret: rawLegacyKey, encoding: 'raw_utf8_legacy' as const },
    { secret: prefixedKey, encoding: 'whsec_base64' as const },
  ];
  assert.deepEqual(verifyWebhook(body, legacyHeaders, rotationKeys, { nowSeconds: now }), fixture);

  const newHeaders = signRaw(fixture.id, now, body, prefixedBytes);
  assert.deepEqual(verifyWebhook(body, newHeaders, rotationKeys, { nowSeconds: now }), fixture);

  // 2. Non-UTF-8 raw bytes: signature MUST verify exact bytes (fail as invalid_payload on JSON decode, NOT invalid_signature!)
  const nonUtf8Body = Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d]);
  const nonUtf8Headers = signRaw('evt_bin', now, nonUtf8Body, prefixedBytes);
  assert.throws(
    () => verifyWebhook(nonUtf8Body, nonUtf8Headers, prefixedKey, { nowSeconds: now }),
    (err: unknown) =>
      err instanceof AloreWebhookVerificationError && err.reason === 'invalid_payload',
  );

  // 3. Mismatched parsed.id !== webhook-id header MUST be rejected
  const mismatchedHeaders = signRaw('evt_different_header', now, body, prefixedBytes);
  assert.throws(
    () => verifyWebhook(body, mismatchedHeaders, prefixedKey, { nowSeconds: now }),
    (err: unknown) =>
      err instanceof AloreWebhookVerificationError &&
      err.reason === 'invalid_payload' &&
      /does not match webhook-id/i.test(err.message),
  );

  // 4. Strict RFC 3339 time validation rejects loose Date.parse strings and impossible calendar dates
  for (const badTime of [
    'Jan 1 2026',
    '2026-01-01',
    '2026-02-30T00:00:00Z',
    '2026-13-01T00:00:00Z',
  ]) {
    const badBody = Buffer.from(JSON.stringify({ ...fixture, time: badTime }), 'utf8');
    const badHeaders = signRaw(fixture.id, now, badBody, prefixedBytes);
    assert.throws(
      () => verifyWebhook(badBody, badHeaders, prefixedKey, { nowSeconds: now }),
      (err: unknown) =>
        err instanceof AloreWebhookVerificationError &&
        err.reason === 'invalid_payload' &&
        /RFC 3339/i.test(err.message),
      `expected bad time "${badTime}" to be rejected`,
    );
  }

  // 5. Optional expectedClient check rejects other clients
  assert.deepEqual(
    verifyWebhook(body, newHeaders, prefixedKey, {
      nowSeconds: now,
      expectedClient: fixture.client,
    }),
    fixture,
  );
  assert.throws(
    () =>
      verifyWebhook(body, newHeaders, prefixedKey, {
        nowSeconds: now,
        expectedClient: 'other-client',
      }),
    (err: unknown) =>
      err instanceof AloreWebhookVerificationError && err.reason === 'client_mismatch',
  );

  // 6. Rust envelope profile (`schema` + `generation`) accepted under `rust-v1` and rejected under closed default
  const rustEnvelope = { schema: 'alore.evt/1', ...fixture, generation: fixture.seq };
  const rustBody = Buffer.from(JSON.stringify(rustEnvelope), 'utf8');
  const rustHeaders = signRaw(fixture.id, now, rustBody, prefixedBytes);
  assert.throws(
    () => verifyWebhook(rustBody, rustHeaders, prefixedKey, { nowSeconds: now }),
    (err: unknown) =>
      err instanceof AloreWebhookVerificationError && err.reason === 'invalid_payload',
  );
  assert.deepEqual(
    verifyWebhook(rustBody, rustHeaders, prefixedKey, {
      nowSeconds: now,
      envelopeProfile: 'rust-v1',
    }),
    rustEnvelope,
  );

  // 7. Canonical event normalization
  assert.equal(normalizeWebhookEventType('vector_store.file_ready'), 'vector_store.file.completed');
  assert.equal(
    normalizeWebhookEventType('vector_store.file.completed'),
    'vector_store.file.completed',
  );
});

// ---------------------------------------------------------------- idempotency & tenancy bounds

test('idempotency grammar enforces ^[!-~]{1,128}$ and namespace <= 63; tenancy enforces <= 128 UTF-8 bytes', () => {
  assert.equal(assertIdempotencyKey('a'.repeat(128)), 'a'.repeat(128));
  assert.throws(() => assertIdempotencyKey('a'.repeat(129)), TypeError);
  assert.throws(() => assertIdempotencyKey('has space'), TypeError);
  assert.throws(() => assertIdempotencyKey('has\ttab'), TypeError);
  assert.throws(() => assertIdempotencyKey('café'), TypeError);
  assert.throws(() => assertIdempotencyKey(''), TypeError);

  const maxNs = 'n'.repeat(63);
  const derived = deriveIdempotencyKey(maxNs, ['org-1', 42]);
  assert.equal(derived.length, 63 + 1 + 64);
  assert.equal(derived.length, 128);
  assert.throws(() => deriveIdempotencyKey('n'.repeat(64), ['org-1']), TypeError);
  assert.throws(() => deriveIdempotencyKey('bad space', ['org-1']), TypeError);

  // SHA-256 parity with node:crypto
  const expectedDigest = createHash('sha256')
    .update(
      JSON.stringify([
        'jobs.submit',
        [
          ['string', 'org-1'],
          ['number', '42'],
        ],
      ]),
    )
    .digest('hex');
  assert.equal(deriveIdempotencyKey('jobs.submit', ['org-1', 42]), `jobs.submit:${expectedDigest}`);

  // Prefix length cap
  assert.equal(generateIdempotencyKey('p'.repeat(91)).length, 128);
  assert.throws(() => generateIdempotencyKey('p'.repeat(92)), TypeError);

  // Tenancy 128-byte UTF-8 check (33 x 4-byte emoji = 132 UTF-8 bytes > 128)
  assert.doesNotThrow(() =>
    buildTenancyHeaders({
      orgRef: 'o'.repeat(128),
      subjectRef: 'u'.repeat(128),
      dataClass: 'customer',
    }),
  );
  assert.throws(
    () =>
      buildTenancyHeaders({
        orgRef: 'o'.repeat(129),
        subjectRef: null,
        dataClass: 'customer',
      }),
    /128 UTF-8 bytes/,
  );
  assert.throws(
    () =>
      buildTenancyHeaders({
        orgRef: null,
        subjectRef: '😀'.repeat(33),
        dataClass: 'customer',
      }),
    /128 UTF-8 bytes/,
  );
});

// ---------------------------------------------------------------- per-client /meta cache & zero-RTT feature headers

test('per-client expiring /meta cache isolates orgs/credentials, respects ETag refresh and passive Alore-Contract validation', async () => {
  resetMetaCache();
  const fetchCounts = { a: 0, b: 0 };
  let etag = '"v1"';
  let orgAlphaFeatures: Record<string, number> = { 'feature-a': 1 };

  function makeClient(org: 'a' | 'b') {
    return aloreClient(
      {
        apiKey: `key-${org}`,
        baseURL: 'https://synthetic.invalid/ai/v1',
        minContract: '0.1.0-alpha.1',
        maxRetries: 0,
        metaCacheTtlMs: 60_000,
        fetch: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path.endsWith('/meta')) {
            fetchCounts[org] += 1;
            const features = org === 'a' ? orgAlphaFeatures : { 'feature-b': 1 };
            return new Response(JSON.stringify({ contract: '0.1.0-alpha.1', features }), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'alore-contract': '0.1.0-alpha.1',
                'alore-features-etag': etag,
              },
            });
          }
          if (path.endsWith('/files/f-bad-contract')) {
            return new Response(JSON.stringify({ id: 'f-bad-contract' }), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'alore-contract': '0.2.0', // breaking 0.minor bump!
              },
            });
          }
          const reqFeatures = new Headers(init?.headers).get('x-alore-require-features');
          if (reqFeatures === 'search.aggregate@1') {
            return problemResponse('not_implemented', 501, 'feature_unsupported', 'not enabled');
          }
          return new Response(JSON.stringify({ id: 'f-1', object: 'file', status: 'processed' }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'alore-contract': '0.1.0-alpha.1',
              'alore-features-etag': etag,
            },
          });
        },
      },
      { dataClass: 'synthetic', subjectRef: null, orgRef: org },
    );
  }

  const a = makeClient('a');
  const b = makeClient('b');

  // Exact replay_sdk_boundary.mjs regression check: client B MUST NOT see client A's cached features!
  const firstA = await a.meta();
  const firstB = await b.meta();
  assert.deepEqual(firstA.features, { 'feature-a': 1 });
  assert.deepEqual(firstB.features, { 'feature-b': 1 });
  assert.deepEqual(fetchCounts, { a: 1, b: 1 });

  // Passive Alore-Features-ETag change invalidates client A's cache automatically
  etag = '"v2"';
  orgAlphaFeatures = { 'feature-a': 2 };
  await a.files.retrieve('f-1'); // observes new ETag
  const refreshedA = await a.meta();
  assert.deepEqual(refreshedA.features, { 'feature-a': 2 });
  assert.equal(fetchCounts.a, 2);

  // Passive Alore-Contract breaking 0.minor rejects immediately with AloreContractVersionError
  await assert.rejects(() => a.files.retrieve('f-bad-contract'), AloreContractVersionError);

  // Zero-RTT X-Alore-Require-Features fails closed with 501 AloreNotImplementedError
  await assert.rejects(
    () => a.search({ vector_store_ids: ['vs-1'], query: 'hello' }),
    (err: unknown) =>
      err instanceof AloreNotImplementedError && err.problem.error.code === 'feature_unsupported',
  );
});

// ---------------------------------------------------------------- browser & worker subpaths

test('browser client enforces grant-supplier-only (no static apiKey) and worker client falls back silently', async () => {
  assert.throws(
    () =>
      aloreBrowserClient(
        {
          baseURL: 'https://synthetic.invalid/ai/v1',
          grantSupplier: () => 'grant-1',
          minContract: '0.1.0-alpha.1',
          // @ts-expect-error static apiKey is forbidden on browser client
          apiKey: 'secret',
        },
        { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
      ),
    /apiKey/i,
  );

  let seenAuth: string | null = null;
  let seenGrant: string | null = null;
  const browser = aloreBrowserClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      grantSupplier: async () => 'short-lived-grant',
      minContract: '0.1.0-alpha.1',
      fetch: async (_url, init) => {
        const h = new Headers(init?.headers);
        seenAuth = h.get('authorization');
        seenGrant = h.get('x-alore-grant');
        return Response.json({ contract: '0.1.0-alpha.1', features: {} });
      },
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
  );
  const meta = await browser.meta();
  assert.equal(meta.contract, '0.1.0-alpha.1');
  assert.equal(seenAuth, null);
  assert.equal(seenGrant, 'short-lived-grant');

  // Worker fallback when no factory or factory throws (e.g. CSP)
  const noFactory = createBlake3WorkerClient();
  const fallback1 = await noFactory.hash(new Uint8Array([1, 2, 3]));
  assert.deepEqual(fallback1, {
    supported: false,
    reason: 'worker_unavailable',
    detail: 'No workerFactory provided; falling back to streaming upload.',
  });

  const cspBlocked = createBlake3WorkerClient({
    workerFactory: () => {
      throw new Error('Refused to compile WebAssembly: CSP wasm-unsafe-eval missing');
    },
  });
  const fallback2 = await cspBlocked.hash(new Uint8Array([1, 2, 3]));
  assert.equal(fallback2.supported, false);
  assert.equal(fallback2.reason, 'worker_factory_failed');

  // Injectable workerFactory happy path
  const mockWorker: HashWorkerLike = {
    postMessage(msg: unknown) {
      const req = msg as { requestId: string };
      setTimeout(() => {
        for (const fn of listeners) {
          fn({
            data: {
              requestId: req.requestId,
              rootHex: 'b'.repeat(64),
              partDigestsHex: ['c'.repeat(64)],
              bytesHashed: 4,
            },
          });
        }
      }, 1);
    },
    addEventListener(type, listener) {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'message') listeners.delete(listener);
    },
    terminate() {
      listeners.clear();
    },
  };
  const listeners = new Set<(event: unknown) => void>();
  const workerClient = createBlake3WorkerClient({ workerFactory: () => mockWorker });
  const hashed = await workerClient.hash(new Uint8Array([1, 2, 3, 4]));
  assert.equal(hashed.supported, true);
  if (hashed.supported) {
    assert.equal(hashed.rootHex, 'b'.repeat(64));
    assert.deepEqual(hashed.partDigestsHex, ['c'.repeat(64)]);
  }
  workerClient.terminate();

  // Chapter 24 possession claim economics: pH - (1 - p)M > 0
  assert.equal(
    shouldAttemptPossessionClaim({
      hitProbability: 0.05,
      hitTimeSavedMs: 27_400,
      missPenaltyMs: 200,
      isRewindable: true,
      hasInOrgCapability: true,
      bytes: 69 * 1024 * 1024,
    }),
    true,
  );
  assert.equal(
    shouldAttemptPossessionClaim({
      hitProbability: 0.005, // below ~0.72% break-even
      hitTimeSavedMs: 27_400,
      missPenaltyMs: 200,
      isRewindable: true,
      hasInOrgCapability: true,
      bytes: 69 * 1024 * 1024,
    }),
    false,
  );
  assert.equal(
    shouldAttemptPossessionClaim({
      hitProbability: 0.9,
      hitTimeSavedMs: 1000,
      missPenaltyMs: 10,
      isRewindable: false,
      hasInOrgCapability: true,
      bytes: 1024,
    }),
    false,
  );
});

test('fromUrl legacy Rust plain JSON error adapter maps to typed AloreProblemError subclasses', async () => {
  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { filename: string };
        if (body.filename === 'conflict.pdf') {
          return new Response(
            JSON.stringify({
              error: { code: 'idempotency_key_conflict', message: 'key already used' },
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            error: { code: 'file_too_large', message: 'exceeds limit' },
          }),
          { status: 413, headers: { 'content-type': 'application/json' } },
        );
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  await assert.rejects(
    () =>
      client.files.fromUrl({
        url: 'https://storage.example.invalid/conflict.pdf',
        sha256: 'a'.repeat(64),
        filename: 'conflict.pdf',
        mime_type: 'application/pdf',
        bytes: 10,
      }),
    AloreConflictError,
  );

  await assert.rejects(
    () =>
      client.files.fromUrl({
        url: 'https://storage.example.invalid/huge.pdf',
        sha256: 'a'.repeat(64),
        filename: 'huge.pdf',
        mime_type: 'application/pdf',
        bytes: 10,
      }),
    AlorePayloadTooLargeError,
  );
});

test('non-replayable ReadableStream body is never retried on 503 and AbortSignal listeners are cleaned up', async () => {
  let streamAttempts = 0;
  const transport = createAloreTransport({
    baseURL: 'https://synthetic.invalid/ai/v1',
    apiKey: 'sk-test',
    minContract: '0.1.0-alpha.1',
    tenancyHeaders: { 'X-Alore-Data-Class': 'synthetic' },
    maxRetries: 3,
    timeout: 5000,
    fetch: async (_url, init) => {
      if (init?.method === 'POST') {
        streamAttempts += 1;
        return problemResponse('unavailable', 503, 'upstream_down', 'try later', {
          'retry-after': '0',
        });
      }
      return Response.json({ ok: true });
    },
  });

  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });

  await assert.rejects(
    () =>
      transport.requestRaw('/uploads/up-1/parts', {
        method: 'POST',
        headers: { 'X-Alore-Part-Number': '1' },
        rawBody: bodyStream,
      }),
    AloreUnavailableError,
  );
  assert.equal(streamAttempts, 1);

  // Verify long-lived caller AbortSignal does not accumulate listeners across requests
  const ac = new AbortController();
  let activeListeners = 0;
  const origAdd = ac.signal.addEventListener.bind(ac.signal);
  const origRemove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
    activeListeners += 1;
    return origAdd(...args);
  }) as typeof ac.signal.addEventListener;
  ac.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
    activeListeners -= 1;
    return origRemove(...args);
  }) as typeof ac.signal.removeEventListener;

  for (let i = 0; i < 5; i += 1) {
    await transport.requestJson('/ping', { method: 'GET', signal: ac.signal });
  }
  assert.equal(activeListeners, 0);
});

test('browser.meta() caches per-client with TTL, invalidates on ETag/resetMetaCache, validates shape, and worker recreates after crash', async () => {
  resetMetaCache();
  let metaFetches = 0;
  let currentEtag = 'v1';
  let malformedMeta = false;

  const browser = aloreBrowserClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      grantSupplier: () => 'short-lived-grant',
      minContract: '0.1.0-alpha.1',
      metaCacheTtlMs: 60_000,
      maxRetries: 0,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/ai/v1/meta') {
          metaFetches += 1;
          if (malformedMeta) {
            return Response.json({ contract: '0.1.0-alpha.1', features: 'not-an-array' });
          }
          return new Response(
            JSON.stringify({ contract: '0.1.0-alpha.1', features: { [`etag-${currentEtag}`]: 1 } }),
            {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'alore-features-etag': currentEtag,
              },
            },
          );
        }
        return new Response(JSON.stringify({ id: 'f-1', status: 'processed' }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'alore-features-etag': currentEtag,
          },
        });
      },
    },
    { orgRef: 'org-browser', subjectRef: 'user-1', dataClass: 'customer' },
  );

  // Cached hit
  const m1 = await browser.meta();
  const m2 = await browser.meta();
  assert.equal(metaFetches, 1);
  assert.deepEqual(m1.features, { 'etag-v1': 1 });
  assert.deepEqual(m2.features, { 'etag-v1': 1 });

  // Passive ETag change on another endpoint invalidates browser meta cache
  currentEtag = 'v2';
  await browser.files.retrieve('f-1');
  const m3 = await browser.meta();
  assert.equal(metaFetches, 2);
  assert.deepEqual(m3.features, { 'etag-v2': 1 });

  // Epoch-based resetMetaCache() invalidates browser cache without retaining references
  resetMetaCache();
  const m4 = await browser.meta();
  assert.equal(metaFetches, 3);
  assert.deepEqual(m4.features, { 'etag-v2': 1 });

  // Malformed features rejected by assertAloreMeta
  malformedMeta = true;
  await assert.rejects(
    () => browser.meta({ refresh: true }),
    (err: unknown) => err instanceof TypeError && /Invalid GET \/meta features/.test(err.message),
  );

  // Worker crash terminates dead worker and spawns a fresh worker on next hash()
  let factoryCalls = 0;
  let firstWorkerTerminated = false;
  const workerClient = createBlake3WorkerClient({
    workerFactory: () => {
      factoryCalls += 1;
      const instanceNumber = factoryCalls;
      const msgListeners = new Set<(event: unknown) => void>();
      const errListeners = new Set<(event: unknown) => void>();
      const mock: HashWorkerLike = {
        postMessage(msg: unknown) {
          const req = msg as { requestId: string };
          setTimeout(() => {
            if (instanceNumber === 1) {
              for (const fn of errListeners) fn({ message: 'wasm trap' });
            } else {
              for (const fn of msgListeners) {
                fn({
                  data: {
                    requestId: req.requestId,
                    rootHex: 'd'.repeat(64),
                    partDigestsHex: ['e'.repeat(64)],
                    bytesHashed: 4,
                  },
                });
              }
            }
          }, 1);
        },
        addEventListener(type, listener) {
          if (type === 'message') msgListeners.add(listener);
          if (type === 'error') errListeners.add(listener);
        },
        removeEventListener(type, listener) {
          if (type === 'message') msgListeners.delete(listener);
          if (type === 'error') errListeners.delete(listener);
        },
        terminate() {
          if (instanceNumber === 1) firstWorkerTerminated = true;
          msgListeners.clear();
          errListeners.clear();
        },
      };
      return mock;
    },
  });

  const crashed = await workerClient.hash(new Uint8Array([1, 2, 3, 4]));
  assert.equal(crashed.supported, false);
  assert.equal(crashed.reason, 'worker_error');
  assert.equal(firstWorkerTerminated, true);

  const recovered = await workerClient.hash(new Uint8Array([1, 2, 3, 4]));
  assert.equal(factoryCalls, 2);
  assert.equal(recovered.supported, true);
  if (recovered.supported) {
    assert.equal(recovered.rootHex, 'd'.repeat(64));
  }
  workerClient.terminate();
});
