# @alore/platform-sdk

Thin typed TypeScript layer over the official [`openai`](https://www.npmjs.com/package/openai) SDK for the Alore `/ai/v1` API.

All standard OpenAI surfaces (`files`, `uploads`, `vectorStores`, `chat`, `responses`, `embeddings`, `audio`, `models`, `batches`) are delegated directly to the official `OpenAI` client exposed at `client.openai`. This package adds only what the upstream OpenAI SDK does not provide:

- Compile-time and runtime required `TenancyContext` headers (`X-Alore-Org`, `X-USER-ID`, `X-Alore-Data-Class`, optional `X-Alore-Grant`).
- Authentication mode support for standard `Authorization: Bearer <key>` (default) and legacy `X-API-KEY` transition (`authMode: 'api-key'`).
- Typed `x_alore` fields matching `@alore/platform-contract` (`AloreFileExtension`, `AloreMeta`, `AloreProblem`, `AloreEvent`).
- Extension route helpers (`files.status/text/fromUrl/register/reprocess`, `search`, `ocr`, `decisions`, `jobs`, `conversations`, `responses.readOnly`, `meta`) routed through the underlying `openai` client's generic `get`/`post`/`delete`.
- Retries for idempotent methods, searches and requests with an `Idempotency-Key`; never for a new turn or an HTTP 409.
- RFC 9457 `application/problem+json` mapping to typed `AloreProblemError` subclasses (extending `OpenAI.APIError`).
- Standard Webhooks signature verification (`verifyWebhook`) against the closed `alore.evt/1` envelope.
- `meta()`: the served contract, checked against `minContract`, and the enabled capabilities, cached per client.
- Resumable uploads from a server (`files.upload`) or straight from a browser (`uploadFromBrowser`).
- Streamed turns that survive a dropped connection (`responses.streamTurn`, `reconnect()`), and citations with exact text positions.

## Usage

```ts
import { aloreClient, deriveDataClass, verifyWebhook } from '@alore/platform-sdk';

const client = aloreClient(
  {
    baseURL: 'https://api.bealore.com/ai/v1',
    apiKey: process.env.ALORE_CLIENT_KEY!,
    minContract: '0.1.0-alpha.0',
  },
  {
    orgRef: 'org-1',
    subjectRef: 'user-1',
    dataClass: deriveDataClass('customer-upload'),
  },
);

const meta = await client.meta();
const completion = await client.openai.chat.completions.create({
  model: 'anga-1-saci',
  messages: [{ role: 'user', content: 'Hello' }],
});
const fileStatus = await client.files.status('file-id');

// Verify incoming Standard Webhooks deliveries
const event = verifyWebhook(rawBody, req.headers, process.env.ALORE_WEBHOOK_SECRET!);
```

## Uploading from a browser

The file goes straight from the browser to Alore. The browser never holds an Alore key: your backend creates the upload and passes on a token that works for that one upload and expires after 15 minutes.

On your backend, after checking that the user may upload:

```ts
const session = await client.uploads.createForBrowser({ filename, mimeType, bytes });
// And in the route behind refreshUploadToken, after the same check:
const { uploadToken } = await client.uploads.issueToken(uploadId);
```

In the browser:

```ts
import { uploadFromBrowser } from '@alore/platform-sdk/browser';

const upload = uploadFromBrowser(file, {
  baseURL: 'https://api.bealore.com/ai/v1',
  minContract: '0.1.0-alpha.2',
  session,
  refreshUploadToken: (uploadId) => fetchNewTokenFromYourBackend(uploadId),
  onProgress: ({ uploadedBytes, totalBytes }) => render(uploadedBytes / totalBytes),
});
const { fileId } = await upload.result;
```

- A dropped connection is retried for `offlineTimeoutMs` (5 minutes by default).
- To continue after a page reload, keep `session.uploadId` and call `uploadFromBrowser` again with the same file and `session: { uploadId }`. Parts Alore already has are checked against the file and not sent again. Another file is refused.
- `upload.detach()` stops sending but keeps the upload for later. `upload.cancel()` discards it. Alore discards an unfinished upload after one hour.
- Have your backend confirm `fileId` before using it: a finished upload gives the user no rights by itself.

## Commands

```sh
pnpm -F @alore/platform-sdk run build
pnpm -F @alore/platform-sdk run typecheck
pnpm -F @alore/platform-sdk run test
```
