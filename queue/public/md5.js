// Streaming MD5 for the browser (WebCrypto has none). The queue verifies every upload against
// the size and MD5 the client declared, so the page hashes a file in slices before sending it.
const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = new Uint32Array(64);
for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);

export function md5Stream() {
  let a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
  const buf = new Uint8Array(64);
  const view = new DataView(buf.buffer);
  let fill = 0;
  let total = 0;

  function block(dv, off) {
    let A = a, B = b, C = c, D = d;
    for (let i = 0; i < 64; i++) {
      let f, g;
      const r = i >> 4;
      if (r === 0) { f = (B & C) | (~B & D); g = i; }
      else if (r === 1) { f = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (r === 2) { f = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { f = C ^ (B | ~D); g = (7 * i) & 15; }
      const x = (A + f + K[i] + dv.getUint32(off + g * 4, true)) | 0;
      const s = S[r * 4 + (i & 3)];
      A = D; D = C; C = B;
      B = (B + ((x << s) | (x >>> (32 - s)))) | 0;
    }
    a = (a + A) | 0; b = (b + B) | 0; c = (c + C) | 0; d = (d + D) | 0;
  }

  return {
    update(bytes) {
      total += bytes.byteLength;
      let i = 0;
      if (fill) {
        const n = Math.min(64 - fill, bytes.byteLength);
        buf.set(bytes.subarray(0, n), fill);
        fill += n; i = n;
        if (fill < 64) return;
        block(view, 0); fill = 0;
      }
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (; i + 64 <= bytes.byteLength; i += 64) block(dv, i);
      if (i < bytes.byteLength) { buf.set(bytes.subarray(i), 0); fill = bytes.byteLength - i; }
    },
    hex() {
      const bits = total * 8;
      const pad = new Uint8Array((fill < 56 ? 56 - fill : 120 - fill) + 8);
      pad[0] = 0x80;
      const pv = new DataView(pad.buffer);
      pv.setUint32(pad.length - 8, bits >>> 0, true);
      pv.setUint32(pad.length - 4, Math.floor(bits / 4294967296), true);
      this.update(pad);
      const out = new DataView(new ArrayBuffer(16));
      [a, b, c, d].forEach((v, i) => out.setUint32(i * 4, v, true));
      return [...new Uint8Array(out.buffer)].map((x) => x.toString(16).padStart(2, '0')).join('');
    },
  };
}

/** MD5 of a File or Blob, read in 4 MiB slices; onProgress gets a 0..1 fraction. */
export async function md5File(file, onProgress) {
  const h = md5Stream();
  const step = 4 * 1024 * 1024;
  for (let off = 0; off < file.size; off += step) {
    h.update(new Uint8Array(await file.slice(off, off + step).arrayBuffer()));
    onProgress?.(Math.min(1, (off + step) / file.size));
  }
  return h.hex();
}
