import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  aloreClient,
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
            received_parts: [{ part_id: 'part-existing-1', part_number: 1, bytes: 4 }],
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

  // Assistants top-level x_alore.answer extraction (ignores 512-char metadata)
  const answerExt = extractAssistantsAnswerExtension({
    id: 'msg_1',
    metadata: { calls: '{"answer":99}' },
    x_alore: {
      answer: {
        calls: { answer: 1, retry: 1, regen: 0, repair: 1, final: 1 },
        evidence_file_ids: ['file_a', 'file_b'],
      },
    },
  });
  assert.deepEqual(answerExt, {
    calls: { answer: 1, retry: 1, regen: 0, repair: 1, final: 1 },
    evidence_file_ids: ['file_a', 'file_b'],
  });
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
        if (path === '/ai/v1/conversations/conv-1/items') {
          return new Response(null, { status: 204 });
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
  await client.conversations.persist('conv-1', stored.id);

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
