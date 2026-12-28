import assert from 'node:assert/strict';
import { test } from 'node:test';

import { aloreBrowserClient } from '../src/browser.js';
import { sha256Hex } from '../src/crypto.js';
import {
  aloreClient,
  AloreConflictError,
  AloreProtocolError,
  convertOffsetToUtf16,
  extractAssistantsAnswerExtension,
  normalizeCitation,
  type RawFileCitationAnnotation,
} from '../src/index.js';

function sseStreamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

// ---------------------------------------------------------------- Files: text(), pages(), status(), fromUrl(), waitFor()

test('files.text single-read parsing, files.pages 0-based page_index, fail-closed files.status, and files.fromUrl pre-transport validation', async () => {
  let fetchCalls = 0;
  let capturedFromUrlBody: Record<string, unknown> | undefined;
  let capturedFromUrlHeaderKey: string | null = null;

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        fetchCalls += 1;
        const path = new URL(String(url)).pathname;

        if (path === '/ai/v1/files/f-json-ok/text') {
          return Response.json({
            id: 'f-json-ok',
            object: 'file.text',
            status: 'text_ready',
            text: 'hello extracted',
            page_count: 3,
          });
        }
        if (path === '/ai/v1/files/f-json-missing-text/text') {
          // Previously caused `TypeError: Body has already been read`
          return Response.json({ id: 'f-json-missing-text', status: 'ready' });
        }
        if (path === '/ai/v1/files/f-json-malformed/text') {
          return new Response('{not valid json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (path === '/ai/v1/files/f-pages/pages') {
          return Response.json({
            id: 'f-pages',
            object: 'file.pages',
            status: 'ready',
            layout_id: 'lay-1',
            page_count: 2,
            pages: [
              { layout_id: 'lay-1', page_index: 0, text: 'Page zero', spans: [] },
              { layout_id: 'lay-1', page_index: 1, text: 'Page one', spans: [] },
            ],
          });
        }
        if (path === '/ai/v1/files/f-pages-bad/pages') {
          return Response.json({
            id: 'f-pages-bad',
            object: 'file.pages',
            status: 'ready',
            page_count: 1,
            pages: [{ layout_id: 'lay-1', page_index: -1, text: 'bad', spans: [] }],
          });
        }
        if (path === '/ai/v1/files/f-future-status') {
          // Future x_alore.status paired with OpenAI status: "processed" MUST stay 'unknown'
          return Response.json({
            id: 'f-future-status',
            object: 'file',
            bytes: 10,
            created_at: 1700000000,
            filename: 'a.pdf',
            purpose: 'assistants',
            status: 'processed',
            x_alore: {
              status: 'rechunking_v2',
              capabilities: { text: true, pages: true, search: false, transcript: false },
              sha256: 'a'.repeat(64),
            },
          });
        }
        if (path === '/ai/v1/files/from_url') {
          capturedFromUrlBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          capturedFromUrlHeaderKey = new Headers(init?.headers).get('idempotency-key');
          return Response.json({
            id: 'f-imported',
            object: 'file',
            bytes: 512,
            created_at: 1700000000,
            filename: 'brief.pdf',
            purpose: 'assistants',
            status: 'uploaded',
          });
        }
        return new Response('not found', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  // Single-read files.text() & typed files.textResponse()
  assert.equal(await client.files.text('f-json-ok'), 'hello extracted');
  const textRes = await client.files.textResponse('f-json-ok');
  assert.equal(textRes.status, 'text_ready');
  assert.equal(textRes.page_count, 3);
  assert.equal(textRes.text, 'hello extracted');

  await assert.rejects(
    () => client.files.text('f-json-missing-text'),
    (err: unknown) =>
      err instanceof AloreProtocolError && err.code === 'invalid_file_text_envelope',
  );
  await assert.rejects(
    () => client.files.text('f-json-malformed'),
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'invalid_file_text_json',
  );

  // files.pages() with 0-based page_index
  const pages = await client.files.pages('f-pages', { limit: 10 });
  assert.equal(pages.pages[0]?.page_index, 0);
  assert.equal(pages.pages[1]?.page_index, 1);
  await assert.rejects(
    () => client.files.pages('f-pages-bad'),
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'invalid_page_index',
  );

  // Fail-closed files.status() & files.readiness()
  assert.deepEqual(await client.files.status('f-future-status'), { status: 'unknown' });
  const readiness = await client.files.readiness('f-future-status');
  assert.equal(readiness.status, 'unknown');
  assert.equal(readiness.capabilities?.search, false);
  assert.equal('sha256' in readiness, false);

  // 3-field fromUrl example MUST fail BEFORE transport (0 extra fetch calls)
  const callsBefore = fetchCalls;
  await assert.rejects(
    () =>
      client.files.fromUrl({
        url: 'https://storage.example.invalid/doc.pdf',
        sha256: 'a'.repeat(64),
        filename: 'doc.pdf',
      } as never),
    /mime_type/,
  );
  assert.equal(fetchCalls, callsBefore);

  // Divergent body vs header idempotency key rejected before transport
  await assert.rejects(
    () =>
      client.files.fromUrl(
        {
          url: 'https://storage.example.invalid/brief.pdf',
          sha256: 'a'.repeat(64),
          filename: 'brief.pdf',
          mime_type: 'application/pdf',
          bytes: 512,
          idempotency_key: 'key-body',
        },
        { idempotencyKey: 'key-header' },
      ),
    /Divergent idempotency keys/,
  );
  assert.equal(fetchCalls, callsBefore);

  // Valid fromUrl sends idempotency key in BOTH body and header
  const imported = await client.files.fromUrl(
    {
      url: 'https://storage.example.invalid/brief.pdf',
      sha256: 'A'.repeat(64),
      filename: 'brief.pdf',
      mime_type: 'application/pdf',
      bytes: 512,
    },
    { idempotencyKey: 'import-receipt-1' },
  );
  assert.equal(imported.id, 'f-imported');
  assert.equal(capturedFromUrlHeaderKey, 'import-receipt-1');
  assert.equal(capturedFromUrlBody?.idempotency_key, 'import-receipt-1');
  assert.equal(capturedFromUrlBody?.bytes, 512);
  assert.equal(capturedFromUrlBody?.mime_type, 'application/pdf');
});

test('files.waitFor checks store coverage for search_ready, respects AbortSignal, and never accepts unknown', async () => {
  let polls = 0;
  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/ai/v1/files/f-wait') {
          polls += 1;
          return Response.json({
            id: 'f-wait',
            object: 'file',
            bytes: 10,
            created_at: 1700000000,
            filename: 'a.pdf',
            purpose: 'assistants',
            status: 'processed',
            x_alore: {
              status: polls === 1 ? 'indexing' : 'ready',
              capabilities: { text: true, pages: true, search: polls >= 2, transcript: false },
            },
          });
        }
        if (path === '/ai/v1/vector_stores/vs-1/files/f-wait') {
          return Response.json({
            id: 'f-wait',
            vector_store_id: 'vs-1',
            status: polls >= 3 ? 'completed' : 'in_progress',
            x_alore: { generation: 2, indexed_pages: polls >= 3 ? 5 : 2, total_pages: 5 },
          });
        }
        return new Response('missing', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  // search_ready requires vectorStoreId
  await assert.rejects(
    () => client.files.waitFor('f-wait', { target: 'search_ready', timeoutMs: 1000 }),
    /vectorStoreId/,
  );

  // Waits until BOTH file is ready AND store membership is completed (poll #3)
  const ready = await client.files.waitFor('f-wait', {
    target: 'search_ready',
    vectorStoreId: 'vs-1',
    timeoutMs: 2000,
    pollStrategy: { initialDelayMs: 5, maxDelayMs: 10 },
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.membership?.status, 'completed');
  assert.equal(ready.membership?.generation, 2);
  assert.equal(polls, 3);

  // AbortSignal cancels wait immediately
  const ac = new AbortController();
  ac.abort(new Error('user cancelled'));
  await assert.rejects(
    () =>
      client.files.waitFor('f-wait', {
        target: 'ready',
        timeoutMs: 1000,
        signal: ac.signal,
      }),
    /user cancelled/,
  );
});

// ---------------------------------------------------------------- Resumable Uploads + Upload Token Exchange

test('resumable upload: GET /uploads/{id} recovery, X-Alore-Part-Number, create-grant -> upload_token refresh, and cancel()', async () => {
  const uploadedOrdinals: number[] = [];
  const seenAuthHeaders: string[] = [];
  let completedPartIds: string[] = [];
  let tokenExpiredOnce = false;
  let cancelCalled = false;

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = new URL(String(url)).pathname;
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(
          `${method} ${path} auth=${headers.get('authorization') ?? 'none'} grant=${headers.get('x-alore-grant') ?? 'none'}`,
        );

        if (method === 'POST' && path === '/ai/v1/uploads') {
          return Response.json({
            id: 'up-grant-1',
            object: 'upload',
            bytes: 12,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'doc.bin',
            purpose: 'assistants',
            status: 'pending',
            x_alore: { upload_token: 'utok-v1' },
          });
        }
        if (method === 'GET' && path === '/ai/v1/uploads/up-resume-1') {
          return Response.json({
            id: 'up-resume-1',
            object: 'upload',
            bytes: 12,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'doc.bin',
            purpose: 'assistants',
            status: 'pending',
            file: null,
            x_alore: {
              parts: [
                {
                  id: 'part-existing-1',
                  part_number: 1,
                  part_ordinal: 1,
                  bytes: 4,
                  sha256: sha256Hex(new Uint8Array([0, 1, 2, 3])),
                  created_at: 1700000001,
                },
              ],
            },
          });
        }
        if (method === 'POST' && path.endsWith('/parts')) {
          const partNum = Number(headers.get('x-alore-part-number'));
          if (path.includes('up-grant-1') && partNum === 2 && !tokenExpiredOnce) {
            tokenExpiredOnce = true;
            return new Response(
              JSON.stringify({
                type: 'invalid_request',
                title: 'Unauthorized',
                status: 401,
                error: {
                  type: 'invalid_request',
                  message: 'token expired',
                  code: 'upload_token_expired',
                  param: null,
                },
              }),
              { status: 401, headers: { 'content-type': 'application/problem+json' } },
            );
          }
          uploadedOrdinals.push(partNum);
          return Response.json({ id: `part-new-${partNum}` });
        }
        if (method === 'POST' && path.endsWith('/complete')) {
          const body = JSON.parse(String(init?.body)) as { part_ids: string[] };
          completedPartIds = body.part_ids;
          return Response.json({
            id: path.split('/')[3],
            object: 'upload',
            bytes: 12,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'doc.bin',
            purpose: 'assistants',
            status: 'completed',
            file: {
              id: 'file-final-1',
              object: 'file',
              bytes: 12,
              created_at: 1700000000,
              filename: 'doc.bin',
              purpose: 'assistants',
              status: 'uploaded',
            },
          });
        }
        if (method === 'POST' && path.endsWith('/cancel')) {
          cancelCalled = true;
          return Response.json({
            id: 'up-grant-1',
            object: 'upload',
            bytes: 12,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'doc.bin',
            purpose: 'assistants',
            status: 'cancelled',
          });
        }
        return new Response('missing', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
  );

  // 1. Resume existing session via range UploadSource (part 1 already acked -> only parts 2 & 3 uploaded!)
  const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const resumeHandle = client.uploads.upload(
    {
      kind: 'range',
      size: bytes.byteLength,
      slice: (start, end) => bytes.subarray(start, end),
    },
    {
      uploadId: 'up-resume-1',
      filename: 'doc.bin',
      mimeType: 'application/octet-stream',
      partSizeBytes: 4,
      concurrency: 2,
    },
  );
  const resumed = await resumeHandle.result;
  assert.equal(resumed.fileId, 'file-final-1');
  assert.deepEqual(uploadedOrdinals.sort(), [2, 3]);
  assert.deepEqual(completedPartIds, ['part-existing-1', 'part-new-2', 'part-new-3']);

  // 2. Create-grant -> upload_token redemption + automatic refresh on 401
  uploadedOrdinals.length = 0;
  let refreshCalls = 0;
  const grantHandle = client.files.upload(bytes, {
    filename: 'doc.bin',
    mimeType: 'application/octet-stream',
    partSizeBytes: 4,
    concurrency: 1,
    createGrant: 'one-use-create-grant',
    refreshUploadToken: async (id) => {
      refreshCalls += 1;
      assert.equal(id, 'up-grant-1');
      return 'utok-v2';
    },
  });
  const granted = await grantHandle.result;
  assert.equal(granted.fileId, 'file-final-1');
  assert.equal(refreshCalls, 1);
  assert.ok(
    seenAuthHeaders.some((s) =>
      s.includes('POST /ai/v1/uploads/up-grant-1/parts auth=Bearer utok-v1'),
    ),
  );
  assert.ok(
    seenAuthHeaders.some((s) =>
      s.includes('POST /ai/v1/uploads/up-grant-1/parts auth=Bearer utok-v2'),
    ),
  );

  await grantHandle.cancel();
  assert.equal(cancelCalled, true);
});

test('uploads.upload resumes against exact Alore GET /ai/v1/uploads/{id} x_alore.parts[] wire shape (rewindable and sized stream)', async () => {
  const uploadedOrdinals: number[] = [];
  let completedPartIds: string[] = [];

  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

  // Exact JSON payload emitted by Alore `render_upload` + `load_upload_parts_summary`
  // (`uploads.rs:2353-2360, 2439-2455`), including per-part `sha256` integrity digests.
  const aloreGetUploadResponse = {
    id: '01950000-0000-7000-8000-000000000001',
    object: 'upload',
    bytes: 12,
    created_at: 1735689600,
    expires_at: 1735693200,
    filename: 'contract.pdf',
    purpose: 'assistants',
    status: 'pending',
    file: null,
    x_alore: {
      parts: [
        {
          id: '01950000-0000-7000-8000-000000000101',
          part_number: 1,
          part_ordinal: 1,
          bytes: 4,
          sha256: sha256Hex(payload.subarray(0, 4)),
          created_at: 1735689601,
        },
        {
          id: '01950000-0000-7000-8000-000000000102',
          part_number: 2,
          part_ordinal: 2,
          bytes: 4,
          sha256: sha256Hex(payload.subarray(4, 8)),
          created_at: 1735689602,
        },
      ],
    },
  };

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);

        if (method === 'GET' && path === `/ai/v1/uploads/${aloreGetUploadResponse.id}`) {
          return Response.json(aloreGetUploadResponse);
        }
        if (method === 'POST' && path.endsWith('/parts')) {
          const partNum = Number(headers.get('x-alore-part-number'));
          uploadedOrdinals.push(partNum);
          return Response.json({ id: `01950000-0000-7000-8000-00000000010${partNum}` });
        }
        if (method === 'POST' && path.endsWith('/complete')) {
          const body = JSON.parse(String(init?.body)) as { part_ids: string[] };
          completedPartIds = body.part_ids;
          return Response.json({
            ...aloreGetUploadResponse,
            status: 'completed',
            file: {
              id: '01950000-0000-7000-8000-000000000999',
              object: 'file',
              bytes: 12,
              created_at: 1735689605,
              filename: 'contract.pdf',
              purpose: 'assistants',
              status: 'processed',
            },
          });
        }
        return new Response('missing', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
  );

  // 1. Rewindable resume: skips already-acknowledged ordinals 1 and 2, uploads only ordinal 3
  const rewindable = await client.uploads.upload(payload, {
    uploadId: aloreGetUploadResponse.id,
    filename: 'contract.pdf',
    mimeType: 'application/pdf',
    partSizeBytes: 4,
    concurrency: 2,
  }).result;
  assert.equal(rewindable.fileId, '01950000-0000-7000-8000-000000000999');
  assert.deepEqual(uploadedOrdinals, [3]);
  assert.deepEqual(completedPartIds, [
    '01950000-0000-7000-8000-000000000101',
    '01950000-0000-7000-8000-000000000102',
    '01950000-0000-7000-8000-000000000103',
  ]);

  // 2. Sized StreamUploadSource resume: also skips ordinals 1 and 2 via x_alore.parts[]
  uploadedOrdinals.length = 0;
  completedPartIds = [];
  const sizedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload.subarray(0, 6));
      controller.enqueue(payload.subarray(6));
      controller.close();
    },
  });
  const streamed = await client.uploads.upload(
    { kind: 'stream', stream: sizedStream, size: payload.byteLength },
    {
      uploadId: aloreGetUploadResponse.id,
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      partSizeBytes: 4,
    },
  ).result;
  assert.equal(streamed.fileId, '01950000-0000-7000-8000-000000000999');
  assert.deepEqual(uploadedOrdinals, [3]);
  assert.deepEqual(completedPartIds, [
    '01950000-0000-7000-8000-000000000101',
    '01950000-0000-7000-8000-000000000102',
    '01950000-0000-7000-8000-000000000103',
  ]);
});

