// Pure pixel logic: no DOM. Works in the browser and in Node (for tests).
// All images are RGBA Uint8ClampedArrays, 64x64 unless stated.

export const SKIN_W = 64;
export const SKIN_H = 64;

// The 8 grey levels artists draw with, darkest -> lightest.
// Palette pixel 0 replaces tone 0, pixel 1 replaces tone 1, and so on.
export const DEFAULT_TONES = [87, 111, 135, 159, 183, 207, 231, 255];

// 256-entry lookup: grey value -> nearest tone index.
export function buildToneLookup(tones = DEFAULT_TONES) {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < tones.length; i++) {
      const d = Math.abs(tones[i] - v);
      if (d < bestDist) { bestDist = d; best = i; }
    }
    lut[v] = best;
  }
  return lut;
}

export function isGrey(r, g, b, tolerance = 2) {
  return Math.abs(r - g) <= tolerance && Math.abs(g - b) <= tolerance && Math.abs(r - b) <= tolerance;
}

// Read a palette image: the first N non-transparent pixels, left->right, top->bottom.
export function readPalette(rgba, width, height, count = 8) {
  const colors = [];
  for (let i = 0; i < width * height && colors.length < count; i++) {
    const o = i * 4;
    if (rgba[o + 3] === 0) continue;
    colors.push([rgba[o], rgba[o + 1], rgba[o + 2]]);
  }
  return colors;
}

// Exact colours that always become another colour, regardless of palette.
// Keys/values are "#rrggbb". Overridable via config.json "fixedColors".
export const DEFAULT_FIXED_COLORS = { "#ff0000": "#ffffff" };

const hexToRgb = (h) => {
  const v = parseInt(h.replace("#", ""), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};

// { "#ff0000": "#ffffff" } -> Map(0xff0000 => [255, 255, 255])
export function buildFixedColors(obj = DEFAULT_FIXED_COLORS) {
  const map = new Map();
  for (const [from, to] of Object.entries(obj || {})) {
    map.set(parseInt(from.replace("#", ""), 16), hexToRgb(to));
  }
  return map;
}

// Grey palette = the tones themselves (used when a part has no palette).
export function greyPalette(tones = DEFAULT_TONES) {
  return tones.map((t) => [t, t, t]);
}

// Swap each grey pixel for its palette colour. Fixed colours (e.g. #ff0000)
// become their mapped colour. Any other coloured pixel is left untouched, so
// artists can bake in fixed details.
// key: { slots: Map(packed rgb -> slot), colors: [[r,g,b], ...] } — pixels drawn in a
// key colour take that slot of key.colors instead (e.g. shadower blues -> skin tone).
export function buildKey(keyColors) {
  const slots = new Map();
  keyColors.forEach(([r, g, b], i) => slots.set((r << 16) | (g << 8) | b, i));
  return slots;
}

// Split a part into [pixels in key colours, everything else].
export function splitByKey(src, slots) {
  const keyed = new Uint8ClampedArray(src.length);
  const rest = new Uint8ClampedArray(src);
  for (let o = 0; o < src.length; o += 4) {
    if (src[o + 3] && slots.has((src[o] << 16) | (src[o + 1] << 8) | src[o + 2])) {
      for (let c = 0; c < 4; c++) { keyed[o + c] = src[o + c]; rest[o + c] = 0; }
    }
  }
  return [keyed, rest];
}

// shift moves every grey up (+, lighter) or down (-, darker) that many palette slots.
// regions (optional): { map, palettes } swaps in a different palette per body area, so
// something following the skin tone takes the tone of the part it sits on (see
// skinRegionMap). key.regions does the same for shadower colours.
export function recolor(src, palette, lut, fixed = null, shift = 0, key = null, regions = null) {
  const out = new Uint8ClampedArray(src.length);
  for (let o = 0; o < src.length; o += 4) {
    const r = src[o], g = src[o + 1], b = src[o + 2], a = src[o + 3];
    if (a === 0) continue;
    const packed = (r << 16) | (g << 8) | b;
    const mapped = fixed && fixed.get(packed);
    const keyColors = key && (key.regions?.palettes[key.regions.map[o >> 2]] ?? key.colors);
    const keySlot = keyColors && keyColors.length ? key.slots.get(packed) : undefined;
    if (mapped) {
      out[o] = mapped[0]; out[o + 1] = mapped[1]; out[o + 2] = mapped[2];
    } else if (keySlot !== undefined) {
      const c = keyColors[Math.min(keySlot, keyColors.length - 1)];
      out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2];
    } else if (isGrey(r, g, b) && (regions?.palettes[regions.map[o >> 2]] ?? palette).length) {
      const pal = regions?.palettes[regions.map[o >> 2]] ?? palette;
      const slot = lut[Math.round((r + g + b) / 3)] + shift;
      const c = pal[Math.max(0, Math.min(slot, pal.length - 1))];
      out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2];
    } else {
      out[o] = r; out[o + 1] = g; out[o + 2] = b;
    }
    out[o + 3] = a;
  }
  return out;
}

