// Skin importer.
//
// 1. Skins downloaded from the creator carry their recipe (parts, colours, options) in a
//    PNG text chunk ("excalibur-skin"). Importing such a file brings the character back
//    exactly.
// 2. Without it (the file went through Minecraft or a skin site and lost its metadata),
//    the character is rebuilt from the pixels. Working from the top layer down, each
//    category tries every part in every arrangement the creator allows (mirrored, moved,
//    per-eye, per-arm, highlights...) and every palette and shade, and keeps the one
//    that explains the most still-unexplained pixels exactly. The result is drawn again
//    and only accepted if it reproduces the skin pixel for pixel; if not, picks that
//    only matched by coincidence are ruled out one at a time and the search reruns.

export const RECIPE_KEY = "excalibur-skin";

// Recipe <-> text. ASCII only (PNG tEXt is Latin-1), so anything else is \u-escaped.
export function recipeText(recipe) {
  return JSON.stringify(recipe).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}
export function readRecipe(text) {
  try {
    const r = JSON.parse(text?.[RECIPE_KEY] || "null");
    return r && typeof r === "object" && r.sel ? r : null;
  } catch { return null; }
}

const N = 64 * 64;
const pack = (d, o) => (d[o] << 16) | (d[o + 1] << 8) | d[o + 2];
const SHADES = [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6, -7, 7];
const range = (lo, hi) => { const o = []; for (let v = lo; v <= hi; v++) o.push(v); return o.sort((a, b) => Math.abs(a) - Math.abs(b) || a - b); };
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Classic or slim arms: slim arms leave the last two columns of the right arm empty.
export function detectModel(t) {
  let slimCol = 0, classicCol = 0;
  for (let y = 20; y < 32; y++) {
    if (t[(y * 64 + 55) * 4 + 3]) classicCol++;
    if (t[(y * 64 + 51) * 4 + 3]) slimCol++;
  }
  return classicCol === 0 && slimCol > 0 ? "slim" : "classic";
}

export function countDiff(a, b) {
  let n = 0;
  for (let o = 0; o < a.length; o += 4) {
    const sa = a[o + 3] > 0, sb = b[o + 3] > 0;
    if (sa !== sb) { n++; continue; }
    if (sa && (a[o] !== b[o] || a[o + 1] !== b[o + 1] || a[o + 2] !== b[o + 2])) n++;
  }
  return n;
}