test('stalled StreamUploadSource reads abort immediately and release reader lock on detach, cancel, and AbortSignal (sized and unsized)', async () => {
  const makeStalledStream = (): {
    stream: ReadableStream<Uint8Array>;
    wasCancelled: () => boolean;
  } => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // Intentionally never emits chunks or closes.
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, wasCancelled: () => cancelled };
  };

  let cancelPosts = 0;
  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? 'GET';
        if (method === 'POST' && path === '/ai/v1/uploads') {
          return Response.json({
            id: 'up-stalled-1',
            object: 'upload',
            bytes: 16,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'stalled.bin',
            purpose: 'assistants',
            status: 'pending',
            file: null,
          });
        }
        if (method === 'POST' && path === '/ai/v1/uploads/up-stalled-1/cancel') {
          cancelPosts += 1;
          return Response.json({
            id: 'up-stalled-1',
            object: 'upload',
            bytes: 16,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'stalled.bin',
            purpose: 'assistants',
            status: 'cancelled',
            file: null,
          });
        }
        return new Response('unexpected', { status: 500 });
      },
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
  );

  const settleWithin = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 1000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const modes: Array<'detach' | 'cancel' | 'signal'> = ['detach', 'cancel', 'signal'];
  for (const sized of [true, false]) {
    for (const mode of modes) {
      cancelPosts = 0;
      const { stream, wasCancelled } = makeStalledStream();
      const ac = new AbortController();
      const handle = client.uploads.upload(
        sized ? { kind: 'stream', stream, size: 16 } : { kind: 'stream', stream },
        {
          filename: 'stalled.bin',
          mimeType: 'application/octet-stream',
          partSizeBytes: 8,
          signal: mode === 'signal' ? ac.signal : undefined,
        },
      );

      // For sized streams, wait until session creation finishes and reader.read() is locked & pending.
      if (sized) {
        await settleWithin(handle.uploadIdPromise, 'sized uploadIdPromise');
      }
      // Yield a turn so reader.read() is definitely awaiting on the stalled stream.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 15);
      });
      assert.equal(stream.locked, true, `expected stream locked before ${mode} (sized=${sized})`);

      if (mode === 'detach') {
        handle.detach();
      } else if (mode === 'cancel') {
        await settleWithin(handle.cancel(), `handle.cancel() (sized=${sized})`);
      } else {
        ac.abort(new DOMException('Caller aborted stalled stream', 'AbortError'));
      }

      await assert.rejects(
        () => settleWithin(handle.result, `handle.result (${mode}, sized=${sized})`),
        (err: unknown) => err instanceof Error && err.name === 'AbortError',
      );
      assert.equal(stream.locked, false, `reader lock must be released (${mode}, sized=${sized})`);
      assert.equal(
        wasCancelled(),
        true,
        `underlying stream must be cancelled (${mode}, sized=${sized})`,
      );
      if (mode === 'cancel' && sized) {
        assert.equal(cancelPosts, 1);
      } else {
        assert.equal(cancelPosts, 0);
      }
    }
  }
});

