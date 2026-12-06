import * as C from "./compose.js";
import { decodePNG, encodePNG } from "./png.js";
import { initMusic } from "./music.js";
import { startDiscord, inDiscord, mapUrl, openExternal, copyText, pngLink, recipeFromAddress } from "./discord.js";
import { CUSTOM_SET, MAX_CUSTOM, loadCustom, saveCustom, openMaker } from "./palettemaker.js";
import { RECIPE_KEY, recipeText, readRecipe, rebuild, detectModel } from "./skinimport.js";
import { startScene } from "./scene.js";
import { ditherFrames } from "./dither.js";
import { createCheckOutAnimation, ANIMATIONS, POSES } from "./animate.js";
import { createProps } from "./props.js";
import { createArmor, ARMOR_MATERIALS, ARMOR_SLOTS, LEATHER_DEFAULT } from "./armor.js";
import { initPixelFx } from "./pixelfx.js";

const STORAGE_KEY = "excalibur-skin-creator:v1";

// ---------- tiny DOM helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "on") for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}
const pretty = (s) => s.replace(/[_-]/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());

// ---------- data ----------
let config, manifest, tones, lut, fixedColors;
let shadowerSlots = null;      // shadower key colour -> skin palette slot
let cats = [];                       // ordered categories: {key, label, group, multi, required, parts}
const catByKey = new Map();
let paletteCats = {};                // key -> [{id, name, file}]

// ---------- state ----------
// sel[catKey] = [{ part: partId, pal: {cat, id} | null }]
const state = {
  model: "classic",
  view: "3d",
  active: null,
  sel: {},
  focus: {},          // catKey -> partId being recoloured
  morePalettes: false,
  linked: {},         // paletteSet -> {cat, id} for linked sets (e.g. skin)
  hover: null,        // { cat, part } being tried on while the pointer is over it
  split: {},          // { shade: bool, position: bool } — per-eye sliders expanded
  followPosition: true, // eyebrows move with the eyes
};

// 2D canvases kept in ordinary memory rather than on the GPU. Phones wipe GPU-backed
// canvases to save memory (e.g. after the tab sat in the background): the hidden skin
// canvas then reads as transparent, which the 3D model's solid base layer shows as
// black, and part thumbnails and swatches go blank. Memory-backed canvases aren't wiped.
const CPU_CANVAS = { willReadFrequently: true };

// ---------- loading ----------
// Every image (part or palette) is decoded once and cached. Mobile browsers sometimes
// hand back blank pixel data: under memory pressure, after the tab was in the background,
// or for a file requested mid-deploy. A blank palette paints the character black and a
// blank part vanishes. So each decode is checked: blank or failed loads are retried
// another way, and anything still bad is NOT cached, so the next redraw tries again
// instead of staying broken until the page is reloaded.
const imageCache = new Map();

const isBlank = (data) => { for (let i = 3; i < data.length; i += 4) if (data[i]) return false; return true; };

function readPixels(source, w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", CPU_CANVAS);
  ctx.drawImage(source, 0, 0);
  return { w, h, data: ctx.getImageData(0, 0, w, h).data };
}

// Way 0: read the PNG bytes directly (js/png.js), never through a canvas, so privacy
// browsers that nudge canvas colours (Brave) can't break exact colour matches.
async function decodeOwn(blob) {
  const im = await decodePNG(await blob.arrayBuffer());
  if (!im) throw new Error("not a PNG this decoder handles");
  return im;
}
// Way 1: createImageBitmap (doesn't stall in background tabs, unlike <img>.decode()).
async function decodeBitmap(blob) {
  const img = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  try { return readPixels(img, img.width, img.height); } finally { img.close?.(); }
}
// Way 2: a plain <img>, used when way 1 fails or comes back blank.
function decodeImgElement(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    const done = (fn) => (v) => { URL.revokeObjectURL(url); fn(v); };
    img.onload = done(() => resolve(readPixels(img, img.naturalWidth, img.naturalHeight)));
    img.onerror = done(() => reject(new Error("image decode failed")));
    setTimeout(done(() => reject(new Error("image decode timed out"))), 8000);
    img.src = url;
  });
}

async function fetchImageData(path) {
  let lastErr = null;
  for (const cache of ["default", "reload"]) {           // second try skips the HTTP cache
    try {
      const res = await fetch(encodeURI(path), { cache });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      for (const decode of [decodeOwn, decodeBitmap, decodeImgElement]) {
        try {
          const im = await decode(blob);
          if (!isBlank(im.data)) return { im, ok: true };
          lastErr = new Error("decoded blank");
        } catch (err) { lastErr = err; }
      }
    } catch (err) { lastErr = err; }
  }
  return { im: null, ok: false, err: lastErr };
}

// Coming back to the tab (or a page canvas being wiped by the browser to save memory)
// redraws everything: part thumbnails, swatches and the model are rebuilt from the
// decoded pixel data, which lives in ordinary memory and survives.
function redrawAll() { if (config && manifest) changed(); }
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") redrawAll(); });
window.addEventListener("pageshow", (e) => { if (e.persisted) redrawAll(); });
document.addEventListener("contextrestored", redrawAll, true);   // 2D canvases (Chrome 99+)

// A page left open keeps running the code it loaded with, even after a new version goes
// live. Check now and then (and whenever an image fails, often a sign of a fresh deploy)
// and offer a refresh; the character is saved locally, so nothing is lost.
let updateShown = false, lastUpdateCheck = 0;
async function checkForUpdate() {
  const built = manifest?.build;
  if (!built || updateShown || Date.now() - lastUpdateCheck < 30000) return;
  lastUpdateCheck = Date.now();
  try {
    const live = await fetchJSON("manifest.json");
    if (live.build && live.build !== built) showUpdateNotice();
  } catch { /* offline: try again later */ }
}
function showUpdateNotice() {
  updateShown = true;
  const btn = el("button", { type: "button", class: "update-refresh", on: { click: () => location.reload() } }, "Refresh");
  document.body.append(el("div", { class: "update-notice", role: "status" },
    el("span", {}, "The skin creator has been updated."), btn));
}
setInterval(checkForUpdate, 5 * 60 * 1000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkForUpdate(); });

// After a failed load, redraw a little later so the missing piece comes back on its
// own (backing off: 1.5s, 3s, 6s ... up to 5 tries until a load succeeds again).
let retryTimer = null, retryCount = 0;
function scheduleRetryRedraw() {
  if (retryTimer || retryCount >= 5) return;
  retryTimer = setTimeout(() => { retryTimer = null; retryCount++; changed(); }, 1500 * 2 ** retryCount);
}

function loadImageData(path) {
  if (!imageCache.has(path)) {
    const job = fetchImageData(path).then(({ im, ok, err }) => {
      if (!ok) {
        console.warn("Could not load image (will retry)", path, err);
        if (imageCache.get(path) === job) imageCache.delete(path);
        scheduleRetryRedraw();
        checkForUpdate();
      } else retryCount = 0;
      return im;
    });
    imageCache.set(path, job);
  }
  return imageCache.get(path);
}

// Adds the file's last-modified stamp from the manifest, so an edited image is
// fetched fresh instead of coming out of the browser cache.
const versioned = (path, v) => (v ? `${path}?v=${v}` : path);

// On the slim model, a part with no _slim file of its own has its arms slimmed
// automatically (C.classicToSlim). A hand-made _slim file always wins.
const slimCache = new Map();
async function partPixels(part) {
  const slim = state.model === "slim";
  const own = slim && part.slim && part.slim !== part.classic;
  const im = await loadImageData(versioned(own ? part.slim : part.classic, part.v));
  if (!im) return null;
  if (im.w !== C.SKIN_W || im.h !== C.SKIN_H) {
    console.warn(`${part.classic} is ${im.w}x${im.h}, expected 64x64 — skipped`);
    return null;
  }
  if (!slim || own) return im.data;
  if (!slimCache.has(im.data)) slimCache.set(im.data, C.classicToSlim(im.data));
  return slimCache.get(im.data);
}

// A ref is either a specific palette { cat, id } or { follow: "<set>" }, which means
// "whatever is currently chosen for that linked set" (e.g. a mouth matching the skin).
function resolveRef(ref) {
  if (!ref?.follow) return ref;
  const set = ref.follow;
  if (state.linked[set]) return state.linked[set];
  const list = paletteCats[set];
  return list && list.length ? { cat: set, id: list[0].id } : null;
}

function findPalette(ref) {
  ref = resolveRef(ref);
  if (!ref) return null;
  return (paletteCats[ref.cat] || []).find((p) => p.id === ref.id) || null;
}

async function paletteColors(ref) {
  return colorsOf(findPalette(ref));
}

// Colours of a palette entry from the manifest ({ file, v }).
async function colorsOf(pal) {
  if (!pal) return C.greyPalette(tones);
  if (pal.colors) return pal.colors;          // a palette made in the palette maker
  const im = await loadImageData(versioned(pal.file, pal.v));
  if (!im) return C.greyPalette(tones);
  return C.readPalette(im.data, im.w, im.h, tones.length);
}

// A category's palettes come from its own folder, or a shared set named in
// config.json ("palettes": "skin" -> palettes/skin/).
const paletteSet = (catKey) => catByKey.get(catKey)?.paletteKey ?? catKey;
const isLinked = (catKey) => !!config.paletteSets?.[paletteSet(catKey)]?.linked;

function defaultPalette(catKey) {
  const follows = catByKey.get(catKey)?.follows;
  if (follows) return { follow: follows };
  const key = paletteSet(catKey);
  const list = paletteCats[key];
  return list && list.length ? { cat: key, id: list[0].id } : null;
}

// Palette a newly picked part in this category starts with.
function startingPalette(catKey) {
  if (isLinked(catKey)) return state.linked[paletteSet(catKey)] ?? defaultPalette(catKey);
  return currentPalette(catKey);
}

// ---------- selection helpers ----------
const findPart = (cat, id) => cat.parts.find((p) => p.id === id);
const selOf = (catKey, sel = state.sel) => sel[catKey] || [];

function focusedItem(catKey) {
  const items = selOf(catKey);
  return items.find((i) => i.part === state.focus[catKey]) || items[items.length - 1] || null;
}

function currentPalette(catKey) {
  const item = focusedItem(catKey);
  if (item) return item.pal;
  return isLinked(catKey) ? startingPalette(catKey) : defaultPalette(catKey);
}

function cloneSel(sel = state.sel) {
  const out = {};
  for (const [k, v] of Object.entries(sel)) out[k] = v.map((i) => ({ ...i }));
  return out;
}

// Selection as it would look if this part were picked (used for thumbnails).
function selWith(cat, partId) {
  const sel = cloneSel();
  if (partId == null) { delete sel[cat.key]; return sel; }
  const items = sel[cat.key] || [];
  if (cat.multi) {
    if (!items.some((i) => i.part === partId)) items.push({ part: partId, pal: startingPalette(cat.key) });
    sel[cat.key] = items;
  } else {
    sel[cat.key] = [{ part: partId, pal: startingPalette(cat.key), shade: items[0]?.shade ?? 0, offset: items[0]?.offset ?? 0,
      hetero: items[0]?.hetero ?? false, pal2: items[0]?.pal2, scleraOn: items[0]?.scleraOn, scleraPal: items[0]?.scleraPal, scleraPal2: items[0]?.scleraPal2, scleraShade: items[0]?.scleraShade, scleraShade2: items[0]?.scleraShade2,
      shade2: items[0]?.shade2, offset2: items[0]?.offset2, mirrored: items[0]?.mirrored, sideSplit: items[0]?.sideSplit, part2: items[0]?.part2,
      ownTone: items[0]?.ownTone, sideTones: items[0]?.sideTones, palL: items[0]?.palL }];
  }
  return sel;
}

// [right, left] vertical offsets of a category's part (e.g. where the eyes were moved to).
function sideOffsets(sel, key) {
  const cat = catByKey.get(key);
  const item = selOf(key, sel)[0];
  if (!cat || !item) return [0, 0];
  const r = item.offset || 0;
  const split = (cat.heterochromia && item.hetero) || item.sideSplit;
  return [r, split ? (item.offset2 ?? r) : r];
}

// Skin tone per body area. A body part with its own ("Individual") skin tone passes it
// on to whatever follows the skin tone on top of it: ears and a skin-coloured mouth on
// an orange head turn orange, and shadower pixels take that part's tone too. Returns
// null when every area uses the shared tone (nothing to change).
async function skinRegions(sel) {
  const areas = config.skinRegions;
  if (!areas) return null;
  const own = (key) => selOf(key, sel).find((i) => i.ownTone) || null;
  const head = own(areas.head), torso = own(areas.torso), arms = own(areas.arms), legs = own(areas.legs);
  if (!head && !torso && !arms && !legs) return null;
  const left = (item) => (item && item.sideTones && item.palL !== undefined ? item.palL : item?.pal);
  const refs = [null, head?.pal, torso?.pal, arms?.pal, left(arms), legs?.pal, left(legs)];
  const palettes = await Promise.all(refs.map((r) => (r ? paletteColors(r) : null)));
  return { map: C.skinRegionMap, palettes };
}
const SKIN_SET = () => config.shadower?.follows || "skin";
// Does this item's colour come from the shared skin tone (rather than its own pick)?
function followsSkin(cat, item) {
  if (item.pal?.follow === SKIN_SET()) return true;
  const base = Object.values(config.skinRegions || {});
  return paletteSet(cat.key) === SKIN_SET() && isLinked(cat.key) && !item.ownTone && !base.includes(cat.key);
}

