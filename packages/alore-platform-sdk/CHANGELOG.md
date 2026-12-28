# @alore/platform-sdk

## 0.1.0-alpha.2

### Minor Changes

- 8e5070d: additive: `uploadFromBrowser` sends a file straight from a browser with a token for that one upload, which a backend gets from `uploads.createForBrowser` and renews with `uploads.issueToken`. Uploads retry through dropped connections, and a completion whose answer was lost is looked up, not repeated. Replaces `aloreBrowserClient`, `redeemUploadGrant` and `createGrant`, which no Alore server accepted.
- e04a2b0: additive: match the contract, fake server and SDK to what Alore serves. `GET /meta` lists features as an object of revisions, `POST /search` and the decision routes use the served shapes, and `decisions.registerTask` and `decisions.deleteTask` are new. A failed response keeps its HTTP status when its body is not problem+json.
- 9288a22: additive: a turn whose connection drops ends `interrupted`, and `reconnect()` follows it to its end. Event replay no longer asks for a capability Alore does not advertise, `conversations.persist` uses the served route and returns the result, and citations of case law, statutes or sources without pages are read.
- 70afc61: additive: align platform contract and SDK with Alore 1ed21f66 routes, canonical webhook events, RFC 9457 file/upload/response schemas, pure OpenAI composition, resumable uploads, raw SSE turn streaming, and browser/webhooks/worker subpaths.

## 0.1.0-alpha.1

### Minor Changes

- 916e255: First alpha prerelease of `@alore/platform-sdk`, a thin typed layer over the official `openai` SDK for the Alore `/ai/v1` API.

  - Requires `TenancyContext` at compile time and runtime (`X-Alore-Org`, `X-USER-ID`, `X-Alore-Data-Class`, optional `X-Alore-Grant`) and provides `deriveDataClass()`.
  - Supports `Authorization: Bearer` (default) and `X-API-KEY` transition (`authMode: 'api-key'`).
  - Adds typed `x-alore` extension fields and helpers (`files`, `search`, `ocr`, `decisions`, `jobs`, `conversations`, `responses.readOnly`, `meta`) routed through the official `openai` SDK's generic HTTP methods.
  - Enforces retry gating (idempotent methods or explicit `Idempotency-Key`), RFC 9457 `application/problem+json` typed error mapping extending `OpenAI.APIError`, once-per-process `meta()` contract semver verification, and Standard Webhooks verification for `alore.evt/1`.

Unreleased alpha prerelease.