test('oversized StreamUploadSource rejects immediately even when reader.cancel() never settles (sized and unsized)', async () => {
  const settleWithin = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 1000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? 'GET';
        if (method === 'POST' && path === '/ai/v1/uploads') {
          return Response.json({
            id: 'up-oversized-1',
            object: 'upload',
            bytes: 4,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'oversized.bin',
            purpose: 'assistants',
            status: 'pending',
            file: null,
          });
        }
        return new Response('unexpected', { status: 500 });
      },
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
  );

  // 1. Sized stream exceeding declared size with a never-resolving cancel() callback
  let sizedCancelInvoked = false;
  const oversizedSized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6]));
    },
    cancel() {
      sizedCancelInvoked = true;
      return new Promise<void>(() => {
        // Intentionally never settles.
      });
    },
  });
  await assert.rejects(
    () =>
      settleWithin(
        client.uploads.upload(
          { kind: 'stream', stream: oversizedSized, size: 4 },
          {
            filename: 'oversized.bin',
            mimeType: 'application/octet-stream',
            partSizeBytes: 4,
          },
        ).result,
        'sized stream_length_mismatch',
      ),
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'stream_length_mismatch',
  );
  assert.equal(sizedCancelInvoked, true);
  assert.equal(oversizedSized.locked, false);

  // 2. Unsized stream exceeding maxStreamBufferBytes with a never-resolving cancel() callback
  let unsizedCancelInvoked = false;
  const oversizedUnsized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    },
    cancel() {
      unsizedCancelInvoked = true;
      return new Promise<void>(() => {
        // Intentionally never settles.
      });
    },
  });
  await assert.rejects(
    () =>
      settleWithin(
        client.uploads.upload(
          { kind: 'stream', stream: oversizedUnsized },
          {
            filename: 'oversized.bin',
            mimeType: 'application/octet-stream',
            maxStreamBufferBytes: 8,
          },
        ).result,
        'unsized stream_buffer_limit_exceeded',
      ),
    (err: unknown) =>
      err instanceof AloreProtocolError && err.code === 'stream_buffer_limit_exceeded',
  );
  assert.equal(unsizedCancelInvoked, true);
  assert.equal(oversizedUnsized.locked, false);
});

