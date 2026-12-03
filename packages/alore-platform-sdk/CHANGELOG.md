# @alore/platform-sdk

## 0.1.0-alpha.2

### Minor Changes

- 70afc61: additive: align platform contract and SDK with Alore 1ed21f66 routes, canonical webhook events, RFC 9457 file/upload/response schemas, pure OpenAI composition, resumable uploads, raw SSE turn streaming, and browser/webhooks/worker subpaths.

## 0.1.0-alpha.1

### Minor Changes

- 916e255: First alpha prerelease of `@alore/platform-sdk`, a thin typed layer over the official `openai` SDK for the Alore `/ai/v1` API.

  - Requires `TenancyContext` at compile time and runtime (`X-Alore-Org`, `X-USER-ID`, `X-Alore-Data-Class`, optional `X-Alore-Grant`) and provides `deriveDataClass()`.
  - Supports `Authorization: Bearer` (default) and `X-API-KEY` transition (`authMode: 'api-key'`).
  - Adds typed `x-alore` extension fields and helpers (`files`, `search`, `ocr`, `decisions`, `jobs`, `conversations`, `responses.readOnly`, `meta`) routed through the official `openai` SDK's generic HTTP methods.
  - Enforces retry gating (idempotent methods or explicit `Idempotency-Key`), RFC 9457 `application/problem+json` typed error mapping extending `OpenAI.APIError`, once-per-process `meta()` contract semver verification, and Standard Webhooks verification for `alore.evt/1`.

Unreleased alpha prerelease.
