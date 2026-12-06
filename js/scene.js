// Background scene: a Minecraft build (made with schem2web.py) drawn behind the whole page and
// seen through the skin viewer's own camera, so turning the character turns the world around
// them, at true Minecraft scale (1 skin pixel = 1/16 block).
//
// Plain WebGL2 on its own canvas: no depth shared with the skin viewer, so the character always
// shows in front. Kept cheap:
//  - draws only when the camera or the layout changes,
//  - only the 16-block chunks in view, nearest first (hidden pixels are skipped early),
//  - solid blocks use a shader without the cut-out test, which would slow every pixel,
//  - renders at a lower resolution while frames are slow (e.g. while dragging), at the
//    screen's full sharpness once the camera rests.
// The camera can't go into blocks: if something is behind it, it slides in towards the
// character (like a game camera), and goes back out when there's room.
// The sky, clouds and particles (js/particles.js) move all the time, the blocks don't: the
// blocks are drawn into an off-screen image only when the camera or the light changes, and each
// frame (about 30 a second) draws the sky, lays that image over it, then the clouds and particles.
// Add ?scenestats to the address to see frame rate, resolution and what's drawn.

import { decodePNG } from "./png.js";
import { createSky, createClouds, createVignette, skyColours } from "./sky.js";
import { createParticles } from "./particles.js";

const VERT = `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec2 aUv;
layout(location = 2) in float aTile;
layout(location = 3) in float aShade;
layout(location = 4) in float aLight;   // v4: sky light * 16 (smooth, per corner); v3: sky * 16 + block
layout(location = 5) in float aBlock;   // v4: block light * 16
uniform bool uPacked;                   // v3 files: both levels packed in aLight
uniform mat4 uProj, uView, uModel;
uniform float uPosScale, uPosOffset, uUvScale;
out vec2 vUv;
flat out float vTile;
out float vShade, vDist, vSky, vBlock;
out vec3 vWorld;
void main() {
  vec4 world = uModel * vec4(aPos * uPosScale + uPosOffset, 1.0);
  vWorld = world.xyz;
  if (uPacked) { vSky = floor(aLight / 16.0); vBlock = aLight - vSky * 16.0; }
  else { vSky = aLight / 16.0; vBlock = aBlock / 16.0; }
  vec4 eye = uView * world;
  vDist = length(eye.xyz);
  vUv = aUv * uUvScale;
  vTile = aTile;
  vShade = aShade / 255.0;
  gl_Position = uProj * eye;
}`;

const FRAG = (kind) => `#version 300 es
#define ${kind}
precision mediump float;
precision mediump sampler2DArray;
uniform sampler2DArray uTex;
uniform vec3 uFog, uTint;   // fog = the sky's horizon colour; tint = daylight
uniform float uFogDensity;
uniform vec4 uLantern;      // held lantern: position (viewer units), strength 0..1
const vec3 WARM = vec3(1.0, 0.84, 0.62);   // block light (lanterns, torches, glowstone)
// Minecraft's brightness for a light level
float curve(float l) { float x = clamp(l / 15.0, 0.0, 1.0); return x / (4.0 - 3.0 * x); }
in vec2 vUv;
flat in float vTile;
in float vShade, vDist, vSky, vBlock;
in vec3 vWorld;
out vec4 outColor;
void main() {
  vec4 c = texture(uTex, vec3(vUv, vTile));
#ifdef CUTOUT
  if (c.a < 0.5) discard;
#endif
#ifdef BLEND
  if (c.a < 0.02) discard;
#endif
  // light: daylight where the sky reaches, warm light near lanterns, torches... and the
  // character's own lantern at night (losing 1 level per block, as in Minecraft)
  float held = max(0.0, 15.0 - length(vWorld - uLantern.xyz) / 16.0) * uLantern.w;
  vec3 light = max(uTint * curve(vSky), WARM * curve(max(vBlock, held)));
  vec3 rgb = c.rgb * vShade * max(light, vec3(0.035));
  float fog = 1.0 - exp(-pow(vDist * uFogDensity, 2.0));
  rgb = mix(rgb, uFog, clamp(fog, 0.0, 1.0));
#ifdef BLEND
  outColor = vec4(rgb, c.a);
#else
  outColor = vec4(rgb, 1.0);
#endif
}`;

// Read a .bin (optionally gzipped) mesh made by schem2web.py.
async function loadMesh(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  let buf = await res.arrayBuffer();
  const head = new Uint8Array(buf, 0, 2);
  if (head[0] === 0x1f && head[1] === 0x8b) {   // still gzipped (most hosts serve .gz as-is)
    if (!("DecompressionStream" in window)) throw new Error("no DecompressionStream");
    buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  }
  const hlen = new DataView(buf).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hlen)));
  const start = 4 + hlen;
  const col = header.collision;
  return {
    header,
    vertices: new Uint8Array(buf, start, header.quads * 4 * 16),
    collision: col ? new Uint8Array(buf, start + col.offset, col.bytes) : null,
  };
}

// column-major 4x4 multiply (a * b)
function mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}

// Is any part of this box (build px) inside the view? (clip-space test of its 8 corners)
function boxVisible(m, b) {
  let left = 0, right = 0, below = 0, above = 0, behind = 0, beyond = 0;
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? b[5] : b[2], y = i & 2 ? b[6] : b[3], z = i & 4 ? b[7] : b[4];
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cx < -cw) left++; if (cx > cw) right++;
    if (cy < -cw) below++; if (cy > cw) above++;
    if (cz < -cw) behind++; if (cz > cw) beyond++;
  }
  return left < 8 && right < 8 && below < 8 && above < 8 && behind < 8 && beyond < 8;
}

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

