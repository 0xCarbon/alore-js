// Pure Web-standard / Uint8Array cryptographic and byte helpers.
// Zero `node:*` imports and zero `Buffer` references so the core SDK, browser, worker,
// and Edge bundles are strictly isomorphic.

const textEncoder = new TextEncoder();
const textDecoderFatal = new TextDecoder('utf-8', { fatal: true });

export function utf8Encode(value: string): Uint8Array {
  return textEncoder.encode(value);
}

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function utf8DecodeFatal(bytes: Uint8Array): string {
  return textDecoderFatal.decode(bytes);
}

export function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Constant-time byte comparison for equal-length MAC digests. */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    // eslint-disable-next-line no-bitwise
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

const BASE64_CHARS = [
  ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i)),
  ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)),
  '0123456789+/',
].join('');
const BASE64_LUT = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_LUT[BASE64_CHARS.charCodeAt(i)] = i;
}

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Strictly decode standard RFC 4648 base64 into raw bytes, or return null on invalid input. */
export function base64DecodeStrict(encoded: string): Uint8Array | null {
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !STRICT_BASE64_RE.test(encoded)) {
    return null;
  }
  let pad = 0;
  if (encoded.endsWith('==')) pad = 2;
  else if (encoded.endsWith('=')) pad = 1;

  const outLen = (encoded.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let outOffset = 0;

  for (let i = 0; i < encoded.length; i += 4) {
    const c0 = BASE64_LUT[encoded.charCodeAt(i)]!;
    const c1 = BASE64_LUT[encoded.charCodeAt(i + 1)]!;
    const isLast = i + 4 === encoded.length;
    const c2 = isLast && pad >= 2 ? 0 : BASE64_LUT[encoded.charCodeAt(i + 2)]!;
    const c3 = isLast && pad >= 1 ? 0 : BASE64_LUT[encoded.charCodeAt(i + 3)]!;

    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;
    // Reject non-canonical trailing bits in padded blocks
    // eslint-disable-next-line no-bitwise
    if (isLast && pad === 2 && (c1 & 0x0f) !== 0) return null;
    // eslint-disable-next-line no-bitwise
    if (isLast && pad === 1 && (c2 & 0x03) !== 0) return null;

    // eslint-disable-next-line no-bitwise
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    // eslint-disable-next-line no-bitwise
    out[outOffset] = (triple >> 16) & 0xff;
    outOffset += 1;
    if (outOffset < outLen) {
      // eslint-disable-next-line no-bitwise
      out[outOffset] = (triple >> 8) & 0xff;
      outOffset += 1;
    }
    if (outOffset < outLen) {
      // eslint-disable-next-line no-bitwise
      out[outOffset] = triple & 0xff;
      outOffset += 1;
    }
  }
  return out;
}

export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.byteLength;
    const has2 = i + 2 < bytes.byteLength;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    // eslint-disable-next-line no-bitwise
    const triple = (b0 << 16) | (b1 << 8) | b2;
    // eslint-disable-next-line no-bitwise
    out += BASE64_CHARS[(triple >> 18) & 0x3f]!;
    // eslint-disable-next-line no-bitwise
    out += BASE64_CHARS[(triple >> 12) & 0x3f]!;
    // eslint-disable-next-line no-bitwise
    out += has1 ? BASE64_CHARS[(triple >> 6) & 0x3f]! : '=';
    // eslint-disable-next-line no-bitwise
    out += has2 ? BASE64_CHARS[triple & 0x3f]! : '=';
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

// FIPS 180-4 SHA-256 initial hash values and round constants
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous, pure-Uint8Array FIPS 180-4 SHA-256. */
export function sha256Bytes(data: Uint8Array): Uint8Array {
  const len = data.byteLength;
  const bitLenHi = Math.floor(len / 0x20000000);
  // eslint-disable-next-line no-bitwise
  const bitLenLo = (len << 3) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      // eslint-disable-next-line no-bitwise
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      // eslint-disable-next-line no-bitwise
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      // eslint-disable-next-line no-bitwise
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      // eslint-disable-next-line no-bitwise
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      // eslint-disable-next-line no-bitwise
      const ch = (e & f) ^ (~e & g);
      // eslint-disable-next-line no-bitwise
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      // eslint-disable-next-line no-bitwise
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      // eslint-disable-next-line no-bitwise
      const majority = (a & b) ^ (a & c) ^ (b & c);
      // eslint-disable-next-line no-bitwise
      const temp2 = (S0 + majority) >>> 0;

      h = g;
      g = f;
      f = e;
      // eslint-disable-next-line no-bitwise
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      // eslint-disable-next-line no-bitwise
      a = (temp1 + temp2) >>> 0;
    }

    // eslint-disable-next-line no-bitwise
    h0 = (h0 + a) >>> 0;
    // eslint-disable-next-line no-bitwise
    h1 = (h1 + b) >>> 0;
    // eslint-disable-next-line no-bitwise
    h2 = (h2 + c) >>> 0;
    // eslint-disable-next-line no-bitwise
    h3 = (h3 + d) >>> 0;
    // eslint-disable-next-line no-bitwise
    h4 = (h4 + e) >>> 0;
    // eslint-disable-next-line no-bitwise
    h5 = (h5 + f) >>> 0;
    // eslint-disable-next-line no-bitwise
    h6 = (h6 + g) >>> 0;
    // eslint-disable-next-line no-bitwise
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function sha256Hex(data: string | Uint8Array): string {
  const bytes = typeof data === 'string' ? utf8Encode(data) : data;
  return bytesToHex(sha256Bytes(bytes));
}

/** Synchronous, pure-Uint8Array RFC 2104 HMAC-SHA-256 over exact raw bytes. */
export function hmacSha256Bytes(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  const normalizedKey = new Uint8Array(blockSize);
  if (key.byteLength > blockSize) {
    normalizedKey.set(sha256Bytes(key));
  } else {
    normalizedKey.set(key);
  }

  const oKeyPad = new Uint8Array(blockSize);
  const iKeyPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    // eslint-disable-next-line no-bitwise
    oKeyPad[i] = normalizedKey[i]! ^ 0x5c;
    // eslint-disable-next-line no-bitwise
    iKeyPad[i] = normalizedKey[i]! ^ 0x36;
  }

  const innerHash = sha256Bytes(concatBytes(iKeyPad, message));
  return sha256Bytes(concatBytes(oKeyPad, innerHash));
}

/** Generate a cryptographically random UUID v4 via Web Crypto API. */
export function randomUuid(): string {
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === 'function') {
    return webCrypto.randomUUID();
  }
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    webCrypto.getRandomValues(bytes);
    // eslint-disable-next-line no-bitwise
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    // eslint-disable-next-line no-bitwise
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytesToHex(bytes);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error('Web Crypto API (globalThis.crypto) is required to generate random UUIDs');
}