// ctx (from the app): cats (draw order), partPixels(part), partLayers(part),
// palettesFor(cat) -> [{ref, colors}], allPalettes (Map "cat/id" -> colors), lut, isGrey,
// fixed, shadow, scleraKey, defaultSclera, scleraColor(colors, shade), the creator's own
// transforms (mirror, face, halves, slide, slideRange, limb, limbRange, oneSided,
// limbSide, limbHalves, overlayAbove), compose(sel, opts) and tidy(result).
export async function rebuild(target, ctx, onProgress) {
  const model = detectModel(target);
  const t0 = performance.now();
  const scleraCache = new Map();
  const skin = { colors: null };
  let bans = new Set();
  const need = new Uint8Array(N);   // pixels a layer above must explain (learnt from misses)
  let best = null;
  const attempt = async (b, progress) => {
    const run = await solve(target, ctx, model, b, need, scleraCache, skin, progress);
    if (!run.ok) return { run, diff: Infinity };
    let res = ctx.tidy({ model, sel: run.sel, followPosition: true });
    // once the skin tone is known, shadow pixels can be checked too (they take its colours)
    const tone = res.linked && Object.values(res.linked)[0];
    if (tone && !skin.colors) skin.colors = ctx.allPalettes.get(`${tone.cat}/${tone.id}`) || null;
    let drawn = await ctx.compose(res.sel, res);
    let diff = countDiff(drawn, target);
    if (diff) ({ res, diff, drawn } = await fixups(res, diff, drawn));
    return { run, res, diff, drawn };
  };
  const learn = (idx) => { let n = 0; for (const i of idx) if (!need[i]) { need[i] = 1; n++; } return n; };
  const misses = (drawn) => {
    const out = [];
    for (let i = 0; i < N; i++) {
      const o = i * 4, sa = drawn[o + 3] > 0, sb = target[o + 3] > 0;
      if (sa !== sb || (sa && (drawn[o] !== target[o] || drawn[o + 1] !== target[o + 1] || drawn[o + 2] !== target[o + 2]))) out.push(i);
    }
    return out;
  };
  // Search, draw, compare. A miss teaches which pixels the layers above must account for
  // (and failing that, rules out the coincidental pick whose removal gets closest).
  for (let round = 0; round < 8; round++) {
    if (performance.now() - t0 > 30000) break;
    const a = await attempt(bans, (f, label) => onProgress?.(Math.min(0.95, (round + f) / 4), label));
    if (!a.run.ok) {
      if (!best) best = { ok: false, model, reason: a.run.reason };
      if (a.run.need && learn(a.run.need)) continue;
      break;
    }
    if (!a.diff) return { ok: true, model, result: await simplify(a.res), ms: performance.now() - t0 };
    if (!best || !(best.diff <= a.diff)) best = { ok: false, model, diff: a.diff, result: a.res };
    if (learn(misses(a.drawn))) continue;
    let pick = null;
    for (const key of a.run.optional) {
      if (performance.now() - t0 > 30000) break;
      const trial = new Set([...bans, key]);
      const b = await attempt(trial);
      if (!b.diff) return { ok: true, model, result: await simplify(b.res), ms: performance.now() - t0 };
      if (!pick || b.diff < pick.diff) pick = { bans: trial, diff: b.diff };
    }
    if (!pick || pick.diff >= a.diff) break;
    bans = pick.bans;
  }
  return best;

  // Options that only matter when something sits beneath them: switch each off and keep
  // whatever gets closer.
  async function fixups(res, diff, drawn) {
    // picks that only matched by coincidence (and re-route shadows): drop them
    for (const cat of ctx.cats) {
      if (cat.required) continue;
      for (const it of [...(res.sel[cat.key] || [])]) {
        const items = res.sel[cat.key].filter((x) => x !== it);
        const trial = { ...res, sel: { ...res.sel, [cat.key]: items } };
        if (!items.length) delete trial.sel[cat.key];
        const out = await ctx.compose(trial.sel, trial);
        const d = countDiff(out, target);
        if (d < diff) { res = trial; diff = d; drawn = out; if (!d) return { res, diff, drawn }; }
      }
    }
    for (const cat of ctx.cats) for (let i = 0; i < (res.sel[cat.key] || []).length; i++) {
      for (const flag of ["onTop", "overHair"]) {
        if (!res.sel[cat.key][i][flag]) continue;
        const items = res.sel[cat.key].map((x, j) => (j === i ? { ...x, [flag]: false } : x));
        const trial = { ...res, sel: { ...res.sel, [cat.key]: items } };
        const out = await ctx.compose(trial.sel, trial);
        const d = countDiff(out, target);
        if (d < diff) { res = trial; diff = d; drawn = out; if (!d) return { res, diff, drawn }; }
      }
    }
    return { res, diff, drawn };
  }

  // The simplest equivalent: drop optional picks and options that make no difference.
  async function simplify(res) {
    const ok = async (sel) => !countDiff(await ctx.compose(sel, res), target);
    for (const cat of ctx.cats) {
      if (cat.required) continue;
      for (const it of [...(res.sel[cat.key] || [])]) {
        const items = res.sel[cat.key].filter((x) => x !== it);
        const sel = { ...res.sel, [cat.key]: items };
        if (!items.length) delete sel[cat.key];
        if (await ok(sel)) res = { ...res, sel };
      }
    }
    for (const cat of ctx.cats) for (let i = 0; i < (res.sel[cat.key] || []).length; i++) {
      for (const flag of ["onTop", "overHair"]) {
        if (!res.sel[cat.key][i][flag]) continue;
        const items = res.sel[cat.key].map((x, j) => (j === i ? { ...x, [flag]: false } : x));
        const sel = { ...res.sel, [cat.key]: items };
        if (await ok(sel)) res = { ...res, sel };
      }
    }
    return res;
  }
}