// Palette slots (0 = darkest) a part's grey pixels use, sorted. Fixed colours are skipped.
export function usedSlots(src, lut, fixed = null) {
  const seen = new Set();
  for (let o = 0; o < src.length; o += 4) {
    const r = src[o], g = src[o + 1], b = src[o + 2];
    if (src[o + 3] === 0 || !isGrey(r, g, b)) continue;
    if (fixed && fixed.get((r << 16) | (g << 8) | b)) continue;
    seen.add(lut[Math.round((r + g + b) / 3)]);
  }
  return [...seen].sort((a, b) => a - b);
}

// How far a part may be shaded so at least two distinct tones always remain:
// lighter stops when its darkest tone reaches the second-lightest slot, darker
// stops when its lightest tone reaches the second-darkest slot.
export function shadeRange(slots, slotCount) {
  const last = slotCount - 1;
  if (!slots.length) return { min: 0, max: 0 };
  const lo = slots[0], hi = slots[slots.length - 1];
  if (lo === hi) return { min: -lo, max: last - lo };   // one tone: any shade is fine
  return { min: 1 - hi, max: last - 1 - lo };
}

// Front of the head and of the hat layer: [x, y, w, h].
export const FACE_RECTS = [[8, 8, 8, 8], [40, 8, 8, 8]];
// The torso's four sides, base and outer layer (for parts that move up and down it: belts)
export const TORSO_RECTS = [
  [16, 20, 4, 12], [20, 20, 8, 12], [28, 20, 4, 12], [32, 20, 8, 12],
  [16, 36, 4, 12], [20, 36, 8, 12], [28, 36, 4, 12], [32, 36, 8, 12],
];
// The rects a category's "position" moves within ("area" in config.json; the face by default)
export const POSITION_AREAS = { face: FACE_RECTS, torso: TORSO_RECTS };

// Move pixels inside each rect by dy rows (+ = down). Pixels pushed past the rect's
// edge are dropped; everything outside the rects stays where it is.
export function shiftWithinRects(src, dy, rects = FACE_RECTS) {
  if (!dy) return src;
  const out = new Uint8ClampedArray(src);
  for (const [rx, ry, rw, rh] of rects) {
    for (let y = ry; y < ry + rh; y++) {
      for (let x = rx; x < rx + rw; x++) out.fill(0, (y * SKIN_W + x) * 4, (y * SKIN_W + x) * 4 + 4);
    }
    for (let y = ry; y < ry + rh; y++) {
      const ty = y + dy;
      if (ty < ry || ty >= ry + rh) continue;
      for (let x = rx; x < rx + rw; x++) {
        const s = (y * SKIN_W + x) * 4, d = (ty * SKIN_W + x) * 4;
        for (let c = 0; c < 4; c++) out[d + c] = src[s + c];
      }
    }
  }
  return out;
}

// Split a part down the middle of each face rect: [viewer's left half = the character's
// right eye, viewer's right half = the character's left eye]. Pixels outside the rects
// stay with the first half.
export function splitFaceHalves(src, rects = FACE_RECTS) {
  const first = new Uint8ClampedArray(src);
  const second = new Uint8ClampedArray(src.length);
  for (const [rx, ry, rw, rh] of rects) {
    const mid = rx + rw / 2;
    for (let y = ry; y < ry + rh; y++) {
      for (let x = mid; x < rx + rw; x++) {
        const o = (y * SKIN_W + x) * 4;
        for (let c = 0; c < 4; c++) { second[o + c] = src[o + c]; first[o + c] = 0; }
      }
    }
  }
  return [first, second];
}

// ---- Mirroring a whole skin left <-> right (as if seen in a mirror) ----
// Each body part is a box (u, v = texture origin; w, h, d = width, height, depth).
// Mirroring flips every face horizontally and swaps the left and right side faces;
// paired limbs (right arm <-> left arm, right leg <-> left leg) swap boxes as well.
function copyFace(src, out, sx, sy, dx, dy, w, h) {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = ((sy + y) * SKIN_W + (sx + w - 1 - x)) * 4;   // read flipped
      const d = ((dy + y) * SKIN_W + (dx + x)) * 4;
      out[d] = src[s]; out[d + 1] = src[s + 1]; out[d + 2] = src[s + 2]; out[d + 3] = src[s + 3];
    }
  }
}