async function composeSelection(sel) {
  const regions = await skinRegions(sel);
  const jobs = [];
  for (const cat of cats) {
    for (const item of selOf(cat.key, sel)) {
      const part = findPart(cat, item.part);
      if (!part) continue;
      const slim = state.model === "slim";
      const prep = (p) => partPixels(p).then((px) => {
        if (px && cat.mirror && item.mirrored) px = C.mirrorSkin(px, slim);
        if (px && cat.slide && item.slide) px = C.shiftAlongBands(px, item.slide, slim);
        if (px && (cat.limbPosition || cat.limbSides0)) {
          // Bangles/anklets: slide along the limb, then wear on the other side or both.
          // With "both", each side has its own height (limbOffset / limbOffset2).
          const mode = cat.limbSides0 ? item.limbMode : undefined;
          const o1 = cat.limbPosition ? item.limbOffset || 0 : 0;
          const o2 = mode === "copy" ? item.limbOffset2 ?? o1 : o1;
          const drawn = o1 ? C.shiftLimbs(px, o1, slim) : px;
          px = !mode ? drawn
            : C.moveLimbSide(drawn, mode, slim, o2 === o1 ? drawn : C.shiftLimbs(px, o2, slim));
        }
        return px;
      });
      const raw = prep(part);
      // "sidePart": a different part on the left side (e.g. mismatched eyebrows)
      const part2 = cat.sidePart && item.part2 ? findPart(cat, item.part2) : null;
      const area = C.POSITION_AREAS[cat.position?.area] || C.FACE_RECTS;
      const shift = (px, dy) => (px && dy ? C.shiftWithinRects(px, dy, area) : px);
      const sclera = cat.sclera && item.scleraOn;
      const fixed = sclera ? scleraFixed(item.scleraPal, item.scleraShade || 0) : null;
      const perEye = cat.heterochromia && item.hetero;
      // Vertical offset for each side (right = viewer's left half of the face).
      let dyR = item.offset || 0;
      let dyL = perEye || item.sideSplit ? (item.offset2 ?? item.offset ?? 0) : dyR;
      if (cat.followsPosition && state.followPosition !== false) {
        const [eR, eL] = sideOffsets(sel, cat.followsPosition);
        dyR += eR; dyL += eL;
      }
      if (perEye || dyR !== dyL || part2) {
        // One layer per side, each with its own position (and, with heterochromia,
        // its own palette, shade and sclera; with sidePart, its own part).
        const halves = part2
          ? Promise.all([raw, prep(part2)]).then(([a, b]) => [
            a ? C.splitFaceHalves(a)[0] : null, b ? C.splitFaceHalves(b)[1] : null])
          : raw.then((px) => (px ? C.splitFaceHalves(px) : [null, null]));
        const pal2 = perEye ? pal2Of(item) : item.pal;
        const shade2 = perEye ? (item.shade2 ?? item.shade ?? 0) : (item.shade || 0);
        const fixed2 = sclera && perEye ? scleraFixed(sclera2Of(item), item.scleraShade2 ?? item.scleraShade ?? 0) : fixed;
        jobs.push(Promise.all([cat, halves.then((h) => shift(h[0], dyR)), paletteColors(item.pal), item.shade || 0, fixed, item]));
        jobs.push(Promise.all([cat, halves.then((h) => shift(h[1], dyL)), paletteColors(pal2), shade2, fixed2, item]));
      } else {
        if (cat.limbSides && item.ownTone && item.sideTones) {
          // right and left limbs in their own tones
          const halves = raw.then((px) => (px ? C.splitLimbs(px, cat.limbSides) : [null, null]));
          jobs.push(Promise.all([cat, halves.then((h) => h[0]), paletteColors(item.pal), item.shade || 0, fixed, item]));
          jobs.push(Promise.all([cat, halves.then((h) => h[1]), paletteColors(item.palL === undefined ? item.pal : item.palL), item.shade || 0, fixed, item]));
        } else {
          jobs.push(Promise.all([cat, raw.then((px) => shift(px, dyR)), paletteColors(item.pal), item.shade || 0, fixed, item]));
        }
      }
      // Extra colour layers of this part (hair highlights, temples): drawn just over it,
      // each in its own colour and shade, and mirrored along with it.
      if (cat.layers && item.layers) {
        for (const [name, layer] of Object.entries(item.layers)) {
          const art = part.layers?.[name];
          if (!layer?.on || !art) continue;
          const lp = { classic: art.file, slim: art.file, v: art.v };
          jobs.push(Promise.all([cat, prep(lp), paletteColors(layer.pal ?? item.pal), layer.shade || 0, null, item]));
        }
      }
    }
  }
  const byCat = new Map();   // catKey -> layers drawn at that category's place
  const under = new Map();   // catKey -> shadow layers drawn just beneath that category
  const lifted = new Map();  // catKey -> layers moved up to just after that category
  const aboveShadows = cats.find((c) => c.aboveShadows && selOf(c.key, sel).length) || null;
  for (const [cat, pixels, palette, shade, fixed, item] of await Promise.all(jobs)) {
    if (!pixels) continue;
    let main = pixels;
    // "shadowUnder": this part's shadower pixels go beneath another category (e.g.
    // eyebrow shadows under the eyes) while the rest stays at its own place.
    // "aboveShadows" (markings): every part drawn after it has its shadower pixels moved
    // to just below it instead, so a scar or tattoo shows over hair, eyebrow and other
    // shadows (the parts themselves still cover it).
    const order = cats.indexOf(cat);
    // ("shadowFromBelow" parts keep their shadows: they're coloured from what's under them)
    const shadowTo = cat.shadowFromBelow ? null
      : aboveShadows && order > cats.indexOf(aboveShadows) ? aboveShadows.key : cat.shadowUnder;
    if (shadowTo && shadowerSlots) {
      const [shadow, rest] = C.splitByKey(pixels, shadowerSlots);
      if (!under.has(shadowTo)) under.set(shadowTo, []);
      under.get(shadowTo).push({ pixels: shadow, palette, shade, fixed, order });
      main = rest;
    }
    if (!byCat.has(cat.key)) byCat.set(cat.key, []);
    // "Show over hair" (ears): drawn right after the named category (hair) instead of at
    // its own place, and clearing the outer-layer pixels above it like onTop does.
    const raised = !!(cat.overHair && item.overHair);
    if (raised) {
      if (!lifted.has(cat.overHair)) lifted.set(cat.overHair, []);
      lifted.get(cat.overHair).push({ pixels: main, palette, shade, fixed, onTop: true,
        regions: regions && followsSkin(cat, item) ? regions : null });
      continue;
    }
    byCat.get(cat.key).push({ pixels: main, palette, shade, fixed, onTop: !!(cat.onTopTick && item.onTop),
      shadowFromBelow: !!cat.shadowFromBelow,
      regions: regions && followsSkin(cat, item) ? regions : null });
  }
  // Fallback layers: e.g. underwear whenever nothing is picked under Bottoms.
  for (const fb of config.fallbacks || []) {
    if (selOf(fb.unless, sel).length || !catByKey.has(fb.unless)) continue;
    // { part, palette } uses one of the category's own parts (e.g. underwear in Linen);
    // { file } draws a loose image in its greys.
    const part = fb.part && findPart(catByKey.get(fb.unless), fb.part);
    const pixels = part ? await partPixels(part) : fb.file ? (await loadImageData(fb.file))?.data : null;
    if (!pixels) continue;
    const palette = fb.palette ? await paletteColors({ cat: paletteSet(fb.unless), id: fb.palette }) : C.greyPalette(tones);
    if (!byCat.has(fb.unless)) byCat.set(fb.unless, []);
    byCat.get(fb.unless).push({ pixels, palette, shade: 0 });
  }
  const layers = [];
  for (const cat of cats) {
    // Shadows tucked under the same category stack with the earliest category on top,
    // so finer detail wins over broad shade: eyebrow shadows sit above hair shadows.
    const shadows = (under.get(cat.key) || []).sort((a, b) => b.order - a.order);
    layers.push(...shadows, ...(byCat.get(cat.key) || []), ...(lifted.get(cat.key) || []));
  }
  // Shadower pixels in any part become the character's current skin tone, slot for slot.
  const key = shadowerSlots
    ? { slots: shadowerSlots, colors: await paletteColors({ follow: config.shadower.follows }), regions }
    : null;
  const skin = C.composeSkin(layers, lut, fixedColors, key);
  // "Inflate chest" (a tick on the torso): the chest pushed out onto the outer layer
  const chest = cats.find((c) => c.inflateChest);
  if (chest && (sel[chest.key] || []).some((i) => i.inflateChest)) C.inflateChest(skin);
  return skin;
}

// ---------- actions ----------
function pickPart(cat, partId) {
  const items = selOf(cat.key);
  if (partId == null) {
    if (!cat.required) { delete state.sel[cat.key]; delete state.focus[cat.key]; }
  } else if (cat.multi) {
    const existing = items.find((i) => i.part === partId);
    if (!existing) {
      state.sel[cat.key] = [...items, { part: partId, pal: startingPalette(cat.key) }];
      state.focus[cat.key] = partId;
      pendingReaction = cat.key;
    } else if (state.focus[cat.key] === partId) {
      state.sel[cat.key] = items.filter((i) => i !== existing);
      if (!state.sel[cat.key].length) delete state.sel[cat.key];
      state.focus[cat.key] = state.sel[cat.key]?.at(-1)?.part;
    } else {
      state.focus[cat.key] = partId;
    }
  } else {
    if (items[0]?.part === partId && !cat.required) {
      delete state.sel[cat.key];
      delete state.focus[cat.key];
    } else {
      if (items[0]?.part !== partId) pendingReaction = cat.key;
      state.sel[cat.key] = [{ part: partId, pal: items[0]?.pal ?? startingPalette(cat.key), shade: items[0]?.shade ?? 0, offset: items[0]?.offset ?? 0,
        hetero: items[0]?.hetero ?? false, pal2: items[0]?.pal2, scleraOn: items[0]?.scleraOn, scleraPal: items[0]?.scleraPal, scleraPal2: items[0]?.scleraPal2, scleraShade: items[0]?.scleraShade, scleraShade2: items[0]?.scleraShade2,
      shade2: items[0]?.shade2, offset2: items[0]?.offset2, mirrored: items[0]?.mirrored, sideSplit: items[0]?.sideSplit, part2: items[0]?.part2,
      ownTone: items[0]?.ownTone, sideTones: items[0]?.sideTones, palL: items[0]?.palL }];
      state.focus[cat.key] = partId;
    }
  }
  changed();
}

function pickPalette(ref) {
  const item = focusedItem(state.active);
  if (!item) return;
  if (isLinked(state.active) && !item.ownTone) {
    const set = paletteSet(state.active);
    state.linked[set] = ref;
    for (const c of cats) {
      if (paletteSet(c.key) === set) for (const i of selOf(c.key)) if (!i.ownTone) i.pal = ref;
    }
  } else {
    item.pal = ref;
  }
  changed();
}

function ensureRequired() {
  for (const cat of cats) {
    if (cat.required && cat.parts.length && !selOf(cat.key).length) {
      state.sel[cat.key] = [{ part: cat.parts[0].id, pal: startingPalette(cat.key) }];
    }
  }
}

// Chance each category gets something in a curated (not "true") randomise.
// Override per category in config.json with "randomChance": 0..1.
const CURATED_CHANCE = {
  eyes: 1, eyebrows: 1, mouths: 1, ears: 0.6, hair: 0.92, facial_hair: 0.35,
  tops: 0.9, bottoms: 0.9, footwear: 0.85, outerwear: 0.35, gloves: 0.25, headwear: 0.3,
  markings: 0.25, accessories: 0.25,
};

// Curated randomise: shade weights per category (shade -> relative chance; negative =
// darker). Eyes are drawn in the lightest grey, so "as drawn" is each palette's palest
// tone and reads as blank; their real colour sits 3-5 steps down, so that's where
// randomise aims.
const CURATED_SHADE = {
  eyes: { "-5": 2, "-4": 4, "-3": 4, "-2": 2, "-1": 1 },
};
function weightedShade(weights) {
  const entries = Object.entries(weights).map(([k, w]) => [Number(k), w]);
  let r = Math.random() * entries.reduce((t, [, w]) => t + w, 0);
  for (const [shade, w] of entries) if ((r -= w) < 0) return shade;
  return 0;
}

let randomiseRun = 0;
async function randomise() {
  const rand = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const randInt = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
  const wild = !!$("#true-random")?.checked;
  state.sel = {}; state.focus = {}; state.linked = {};
  // Arm width: Classic or Slim, a coin toss in both modes.
  state.model = Math.random() < 0.5 ? "slim" : "classic";
  pendingReaction = "*";
  const shared = {};   // curated: one pick per shared palette set (e.g. hair colour for hair + brows)
  const clampLater = []; // curated shades still to fit to their part's range
  const limbLater = [];  // arm/leg accessories still to place (needs their art)
  const run = ++randomiseRun;
  // Hair highlights/temples: each switched on by chance, in a random colour of the set.
  // Regular mode picks their colour afterwards (it needs the palettes' brightness): the
  // hair palette one step darker or one step lighter than the hair's own colour.
  const layerLater = [];
  const randomLayers = (cat, item, chance, pick) => {
    const art = findPart(cat, item.part)?.layers;
    if (!cat.layers || !art) return;
    item.layers = {};
    for (const name of Object.keys(cat.layers)) {
      if (!art[name] || Math.random() >= chance) continue;
      item.layers[name] = { on: true, pal: pick ? pick() : undefined, shade: wild ? randInt(-3, 3) : 0 };
      if (!pick) layerLater.push([cat, item, name]);
    }
  };
  const allRefs = Object.entries(paletteCats).flatMap(([k, list]) => list.map((p) => ({ cat: k, id: p.id })));

  for (const cat of cats) {
    if (!cat.parts.length) continue;
    const set = paletteSet(cat.key);
    const pals = paletteCats[set] || [];
    const ownPick = () => (pals.length ? { cat: set, id: rand(pals).id } : null);
    const name = cat.key.split("/").at(-1);

    if (!wild) {
      // ---- curated: believable, ready-to-use characters ----
      const chance = cat.required ? 1 : (catConfig(cat.key).randomChance ?? CURATED_CHANCE[name] ?? 0.5);
      if (Math.random() >= chance) continue;
      let pal = shared[set] ??= ownPick();             // same colour across a shared set
      if (isLinked(cat.key)) pal = state.linked[set] ??= pal;
      if (cat.follows) pal = { follow: cat.follows };
      // multi categories (markings, accessories) get at most one item; parts listed
      // in the category's "randomExclude" (e.g. underwear) are left to the player
      const skip = new Set(catConfig(cat.key).randomExclude || []);
      const pool = cat.parts.filter((p) => !skip.has(p.id));
      if (!pool.length) continue;
      const item = { part: rand(pool).id, pal, shade: 0, offset: 0 };
      randomLayers(cat, item, 0.3, null);
      const shades = cat.shade && CURATED_SHADE[name];
      if (shades) { item.shade = weightedShade(shades); clampLater.push([cat, item]); }
      if (cat.limbPosition || cat.limbSides0) limbLater.push([cat, item, true]);
      state.sel[cat.key] = [item];
      continue;
    }

    // ---- true random: anything goes ----
    if (!cat.required && Math.random() < 0.3) continue;
    const anyPick = () => (Math.random() < 0.6 ? ownPick() : rand(allRefs));
    const count = cat.multi ? randInt(1, Math.min(3, cat.parts.length)) : 1;
    const parts = [...cat.parts].sort(() => Math.random() - 0.5).slice(0, count);
    state.sel[cat.key] = parts.map((p) => {
      let pal = anyPick();
      if (isLinked(cat.key)) pal = state.linked[set] ??= pal;
      if (cat.follows && Math.random() < 0.5) pal = { follow: cat.follows };
      const item = { part: p.id, pal };
      if (cat.shade) item.shade = randInt(-3, 3);
      if (cat.position) item.offset = randInt(cat.position.min, cat.position.max);
      if (cat.mirror) item.mirrored = Math.random() < 0.5;
      randomLayers(cat, item, 0.5, anyPick);
      if (cat.heterochromia && Math.random() < 0.4) {
        item.hetero = true; item.pal2 = anyPick();
        if (cat.shade) item.shade2 = randInt(-3, 3);
      }
      if (cat.sclera && Math.random() < 0.3) {
        item.scleraOn = true; item.scleraPal = anyPick(); item.scleraShade = randInt(-4, 4);
        if (item.hetero && Math.random() < 0.5) { item.scleraPal2 = anyPick(); item.scleraShade2 = randInt(-4, 4); }
      }
      if (cat.limbPosition || cat.limbSides0) limbLater.push([cat, item, false]);
      return item;
    });
  }
  // Bangles/anklets: a random spot along the limb, on a random side (as drawn, the
  // other side, or both). When worn on both, the regular Randomise matches the two
  // heights half the time; True random never bothers.
  await Promise.all(limbLater.map(async ([cat, item, curated]) => {
    const px = await partPixels(findPart(cat, item.part));
    if (!px) return;
    // categories with "randomPosition": false (gloves) stay where they're drawn unless it's True random
    const keep = curated && catConfig(cat.key).randomPosition === false;
    const range = cat.limbPosition && !keep ? C.limbShiftRange(px) : null;
    const spot = () => (range ? randInt(range.min, range.max) : 0);
    item.limbOffset = spot();
    if (cat.limbSides0 && Object.keys(C.oneSidedLimbs(px)).length) {
      item.limbMode = rand([undefined, "swap", "copy"]);
      if (item.limbMode === "copy") item.limbOffset2 = curated && Math.random() < 0.5 ? item.limbOffset : spot();
    }
  }));
  if (layerLater.length) {
    const byBrightness = new Map();   // palette set -> its palettes, darkest first
    const ranked = async (set) => {
      if (!byBrightness.has(set)) {
        const list = await Promise.all((paletteCats[set] || []).map(async (p) => {
          const [r, g, b] = averageColor(await colorsOf(p));
          return { ref: { cat: set, id: p.id }, lum: 0.2126 * r + 0.7152 * g + 0.0722 * b };
        }));
        byBrightness.set(set, list.sort((a, b) => a.lum - b.lum).map((x) => x.ref));
      }
      return byBrightness.get(set);
    };
    for (const [cat, item, name] of layerLater) {
      const list = await ranked(paletteSet(cat.key));
      const at = list.findIndex((r) => sameRef(r, item.pal));
      const near = [list[at - 1], list[at + 1]].filter(Boolean);
      item.layers[name].pal = near.length ? rand(near) : item.pal;
    }
  }
  // Keep each randomised shade within what its part can take before collapsing to one tone.
  await Promise.all(clampLater.map(async ([cat, item]) => {
    const pixels = await partPixels(findPart(cat, item.part));
    const range = pixels ? C.shadeRange(C.usedSlots(pixels, lut, fixedColors), tones.length) : { min: 0, max: 0 };
    item.shade = Math.max(range.min, Math.min(range.max, item.shade));
  }));
  if (run === randomiseRun) changed();   // a newer click has taken over
}