// One greedy pass from the top layer down.
async function solve(target, ctx, model, bans, need, scleraCache, skin, onProgress) {
  const explained = new Uint8Array(N);   // pixel accounted for by a layer above
  const soft = new Uint8Array(N);        // under a shadow: could be either, so not checked
  const sel = {}, optional = [];
  // A part in another category's colours (eyes in a skin tone) is allowed but less
  // likely than one in its own: it counts half, so coincidences lose to the real thing.
  const weigh = (cat, ref, n) => (!ref || ctx.ownSets(cat).includes(ref.cat) ? n : n / 2);
  const bonus = (claim) => { let n = 0; for (const i of claim) if (need[i]) n++; return n * 1000; };
  // Draw order, top first. Ears may also sit over the hair ("Show over hair").
  const order = [];
  for (const cat of [...ctx.cats].reverse()) {
    const lifted = ctx.cats.find((c) => c.overHair === cat.key);
    if (lifted) order.push({ cat: lifted, lifted: true });
    order.push({ cat });
  }
  const done = new Set();
  for (let ci = 0; ci < order.length; ci++) {
    const { cat, lifted } = order[ci];
    onProgress?.(ci / order.length, cat.label);
    if (!cat.parts.length || done.has(cat.key)) continue;
    const palettes = await ctx.palettesFor(cat);
    const picks = [];
    for (let round = 0; round < (cat.multi ? 4 : 1); round++) {
      const fit = await bestFit(cat, picks, palettes, !!lifted);
      if (!fit) break;
      if (fit.score <= 0) {
        // Nothing of it shows (legs under trousers and boots): any part will do for a
        // required category, in the shared skin tone. Optional ones are left out.
        if (cat.required && !lifted && !round) picks.push({ ...fit, item: { part: fit.item.part, pal: null, shade: 0 } });
        break;
      }
      picks.push(fit);
      for (const i of fit.claim) explained[i] = 1;
      for (const i of fit.shadow) if (!explained[i]) soft[i] = 1;
      for (const i of fit.cleared) explained[i] = 1;   // "on top" clears the outer layer above it
    }
    if (picks.length) {
      sel[cat.key] = picks.map((p) => p.item);
      done.add(cat.key);
      if (!cat.required) for (const p of picks) optional.push(`${cat.key}:${p.item.part}`);
    } else if (cat.required && !lifted) {
      return { ok: false, reason: `no ${cat.label.toLowerCase()} fits`, need: await leftovers(cat) };
    }
    await new Promise((r) => setTimeout(r, 0));   // keep the page responsive
  }
  preferShared(sel, ctx);
  return { ok: true, sel, optional };

  // A required part that doesn't fit: take its closest part (fewest pixels at odds with
  // one consistent colouring) and return those pixels, which something above must cover.
  async function leftovers(cat) {
    let best = null;
    for (const part of cat.parts) {
      const raw = await ctx.partPixels(part);
      if (!raw) continue;
      for (const v of variants(cat, raw)) {
        const bySlot = new Map(), odd = [];
        for (let i = 0; i < N; i++) {
          const o = i * 4;
          if (!v.px[o + 3] || explained[i] || soft[i] || ctx.shadow?.has(pack(v.px, o))) continue;
          if (!target[o + 3]) { odd.push(i); continue; }
          const want = pack(target, o);
          if (!ctx.isGrey(v.px[o], v.px[o + 1], v.px[o + 2])) { if (pack(v.px, o) !== want) odd.push(i); continue; }
          const slot = ctx.lut[Math.round((v.px[o] + v.px[o + 1] + v.px[o + 2]) / 3)];
          if (!bySlot.has(slot)) bySlot.set(slot, new Map());
          const m = bySlot.get(slot);
          if (!m.has(want)) m.set(want, []);
          m.get(want).push(i);
        }
        for (const m of bySlot.values()) {
          const groups = [...m.values()].sort((a, b) => b.length - a.length);
          for (const g of groups.slice(1)) odd.push(...g);
        }
        if (!best || odd.length < best.length) best = odd;
      }
    }
    return best || [];
  }

  // ---------- candidates ----------
  async function bestFit(cat, taken, palettes, lifted) {
    if (cat.heterochromia || cat.sideSplit || cat.sidePart) return faceFit(cat, palettes);
    let best = null;
    const halves = cat.limbSides ? sideMap(ctx.limbHalves(ALL, cat.limbSides)) : null;
    for (const part of cat.parts) {
      if (taken.some((t) => t.item.part === part.id) || bans.has(`${cat.key}:${part.id}`)) continue;
      const raw = await ctx.partPixels(part);
      if (!raw) continue;
      const layerArt = cat.layers ? await ctx.partLayers(part) : [];
      for (const v of variants(cat, raw)) {
        // highlights / temples sit just over their part, in their own colours
        const extra = layerArt.length ? new Uint8Array(N) : null;
        const layers = {};
        let layerScore = 0;
        const layerClaim = [];
        for (const { name, px } of layerArt) {
          const lev = evaluate(v.fields.mirrored ? ctx.mirror(px) : px, null, null, false);
          if (!lev || !lev.potential) continue;
          const got = settle(lev, (sl) => resolve(sl[0], palettes));
          if (!got || got.visible <= 0) continue;
          layers[name] = { on: true, pal: got.pal.ref, shade: got.pal.shade, _slots: got.slots[0] };
          layerScore += got.visible;
          for (const i of got.claim) { extra[i] = 1; layerClaim.push(i); }
        }
        const ev = evaluate(v.px, extra, halves, false);
        if (!ev) continue;
        if (best && ev.potential + layerScore + bonus(ev.claim) + bonus(ev.softGrey) + bonus(layerClaim) <= best.score) continue;
        const got = settle(ev, (sl) => (halves ? resolveSides(sl, palettes) : resolve(sl[0], palettes)));
        if (!got) continue;
        const score = weigh(cat, got.pal.ref, got.visible) + layerScore + bonus(got.claim) + bonus(layerClaim);
        if (best && score <= best.score) continue;
        const pal = got.pal;
        const item = { part: part.id, pal: pal.ref, shade: pal.shade, ...v.fields, _slots: got.slots[0] };
        if (pal.refL) { item.palL = pal.refL; item._slotsL = got.slots[1]; }
        if (Object.keys(layers).length) item.layers = layers;
        let cleared = [];
        if (cat.onTopTick || lifted) {
          cleared = ctx.overlayAbove(v.px).filter((i) => !explained[i] && !target[i * 4 + 3]);
          if (cat.onTopTick) item.onTop = true;
          if (lifted) item.overHair = true;
        }
        best = { score, claim: [...got.claim, ...layerClaim], shadow: ev.shadow, cleared, item };
      }
    }
    return best;
  }

  // Eyes and eyebrows: each half of the face on its own (own height; eyes: own colour and
  // sclera; eyebrows: own part), then put back together as one item.
  async function faceFit(cat, palettes) {
    const perHalf = [[], []];
    const lo = (cat.position?.min ?? 0) - (cat.followsPosition ? 1 : 0), hi = (cat.position?.max ?? 0) + (cat.followsPosition ? 2 : 0);
    for (const part of cat.parts) {
      if (bans.has(`${cat.key}:${part.id}`)) continue;
      const raw = await ctx.partPixels(part);
      if (!raw) continue;
      const halves = ctx.halves(raw);
      for (const h of [0, 1]) for (const dy of cat.position ? range(lo, hi) : [0]) {
        const ev = evaluate(dy ? ctx.face(halves[h], dy) : halves[h], null, null, !!cat.sclera);
        if (ev && ev.potential) perHalf[h].push({ part: part.id, dy, ev });
      }
    }
    const byScore = (a, b) => b.ev.potential - a.ev.potential;
    perHalf[0].sort(byScore); perHalf[1].sort(byScore);
    const resolveHalf = (c) => {
      const got = settle(c.ev, (sl) => resolve(sl[0], palettes));
      if (!got || got.visible <= 0) return null;
      const pal = got.pal;
      const want = c.ev.sclera[0];
      const white = want === undefined || want === ctx.defaultSclera;
      const sc = white ? null : scleraOf(want, palettes);
      if (!white && !sc) return null;
      return { ...c, pal, sc, visible: weigh(cat, pal.ref, got.visible) + bonus(got.claim), claim: got.claim, slots: got.slots[0] };
    };
    // best resolvable candidate for a half (most pixels after settling the colours)
    const firstFit = (h, only) => {
      let top = null;
      for (const c of perHalf[h]) {
        if (only && c.part !== only) continue;
        if (top && c.ev.potential + bonus(c.ev.claim) + bonus(c.ev.softGrey) <= top.visible) continue;
        const r = resolveHalf(c);
        if (r && (!top || r.visible > top.visible)) top = r;
      }
      return top;
    };
    let best = null;
    const options = cat.sidePart ? [null] : [...new Set([...perHalf[0], ...perHalf[1]].map((c) => c.part))];
    for (const only of options) {
      const a = firstFit(0, only), b = firstFit(1, only);
      if (!a && !b) continue;
      const score = (a?.visible || 0) + (b?.visible || 0);
      if (best && score <= best.score) continue;
      const r = a || b, l = b || a;
      const item = { part: r.part, pal: r.pal.ref, shade: r.pal.shade, offset: r.dy, _slots: r.slots };
      if (cat.heterochromia) {
        if (r.sc || l.sc) {
          if (!r.sc || !l.sc) continue;   // a white eye beside a coloured one can't be drawn
          Object.assign(item, { scleraOn: true, scleraPal: r.sc.ref, scleraShade: r.sc.shade });
        }
        const differ = l.dy !== r.dy || !same(l.pal.ref, r.pal.ref) || l.pal.shade !== r.pal.shade || !same(l.sc, r.sc);
        if (differ) {
          Object.assign(item, { hetero: true, pal2: l.pal.ref, shade2: l.pal.shade, offset2: l.dy, _slots2: l.slots });
          if (l.sc) Object.assign(item, { scleraPal2: l.sc.ref, scleraShade2: l.sc.shade });
        }
      } else {
        // eyebrows: one palette and shade for both sides
        if (!same(l.pal.ref, r.pal.ref) || l.pal.shade !== r.pal.shade) {
          const both = new Map(r.slots);
          let clash = false;
          for (const [s, c] of l.slots) { if (both.has(s) && both.get(s) !== c) clash = true; both.set(s, c); }
          const pal = !clash && resolve(both, palettes);
          if (!pal) continue;
          item.pal = pal.ref; item.shade = pal.shade; item._slots = both;
        }
        if (l.dy !== r.dy) { item.sideSplit = true; item.offset2 = l.dy; }
        if (l.part !== r.part) item.part2 = l.part;
      }
      best = { score, claim: [...(a?.claim || []), ...(b?.claim || [])],
        shadow: [...(a?.ev.shadow || []), ...(b?.ev.shadow || [])], cleared: [], item };
    }
    return best;
  }

  // Every arrangement the creator can draw a part in (other than the per-side ones).
  function* variants(cat, raw) {
    const slim = model === "slim";
    for (const mirrored of cat.mirror ? [false, true] : [false]) {
      const base = mirrored ? ctx.mirror(raw) : raw;
      const f0 = mirrored ? { mirrored: true } : {};
      const sr = cat.slide ? ctx.slideRange(base) : null;
      for (const s of sr ? range(sr.min, sr.max) : [0]) {
        const px1 = s ? ctx.slide(base, s) : base;
        const f1 = s ? { ...f0, slide: s } : f0;
        if (cat.limbPosition || cat.limbSides0) {
          const lr = cat.limbPosition ? ctx.limbRange(px1) : null;
          const offs = lr ? range(lr.min, lr.max) : [0];
          const sided = cat.limbSides0 && Object.keys(ctx.oneSided(px1)).length;
          for (const o1 of offs) {
            const drawn = o1 ? ctx.limb(px1, o1) : px1;
            const f2 = o1 ? { ...f1, limbOffset: o1 } : f1;
            yield { px: drawn, fields: f2 };
            if (!sided) continue;
            yield { px: ctx.limbSide(drawn, "swap", drawn), fields: { ...f2, limbMode: "swap" } };
            for (const o2 of offs) {
              yield { px: ctx.limbSide(drawn, "copy", o2 === o1 ? drawn : ctx.limb(px1, o2)),
                fields: { ...f2, limbMode: "copy", ...(o2 !== o1 ? { limbOffset2: o2 } : {}) } };
            }
          }
        } else if (cat.position) {
          for (const dy of range(cat.position.min, cat.position.max)) {
            yield { px: dy ? ctx.face(px1, dy, cat.position.area) : px1, fields: dy ? { ...f1, offset: dy } : f1 };
          }
        } else yield { px: px1, fields: f1 };
      }
    }
  }

  // Does this layer agree with the skin wherever it shows? Collects the colour each grey
  // tone must take (per side for arms/legs), and the sclera colour.
  // Pixels under a shadow ("soft") may be this layer or the shadow: they count when they
  // agree with it, and are skipped when they don't.
  function evaluate(px, extra, sides, sclera) {
    const slots = [new Map(), new Map()], scl = [undefined, undefined], claim = [], shadow = [];
    const softSlots = [new Map(), new Map()], softGrey = [], softInfo = [];
    let softOk = true, softMiss = 0;
    let visible = 0;
    for (let i = 0; i < N; i++) {
      const o = i * 4;
      if (!px[o + 3] || explained[i] || extra?.[i]) continue;
      const src = pack(px, o);
      if (ctx.shadow?.has(src)) {
        // a shadow: the skin tone at its own tone step. Counts when it shows; otherwise
        // whatever is drawn here may sit on top of it.
        const c = skin.colors && target[o + 3] && skin.colors[Math.min(ctx.shadow.get(src), skin.colors.length - 1)];
        if (c && ((c[0] << 16) | (c[1] << 8) | c[2]) === pack(target, o)) { visible++; claim.push(i); }
        else shadow.push(i);
        continue;
      }
      if (soft[i]) {
        if (!target[o + 3]) continue;
        const want = pack(target, o);
        const side = sides ? sides[i] : 0;
        if (sclera && src === ctx.scleraKey) {
          if (scl[side] === undefined || scl[side] === want) { scl[side] = want; visible++; claim.push(i); } else softMiss++;
          continue;
        }
        const f = ctx.fixed.get(src);
        if (f) { if (((f[0] << 16) | (f[1] << 8) | f[2]) === want) { visible++; claim.push(i); } else softMiss++; continue; }
        if (!ctx.isGrey(px[o], px[o + 1], px[o + 2])) { if (src === want) { visible++; claim.push(i); } else softMiss++; continue; }
        const slot = ctx.lut[Math.round((px[o] + px[o + 1] + px[o + 2]) / 3)];
        softInfo.push([i, slot, side, want]);
        const had = softSlots[side].get(slot);
        if (had !== undefined && had !== want) softOk = false;
        softSlots[side].set(slot, want);
        softGrey.push(i);
        continue;
      }
      visible++;
      claim.push(i);
      if (!target[o + 3]) return null;               // would draw where the skin is see-through
      const want = pack(target, o);
      const side = sides ? sides[i] : 0;
      if (sclera && src === ctx.scleraKey) {
        if (scl[side] !== undefined && scl[side] !== want) return null;
        scl[side] = want;
        continue;
      }
      const f = ctx.fixed.get(src);
      if (f) { if (((f[0] << 16) | (f[1] << 8) | f[2]) !== want) return null; continue; }
      if (!ctx.isGrey(px[o], px[o + 1], px[o + 2])) { if (src !== want) return null; continue; }
      const slot = ctx.lut[Math.round((px[o] + px[o + 1] + px[o + 2]) / 3)];
      const map = slots[side], had = map.get(slot);
      if (had !== undefined && had !== want) return null;
      map.set(slot, want);
    }
    // the shadowed grey pixels as extra constraints, if they agree among themselves and
    // with the rest
    let withSoft = null;
    if (softGrey.length && softOk) {
      withSoft = [new Map(slots[0]), new Map(slots[1])];
      for (const side of [0, 1]) for (const [slot, want] of softSlots[side]) {
        const had = withSoft[side].get(slot);
        if (had !== undefined && had !== want) { withSoft = null; break; }
        withSoft[side].set(slot, want);
      }
    }
    return { visible, claim, shadow, slots, sclera: scl, withSoft, softGrey, softInfo, softMiss, potential: visible + softGrey.length };
  }

  // Pick the colours: with the shadowed pixels counted if a palette explains them too.
  function settle(ev, pickPal) {
    if (ev.withSoft) {
      const pal = pickPal(ev.withSoft);
      if (pal) return { pal, visible: ev.potential - ev.softMiss, claim: [...ev.claim, ...ev.softGrey], slots: ev.withSoft };
    }
    const pal = pickPal(ev.slots);
    if (!pal) return null;
    // shadowed greys that this colouring doesn't explain: allowed (something may sit on
    // them), but they count against the part, so the closest-fitting part wins
    let miss = ev.softMiss;
    const claim = [...ev.claim];
    let visible = ev.visible;
    for (const [i, slot, side, want] of ev.softInfo) {
      const ref = side && pal.refL ? pal.refL : pal.ref;
      const colors = ref && ctx.allPalettes.get(`${ref.cat}/${ref.id}`);
      const c = colors?.[Math.max(0, Math.min(colors.length - 1, slot + pal.shade))];
      if (c && ((c[0] << 16) | (c[1] << 8) | c[2]) === want) { visible++; claim.push(i); } else miss++;
    }
    return { pal, visible: visible - miss, claim, slots: ev.slots };
  }

  // Eye whites: a palette's average colour, blended towards its ends by the shade.
  function scleraOf(want, palettes) {
    if (scleraCache.has(want)) return scleraCache.get(want);
    let hit = null;
    for (const { ref, colors } of palettes) {
      if (!colors.length) continue;
      for (const shade of SHADES) {
        const c = ctx.scleraColor(colors, shade);
        if (((c[0] << 16) | (c[1] << 8) | c[2]) === want) { hit = { ref, shade }; break; }
      }
      if (hit) break;
    }
    scleraCache.set(want, hit);
    return hit;
  }
}