function mirrorBox(src, out, [su, sv], [du, dv], w, h, d) {
  copyFace(src, out, su + d, sv, du + d, dv, w, d);                 // top
  copyFace(src, out, su + d + w, sv, du + d + w, dv, w, d);         // bottom
  copyFace(src, out, su, sv + d, du + d + w, dv + d, d, h);         // right side -> left side
  copyFace(src, out, su + d + w, sv + d, du, dv + d, d, h);         // left side -> right side
  copyFace(src, out, su + d, sv + d, du + d, dv + d, w, h);         // front
  copyFace(src, out, su + 2 * d + w, sv + d, du + 2 * d + w, dv + d, w, h); // back
}

export function mirrorSkin(src, slim = false) {
  const out = new Uint8ClampedArray(src.length);
  const aw = slim ? 3 : 4;
  // centred boxes mirror onto themselves
  mirrorBox(src, out, [0, 0], [0, 0], 8, 8, 8);       // head
  mirrorBox(src, out, [32, 0], [32, 0], 8, 8, 8);     // hat layer
  mirrorBox(src, out, [16, 16], [16, 16], 8, 12, 4);  // body
  mirrorBox(src, out, [16, 32], [16, 32], 8, 12, 4);  // jacket layer
  // paired limbs swap sides: [right, left] for base and overlay layers
  const pairs = [
    [[40, 16], [32, 48], aw], [[40, 32], [48, 48], aw],   // arms, sleeves
    [[0, 16], [16, 48], 4], [[0, 32], [0, 48], 4],        // legs, trouser layer
  ];
  for (const [a, b, w] of pairs) {
    mirrorBox(src, out, a, b, w, 12, 4);
    mirrorBox(src, out, b, a, w, 12, 4);
  }
  return out;
}

// Texture areas of each limb (base + outer layer): [x, y, w, h].
export const LIMB_RECTS = {
  arms: { right: [[40, 16, 16, 16], [40, 32, 16, 16]], left: [[32, 48, 16, 16], [48, 48, 16, 16]] },
  legs: { right: [[0, 16, 16, 16], [0, 32, 16, 16]], left: [[16, 48, 16, 16], [0, 48, 16, 16]] },
};

// Which limbs a part covers on one side only: { arms: "right"|"left", legs: ... }.
// A kind is left out when the part touches both sides of it, or neither.
export function oneSidedLimbs(src) {
  const has = (rects) => rects.some(([rx, ry, rw, rh]) => {
    for (let y = ry; y < ry + rh; y++) for (let x = rx; x < rx + rw; x++) if (src[(y * SKIN_W + x) * 4 + 3]) return true;
    return false;
  });
  const out = {};
  for (const kind of ["arms", "legs"]) {
    const r = has(LIMB_RECTS[kind].right), l = has(LIMB_RECTS[kind].left);
    if (r !== l) out[kind] = r ? "right" : "left";
  }
  return out;
}

// Move ("swap") or copy ("copy") a one-sided arm/leg piece onto the other side, mirrored
// so it sits the same way round (a bracelet's clasp stays on the outside). Everything
// else in the part is left alone.
// For "copy", otherSrc (default: src) supplies the copy, so the two sides can sit at
// different heights.
export function moveLimbSide(src, mode, slim = false, otherSrc = src) {
  const sides = oneSidedLimbs(src);
  if (!Object.keys(sides).length) return src;
  const mirrored = mirrorSkin(mode === "copy" ? otherSrc : src, slim);
  const out = new Uint8ClampedArray(src);
  for (const [kind, side] of Object.entries(sides)) {
    const other = side === "right" ? "left" : "right";
    const rects = mode === "swap" ? [...LIMB_RECTS[kind].right, ...LIMB_RECTS[kind].left] : LIMB_RECTS[kind][other];
    for (const [rx, ry, rw, rh] of rects) {
      for (let y = ry; y < ry + rh; y++) for (let x = rx; x < rx + rw; x++) {
        const o = (y * SKIN_W + x) * 4;
        for (let c = 0; c < 4; c++) out[o + c] = mirrored[o + c];
      }
    }
  }
  return out;
}