function hexRgb(hex) {
  const n = parseInt(String(hex || "#000").replace("#", ""), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// opts: { file, stand: [x, y, z] (blocks, from the build's corner; y = the floor the feet rest
// on), facing (degrees), fog, fogDistance (blocks), dim (0..1), minPitch,
// maxPixelRatio }, viewer (skinview3d), stage (element the viewer fills).
export async function startScene(opts, viewer, stage) {
  const canvas = document.createElement("canvas");
  canvas.className = "scene-bg";
  canvas.setAttribute("aria-hidden", "true");
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, depth: true, powerPreference: "high-performance" });
  if (!gl) return null;

  const base = new URL(opts.file, location.href);
  const { header, vertices, collision } = await loadMesh(base.href);
  const atlasRes = await fetch(new URL(header.atlas + base.search, base).href);
  const atlas = await decodePNG(await atlasRes.arrayBuffer());

  // three shader variants: solid (no cut-out test), cut-out (leaves...), see-through (glass...)
  const vert = compile(gl, gl.VERTEX_SHADER, VERT);
  const programs = {};
  for (const kind of ["SOLID", "CUTOUT", "BLEND"]) {
    const prog = gl.createProgram();
    gl.attachShader(prog, vert);
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG(kind)));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    const u = {};
    for (const n of ["uProj", "uView", "uModel", "uPosScale", "uPosOffset", "uUvScale", "uTex", "uFog", "uFogDensity", "uTint", "uLantern", "uPacked"]) {
      u[n] = gl.getUniformLocation(prog, n);
    }
    programs[kind] = { prog, u };
  }

  // geometry: 16 bytes per vertex (pos u16x3, uv u16x2, tile u16, shade u8, spare)
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.UNSIGNED_SHORT, false, 16, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.UNSIGNED_SHORT, false, 16, 6);
  gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.UNSIGNED_SHORT, false, 16, 10);
  gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.UNSIGNED_BYTE, false, 16, 12);
  // light byte (files from before light was added: full daylight, no block light)
  // v4: sky and block light per corner (smooth lighting); v3: packed in one byte; older: daylight
  const packed = (header.version || 1) < 4;
  if ((header.version || 1) >= 3) { gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 1, gl.UNSIGNED_BYTE, false, 16, 13); }
  else { gl.disableVertexAttribArray(4); gl.vertexAttrib1f(4, 240); }
  if (!packed) { gl.enableVertexAttribArray(5); gl.vertexAttribPointer(5, 1, gl.UNSIGNED_BYTE, false, 16, 14); }
  else { gl.disableVertexAttribArray(5); gl.vertexAttrib1f(5, 0); }
  const idx = new Uint32Array(header.quads * 6);
  for (let q = 0, v = 0, i = 0; q < header.quads; q++, v += 4) {
    idx[i++] = v; idx[i++] = v + 1; idx[i++] = v + 2;
    idx[i++] = v; idx[i++] = v + 2; idx[i++] = v + 3;
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);

  // textures: one layer per tile, so each repeats on its own and gets proper mipmaps
  const S = header.tileSize, layers = new Uint8Array(S * S * 4 * header.tiles);
  for (let t = 0; t < header.tiles; t++) {
    const ox = (t % header.cols) * S, oy = Math.floor(t / header.cols) * S;
    for (let y = 0; y < S; y++) {
      const from = ((oy + y) * atlas.w + ox) * 4;
      layers.set(atlas.data.subarray(from, from + S * 4), (t * S + y) * S * 4);
    }
  }
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, gl.createTexture());
  gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, S, S, header.tiles, 0, gl.RGBA, gl.UNSIGNED_BYTE, layers);
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);

  // place the build so the standing spot is under the character's feet
  const FEET_Y = -16;   // skinview3d's player stands on y = -16 (its units are skin pixels)
  const [sx, sy, sz] = opts.stand || [header.sizeBlocks[0] / 2, 0, header.sizeBlocks[2] / 2];
  const a = ((opts.facing || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const tx = -sx * 16, ty = -sy * 16, tz = -sz * 16;
  const model = new Float32Array([
    c, 0, -s, 0,
    0, 1, 0, 0,
    s, 0, c, 0,
    c * tx + s * tz, ty + FEET_Y, -s * tx + c * tz, 1,
  ]);

  // ---- camera collision: keep the skin viewer's camera out of blocks
  // world (viewer units) -> blocks from the build's corner
  const toBlock = (x, y, z) => {
    const dx = x - model[12], dy = y - model[13], dz = z - model[14];
    return [(c * dx + -s * dz) / 16, dy / 16, (s * dx + c * dz) / 16];   // inverse of the rotation
  };
  const [bx, by, bz] = header.sizeBlocks;
  const blocked = (p) => {
    const x = Math.floor(p[0]), y = Math.floor(p[1]), z = Math.floor(p[2]);
    if (x < 0 || y < 0 || z < 0 || x >= bx || y >= by || z >= bz) return false;
    const i = (x * by + y) * bz + z;
    return !!(collision[i >> 3] & (1 << (i & 7)));
  };
  let wanted = null, placed = null;   // the distance the user chose, and the one we last set
  function collide() {
    const cam = viewer.camera, t = viewer.controls.target;
    const dx = cam.position.x - t.x, dy = cam.position.y - t.y, dz = cam.position.z - t.z;
    const dist = Math.hypot(dx, dy, dz);
    if (!dist) return;
    // a distance we didn't set came from the user (zoom) or the focus animation
    if (placed === null || Math.abs(dist - placed) > 0.01) wanted = dist;
    const ux = dx / dist, uy = dy / dist, uz = dz / dist;
    let free = wanted;
    for (let d = 0; d <= wanted + 6; d += 0.8) {   // 0.8 px = 1/20 block steps
      if (blocked(toBlock(t.x + ux * d, t.y + uy * d, t.z + uz * d))) { free = Math.max(3, d - 6); break; }
    }
    const want = Math.min(wanted, free);
    if (Math.abs(want - dist) > 0.01) {
      cam.position.set(t.x + ux * want, t.y + uy * want, t.z + uz * want);
      cam.updateMatrixWorld();
    }
    placed = want;
  }
  // ---- the character in the world's light, with a lantern at night
  const lights = { ambient: viewer.globalLight.intensity, camera: viewer.cameraLight.intensity,
    ambientColour: viewer.globalLight.color.getHex(), cameraColour: viewer.cameraLight.color.getHex() };
  // Where the lantern stands while the character is posed (holding it would fight the pose):
  // the block diagonally behind them, on the right if that's free, else on the left; it needs
  // air there and a solid block under it. Viewer units: [x, floor y, z] of the block's centre.
  const groundSpot = (() => {
    if (!collision) return [-16, FEET_Y, -16];
    for (const [ox, oz] of [[-16, -16], [16, -16], [-16, 16], [16, 16]]) {
      const b = toBlock(ox, FEET_Y + 8, oz).map(Math.floor);
      if (blocked([b[0] + 0.5, b[1] + 0.5, b[2] + 0.5]) || !blocked([b[0] + 0.5, b[1] - 0.5, b[2] + 0.5])) continue;
      const x = (b[0] + 0.5) * 16, y = b[1] * 16, z = (b[2] + 0.5) * 16;
      return [c * x + s * z + model[12], y + model[13], -s * x + c * z + model[14]];
    }
    return null;
  })();
  const lantern = opts.lantern ? await makeLantern(viewer, new URL(opts.lantern, location.href), groundSpot).catch((err) => {
    console.warn("Lantern unavailable", err); return null;
  }) : null;
  let enabled = true, ready = false, lanternOn = 0, lanternPos = [0, 0, 0];
  // plants, fences... near the character, copied into the skin viewer so they can hide it
  const near = viewer.playerObject ? (() => {
    try { return makeNearPlants(viewer, header, vertices, atlas, model, collision ? blocked : () => false, opts.stand); }
    catch (err) { console.warn("Near plants unavailable", err); return null; }
  })() : null;
  function lightCharacter() {
    const col = skyColours(nowHours(), skyBase);
    const day = Math.max(...col.tint);
    // ambient and camera light follow the daylight (and its colour)
    // lantern: raised when it gets dark, lowered at daybreak
    // (not when something's already in the right hand: Model settings props)
    const want = col.b < 0.45 && !viewer.heldProps?.right ? 1 : 0;
    lanternOn += (want - lanternOn) * 0.06;
    if (Math.abs(want - lanternOn) < 0.002) lanternOn = want;
    // Minecraft lights a mob evenly by the brightest light where it stands, so a held
    // lantern lights the whole character warmly: daylight plus the lantern's block light
    const sky = 0.25 + 0.75 * day, lamp = (lantern ? lanternOn : 0) * 0.65;
    const rgb = col.tint.map((v, i) => Math.min(1.15, (v / day) * sky + WARM_RGB[i] * lamp));
    viewer.globalLight.intensity = lights.ambient;
    viewer.globalLight.color.setRGB(...rgb);
    viewer.cameraLight.intensity = lights.camera * Math.max(0.3 + 0.7 * day, 0.8 * lamp);
    const ccol = new Array(3).fill(0).map((_, i) => 1 + (WARM_RGB[i] - 1) * Math.min(1, lamp / Math.max(sky, 0.01)) * 0.7);
    viewer.cameraLight.color.setRGB(...ccol);
    if (lantern) lanternPos = lantern.update(lanternOn, !!viewer.lanternDown);
    if (near) {
      const held = lanternOn * 0.8, dim = opts.dim ?? 1;
      near.light(col.tint.map((v, i) => Math.max(v * dim, WARM_RGB[i] * held * 0.6)));
    }
  }
  function restoreCharacter() {
    viewer.globalLight.intensity = lights.ambient; viewer.globalLight.color.setHex(lights.ambientColour);
    viewer.cameraLight.intensity = lights.camera; viewer.cameraLight.color.setHex(lights.cameraColour);
    lanternOn = 0;
    if (lantern) lantern.update(0, false);
    if (near) near.mesh.visible = false;
  }
  const WARM_RGB = [1.0, 0.84, 0.62];   // block light, as in the world's shader
  if (typeof viewer.render === "function") {
    const render = viewer.render.bind(viewer);
    // after the animation and controls move things, before drawing
    viewer.render = () => {
      if (near) near.mesh.visible = enabled;
      if (enabled && ready) { if (collision) collide(); lightCharacter(); }
      render();
    };
  }

  // chunks: [first quad, quads, box (px)] plus kind and world-space centre for sorting
  const opaqueEnd = header.opaqueQuads ?? header.solidQuads, solidEnd = header.solidQuads;
  const chunks = (header.chunks?.length ? header.chunks : [[0, header.quads, -1e6, -1e6, -1e6, 1e6, 1e6, 1e6]]).map((ch) => {
    const mx = (ch[2] + ch[5]) / 2, my = (ch[3] + ch[6]) / 2, mz = (ch[4] + ch[7]) / 2;
    return {
      box: ch, first: ch[0], count: ch[1],
      kind: ch[0] < opaqueEnd ? "SOLID" : ch[0] < solidEnd ? "CUTOUT" : "BLEND",
      cx: model[0] * mx + model[4] * my + model[8] * mz + model[12],
      cy: model[1] * mx + model[5] * my + model[9] * mz + model[13],
      cz: model[2] * mx + model[6] * my + model[10] * mz + model[14],
    };
  });

  const fog = hexRgb(opts.fog || "#1d1610");
  for (const { prog, u } of Object.values(programs)) {
    gl.useProgram(prog);
    gl.uniform1i(u.uTex, 0);
    gl.uniformMatrix4fv(u.uModel, false, model);
    gl.uniform1f(u.uPosScale, header.posScale);
    gl.uniform1f(u.uPosOffset, header.posOffset);
    gl.uniform1f(u.uUvScale, header.uvScale);
    gl.uniform1f(u.uFogDensity, 1 / ((opts.fogDistance || 90) * 16));
    gl.uniform1i(u.uPacked, packed ? 1 : 0);
  }
  gl.enable(gl.DEPTH_TEST);
  gl.clearColor(fog[0], fog[1], fog[2], 1);

  // the sky (resource pack's custom sky), clouds and the page vignette
  const sky = opts.sky !== false ? await createSky(gl, opts.sky || "scene/sky/", opts).catch((err) => {
    console.warn("Sky unavailable", err); return null;
  }) : null;
  const drawClouds = sky && opts.clouds !== false ? createClouds(gl, sky.clouds) : null;
  const drawVignette = createVignette(gl);
  let particles = null;
  if (opts.particles) {
    try {
      const purl = new URL(opts.particles, location.href);
      const pdata = await (await fetch(purl)).json();
      const sheetRes = await fetch(new URL(pdata.texture + purl.search, purl));
      if (!sheetRes.ok) throw new Error(`${pdata.texture}: ${sheetRes.status}`);
      particles = createParticles(gl, pdata, await decodePNG(await sheetRes.arrayBuffer()), blocked, opts.particleRate ?? 1);
    } catch (err) { console.warn("Particles unavailable", err); }
  }
  // the off-screen blocks (colour with see-through alpha + depth, to hide clouds/particles behind them)
  const target = { fb: gl.createFramebuffer(), colour: gl.createTexture(), depth: gl.createTexture(), w: 0, h: 0 };
  function sizeTarget(w, h) {
    if (target.w === w && target.h === h) return;
    target.w = w; target.h = h;
    for (const [t, fmt, type, internal] of [[target.colour, gl.RGBA, gl.UNSIGNED_BYTE, gl.RGBA8],
      [target.depth, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, gl.DEPTH_COMPONENT24]]) {
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, type, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.colour, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, target.depth, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  let lastTick = 0, lastFrame = null;   // what each frame needs from the last drawing of the blocks
  const drawShadow = opts.shadow ? await createShadow(gl, new URL(opts.shadow, location.href), [sx, sy, sz], blocked).catch((err) => {
    console.warn("Shadow unavailable", err); return null;
  }) : null;
  // Time of day (hours): from the app's environment settings, else the config: the visitor's
  // own clock ("local") or a fixed "hh:mm". ?time=hh:mm previews.
  const urlTime = new URLSearchParams(location.search).get("time");
  const timeSetting = urlTime || opts.time || "local";
  const nowHours = () => {
    if (!urlTime && opts.getHours) return opts.getHours();
    if (timeSetting !== "local") { const [h, m] = timeSetting.split(":").map(Number); return (h || 0) + (m || 0) / 60; }
    const d = new Date();
    return d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600;
  };
  const skyBase = opts.skyColour ? hexRgb(opts.skyColour).map((v) => v * 255) : undefined;
  const vignetteColour = fog.map((v) => v * 0.6);
  const cloudHeight = (opts.cloudHeight ?? (header.sizeBlocks[1] + 24)) * 16;   // px, build coords

  // With a world around the character, the camera stays above the floor (it can still look
  // a little up from below the middle).
  viewer.controls.maxPolarAngle = Math.PI / 2 + ((opts.minPitch ?? -15) * -Math.PI) / 180;

  // inside the page backdrop, over its drawn hall and under everything else
  (document.querySelector(".backdrop") || document.body).append(canvas);

  // the stage's place on screen, measured only when it can change
  let rect = stage.getBoundingClientRect();
  const remeasure = () => { rect = stage.getBoundingClientRect(); };
  new ResizeObserver(remeasure).observe(stage);
  addEventListener("resize", remeasure);
  addEventListener("scroll", remeasure, { passive: true });

  const stats = /[?&]scenestats\b/.test(location.search) ? document.createElement("div") : null;
  if (stats) {
    stats.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:99;font:12px monospace;color:#fff;background:#000a;padding:4px 6px;pointer-events:none";
    document.body.append(stats);
  }

  // full screen sharpness at rest (high-DPI screens included, up to 2x)
  const maxRatio = () => Math.min(window.devicePixelRatio || 1, opts.maxPixelRatio ?? 2);
  let scale = 1;            // drops while frames are slow, back to 1 when they're quick
  let lastKey = "", lastWorld = "", lastDrawn = 0, lastChange = 0, drawnScale = 1, avg = 16;
  const proj = new Float32Array(16);

  function frame(now) {
    requestAnimationFrame(frame);
    if (!enabled) return;
    const cam = viewer.camera;
    cam.updateMatrixWorld();
    const W = window.innerWidth, H = window.innerHeight;
    const r = rect;
    const hNow = nowHours();
    // Two kinds of change: the camera or layout (dragging: may draw at lower resolution for
    // speed), and the world itself (time passing, the lantern swinging at night: always drawn
    // sharp, at most 15 times a second).
    const camKey = `${W}x${H}@${window.devicePixelRatio}|${r.left},${r.top},${r.width},${r.height}|${cam.fov}|${cam.matrixWorldInverse.elements.join(",")}`;
    const worldKey = `${Math.floor(hNow * 180)}|${lanternOn.toFixed(2)}` +
      (lanternOn > 0 ? `|${lanternPos.map((v) => v.toFixed(1)).join(",")}` : "");
    const moved = camKey !== lastKey;
    if (moved) { lastKey = camKey; lastChange = now; }
    const changed = worldKey !== lastWorld && now - lastDrawn > 66;
    // still: one sharp redraw once the camera has rested a moment
    const settle = !moved && drawnScale < 1 && now - lastChange > 200;
    const redraw = moved || changed || settle || !lastFrame;
    // sky, clouds, particles: about 30 times a second (and with every redraw of the blocks)
    const due = (sky || drawClouds || particles) && now - lastTick > 30;
    if (!redraw && !due) return;
    if (redraw) drawWorld(now, cam, W, H, r, hNow, moved, worldKey);
    compose(now);
  }

  function drawWorld(now, cam, W, H, r, hNow, moved, worldKey) {
    lastWorld = worldKey;

    // frame-time based resolution, only while the camera moves
    if (moved && now - lastDrawn < 100) {
      avg = avg * 0.8 + (now - lastDrawn) * 0.2;
      if (avg > 26) scale = Math.max(0.6, scale * 0.92);
      else if (avg < 18) scale = Math.min(1, scale * 1.05);
    }
    lastDrawn = now;
    const use = moved ? scale : 1;
    drawnScale = use;
    const ratio = maxRatio() * use;
    const cw = Math.max(1, Math.round(W * ratio)), ch = Math.max(1, Math.round(H * ratio));
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }

    // Same scale as the skin viewer (which fills the stage), centred on the stage.
    const f = (1 / Math.tan((cam.fov * Math.PI) / 360)) * (r.height / H);
    const ox = ((r.left + r.width / 2) - W / 2) / (W / 2), oy = -((r.top + r.height / 2) - H / 2) / (H / 2);
    const near = 2;
    const far = 16 * 1500;
    proj.fill(0);
    proj[0] = f / (W / H); proj[5] = f;
    proj[8] = -ox; proj[9] = -oy;
    proj[10] = -(far + near) / (far - near); proj[11] = -1;
    proj[14] = (-2 * far * near) / (far - near);
    const view = new Float32Array(cam.matrixWorldInverse.elements);
    const mvp = mul(proj, mul(view, model));

    sizeTarget(cw, ch);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb);
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0, 0, 0, 0);   // nothing drawn = see-through: the sky shows there
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const col = { ...skyColours(hNow, skyBase), time: hNow };
    const dim = opts.dim ?? 1;
    // eye -> build directions: undo the camera's turn, then the build's facing
    const e = cam.matrixWorldInverse.elements;
    const toWorld = [];   // column-major 3x3 = Rmodel^T * Rview^T
    for (let col3 = 0; col3 < 3; col3++) {
      const wx = e[col3], wy = e[col3 + 4], wz = e[col3 + 8];   // eye axis col3 in world
      toWorld.push(c * wx - s * wz, wy, s * wx + c * wz);
    }
    const px = cam.position.x, py = cam.position.y, pz = cam.position.z;
    const visible = { SOLID: [], CUTOUT: [], BLEND: [] };
    let drawnQuads = 0;
    for (const chk of chunks) {
      if (!boxVisible(mvp, chk.box)) continue;
      chk.d = (chk.cx - px) ** 2 + (chk.cy - py) ** 2 + (chk.cz - pz) ** 2;
      visible[chk.kind].push(chk);
      drawnQuads += chk.count;
    }
    const vig = [(r.left + r.width / 2) * ratio, (H - (r.top + r.height / 2)) * ratio, Math.max(W, H) * 0.6 * ratio];
    const pass = (kind, list) => {
      if (!list.length) return;
      const { prog, u } = programs[kind];
      gl.useProgram(prog);
      gl.bindVertexArray(vao);
      gl.uniform3fv(u.uFog, sky ? col.horizon : fog);
      gl.uniform3fv(u.uTint, sky ? col.tint.map((v) => v * dim) : [dim, dim, dim]);
      gl.uniform4f(u.uLantern, lanternPos[0], lanternPos[1], lanternPos[2], lanternOn);
      gl.uniformMatrix4fv(u.uProj, false, proj);
      gl.uniformMatrix4fv(u.uView, false, view);
      for (const chk of list) gl.drawElements(gl.TRIANGLES, chk.count * 6, gl.UNSIGNED_INT, chk.first * 24);
    };
    // solid then cut-out nearest first (hidden pixels get skipped), see-through farthest first
    gl.disable(gl.BLEND); gl.depthMask(true);
    pass("SOLID", visible.SOLID.sort((x, y) => x.d - y.d));
    pass("CUTOUT", visible.CUTOUT.sort((x, y) => x.d - y.d));
    // see-through things keep their coverage in the image's alpha, so they show over the sky later
    gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    // the character's round shadow on the ground, as dark as the light there allows
    if (drawShadow) drawShadow(mvp, 0.25 + 0.75 * Math.max(Math.max(...col.tint), lanternOn * 0.8));
    pass("BLEND", visible.BLEND.sort((x, y) => y.d - x.d));
    gl.disable(gl.BLEND); gl.depthMask(true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    // camera position in build px (inverse of the model matrix), for the clouds
    const dx = cam.position.x - model[12], dz = cam.position.z - model[14];
    lastFrame = { cw, ch, vig, mvp, mv: mul(view, model), proj: new Float32Array(proj), view,
      toWorld: new Float32Array(toWorld), lens: new Float32Array([proj[0], proj[5], ox, oy]),
      camBuild: [c * dx - s * dz, 0, s * dx + c * dz],
      light: sky ? col.tint.map((v) => v * dim) : [dim, dim, dim], fog: sky ? col.horizon : fog };
    if (stats) {
      const n = visible.SOLID.length + visible.CUTOUT.length + visible.BLEND.length;
      stats.textContent = `${(1000 / avg).toFixed(0)} fps · ${Math.round(use * 100)}% res · ${n}/${chunks.length} chunks · ${(drawnQuads / 1000).toFixed(0)}k quads`;
    }
  }
  // A frame: the sky (for this moment), the blocks as last drawn, the clouds, particles, vignette
  const fogDensity = 1 / ((opts.fogDistance || 90) * 16);
  // the off-screen world onto the screen, pixel for pixel
  let copyProg = null;
  function copyWorld() {
    if (!copyProg) {
      copyProg = gl.createProgram();
      gl.attachShader(copyProg, compile(gl, gl.VERTEX_SHADER, `#version 300 es
void main() { vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); gl_Position = vec4(p, 0.0, 1.0); }`));
      gl.attachShader(copyProg, compile(gl, gl.FRAGMENT_SHADER, `#version 300 es
precision mediump float;
uniform sampler2D uWorld;
uniform highp sampler2D uDepth;
out vec4 outColor;
// colour is premultiplied by its coverage (see-through blocks over nothing); depth goes along,
// so the clouds and particles drawn after are hidden behind blocks
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  outColor = texelFetch(uWorld, p, 0);
  gl_FragDepth = texelFetch(uDepth, p, 0).r;
}`));
      gl.linkProgram(copyProg);
    }
    gl.useProgram(copyProg);
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.ALWAYS); gl.depthMask(true);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, target.depth);
    gl.uniform1i(gl.getUniformLocation(copyProg, "uDepth"), 1);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, target.colour);
    gl.uniform1i(gl.getUniformLocation(copyProg, "uWorld"), 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.depthFunc(gl.LESS); gl.disable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, null); gl.activeTexture(gl.TEXTURE0);
  }
  function compose(now) {
    const dt = lastTick ? (now - lastTick) / 1000 : 0;
    lastTick = now;
    const f = lastFrame;
    if (!f || target.w !== f.cw || target.h !== f.ch) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, f.cw, f.ch);
    gl.clearColor(f.fog[0], f.fog[1], f.fog[2], 1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const hNow = nowHours();
    const col = { ...skyColours(hNow, skyBase), time: hNow };
    if (sky) sky.draw(f.toWorld, f.lens, col);
    copyWorld();
    if (drawClouds) {
      drawClouds({ proj: f.proj, view: f.view, model, camBuild: f.camBuild, heightPx: cloudHeight, col,
        drift: (Date.now() / 1000) * 0.6 });   // blocks, as fast as Minecraft's clouds
    }
    if (particles) {
      particles.update(dt);
      particles.draw({ mvp: f.mvp, mv: f.mv, depth: target.depth, light: f.light.map((v) => Math.max(v, 0.06)), fog: f.fog, fogDensity });
    }
    drawVignette(f.vig, vignetteColour);
    canvas.classList.add("ready");
  }

  // if the graphics context is dropped (phones do this), the page falls back to its plain background
  canvas.addEventListener("webglcontextlost", () => canvas.remove());
  ready = true;
  requestAnimationFrame(frame);
  const polar = viewer.controls.maxPolarAngle;
  return {
    canvas,
    // turn the whole world (and its effects on the character) off and on
    setEnabled(on) {
      enabled = !!on;
      canvas.hidden = !enabled;
      if (stats) stats.hidden = !enabled;
      viewer.controls.maxPolarAngle = enabled ? polar : Math.PI;
      if (!enabled) restoreCharacter();
      lastKey = "";
    },
    redraw() { lastWorld = ""; },
  };
}