// The raw config.json entry for a category (for options not copied onto cat).
function catConfig(key) {
  return (config.categories || []).find((c) => c.key === key) || {};
}

function reset() {
  state.sel = {}; state.focus = {}; state.linked = {};
  ensureRequired();
  changed();
}

// ---------- persistence ----------
function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ model: state.model, sel: state.sel, active: state.active, linked: state.linked, followPosition: state.followPosition }));
  } catch { /* storage unavailable: ignore */ }
}

function restore() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); } catch { saved = null; }
  if (!saved) return;
  if (saved.model === "slim" || saved.model === "classic") state.model = saved.model;
  if (saved.followPosition === false) state.followPosition = false;
  if (catByKey.has(saved.active)) state.active = saved.active;
  for (const [set, ref] of Object.entries(saved.linked || {})) {
    if (findPalette(ref)) state.linked[set] = ref;
  }
  // A palette that moved to another set (e.g. tops' colours into the shared Clothing
  // set) keeps its id, so a saved pick is re-pointed rather than lost.
  const rehome = (ref) => {
    if (!ref || typeof ref !== "object" || ref.follow || findPalette(ref)) return ref;
    const homes = Object.entries(paletteCats).filter(([, list]) => list.some((p) => p.id === ref.id));
    return homes.length === 1 ? { cat: homes[0][0], id: ref.id } : ref;
  };
  for (const [key, items] of Object.entries(saved.sel || {})) {
    const cat = catByKey.get(key);
    if (!cat || !Array.isArray(items)) continue;
    for (const i of items) for (const k of ["pal", "pal2", "palL", "scleraPal", "scleraPal2"]) if (i[k]) i[k] = rehome(i[k]);
    const valid = items
      .filter((i) => findPart(cat, i.part))
      .map((i) => ({
        part: i.part,
        // null = unpainted (drawn in its greys), which True random can pick; kept as is
        pal: i.pal === null ? null : findPalette(i.pal) ? i.pal : defaultPalette(key),
        shade: Number.isInteger(i.shade) ? Math.max(-7, Math.min(7, i.shade)) : 0,
        offset: Number.isInteger(i.offset) && cat.position
          ? Math.max(cat.position.min, Math.min(cat.position.max, i.offset)) : 0,
        hetero: !!(cat.heterochromia && i.hetero),
        pal2: i.pal2 === null ? null : i.pal2 && findPalette(i.pal2) ? i.pal2 : undefined,
        scleraOn: !!(cat.sclera && i.scleraOn),
        mirrored: !!(cat.mirror && i.mirrored),
        slide: cat.slide && Number.isInteger(i.slide) ? Math.max(-15, Math.min(15, i.slide)) : 0,
        layers: cat.layers && i.layers ? Object.fromEntries(Object.keys(cat.layers).filter((k) => i.layers[k]).map((k) => {
          const l = i.layers[k];
          return [k, { on: !!l.on, pal: l.pal && findPalette(l.pal) ? l.pal : undefined,
            shade: Number.isInteger(l.shade) ? Math.max(-7, Math.min(7, l.shade)) : 0 }];
        })) : undefined,
        onTop: !!(cat.onTopTick && i.onTop),
        overHair: !!(cat.overHair && i.overHair),
        inflateChest: !!(cat.inflateChest && i.inflateChest),
        limbMode: cat.limbSides0 && ["swap", "copy"].includes(i.limbMode) ? i.limbMode : undefined,
        limbOffset: cat.limbPosition && Number.isInteger(i.limbOffset) ? Math.max(-11, Math.min(11, i.limbOffset)) : 0,
        limbOffset2: cat.limbPosition && Number.isInteger(i.limbOffset2) ? Math.max(-11, Math.min(11, i.limbOffset2)) : undefined,
        sideSplit: !!(cat.sideSplit && i.sideSplit),
        part2: cat.sidePart && i.part2 && findPart(cat, i.part2) ? i.part2 : undefined,
        ownTone: !!(isLinked(key) && i.ownTone),
        sideTones: !!(cat.limbSides && i.sideTones),
        palL: i.palL === null ? null : i.palL && findPalette(i.palL) ? i.palL : undefined,
        scleraPal: i.scleraPal === null ? null : i.scleraPal && findPalette(i.scleraPal) ? i.scleraPal : undefined,
        scleraShade: Number.isInteger(i.scleraShade) ? Math.max(-7, Math.min(7, i.scleraShade)) : 0,
        scleraShade2: Number.isInteger(i.scleraShade2) ? Math.max(-7, Math.min(7, i.scleraShade2)) : undefined,
        scleraPal2: i.scleraPal2 === null ? null : i.scleraPal2 && findPalette(i.scleraPal2) ? i.scleraPal2 : undefined,
        shade2: Number.isInteger(i.shade2) ? Math.max(-7, Math.min(7, i.shade2)) : undefined,
        offset2: Number.isInteger(i.offset2) && cat.position
          ? Math.max(cat.position.min, Math.min(cat.position.max, i.offset2)) : undefined,
      }));
    if (valid.length) state.sel[key] = cat.multi ? valid : valid.slice(0, 1);
  }
}

// ---------- rendering ----------
function changed() {
  save();
  renderCategories();
  renderParts();
  renderPalettes();
  updatePreview();
}

function selectCategory(key) {
  if (!catByKey.has(key)) return;
  state.active = key;
  state.morePalettes = false;
  state.morePalettes2 = false;
  state.morePalettes3 = false;
  state.morePalettes4 = false;
  state.morePalettesL = false;
  state.hover = null;
  focusCamera(catByKey.get(key));
  changed();
}

// The steps, in groups (Head, Body, Clothing...). On wide screens every group is open; on
// phones each group is a drop-down: tap it to show its steps (one open at a time, starting
// with the one you're in).
let railOpen = null;   // phones: the open group's label ("" = all closed, null = the active step's)
function renderCategories() {
  const nav = $("#categories");
  nav.replaceChildren();
  const order = menuOrder();
  const activeGroup = catByKey.get(state.active)?.menuLabel ?? order[0]?.menuLabel;
  const open = railOpen ?? activeGroup;
  const groups = [];
  for (const cat of order) {
    if (groups.at(-1)?.label !== cat.menuLabel) groups.push({ label: cat.menuLabel, cats: [] });
    groups.at(-1).cats.push(cat);
  }
  nav.style.setProperty("--groups", groups.length);
  groups.forEach((g, gi) => {
    const isOpen = g.label === open;
    const id = `rail-group-${gi}`;
    const filled = g.cats.filter((c) => selOf(c.key).length).length;
    const head = el("button", {
      type: "button", id: `${id}-head`,
      class: "rail-group" + (isOpen ? " open" : "") + (g.label === activeGroup ? " current" : ""),
      "aria-expanded": String(isOpen), "aria-controls": id,
      on: { click: () => { railOpen = isOpen ? "" : g.label; renderCategories(); } },
    },
      el("span", { class: "rail-group-name" }, g.label),
      el("span", { class: "rail-group-count", "aria-hidden": "true" }, `${filled}/${g.cats.length}`),
      el("span", { class: "rail-chevron", "aria-hidden": "true" }));
    const items = el("div", { class: "rail-items" + (isOpen ? " open" : ""), id, role: "group", "aria-labelledby": `${id}-head` });
    for (const cat of g.cats) {
      const names = selOf(cat.key).map((i) => findPart(cat, i.part)?.name).filter(Boolean);
      const sub = !cat.parts.length ? "Nothing here yet" : names.length ? names.join(", ") : "None";
      items.append(el("button", {
        type: "button",
        class: "rail-item" + (cat.key === state.active ? " active" : "")
          + (cat.parts.length ? "" : " empty") + (names.length ? " filled" : ""),
        "aria-current": cat.key === state.active ? "step" : "false",
        on: { click: () => { railOpen = null; selectCategory(cat.key); } },
      },
        el("span", { class: "gem", "aria-hidden": "true" }),
        el("span", { class: "rail-name" }, cat.label),
        el("span", { class: "rail-sel" }, sub)));
    }
    nav.append(el("div", { class: "rail-section" }, head, items));
  });
}

// Options in order for the ‹ › cycler: "None" first when the category allows it.
function optionsFor(cat) {
  return [...(cat.required ? [] : [null]), ...cat.parts.map((p) => p.id)];
}

function cycle(dir) {
  const cat = catByKey.get(state.active);
  if (!cat || cat.multi || !cat.parts.length) return;
  const opts = optionsFor(cat);
  const cur = selOf(cat.key)[0]?.part ?? null;
  const i = opts.indexOf(cur);
  const next = opts[(i + dir + opts.length) % opts.length];
  if (next === cur) return;
  if (next == null) pickPart(cat, null);
  else pickPart(cat, next);
}

function showCurrentName(cat, previewId) {
  const nameEl = $("#current-name");
  const items = selOf(cat.key);
  if (previewId !== undefined) {
    nameEl.textContent = previewId == null ? "None" : findPart(cat, previewId)?.name ?? "";
    nameEl.classList.add("previewing");
    return;
  }
  nameEl.classList.remove("previewing");
  if (cat.multi) {
    nameEl.textContent = items.length ? `${items.length} chosen` : "None chosen";
  } else {
    nameEl.textContent = items.length ? findPart(cat, items[0].part)?.name ?? "" : "None";
  }
}

let thumbToken = 0;
function renderParts() {
  const cat = catByKey.get(state.active);
  const grid = $("#parts");
  grid.replaceChildren();
  if (!cat) return;

  $("#cat-title").textContent = cat.label;
  const cycler = $("#cycler");
  cycler.hidden = !cat.parts.length;
  $("#btn-prev").hidden = $("#btn-next").hidden = !!cat.multi;
  showCurrentName(cat);
  $("#cat-hint").textContent = cat.multi
    ? "Choose as many as you like. Select a chosen one to recolour it, select it again to remove it."
    : "";
  $("#cat-hint").hidden = !cat.multi;

  if (!cat.parts.length) {
    grid.append(el("div", { class: "empty-note" },
      "No parts yet. Add PNGs to ", el("code", {}, `${config.paths?.parts ?? "skin_parts"}/${cat.key}/`), "."));
    return;
  }

  const token = ++thumbToken;
  const items = selOf(cat.key);
  const focused = focusedItem(cat.key);
  const crop = CROPS[focusName(cat)] || CROPS.full;

  const makeTile = (partId, label) => {
    const selected = partId == null ? items.length === 0 : items.some((i) => i.part === partId);
    const isFocus = cat.multi && partId != null && focused?.part === partId;
    const tile = el("button", {
      type: "button",
      class: "tile" + (selected ? " selected" : "") + (isFocus ? " focused" : ""),
      title: label,
      "aria-label": label,
      "aria-pressed": String(selected),
      on: {
        click: () => pickPart(cat, partId),
        pointerenter: (e) => { if (e.pointerType === "mouse") hoverPart(cat, partId); },
        pointerleave: (e) => { if (e.pointerType === "mouse") hoverPart(cat, undefined); },
      },
    });
    if (partId == null) {
      tile.append(el("span", { class: "none-mark", "aria-hidden": "true" }, "∅"));
    } else {
      const cv = el("canvas", { width: crop.w, height: crop.h });
      tile.append(cv);
      const slim = state.model === "slim";
      Promise.all([composeSelection(thumbSelection(cat, partId)), thumbFraming(cat, partId, crop)]).then(([skin, frame]) => {
        if (token !== thumbToken) return;
        const view = C.sideView(skin, slim, frame.view);
        const full = new ImageData(view, C.FRONT_W, C.FRONT_H);
        if (cv.width !== frame.w || cv.height !== frame.h) { cv.width = frame.w; cv.height = frame.h; }
        if (frame.highlight) {
          // dim everything but the part itself, so it stands out from what's around it
          const own = C.sideView(frame.own, slim, frame.view);
          for (let o = 0; o < view.length; o += 4) {
            if (own[o + 3]) continue;
            view[o] *= 0.45; view[o + 1] *= 0.45; view[o + 2] *= 0.45;
          }
        }
        cv.getContext("2d", CPU_CANVAS).putImageData(full, -frame.x, -frame.y, frame.x, frame.y, frame.w, frame.h);
      });
    }
    return tile;
  };

  if (!cat.required) grid.append(makeTile(null, "None"));
  for (const part of cat.parts) grid.append(makeTile(part.id, part.name));
}

// Which side of the character a thumbnail shows, and what part of it ({view, x, y, w, h} in
// a 16x32 flat view). Set per category in config.json "thumb":
//   {"view": "right", "crop": "head"}  a fixed side and crop (ears: the side of the head)
//   "auto"  each part finds where it is (front, back or a side) and is framed on that,
//           for things that could be anywhere (accessories)
// otherwise the front, cropped to the category's focus.
async function thumbFraming(cat, partId, crop) {
  const t = catConfig(cat.key).thumb;
  if (t && typeof t === "object") {
    const frame = { view: t.view || "front", ...(CROPS[t.crop] || crop) };
    if (t.highlight) {   // "highlight": true dims what isn't the part
      frame.own = await partPixels(findPart(cat, partId)).catch(() => null);
      frame.highlight = !!frame.own;
    }
    return frame;
  }
  if (t !== "auto") return { view: "front", ...crop };
  const px = await partPixels(findPart(cat, partId)).catch(() => null);
  const where = px && C.bestView(px, state.model === "slim");
  if (!where) return { view: "front", ...crop };
  // a square around it, a pixel of room on each side, at least head-sized (8x8)
  const size = Math.min(C.FRONT_W, Math.max(8, where.w + 2, where.h + 2));
  const cx = where.x + where.w / 2, cy = where.y + where.h / 2;
  const x = Math.max(0, Math.min(C.FRONT_W - size, Math.round(cx - size / 2)));
  const y = Math.max(0, Math.min(C.FRONT_H - size, Math.round(cy - size / 2)));
  return { view: where.view, x, y, w: size, h: size };
}