// Arm/leg accessories (bangles, anklets) can slide up and down the limb. A limb's
// 4 side faces fill rows 4-15 of its 16x16 texture area; rows 0-3 hold its top and
// bottom faces (x 4-7 and 8-11, or 4-6 and 7-9 on slim arms).
const LIMB_AREAS = [
  [40, 16, "arm"], [40, 32, "arm"], [32, 48, "arm"], [48, 48, "arm"],   // arms + sleeves
  [0, 16, "leg"], [0, 32, "leg"], [16, 48, "leg"], [0, 48, "leg"],      // legs + trouser layer
];
function limbRows(src) {
  let lo = 99, hi = -1;
  for (const [ox, oy] of LIMB_AREAS) {
    for (let r = 4; r < 16; r++) for (let x = 0; x < 16; x++) {
      if (src[((oy + r) * SKIN_W + ox + x) * 4 + 3]) { lo = Math.min(lo, r); hi = Math.max(hi, r); }
    }
  }
  return hi < 0 ? null : { lo, hi };
}
// How far the part's arm/leg pixels can move: { min, max } in pixels (negative = up),
// or null if it has none.
export function limbShiftRange(src) {
  const rows = limbRows(src);
  return rows ? { min: 4 - rows.lo, max: 15 - rows.hi } : null;
}
// Move the part's arm/leg pixels dy rows (negative = up). The end caps (the top or
// bottom face) only stay while the piece still touches that end of the limb.
export function shiftLimbs(src, dy, slim = false) {
  const rows = dy && limbRows(src);
  if (!rows) return src;
  dy = Math.max(4 - rows.lo, Math.min(15 - rows.hi, dy));
  if (!dy) return src;
  const out = new Uint8ClampedArray(src);
  const at = (x, y) => (y * SKIN_W + x) * 4;
  for (const [ox, oy, kind] of LIMB_AREAS) {
    for (let r = 4; r < 16; r++) for (let x = 0; x < 16; x++) out.fill(0, at(ox + x, oy + r), at(ox + x, oy + r) + 4);
    for (let r = 4; r < 16; r++) for (let x = 0; x < 16; x++) {
      const s = at(ox + x, oy + r), d = at(ox + x, oy + r + dy);
      for (let c = 0; c < 4; c++) out[d + c] = src[s + c];
    }
    const w = kind === "arm" && slim ? 3 : 4;
    const clearCap = (x0) => { for (let r = 0; r < 4; r++) for (let x = x0; x < x0 + w; x++) out.fill(0, at(ox + x, oy + r), at(ox + x, oy + r) + 4); };
    if (rows.lo + dy > 4) clearCap(4);         // no longer at the top: drop the top face
    if (rows.hi + dy < 15) clearCap(4 + w);    // no longer at the bottom: drop the bottom face
  }
  return out;
}

// Which body area each texture pixel belongs to (base and outer layer alike):
// 0 none, 1 head, 2 torso, 3 right arm, 4 left arm, 5 right leg, 6 left leg.
export const SKIN_REGIONS = ["", "head", "torso", "rightArm", "leftArm", "rightLeg", "leftLeg"];
export const skinRegionMap = (() => {
  const map = new Uint8Array(SKIN_W * SKIN_H);
  const mark = (id, rects) => {
    for (const [rx, ry, rw, rh] of rects) for (let y = ry; y < ry + rh; y++) for (let x = rx; x < rx + rw; x++) map[y * SKIN_W + x] = id;
  };
  mark(1, [[0, 0, 32, 16], [32, 0, 32, 16]]);
  mark(2, [[16, 16, 24, 16], [16, 32, 24, 16]]);
  mark(3, LIMB_RECTS.arms.right); mark(4, LIMB_RECTS.arms.left);
  mark(5, LIMB_RECTS.legs.right); mark(6, LIMB_RECTS.legs.left);
  return map;
})();