test('uploads.upload refuses to reuse acknowledged parts when local bytes changed (same length) or sha256 is absent (rewindable and sized stream)', async () => {
  const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  // Identical byte length (8), different part-1 content!
  const tampered = new Uint8Array([9, 9, 9, 9, 5, 6, 7, 8]);
  let partPosts = 0;
  let completePosts = 0;

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === '/ai/v1/uploads/up-digest-check') {
          return Response.json({
            id: 'up-digest-check',
            object: 'upload',
            bytes: 8,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'doc.bin',
            purpose: 'assistants',
            status: 'pending',
            file: null,
            x_alore: {
              parts: [
                {
                  id: 'part-orig-1',
                  part_number: 1,
                  part_ordinal: 1,
                  bytes: 4,
                  sha256: sha256Hex(original.subarray(0, 4)),
                },
              ],
            },
          });
        }
        if (method === 'GET' && path === '/ai/v1/uploads/up-missing-digest') {
          return Response.json({
            id: 'up-missing-digest',
            object: 'upload',
            bytes: 8,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'doc.bin',
            purpose: 'assistants',
            status: 'pending',
            file: null,
            x_alore: {
              parts: [{ id: 'part-no-hash-1', part_number: 1, part_ordinal: 1, bytes: 4 }],
            },
          });
        }
        if (method === 'POST' && path.endsWith('/parts')) {
          partPosts += 1;
          return Response.json({ id: 'part-should-not-happen' });
        }
        if (method === 'POST' && path.endsWith('/complete')) {
          completePosts += 1;
          return Response.json({ id: 'up-digest-check', status: 'completed' });
        }
        return new Response('missing', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
  );

  // 1. Rewindable resume with different same-length bytes must fail closed
  await assert.rejects(
    () =>
      client.uploads.upload(tampered, {
        uploadId: 'up-digest-check',
        filename: 'doc.bin',
        mimeType: 'application/octet-stream',
        partSizeBytes: 4,
      }).result,
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'resume_source_mismatch',
  );

  // 2. Sized stream resume with different same-length bytes must fail closed
  const tamperedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(tampered);
      controller.close();
    },
  });
  await assert.rejects(
    () =>
      client.uploads.upload(
        { kind: 'stream', stream: tamperedStream, size: tampered.byteLength },
        {
          uploadId: 'up-digest-check',
          filename: 'doc.bin',
          mimeType: 'application/octet-stream',
          partSizeBytes: 4,
        },
      ).result,
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'resume_source_mismatch',
  );

  // 3. Server response omitting sha256 on acknowledged part must fail closed (never reuse by size alone)
  await assert.rejects(
    () =>
      client.uploads.upload(original, {
        uploadId: 'up-missing-digest',
        filename: 'doc.bin',
        mimeType: 'application/octet-stream',
        partSizeBytes: 4,
      }).result,
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'resume_source_mismatch',
  );

  assert.equal(partPosts, 0);
  assert.equal(completePosts, 0);
});

test('createGrant upload fails closed with missing_upload_token when POST /uploads omits x_alore.upload_token (zero /parts or fallback auth sends)', async () => {
  const requests: Array<{
    method: string;
    path: string;
    auth: string | null;
    grant: string | null;
  }> = [];

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-default-secret-must-not-be-used',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        requests.push({
          method,
          path,
          auth: headers.get('authorization'),
          grant: headers.get('x-alore-grant'),
        });
        if (method === 'POST' && path === '/ai/v1/uploads') {
          return Response.json({
            id: 'up-no-token-1',
            object: 'upload',
            bytes: 8,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'doc.bin',
            purpose: 'assistants',
            status: 'pending',
            file: null,
          });
        }
        return new Response('unexpected', { status: 500 });
      },
    },
    {
      orgRef: 'org-1',
      subjectRef: 'user-1',
      dataClass: 'customer',
      grant: 'default-tenancy-grant-must-not-be-used',
    },
  );

  await assert.rejects(
    () =>
      client.uploads.upload(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), {
        filename: 'doc.bin',
        mimeType: 'application/octet-stream',
        partSizeBytes: 4,
        createGrant: 'one-use-create-grant',
      }).result,
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'missing_upload_token',
  );

  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.method, 'POST');
  assert.equal(requests[0]?.path, '/ai/v1/uploads');
  assert.equal(requests[0]?.auth, null);
  assert.equal(requests[0]?.grant, 'one-use-create-grant');
});

test('stalled RangeUploadSource.slice() Promise aborts immediately and unwinds on detach, cancel, and AbortSignal', async () => {
  const settleWithin = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 1000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let cancelPosts = 0;
  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? 'GET';
        if (method === 'POST' && path === '/ai/v1/uploads') {
          return Response.json({
            id: 'up-stalled-range-1',
            object: 'upload',
            bytes: 1,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'one-byte.bin',
            purpose: 'assistants',
            status: 'pending',
            file: null,
          });
        }
        if (method === 'POST' && path === '/ai/v1/uploads/up-stalled-range-1/cancel') {
          cancelPosts += 1;
          return Response.json({
            id: 'up-stalled-range-1',
            object: 'upload',
            bytes: 1,
            created_at: 1700000000,
            expires_at: 1700003600,
            filename: 'one-byte.bin',
            purpose: 'assistants',
            status: 'cancelled',
            file: null,
          });
        }
        return new Response('unexpected', { status: 500 });
      },
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
  );

  const modes: Array<'detach' | 'cancel' | 'signal'> = ['detach', 'cancel', 'signal'];
  for (const mode of modes) {
    cancelPosts = 0;
    let sliceInvoked = false;
    const ac = new AbortController();
    const handle = client.uploads.upload(
      {
        kind: 'range',
        size: 1,
        slice: () => {
          sliceInvoked = true;
          return new Promise<Uint8Array>(() => {
            // Intentionally never settles.
          });
        },
      },
      {
        filename: 'one-byte.bin',
        mimeType: 'application/octet-stream',
        partSizeBytes: 8,
        signal: mode === 'signal' ? ac.signal : undefined,
      },
    );

    await settleWithin(handle.uploadIdPromise, `uploadIdPromise (${mode})`);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
    assert.equal(sliceInvoked, true, `expected RangeUploadSource.slice() to be pending (${mode})`);

    if (mode === 'detach') {
      handle.detach();
    } else if (mode === 'cancel') {
      await settleWithin(handle.cancel(), `handle.cancel() (${mode})`);
    } else {
      ac.abort(new DOMException('Caller aborted stalled range slice', 'AbortError'));
    }

    await assert.rejects(
      () => settleWithin(handle.result, `handle.result (${mode})`),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(cancelPosts, mode === 'cancel' ? 1 : 0);
  }
});

// ---------------------------------------------------------------- Paginated vectorStores.search

test('vectorStores.search paginates past page 1, preserves degraded/absent file_id, and rejects repeated cursors', async () => {
  let pagesFetched = 0;
  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = JSON.parse(String(init?.body)) as { after?: string };
        if (path === '/ai/v1/vector_stores/vs-loop/search') {
          return Response.json({
            object: 'vector_store.search_results.page',
            data: [{ file_id: 'f-loop', score: 0.5, content: [] }],
            has_more: true,
            next_page: 'stuck-cursor',
          });
        }
        pagesFetched += 1;
        const isPage2 = body.after === 'p2';
        return Response.json({
          object: 'vector_store.search_results.page',
          search_query: ['term'],
          data: [
            {
              file_id: isPage2 ? null : 'file-a',
              content: [{ type: 'text', text: isPage2 ? 'second' : 'first' }],
              score: 0.9,
            },
          ],
          has_more: !isPage2,
          next_page: isPage2 ? null : 'p2',
          degraded: { semantic_unavailable: true },
        });
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  const fileIds: Array<string | null | undefined> = [];
  let sawDegraded = false;
  for await (const page of client.vectorStores.search('vs-1', { query: 'term' })) {
    if (page.degraded?.semantic_unavailable) sawDegraded = true;
    for (const item of page.data) fileIds.push(item.file_id);
  }
  assert.equal(pagesFetched, 2);
  assert.deepEqual(fileIds, ['file-a', null]);
  assert.equal(sawDegraded, true);

  // Repeated cursor MUST throw AloreProtocolError
  await assert.rejects(
    async () => {
      for await (const _page of client.vectorStores.search('vs-loop', { query: 'loop' })) {
        // keep consuming
      }
    },
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'repeated_search_cursor',
  );
});

