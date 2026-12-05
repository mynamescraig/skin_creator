// Minimal PNG decoder/encoder that never touches a <canvas>.
//
// Reading pixels back from a canvas (getImageData, toBlob) is something privacy browsers
// such as Brave deliberately disturb ("farbling": tiny random colour nudges) to stop
// fingerprinting. The creator matches exact colours (the shadower blues, #ff0000 for eye
// whites), so a nudged pixel stops matching: shadow-map blue shows on the skin, and the
// downloaded PNG comes out slightly off. Decoding and encoding the PNG bytes ourselves
// keeps every pixel exact. Uses the browser's built-in zlib (Compression/Decompression
// Streams); callers fall back to the canvas if these return null.

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];

async function zlib(bytes, inflate) {
  const stream = new Blob([bytes]).stream()
    .pipeThrough(inflate ? new DecompressionStream("deflate") : new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// -> { w, h, data: Uint8ClampedArray RGBA } or null if this PNG kind isn't handled.
export async function decodePNG(buffer) {
  if (typeof DecompressionStream === "undefined") return null;
  const b = new Uint8Array(buffer);
  if (b.length < 33 || SIG.some((v, i) => b[i] !== v)) return null;
  const dv = new DataView(buffer instanceof ArrayBuffer ? buffer : b.buffer);
  let w = 0, h = 0, depth = 0, type = 0, interlace = 0, plte = null, trns = null;
  const idat = [], text = {};
  for (let p = 8; p + 8 <= b.length;) {
    const len = dv.getUint32(p), name = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    const body = b.subarray(p + 8, p + 8 + len);
    if (name === "IHDR") { w = dv.getUint32(p + 8); h = dv.getUint32(p + 12); depth = b[p + 16]; type = b[p + 17]; interlace = b[p + 20]; }
    else if (name === "PLTE") plte = body;
    else if (name === "tRNS") trns = body;
    else if (name === "IDAT") idat.push(body);
    else if (name === "tEXt") {                 // keyword \0 text (Latin-1; we store ASCII JSON)
      const z = body.indexOf(0);
      if (z > 0) text[String.fromCharCode(...body.subarray(0, z))] = new TextDecoder("latin1").decode(body.subarray(z + 1));
    }
    else if (name === "IEND") break;
    p += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!w || !h || depth !== 8 || interlace || !channels || (type === 3 && !plte)) return null;

  const joined = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let off = 0; for (const c of idat) { joined.set(c, off); off += c.length; }
  const raw = await zlib(joined, true);

  // Undo the per-row filters.
  const bpp = channels, stride = w * bpp;
  if (raw.length < h * (stride + 1)) return null;
  const px = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride, prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[row + x - bpp] : 0, up = y ? px[prev + x] : 0, c = x >= bpp && y ? px[prev + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += up;
      else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) { const pa = Math.abs(up - c), pb = Math.abs(a - c), pc = Math.abs(a + up - 2 * c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      else if (f !== 0) return null;
      px[row + x] = v & 255;
    }
  }

  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, o = 0; i < w * h; i++, o += 4) {
    const s = i * bpp;
    if (type === 6) { data[o] = px[s]; data[o + 1] = px[s + 1]; data[o + 2] = px[s + 2]; data[o + 3] = px[s + 3]; }
    else if (type === 2) {
      data[o] = px[s]; data[o + 1] = px[s + 1]; data[o + 2] = px[s + 2];
      data[o + 3] = trns && trns.length >= 6 && px[s] === trns[1] && px[s + 1] === trns[3] && px[s + 2] === trns[5] ? 0 : 255;
    } else if (type === 3) {
      const k = px[s]; data[o] = plte[k * 3]; data[o + 1] = plte[k * 3 + 1]; data[o + 2] = plte[k * 3 + 2];
      data[o + 3] = trns && k < trns.length ? trns[k] : 255;
    } else if (type === 0) {
      data[o] = data[o + 1] = data[o + 2] = px[s];
      data[o + 3] = trns && trns.length >= 2 && px[s] === trns[1] ? 0 : 255;
    } else { data[o] = data[o + 1] = data[o + 2] = px[s]; data[o + 3] = px[s + 1]; }
  }
  return { w, h, data, text };
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (const v of bytes) c = CRC[(c ^ v) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// RGBA pixels -> PNG Blob (8-bit RGBA, no filtering), or null if unsupported. text: optional
// { keyword: string } stored as tEXt chunks (ASCII only), e.g. the recipe of a skin.
export async function encodePNG(w, h, rgba, text = {}) {
  if (typeof CompressionStream === "undefined") return null;
  const stride = w * 4, raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const chunk = (name, body) => {
    const out = new Uint8Array(12 + body.length), dv = new DataView(out.buffer);
    dv.setUint32(0, body.length);
    for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
    out.set(body, 8);
    dv.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
    return out;
  };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h); ihdr[8] = 8; ihdr[9] = 6;
  const texts = Object.entries(text).map(([k, v]) =>
    chunk("tEXt", new Uint8Array([...k, "\0", ...v].join("").split("").map((c) => c.charCodeAt(0) & 255))));
  return new Blob([new Uint8Array(SIG), chunk("IHDR", ihdr), ...texts, chunk("IDAT", await zlib(raw, false)), chunk("IEND", new Uint8Array())],
    { type: "image/png" });
}