// ---------- sliding a part up/down its body part (markings) ----------
// Each body part's four side faces form one horizontal band; its top and bottom faces are
// "caps". A part slides along the bands (same dy everywhere, kept inside every band it
// touches) and its cap pixels drop away once it no longer touches that end.
function bodyBands(slim) {
  const aw = slim ? 3 : 4;
  const limb = (ox, oy, w) => ({ band: [ox, oy + 4, 16, 12], top: [ox + 4, oy, w, 4], bottom: [ox + 4 + w, oy, w, 4] });
  return [
    { band: [0, 8, 32, 8], top: [8, 0, 8, 8], bottom: [16, 0, 8, 8] },          // head
    { band: [32, 8, 32, 8], top: [40, 0, 8, 8], bottom: [48, 0, 8, 8] },        // hat layer
    { band: [16, 20, 24, 12], top: [20, 16, 8, 4], bottom: [28, 16, 8, 4] },    // torso
    { band: [16, 36, 24, 12], top: [20, 32, 8, 4], bottom: [28, 32, 8, 4] },    // jacket layer
    limb(40, 16, aw), limb(40, 32, aw), limb(32, 48, aw), limb(48, 48, aw),     // arms, sleeves
    limb(0, 16, 4), limb(0, 32, 4), limb(16, 48, 4), limb(0, 48, 4),            // legs, trousers
  ];
}
const anyIn = (src, [x0, y0, w, h]) => {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (src[(y * SKIN_W + x) * 4 + 3]) return true;
  return false;
};
function bandRows(src, [x0, y0, w, h]) {
  let lo = 99, hi = -1;
  for (let r = 0; r < h; r++) for (let x = x0; x < x0 + w; x++) {
    if (src[((y0 + r) * SKIN_W + x) * 4 + 3]) { lo = Math.min(lo, r); hi = Math.max(hi, r); }
  }
  return hi < 0 ? null : { lo, hi };
}
// { min, max } rows the part can move (negative = up), or null if it can't move at all.
export function bandShiftRange(src, slim = false) {
  let min = -99, max = 99, any = false;
  for (const b of bodyBands(slim)) {
    const rows = bandRows(src, b.band);
    if (!rows) continue;
    any = true;
    min = Math.max(min, -rows.lo); max = Math.min(max, b.band[3] - 1 - rows.hi);
  }
  return any && min < max ? { min, max } : null;
}
export function shiftAlongBands(src, dy, slim = false) {
  if (!dy) return src;
  const range = bandShiftRange(src, slim);
  if (!range) return src;
  dy = Math.max(range.min, Math.min(range.max, dy));
  if (!dy) return src;
  const out = new Uint8ClampedArray(src);
  const at = (x, y) => (y * SKIN_W + x) * 4;
  const clear = ([x0, y0, w, h]) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) out.fill(0, at(x, y), at(x, y) + 4); };
  for (const b of bodyBands(slim)) {
    const rows = bandRows(src, b.band);
    if (!rows) continue;
    const [x0, y0, w, h] = b.band;
    clear(b.band);
    for (let r = 0; r < h; r++) for (let x = x0; x < x0 + w; x++) {
      const t = r + dy;
      if (t < 0 || t >= h) continue;
      const s = at(x, y0 + r), d = at(x, y0 + t);
      for (let c = 0; c < 4; c++) out[d + c] = src[s + c];
    }
    if (rows.lo + dy > 0 && anyIn(src, b.top)) clear(b.top);              // left the top edge
    if (rows.hi + dy < h - 1 && anyIn(src, b.bottom)) clear(b.bottom);     // left the bottom edge
  }
  return out;
}

// Split a part into [right limb + everything else, left limb] for "arms" or "legs".
export function splitLimbs(src, kind) {
  const first = new Uint8ClampedArray(src);
  const second = new Uint8ClampedArray(src.length);
  for (const [rx, ry, rw, rh] of LIMB_RECTS[kind].left) {
    for (let y = ry; y < ry + rh; y++) {
      for (let x = rx; x < rx + rw; x++) {
        const o = (y * SKIN_W + x) * 4;
        for (let c = 0; c < 4; c++) { second[o + c] = src[o + c]; first[o + c] = 0; }
      }
    }
  }
  return [first, second];
}

// Standard "source over" alpha compositing of src onto dst (in place).
export function compositeOver(dst, src) {
  for (let o = 0; o < dst.length; o += 4) {
    const sa = src[o + 3];
    if (sa === 0) continue;
    if (sa === 255) {
      dst[o] = src[o]; dst[o + 1] = src[o + 1]; dst[o + 2] = src[o + 2]; dst[o + 3] = 255;
      continue;
    }
    const as = sa / 255;
    const ad = dst[o + 3] / 255;
    const ao = as + ad * (1 - as);
    for (let c = 0; c < 3; c++) {
      dst[o + c] = Math.round((src[o + c] * as + dst[o + c] * ad * (1 - as)) / ao);
    }
    dst[o + 3] = Math.round(ao * 255);
  }
  return dst;
}