// Excalibur's lantern (exported with schem2web.py --held), in the right hand the way Minecraft
// draws a held item: the arm in its "holding an item" pose, and the pack's own third-person
// display transform (rotation / translation / scale from the item model). Built from
// skinview3d's own three.js classes (taken from objects it already made).
// ground: where it stands while the character is posed (see groundSpot), or null to keep it
// in the hand. It appears and goes with a puff of Minecraft's "poof" cloud.
async function makeLantern(viewer, url, ground) {
  const data = await (await fetch(url)).json();
  const img = await createImageBitmap(await (await fetch(new URL(data.texture + url.search, url))).blob());
  const skin = viewer.playerObject.skin;
  const sample = skin.head.innerLayer;
  const Mesh = sample.constructor;
  const BufferGeometry = Object.getPrototypeOf(sample.geometry.constructor);
  const Attr = sample.geometry.getAttribute("position").constructor;
  const map0 = sample.material.map;
  const canvas = document.createElement("canvas");
  canvas.width = img.width; canvas.height = img.height;
  canvas.getContext("2d").drawImage(img, 0, 0);
  const map = new map0.constructor(canvas);
  map.magFilter = map0.magFilter; map.minFilter = map0.minFilter;
  if ("colorSpace" in map0) map.colorSpace = map0.colorSpace;
  map.needsUpdate = true;

  // Minecraft's chain for an item in the right hand (model space, y down, block units):
  //   at the hand: rotate X -90, rotate Y 180, translate (1/16, 2/16, -10/16)
  //   display:     translate (t/16), rotate X/Y/Z, scale, then centre the model (-0.5)
  // and into skinview3d's arm (y up, front +z, pixels): (x, y, z) -> (x, -y, -z) * 16
  const hand = data.hand || { rotation: [0, 0, 0], translation: [0, 0, 0], scale: [1, 1, 1] };
  const rad = Math.PI / 180;
  const rot = (ax, deg) => {
    const c = Math.cos(deg * rad), s = Math.sin(deg * rad);
    return ax === "x" ? [1, 0, 0, 0, c, -s, 0, s, c] : ax === "y" ? [c, 0, s, 0, 1, 0, -s, 0, c] : [c, -s, 0, s, c, 0, 0, 0, 1];
  };
  const mm = (A, B) => [0, 1, 2].flatMap((r) => [0, 1, 2].map((k) => A[r * 3] * B[k] + A[r * 3 + 1] * B[3 + k] + A[r * 3 + 2] * B[6 + k]));
  const mv = (A, v) => [0, 1, 2].map((r) => A[r * 3] * v[0] + A[r * 3 + 1] * v[1] + A[r * 3 + 2] * v[2]);
  const atHand = mm(rot("x", -90), rot("y", 180));
  const disp = mm(mm(rot("x", hand.rotation[0]), rot("y", hand.rotation[1])), rot("z", hand.rotation[2]));
  const R = mm(atHand, disp);
  const toArm = (p, isNormal) => {
    let v;
    if (isNormal) v = mv(R, p);
    else {
      const q = [(p[0] / 16 - 0.5) * hand.scale[0], (p[1] / 16 - 0.5) * hand.scale[1], (p[2] / 16 - 0.5) * hand.scale[2]];
      const d = mv(disp, q);
      const t = [hand.translation[0] / 16 + d[0], hand.translation[1] / 16 + d[1], hand.translation[2] / 16 + d[2]];
      const h = mv(atHand, [1 / 16 + t[0], 0.125 + t[1], -0.625 + t[2]]);
      v = h.map((x) => x * 16);
    }
    return [v[0], -v[1], -v[2]];
  };
  // Paper-thin parts (the chain's crossed planes) come as a front and a back face in the same
  // place. The material draws both sides of every face anyway, so the two would fight over
  // which shows (flickering): keep one of each such pair.
  const quadKey = (q) => {   // its corners, in any order
    const pts = new Set();
    for (let k = 0; k < 6; k++) pts.add(data.position.slice(q * 18 + k * 3, q * 18 + k * 3 + 3).map((v) => v.toFixed(3)).join(","));
    return [...pts].sort().join("|");
  };
  const seen = new Set();
  const pos = [], nrm = [], uvs = [];
  for (let q = 0; q < data.position.length / 18; q++) {
    const key = quadKey(q);
    if (seen.has(key)) continue;
    seen.add(key);
    for (let i = q * 18; i < q * 18 + 18; i += 3) {
      pos.push(...toArm(data.position.slice(i, i + 3), false));
      nrm.push(...toArm(data.normal.slice(i, i + 3), true));
    }
    uvs.push(...data.uv.slice(q * 12, q * 12 + 12));
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new Attr(new Float32Array(pos), 3));
  geo.setAttribute("normal", new Attr(new Float32Array(nrm), 3));
  geo.setAttribute("uv", new Attr(new Float32Array(uvs.map((v, i) => (i % 2 ? 1 - v : v))), 2));
  const mat = sample.material.clone();
  mat.map = map; mat.transparent = false; mat.alphaTest = 0.5; mat.side = 2;
  mat.emissive?.setRGB?.(1, 0.8, 0.55); mat.emissiveMap = map; mat.emissiveIntensity = 0;
  const mesh = new Mesh(geo, mat);
  const arm = skin.rightArm;
  arm.add(mesh);

  // the same lantern standing on the ground (its block model, centred on the block)
  let standing = null, standGlow = null, poof = null;
  if (ground) {
    const gpos = [], gnrm = [];
    seen.clear();
    for (let q = 0; q < data.position.length / 18; q++) {
      const key = quadKey(q);
      if (seen.has(key)) continue;
      seen.add(key);
      for (let i = q * 18; i < q * 18 + 18; i += 3) {
        const p = data.position.slice(i, i + 3);
        gpos.push(p[0] - 8 + ground[0], p[1] + ground[1], p[2] - 8 + ground[2]);
        gnrm.push(...data.normal.slice(i, i + 3));
      }
    }
    const ggeo = new BufferGeometry();
    ggeo.setAttribute("position", new Attr(new Float32Array(gpos), 3));
    ggeo.setAttribute("normal", new Attr(new Float32Array(gnrm), 3));
    ggeo.setAttribute("uv", geo.getAttribute("uv").clone());
    standing = new Mesh(ggeo, mat);
    standing.visible = false;
    viewer.scene.add(standing);
    standGlow = new viewer.cameraLight.constructor(0xffc985, 0, 160, 1);
    standGlow.position.set(ground[0], ground[1] + 5, ground[2]);
    viewer.scene.add(standGlow);
    poof = await makePoof(viewer, Mesh, BufferGeometry, Attr, map0, sample.material).catch(() => null);
  }
  // its light comes from the middle of the lantern
  const glow = new viewer.cameraLight.constructor(0xffc985, 0, 160, 1);
  const centre = toArm([8, 5, 8], false);
  glow.position.set(...centre);
  arm.add(glow);
  mesh.visible = false;
  return {
    // w: 0 (day) .. 1 (night). Returns the lantern's position in the viewer's world.
    update(w, down) {
      const onGround = !!standing && down;
      if (standing) {
        const show = w > 0.5 && onGround;
        if (show !== standing.visible) poof?.burst(ground[0], ground[1] + 4, ground[2]);
        standing.visible = show;
        standGlow.intensity = onGround ? 7 * w : 0;
      }
      poof?.tick();
      mesh.visible = w > 0.5 && !onGround;
      if (onGround) {
        glow.intensity = 0;
        mat.emissiveIntensity = 0.55 * w;
        return [ground[0], ground[1] + 5, ground[2]];
      }
      // slim arms: Minecraft moves the hand half a pixel in
      const nudge = skin.slim ? 0.5 : 0;
      mesh.position.x = nudge;
      glow.position.x = centre[0] + nudge;
      if (w > 0) {
        // Minecraft's "holding an item" arm: half the swing, raised 18 degrees forward
        arm.rotation.x = arm.rotation.x * (1 - w) + (arm.rotation.x * 0.5 - Math.PI / 10) * w;
      }
      glow.intensity = 7 * w;
      mat.emissiveIntensity = 0.55 * w;
      arm.updateMatrixWorld(true);
      const m = glow.matrixWorld.elements;
      return [m[12], m[13], m[14]];
    },
  };
}