// What a thumbnail shows: the character with this part swapped in. For body parts,
// leave out clothing so it doesn't hide the very thing being picked.
function thumbSelection(cat, partId) {
  const sel = selWith(cat, partId);
  if (cat.group !== "body") return sel;
  for (const key of Object.keys(sel)) {
    if (catByKey.get(key)?.group !== "body") delete sel[key];
  }
  return sel;
}

// Hovering a portrait tries it on without committing (undefined = stop previewing).
function hoverPart(cat, partId) {
  state.hover = partId === undefined ? null : { cat: cat.key, part: partId };
  showCurrentName(cat, partId === undefined ? undefined : partId);
  updatePreview();
}

// Order each palette list by its average colour: greys first, then around the colour
// wheel in 12 hue steps (red, orange, yellow ... purple), darkest to lightest within a step.
async function sortPalettesByColour() {
  const keyOf = ([r, g, b]) => {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    if (sat < 0.12 || l < 0.1 || l > 0.93) return [-1, l];   // greys, near-black, near-white
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    return [Math.floor(((h + 15) % 360) / 30), l];   // 12 buckets, red centred on 0
  };
  await Promise.all(Object.values(paletteCats).map(async (list) => {
    const keys = new Map(await Promise.all(list.map(async (p) => [p.id, keyOf(averageColor(await colorsOf(p)))])));
    list.sort((a, b) => {
      const [ha, la] = keys.get(a.id), [hb, lb] = keys.get(b.id);
      return ha - hb || la - lb || a.name.localeCompare(b.name);
    });
  }));
}

function averageColor(colors) {
  if (!colors.length) return [128, 128, 128];
  const sum = [0, 0, 0];
  for (const col of colors) for (let k = 0; k < 3; k++) sum[k] += col[k];
  return sum.map((v) => Math.round(v / colors.length));
}

const sameRef = (a, b) => (a?.follow ?? null) === (b?.follow ?? null)
  && (a?.cat ?? null) === (b?.cat ?? null) && (a?.id ?? null) === (b?.id ?? null);

function gem(ref, name, activeRef, nameEl, onPick = pickPalette) {
  const btn = el("button", {
    type: "button",
    class: "gem-btn" + (sameRef(ref, activeRef) ? " active" : ""),
    title: name,
    "aria-label": name,
    "aria-pressed": String(sameRef(ref, activeRef)),
    on: {
      click: () => onPick(ref),
      pointerenter: () => { nameEl.textContent = name; nameEl.title = name; nameEl.classList.add("previewing"); },
      pointerleave: () => { nameEl.textContent = nameEl.title = nameEl.dataset.current; nameEl.classList.remove("previewing"); },
    },
  });
  paletteColors(ref).then(async (colors) => {
    const [r, g, b] = averageColor(colors);
    btn.style.backgroundColor = `rgb(${r},${g},${b})`;
    const icon = await swatchIcon(colors);
    if (icon) { btn.style.backgroundImage = `url(${icon})`; btn.classList.add("swatch"); }
  });
  return btn;
}

// The palette icon (config.paletteIcon, an 8x8 picture drawn in the grey tones) recoloured
// with a palette, so each button shows the palette's real shades. Non-grey pixels (the
// frame) stay as drawn. Cached per palette.
const swatchCache = new Map();
async function swatchIcon(colors) {
  if (!config.paletteIcon) return null;
  const k = colors.map((c) => c.join(",")).join("|");
  if (!swatchCache.has(k)) swatchCache.set(k, (async () => {
    const im = await loadImageData(config.paletteIcon);
    if (!im) return null;
    const c = document.createElement("canvas");
    c.width = im.w; c.height = im.h;
    c.getContext("2d", CPU_CANVAS).putImageData(new ImageData(C.recolor(im.data, colors, lut), im.w, im.h), 0, 0);
    return c.toDataURL();
  })());
  return swatchCache.get(k);
}

// The base palette (assets/palettes/base.png, the grey tone key) is offered in every
// colour row: picking it leaves a part in its drawn greys. Alternates (Base Black) come with it.
const BASE_SET = "_base";
// Base and the player's own palettes (palette maker) are offered in every category.
const withBase = (list) => [...list, ...(paletteCats[BASE_SET] || []), ...(paletteCats[CUSTOM_SET] || [])];
function registerCustom() {
  paletteCats[CUSTOM_SET] = loadCustom().map((p) => ({ id: p.id, name: p.name, cat: CUSTOM_SET, colors: p.colors, saved: p }));
}

// The left eye's palette: undefined = same as the right eye, null = unpainted.
// Fixed-colour map with the eye whites (sclera key) set to a palette's average colour.
async function scleraFixed(ref, shade = 0) {
  const colors = await paletteColors(ref);
  const avg = averageColor(colors);
  const end = shade < 0 ? colors[0] : colors[colors.length - 1];
  const t = Math.min(1, Math.abs(shade) / MAX_SHADE);
  const [r, g, b] = end ? avg.map((v, i) => Math.round(v + (end[i] - v) * t)) : avg;
  const hex = "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  return C.buildFixedColors({ ...(config.fixedColors ?? C.DEFAULT_FIXED_COLORS), [config.sclera?.key ?? "#ff0000"]: hex });
}

// The left eye's sclera: undefined = same as the right, null = unpainted.
const sclera2Of = (item) => (item.scleraPal2 === undefined ? item.scleraPal : item.scleraPal2);

const pal2Of = (item) => (item.pal2 === undefined ? item.pal : item.pal2);

// "Different brow on each side": the main grid then picks the right side and a second
// grid here picks the left side.
function sidePartControl(cat, item) {
  const wrap = el("div", { class: "side-part" });
  const box = el("input", {
    type: "checkbox", id: "side-part-tick", checked: item.part2 !== undefined,
    on: { change: () => { item.part2 = box.checked ? item.part : undefined; changed(); } },
  });
  wrap.append(el("div", { class: "hetero" }, el("label", { class: "hetero-label", for: "side-part-tick" }, box,
    el("span", {}, `Different ${cat.label.toLowerCase().replace(/s$/, "")} on each side`))));
  if (item.part2 === undefined) return wrap;

  const crop = CROPS[focusName(cat)] || CROPS.full;
  wrap.append(el("div", { class: "palettes-head hetero-head" },
    el("h3", {}, "Left side"), el("span", { class: "palette-name" }, findPart(cat, item.part2)?.name ?? "")));
  const grid = el("div", { class: "parts-grid side-grid" });
  const token = thumbToken;
  for (const p of cat.parts) {
    const cv = el("canvas", { width: crop.w, height: crop.h });
    grid.append(el("button", {
      type: "button", class: "tile" + (p.id === item.part2 ? " selected" : ""), title: p.name, "aria-label": `Left side: ${p.name}`,
      "aria-pressed": String(p.id === item.part2),
      on: { click: () => { item.part2 = p.id; pendingReaction = cat.key; changed(); } },
    }, cv));
    const sel = cloneSel();
    for (const key of Object.keys(sel)) if (catByKey.get(key)?.group !== "body") delete sel[key];
    sel[cat.key][0].part2 = p.id;
    composeSelection(sel).then((skin) => {
      if (token !== thumbToken) return;
      const front = C.frontView(skin, state.model === "slim");
      cv.getContext("2d", CPU_CANVAS).putImageData(new ImageData(front, C.FRONT_W, C.FRONT_H), -crop.x, -crop.y, crop.x, crop.y, crop.w, crop.h);
    });
  }
  wrap.append(grid);
  return wrap;
}

// "Individual skin tone": stop following the shared skin tone. Arms and legs can then also
// take a different tone on each side.
function ownToneControl(cat, item, own, ownKey) {
  const wrap = el("div", { class: "own-tone" });
  const set = paletteSet(cat.key);
  const tick = (id, text, checked, onChange) => {
    const box = el("input", { type: "checkbox", id, checked, on: { change: () => onChange(box.checked) } });
    return el("div", { class: "hetero" }, el("label", { class: "hetero-label", for: id }, box, el("span", {}, text)));
  };
  wrap.append(tick("own-tone-tick", "Individual skin tone", !!item.ownTone, (on) => {
    item.ownTone = on;
    if (!on) { item.pal = state.linked[set] ?? defaultPalette(cat.key); item.sideTones = false; }
    changed();
  }));
  if (!(cat.limbSides && item.ownTone)) return wrap;

  const word = { arms: "arm", legs: "leg" }[cat.limbSides];
  wrap.append(tick("side-tone-tick", "Different tone for each side", !!item.sideTones, (on) => {
    item.sideTones = on;
    if (on && item.palL === undefined) item.palL = item.pal;
    changed();
  }));
  if (!item.sideTones) return wrap;

  const activeL = item.palL === undefined ? item.pal : item.palL;
  const current = paletteLabel(activeL);
  const nameEl = el("span", { class: "palette-name", "data-current": current, title: current }, current);
  const pickL = (ref) => { item.palL = ref; changed(); };
  wrap.append(el("div", { class: "palettes-head hetero-head" }, el("h3", {}, `Left ${word}`), nameEl));
  const row = el("div", { class: "gem-row" });
  for (const p of own) row.append(gem({ cat: p.cat ?? ownKey, id: p.id }, p.name, activeL, nameEl, pickL));
  wrap.append(row);
  wrap.append(moreColours(ownKey, activeL, nameEl, pickL, "morePalettesL"));
  return wrap;
}

// ---------- palette maker ----------
// "＋ New palette" (and "Edit" when the current colour is one of the player's own) under
// the colour row. Saved palettes then appear in every category's colours.
function customPaletteControls(item) {
  const saved = paletteCats[CUSTOM_SET] || [];
  const wrap = el("div", { class: "custom-palettes" });
  const full = saved.length >= MAX_CUSTOM;
  wrap.append(el("button", {
    type: "button", class: "maker-open", disabled: full,
    title: full ? `You have ${MAX_CUSTOM} saved palettes; delete one to make another` : "Make your own palette from one colour",
    on: { click: () => openPaletteMaker(null) },
  }, full ? `Palettes full (${MAX_CUSTOM}/${MAX_CUSTOM})` : "＋ New palette"));
  const mine = item.pal?.cat === CUSTOM_SET && saved.find((p) => p.id === item.pal.id);
  if (mine) {
    wrap.append(el("button", { type: "button", class: "maker-open", on: { click: () => openPaletteMaker(mine.saved) } },
      `Edit ${mine.name}`));
  }
  return wrap;
}

function openPaletteMaker(existing) {
  openMaker({
    existing, count: (paletteCats[CUSTOM_SET] || []).length, swatch: swatchIcon,
    // colours the creator watches for in the art (eye-white key, shadower blues)
    isProtected: (packed) => !!(fixedColors?.has(packed) || shadowerSlots?.has(packed)),
    onSave: (p) => {
      const list = loadCustom();
      const at = list.findIndex((x) => x.id === p.id);
      if (at >= 0) list[at] = p; else list.push(p);
      if (!saveCustom(list)) { console.warn("Couldn't save the palette (browser storage unavailable)"); }
      registerCustom();
      swatchCache.clear();
      if (at < 0) pickPalette({ cat: CUSTOM_SET, id: p.id });   // new: use it straight away
      else changed();
    },
    onDelete: (p) => {
      saveCustom(loadCustom().filter((x) => x.id !== p.id));
      registerCustom();
      forgetPalette({ cat: CUSTOM_SET, id: p.id });
      changed();
    },
  });
}

// After a palette is deleted, anything using it falls back: a part's main colour to its
// category default, a linked set (skin) to its first palette, secondary colours to "same
// as the main colour".
function forgetPalette(ref) {
  const gone = (r) => r && r.cat === ref.cat && r.id === ref.id;
  for (const [set, r] of Object.entries(state.linked)) if (gone(r)) delete state.linked[set];
  for (const [key, items] of Object.entries(state.sel)) {
    for (const i of items) {
      if (gone(i.pal)) i.pal = isLinked(key) && !i.ownTone ? (state.linked[paletteSet(key)] ?? defaultPalette(key)) : defaultPalette(key);
      for (const k of ["pal2", "palL", "scleraPal", "scleraPal2"]) if (gone(i[k])) i[k] = undefined;
      for (const l of Object.values(i.layers || {})) if (gone(l.pal)) l.pal = undefined;
    }
  }
}

// Extra colour layers for the chosen part (hair highlights and temples): a tick for each
// the part has, then its own colour and shade once ticked.
function partLayersControl(cat, item, own, ownKey) {
  const wrap = el("div", { class: "part-layers" });
  const part = findPart(cat, item.part);
  if (!part?.layers) return wrap;
  for (const [name, cfg] of Object.entries(cat.layers)) {
    const art = part.layers[name];
    if (!art) continue;
    item.layers ??= {};
    const layer = (item.layers[name] ??= { on: false, shade: 0 });
    const id = `layer-tick-${name}`;
    const box = el("input", {
      type: "checkbox", id, checked: !!layer.on,
      on: {
        change: async () => {
          layer.on = box.checked;
          if (layer.on && !layer.pal) layer.pal = await startingLayerPalette(cfg.start, own, ownKey, item.pal);
          changed();
        },
      },
    });
    const sec = el("div", { class: "hetero part-layer" },
      el("label", { class: "hetero-label", for: id }, box, el("span", {}, cfg.label || pretty(name))));
    wrap.append(sec);
    if (!layer.on) continue;
    const current = paletteLabel(layer.pal ?? item.pal);
    const nameEl = el("span", { class: "palette-name", "data-current": current, title: current }, current);
    const onPick = (ref) => { layer.pal = ref; changed(); };
    sec.append(el("div", { class: "palettes-head hetero-head" }, el("h3", {}, `${cfg.label || pretty(name)} colour`), nameEl));
    const row = el("div", { class: "gem-row" });
    for (const p of own) row.append(gem({ cat: p.cat ?? ownKey, id: p.id }, p.name, layer.pal ?? item.pal, nameEl, onPick));
    sec.append(row, moreColours(ownKey, layer.pal ?? item.pal, nameEl, onPick, `moreLayer_${name}`));
    const ctl = adjustControl({
      title: `${cfg.label || pretty(name)} shade`, ends: ["Darker", "Lighter"], text: shadeText,
      keys: ["shade", "shade"], cat: {}, item: layer, min: -MAX_SHADE, max: MAX_SHADE,
      splitKey: `layer_${name}`, forceSplit: false,
    });
    sec.append(ctl);
    partPixels({ classic: art.file, slim: art.file, v: art.v }).then((px) => {
      if (!px || !ctl.isConnected) return;
      const range = C.shadeRange(C.usedSlots(px, lut, fixedColors), tones.length);
      ctl.setRange(range.min, range.max);
    });
  }
  return wrap;
}

// Colour a newly ticked layer starts on, so it stands out from the hair: "lightest"
// (highlights) or "greyest", the least saturated (temples going grey).
async function startingLayerPalette(rule, own, ownKey, fallback) {
  own = own.filter((p) => p.cat !== BASE_SET);   // the plain grey Base isn't a hair colour
  if (!own.length) return fallback;
  const scored = await Promise.all(own.map(async (p) => {
    const [r, g, b] = averageColor(await colorsOf(p));
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    return { p, score: rule === "greyest" ? -sat * 4 + lum / 8 : lum };
  }));
  scored.sort((a, b) => b.score - a.score);
  const pick = scored.find((x) => !sameRef({ cat: x.p.cat ?? ownKey, id: x.p.id }, fallback)) || scored[0];
  return { cat: pick.p.cat ?? ownKey, id: pick.p.id };
}