// ---------------------------------------------------------------- Raw SSE turns, Last-Event-ID replay, detach vs cancel

test('raw SSE turn reader distinguishes EOF (interrupted), response.failed (failed), response.completed, split UTF-8, Last-Event-ID replay + snapshot fallback, and detach() vs cancel()', async () => {
  const initial = {
    id: 'resp_fixture',
    object: 'response',
    model: 'fixture',
    status: 'in_progress',
    output: [],
  };
  const encoder = new TextEncoder();

  // 1. Exact replay_sdk_boundary.mjs 3-case probe via raw SSE turn reader
  const observed: Record<string, string> = {};
  for (const mode of ['eof', 'failed', 'completed'] as const) {
    const events: Array<{ id: string; type: string; data: Record<string, unknown> }> = [
      {
        id: 'ev-0',
        type: 'response.created',
        data: { type: 'response.created', sequence_number: 0, response: initial },
      },
    ];
    if (mode !== 'eof') {
      events.push({
        id: 'ev-1',
        type: `response.${mode}`,
        data: {
          type: `response.${mode}`,
          sequence_number: 1,
          response: { ...initial, status: mode },
          ...(mode === 'failed' ? { error: { code: 'provider_error', message: 'boom' } } : {}),
        },
      });
    }
    const raw = events
      .map((e) => `id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`)
      .join('');
    const bytes = encoder.encode(raw);
    // Split at arbitrary byte boundary to verify chunk-safe UTF-8 decoding
    const chunks = [bytes.subarray(0, 17), bytes.subarray(17, 51), bytes.subarray(51)];

    const client = aloreClient(
      {
        baseURL: 'https://synthetic.invalid/ai/v1',
        apiKey: 'sk-test',
        minContract: '0.1.0-alpha.1',
        maxRetries: 0,
        fetch: async () =>
          new Response(sseStreamFromChunks(chunks), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      },
      { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
    );

    const handle = client.responses.streamTurn({ model: 'fixture', input: 'q' });
    const finalState = await handle.done();
    observed[mode] = finalState.status;
  }
  assert.deepEqual(observed, {
    eof: 'interrupted',
    failed: 'failed',
    completed: 'completed',
  });

  // 2. Split multi-byte UTF-8 delta + annotation.added + Last-Event-ID replay -> snapshot fallback + detach() vs cancel()
  let seenLastEventId: string | null = null;
  let cancelCount = 0;
  const emojiDeltaFrame = encoder.encode(
    `id: ev-0\nevent: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: initial })}\n\n` +
      `id: ev-1\nevent: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 1, output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'A😀e\u0301Z' })}\n\n` +
      `id: ev-2\nevent: response.output_text.annotation.added\ndata: ${JSON.stringify({
        type: 'response.output_text.annotation.added',
        sequence_number: 2,
        output_index: 0,
        content_index: 0,
        annotation_index: 0,
        annotation: {
          type: 'file_citation',
          file_id: 'file_1',
          x_alore: {
            offset_unit: 'utf8_bytes',
            start_index: 8,
            end_index: 9,
            pages: [1],
            file_id: 'file_1',
          },
        },
      })}\n\n`,
  );
  // Split right inside the 4-byte emoji UTF-8 sequence
  const emojiOffset = emojiDeltaFrame.indexOf(0xf0);
  assert.ok(emojiOffset > 0);
  const splitChunks = [
    emojiDeltaFrame.subarray(0, emojiOffset + 2),
    emojiDeltaFrame.subarray(emojiOffset + 2),
  ];

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        const u = new URL(String(url));
        if (method === 'POST' && u.pathname === '/ai/v1/responses') {
          return new Response(sseStreamFromChunks(splitChunks), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        if (method === 'GET' && u.pathname === '/ai/v1/responses/resp_fixture/events') {
          seenLastEventId = new Headers(init?.headers).get('last-event-id');
          // Simulate expired event journal -> forces GET /responses/{id} snapshot fallback
          return new Response(
            JSON.stringify({
              type: 'not_found',
              title: 'Gone',
              status: 410,
              error: {
                type: 'not_found',
                message: 'journal expired',
                code: 'expired',
                param: null,
              },
            }),
            { status: 410, headers: { 'content-type': 'application/problem+json' } },
          );
        }
        if (method === 'GET' && u.pathname === '/ai/v1/responses/resp_fixture') {
          return Response.json({
            id: 'resp_fixture',
            object: 'response',
            status: 'completed',
            output: [
              {
                id: 'msg_1',
                type: 'message',
                content: [{ type: 'output_text', text: 'A😀e\u0301Z', annotations: [] }],
              },
            ],
          });
        }
        if (method === 'POST' && u.pathname === '/ai/v1/responses/resp_fixture/cancel') {
          cancelCount += 1;
          return Response.json({ id: 'resp_fixture', status: 'cancelled' });
        }
        return new Response('missing', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  const handle = client.responses.streamTurn({ model: 'fixture', input: 'q' });
  const interrupted = await handle.done();
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.lastEventId, 'ev-2');
  assert.equal(interrupted.items.get(0)?.parts.get(0)?.text, 'A😀e\u0301Z');
  assert.equal(interrupted.items.get(0)?.parts.get(0)?.annotations.length, 1);

  // detach() must NOT invoke remote /cancel
  handle.detach();
  assert.equal(cancelCount, 0);

  // reconnect() sends Last-Event-ID and falls back to GET /responses/{id} snapshot
  const reconciled = await handle.reconnect();
  assert.equal(seenLastEventId, 'ev-2');
  assert.equal(reconciled.status, 'completed');

  // cancel() explicitly invokes POST /responses/{id}/cancel
  await handle.cancel();
  assert.equal(cancelCount, 1);
  assert.equal(handle.state.status, 'cancelled');
});

// ---------------------------------------------------------------- Citations & Assistants x_alore.answer

test('citation mapper handles A😀éZ under utf8_bytes and unicode_scalars, rejects interior bytes/page 0, and resolves strictly by fileId', () => {
  const sample = 'A\u{1F600}e\u0301Z'; // A(1b) 😀(4b) e(1b) ́(2b) Z(1b) -> Z is byte 8, scalar 4, utf16 5
  assert.equal(convertOffsetToUtf16(sample, 8, 'utf8_bytes'), 5);
  assert.equal(convertOffsetToUtf16(sample, 9, 'utf8_bytes'), 6);
  assert.equal(convertOffsetToUtf16(sample, 4, 'unicode_scalars'), 5);
  assert.equal(convertOffsetToUtf16(sample, 5, 'unicode_scalars'), 6);

  // Interior UTF-8 bytes MUST throw
  assert.throws(
    () => convertOffsetToUtf16(sample, 2, 'utf8_bytes'),
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'interior_utf8_offset',
  );
  assert.throws(
    () => convertOffsetToUtf16(sample, 7, 'utf8_bytes'),
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'interior_utf8_offset',
  );

  // Duplicate filenames resolved strictly by fileId
  const catalog = new Map([
    ['file_a', { id: 'file_a', title: 'contract.pdf', org: 'org-a' }],
    ['file_b', { id: 'file_b', title: 'contract.pdf', org: 'org-b' }],
  ]);

  const utf8Ann: RawFileCitationAnnotation = {
    type: 'file_citation',
    file_id: 'file_b',
    filename: 'contract.pdf',
    x_alore: {
      offset_unit: 'utf8_bytes',
      start_index: 8,
      end_index: 9,
      pages: [1, 3],
      file_id: 'file_b',
      vector_store_id: 'vs-1',
    },
  };
  const normUtf8 = normalizeCitation(sample, utf8Ann, ({ fileId }) => catalog.get(fileId));
  assert.equal(normUtf8.quotedText, 'Z');
  assert.equal(normUtf8.utf16Start, 5);
  assert.equal(normUtf8.utf16End, 6);
  assert.equal(normUtf8.resolvedFile?.id, 'file_b');
  assert.deepEqual(normUtf8.pages, [1, 3]);

  const scalarAnn: RawFileCitationAnnotation = {
    type: 'file_citation',
    file_id: 'file_a',
    x_alore: {
      offset_unit: 'unicode_scalars',
      start_index: 4,
      end_index: 5,
      pages: [2],
      file_id: 'file_a',
    },
  };
  const normScalar = normalizeCitation(sample, scalarAnn, ({ fileId }) => catalog.get(fileId));
  assert.equal(normScalar.quotedText, 'Z');
  assert.equal(normScalar.resolvedFile?.id, 'file_a');

  // 0-based page in citation pages[] MUST throw
  assert.throws(
    () =>
      normalizeCitation(sample, {
        ...utf8Ann,
        x_alore: { ...utf8Ann.x_alore!, pages: [0] },
      }),
    (err: unknown) => err instanceof AloreProtocolError && err.code === 'invalid_citation_pages',
  );

  // Assistants top-level x_alore.answer extraction (ignores 512-char metadata, preserves canonical fields)
  const answerExt = extractAssistantsAnswerExtension({
    id: 'msg_1',
    metadata: { calls: '{"answer":99}', mode: 'legacy' },
    x_alore: {
      answer: {
        mode: 'docqa',
        context_source: 'vector_store',
        scope: { pending: 0, searched: 3 },
        rerank: 'full',
        effort: 'medium',
        effort_source: 'auto',
        calls: { answer: 1, retry: 1, regen: 0, repair: 1, final: 1 },
        actions: [{ id: 'focus_files', label: 'Focus cited files', reason: 'narrow_scope' }],
        evidence_file_ids: ['file_a', 'file_b'],
      },
    },
  });
  assert.deepEqual(answerExt, {
    mode: 'docqa',
    context_source: 'vector_store',
    scope: { pending: 0, searched: 3 },
    rerank: 'full',
    effort: 'medium',
    effort_source: 'auto',
    calls: { answer: 1, retry: 1, regen: 0, repair: 1, final: 1 },
    actions: [{ id: 'focus_files', label: 'Focus cited files', reason: 'narrow_scope' }],
    evidence_file_ids: ['file_a', 'file_b'],
  });

  // Minimal Rust producer payload (`rerank: "partial"`, `actions: [{ id: "deepen", label: "Aprofundar pesquisa" }]`)
  const rustMinimal = extractAssistantsAnswerExtension({
    x_alore: {
      answer: {
        rerank: 'partial',
        calls: { answer: 1, retry: 0, regen: 0, repair: 0, final: 1 },
        actions: [{ id: 'deepen', label: 'Aprofundar pesquisa' }],
      },
    },
  });
  assert.deepEqual(rustMinimal, {
    rerank: 'partial',
    calls: { answer: 1, retry: 0, regen: 0, repair: 0, final: 1 },
    actions: [{ id: 'deepen', label: 'Aprofundar pesquisa' }],
  });

  // Reject legacy boolean rerank and action objects missing id/label
  assert.throws(
    () =>
      extractAssistantsAnswerExtension({
        x_alore: {
          answer: {
            rerank: true,
            calls: { answer: 1, retry: 0, regen: 0, repair: 0, final: 1 },
          },
        },
      }),
    (err: unknown) =>
      err instanceof AloreProtocolError && err.code === 'invalid_assistants_answer_rerank',
  );
  assert.throws(
    () =>
      extractAssistantsAnswerExtension({
        x_alore: {
          answer: {
            rerank: 'skipped',
            calls: { answer: 1, retry: 0, regen: 0, repair: 0, final: 1 },
            actions: [{ type: 'deepen' }],
          },
        },
      }),
    (err: unknown) =>
      err instanceof AloreProtocolError && err.code === 'invalid_assistants_answer_action',
  );
});

// ---------------------------------------------------------------- EphemeralResponse vs StoredResponse & conversations.sources.list

test('EphemeralResponse vs StoredResponse compile-time & runtime guards, readOnly forbids stream:true, and conversations.sources.list throws AloreProtocolError on unknown shapes', async () => {
  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/ai/v1/responses') {
          return Response.json({ id: 'resp-1', object: 'response', status: 'completed' });
        }
        if (path === '/ai/v1/conversations/conv-bad/vector_stores') {
          return Response.json({ unexpected_shape: true });
        }
        if (path === '/ai/v1/conversations/conv-1/persist') {
          return Response.json({ response_id: 'resp-1', persisted: true });
        }
        return new Response('missing', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  const ephemeral = await client.responses.readOnly({
    model: 'anga-1-saci',
    conversation: 'conv-1',
    input: 'preview',
  });
  assert.equal(ephemeral.store, false);

  const stored = await client.responses.readOnly({
    model: 'anga-1-saci',
    conversation: 'conv-1',
    input: 'preview',
    store: true,
  });
  assert.equal(stored.store, true);

  // Valid persist with StoredResponse and StoredResponse.id
  await client.conversations.persist('conv-1', stored);
  assert.equal((await client.conversations.persist('conv-1', stored.id)).persisted, true);

  // Compile-time checks: EphemeralResponse, EphemeralResponse.id, and stream: true on readOnly MUST be type errors
  if (false as boolean) {
    // @ts-expect-error EphemeralResponse cannot be persisted
    await client.conversations.persist('conv-1', ephemeral);
    // @ts-expect-error EphemeralResponse.id cannot be persisted
    await client.conversations.persist('conv-1', ephemeral.id);
    await client.responses.readOnly({
      model: 'anga-1-saci',
      conversation: 'conv-1',
      // @ts-expect-error stream: true is forbidden on non-streaming readOnly
      stream: true,
    });
  }

  // Runtime guards
  await assert.rejects(
    () => client.conversations.persist('conv-1', ephemeral as never),
    /EphemeralResponse/,
  );
  await assert.rejects(
    () =>
      client.responses.readOnly({
        model: 'anga-1-saci',
        conversation: 'conv-1',
        stream: true as never,
      }),
    /readOnlyStream/,
  );

  // Unknown conversations.sources.list envelope MUST throw AloreProtocolError (never return [])
  await assert.rejects(
    () => client.conversations.sources.list('conv-bad'),
    (err: unknown) =>
      err instanceof AloreProtocolError && err.code === 'invalid_conversation_sources_envelope',
  );
});

// ---------------------------------------------------------------- P0/P1 Upload Security, Bounded Streaming & Live AIMD

test('createGrant overrides apiKey/tenancy.grant/grantSupplier on POST /uploads and switches to upload_token for parts', async () => {
  const seenCreateHeaders: Array<{
    surface: string;
    grant: string | null;
    auth: string | null;
    apiKey: string | null;
  }> = [];
  const seenPartHeaders: Array<{
    surface: string;
    grant: string | null;
    auth: string | null;
  }> = [];

  const makeFetch =
    (surface: string): typeof globalThis.fetch =>
    async (url, init) => {
      const path = new URL(String(url)).pathname;
      const h = new Headers(init?.headers);
      if (path === '/ai/v1/uploads') {
        seenCreateHeaders.push({
          surface,
          grant: h.get('x-alore-grant'),
          auth: h.get('authorization'),
          apiKey: h.get('x-api-key'),
        });
        return Response.json({
          id: `up-${surface}`,
          object: 'upload',
          bytes: 4,
          created_at: 1,
          expires_at: 999999,
          filename: 'doc.pdf',
          purpose: 'assistants',
          status: 'pending',
          x_alore: { upload_token: `tok-${surface}` },
        });
      }
      if (path === `/ai/v1/uploads/up-${surface}/parts`) {
        seenPartHeaders.push({
          surface,
          grant: h.get('x-alore-grant'),
          auth: h.get('authorization'),
        });
        return Response.json({ id: `part-${surface}-1` });
      }
      if (path === `/ai/v1/uploads/up-${surface}/complete`) {
        return Response.json({
          id: `up-${surface}`,
          object: 'upload',
          bytes: 4,
          created_at: 1,
          expires_at: 999999,
          filename: 'doc.pdf',
          purpose: 'assistants',
          status: 'completed',
          file_id: `file-${surface}`,
        });
      }
      return new Response('missing', { status: 404 });
    };

  // Server client with BOTH apiKey AND tenancy.grant must still send exact createGrant and NO Authorization/X-API-KEY
  const serverClient = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-server-secret',
      authMode: 'api-key',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: makeFetch('server'),
    },
    {
      orgRef: 'org-1',
      subjectRef: 'user-1',
      dataClass: 'customer',
      grant: 'tenancy-grant-must-not-override',
    },
  );
  const serverRes = await serverClient.uploads.upload(new Uint8Array([1, 2, 3, 4]), {
    filename: 'doc.pdf',
    mimeType: 'application/pdf',
    createGrant: 'one-use-create-grant-server',
  }).result;
  assert.equal(serverRes.fileId, 'file-server');

  // Browser client with grantSupplier must send exact createGrant on POST /uploads (NOT grantSupplier)
  const browserClient = aloreBrowserClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      grantSupplier: () => 'supplier-grant-must-not-override',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: makeFetch('browser'),
    },
    { orgRef: 'org-1', subjectRef: 'user-1', dataClass: 'customer' },
  );
  const browserRes = await browserClient.uploads.upload(new Uint8Array([5, 6, 7, 8]), {
    filename: 'doc.pdf',
    mimeType: 'application/pdf',
    createGrant: 'one-use-create-grant-browser',
  }).result;
  assert.equal(browserRes.fileId, 'file-browser');

  assert.deepEqual(seenCreateHeaders, [
    {
      surface: 'server',
      grant: 'one-use-create-grant-server',
      auth: null,
      apiKey: null,
    },
    {
      surface: 'browser',
      grant: 'one-use-create-grant-browser',
      auth: null,
      apiKey: null,
    },
  ]);
  assert.deepEqual(seenPartHeaders, [
    { surface: 'server', grant: null, auth: 'Bearer tok-server' },
    { surface: 'browser', grant: null, auth: 'Bearer tok-browser' },
  ]);
});

