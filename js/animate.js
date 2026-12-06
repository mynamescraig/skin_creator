// "Checking itself out" reactions for the 3D preview.
// One skinview3d FunctionAnimation runs the whole time: a lively idle, plus a
// routine layered on top whenever react() is called. Each routine:
//   1. notices  — a quick dip-and-pop, like a double take
//   2. inspects — looks at the body area that changed and works through it
//   3. finishes — a random flourish (hop, nod, spin… or nothing)
// A final guard pass keeps limbs and head from clipping into each other.
//
// Pose keys are offsets added to the idle pose (radians, except bob = pixels):
//   headX (+ = look down)  headY (+ = turn to its left)  headZ (tilt)
//   lArmX / rArmX (- = raise forward)  lArmZ / rArmZ (outward: l +, r -)
//   lArmY / rArmY (twist the arm along its length)
//   lLegX / rLegX (- = lift forward)   turn (whole body)   bob (hop height)

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const clamp01 = (x) => clamp(x, 0, 1);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const TAU = Math.PI * 2;

// Eases in with a little overshoot ("back" easing) for a snappy, springy feel.
const backOut = (t) => { const c = 1.2; const x = t - 1; return 1 + (c + 1) * x * x * x + c * x * x; };

// 0 -> 1 -> 0 window over [a, b]: springs in over `r`, eases out over `r`.
const pop = (u, a, b, r = 0.14) => {
  const rise = u <= a ? 0 : u >= a + r ? 1 : backOut((u - a) / r);
  return rise * (1 - smooth(b - r, b, u));
};

// side: +1 = its left, -1 = its right. Helpers pick the matching limb.
const arm = (side, axis) => (side > 0 ? "lArm" : "rArm") + axis;
const leg = (side) => (side > 0 ? "lLegX" : "rLegX");
const out = (side) => side; // outward roll sign for that side's arm (l +, r -)

// ---------------------------------------------------------------------------
// Inspect routines: (u = 0..1, s = seconds, p = random params) -> pose offsets
// p.side picks which side it starts with, p.amp scales movement, p.zip speeds wiggles.