// Position slider for markings: slides the part up or down the body part it's drawn on
// (head, torso, arms, legs). The range comes from the art, so it never leaves that part.
function slideControl(cat, item) {
  const wrap = el("div", { class: "slide-position" });
  const part = findPart(cat, item.part);
  if (!part) return wrap;
  partPixels(part).then((px) => {
    if (!px || !wrap.isConnected) return;
    const range = C.bandShiftRange(px, state.model === "slim");
    if (!range) return;
    item.slide = Math.max(range.min, Math.min(range.max, item.slide || 0));
    wrap.append(adjustControl({
      title: "Position", ends: ["Up", "Down"], text: positionText,
      keys: ["slide", "slide"], cat: {}, item, min: range.min, max: range.max,
      splitKey: "slide", forceSplit: false,
    }));
  });
  return wrap;
}

// Mirror: flips the part left <-> right around the character.
function mirrorControl(item) {
  const box = el("input", {
    type: "checkbox", id: "mirror-tick", checked: !!item.mirrored,
    on: { change: () => { item.mirrored = box.checked; changed(); } },
  });
  return el("div", { class: "hetero" },
    el("label", { class: "hetero-label", for: "mirror-tick" }, box, el("span", {}, "Mirror")));
}

// "Worn on": for a part drawn on just one arm or leg, wear it as drawn, on the other
// side instead, or on both. Only shown when the part really is one-sided.
function limbSideControl(cat, item) {
  const wrap = el("div", { class: "limb-side" });
  const part = findPart(cat, item.part);
  if (!part) return wrap;
  partPixels(part).then((px) => {
    if (!px || !wrap.isConnected) return;
    const sides = C.oneSidedLimbs(px);
    const kinds = Object.keys(sides);
    if (!kinds.length) return;
    const noun = kinds.length === 2 ? "limb" : kinds[0] === "arms" ? "arm" : "leg";
    const drawn = sides[kinds[0]], other = drawn === "right" ? "left" : "right";
    const cap = (w) => w[0].toUpperCase() + w.slice(1);
    const seg = el("div", { class: "seg", role: "group", "aria-label": "Worn on" });
    for (const [mode, label] of [[undefined, `${cap(drawn)} ${noun}`], ["swap", `${cap(other)} ${noun}`], ["copy", `Both ${noun}s`]]) {
      seg.append(el("button", {
        type: "button", class: "seg-btn" + (item.limbMode === mode ? " active" : ""),
        on: { click: () => { item.limbMode = mode; changed(); } },
      }, label));
    }
    wrap.append(el("div", { class: "palettes-head" }, el("h3", {}, "Worn on")), seg);
  });
  return wrap;
}

// Position slider for arm/leg accessories (bangles, anklets): slides the piece anywhere
// up or down the limb. The range comes from the art, so a band drawn at the wrist can
// travel up to the shoulder. Only shown for parts with something on an arm or leg.
function limbPositionControl(cat, item) {
  const wrap = el("div", { class: "limb-position" });
  const part = findPart(cat, item.part);
  if (!part) return wrap;
  partPixels(part).then((px) => {
    if (!px || !wrap.isConnected) return;
    const range = C.limbShiftRange(px);
    if (!range || range.min === range.max) return;
    const clamp = (v) => Math.max(range.min, Math.min(range.max, v || 0));
    item.limbOffset = clamp(item.limbOffset);
    // Worn on both sides: a slider for each side, so the pair needn't match.
    const both = cat.limbSides0 && item.limbMode === "copy";
    let sideLabels;
    if (both) {
      item.limbOffset2 = clamp(item.limbOffset2 ?? item.limbOffset);
      const sides = C.oneSidedLimbs(px), kind = Object.keys(sides)[0];
      const noun = kind === "arms" ? "arm" : "leg", drawn = sides[kind];
      const other = drawn === "right" ? "left" : "right";
      const cap = (w) => w[0].toUpperCase() + w.slice(1);
      sideLabels = [`${cap(drawn)} ${noun}`, `${cap(other)} ${noun}`];
    }
    wrap.append(adjustControl({
      title: "Position", ends: ["Up", "Down"], text: positionText,
      keys: ["limbOffset", "limbOffset2"], cat, item, min: range.min, max: range.max,
      splitKey: "limbPosition", forceSplit: both, sideLabels,
    }));
  });
  return wrap;
}

// "Show over hair" (ears): ears poke out through hair and facial hair instead of
// being hidden under them. Hats still cover them.
function overHairControl(item) {
  const box = el("input", {
    type: "checkbox", id: "over-hair-tick", checked: !!item.overHair,
    on: { change: () => { item.overHair = box.checked; changed(); } },
  });
  return el("div", { class: "hetero" },
    el("label", { class: "hetero-label", for: "over-hair-tick" }, box, el("span", {}, "Show over hair")));
}

// "Inflate chest": the chest stands out from the torso (copied onto the outer layer).
function inflateChestControl(item) {
  const box = el("input", {
    type: "checkbox", id: "inflate-chest-tick", checked: !!item.inflateChest,
    on: { change: () => { item.inflateChest = box.checked; changed(); } },
  });
  return el("div", { class: "hetero" },
    el("label", { class: "hetero-label", for: "inflate-chest-tick" }, box, el("span", {}, "Inflate chest")));
}

// "Show on top": this accessory renders above everything, including outer-layer parts
// like beards that would otherwise cover it. Off by default (a necklace sits under a beard).
function onTopControl(item) {
  const box = el("input", {
    type: "checkbox", id: "on-top-tick", checked: !!item.onTop,
    on: { change: () => { item.onTop = box.checked; changed(); } },
  });
  return el("div", { class: "hetero" },
    el("label", { class: "hetero-label", for: "on-top-tick" }, box, el("span", {}, "Show on top")));
}

// Heterochromia: a tick box, and when ticked a second row of colours for the other eye.
function heteroControl(cat, item, own, ownKey) {
  const wrap = el("div", { class: "hetero" });
  const box = el("input", {
    type: "checkbox", checked: !!item.hetero, id: "hetero-tick",
    on: {
      change: () => {
        item.hetero = box.checked;
        if (item.hetero && !item.pal2) {
          // start the other eye on the next palette along, so the difference shows at once
          const i = own.findIndex((p) => p.id === item.pal?.id);
          const next = own[(i + 1) % own.length];
          item.pal2 = next ? { cat: ownKey, id: next.id } : item.pal;
        }
        changed();
      },
    },
  });
  wrap.append(el("label", { class: "hetero-label", for: "hetero-tick" }, box, el("span", {}, "Heterochromia")));
  if (item.hetero) {
    const current = paletteLabel(pal2Of(item));
    const nameEl = el("span", { class: "palette-name", "data-current": current, title: current }, current);
    const pick2 = (ref) => { item.pal2 = ref; changed(); };
    wrap.append(el("div", { class: "palettes-head hetero-head" }, el("h3", {}, "Left eye"), nameEl));
    const row = el("div", { class: "gem-row" });
    for (const p of own) row.append(gem({ cat: p.cat ?? ownKey, id: p.id }, p.name, pal2Of(item), nameEl, pick2));
    wrap.append(row);
    wrap.append(moreColours(ownKey, pal2Of(item), nameEl, pick2, "morePalettes2"));
  }
  return wrap;
}

// "Colour sclera": a tick, and when ticked a third colour section for the eye whites.
// The whites take the chosen palette's average colour (what its gem shows).
function scleraControl(cat, item, own, ownKey) {
  const wrap = el("div", { class: "hetero sclera" });
  const box = el("input", {
    type: "checkbox", id: "sclera-tick", checked: !!item.scleraOn,
    on: {
      change: async () => {
        item.scleraOn = box.checked;
        if (item.scleraOn && item.scleraPal === undefined && own.length) {
          // start on the lightest palette, the closest to plain white
          const light = await Promise.all(own.map(async (p) => {
            const [r, g, b] = averageColor(await colorsOf(p));
            return [0.2126 * r + 0.7152 * g + 0.0722 * b, p];
          }));
          light.sort((a, b) => b[0] - a[0]);
          item.scleraPal = { cat: ownKey, id: light[0][1].id };
        }
        changed();
      },
    },
  });
  wrap.append(el("label", { class: "hetero-label", for: "sclera-tick" }, box, el("span", {}, "Colour sclera")));
  if (!item.scleraOn) return wrap;

  const perEye = cat.heterochromia && item.hetero;
  const split = perEye && state.split.sclera;
  const section = (title, activeRef, onPick, flagKey, toggle) => {
    const current = paletteLabel(activeRef);
    const nameEl = el("span", { class: "palette-name", "data-current": current, title: current }, current);
    const h3 = el("h3", {}, title);
    if (toggle) h3.append(toggle);
    wrap.append(el("div", { class: "palettes-head hetero-head" }, h3, nameEl));
    const row = el("div", { class: "gem-row" });
    for (const p of own) row.append(gem({ cat: p.cat ?? ownKey, id: p.id }, p.name, activeRef, nameEl, onPick));
    wrap.append(row);
    wrap.append(moreColours(ownKey, activeRef, nameEl, onPick, flagKey));
  };
  const toggle = perEye ? el("button", {
    type: "button", class: "split-toggle", "aria-expanded": String(!!split),
    title: split ? "One colour for both scleras" : "Colour each sclera separately",
    on: { click: () => { state.split.sclera = !split; renderPalettes(); } },
  }, split ? "▴" : "▾") : null;

  if (split) {
    section("Right sclera", item.scleraPal, (ref) => { item.scleraPal = ref; changed(); }, "morePalettes3", toggle);
    section("Left sclera", sclera2Of(item), (ref) => { item.scleraPal2 = ref; changed(); }, "morePalettes4");
  } else {
    // one choice for both whites
    section("Sclera", item.scleraPal, (ref) => { item.scleraPal = ref; item.scleraPal2 = undefined; changed(); }, "morePalettes3", toggle);
  }
  wrap.append(adjustControl({
    title: "Sclera shade", ends: ["Darker", "Lighter"], text: scleraShadeText,
    keys: ["scleraShade", "scleraShade2"], cat, item, min: -MAX_SHADE, max: MAX_SHADE, splitKey: "sclera",
  }));
  return wrap;
}

const MAX_SHADE = 7;
const scleraShadeText = (v) => (v === 0 ? "Palette average" : v < 0 ? `Darker ${-v}` : `Lighter ${v}`);
const shadeText = (v) => (v === 0 ? "As drawn" : v < 0 ? `Darker ${-v}` : `Lighter ${v}`);

// Slides the part along its palette: lighter or darker shades of the same colours.
function shadeControl(cat, item) {
  const ctl = adjustControl({
    title: "Shade", ends: ["Darker", "Lighter"], text: shadeText,
    keys: ["shade", "shade2"], cat, item, min: -MAX_SHADE, max: MAX_SHADE, splitKey: "shade",
  });
  // Limit the range to what this part can take before collapsing to one tone.
  const part = findPart(cat, item.part);
  if (part) partPixels(part).then((pixels) => {
    if (!pixels || !ctl.isConnected) return;
    const range = C.shadeRange(C.usedSlots(pixels, lut, fixedColors), tones.length);
    ctl.setRange(range.min, range.max);
  });
  return ctl;
}

const positionText = (v) => (v === 0 ? "As drawn" : v < 0 ? `Up ${-v}` : `Down ${v}`);

// Nudges the part up or down inside the face (e.g. eye height).
function positionControl(cat, item) {
  const wrap = el("div", {});
  if (cat.sideSplit) {
    // e.g. eyebrows: a tick to move each side on its own (expressions)
    const box = el("input", {
      type: "checkbox", id: "side-split-tick", checked: !!item.sideSplit,
      on: { change: () => { item.sideSplit = box.checked; if (!box.checked) item.offset2 = item.offset; changed(); } },
    });
    wrap.append(el("div", { class: "hetero" },
      el("label", { class: "hetero-label", for: "side-split-tick" }, box, el("span", {}, "Move each brow separately"))));
  }
  wrap.append(adjustControl({
    title: "Position", ends: ["Up", "Down"], text: positionText,
    keys: ["offset", "offset2"], cat, item, min: cat.position.min, max: cat.position.max, splitKey: "position",
    forceSplit: cat.sideSplit ? !!item.sideSplit : undefined,
    sideLabels: cat.sideSplit ? ["Right brow", "Left brow"] : undefined,
  }));
  if (cat.followsPosition || cats.some((c) => c.followsPosition === cat.key)) wrap.append(followControl(cat));
  return wrap;
}

// "Eyebrows move with eyes": shown on both the eyes and the eyebrows panels.
function followControl(cat) {
  const follower = cat.followsPosition ? cat : cats.find((c) => c.followsPosition === cat.key);
  const leader = catByKey.get(follower.followsPosition);
  const box = el("input", {
    type: "checkbox", id: "follow-tick", checked: state.followPosition !== false,
    on: { change: () => { state.followPosition = box.checked; changed(); } },
  });
  return el("div", { class: "hetero" },
    el("label", { class: "hetero-label", for: "follow-tick" }, box,
      el("span", {}, `${follower.label} move with ${leader.label.toLowerCase()}`)));
}

// A labelled slider. With heterochromia on it gains a ▾ toggle that splits it into a
// Right eye and Left eye slider (keys[0] = right eye, keys[1] = left eye).
function adjustControl({ title, ends, text, keys, cat, item, min, max, splitKey,
  forceSplit, sideLabels = ["Right eye", "Left eye"] }) {
  // forceSplit (a tick elsewhere) shows the two sliders with no ▾ arrow.
  const perEye = forceSplit === undefined && cat.heterochromia && item.hetero;
  const split = forceSplit ?? (perEye && state.split[splitKey]);
  const sliders = [];
  const get = (k) => item[k] ?? item[keys[0]] ?? 0;

  const makeSlider = (label, readKey, writeKeys) => {
    const value = el("span", { class: "shade-value" }, text(get(readKey)));
    const input = el("input", {
      type: "range", min, max, step: 1, value: get(readKey),
      class: "shade-slider", "aria-label": label,
      on: {
        input: () => {
          for (const k of writeKeys) item[k] = Number(input.value);
          value.textContent = text(Number(input.value));
          save();
          updatePreview();
        },
        change: () => renderParts(),
      },
    });
    sliders.push({ input, value, readKey, writeKeys });
    return { input, value };
  };

  const wrap = el("div", { class: "shade" });
  const head = el("div", { class: "shade-head" });
  const titleEl = el("h3", {}, title);
  if (perEye) {
    titleEl.append(el("button", {
      type: "button", class: "split-toggle", "aria-expanded": String(!!split),
      title: split ? "Adjust both eyes together" : "Adjust each eye separately",
      on: { click: () => { state.split[splitKey] = !split; renderPalettes(); } },
    }, split ? "▴" : "▾"));
  }
  head.append(titleEl);
  wrap.append(head);

  const row = (input, label) => el("div", { class: "shade-row" },
    el("span", { class: "shade-end", "aria-hidden": "true" }, ends[0]), input,
    el("span", { class: "shade-end", "aria-hidden": "true" }, ends[1]));

  if (split) {
    for (const [label, key] of [[sideLabels[0], keys[0]], [sideLabels[1], keys[1]]]) {
      const { input, value } = makeSlider(`${title}, ${label}`, key, [key]);
      wrap.append(el("div", { class: "shade-sub" }, el("span", { class: "shade-sub-label" }, label), value), row(input, label));
    }
  } else {
    const { input, value } = makeSlider(title, keys[0], [keys[0], keys[1]]);
    head.append(value);
    wrap.append(row(input));
  }

  // Narrow the range later (e.g. shade limits) and pull values back inside it.
  wrap.setRange = (lo, hi) => {
    let changedAny = false;
    for (const s of sliders) {
      s.input.min = lo; s.input.max = hi;
      s.input.disabled = lo === hi;
      for (const k of s.writeKeys) {
        const v = item[k] ?? 0;
        const c = Math.max(lo, Math.min(hi, v));
        if (c !== v) { item[k] = c; changedAny = true; }
      }
      s.input.value = get(s.readKey);
      s.value.textContent = text(get(s.readKey));
    }
    if (changedAny) { save(); updatePreview(); }
  };
  return wrap;
}