// Layers: [{ pixels, palette }] in draw order (bottom first). Returns the final skin.
// A layer marked shadowFromBelow (belts) colours its shadower pixels from whatever is
// drawn under them: that layer's palette, at the shadow's tone step plus that layer's
// shade, so a belt's shadow is a darker copy of the shirt beneath. Where nothing is
// under it, it takes the skin tone like any other shadow.
export function composeSkin(layers, lut, fixed = null, key = null) {
  const out = new Uint8ClampedArray(SKIN_W * SKIN_H * 4);
  const owner = new Array(SKIN_W * SKIN_H).fill(null);   // per pixel: { palette, shade } on top
  for (const layer of layers) {
    let px = recolor(layer.pixels, layer.palette, lut, layer.fixed || fixed, layer.shade || 0, key, layer.regions);
    if (layer.shadowFromBelow && key) px = shadowFromBelow(layer.pixels, px, owner, key);
    if (layer.onTop) clearOverlayAbove(out, px, owner);
    compositeOver(out, px);
    for (let i = 0, o = 0; i < owner.length; i++, o += 4) {
      if (!px[o + 3]) continue;
      const pal = layer.regions?.palettes[layer.regions.map[i]] ?? layer.palette;
      const keyed = key && key.slots.has((layer.pixels[o] << 16) | (layer.pixels[o + 1] << 8) | layer.pixels[o + 2]);
      owner[i] = keyed && !layer.shadowFromBelow ? { palette: key.colors, shade: 0 } : { palette: pal, shade: layer.shade || 0 };
    }
  }
  return out;
}

// "Inflate chest": the top of the torso's front (and the edges of its top and sides around it)
// copied from the base layer out to the same spots on the outer layer, so the chest stands
// out from the body by the outer layer's thickness. Outer-layer pixels (an open jacket...)
// already there are kept. Positions on the outer layer (the base layer is 16 rows up).
const CHEST_OUTER = (() => {
  const pts = [];
  for (let x = 20; x <= 27; x++) for (let y = 35; y <= 39; y++) pts.push([x, y]);   // front, and the top's front row
  for (const x of [20, 27]) for (const y of [33, 34]) pts.push([x, y]);            // the top's corners
  for (const [x, y] of [[17, 36], [18, 36], [19, 36], [19, 37], [19, 38], [19, 39], [17, 39], [18, 39],   // right side
    [28, 36], [28, 37], [28, 38], [28, 39], [29, 36], [29, 39], [30, 36], [30, 39]]) pts.push([x, y]);  // left side
  return pts;
})();

export function inflateChest(skin) {
  for (const [x, y] of CHEST_OUTER) {
    const o = (y * SKIN_W + x) * 4, b = ((y - 16) * SKIN_W + x) * 4;
    if (skin[o + 3] || !skin[b + 3]) continue;
    skin[o] = skin[b]; skin[o + 1] = skin[b + 1]; skin[o + 2] = skin[b + 2]; skin[o + 3] = skin[b + 3];
  }
  return skin;
}

// Base-layer pixel under each outer-layer pixel (or -1), so an outer-layer shadow can
// take its colour from the base layer when nothing else is drawn at its own spot.
let BASE_UNDER = null;
function baseUnder() {
  if (BASE_UNDER) return BASE_UNDER;
  BASE_UNDER = new Int32Array(SKIN_W * SKIN_H).fill(-1);
  for (const [x0, y0, w, h, dx, dy] of OVERLAY_OF) {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) BASE_UNDER[(y + dy) * SKIN_W + x + dx] = y * SKIN_W + x;
  }
  return BASE_UNDER;
}

function shadowFromBelow(src, px, owner, key) {
  for (let i = 0, o = 0; i < owner.length; i++, o += 4) {
    if (!src[o + 3]) continue;
    const slot = key.slots.get((src[o] << 16) | (src[o + 1] << 8) | src[o + 2]);
    if (slot === undefined) continue;
    const under = baseUnder()[i];
    const below = owner[i] || (under >= 0 ? owner[under] : null);
    if (!below || !below.palette?.length) continue;   // nothing under it: skin tone (as drawn)
    const pal = below.palette;
    const c = pal[Math.max(0, Math.min(pal.length - 1, slot + below.shade))];
    px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2];
  }
  return px;
}

// Each base-layer region and the outer (second) layer that sits over it: [x, y, w, h, dx, dy].
const OVERLAY_OF = [
  [0, 0, 32, 16, 32, 0],     // head -> hat
  [16, 16, 24, 16, 0, 16],   // body -> jacket
  [40, 16, 16, 16, 0, 16],   // right arm -> right sleeve
  [0, 16, 16, 16, 0, 16],    // right leg -> right trouser
  [32, 48, 16, 16, 16, 0],   // left arm -> left sleeve
  [16, 48, 16, 16, -16, 0],  // left leg -> left trouser
];
// Outer-layer pixels (as indices) sitting over this part's base-layer pixels: what an
// "on top" part clears.
export function overlayAboveIndices(px) {
  const out = [];
  for (const [x0, y0, w, h, dx, dy] of OVERLAY_OF) {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
      if (px[(y * SKIN_W + x) * 4 + 3]) out.push((y + dy) * SKIN_W + x + dx);
    }
  }
  return out;
}
// The outer layer always renders above the base layer in Minecraft, whatever order it
// was drawn in. For "on top" parts (accessories), clear the outer-layer pixels that sit
// over the part's base-layer pixels, so nothing drawn earlier can cover it.
function clearOverlayAbove(out, px, owner = null) {
  for (const [x0, y0, w, h, dx, dy] of OVERLAY_OF) {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
      if (!px[(y * SKIN_W + x) * 4 + 3]) continue;
      const o = ((y + dy) * SKIN_W + x + dx) * 4;
      out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
      if (owner) owner[o >> 2] = null;
    }
  }
}