const ROUTINES = {
  // Hair / headwear: look up, scan side to side, reach up from the side to adjust it.
  checkHead: {
    dur: 2.4,
    pose: (u, s, { side, amp, zip }) => {
      const w = pop(u, 0, 1, 0.18);
      const h1 = pop(u, 0.05, 0.55);
      const h2 = pop(u, 0.45, 0.95);
      return {
        headX: -0.32 * w,
        headY: 0.18 * Math.sin(TAU * u * 1.5) * w,
        headZ: 0.06 * side * Math.sin(TAU * u) * w,
        [arm(side, "Z")]: (2.25 * amp + 0.1 * Math.sin(s * 15 * zip)) * out(side) * h1,
        [arm(side, "X")]: -0.45 * h1,
        [arm(side, "Y")]: 0.5 * Math.sin(s * 10 * zip) * h1,
        [arm(-side, "Z")]: (2.25 * amp + 0.1 * Math.sin(s * 15 * zip + 2)) * out(-side) * h2,
        [arm(-side, "X")]: -0.45 * h2,
        [arm(-side, "Y")]: 0.5 * Math.sin(s * 10 * zip + 1) * h2,
      };
    },
  },

  // Eyes / mouth / ears / facial hair: mirror-check both sides of the face,
  // a thoughtful hand-to-chin, then a pleased double nod.
  checkFace: {
    dur: 2.4,
    pose: (u, s, { side, amp, zip }) => {
      const w = pop(u, 0, 1, 0.18);
      const scan = pop(u, 0, 0.7);
      const chin = pop(u, 0.12, 0.7);
      const nod = pop(u, 0.68, 1, 0.1);
      return {
        headY: 0.6 * amp * side * Math.sin(TAU * u / 0.7) * scan,
        headZ: 0.25 * side * Math.sin(TAU * u / 0.7 + 0.7) * scan,
        headX: -0.1 * w + 0.22 * Math.abs(Math.sin(s * 9 * zip)) * nod,
        [arm(side, "X")]: -1.55 * chin,
        [arm(side, "Z")]: -0.32 * out(side) * chin,
        [arm(side, "Y")]: 0.5 * out(side) * chin,
      };
    },
  },

  // Tops / outerwear / accessories: fling arms wide and twist them to see the
  // sleeves, look down at the chest, then hands on hips and twist side to side.
  checkTorso: {
    dur: 2.8,
    pose: (u, s, { side, amp, zip }) => {
      const a = pop(u, 0, 0.48);
      const b = pop(u, 0.4, 1, 0.16);
      const sway = Math.sin(TAU * (u - 0.4) / 0.6);
      return {
        headX: 0.55 * a + 0.12 * b,
        headY: 0.4 * Math.sin(s * 5 * zip) * a - 0.4 * side * sway * b,
        lArmZ: (1.05 * amp) * a + 0.6 * b,
        rArmZ: -(1.05 * amp) * a - 0.6 * b,
        lArmX: -0.35 * a + 0.22 * b,
        rArmX: -0.35 * a + 0.22 * b,
        lArmY: 0.9 * Math.sin(s * 7 * zip) * a,
        rArmY: -0.9 * Math.sin(s * 7 * zip) * a,
        turn: 0.85 * amp * side * sway * b,
        bob: 0.3 * Math.abs(Math.sin(s * 8 * zip)) * b,
      };
    },
  },

  // Gloves / arms: hold one arm out and roll it over, then the other.
  checkArms: {
    dur: 2.7,
    pose: (u, s, { side, amp, zip }) => {
      const a1 = pop(u, 0, 0.55);
      const a2 = pop(u, 0.45, 1);
      return {
        [arm(side, "X")]: -1.3 * amp * a1,
        [arm(side, "Y")]: 1.5 * Math.sin(s * 8 * zip) * a1,
        [arm(side, "Z")]: 0.42 * out(side) * a1,
        [arm(-side, "X")]: -1.3 * amp * a2,
        [arm(-side, "Y")]: 1.5 * Math.sin(s * 8 * zip + 1) * a2,
        [arm(-side, "Z")]: 0.42 * out(-side) * a2,
        headX: 0.22 * (a1 + a2),
        headY: 0.3 * side * a1 - 0.3 * side * a2,
        turn: 0.3 * side * a1 - 0.3 * side * a2,
      };
    },
  },

  // Gloves / arms (variant): windmill both arms, watching them go round.
  armCircles: {
    dur: 2.1,
    pose: (u, s, { side }) => {
      const w = pop(u, 0, 1, 0.18);
      const spin = -TAU * 2 * smooth(0.05, 0.92, u); // two full circles, ends at rest
      return {
        lArmX: spin, rArmX: spin,
        lArmZ: 0.3 * w, rArmZ: -0.3 * w,
        headY: 0.3 * side * Math.sin(TAU * u) * w,
        headX: -0.15 * w,
        bob: 0.5 * Math.abs(Math.sin(s * 7)) * w,
      };
    },
  },

  // Bottoms / footwear / legs: look down, kick out and wiggle one leg, then the
  // other, arms out for balance and leaning into each kick.
  checkLegs: {
    dur: 2.6,
    pose: (u, s, { side, amp, zip }) => {
      const w = pop(u, 0, 1, 0.16);
      const l1 = pop(u, 0.04, 0.52);
      const l2 = pop(u, 0.48, 0.96);
      const wiggle = 0.18 * Math.sin(s * 13 * zip);
      return {
        headX: 0.7 * w,
        headY: 0.32 * side * l1 - 0.32 * side * l2,
        [leg(side)]: (-0.65 * amp + wiggle) * l1,
        [leg(-side)]: (-0.65 * amp + wiggle) * l2,
        lArmZ: 0.5 * w + 0.15 * (side > 0 ? l2 : l1),
        rArmZ: -0.5 * w - 0.15 * (side > 0 ? l1 : l2),
        lArmX: 0.2 * w, rArmX: 0.2 * w,
        turn: 0.2 * side * l1 - 0.2 * side * l2,
      };
    },
  },

  // Markings: hold up both hands and turn them over, then look itself over.
  checkSkin: {
    dur: 2.6,
    pose: (u, s, { side, amp, zip }) => {
      const a = pop(u, 0, 0.58);
      const b = pop(u, 0.5, 1);
      const sway = Math.sin(TAU * (u - 0.5) / 0.5);
      return {
        lArmX: -1.3 * amp * a, rArmX: -1.3 * amp * a,
        lArmZ: -0.22 * a, rArmZ: 0.22 * a,
        lArmY: 1.5 * Math.sin(s * 6 * zip) * a,
        rArmY: -1.5 * Math.sin(s * 6 * zip) * a,
        headX: 0.4 * a + 0.5 * b,
        headY: 0.3 * Math.sin(s * 3) * b,
        turn: 0.5 * side * sway * b,
        bob: 0.25 * Math.abs(Math.sin(s * 8 * zip)) * b,
      };
    },
  },

  // Randomise: a full twirl with a hop.
  twirl: {
    dur: 1.3,
    noIntro: true,
    noFinish: true,
    pose: (u, s, { side }) => {
      const w = pop(u, 0, 1, 0.2);
      return {
        turn: side * TAU * smooth(0, 1, u),
        bob: Math.sin(Math.PI * u) * 1.4,
        lArmZ: 0.6 * w, rArmZ: -0.6 * w,
        headX: -0.15 * w,
      };
    },
  },
};

