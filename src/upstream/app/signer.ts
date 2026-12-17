import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes as nodeRandomBytes,
} from "node:crypto";
import { gzipSync } from "node:zlib";
import { sm3 } from "./sm3";

export type RandomSource = (size: number) => Uint8Array;

const defaultRandom: RandomSource = (size) => new Uint8Array(nodeRandomBytes(size));

export function md5(data: Uint8Array | string): Buffer {
  return createHash("md5").update(data).digest();
}

export function md5Hex(data: Uint8Array | string): string {
  return md5(data).toString("hex");
}

export function sha512(data: Uint8Array): Buffer {
  return createHash("sha512").update(data).digest();
}

function aesCipherName(key: Uint8Array): string {
  if (key.length === 16) return "aes-128-cbc";
  if (key.length === 24) return "aes-192-cbc";
  if (key.length === 32) return "aes-256-cbc";
  throw new Error(`Unsupported AES key length: ${key.length}`);
}

export function aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Buffer {
  const cipher = createCipheriv(aesCipherName(key), key, iv);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function aesCbcDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Buffer {
  const decipher = createDecipheriv(aesCipherName(key), key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function pkcs7Pad(data: Uint8Array, blockSize = 16): Uint8Array {
  const padLength = blockSize - (data.length % blockSize);
  const out = new Uint8Array(data.length + padLength);
  out.set(data);
  out.fill(padLength, data.length);
  return out;
}

const UINT32_MAX = 0xffffffff;

function randomUint32(rng: RandomSource): number {
  const bytes = rng(4);
  return (
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
  );
}

// ---------------------------------------------------------------------------
// Protobuf encoding (only the wire types needed by the gateway headers)

class ProtoWriter {
  private readonly bytes: number[] = [];

  private varintRaw(input: number): this {
    let value = input >>> 0;
    while (value >= 0x80) {
      this.bytes.push((value & 0x7f) | 0x80);
      value >>>= 7;
    }
    this.bytes.push(value & 0x7f);
    return this;
  }

  private key(field: number, wireType: number): this {
    return this.varintRaw((field << 3) | wireType);
  }

  varint(field: number, value: number): this {
    return this.key(field, 0).varintRaw(value);
  }

  string(field: number, value: string): this {
    return this.bytesField(field, new TextEncoder().encode(value));
  }

  bytesField(field: number, data: Uint8Array): this {
    this.key(field, 2).varintRaw(data.length);
    for (let i = 0; i < data.length; i++) this.bytes.push(data[i]!);
    return this;
  }

  message(field: number, build: (writer: ProtoWriter) => void): this {
    const sub = new ProtoWriter();
    build(sub);
    return this.bytesField(field, sub.toBytes());
  }

  toBytes(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

// ---------------------------------------------------------------------------
// Simon-4-72 (64-bit block, 4x64-bit key) used by x-argus

const SIMON_ROUNDS = 72;
const MASK64 = 0xffffffffffffffffn;
const SIMON_Z4 = 0x3dc94c3a046d678bn;

function rotl64(value: bigint, shift: bigint): bigint {
  return ((value << shift) | (value >> (64n - shift))) & MASK64;
}

function rotr64(value: bigint, shift: bigint): bigint {
  return ((value << (64n - shift)) | (value >> shift)) & MASK64;
}

function simonKeyExpansion(key: readonly [bigint, bigint, bigint, bigint]): bigint[] {
  const k: bigint[] = [key[0] & MASK64, key[1] & MASK64, key[2] & MASK64, key[3] & MASK64];
  for (let i = 4; i < SIMON_ROUNDS; i++) {
    let tmp = rotr64(k[i - 1]!, 3n);
    tmp ^= k[i - 3]!;
    tmp ^= rotr64(tmp, 1n);
    const zBit = (SIMON_Z4 >> BigInt((i - 4) % 62)) & 1n;
    k.push((~k[i - 4]! ^ tmp ^ zBit ^ 3n) & MASK64);
  }
  return k;
}

function simonEncryptBlock(
  plaintext: readonly [bigint, bigint],
  roundKeys: readonly bigint[],
): [bigint, bigint] {
  let x = plaintext[0] & MASK64;
  let y = plaintext[1] & MASK64;
  for (let i = 0; i < SIMON_ROUNDS; i++) {
    const tmp = y;
    const f = rotl64(y, 1n) & rotl64(y, 8n);
    y = (x ^ f ^ rotl64(y, 2n) ^ roundKeys[i]!) & MASK64;
    x = tmp;
  }
  return [x, y];
}

// ---------------------------------------------------------------------------
// SPECK-64/128 (for x-ladon)

const SPECK_ROUNDS = 34;

function speckRor8(value: bigint): bigint {
  return ((value >> 8n) | ((value & 0xffn) << 56n)) & MASK64;
}

function speckRol3(value: bigint): bigint {
  return ((value << 3n) | (value >> 61n)) & MASK64;
}

function speckKeySchedule(key: Uint8Array): bigint[] {
  const view = new DataView(key.buffer, key.byteOffset, key.byteLength);
  const ks: bigint[] = [view.getBigUint64(0, true) & MASK64];
  const ls: bigint[] = [
    view.getBigUint64(8, true) & MASK64,
    view.getBigUint64(16, true) & MASK64,
    view.getBigUint64(24, true) & MASK64,
  ];
  for (let i = 0; i < SPECK_ROUNDS - 1; i++) {
    const rsX = speckRor8(ls[i]!);
    const add = (rsX + ks[i]!) & MASK64;
    const newX = (BigInt(i) ^ add) & MASK64;
    const lsY = speckRol3(ks[i]!);
    ls.push(newX);
    ks.push((newX ^ lsY) & MASK64);
  }
  return ks;
}

function speckEncryptPadded(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error("SPECK key must be 32 bytes");
  const padded = pkcs7Pad(plaintext, 16);
  const roundKeys = speckKeySchedule(key);
  const out = new Uint8Array(padded.length);
  const inView = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const outView = new DataView(out.buffer);
  for (let offset = 0; offset < padded.length; offset += 16) {
    let y = inView.getBigUint64(offset, true);
    let x = inView.getBigUint64(offset + 8, true);
    for (const k of roundKeys) {
      x = (k ^ ((speckRor8(x) + y) & MASK64)) & MASK64;
      y = (x ^ speckRol3(y)) & MASK64;
    }
    outView.setBigUint64(offset, y, true);
    outView.setBigUint64(offset + 8, x, true);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Argus / Ladon headers

export interface ArgusConfig {
  signKey: Uint8Array;
  aid: string;
  licenseId: string;
  sdkVersion: string;
  sdkVersionInt: number;
  callType: number;
}

/** Public gateway constants used for anonymous device sessions. */
export const APP_SIGN_CONFIG: ArgusConfig = {
  signKey: hexToBytes(
    "ac1adaae95a7af94a5114ab3b3a97dd80050aa0a39314c40528caec95256c28c",
  ),
  aid: "1967",
  licenseId: "1611921764",
  sdkVersion: "v04.04.05-ov-android",
  sdkVersionInt: 134744640,
  callType: 738,
};

const ARGUS_LOW_RAND = new Uint8Array([0xf2, 0x81]);
const ARGUS_HIGH_RAND = new Uint8Array([0x61, 0x6f]);
const ARGUS_XOR_PREFIX = new Uint8Array([0xf2, 0xf7, 0xfc, 0xff, 0xf2, 0xf7, 0xfc, 0xff]);
const ARGUS_HEADER = new Uint8Array([0xa6, 0x6e, 0xad, 0x9f, 0x77, 0x01, 0xd0, 0x0c, 0x18]);

function sm3Prefix6(data: Uint8Array): Uint8Array {
  return sm3(data).slice(0, 6);
}

function decodeStubPrefix(stubHex: string): Uint8Array {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16 && i * 2 + 1 < stubHex.length; i++) {
    bytes[i] = Number.parseInt(stubHex.slice(i * 2, i * 2 + 2), 16) & 0xff;
  }
  return bytes;
}

function argusProtobuf(
  query: string,
  stubHex: string,
  timestamp: number,
  config: ArgusConfig,
  rng: RandomSource,
): Uint8Array {
  const params = new URLSearchParams(query);
  const deviceId = params.get("device_id") ?? "";
  const versionName = params.get("version_name") ?? "";
  const deviceType = params.get("device_type") || "P30";
  const osVersion = params.get("os_version") || "10";
  const bodyHash = sm3Prefix6(stubHex ? decodeStubPrefix(stubHex) : new Uint8Array(16));
  const queryHash = sm3Prefix6(query ? new TextEncoder().encode(query) : new Uint8Array(16));
  const rand = randomUint32(rng) % 0x7fffffff;

  return new ProtoWriter()
    .varint(1, 0x20200929 * 2)
    .varint(2, 2)
    .varint(3, rand)
    .string(4, config.aid)
    .string(5, deviceId)
    .string(6, config.licenseId)
    .string(7, versionName)
    .string(8, config.sdkVersion)
    .varint(9, config.sdkVersionInt)
    .bytesField(10, new Uint8Array(8))
    .varint(11, 0)
    .varint(12, timestamp * 2)
    .bytesField(13, bodyHash)
    .bytesField(14, queryHash)
    .varint(20, config.callType)
    .message(23, (sub) => {
      sub
        .string(1, deviceType)
        .string(2, osVersion)
        .string(3, "googleplay")
        .varint(4, 1342177280);
    })
    .toBytes();
}

export function buildArgusHeader(
  query: string,
  stubHex: string,
  timestamp: number,
  config: ArgusConfig = APP_SIGN_CONFIG,
  rng: RandomSource = defaultRandom,
): string {
  if (config.signKey.length !== 32) throw new Error("Argus sign key must be 32 bytes");
  const protobuf = pkcs7Pad(argusProtobuf(query, stubHex, timestamp, config, rng), 16);

  const keyMaterial = concatBytes(
    config.signKey,
    ARGUS_LOW_RAND,
    ARGUS_HIGH_RAND,
    config.signKey,
  );
  const digest = sm3(keyMaterial);
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const simonKey: [bigint, bigint, bigint, bigint] = [
    view.getBigUint64(0, true),
    view.getBigUint64(8, true),
    view.getBigUint64(16, true),
    view.getBigUint64(24, true),
  ];
  const roundKeys = simonKeyExpansion(simonKey);

  const encrypted = new Uint8Array(protobuf.length);
  const pbView = new DataView(protobuf.buffer, protobuf.byteOffset, protobuf.byteLength);
  const encView = new DataView(encrypted.buffer);
  for (let offset = 0; offset < protobuf.length; offset += 16) {
    const [low, high] = simonEncryptBlock(
      [pbView.getBigUint64(offset, true), pbView.getBigUint64(offset + 8, true)],
      roundKeys,
    );
    encView.setBigUint64(offset, low, true);
    encView.setBigUint64(offset + 8, high, true);
  }

  const data = new Uint8Array(ARGUS_XOR_PREFIX.length + encrypted.length);
  data.set(ARGUS_XOR_PREFIX);
  data.set(encrypted, ARGUS_XOR_PREFIX.length);
  for (let i = ARGUS_XOR_PREFIX.length; i < data.length; i++) {
    data[i]! ^= data[i % 8]!;
  }
  data.reverse();

  const plaintext = concatBytes(ARGUS_HEADER, data, ARGUS_HIGH_RAND);
  const aesKey = md5(config.signKey.subarray(0, 16));
  const aesIv = md5(config.signKey.subarray(16));
  const ciphertext = aesCbcEncrypt(aesKey, aesIv, plaintext);
  return Buffer.from(concatBytes(ARGUS_LOW_RAND, ciphertext)).toString("base64");
}

export function buildLadonHeader(
  timestamp: number,
  config: ArgusConfig = APP_SIGN_CONFIG,
  rng: RandomSource = defaultRandom,
): string {
  const random = rng(4);
  const plaintext = new TextEncoder().encode(`${timestamp}-${config.licenseId}-${config.aid}`);
  const key = new TextEncoder().encode(
    md5(concatBytes(random, new TextEncoder().encode(config.aid))).toString("hex"),
  );
  const encrypted = speckEncryptPadded(key, plaintext);
  return Buffer.from(concatBytes(random, encrypted)).toString("base64");
}

/**
 * Sign headers for a gateway request. `url` must already contain the final
 * query string (including app parameters) because the query is signed.
 */
export function signAppRequest(
  url: string,
  body?: Uint8Array,
  options: { nowMs?: number; rng?: RandomSource; config?: ArgusConfig } = {},
): Record<string, string> {
  const nowMs = options.nowMs ?? Date.now();
  const timestamp = Math.floor(nowMs / 1000);
  const rng = options.rng ?? defaultRandom;
  const config = options.config ?? APP_SIGN_CONFIG;
  const rawQuery = new URL(url).search.replace(/^\?/, "");
  const stub = body && body.length > 0 ? md5Hex(body) : "";
  const headers: Record<string, string> = {
    "x-argus": buildArgusHeader(rawQuery, stub, timestamp, config, rng),
    "x-ladon": buildLadonHeader(timestamp, config, rng),
    "x-khronos": String(timestamp),
    "x-ss-req-ticket": String(nowMs),
  };
  if (body && body.length > 0) headers["x-ss-stub"] = stub;
  return headers;
}

// ---------------------------------------------------------------------------
// TTEncrypt used for anonymous device registration

const TT_FIXED_STRING = Buffer.from(
  "TdTC5rgxYgkOUrPHpnM7pByyRiuCmrWKGWs521cXdST0m69/COjWjSanLjfBqVovHwWlGJKu8pSXMrYqOKrdWA==",
  "base64",
);

export function ttEncrypt(
  data: Uint8Array,
  rng: RandomSource = defaultRandom,
): Uint8Array {
  const random = rng(32);
  const keySeed = sha512(concatBytes(sha512(random), TT_FIXED_STRING));
  const key = keySeed.subarray(0, 16);
  const iv = keySeed.subarray(16, 32);
  const compressed = gzipSync(Buffer.from(data));
  const payload = concatBytes(sha512(compressed), compressed);
  const encrypted = aesCbcEncrypt(key, iv, payload);
  return concatBytes(new Uint8Array([116, 99, 5, 16, 0, 0]), random, encrypted);
}

export const APP_SHARED_KEY = new Uint8Array([
  172, 37, 198, 125, 221, 143, 56, 193, 179, 122, 35, 72, 130, 142, 34, 46,
]);