const ALL = new Uint8ClampedArray(N * 4).fill(255);
function sideMap([, left]) {
  const m = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (left[i * 4 + 3]) m[i] = 1;
  return m;
}

function fits(slots, colors, shade) {
  const last = colors.length - 1;
  if (last < 0) return false;
  for (const [slot, want] of slots) {
    const c = colors[Math.max(0, Math.min(last, slot + shade))];
    if (((c[0] << 16) | (c[1] << 8) | c[2]) !== want) return false;
  }
  return true;
}

// First palette (own set first) and shade that gives these tones these colours.
function resolve(slots, palettes) {
  if (!slots.size) return { ref: null, shade: 0 };
  for (const shade of SHADES) for (const { ref, colors } of palettes) if (fits(slots, colors, shade)) return { ref, shade };
  return null;
}
// Arms / legs: one shade, a palette per side (the same one when they agree).
function resolveSides([r, l], palettes) {
  if (!l.size) return resolve(r, palettes);
  if (!r.size) return resolve(l, palettes);
  const both = new Map(r);
  let clash = false;
  for (const [s, c] of l) { if (both.has(s) && both.get(s) !== c) clash = true; both.set(s, c); }
  const one = !clash && resolve(both, palettes);
  if (one) return one;
  for (const shade of SHADES) {
    const a = palettes.find((p) => fits(r, p.colors, shade)), b = a && palettes.find((p) => fits(l, p.colors, shade));
    if (a && b) return { ref: a.ref, refL: b.ref, shade };
  }
  return null;
}