// ---------------------------------------------------------------------------
// Finishers: (f = 0..1 through the finish, p) -> pose offsets

const FINISHERS = {
  none: () => ({}),
  hop: (f) => ({
    bob: 1.4 * Math.sin(Math.PI * clamp01((f - 0.2) / 0.6)),
    lArmZ: 0.4 * Math.sin(Math.PI * f), rArmZ: -0.4 * Math.sin(Math.PI * f),
  }),
  nod: (f) => ({ headX: 0.3 * Math.abs(Math.sin(f * TAU)) * (1 - f) }),
  // Both arms flung up and out to the sides in a V, with a bounce.
  cheer: (f) => {
    const w = pop(f, 0, 1, 0.22);
    return {
      lArmZ: 2.35 * w, rArmZ: -2.35 * w,
      lArmX: -0.25 * w, rArmX: -0.25 * w,
      bob: 1.1 * Math.abs(Math.sin(Math.PI * 2 * f)) * w,
    };
  },
  // One arm raised out to the side, waving.
  wave: (f, { side }) => {
    const w = pop(f, 0, 1, 0.2);
    return {
      [arm(side, "Z")]: (2.3 + 0.3 * Math.sin(f * TAU * 2.5)) * out(side) * w,
      [arm(side, "X")]: -0.2 * w,
      headZ: 0.12 * side * w,
    };
  },
  spin: (f, { side }) => ({
    turn: side * TAU * smooth(0, 1, f),
    lArmZ: 0.5 * Math.sin(Math.PI * f), rArmZ: -0.5 * Math.sin(Math.PI * f),
  }),
};
// cheer and wave (arms flung up after the routine) are kept but not picked: they looked off
const FINISH_WEIGHTS = { hop: 3, nod: 2, cheer: 0, wave: 0, spin: 1, none: 2 };
const FINISH_DUR = 0.6;
const INTRO_DUR = 0.28;

// Which routines suit each category (by its folder name).
const BY_CATEGORY = {
  head: ["checkHead"], hair: ["checkHead"], headwear: ["checkHead"],
  eyes: ["checkFace"], eyebrows: ["checkFace"], mouths: ["checkFace"], ears: ["checkFace"], facial_hair: ["checkFace"],
  tops: ["checkTorso"], outerwear: ["checkTorso"], body: ["checkTorso"], accessories: ["checkTorso"],
  gloves: ["checkArms", "checkArms", "armCircles"], arms: ["checkArms", "armCircles"],
  bottoms: ["checkLegs"], footwear: ["checkLegs"], legs: ["checkLegs"],
  markings: ["checkSkin"],
};
const FALLBACK = "checkTorso";
const RELEASE = 0.35; // seconds to fade out a routine that gets interrupted