function followLabel(set) {
  const label = config.paletteSets?.[set]?.label ?? pretty(set);
  return `Match ${label.replace(/s$/, "").toLowerCase()}`;
}

function paletteLabel(ref) {
  if (!ref) return "Unpainted";
  if (ref.follow) return `${followLabel(ref.follow)} (${findPalette(ref)?.name ?? "none"})`;
  return findPalette(ref)?.name ?? "";
}

// Classic/Slim arm width: lives in the Arms tab.
function armWidthControl() {
  const seg = el("div", { class: "seg", role: "group", "aria-label": "Arm width" });
  for (const [model, label] of [["classic", "Classic (4px)"], ["slim", "Slim (3px)"]]) {
    seg.append(el("button", {
      type: "button", class: "seg-btn" + (state.model === model ? " active" : ""), "data-model": model,
      on: { click: () => setModel(model) },
    }, label));
  }
  return el("div", { class: "arm-width" },
    el("div", { class: "palettes-head" }, el("h3", {}, "Arm width")), seg);
}

function renderPalettes() {
  const box = $("#palettes");
  box.replaceChildren();
  const cat = catByKey.get(state.active);
  if (!cat || !cat.parts.length) return;
  if (cat.limbSides === "arms") box.append(armWidthControl());
  const item = focusedItem(cat.key);
  if (!item) {
    box.append(el("p", { class: "hint" }, "Choose a part to pick its colour."));
    return;
  }

  const current = paletteLabel(item.pal);
  const nameEl = el("span", { class: "palette-name", "data-current": current, title: current }, current);
  const sideWord = { arms: "arm", legs: "leg" }[cat.limbSides];
  const heading = cat.heterochromia && item.hetero ? "Right eye"
    : cat.limbSides && item.ownTone && item.sideTones ? `Right ${sideWord}` : "Colour";
  box.append(el("div", { class: "palettes-head" }, el("h3", {}, heading), nameEl));

  const ownKey = paletteSet(cat.key);
  // "extraPalettes": other sets offered in this category's row too (markings: skin tones)
  const extra = (cat.extraPalettes || []).flatMap((k) => (paletteCats[k] || []).map((p) => ({ ...p, cat: p.cat ?? k })));
  const own = withBase([...(paletteCats[ownKey] || []), ...extra]);
  const row = el("div", { class: "gem-row" });
  if (cat.follows) row.append(gem({ follow: cat.follows }, followLabel(cat.follows), item.pal, nameEl));
  if (own.length) for (const p of own) row.append(gem({ cat: p.cat ?? ownKey, id: p.id }, p.name, item.pal, nameEl));
  else if (!cat.follows) row.append(el("p", { class: "hint" }, `No palettes in ${config.paths?.palettes ?? "palettes"}/${ownKey}/ yet.`));
  box.append(row);
  box.append(customPaletteControls(item));
  if ((cat.heterochromia && item.hetero) || (cat.limbSides && item.ownTone && item.sideTones)) {
    box.append(moreColours(ownKey, item.pal, nameEl, pickPalette, "morePalettes"));
  }
  if (isLinked(cat.key)) box.append(ownToneControl(cat, item, own, ownKey));
  if (cat.sidePart) box.append(sidePartControl(cat, item));
  if (cat.mirror) box.append(mirrorControl(item));
  if (cat.slide) box.append(slideControl(cat, item));
  if (cat.layers) box.append(partLayersControl(cat, item, own, ownKey));
  if (cat.onTopTick) box.append(onTopControl(item));
  if (cat.inflateChest) box.append(inflateChestControl(item));
  if (cat.overHair) box.append(overHairControl(item));
  if (cat.limbSides0) box.append(limbSideControl(cat, item));
  if (cat.limbPosition) box.append(limbPositionControl(cat, item));
  if (cat.heterochromia) box.append(heteroControl(cat, item, own, ownKey));
  if (cat.sclera) box.append(scleraControl(cat, item, own, ownKey));
  if (cat.shade) box.append(shadeControl(cat, item));
  if (cat.position) box.append(positionControl(cat, item));

  if (isLinked(cat.key) && !item.ownTone) {
    const sharers = cats.filter((c) => c.parts.length && paletteSet(c.key) === ownKey
      && !selOf(c.key).some((i) => i.ownTone)).map((c) => c.label);
    const setLabel = config.paletteSets[ownKey].label || pretty(ownKey);
    box.append(el("p", { class: "hint" }, `${setLabel} are shared by ${sharers.join(", ")}. `
      + `Tick Individual skin tone to colour ${cat.label} separately.`));
  }

  if (!(cat.heterochromia && item.hetero) && !(cat.limbSides && item.ownTone && item.sideTones)) {
    box.append(moreColours(ownKey, item.pal, nameEl, pickPalette, "morePalettes"));
  }
}

// "More colours ▾": palettes from every other category. Each eye gets its own with
// heterochromia on, so flagKey says which open/closed state to use.
function moreColours(ownKey, activeRef, nameEl, onPick, flagKey) {
  const wrap = el("div", { class: "more-colours" });
  const open = !!state[flagKey];
  const rank = (k) => { const i = cats.findIndex((c) => c.key === k); return i < 0 ? Infinity : i; };
  const otherKeys = Object.keys(paletteCats)
    .filter((k) => k !== ownKey && k !== BASE_SET && k !== CUSTOM_SET && paletteCats[k].length)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  wrap.append(el("button", {
    type: "button", class: "more-toggle", "aria-expanded": String(open),
    on: { click: () => { state[flagKey] = !open; renderPalettes(); } },
  }, open ? "Fewer colours ▴" : "More colours ▾"));
  if (open) {
    for (const key of otherKeys) {
      const label = config.paletteSets?.[key]?.label ?? catByKey.get(key)?.label ?? pretty(key.split("/").at(-1));
      wrap.append(el("div", { class: "more-group-label" }, label));
      const r = el("div", { class: "gem-row" });
      for (const p of paletteCats[key]) r.append(gem({ cat: key, id: p.id }, p.name, activeRef, nameEl, onPick));
      wrap.append(r);
    }
    wrap.append(el("div", { class: "more-group-label" }, "Other"));
    wrap.append(el("div", { class: "gem-row" }, gem(null, "Unpainted", activeRef, nameEl, onPick)));
  }
  return wrap;
}

// ---------- camera: glide to whatever is being edited ----------
// y = height to look at (model spans -16 feet .. 16 head top), zoom = closeness.
const FOCUS = {
  full: { y: 0, zoom: 0.75 },
  head: { y: 10.5, zoom: 1.55 },
  torso: { y: 1, zoom: 0.95 },
  legs: { y: -7, zoom: 0.95 },
  feet: { y: -10, zoom: 1.15 },
};
const FOCUS_BY_NAME = {
  markings: "full",
  head: "head", hair: "head", headwear: "head", eyes: "head", eyebrows: "head", mouths: "head", ears: "head", facial_hair: "head",
  body: "torso", tops: "torso", outerwear: "torso", accessories: "torso", arms: "torso", gloves: "torso",
  legs: "legs", bottoms: "legs", footwear: "feet",
};
// Thumbnail crop of the flat front view (16x32) for each focus.
const CROPS = {
  full: { x: 0, y: 0, w: 16, h: 32 },
  head: { x: 4, y: 0, w: 8, h: 8 },
  torso: { x: 0, y: 8, w: 16, h: 12 },
  legs: { x: 2, y: 20, w: 12, h: 12 },
  feet: { x: 2, y: 24, w: 12, h: 8 },
};
const focusName = (cat) => (cat && (FOCUS[cat.focus] ? cat.focus : FOCUS_BY_NAME[cat.key.split("/").at(-1)])) || "full";

let camGoal = FOCUS.full;
let camFrame = 0;
const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");

function focusCamera(cat) {
  camGoal = FOCUS[focusName(cat)];
  if (viewer && !camFrame) camFrame = requestAnimationFrame(stepCamera);
}

function stepCamera() {
  camFrame = 0;
  if (!viewer) return;
  const cam = viewer.camera;
  const target = viewer.controls.target;
  const goalDist = 4.5 + 16.5 / Math.tan((cam.fov * Math.PI) / 360) / camGoal.zoom;
  const k = reduceMotion?.matches ? 1 : 0.09;

  const dy = (camGoal.y - target.y) * k;
  target.y += dy;
  cam.position.y += dy;

  const offset = cam.position.clone().sub(target);
  const dist = offset.length();
  const nextDist = dist + (goalDist - dist) * k;
  cam.position.copy(target).add(offset.multiplyScalar(nextDist / dist));
  viewer.controls.update();

  if (Math.abs(camGoal.y - target.y) > 0.02 || Math.abs(goalDist - nextDist) > 0.05) {
    camFrame = requestAnimationFrame(stepCamera);
  }
}

// ---------- preview ----------
const skinCanvas = document.createElement("canvas");
// Not in the page, so the document-level listener can't see it: if it's wiped anyway, redraw.
skinCanvas.addEventListener("contextrestored", () => redrawAll());
skinCanvas.width = C.SKIN_W; skinCanvas.height = C.SKIN_H;
let viewer = null;
let motion = null;            // "checking itself out" animation controller
let pendingReaction = null;   // category key to react to once the new skin is shown
let previewToken = 0;

async function updatePreview() {
  const token = ++previewToken;
  const hover = state.hover && catByKey.get(state.hover.cat);
  const sel = hover ? selWith(hover, state.hover.part) : state.sel;
  const skin = await composeSelection(sel);
  if (token !== previewToken) return;
  lastSkin = skin;
  const img = new ImageData(skin, C.SKIN_W, C.SKIN_H);
  skinCanvas.getContext("2d", CPU_CANVAS).putImageData(img, 0, 0);
  $("#flat").getContext("2d", CPU_CANVAS).putImageData(img, 0, 0);
  if (viewer) viewer.loadSkin(skinCanvas, { model: state.model === "slim" ? "slim" : "default" });
  if (pendingReaction && motion && state.view === "3d") motion.react(pendingReaction);
  pendingReaction = null;
  $("#model-note").hidden = state.model !== "slim";
}

function setupViewer() {
  const canvas = $("#viewer");
  const msg = $("#viewer-msg");
  if (!window.skinview3d) {
    msg.textContent = "The 3D model couldn't load, so here's the flat texture instead.";
    msg.hidden = false;
    setView("2d");
    return;
  }
  try {
    viewer = new skinview3d.SkinViewer({ canvas, width: 300, height: 400 });
    motion = createCheckOutAnimation(skinview3d);
    viewer.animation = motion.animation;
    applyModelMode();
    if (config.props) {
      props = createProps(viewer, config.props, { holdingPose });
      const draw = viewer.render.bind(viewer);
      viewer.render = () => { props.armPose(); draw(); };
      for (const side of ["right", "left"]) if (modelSettings.props[side]) props.set(side, modelSettings.props[side]);
    }
    if (config.armor) {
      armor = createArmor(viewer, config.armor);
      armor.apply(modelSettings.armor);
    }
    // The legs overlap slightly (skinview3d puts them at x = ±1.9), so along that strip
    // their front, back and bottom faces share a plane and flicker ("z-fighting"), as in
    // vanilla. Break the tie on the right leg without changing how big it looks: the skin
    // layer moves 0.02 px forward and down (same size), and the trouser layer grows 0.4%
    // from its own centre (about 0.02 px per side).
    const leg = viewer.playerObject.skin.rightLeg;
    leg.innerLayer.position.z += 0.02;
    leg.innerLayer.position.y -= 0.02;
    leg.outerLayer.scale.set(1.004, 1.004, 1.004);
    viewer.zoom = FOCUS.full.zoom;
    viewer.controls.enablePan = false;
    viewer.controls.minDistance = 14;
    viewer.controls.maxDistance = 90;
    viewer.globalLight.intensity = 2.2;
    viewer.cameraLight.intensity = 0.9;
    // Phones drop the 3D graphics context to save memory (often after the tab has been
    // in the background); the model then renders black. Let it come back, then re-send
    // the current skin.
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); console.warn("3D context lost"); });
    canvas.addEventListener("webglcontextrestored", () => { console.warn("3D context restored"); updatePreview(); });
    const stage = $("#stage");
    // The canvas is taller than the stage (it runs under the top and bottom bars), but the
    // view stays framed on the stage: the camera sees the stage's box, plus the extra above
    // and below it.
    const fit = () => {
      canvas.style.width = canvas.style.height = "";   // the size comes from the CSS
      const w = canvas.clientWidth, h = canvas.clientHeight;
      const sw = stage.clientWidth, sh = stage.clientHeight;
      if (!w || !h) return;
      viewer.setSize(w, h);
      canvas.style.width = canvas.style.height = "";   // (setSize writes them in again)
      const cam = viewer.camera;
      if (h > sh + 1 && sh > 0) {
        cam.aspect = sw / sh;
        cam.setViewOffset(sw, sh, 0, canvas.offsetTop, w, h);
      } else if (cam.view) cam.clearViewOffset();
      cam.updateProjectionMatrix();
    };
    new ResizeObserver(fit).observe(stage);
    fit();
    // The world behind the character (config "scene"), loaded once the page is up.
    if (config.scene?.file && env.world) setTimeout(startWorld, 300);
  } catch (err) {
    console.warn("3D viewer failed", err);
    viewer = null;
    msg.textContent = "This browser can't show the 3D model, so here's the flat texture instead.";
    msg.hidden = false;
    setView("2d");
  }
}

function setView(view) {
  state.view = view;
  for (const b of document.querySelectorAll("[data-view]")) b.classList.toggle("active", b.dataset.view === view);
  $("#viewer").hidden = view !== "3d";
  $("#flat").hidden = view !== "2d";
  if (view === "3d") $("#viewer-msg").hidden = !!viewer;
}

function setModel(model) {
  state.model = model;
  for (const b of document.querySelectorAll("[data-model]")) b.classList.toggle("active", b.dataset.model === model);
  changed();
}

// The download is encoded straight from the composed pixels (js/png.js), not read back
// from the canvas, so privacy browsers can't nudge its colours. Canvas only as fallback.
let lastSkin = null;
// The recipe stored inside every downloaded skin, so importing the file brings the
// character back exactly. Custom palettes it uses travel with it.
function currentRecipe() {
  const used = new Set();
  JSON.stringify({ sel: state.sel, linked: state.linked }, (k, v) => {
    if (v && typeof v === "object" && v.cat === CUSTOM_SET) used.add(v.id);
    return v;
  });
  return {
    v: 1, model: state.model, sel: state.sel, linked: state.linked, followPosition: state.followPosition,
    custom: loadCustom().filter((p) => used.has(p.id)),
  };
}

// The skin as a PNG file (with its recipe inside, so Import skin can rebuild it exactly).
async function skinPNG(withRecipe = true) {
  const meta = withRecipe ? { [RECIPE_KEY]: recipeText(currentRecipe()) } : undefined;
  let blob = lastSkin ? await encodePNG(C.SKIN_W, C.SKIN_H, lastSkin, meta).catch(() => null) : null;
  if (!blob) blob = await new Promise((r) => skinCanvas.toBlob(r, "image/png"));
  return blob;
}

