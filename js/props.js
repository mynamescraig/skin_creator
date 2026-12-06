// Props held in the character's hands (Model settings): tools, weapons and shields from the
// Excalibur pack, made by props2web.py (scene/props/: index.json plus one mesh per prop, in the
// same format as the held lantern).
//
// Each prop is put in the hand the way Minecraft does it (ItemInHandLayer): at the hand,
// rotate X -90, rotate Y 180, move (±1/16, 2/16, -10/16), then the model's own third-person
// display for that hand (translate, rotate, scale, centred). And, as in Minecraft, an arm
// holding something hangs half as far and is raised 18° forward (only in the plain
// animations: punches, sword swings and poses move the arm themselves).

const rad = Math.PI / 180;
const rot = (ax, deg) => {
  const c = Math.cos(deg * rad), s = Math.sin(deg * rad);
  return ax === "x" ? [1, 0, 0, 0, c, -s, 0, s, c] : ax === "y" ? [c, 0, s, 0, 1, 0, -s, 0, c] : [c, -s, 0, s, c, 0, 0, 0, 1];
};
const mm = (A, B) => [0, 1, 2].flatMap((r) => [0, 1, 2].map((k) => A[r * 3] * B[k] + A[r * 3 + 1] * B[3 + k] + A[r * 3 + 2] * B[6 + k]));
const mv = (A, v) => [0, 1, 2].map((r) => A[r * 3] * v[0] + A[r * 3 + 1] * v[1] + A[r * 3 + 2] * v[2]);

// Mesh data (as exported) -> positions/normals/uvs in the arm's space, for one hand.
export function armGeometry(data, side) {
  let hand = (side === "left" ? data.handLeft : data.hand) || data.hand || { rotation: [0, 0, 0], translation: [0, 0, 0], scale: [1, 1, 1] };
  // left hand: Minecraft mirrors the display (ItemTransform.apply with leftHand)
  if (side === "left") {
    hand = { ...hand, translation: [-hand.translation[0], hand.translation[1], hand.translation[2]],
      rotation: [hand.rotation[0], -hand.rotation[1], -hand.rotation[2]] };
  }
  const atHand = mm(rot("x", -90), rot("y", 180));
  const disp = mm(mm(rot("x", hand.rotation[0]), rot("y", hand.rotation[1])), rot("z", hand.rotation[2]));
  const R = mm(atHand, disp);
  const sx = side === "left" ? -1 : 1;
  const toArm = (p, isNormal) => {
    let v;
    if (isNormal) v = mv(R, p);
    else {
      const q = [(p[0] / 16 - 0.5) * hand.scale[0], (p[1] / 16 - 0.5) * hand.scale[1], (p[2] / 16 - 0.5) * hand.scale[2]];
      const d = mv(disp, q);
      const t = [hand.translation[0] / 16 + d[0], hand.translation[1] / 16 + d[1], hand.translation[2] / 16 + d[2]];
      v = mv(atHand, [sx / 16 + t[0], 0.125 + t[1], -0.625 + t[2]]).map((x) => x * 16);
    }
    return [v[0], -v[1], -v[2]];
  };
  // a front and back face in the same place would flicker against each other: keep one
  const quadKey = (q) => {
    const pts = new Set();
    for (let k = 0; k < 6; k++) pts.add(data.position.slice(q * 18 + k * 3, q * 18 + k * 3 + 3).map((v) => v.toFixed(3)).join(","));
    return [...pts].sort().join("|");
  };
  const seen = new Set(), pos = [], nrm = [], uvs = [];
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
  return { pos, nrm, uvs: uvs.map((v, i) => (i % 2 ? 1 - v : v)) };
}

// props.index(): the groups; props.set(side, id | null); props.held: { right, left } ids.
// armPose(): call after the animation each frame (holding arms).
export function createProps(viewer, indexUrl, { holdingPose = () => true } = {}) {
  const skin = viewer.playerObject.skin;
  const sample = skin.head.innerLayer;
  const Mesh = sample.constructor;
  const BufferGeometry = Object.getPrototypeOf(sample.geometry.constructor);
  const Attr = sample.geometry.getAttribute("position").constructor;
  // the skin's texture, to make the props' textures the same kind (it appears once a skin loads)
  const skinMap = () => new Promise((resolve) => {
    const check = () => (sample.material.map ? resolve(sample.material.map) : setTimeout(check, 100));
    check();
  });
  const base = new URL(indexUrl, location.href);
  let index = null;
  const cache = new Map();   // id -> Promise<{ data, map }>
  const meshes = { right: null, left: null };
  const held = { right: null, left: null };
  let token = { right: 0, left: 0 };

  async function load(id) {
    if (!cache.has(id)) {
      cache.set(id, (async () => {
        const url = new URL(id + ".json" + base.search, base);
        const data = await (await fetch(url)).json();
        const img = await createImageBitmap(await (await fetch(new URL(data.texture + base.search, base))).blob());
        const map0 = await skinMap();
        const canvas = document.createElement("canvas");
        canvas.width = img.width; canvas.height = img.height;
        canvas.getContext("2d").drawImage(img, 0, 0);
        const map = new map0.constructor(canvas);
        map.magFilter = map0.magFilter; map.minFilter = map0.minFilter;
        if ("colorSpace" in map0) map.colorSpace = map0.colorSpace;
        map.needsUpdate = true;
        return { data, map };
      })().catch((err) => { cache.delete(id); throw err; }));
    }
    return cache.get(id);
  }

  async function set(side, id) {
    const my = ++token[side];
    held[side] = id || null;
    viewer.heldProps = { ...held };
    const arm = side === "left" ? skin.leftArm : skin.rightArm;
    if (meshes[side]) { arm.remove(meshes[side]); meshes[side].geometry.dispose(); meshes[side] = null; }
    if (!id) return;
    let made;
    try { made = await load(id); } catch (err) { console.warn("Prop unavailable", id, err); return; }
    if (my !== token[side]) return;
    const g = armGeometry(made.data, side);
    const geo = new BufferGeometry();
    geo.setAttribute("position", new Attr(new Float32Array(g.pos), 3));
    geo.setAttribute("normal", new Attr(new Float32Array(g.nrm), 3));
    geo.setAttribute("uv", new Attr(new Float32Array(g.uvs), 2));
    const mat = sample.material.clone();
    mat.map = made.map; mat.transparent = false; mat.alphaTest = 0.5; mat.side = 2;
    if (mat.emissive) mat.emissive.setRGB(0, 0, 0);
    const mesh = new Mesh(geo, mat);
    arm.add(mesh);
    meshes[side] = mesh;
  }

  return {
    async index() {
      if (!index) index = await (await fetch(base)).json();
      return index;
    },
    set,
    get held() { return { ...held }; },
    // Minecraft's "holding an item" arm, after the animation has posed it
    armPose() {
      const nudge = skin.slim ? 0.5 : 0;
      for (const side of ["right", "left"]) {
        const m = meshes[side];
        if (!m) continue;
        m.position.x = side === "right" ? nudge : -nudge;
        if (!holdingPose()) continue;
        const arm = side === "left" ? skin.leftArm : skin.rightArm;
        arm.rotation.x = arm.rotation.x * 0.5 - Math.PI / 10;
      }
    },
  };
}
