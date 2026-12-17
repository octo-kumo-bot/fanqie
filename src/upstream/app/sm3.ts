/**
 * SM3 cryptographic hash (GB/T 32905-2016), 256-bit digest.
 * Implemented here because Bun/OpenSSL does not expose SM3 in node:crypto.
 */
const IV = new Uint32Array([
  0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
  0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
]);

function rotl(value: number, shift: number): number {
  const s = shift & 31;
  return s === 0 ? value >>> 0 : ((value << s) | (value >>> (32 - s))) >>> 0;
}

function p0(x: number): number {
  return (x ^ rotl(x, 9) ^ rotl(x, 17)) >>> 0;
}

function p1(x: number): number {
  return (x ^ rotl(x, 15) ^ rotl(x, 23)) >>> 0;
}

export function sm3(data: Uint8Array): Uint8Array {
  const bitLength = BigInt(data.length) * 8n;
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  for (let i = 0; i < 8; i++) {
    padded[paddedLength - 1 - i] = Number((bitLength >> BigInt(8 * i)) & 0xffn);
  }

  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const v = new Uint32Array(IV);
  const w = new Uint32Array(68);
  const w1 = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 68; i++) {
      const x = w[i - 16]! ^ w[i - 9]! ^ rotl(w[i - 3]!, 15);
      w[i] = (p1(x) ^ rotl(w[i - 13]!, 7) ^ w[i - 6]!) >>> 0;
    }
    for (let i = 0; i < 64; i++) w1[i] = (w[i]! ^ w[i + 4]!) >>> 0;

    let [a, b, c, d, e, f, g, h] = [v[0]!, v[1]!, v[2]!, v[3]!, v[4]!, v[5]!, v[6]!, v[7]!];
    for (let j = 0; j < 64; j++) {
      const t = j < 16 ? 0x79cc4519 : 0x7a879d8a;
      const a12 = rotl(a, 12);
      const ss1 = rotl((a12 + e + rotl(t, j)) >>> 0, 7);
      const ss2 = ss1 ^ a12;
      const ff = j < 16 ? a ^ b ^ c : (a & b) | (a & c) | (b & c);
      const gg = j < 16 ? e ^ f ^ g : (e & f) | (~e & g);
      const tt1 = (ff + d + ss2 + w1[j]!) >>> 0;
      const tt2 = (gg + h + ss1 + w[j]!) >>> 0;
      d = c;
      c = rotl(b, 9);
      b = a;
      a = tt1;
      h = g;
      g = rotl(f, 19);
      f = e;
      e = p0(tt2);
    }
    v[0] = (v[0]! ^ a) >>> 0;
    v[1] = (v[1]! ^ b) >>> 0;
    v[2] = (v[2]! ^ c) >>> 0;
    v[3] = (v[3]! ^ d) >>> 0;
    v[4] = (v[4]! ^ e) >>> 0;
    v[5] = (v[5]! ^ f) >>> 0;
    v[6] = (v[6]! ^ g) >>> 0;
    v[7] = (v[7]! ^ h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, v[i]!, false);
  return out;
}