test('StreamUploadSource uploads sized streams sequentially in O(partSize) without full buffering and caps unsized streams', async () => {
  const timeline: string[] = [];
  const receivedBytes: number[] = [];
  let createCalls = 0;

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === '/ai/v1/uploads') {
          createCalls += 1;
          timeline.push('create');
          return Response.json({
            id: 'up-stream',
            object: 'upload',
            bytes: 24,
            created_at: 1,
            expires_at: 999999,
            filename: 'big.bin',
            purpose: 'assistants',
            status: 'pending',
          });
        }
        if (path === '/ai/v1/uploads/up-stream/parts') {
          const partNum = new Headers(init?.headers).get('x-alore-part-number') ?? '?';
          const form = init?.body as FormData;
          const file = form.get('data') as Blob;
          const bytes = new Uint8Array(await file.arrayBuffer());
          receivedBytes.push(...bytes);
          timeline.push(`upload-part-${partNum}`);
          return Response.json({ id: `p-${partNum}` });
        }
        if (path === '/ai/v1/uploads/up-stream/complete') {
          timeline.push('complete');
          return Response.json({
            id: 'up-stream',
            object: 'upload',
            bytes: 24,
            created_at: 1,
            expires_at: 999999,
            filename: 'big.bin',
            purpose: 'assistants',
            status: 'completed',
            file_id: 'file-stream-ok',
          });
        }
        return new Response('missing', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  // Pull-driven 24-byte stream yielded as three 8-byte chunks
  const expected = new Uint8Array(24);
  for (let i = 0; i < 24; i += 1) expected[i] = i + 1;
  let chunkIndex = 0;
  const pullStream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (chunkIndex >= 3) {
          controller.close();
          return;
        }
        const n = chunkIndex + 1;
        timeline.push(`pull-${n}`);
        controller.enqueue(expected.subarray(chunkIndex * 8, (chunkIndex + 1) * 8));
        chunkIndex += 1;
      },
    },
    { highWaterMark: 0 },
  );

  const handle = client.uploads.upload(
    { kind: 'stream', stream: pullStream, size: 24 },
    { filename: 'big.bin', mimeType: 'application/octet-stream', partSizeBytes: 8 },
  );
  const done = await handle.result;
  assert.equal(done.fileId, 'file-stream-ok');
  assert.deepEqual(receivedBytes, Array.from(expected));

  // Verify Part 1 was uploaded BEFORE chunk 2 was even pulled (O(partSize) streaming!)
  assert.ok(
    timeline.indexOf('upload-part-1') > timeline.indexOf('pull-1') &&
      timeline.indexOf('upload-part-1') < timeline.indexOf('pull-2'),
    `Expected upload-part-1 before pull-2, got timeline: ${timeline.join(', ')}`,
  );
  assert.ok(
    timeline.indexOf('upload-part-2') < timeline.indexOf('pull-3'),
    `Expected upload-part-2 before pull-3, got timeline: ${timeline.join(', ')}`,
  );

  // Unsized stream exceeding maxStreamBufferBytes MUST fail fast, cancel stream, and never call POST /uploads
  const beforeCalls = createCalls;
  let cancelled = false;
  let oversizedPulls = 0;
  const oversizedUnsized = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        oversizedPulls += 1;
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );

  await assert.rejects(
    () =>
      client.uploads.upload(
        { kind: 'stream', stream: oversizedUnsized },
        {
          filename: 'too-big.bin',
          mimeType: 'application/octet-stream',
          maxStreamBufferBytes: 16,
        },
      ).result,
    (err: unknown) =>
      err instanceof AloreProtocolError && err.code === 'stream_buffer_limit_exceeded',
  );
  assert.equal(createCalls, beforeCalls);
  assert.equal(cancelled, true);
  assert.equal(oversizedPulls, 2);
});