// Minecraft's "poof" (the cloud when a mob vanishes): grey puffs that drift a little and shrink
// through the pack's generic_7..generic_0 sprites (scene/poof.png, a strip of the eight).
// Drawn in the skin viewer's scene as quads that always face the camera.
async function makePoof(viewer, Mesh, BufferGeometry, Attr, map0, sampleMat) {
  const img = await createImageBitmap(await (await fetch(new URL("scene/poof.png", location.href))).blob());
  const canvas = document.createElement("canvas");
  canvas.width = img.width; canvas.height = img.height;
  canvas.getContext("2d").drawImage(img, 0, 0);
  const map = new map0.constructor(canvas);
  map.magFilter = map0.magFilter; map.minFilter = map0.minFilter;
  if ("colorSpace" in map0) map.colorSpace = map0.colorSpace;
  map.needsUpdate = true;
  const N = 24;
  const pos = new Attr(new Float32Array(N * 18), 3), uv = new Attr(new Float32Array(N * 12), 2);
  const col = new Attr(new Float32Array(N * 18), 3);
  const nrm = new Attr(new Float32Array(N * 18).map((_, i) => (i % 3 === 2 ? 1 : 0)), 3);
  const geo = new BufferGeometry();
  geo.setAttribute("position", pos); geo.setAttribute("uv", uv); geo.setAttribute("color", col); geo.setAttribute("normal", nrm);
  const mat = sampleMat.clone();
  mat.map = map; mat.transparent = true; mat.alphaTest = 0.1; mat.side = 2; mat.depthWrite = false;
  mat.vertexColors = true;
  mat.emissive?.setRGB?.(1, 1, 1); mat.emissiveMap = map; mat.emissiveIntensity = 0.7;
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.renderOrder = 5;
  viewer.scene.add(mesh);
  let parts = [], last = 0;
  const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) * 1.15;
  return {
    // x, y, z: the middle of the block the cloud fills (viewer units)
    burst(x, y, z) {
      parts = [];
      for (let i = 0; i < 20; i++) {
        parts.push({
          p: [x + (Math.random() - 0.5) * 12, y + (Math.random() - 0.5) * 10, z + (Math.random() - 0.5) * 12],
          // blocks per tick, as Minecraft: a small random push
          v: [gauss() * 0.02 * 16, gauss() * 0.02 * 16 + 0.3, gauss() * 0.02 * 16],
          age: 0, life: 16 / (Math.random() * 0.8 + 0.2) + 2,
          size: 0.2 * (Math.random() * 0.5 + 0.5) * 2 * 16, grey: Math.random() * 0.3 + 0.7,
        });
      }
      last = performance.now();
      mesh.visible = true;
    },
    tick() {
      if (!parts.length) return;
      const now = performance.now(), ticks = Math.min(5, (now - last) / 50);
      last = now;
      parts = parts.filter((q) => (q.age += ticks) < q.life);
      if (!parts.length) { mesh.visible = false; return; }
      const e = viewer.camera.matrixWorld.elements;
      const R = [e[0], e[1], e[2]], U = [e[4], e[5], e[6]];
      const P = pos.array, T = uv.array, C = col.array;
      P.fill(0);
      parts.forEach((q, k) => {
        for (let a = 0; a < 3; a++) { q.p[a] += q.v[a] * ticks; q.v[a] *= Math.pow(0.9, ticks); }
        const h = q.size / 2, f = 7 - Math.min(7, Math.floor((q.age / q.life) * 8));
        const corner = (sx, sy) => [0, 1, 2].map((a) => q.p[a] + (R[a] * sx + U[a] * sy) * h);
        const quad = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, -1), corner(1, 1), corner(-1, 1)];
        const u0 = f / 8, u1 = (f + 1) / 8;
        const uvq = [[u0, 0], [u1, 0], [u1, 1], [u0, 0], [u1, 1], [u0, 1]];
        quad.forEach((c3, j) => {
          P.set(c3, (k * 6 + j) * 3);
          T.set(uvq[j], (k * 6 + j) * 2);
          C.set([q.grey, q.grey, q.grey], (k * 6 + j) * 3);
        });
      });
      pos.needsUpdate = uv.needsUpdate = col.needsUpdate = true;
      geo.setDrawRange(0, parts.length * 6);
    },
  };
}