function chooseRoutine(categoryKey) {
  if (categoryKey === "*") return "twirl";
  const name = (categoryKey || "").split("/").at(-1);
  return pick(BY_CATEGORY[name] || [FALLBACK]);
}

function chooseFinisher() {
  const entries = Object.entries(FINISH_WEIGHTS);
  let r = Math.random() * entries.reduce((n, [, w]) => n + w, 0);
  for (const [name, w] of entries) { if ((r -= w) < 0) return name; }
  return "none";
}

// ---------------------------------------------------------------------------
// Anti-clipping guard, applied to the final pose every frame.

// How far an arm may roll inward (negative) or must roll outward (positive),
// given how high it is raised (0 = hanging, PI/2 = forward, PI = overhead).
function minOutward(raise) {
  if (raise < 1.3) return lerp(0.05, -0.4, smooth(0.5, 1.0, raise)); // hanging: stay off the torso
  return lerp(-0.4, 0.45, smooth(1.6, 2.3, raise));                  // overhead: stay off the head
}

function guard(p) {
  let highest = 0;
  for (const [x, z, sign] of [["lArmX", "lArmZ", 1], ["rArmX", "rArmZ", -1]]) {
    let r = ((-p[x]) % TAU + TAU) % TAU;   // 0..TAU, handles windmilling
    if (r > Math.PI) r = TAU - r;          // behind the body mirrors in front
    highest = Math.max(highest, r, Math.max(0, p[z] * sign));   // forward or sideways raise
    const min = minOutward(r);
    if (p[z] * sign < min) p[z] = min * sign;
  }
  // Raised arms sit beside the head: keep the head from turning into them.
  const maxYaw = lerp(0.75, 0.2, smooth(1.2, 2.0, highest));
  // Looking down + turning would push the jaw into the shoulders.
  const yaw = Math.min(maxYaw, lerp(0.75, 0.45, smooth(0.35, 0.65, p.headX)));
  p.headY = clamp(p.headY, -yaw, yaw);
  p.headX = clamp(p.headX, -0.5, 0.8);
  p.headZ = clamp(p.headZ, -0.3, 0.3);
  p.lLegX = clamp(p.lLegX, -1.1, 0.5);
  p.rLegX = clamp(p.rLegX, -1.1, 0.5);
}

// ---------------------------------------------------------------------------
// Model settings: what the character does (one at a time). Animations are loops of `dur`
// seconds; a pose is held still. Each returns full pose values (same keys as above) for
// t = seconds since it started.

const idlePose = (t) => ({
  headX: 0.04 * Math.sin(t * 0.9),
  headY: 0.18 * Math.sin(t * 0.37) * Math.sin(t * 0.23),
  headZ: 0.03 * Math.sin(t * 0.6),
  lArmX: 0.04 * Math.sin(t * 1.1), rArmX: -0.04 * Math.sin(t * 1.1),
  lArmY: 0, rArmY: 0,
  lArmZ: Math.cos(t * 2) * 0.03 + Math.PI * 0.02,
  rArmZ: Math.cos(t * 2 + Math.PI) * 0.03 - Math.PI * 0.02,
  lLegX: 0, rLegX: 0,
  turn: 0.06 * Math.sin(t * 0.31),
  bob: 0.12 * Math.sin(t * 1.8),
});

