import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = testDir.endsWith('/build/test') ? join(testDir, '..', '..') : join(testDir, '..');

test('published dist entrypoints and declarations exist for all subpaths', async () => {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
    main: string;
    types: string;
    files: string[];
    exports: Record<string, { types: string; default: string } | string>;
  };

  assert.ok(pkg.files.includes('dist'));
  for (const subpath of ['.', './browser', './webhooks', './worker']) {
    const target = pkg.exports[subpath];
    assert.ok(target && typeof target === 'object', `missing export ${subpath}`);
    assert.equal(existsSync(join(pkgRoot, target.default)), true, `missing ${target.default}`);
    assert.equal(existsSync(join(pkgRoot, target.types)), true, `missing ${target.types}`);
  }

  const rootMod = (await import(pathToFileURL(join(pkgRoot, pkg.main)).href)) as Record<
    string,
    unknown
  >;
  for (const name of [
    'aloreClient',
    'verifyWebhook',
    'normalizeWebhookEventType',
    'buildTenancyHeaders',
    'deriveDataClass',
    'generateIdempotencyKey',
    'deriveIdempotencyKey',
    'assertIdempotencyKey',
    'problemToError',
    'isAloreProblem',
    'adaptLegacyFromUrlError',
    'compareSemver',
    'assertCompatibleContract',
    'classifyRetryPolicy',
    'convertOffsetToUtf16',
    'normalizeCitation',
    'normalizeCitations',
    'parseSSEStream',
    'createTurnReducer',
    'extractAssistantsAnswerExtension',
    'AloreProblemError',
    'AloreProtocolError',
    'AloreNotFoundError',
    'AloreInvalidRequestError',
    'AloreRateLimitError',
    'AloreUnavailableError',
    'AloreConflictError',
    'AlorePayloadTooLargeError',
    'AloreUnsupportedMediaTypeError',
    'AloreContractVersionError',
    'AloreNotImplementedError',
    'AloreWebhookVerificationError',
  ]) {
    assert.ok(name in rootMod, `dist/index.js missing export ${name}`);
  }

  const browserMod = (await import(
    pathToFileURL(join(pkgRoot, './dist/browser.js')).href
  )) as Record<string, unknown>;
  assert.equal(typeof browserMod.aloreBrowserClient, 'function');
  assert.equal('aloreClient' in browserMod, false, 'browser subpath must not export aloreClient');
  assert.equal(
    'verifyWebhook' in browserMod,
    false,
    'browser subpath must not export verifyWebhook',
  );

  const webhooksMod = (await import(
    pathToFileURL(join(pkgRoot, './dist/webhooks.js')).href
  )) as Record<string, unknown>;
  assert.equal(typeof webhooksMod.verifyWebhook, 'function');
  assert.equal(typeof webhooksMod.normalizeWebhookEventType, 'function');

  const workerMod = (await import(pathToFileURL(join(pkgRoot, './dist/worker.js')).href)) as Record<
    string,
    unknown
  >;
  assert.equal(typeof workerMod.createBlake3WorkerClient, 'function');
  assert.equal(typeof workerMod.shouldAttemptPossessionClaim, 'function');
});

test('dist bundles have zero node:* imports, zero Buffer usage, and zero PDF WASM references', () => {
  const distDir = join(pkgRoot, 'dist');
  const jsFiles = readdirSync(distDir).filter((f) => f.endsWith('.js'));
  assert.ok(jsFiles.length >= 4);

  for (const file of jsFiles) {
    const contents = readFileSync(join(distDir, file), 'utf8');
    assert.doesNotMatch(contents, /['"]node:/, `dist/${file} must not import node:* modules`);
    assert.doesNotMatch(contents, /\bBuffer\./, `dist/${file} must not reference Node Buffer`);
    assert.doesNotMatch(
      contents,
      /pdf-keys-wasm|pdfjs|hayro/i,
      `dist/${file} must stay strictly decoupled from PDF WASM`,
    );
  }
});