// Parts in the same palette set usually share a colour (skin tone, matching clothes):
// where the most-used colour of a set also fits another part, use it there too.
function preferShared(sel, ctx) {
  const items = Object.values(sel).flat();
  const all = [...items, ...items.flatMap((it) => Object.values(it.layers || {}))];
  const votes = new Map();
  for (const it of all) if (it.pal && it._slots) {
    const k = JSON.stringify(it.pal);
    votes.set(k, (votes.get(k) || 0) + it._slots.size);
  }
  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => JSON.parse(k));
  const prefer = (slots, cur, keepShade) => {
    for (const ref of ranked) {
      if (ref.cat !== cur.cat || same(ref, cur)) continue;
      if (votes.get(JSON.stringify(ref)) <= (votes.get(JSON.stringify(cur)) || 0)) break;
      const colors = ctx.allPalettes.get(`${ref.cat}/${ref.id}`);
      if (!colors) continue;
      for (const shade of keepShade == null ? SHADES : [keepShade]) if (fits(slots, colors, shade)) return { ref, shade };
    }
    return null;
  };
  for (const it of all) {
    for (const [palKey, shadeKey, slotKey] of [["pal", "shade", "_slots"], ["palL", null, "_slotsL"], ["pal2", "shade2", "_slots2"]]) {
      const slots = it[slotKey];
      if (!slots?.size || !it[palKey]) continue;
      const p = prefer(slots, it[palKey], shadeKey ? null : it.shade);
      if (!p) continue;
      it[palKey] = p.ref;
      if (shadeKey) it[shadeKey] = p.shade;
    }
  }
  for (const it of all) { delete it._slots; delete it._slotsL; delete it._slots2; }
}
