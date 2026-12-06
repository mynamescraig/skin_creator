// Armour worn on the model (Model settings): helmet, chestplate, leggings and boots in each
// material, plus the elytra, all with the Excalibur pack's textures (scene/armor/, copied from
// textures/entity/equipment/humanoid, humanoid_leggings and wings).
//
// Built the way Minecraft's armour model is: the player's boxes again, grown outward
// (1 px for the helmet, chestplate and boots, ½ px for leggings), on a 64×32 texture with the
// classic skin layout. The left arm and leg reuse the right ones' texture, mirrored. Armour arms
// are always 4 px wide, as in Minecraft, even on slim skins. Each piece hangs off skinview3d's
// own body part, so it moves with every animation and pose.

export const ARMOR_MATERIALS = [
  ["leather", "Leather"], ["chainmail", "Chainmail"], ["copper", "Copper"], ["iron", "Iron"],
  ["gold", "Gold"], ["diamond", "Diamond"], ["netherite", "Netherite"],
];
export const ARMOR_SLOTS = [["head", "Helmet"], ["chest", "Chestplate"], ["legs", "Leggings"], ["feet", "Boots"]];
export const LEATHER_DEFAULT = "#a06540";   // Minecraft's undyed leather

// [body part, texture u, v, w, h, d, offset in the part, grow, mirrored]
const PIECES = {
  head: [["head", 0, 0, 8, 8, 8, [0, 4, 0], 1], ["head", 32, 0, 8, 8, 8, [0, 4, 0], 1.5]],
  chest: [["body", 16, 16, 8, 12, 4, [0, 0, 0], 1],
    ["rightArm", 40, 16, 4, 12, 4, [-1, -4, 0], 1], ["leftArm", 40, 16, 4, 12, 4, [1, -4, 0], 1, true]],
  legs: [["body", 16, 16, 8, 12, 4, [0, 0, 0], 0.5],
    ["rightLeg", 0, 16, 4, 12, 4, [0, -6, 0], 0.5], ["leftLeg", 0, 16, 4, 12, 4, [0, -6, 0], 0.5, true]],
  feet: [["rightLeg", 0, 16, 4, 12, 4, [0, -6, 0], 1], ["leftLeg", 0, 16, 4, 12, 4, [0, -6, 0], 1, true]],
};

// skinview3d's box UV layout (its setSkinUVs), for a 64×32 texture.
function boxUVs(geometry, u, v, w, h, d) {
  const tw = 64, th = 32;
  const q = (x1, y1, x2, y2) => [[x1 / tw, 1 - y2 / th], [x2 / tw, 1 - y2 / th], [x2 / tw, 1 - y1 / th], [x1 / tw, 1 - y1 / th]];
  const top = q(u + d, v, u + w + d, v + d), bottom = q(u + w + d, v, u + 2 * w + d, v + d);
  const left = q(u, v + d, u + d, v + d + h), front = q(u + d, v + d, u + w + d, v + d + h);
  const right = q(u + w + d, v + d, u + w + 2 * d, v + h + d), back = q(u + w + 2 * d, v + d, u + 2 * w + 2 * d, v + h + d);
  const faces = [
    [right[3], right[2], right[0], right[1]], [left[3], left[2], left[0], left[1]],
    [top[3], top[2], top[0], top[1]], [bottom[0], bottom[1], bottom[3], bottom[2]],
    [front[3], front[2], front[0], front[1]], [back[3], back[2], back[0], back[1]],
  ];
  const attr = geometry.attributes.uv;
  attr.set(new Float32Array(faces.flat(2)));
  attr.needsUpdate = true;
}

const loadImage = (url) => new Promise((ok, fail) => {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => ok(img);
  img.onerror = () => fail(new Error(`couldn't load ${url}`));
  img.src = url;
});