// Minecraft's walk: legs and the opposite arms swing together; faster and wider to run.
function stride(t, rate, amp, armAmp, extra = {}) {
  const ph = t * rate;
  const sw = Math.sin(ph);
  return {
    headX: 0.05 + (extra.headX || 0), headY: 0, headZ: 0,
    rLegX: sw * amp, lLegX: -sw * amp,
    rArmX: -sw * armAmp + (extra.armX || 0), lArmX: sw * armAmp + (extra.armX || 0),
    lArmY: 0, rArmY: 0,
    lArmZ: 0.06 + (extra.armOut || 0), rArmZ: -0.06 - (extra.armOut || 0),
    turn: 0.05 * Math.sin(ph),
    bob: (extra.bob || 0.35) * Math.abs(Math.cos(ph)),
  };
}

// Minecraft's attack swing (HumanoidModel.setupAttackAnimation), p = 0..1.
function attackSwing(p) {
  const f = 1 - p;
  const f2 = 1 - f * f * f * f;
  return {
    turn: Math.sin(Math.sqrt(p) * TAU) * 0.2,
    rArmX: -(Math.sin(f2 * Math.PI) * 1.2 + Math.sin(p * Math.PI) * 0.75 * 0.7),
    rArmY: Math.sin(Math.sqrt(p) * TAU) * 0.4,
    rArmZ: -0.06 - Math.sin(p * Math.PI) * 0.4,
  };
}

export const ANIMATIONS = {
  idle: { label: "Idle", dur: 0, pose: idlePose },
  walk: { label: "Walking", dur: 2 * Math.PI / 6.5, pose: (t) => stride(t, 6.5, 0.7, 0.55) },
  run: { label: "Running", dur: 2 * Math.PI / 10.5, pose: (t) => stride(t, 10.5, 1.05, 1.0, { headX: 0.12, armX: -0.25, armOut: 0.08, bob: 1.1 }) },
  jump: {
    label: "Jumping", dur: 1.3,
    pose: (t) => {
      const u = (t % 1.3) / 1.3;
      const crouch = pop(u, 0.0, 0.22, 0.1) + pop(u, 0.78, 1.0, 0.08) * 0.8;
      const air = u > 0.18 && u < 0.82 ? Math.sin(Math.PI * (u - 0.18) / 0.64) : 0;
      const p = idlePose(t);
      return {
        ...p,
        headX: 0.15 * crouch - 0.12 * air,
        lArmX: 0.5 * crouch - 0.6 * air, rArmX: 0.5 * crouch - 0.6 * air,
        lArmZ: 0.1 + 0.35 * air, rArmZ: -0.1 - 0.35 * air,
        lLegX: -0.35 * air, rLegX: 0.15 * air,
        bob: -1.2 * crouch + 9 * air,
        turn: 0,
      };
    },
  },
  punch: {
    label: "Punching", dur: 0.9,
    pose: (t) => {
      const u = (t % 0.9) / 0.9, p = idlePose(t);
      const sw = u < 0.4 ? attackSwing(u / 0.4) : {};
      return { ...p, ...sw, rArmX: (sw.rArmX || 0) + p.rArmX, lArmX: -0.25, lArmZ: 0.15 };
    },
  },
  sword: {
    label: "Sword swinging", dur: 1.2,
    pose: (t) => {
      const u = (t % 1.2) / 1.2, p = idlePose(t);
      // raise it up and back, cut down and across the body, settle
      const up = smooth(0, 0.3, u) * (1 - smooth(0.32, 0.5, u));
      const cut = smooth(0.32, 0.52, u) * (1 - smooth(0.7, 1.0, u));
      return {
        ...p,
        rArmX: -0.3 - 2.4 * up - 0.5 * cut,
        rArmZ: -0.15 - 0.25 * up + 0.75 * cut,
        rArmY: 0.6 * cut,
        lArmX: -0.2 * up + 0.2 * cut, lArmZ: 0.12,
        turn: -0.25 * up + 0.45 * cut,
        headY: -0.1 * up + 0.2 * cut,
        lLegX: -0.25 * cut, rLegX: 0.15 * cut,
        bob: -0.6 * cut,
      };
    },
  },
};

