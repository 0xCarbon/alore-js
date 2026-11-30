#!/usr/bin/env node
// generate = cut the pinned upstream spec, apply the x-alore overlay, and stamp asyncapi.yaml.
// Writes openapi/openai.pinned.yaml, openapi/openapi.yaml, and asyncapi/asyncapi.yaml. Deterministic.
import { buildContract, loadPin, loadRoutes, render, verifyPin } from './lib/contract.mjs';
import { readJson, readText, readYaml, writeIfChanged } from './lib/io.mjs';
import { FILES } from './lib/paths.mjs';

export function generate() {
  const pin = loadPin();
  verifyPin(pin);
  const version = readJson(FILES.pkg).version;
  const { pinned, merged, missing } = buildContract({
    upstream: readYaml(FILES.upstream),
    routes: loadRoutes(),
    pin,
    overlay: readYaml(FILES.overlay),
    version,
  });
  const asyncapi = render.asyncapi(readText(FILES.asyncapi), version);
  const out = { pinned: render.pinned(pinned), openapi: render.openapi(merged), asyncapi };
  writeIfChanged(FILES.pinned, out.pinned);
  writeIfChanged(FILES.openapi, out.openapi);
  writeIfChanged(FILES.asyncapi, out.asyncapi);
  return { ...out, missing };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { missing } = generate();
  console.log(
    `generated openapi/openai.pinned.yaml, openapi/openapi.yaml and stamped asyncapi/asyncapi.yaml (${missing.length} overlay-defined routes)`,
  );
}