// ---- Flat front view (16x32) used for part thumbnails ----

export const FRONT_W = 16;
export const FRONT_H = 32;

function frontRegions(slim) {
  const aw = slim ? 3 : 4;
  // [srcX, srcY, w, h, dstX, dstY]
  return [
    [8, 8, 8, 8, 4, 0],     // head
    [20, 20, 8, 12, 4, 8],  // body
    [44, 20, aw, 12, 4 - aw, 8],  // right arm (viewer's left)
    [36, 52, aw, 12, 12, 8],      // left arm
    [4, 20, 4, 12, 4, 20],  // right leg
    [20, 52, 4, 12, 8, 20], // left leg
    // overlay (second) layer
    [40, 8, 8, 8, 4, 0],
    [20, 36, 8, 12, 4, 8],
    [44, 36, aw, 12, 4 - aw, 8],
    [52, 52, aw, 12, 12, 8],
    [4, 36, 4, 12, 4, 20],
    [4, 52, 4, 12, 8, 20],
  ];
}

export function frontView(skin, slim = false) {
  const out = new Uint8ClampedArray(FRONT_W * FRONT_H * 4);
  const tmp = new Uint8ClampedArray(out.length);
  for (const [sx, sy, w, h, dx, dy] of frontRegions(slim)) {
    tmp.fill(0);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = ((sy + y) * SKIN_W + (sx + x)) * 4;
        const d = ((dy + y) * FRONT_W + (dx + x)) * 4;
        tmp[d] = skin[s]; tmp[d + 1] = skin[s + 1]; tmp[d + 2] = skin[s + 2]; tmp[d + 3] = skin[s + 3];
      }
    }
    compositeOver(out, tmp);
  }
  return out;
}

// ---- Flat views from the other sides (same size as the front view, 16x32), for thumbnails
// of parts that sit where the front can't show them (ears on the side of the head,
// accessories on the back...). Box layout of each body part: [x, y, w, h, d] in the skin,
// and where its overlay box starts.
const BOXES = (aw) => ({
  head: { at: [0, 0], over: [32, 0], w: 8, h: 8, d: 8 },
  body: { at: [16, 16], over: [16, 32], w: 8, h: 12, d: 4 },
  rArm: { at: [40, 16], over: [40, 32], w: aw, h: 12, d: 4 },
  lArm: { at: [32, 48], over: [48, 48], w: aw, h: 12, d: 4 },
  rLeg: { at: [0, 16], over: [0, 32], w: 4, h: 12, d: 4 },
  lLeg: { at: [16, 48], over: [0, 48], w: 4, h: 12, d: 4 },
});
// a box's face in the skin: [x, y, w, h]
function faceOf(b, face, layer) {
  const [u, v] = layer ? b.over : b.at;
  if (face === "front") return [u + b.d, v + b.d, b.w, b.h];
  if (face === "back") return [u + 2 * b.d + b.w, v + b.d, b.w, b.h];
  if (face === "top") return [u + b.d, v, b.w, b.d];
  if (face === "right") return [u, v + b.d, b.d, b.h];            // the character's right side
  return [u + b.d + b.w, v + b.d, b.d, b.h];                      // its left side
}
// view: "front" | "back" | "right" (seen from the character's right) | "left" | "top"
function viewRegions(view, slim) {
  if (view === "front") return frontRegions(slim);
  const aw = slim ? 3 : 4, B = BOXES(aw), out = [];
  // what's seen from that side, back to front, with where it goes in the 16x32 view
  const layout = view === "top"   // from above: the head, with the shoulders either side
    ? [["rArm", 4 - aw, 6], ["lArm", 12, 6], ["head", 4, 4]]
    : view === "back"
    ? [["head", 4, 0], ["body", 4, 8], ["lArm", 4 - aw, 8], ["rArm", 12, 8], ["lLeg", 4, 20], ["rLeg", 8, 20]]
    : view === "right"
      ? [["head", 4, 0], ["body", 6, 8], ["rLeg", 6, 20], ["rArm", 6, 8]]
      : [["head", 4, 0], ["body", 6, 8], ["lLeg", 6, 20], ["lArm", 6, 8]];
  for (const layer of [0, 1]) {
    for (const [name, dx, dy] of layout) {
      const [x, y, w, h] = faceOf(B[name], view, layer);
      out.push([x, y, w, h, dx, dy]);
    }
  }
  return out;
}