// Held poses (no clipping guard: a few cross the arms on purpose). Breathing on top.
const P = (o) => (t) => {
  const b = { ...idlePose(t), turn: 0, headY: 0, headX: 0, headZ: 0, lArmX: 0, rArmX: 0, lArmZ: 0.06, rArmZ: -0.06, ...o };
  b.bob = (o.bob || 0) + 0.12 * Math.sin(t * 1.8);
  b.headX += 0.02 * Math.sin(t * 0.9);
  return b;
};
export const POSES = {
  tpose: { label: "T-pose", pose: P({ lArmZ: Math.PI / 2, rArmZ: -Math.PI / 2 }) },
  hips: { label: "Hands on hips", pose: P({ lArmZ: 0.75, rArmZ: -0.75, lArmX: 0.25, rArmX: 0.25, lArmY: -1.3, rArmY: 1.3 }) },
  crossed: { label: "Arms crossed", pose: P({ lArmX: -1.25, rArmX: -1.15, lArmZ: -0.75, rArmZ: 0.75, lArmY: 0.2, rArmY: -0.2, headX: -0.05 }) },
  // Salute and Thinking: Minecraft's arm is one straight 12 px block, so a hand can't bend
  // back to the brow or chin without the arm going through the head. Salute raises the arm
  // up beside the head; Thinking rests the forearm under the chin.
  salute: { label: "Salute", pose: P({ rArmX: -2.6, rArmZ: -0.1, rArmY: -0.05, headX: -0.05 }) },
  think: { label: "Thinking", pose: P({ rArmX: -1.6, rArmZ: 0.2, rArmY: -1.5, lArmX: -0.9, lArmZ: -0.55, headX: 0.2, headZ: 0.12, headY: -0.15 }) },
  point: { label: "Pointing", pose: P({ rArmX: -1.5, rArmZ: 0.05, headY: -0.1, turn: 0.1 }) },
  victory: { label: "Victory", pose: P({ lArmX: -0.15, rArmX: -0.15, lArmZ: 2.6, rArmZ: -2.6, headX: -0.25 }) },
  zombie: { label: "Zombie", pose: P({ lArmX: -1.5, rArmX: -1.5, lArmZ: 0.05, rArmZ: -0.05, headX: 0.1 }) },
  sit: { label: "Sitting", pose: P({ lLegX: -1.45, rLegX: -1.45, lArmX: -0.45, rArmX: -0.45, lArmZ: 0.25, rArmZ: -0.25, bob: -10 }) },
};

const BLEND = 0.35;   // seconds to blend from one animation or pose to the next