// Longest link to hand Discord; past this the recipe is left out of the PNG to keep it short.
const MAX_LINK = 7500;

async function download() {
  // Inside Discord a file can't be saved from its frame: the browser opens a small page with
  // the finished PNG in its link, which saves it straight away.
  if (inDiscord) {
    let link = await pngLink(await skinPNG());
    if (link.length > MAX_LINK) link = await pngLink(await skinPNG(false));
    if (await openExternal(link)) {
      notice("Your skin is downloading in your browser.", [], 5000);
    } else {
      // Discord wouldn't open it: hand over the link instead
      const copied = await copyText(link);
      notice(copied
        ? "Couldn't open your browser from Discord. The link to this skin is copied: paste it into your browser to download it."
        : "Couldn't open your browser from Discord. Open excaliburmc.net/skin_creator in your browser to make and download it there.",
      copied ? [["Copy again", () => copyText(link)], ["OK"]] : [["OK"]]);
    }
    return;
  }
  const blob = await skinPNG();
  const a = el("a", { href: URL.createObjectURL(blob), download: "excalibur_skin.png" });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- importing a skin ----------
// Brief message in the top-centre (reuses the update notice's look); actions are buttons.
function notice(text, actions = [], ms = 0) {
  document.querySelector(".notice")?.remove();
  const box = el("div", { class: "update-notice notice", role: "status" }, el("span", {}, text));
  for (const [label, fn] of actions) box.append(el("button", { type: "button", class: "update-refresh", on: { click: () => { box.remove(); fn?.(); } } }, label));
  document.body.append(box);
  if (ms) setTimeout(() => box.remove(), ms);
  return box;
}

// Load a saved recipe (same shape as what's kept in localStorage) as the current character.
function applySaved(saved) {
  if (Array.isArray(saved.custom) && saved.custom.length) {     // bring its custom palettes along
    const list = loadCustom();
    for (const p of saved.custom) if (p?.id && !list.some((x) => x.id === p.id) && list.length < MAX_CUSTOM) list.push(p);
    saveCustom(list); registerCustom(); swatchCache.clear();
  }
  state.sel = {}; state.focus = {}; state.linked = {}; state.followPosition = true;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ model: saved.model, sel: saved.sel, linked: saved.linked || {},
      followPosition: saved.followPosition, active: state.active }));
  } catch { /* storage blocked */ }
  restore();
  ensureRequired();
  pendingReaction = "*";
  changed();
}

async function importSkin(file) {
  let im = null;
  try {
    const buf = await file.arrayBuffer();
    im = await decodePNG(buf).catch(() => null);
    if (!im) {
      const bmp = await createImageBitmap(new Blob([buf]));
      im = readPixels(bmp, bmp.width, bmp.height);
    }
  } catch { im = null; }
  if (!im) return notice("That file isn't an image the creator can read.", [["OK"]]);
  if (im.w !== 64 || im.h !== 64) return notice(`Skins are 64×64 pixels; this image is ${im.w}×${im.h}.`, [["OK"]]);

  const recipe = readRecipe(im.text);
  if (recipe) { applySaved(recipe); return notice("Skin loaded.", [], 3500); }

  const progress = notice("Rebuilding the skin from its pixels…");
  const savedModel = state.model, savedFollow = state.followPosition;
  let res;
  try {
    state.model = detectModel(im.data);     // part pixels (slim arms) follow the skin's model
    res = await rebuild(im.data, await importContext(), (f) => {
      progress.firstChild.textContent = `Rebuilding the skin from its pixels… ${Math.round(f * 100)}%`;
    });
  } catch (err) { console.warn(err); res = { ok: false }; }
  finally { state.model = savedModel; state.followPosition = savedFollow; }
  progress.remove();
  if (res?.ok) { applySaved(res.result); return notice("Skin rebuilt from its pixels: an exact match.", [], 4000); }
  const why = res?.diff ? `the closest match is ${res.diff} pixel${res.diff > 1 ? "s" : ""} off` : "parts of it don't match anything here";
  notice(`This skin can't be rebuilt exactly (${why}). It may not have been made with the creator, or was edited afterwards.`, [["OK"]]);
}

// Everything the solver needs to know about how the creator draws.
async function importContext() {
  const slim = () => state.model === "slim";
  const scleraKey = parseInt((config.sclera?.key ?? "#ff0000").replace("#", ""), 16);
  const white = fixedColors.get(scleraKey);
  const allPalettes = new Map();
  for (const { ref, colors } of await importPalettes(cats[0])) allPalettes.set(`${ref.cat}/${ref.id}`, colors);
  return {
    cats, partPixels,
    partLayers: async (part) => (await Promise.all(Object.entries(part.layers || {}).map(async ([name, art]) =>
      ({ name, px: await partPixels({ classic: art.file, slim: art.file, v: art.v }) })))).filter((l) => l.px),
    palettesFor: importPalettes, allPalettes,
    ownSets: (cat) => [paletteSet(cat.key), ...(cat.extraPalettes || []), BASE_SET, CUSTOM_SET],
    lut, isGrey: C.isGrey, fixed: fixedColors, shadow: shadowerSlots,
    scleraKey, defaultSclera: white ? (white[0] << 16) | (white[1] << 8) | white[2] : 0xffffff,
    scleraColor: (colors, shade) => {   // as scleraFixed()
      const avg = averageColor(colors);
      const end = shade < 0 ? colors[0] : colors[colors.length - 1];
      const t = Math.min(1, Math.abs(shade) / MAX_SHADE);
      return end ? avg.map((v, i) => Math.round(v + (end[i] - v) * t)) : avg;
    },
    mirror: (px) => C.mirrorSkin(px, slim()),
    face: (px, dy, area) => C.shiftWithinRects(px, dy, C.POSITION_AREAS[area] || C.FACE_RECTS),
    halves: (px) => C.splitFaceHalves(px),
    slide: (px, dy) => C.shiftAlongBands(px, dy, slim()),
    slideRange: (px) => C.bandShiftRange(px, slim()),
    limb: (px, dy) => C.shiftLimbs(px, dy, slim()),
    limbRange: (px) => C.limbShiftRange(px),
    oneSided: (px) => C.oneSidedLimbs(px),
    limbSide: (px, mode, other) => C.moveLimbSide(px, mode, slim(), other),
    limbHalves: (px, kind) => C.splitLimbs(px, kind),
    overlayAbove: (px) => C.overlayAboveIndices(px),
    // draw a candidate exactly as it would look once loaded (its own model, eyebrow
    // setting and shared skin tone, which "match skin tone" parts and shadows take)
    compose: async (sel, { model, followPosition, linked }) => {
      const m = state.model, f = state.followPosition, l = state.linked;
      state.model = model; state.followPosition = followPosition; state.linked = linked || {};
      try { return await composeSelection(sel); } finally { state.model = m; state.followPosition = f; state.linked = l; }
    },
    tidy: tidyRebuilt,
  };
}