export function sideView(skin, slim = false, view = "front") {
  const out = new Uint8ClampedArray(FRONT_W * FRONT_H * 4);
  const tmp = new Uint8ClampedArray(out.length);
  for (const [sx, sy, w, h, dx, dy] of viewRegions(view, slim)) {
    tmp.fill(0);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = ((sy + y) * SKIN_W + (sx + x)) * 4;
        const d = ((dy + y) * FRONT_W + (dx + x)) * 4;
        tmp[d] = skin[s]; tmp[d + 1] = skin[s + 1]; tmp[d + 2] = skin[s + 2]; tmp[d + 3] = skin[s + 3];
      }
    }
    compositeOver(out, tmp);
  }
  return out;
}

// Where a part shows best: the view (front/back/right/left/top) where most of its pixels can be
// seen, and the box around them there ({view, x, y, w, h} in that view), or null if none show.
// part: the part's own pixels (alpha is all that matters).
export function bestView(part, slim = false) {
  let best = null;
  for (const view of ["front", "back", "right", "left", "top"]) {
    const px = sideView(part, slim, view);
    let n = 0, x0 = FRONT_W, y0 = FRONT_H, x1 = -1, y1 = -1;
    for (let y = 0; y < FRONT_H; y++) for (let x = 0; x < FRONT_W; x++) {
      if (!px[(y * FRONT_W + x) * 4 + 3]) continue;
      n++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    if (n && (!best || n > best.n)) best = { view, n, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }
  return best;
}

export function hasVisiblePixels(rgba) {
  for (let o = 3; o < rgba.length; o += 4) if (rgba[o] !== 0) return true;
  return false;
}

// ---------- classic → slim arms ----------
// Slim (3px) arms from a classic (4px) texture, so parts don't need a separate _slim
// file. Matches Maffhew's hand-slimmed Steve: every 4-wide face (top, bottom, front,
// back) loses its column on the outer side of the arm, and the faces behind it shift
// left. The 4-wide side faces are kept whole. Applies to both the base and sleeve layers.
const ARM_ORIGINS = [
  { x: 40, y: 16, side: "right" }, { x: 40, y: 32, side: "right" },   // right arm, sleeve
  { x: 32, y: 48, side: "left" }, { x: 48, y: 48, side: "left" },     // left arm, sleeve
];
export function classicToSlim(src) {
  const out = new Uint8ClampedArray(src);
  const px = (buf, x, y) => (y * SKIN_W + x) * 4;
  const copy = (sx, sy, dx, dy) => { const s = px(src, sx, sy), d = px(out, dx, dy); for (let k = 0; k < 4; k++) out[d + k] = src[s + k]; };
  const clear = (x, y) => { const d = px(out, x, y); out[d] = out[d + 1] = out[d + 2] = out[d + 3] = 0; };
  for (const { x: ox, y: oy, side } of ARM_ORIGINS) {
    const outerFirst = side === "right";            // right arm's outer edge is column 0
    const keep = (drop) => [0, 1, 2, 3].filter((c) => c !== drop);
    const dropTop = outerFirst ? 0 : 3, dropFront = outerFirst ? 0 : 3, dropBack = outerFirst ? 3 : 0;
    for (let x = ox; x < ox + 16; x++) for (let y = oy; y < oy + 16; y++) clear(x, y);
    for (let y = 0; y < 4; y++) {                      // top (classic 4-7 → 4-6), bottom (8-11 → 7-9)
      keep(dropTop).forEach((c, i) => {
        copy(ox + 4 + c, oy + y, ox + 4 + i, oy + y);
        copy(ox + 8 + c, oy + y, ox + 7 + i, oy + y);
      });
    }
    for (let y = 4; y < 16; y++) {
      for (let c = 0; c < 4; c++) copy(ox + c, oy + y, ox + c, oy + y);          // outer/inner side, unchanged
      keep(dropFront).forEach((c, i) => copy(ox + 4 + c, oy + y, ox + 4 + i, oy + y)); // front 4-7 → 4-6
      for (let c = 0; c < 4; c++) copy(ox + 8 + c, oy + y, ox + 7 + c, oy + y);  // side 8-11 → 7-10
      keep(dropBack).forEach((c, i) => copy(ox + 12 + c, oy + y, ox + 11 + i, oy + y)); // back 12-15 → 11-13
    }
  }
  return out;
}