// Minecraft's entity shadow (misc/shadow.png): a square of 2 x radius blocks centred on the
// feet, laid on the top of each block below it, fading out as the ground gets further down.
// at: the feet (blocks, build coords). blocked(x, y, z) says whether a block is solid.
async function createShadow(gl, url, at, blocked, radius = 0.5) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const png = await decodePNG(await res.arrayBuffer());
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, png.w, png.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, png.data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  // one quad per block top under the shadow: x, y, z (px), u, v, alpha
  const [fx, fy, fz] = at, data = [];
  const x0 = fx - radius, x1 = fx + radius, z0 = fz - radius, z1 = fz + radius;
  for (let bx = Math.floor(x0); bx < x1; bx++) {
    for (let bz = Math.floor(z0); bz < z1; bz++) {
      for (let by = Math.ceil(fy) - 1; by >= Math.floor(fy) - 2; by--) {
        if (!blocked([bx + 0.5, by + 0.5, bz + 0.5])) continue;
        const top = by + 1, alpha = 0.5 * (1 - (fy - top) / 2);
        if (alpha <= 0 || top > fy + 0.01) break;
        const ax = Math.max(bx, x0), bx2 = Math.min(bx + 1, x1), az = Math.max(bz, z0), bz2 = Math.min(bz + 1, z1);
        const corner = (x, z) => [x * 16, top * 16 + 0.05, z * 16, (x - x0) / (2 * radius), (z - z0) / (2 * radius), alpha];
        data.push(...corner(ax, az), ...corner(bx2, az), ...corner(bx2, bz2), ...corner(ax, az), ...corner(bx2, bz2), ...corner(ax, bz2));
        break;
      }
    }
  }
  if (!data.length) return null;
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aUvA;
uniform mat4 uMvp;
out vec3 vUvA;
void main() { vUvA = aUvA; gl_Position = uMvp * vec4(aPos, 1.0); }`));
  gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, `#version 300 es