// Palettes to try for a category: its own set first, then every other set, Base and the
// player's own.
const importPaletteCache = new Map();
function importPalettes(cat) {
  const own = paletteSet(cat.key);
  if (importPaletteCache.has(own)) return importPaletteCache.get(own);
  const sets = [own, ...(cat.extraPalettes || []), ...Object.keys(paletteCats).filter((k) => k !== own)];
  const seen = new Set(), list = [];
  for (const set of sets) for (const p of paletteCats[set] || []) {
    const key = `${p.cat ?? set}/${p.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ p, ref: { cat: p.cat ?? set, id: p.id } });
  }
  const ready = Promise.all(list.map(async (x) => ({ ref: x.ref, colors: await colorsOf(x.p) })));
  importPaletteCache.set(own, ready);
  return ready;
}

// Turn the solver's picks into a proper selection: the shared skin tone where the body
// parts agree ("Individual skin tone" where they don't), "Match skin tone" for parts
// that follow it, and eyebrow heights relative to the eyes.
function tidyRebuilt({ model, sel, followPosition }) {
  const out = JSON.parse(JSON.stringify(sel));
  const skinSet = SKIN_SET();
  const skinCats = cats.filter((c) => paletteSet(c.key) === skinSet && isLinked(c.key));
  const votes = new Map();
  for (const c of skinCats) for (const it of out[c.key] || []) {
    if (!it.pal) continue;
    const k = JSON.stringify(it.pal);
    votes.set(k, (votes.get(k) || 0) + (c.required ? 10 : 1));
  }
  const top = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
  const linked = top ? JSON.parse(top[0]) : null;
  for (const c of skinCats) for (const it of out[c.key] || []) {
    if (!it.pal) it.pal = linked;
    const leftDiffers = it.palL && !sameRef(it.palL, it.pal);
    if (linked && sameRef(it.pal, linked) && !leftDiffers) { it.pal = linked; delete it.ownTone; delete it.palL; }
    else {
      it.ownTone = true;
      if (leftDiffers) it.sideTones = true; else delete it.palL;
    }
  }
  for (const c of cats) for (const it of out[c.key] || []) {
    if (!it.pal && !c.required) it.pal = defaultPalette(c.key);
    if (c.follows && linked && it.pal && sameRef(it.pal, linked)) it.pal = { follow: c.follows };
  }
  // Eyebrows were found at absolute heights; with "move with the eyes" on, store them
  // relative to the eyes when that stays within the slider's range.
  let follow = followPosition;
  for (const c of cats.filter((x) => x.followsPosition && x.position)) {
    const [eR, eL] = sideOffsets(out, c.followsPosition);
    for (const it of out[c.key] || []) {
      const r = (it.offset || 0) - eR, l = (it.offset2 ?? it.offset ?? 0) - eL;
      const inRange = (v) => v >= c.position.min && v <= c.position.max;
      if (!inRange(r) || !inRange(l)) { follow = false; continue; }
      it.offset = r;
      if (l !== r) { it.sideSplit = true; it.offset2 = l; } else { delete it.sideSplit; delete it.offset2; }
    }
  }
  if (!follow) {   // keep every eyebrow at its absolute height instead
    for (const c of cats.filter((x) => x.followsPosition)) for (const it of out[c.key] || []) {
      const orig = (sel[c.key] || []).find((x) => x.part === it.part);
      if (!orig) continue;
      // (kept within the slider's range, exactly as loading it would)
      const clamp = (v) => (c.position ? Math.max(c.position.min, Math.min(c.position.max, v)) : 0);
      it.offset = clamp(orig.offset || 0);
      if (orig.offset2 !== undefined && orig.offset2 !== orig.offset) { it.sideSplit = true; it.offset2 = clamp(orig.offset2); }
      else { delete it.sideSplit; delete it.offset2; }
    }
  }
  return { model, sel: out, linked: linked ? { [skinSet]: linked } : {}, followPosition: follow };
}

// ---------- environment: the 3D world behind the character, and its time of day ----------
// Time is in Minecraft ticks (0 = sunrise 06:00, 6000 = noon, 12000 = sunset, 18000 = midnight).
// ticks null = follow the visitor's own clock. Unlocked, time runs at Minecraft's speed.
const ENV_KEY = "excalibur-skin-creator:env";
const env = (() => {
  const def = { world: true, locked: true, ticks: null, since: 0 };
  try { return { ...def, ...JSON.parse(localStorage.getItem(ENV_KEY) || "{}") }; } catch { return def; }
})();
const saveEnv = () => { try { localStorage.setItem(ENV_KEY, JSON.stringify(env)); } catch { /* storage blocked */ } };
const hoursToTicks = (h) => Math.round((((h - 6) % 24) + 24) % 24 * 1000);
function currentTicks() {
  if (env.ticks == null) {
    const d = new Date();
    return hoursToTicks(d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600);
  }
  const t = env.locked ? env.ticks : env.ticks + (Date.now() - env.since) / 50;   // 20 ticks a second
  return ((t % 24000) + 24000) % 24000;
}
const envHours = () => (currentTicks() / 1000 + 6) % 24;
const TIME_NAMES = [[0, "Sunrise"], [1000, "Day"], [6000, "Noon"], [12000, "Sunset"], [13000, "Night"], [18000, "Midnight"], [23000, "Sunrise"]];
function timeLabel(t) {
  const h = (t / 1000 + 6) % 24;
  const clock = `${String(Math.floor(h)).padStart(2, "0")}:${String(Math.floor((h % 1) * 60)).padStart(2, "0")}`;
  const name = [...TIME_NAMES].reverse().find(([from]) => t >= from)?.[1] || "Sunrise";
  return `${clock} · ${name}`;
}

let world = null, worldStarting = null;
function startWorld() {
  if (world || worldStarting || !viewer) return worldStarting;
  worldStarting = startScene({ ...config.scene, getHours: envHours }, viewer, $("#stage"))
    .then((ctl) => { world = ctl; if (world && !env.world) world.setEnabled(false); return ctl; })
    .catch((err) => { console.warn("Background scene unavailable", err); return null; })
    .finally(() => { worldStarting = null; });
  return worldStarting;
}

function setupEnvironment() {
  const btn = $("#btn-env"), panel = $("#env-panel");
  if (!btn || !panel) return;
  if (!config.scene?.file) { btn.hidden = true; return; }
  const worldBox = $("#env-world"), lock = $("#env-lock"), range = $("#env-ticks"), num = $("#env-ticks-num");
  const readout = $("#env-time"), clockBtn = $("#env-clock"), timeBox = $("#env-time-box");
  // who made the map (config scene.credit: {text, link})
  const credit = $("#env-credit"), cr = config.scene.credit;
  if (credit && cr?.text) {
    if (cr.link) {
      const a = document.createElement("a");
      a.href = cr.link; a.target = "_blank"; a.rel = "noopener"; a.textContent = cr.text;
      credit.replaceChildren(a);
    } else credit.textContent = cr.text;
    credit.hidden = false;
  }
  const show = () => {
    const t = Math.round(currentTicks());
    worldBox.checked = env.world;
    lock.checked = env.locked;
    if (document.activeElement !== range) range.value = t;
    if (document.activeElement !== num) num.value = t;
    readout.textContent = timeLabel(t) + (env.ticks == null ? " (your clock)" : "");
    clockBtn.disabled = env.ticks == null;
    timeBox.classList.toggle("off", !env.world);
    for (const el of timeBox.querySelectorAll("input, button")) el.disabled = !env.world || (el === clockBtn && env.ticks == null);
  };
  let tick = 0;
  const open = (on) => {
    panel.hidden = !on;
    btn.setAttribute("aria-expanded", String(on));
    clearInterval(tick);
    if (on) { show(); tick = setInterval(show, 500); }
  };
  btn.addEventListener("click", (e) => { e.stopPropagation(); open(panel.hidden); });
  document.addEventListener("click", (e) => { if (!panel.hidden && !panel.contains(e.target) && e.target !== btn) open(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { open(false); btn.focus(); } });

  worldBox.addEventListener("change", () => {
    env.world = worldBox.checked; saveEnv();
    if (env.world) { if (world) world.setEnabled(true); else startWorld(); }
    else world?.setEnabled(false);
    show();
  });
  const setTicks = (v) => {
    const t = Math.max(0, Math.min(23999, Math.round(Number(v) || 0)));
    env.ticks = t; env.since = Date.now(); saveEnv();
    world?.redraw(); show();
  };
  range.addEventListener("input", () => setTicks(range.value));
  num.addEventListener("change", () => setTicks(num.value));
  lock.addEventListener("change", () => {
    env.ticks = Math.round(currentTicks()); env.since = Date.now(); env.locked = lock.checked; saveEnv(); show();
  });
  clockBtn.addEventListener("click", () => { env.ticks = null; env.locked = true; saveEnv(); world?.redraw(); show(); });
}

// ---- Model settings: what the character does (an animation or a pose, one at a time).
// Saved: { kind: "anim" | "pose", name, loops: { walk: true, ... } }.
const MODEL_KEY = "excalibur-skin-creator:model";
const LOOP_DEFAULTS = { walk: true, run: true, jump: false, punch: false, sword: false };
let modelSettings = (() => {
  try {
    const m = JSON.parse(localStorage.getItem(MODEL_KEY)) || {};
    return { kind: m.kind === "pose" ? "pose" : "anim", name: m.name || "idle", loops: { ...LOOP_DEFAULTS, ...(m.loops || {}) },
      props: { right: m.props?.right || null, left: m.props?.left || null },
      armor: { head: null, chest: null, legs: null, feet: null, leather: LEATHER_DEFAULT, ...(m.armor || {}) } };
  } catch {
    return { kind: "anim", name: "idle", loops: { ...LOOP_DEFAULTS }, props: { right: null, left: null },
      armor: { head: null, chest: null, legs: null, feet: null, leather: LEATHER_DEFAULT } };
  }
})();
let props = null;   // hand-held props (js/props.js)
let armor = null;   // worn armour and elytra (js/armor.js)
// Arms holding a prop hang like Minecraft's "holding an item" only in the plain animations
// (punches, sword swings and poses move the arm themselves).
const holdingPose = () => modelSettings.kind === "anim" && ["idle", "walk", "run", "jump"].includes(modelSettings.name);
const saveModel = () => { try { localStorage.setItem(MODEL_KEY, JSON.stringify(modelSettings)); } catch { /* fine */ } };
function applyModelMode() {
  const { kind, name, loops } = modelSettings;
  // posed: at night the lantern stands on the ground beside the character (js/scene.js)
  if (viewer) viewer.lanternDown = kind === "pose";
  motion?.setMode(kind, name, kind === "anim" ? loops[name] !== false : true);
}

function setupModelSettings() {
  const btn = $("#btn-model"), panel = $("#model-panel");
  if (!btn || !panel) return;
  const anims = $("#model-anims"), poses = $("#model-poses"), now = $("#model-now"), hands = $("#model-props");
  const label = () => (modelSettings.kind === "pose" ? POSES : ANIMATIONS)[modelSettings.name]?.label || "Idle";
  const pick = (kind, name) => {
    modelSettings.kind = kind; modelSettings.name = name; saveModel();
    applyModelMode(); render();
  };
  const choice = (kind, name, text) => el("button", {
    type: "button", class: "model-pick", role: "radio",
    "aria-checked": String(modelSettings.kind === kind && modelSettings.name === name),
    on: { click: () => pick(kind, name) },
  }, text);
  function render() {
    anims.replaceChildren();
    for (const [name, a] of Object.entries(ANIMATIONS)) {
      const row = el("div", { class: "model-row" }, choice("anim", name, a.label));
      if (name in LOOP_DEFAULTS) {
        const box = el("input", { type: "checkbox", checked: modelSettings.loops[name] !== false,
          "aria-label": `Loop ${a.label.toLowerCase()}`,
          on: { change: () => {
            modelSettings.loops[name] = box.checked; saveModel();
            if (modelSettings.kind === "anim" && modelSettings.name === name) applyModelMode();
          } } });
        row.append(el("label", { class: "model-loop" }, box, "Loop"));
      }
      anims.append(row);
    }
    poses.replaceChildren(...Object.entries(POSES).map(([name, p]) => choice("pose", name, p.label)));
    now.textContent = label();
  }
  render();

  // Props: for each hand, what kind of thing (Sword, Axe, Shield...) and which one
  // (material or named model). { right: id | null, left: id | null }
  async function renderProps() {
    if (!hands || !props) return;
    let index;
    try { index = await props.index(); } catch { hands.replaceChildren(el("p", { class: "hint" }, "Props couldn't load.")); return; }
    const groupOf = (id) => index.groups.find((g) => g.variants.some((v) => v.id === id));
    hands.replaceChildren();
    for (const [side, title] of [["right", "Right hand"], ["left", "Left hand"]]) {
      const id = modelSettings.props[side];
      const g = id && groupOf(id);
      const kind = el("select", { "aria-label": `${title}: item` },
        el("option", { value: "" }, "Nothing"),
        ...index.groups.map((x) => el("option", { value: x.id, selected: g?.id === x.id }, x.label)));
      const which = el("select", { "aria-label": `${title}: which`, hidden: !g },
        ...(g ? g.variants.map((v) => el("option", { value: v.id, selected: v.id === id }, v.label)) : []));
      const choose = (newId) => {
        modelSettings.props[side] = newId || null; saveModel();
        props.set(side, newId || null);
        renderProps();
      };
      kind.addEventListener("change", () => {
        const ng = index.groups.find((x) => x.id === kind.value);
        // keep the material when switching kind (Diamond sword -> Diamond axe) where there is one
        const curLabel = g?.variants.find((v) => v.id === id)?.label;
        const pickV = ng && (ng.variants.find((v) => v.label === curLabel) || ng.variants.find((v) => /diamond/i.test(v.id)) || ng.variants[0]);
        choose(pickV?.id);
      });
      which.addEventListener("change", () => choose(which.value));
      hands.append(el("div", { class: "model-hand" }, el("span", {}, title), kind, which));
    }
  }
  renderProps();

  // Armour: a material (or nothing) per slot; the chest slot can hold the elytra instead.
  // Leather gets a dye colour.
  const armorBox = $("#model-armor");
  function renderArmor() {
    if (!armorBox) return;
    const a = modelSettings.armor;
    const set = (key, value) => { a[key] = value; saveModel(); armor?.apply(a); };
    const rows = ARMOR_SLOTS.map(([slot, title]) => {
      const sel = el("select", { "aria-label": title, on: { change: () => { set(slot, sel.value || null); renderArmor(); } } },
        el("option", { value: "" }, "Nothing"),
        ...ARMOR_MATERIALS.map(([m, label]) => el("option", { value: m, selected: a[slot] === m }, label)),
        ...(slot === "head" ? [el("option", { value: "turtle_scute", selected: a.head === "turtle_scute" }, "Turtle shell")] : []),
        ...(slot === "chest" ? [el("option", { value: "elytra", selected: a.chest === "elytra" }, "Elytra")] : []));
      return el("div", { class: "model-hand model-armor-row" }, el("span", {}, title), sel);
    });
    if (ARMOR_SLOTS.some(([slot]) => a[slot] === "leather")) {
      const dye = el("input", { type: "color", value: a.leather || LEATHER_DEFAULT, "aria-label": "Leather colour" });
      dye.addEventListener("input", () => set("leather", dye.value));
      rows.push(el("div", { class: "model-hand model-armor-row" }, el("span", {}, "Leather dye"), dye));
    }
    armorBox.replaceChildren(...rows);
  }
  renderArmor();
  const open = (on) => {
    panel.hidden = !on;
    btn.setAttribute("aria-expanded", String(on));
    if (on) { render(); renderProps(); renderArmor(); }
  };
  btn.addEventListener("click", (e) => { e.stopPropagation(); open(panel.hidden); });
  // (a pick redraws the list, so the clicked button may already be gone: go by the click's path)
  document.addEventListener("click", (e) => { if (!panel.hidden && !e.composedPath().includes(panel) && e.target !== btn) open(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { open(false); btn.focus(); } });
}

// Small screens: the top-bar actions live in one menu behind the settings button.
function setupMenu() {
  const btn = $("#btn-menu"), bar = $(".topbar"), menu = $("#topbar-menu");
  if (!btn || !bar || !menu) return;
  const open = (on) => { bar.classList.toggle("menu-open", on); btn.setAttribute("aria-expanded", String(on)); };
  btn.addEventListener("click", (e) => { e.stopPropagation(); open(!bar.classList.contains("menu-open")); });
  document.addEventListener("click", (e) => {
    const path = e.composedPath();   // (the clicked thing may have been redrawn away already)
    if (bar.classList.contains("menu-open") && !path.includes(menu) && !path.includes(btn)) open(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && bar.classList.contains("menu-open")) { open(false); btn.focus(); }
  });
  // scrolling the page away closes it
  let openedAt = 0;
  btn.addEventListener("click", () => { openedAt = scrollY; });
  addEventListener("scroll", () => { if (bar.classList.contains("menu-open") && Math.abs(scrollY - openedAt) > 60) open(false); }, { passive: true });
  // done with the menu after these; Randomise and the toggles keep it open to try again
  $("#btn-reset")?.addEventListener("click", () => open(false));
  $("#import-file")?.addEventListener("change", () => open(false));
}

// ← → cycle options, ↑ ↓ move between steps (unless typing in a field).
function onKey(e) {
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.target.closest?.("input, textarea, select")) return;
  const order = menuOrder();
  const i = order.findIndex((c) => c.key === state.active);
  if (e.key === "ArrowLeft") { cycle(-1); e.preventDefault(); }
  else if (e.key === "ArrowRight") { cycle(1); e.preventDefault(); }
  else if (e.key === "ArrowUp" && i > 0) { selectCategory(order[i - 1].key); e.preventDefault(); }
  else if (e.key === "ArrowDown" && i < order.length - 1) { selectCategory(order[i + 1].key); e.preventDefault(); }
}

// ---------- boot ----------
function showError(html) {
  const box = $("#error");
  box.innerHTML = html;
  box.hidden = false;
}

async function fetchJSON(path) {
  const res = await fetch(path, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

function buildCategories() {
  const seen = new Set();
  const groupLabels = config.groups || {};
  const add = (key, cfg = {}) => {
    if (seen.has(key)) return;
    seen.add(key);
    const group = key.split("/")[0];
    const cat = {
      key,
      label: cfg.label || pretty(key.split("/").at(-1)),
      group,
      groupLabel: groupLabels[group] || pretty(group),
      multi: !!cfg.multi,
      required: !!cfg.required,
      paletteKey: cfg.palettes || key,
      focus: cfg.focus,
      shade: !!cfg.shade,
      follows: cfg.follows,
      extraPalettes: cfg.extraPalettes || null,
      shadowUnder: cfg.shadowUnder,
      heterochromia: !!cfg.heterochromia,
      sclera: !!cfg.sclera,
      mirror: !!cfg.mirror,
      slide: !!cfg.slide,
      aboveShadows: !!cfg.aboveShadows,
      layers: cfg.layers || null,
      onTopTick: !!cfg.onTopTick,
      inflateChest: !!cfg.inflateChestTick,
      shadowFromBelow: !!cfg.shadowFromBelow,
      overHair: cfg.overHairTick ? cfg.overHairTick.after || "body/hair" : null,
      limbSides0: !!cfg.limbOptions,
      limbPosition: !!cfg.limbOptions,
      sideSplit: !!cfg.sideSplit,
      sidePart: !!cfg.sidePart,
      limbSides: cfg.limbSides,
      followsPosition: cfg.followsPosition,
      position: cfg.position ? { min: cfg.position.min ?? 0, max: cfg.position.max ?? 0, area: cfg.position.area || "face" } : null,
      parts: manifest.parts[key] || [],
    };
    cats.push(cat);
    catByKey.set(key, cat);
  };
  for (const cfg of config.categories || []) add(cfg.key, cfg);
  for (const key of Object.keys(manifest.parts || {})) add(key);
  paletteCats = manifest.palettes || {};
  // one base palette or a list of them (alternates like Base Black are offered everywhere Base is);
  // the first keeps the id "base" so saved skins still find it
  const bases = [config.basePalette].flat().filter((b) => b?.file);
  if (bases.length) {
    paletteCats[BASE_SET] = bases.map((b, i) => ({
      id: i === 0 ? "base" : b.id || b.file.split("/").pop().replace(/\.png$/i, ""),
      name: b.name || "Base", file: b.file, cat: BASE_SET,
    }));
  }
  registerCustom();
}

// Menu order: config "menu" lists sections (e.g. Head, Body, Clothing) and the
// categories in each, in display order. Anything not listed falls back to its folder
// group at the end. Categories with no parts yet are left out, and so is a section left
// empty by that. Only the menu changes; draw order (layering) is the config order.
let menuCache = null;
function menuOrder() {
  if (menuCache) return menuCache;
  const out = [], placed = new Set();
  for (const section of config.menu || []) {
    for (const key of section.items || []) {
      const cat = catByKey.get(key);
      if (!cat || placed.has(key)) continue;
      placed.add(key);
      if (!cat.parts.length) continue;   // nothing drawn for it yet: keep it out of the menu
      cat.menuLabel = section.label; out.push(cat);
    }
  }
  const rest = cats.filter((c) => !placed.has(c.key) && c.parts.length);
  const groups = [];
  for (const c of rest) if (!groups.includes(c.group)) groups.push(c.group);
  for (const g of groups) for (const c of rest.filter((x) => x.group === g)) { c.menuLabel = c.groupLabel; out.push(c); }
  return (menuCache = out);
}

async function init() {
  try {
    [config, manifest] = await Promise.all([fetchJSON("config.json"), fetchJSON("manifest.json")]);
  } catch (err) {
    // Details for whoever runs the site; players get the plain message below.
    console.error("Skin Creator: couldn't load config.json / manifest.json. Locally, run "
      + "`python tools/build_manifest.py` and serve the folder over http (not file://).", err);
    showError(`<p class="error-title">The forge is cold</p>
      <p>The skin creator couldn't load its parts. This usually clears up in a minute or two,
      especially right after an update.</p>
      <button type="button" class="error-retry">Try again</button>`);
    $("#error .error-retry").addEventListener("click", () => location.reload());
    return;
  }
  startDiscord(config.discord);   // only does anything when opened inside Discord
  tones = config.tones || C.DEFAULT_TONES;
  lut = C.buildToneLookup(tones);
  fixedColors = C.buildFixedColors(config.fixedColors ?? C.DEFAULT_FIXED_COLORS);
  if (config.shadower?.file) {
    const im = await loadImageData(config.shadower.file);
    if (im) shadowerSlots = C.buildKey(C.readPalette(im.data, im.w, im.h, tones.length));
    else console.warn(`Shadower palette ${config.shadower.file} not found`);
  }
  if (config.title) { document.title = config.title; $("#title").textContent = config.title; }

  buildCategories();
  await sortPalettesByColour();
  restore();
  ensureRequired();
  if (!state.active) state.active = (menuOrder().find((c) => c.parts.length) || cats[0])?.key ?? null;

  for (const b of document.querySelectorAll("[data-view]")) b.addEventListener("click", () => setView(b.dataset.view));
  $("#btn-download").addEventListener("click", download);
  initMusic(config.music, { versioned: (p) => p, mapUrl });
  $("#btn-random").addEventListener("click", randomise);
  setupModelSettings();
  setupEnvironment();
  setupMenu();
  ditherFrames().catch((err) => console.warn("Frame dithering unavailable", err));
  $("#import-file")?.addEventListener("change", (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (f) importSkin(f);
  });
  $("#btn-reset").addEventListener("click", reset);
  $("#btn-prev").addEventListener("click", () => cycle(-1));
  $("#btn-next").addEventListener("click", () => cycle(1));
  document.addEventListener("keydown", onKey);

  initPixelFx();
  setupViewer();
  focusCamera(catByKey.get(state.active));
  setModel(state.model);
  // a skin passed in the link (Discord's "Download skin" opens the creator in the browser this way)
  const passed = await recipeFromAddress();
  if (passed) {
    applySaved(passed);
    notice("Your skin from Discord is loaded.", [["Download skin", download], ["OK"]]);
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}