export function createCheckOutAnimation(skinview3d) {
  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let now = 0;
  let active = []; // { routine, start, dur, params, releaseAt }
  // what it's doing: { kind: "anim" | "pose", name, loop, start }, and the one it's leaving
  let mode = { kind: "anim", name: "idle", loop: true, start: 0 };
  let prev = null, prevAt = 0;

  const modePose = (m, t) => {
    if (!m) return null;
    if (m.kind === "pose") return { pose: POSES[m.name].pose(t - m.start), guard: false };
    const a = ANIMATIONS[m.name];
    const local = t - m.start;
    // played once (loop off): back to idle at the end of the first cycle
    if (a.dur && !m.loop && local >= a.dur) {
      const w = smooth(a.dur, a.dur + BLEND, local);
      const end = a.pose(a.dur - 1e-3), idle = idlePose(t);
      const out = {};
      for (const k of Object.keys(idle)) out[k] = lerp(end[k] ?? idle[k], idle[k], w);
      return { pose: out, guard: true, done: local >= a.dur + BLEND };
    }
    return { pose: a.pose(local), guard: true };
  };

  const animation = new skinview3d.FunctionAnimation((player, progress) => {
    now = progress;
    const skin = player.skin;

    // the chosen animation or pose (idle: arm sway, breathing, weight shift, the odd glance),
    // blended from the previous one for a moment after a change
    const t = progress;
    const cur = modePose(mode, t);
    let pose = cur.pose, useGuard = cur.guard;
    if (prev && t - prevAt < BLEND) {
      const old = modePose(prev, t), w = smooth(0, BLEND, t - prevAt);
      const mixed = {};
      for (const k of Object.keys(pose)) mixed[k] = lerp(old.pose[k] ?? pose[k], pose[k], w);
      pose = mixed;
      useGuard = cur.guard || old.guard;
    } else prev = null;

    active = active.filter((a) => now < a.start + a.dur && (a.releaseAt == null || now < a.releaseAt + RELEASE));
    for (const a of active) {
      const s = now - a.start;
      const weight = a.releaseAt == null ? 1 : 1 - smooth(a.releaseAt, a.releaseAt + RELEASE, now);
      const r = a.routine;
      const intro = r.noIntro ? 0 : INTRO_DUR;
      const finish = r.noFinish ? 0 : FINISH_DUR;
      const mainDur = a.dur - intro - finish;

      const add = (offsets) => { for (const [k, v] of Object.entries(offsets)) pose[k] += v * weight; };

      // 1. notice: dip down, pop up, quick glance toward the change
      if (intro && s < intro + 0.1) {
        const i = clamp01(s / intro);
        add({ bob: -0.7 * Math.sin(Math.PI * clamp01(i / 0.55)) + 0.5 * Math.sin(Math.PI * clamp01((i - 0.5) / 0.5)) });
      }
      // 2. inspect
      const m = clamp01((s - intro * 0.6) / mainDur);
      if (m > 0 && m < 1) add(r.pose(m, s, a.params));
      // 3. finish
      const f = clamp01((s - (a.dur - finish)) / finish);
      if (finish && f > 0 && f < 1) add(FINISHERS[a.params.finisher](f, a.params));
    }

    if (useGuard) guard(pose);

    skin.head.rotation.set(pose.headX, pose.headY, pose.headZ);
    // "XZY": twist the arm along its length first, then roll it out, then raise it,
    // so a twist never swings the arm sideways into the head or body.
    skin.leftArm.rotation.set(pose.lArmX, pose.lArmY, pose.lArmZ, "XZY");
    skin.rightArm.rotation.set(pose.rArmX, pose.rArmY, pose.rArmZ, "XZY");
    skin.leftLeg.rotation.set(pose.lLegX, 0, 0);
    skin.rightLeg.rotation.set(pose.rLegX, 0, 0);
    player.rotation.y = pose.turn;
    player.position.y = pose.bob;
  });

  // categoryKey: e.g. "style/headwear", or "*" for a celebratory twirl.
  function react(categoryKey) {
    if (reduceMotion?.matches) return;
    // only while idling: checking itself out mid-run or mid-pose would look wrong
    if (!(mode.kind === "anim" && (mode.name === "idle" || (!mode.loop && modePose(mode, now)?.done)))) return;
    const routine = ROUTINES[chooseRoutine(categoryKey)];
    for (const a of active) if (a.releaseAt == null) a.releaseAt = now;
    const intro = routine.noIntro ? 0 : INTRO_DUR;
    const finish = routine.noFinish ? 0 : FINISH_DUR;
    active.push({
      routine,
      start: now,
      dur: intro + routine.dur * rand(0.9, 1.15) + finish,
      params: {
        side: Math.random() < 0.5 ? -1 : 1,
        amp: rand(0.85, 1.1),
        zip: rand(0.85, 1.25),
        finisher: chooseFinisher(),
      },
    });
  }

  // Change what it's doing: kind "anim" (name in ANIMATIONS, loop) or "pose" (name in POSES).
  // Choosing the same non-looping animation again plays it again.
  function setMode(kind, name, loop = true) {
    if (kind === "pose" ? !POSES[name] : !ANIMATIONS[name]) { kind = "anim"; name = "idle"; }
    prev = mode; prevAt = now;
    mode = { kind, name, loop, start: now };
  }

  return { animation, react, setMode, get mode() { return { ...mode }; } };
}