test('resumable upload enforces live AIMD concurrency throttle on 429, reopens slices on retry, and never retries HTTP 409', async () => {
  const payload = new Uint8Array(24);
  for (let i = 0; i < 24; i += 1) payload[i] = i;

  const sliceCalls = new Map<string, number>();
  let part1Failures = 0;
  let activePartRequests = 0;
  let throttled = false;
  let maxConcurrentAfterThrottle = 0;
  const pendingResolvers: Array<() => void> = [];

  const client = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === '/ai/v1/uploads') {
          return Response.json({
            id: 'up-aimd',
            object: 'upload',
            bytes: 24,
            created_at: 1,
            expires_at: 999999,
            filename: 'aimd.pdf',
            purpose: 'assistants',
            status: 'pending',
          });
        }
        if (path === '/ai/v1/uploads/up-aimd/parts') {
          const partNum = Number(new Headers(init?.headers).get('x-alore-part-number'));
          activePartRequests += 1;
          if (throttled && activePartRequests > maxConcurrentAfterThrottle) {
            maxConcurrentAfterThrottle = activePartRequests;
          }
          try {
            if (partNum === 1 && part1Failures === 0) {
              part1Failures += 1;
              // Wait until 4 parts are concurrently in flight, then emit 429 to halve concurrency (4 -> 2)
              await new Promise((resolve) => {
                setTimeout(resolve, 15);
              });
              throttled = true;
              return new Response(
                JSON.stringify({
                  type: 'rate_limited',
                  title: 'Rate limited',
                  status: 429,
                  error: {
                    type: 'rate_limited',
                    message: 'slow down',
                    code: 'rate_limited',
                    param: null,
                  },
                }),
                {
                  status: 429,
                  headers: {
                    'content-type': 'application/problem+json',
                    'retry-after': '0',
                  },
                },
              );
            }
            await new Promise<void>((resolve) => {
              pendingResolvers.push(resolve);
              setTimeout(resolve, 25);
            });
            return Response.json({ id: `part-${partNum}` });
          } finally {
            activePartRequests -= 1;
          }
        }
        if (path === '/ai/v1/uploads/up-aimd/complete') {
          const body = JSON.parse(String(init?.body)) as { part_ids: string[] };
          assert.deepEqual(body.part_ids, [
            'part-1',
            'part-2',
            'part-3',
            'part-4',
            'part-5',
            'part-6',
          ]);
          return Response.json({
            id: 'up-aimd',
            object: 'upload',
            bytes: 24,
            created_at: 1,
            expires_at: 999999,
            filename: 'aimd.pdf',
            purpose: 'assistants',
            status: 'completed',
            file_id: 'file-aimd-ok',
          });
        }
        return new Response('missing', { status: 404 });
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  const rangeSource = {
    kind: 'range' as const,
    size: 24,
    slice(start: number, end: number) {
      const key = `${start}:${end}`;
      sliceCalls.set(key, (sliceCalls.get(key) ?? 0) + 1);
      return payload.subarray(start, end);
    },
  };

  const res = await client.uploads.upload(rangeSource, {
    filename: 'aimd.pdf',
    mimeType: 'application/pdf',
    partSizeBytes: 4,
    concurrency: 4,
    partMaxRetries: 2,
  }).result;

  assert.equal(res.fileId, 'file-aimd-ok');
  // Part 1 slice (0..4) was reopened on retry
  assert.equal(sliceCalls.get('0:4'), 2);
  assert.equal(part1Failures, 1);
  // After 429 dropped concurrency from 4 -> 2, newly dispatched parts respected the reduced limit
  assert.ok(
    maxConcurrentAfterThrottle <= 3,
    `Expected post-429 concurrency to shrink below 4, observed peak=${maxConcurrentAfterThrottle}`,
  );

  // HTTP 409 on a numbered part MUST NEVER be retried
  let conflictAttempts = 0;
  const conflictClient = aloreClient(
    {
      baseURL: 'https://synthetic.invalid/ai/v1',
      apiKey: 'sk-test',
      minContract: '0.1.0-alpha.1',
      maxRetries: 3,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/ai/v1/uploads') {
          return Response.json({
            id: 'up-409',
            object: 'upload',
            bytes: 4,
            created_at: 1,
            expires_at: 999999,
            filename: 'c.pdf',
            purpose: 'assistants',
            status: 'pending',
          });
        }
        conflictAttempts += 1;
        return new Response(
          JSON.stringify({
            type: 'conflict',
            title: 'Conflict',
            status: 409,
            error: { type: 'conflict', message: 'part conflict', code: 'conflict', param: null },
          }),
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        );
      },
    },
    { orgRef: 'org-1', subjectRef: null, dataClass: 'synthetic' },
  );

  await assert.rejects(
    () =>
      conflictClient.uploads.upload(new Uint8Array([1, 2, 3, 4]), {
        filename: 'c.pdf',
        mimeType: 'application/pdf',
        partMaxRetries: 3,
      }).result,
    AloreConflictError,
  );
  assert.equal(conflictAttempts, 1);
});