// base: the armour folder, e.g. "scene/armor/" (the deploy may add "?<hash>", kept for every file).
export function createArmor(viewer, base) {
  const [folder0, stamp = ""] = base.split("?");
  const player = viewer.playerObject;
  const skin = player.skin;
  const Box = skin.head.innerLayer.geometry.constructor;
  const Mesh = skin.head.innerLayer.constructor;
  const outerMat = skin.head.outerLayer.material;
  const url = (path) => `${folder0.replace(/\/?$/, "/")}${path}${stamp ? `?${stamp}` : ""}`;
  const images = new Map();
  const image = (path) => {
    if (!images.has(path)) images.set(path, loadImage(url(path)).catch(() => null));
    return images.get(path);
  };
  const worn = {};          // slot -> { meshes, material }
  const want = {};          // slot -> latest request (an older load that finishes late is dropped)

  // Leather is grey in the pack and tinted by the dye (default brown), with an untinted overlay.
  async function texture(folder, material, leather) {
    const img = await image(`${folder}/${material}.png`);
    if (!img) return null;
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    if (material === "leather") {
      const data = g.getImageData(0, 0, c.width, c.height);
      const t = parseInt(leather.slice(1), 16), tr = t >> 16, tg = (t >> 8) & 255, tb = t & 255;
      for (let i = 0; i < data.data.length; i += 4) {
        data.data[i] = (data.data[i] * tr) / 255;
        data.data[i + 1] = (data.data[i + 1] * tg) / 255;
        data.data[i + 2] = (data.data[i + 2] * tb) / 255;
      }
      g.putImageData(data, 0, 0);
      const over = await image(`${folder}/leather_overlay.png`);
      if (over) g.drawImage(over, 0, 0);
    }
    const skinMap = skin.map || outerMat.map;
    const Tex = skinMap ? skinMap.constructor : null;
    if (!Tex) return null;
    const tex = new Tex(c);
    for (const k of ["magFilter", "minFilter", "colorSpace", "generateMipmaps"]) if (k in skinMap) tex[k] = skinMap[k];
    tex.needsUpdate = true;
    return tex;
  }

  function clear(slot) {
    const w = worn[slot];
    if (!w) return;
    for (const m of w.meshes) { m.parent?.remove(m); m.geometry.dispose(); }
    w.material.map?.dispose();
    w.material.dispose();
    delete worn[slot];
  }

  // Wait until skinview3d has a skin texture (its constructor class is borrowed).
  const ready = () => new Promise((ok) => {
    const tick = () => (skin.map || outerMat.map ? ok() : setTimeout(tick, 100));
    tick();
  });

  async function wear(slot, material, leather) {
    const id = (want[slot] || 0) + 1;
    want[slot] = id;
    await ready();
    const folder = slot === "legs" ? "humanoid_leggings" : "humanoid";
    const tex = material ? await texture(folder, material, leather) : null;
    if (want[slot] !== id) { tex?.dispose(); return; }
    clear(slot);
    if (!tex) return;
    const mat = outerMat.clone();
    mat.map = tex;
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -1;   // draw over the skin's own outer layer where they touch
    mat.polygonOffsetUnits = -1;
    const meshes = PIECES[slot].map(([part, u, v, w, h, d, off, grow, mirror]) => {
      const geo = new Box(1, 1, 1);
      boxUVs(geo, u, v, w, h, d);
      const mesh = new Mesh(geo, mat);
      mesh.scale.set((w + 2 * grow) * (mirror ? -1 : 1), h + 2 * grow, d + 2 * grow);
      mesh.position.set(...off);
      // The legs overlap (skinview3d puts them at x = ±1.9), so the two boots' (and leggings')
      // front, back and bottom faces share planes and flicker. Same fix as the skin's leg layer:
      // the right leg's piece moves 0.02 px forward and down, its size unchanged.
      if (part === "rightLeg") { mesh.position.z += 0.02; mesh.position.y -= 0.02; }
      mesh.name = `armor-${slot}`;
      skin[part].add(mesh);
      return mesh;
    });
    worn[slot] = { meshes, material: mat };
  }

  let elytraOn = false;
  async function elytra(on) {
    elytraOn = on;
    if (!on) { if (player.backEquipment === "elytra") viewer.resetCape(); return; }
    const img = await image("wings/elytra.png");
    if (!img || !elytraOn) return;
    viewer.loadCape(img, { backEquipment: "elytra" });
  }

  // state: { head, chest, legs, feet: material | null, leather: "#rrggbb" }; chest may be
  // "elytra" (it takes the chestplate's slot, as in Minecraft)
  let last = {};
  return {
    async apply(state) {
      const jobs = [];
      for (const [slot] of ARMOR_SLOTS) {
        let m = state[slot] || null;
        if (m === "elytra") m = null;
        const tint = m === "leather" ? state.leather : "";
        const key = `${m}|${tint}`;
        if (last[slot] !== key) { last[slot] = key; jobs.push(wear(slot, m, state.leather || LEATHER_DEFAULT)); }
      }
      const wings = state.chest === "elytra";
      if (last.elytra !== wings) { last.elytra = wings; jobs.push(elytra(wings)); }
      await Promise.all(jobs);
    },
  };
}