precision mediump float;
in vec3 vUvA;
uniform sampler2D uTex;
uniform float uLight;
out vec4 outColour;
void main() { outColour = vec4(0.0, 0.0, 0.0, texture(uTex, vUvA.xy).a * vUvA.z * uLight); }`));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const uMvp = gl.getUniformLocation(prog, "uMvp"), uLight = gl.getUniformLocation(prog, "uLight");
  gl.useProgram(prog);
  gl.uniform1i(gl.getUniformLocation(prog, "uTex"), 0);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  const count = data.length / 6;
  // mvp: build px -> clip; light: 0..1 brightness where the shadow falls
  return (mvp, light) => {
    gl.useProgram(prog);
    gl.bindVertexArray(vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniformMatrix4fv(uMvp, false, mvp);
    gl.uniform1f(uLight, light);
    gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-1, -2);
    gl.drawArrays(gl.TRIANGLES, 0, count);
    gl.disable(gl.POLYGON_OFFSET_FILL);
  };
}


// The skin viewer draws on its own canvas, over the world, so the character showed in front of
// everything, even grass and flowers between it and the camera. This copies the small
// see-past things near the character (plants, fences, rails, lanterns: anything that isn't a
// solid block the camera stays out of) into the skin viewer's scene. They're drawn after the
// character and only where the character is (the copy is blended by what's already there:
// nothing there = nothing drawn), so the world's own drawing shows everywhere else, and where a
// plant is in front of the character, it covers it.
function makeNearPlants(viewer, header, vertices, atlas, model, blocked, stand, radius = 7) {
  const skin = viewer.playerObject.skin;
  const sample = skin.head.innerLayer;
  const Mesh = sample.constructor;
  const BufferGeometry = Object.getPrototypeOf(sample.geometry.constructor);
  const Attr = sample.geometry.getAttribute("position").constructor;
  const [sx, sy, sz] = stand || [header.sizeBlocks[0] / 2, 0, header.sizeBlocks[2] / 2];
  const dv = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  const S = header.tileSize, AW = atlas.w, AH = atlas.h;
  const pos = [], uv = [];
  const P = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]], T = [[0, 0], [0, 0], [0, 0], [0, 0]];
  for (let q = 0; q < header.quads; q++) {
    let tile = 0, cx = 0, cy = 0, cz = 0, outside = false;
    for (let k = 0; k < 4; k++) {
      const o = (q * 4 + k) * 16;
      for (let a = 0; a < 3; a++) P[k][a] = dv.getUint16(o + a * 2, true) * header.posScale + header.posOffset;
      T[k][0] = dv.getUint16(o + 6, true) * header.uvScale;
      T[k][1] = dv.getUint16(o + 8, true) * header.uvScale;
      tile = dv.getUint16(o + 10, true);
      if (T[k][0] < -0.001 || T[k][0] > 1.001 || T[k][1] < -0.001 || T[k][1] > 1.001) outside = true;
      cx += P[k][0] / 4; cy += P[k][1] / 4; cz += P[k][2] / 4;
    }
    if (outside) continue;   // big merged faces of whole blocks: never in the way
    const bx = cx / 16, by = cy / 16, bz = cz / 16;
    if (Math.abs(bx - sx) > radius || Math.abs(bz - sz) > radius || by < sy - 2 || by > sy + 6) continue;
    // the block the face belongs to: a little behind it, against its facing
    const e1 = P[1].map((v, a) => v - P[0][a]), e2 = P[3].map((v, a) => v - P[0][a]);
    const nx = e1[1] * e2[2] - e1[2] * e2[1], ny = e1[2] * e2[0] - e1[0] * e2[2], nz = e1[0] * e2[1] - e1[1] * e2[0];
    const nl = Math.hypot(nx, ny, nz) || 1;
    if (blocked([bx - nx / nl * 0.02, by - ny / nl * 0.02, bz - nz / nl * 0.02])) continue;
    const tx = (tile % header.cols) * S, ty = Math.floor(tile / header.cols) * S;
    for (const k of [0, 1, 2, 0, 2, 3]) {
      const [x, y, z] = P[k];
      pos.push(model[0] * x + model[4] * y + model[8] * z + model[12],
        model[1] * x + model[5] * y + model[9] * z + model[13],
        model[2] * x + model[6] * y + model[10] * z + model[14]);
      uv.push((tx + T[k][0] * S) / AW, 1 - (ty + T[k][1] * S) / AH);
    }
  }
  if (!pos.length) return null;
  const geo = new BufferGeometry();
  geo.setAttribute("position", new Attr(new Float32Array(pos), 3));
  geo.setAttribute("uv", new Attr(new Float32Array(uv), 2));
  geo.computeVertexNormals?.();

  const canvas = document.createElement("canvas");
  canvas.width = AW; canvas.height = AH;
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(atlas.data.buffer, atlas.data.byteOffset, atlas.data.byteLength), AW, AH), 0, 0);
  const map0 = sample.material.map;
  const map = new map0.constructor(canvas);
  map.magFilter = map0.magFilter; map.minFilter = map0.minFilter;   // pixel-sharp, as the skin
  map.generateMipmaps = false;
  if ("colorSpace" in map0) map.colorSpace = map0.colorSpace;
  map.needsUpdate = true;

  // unlit: the colour is the texture times the world's light there (set by light())
  const mat = sample.material.clone();
  mat.map = map; mat.alphaTest = 0.5; mat.side = 2; mat.transparent = true;
  mat.color?.setRGB?.(0, 0, 0);
  if ("roughness" in mat) { mat.roughness = 1; mat.metalness = 0; }
  mat.emissiveMap = map; mat.emissive?.setRGB?.(1, 1, 1); mat.emissiveIntensity = 1;
  // drawn only over the character: colour * (what's there's coverage), what's there * 0
  mat.blending = 5;                  // THREE.CustomBlending
  mat.blendSrc = 206; mat.blendDst = 200;             // DstAlphaFactor, ZeroFactor
  mat.blendSrcAlpha = 206; mat.blendDstAlpha = 200;
  mat.depthWrite = false;
  const mesh = new Mesh(geo, mat);
  mesh.renderOrder = 100;
  mesh.frustumCulled = false;
  viewer.scene.add(mesh);
  return {
    mesh,
    // the viewer's colour handling comes out brighter than the world's for the same
    // numbers (measured against the world's own plants), so the light is scaled to match
    light(rgb) { mat.emissive.setRGB(rgb[0] / 1.18, rgb[1] / 1.18, rgb[2] / 1.18); },
  };
}