test('a turn whose connection drops is interrupted, and reconnect() follows it to the end', async () => {
  const frame = (seq: number, payload: Record<string, unknown>) =>
    `id: ${seq}\ndata: ${JSON.stringify({ ...payload, sequence_number: seq })}\n\n`;
  const delta = (seq: number, text: string) =>
    frame(seq, {
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      delta: text,
    });
  const running = { id: 'resp_1', status: 'in_progress', output: [] };
  const encoder = new TextEncoder();
  const requests: string[] = [];
  let reads = 0;
  const client = aloreClient(
    {
      baseURL: 'https://alore.invalid/ai/v1',
      apiKey: 'k',
      minContract: '0.1.0-alpha.0',
      maxRetries: 0,
      fetch: async (url, init) => {
        const { pathname, search } = new URL(String(url));
        requests.push(`${init?.method} ${pathname.replace('/ai/v1/responses', '')}${search}`);
        if (init?.method === 'POST') {
          let sent = false;
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent) controller.error(new TypeError('connection reset'));
                else
                  controller.enqueue(
                    encoder.encode(
                      frame(0, { type: 'response.created', response: running }) + delta(1, 'one '),
                    ),
                  );
                sent = true;
              },
            }),
          );
        }
        if (!pathname.endsWith('/events')) return Response.json(running);
        reads += 1;
        if (reads === 1) throw new TypeError('still offline');
        if (reads === 2) return new Response(delta(2, 'two '));
        return new Response(
          frame(3, {
            type: 'response.completed',
            response: {
              ...running,
              output: [
                { type: 'message', content: [{ type: 'output_text', text: 'one two three' }] },
              ],
            },
          }),
        );
      },
    },
    { orgRef: null, subjectRef: null, dataClass: 'synthetic' },
  );
  const turn = client.responses.streamTurn({ model: 'm', input: 'q' });
  const dropped = await turn.done();
  assert.equal(dropped.status, 'interrupted');
  assert.match(String(dropped.error), /connection reset/);
  const state = await turn.reconnect();
  assert.equal(state.status, 'completed');
  assert.equal(state.error, undefined);
  assert.equal(state.items.get(0)?.parts.get(0)?.text, 'one two three');
  assert.deepEqual(requests, [
    'POST ',
    'GET /resp_1/events?after=1',
    'GET /resp_1/events?after=1',
    'GET /resp_1',
    'GET /resp_1/events?after=2',
  ]);
});

test('citations without pages or without a file keep their source', () => {
  const base = { offset_unit: 'unicode_scalars' as const, start_index: 0, end_index: 1 };
  const file = normalizeCitation('Z', { type: 'file_citation', file_id: 'file-1', x_alore: base });
  assert.deepEqual([file.fileId, file.pages], ['file-1', []]);

  const decision = normalizeCitation(
    'Z',
    {
      type: 'file_citation',
      file_id: '',
      x_alore: { ...base, source_id: 'j:decision-1', kind: 'jurisprudence' },
    },
    () => assert.fail('a decision has no file to resolve'),
  );
  assert.equal(decision.fileId, undefined);
  assert.equal(decision.sourceId, 'j:decision-1');
  assert.throws(
    () =>
      normalizeCitation('Z', {
        type: 'file_citation',
        file_id: '',
        x_alore: { ...base, source_id: 'f:1#1', kind: 'file' },
      }),
    /non-empty file_id/,
  );
});
