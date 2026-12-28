/* Pum and Bu out in the world. One of them is yours to steer, the other tags along and lives its own life.

   plush.js moves the soft bodies, brain.js has their moods, and climb.js takes over in the trees and in the air. This
   file decides where they hop, what happens when they fall over, and how they sniff and eat. At the bottom are the functions the game calls; the game itself is in Swift
   (ToySim.swift) and shares a few blocks of memory with this file instead of passing messages:

   input: what the game wants, one number each */
const INPUT = {
  seconds: 0,  // length of this frame
  active: 1,  // which toy is yours: 0 Bu, 1 Pum
  stick: 2,  // 2, 3: where you want to go (x, y), at most 1 long
  run: 4,
  jump: 5,
  play: 6,  // the key for a little trick
  camera: 7,  // 7, 8, 9
  surroundings: 10,  // 8 numbers for each toy, see PATCH
  sniff: 30,
  lead: 31,  // 31, 32, 33: the food the scent leads to
  hasLead: 34,
  quickSniff: 35,
  rawStick: 36,  // 36, 37: the stick as you hold it: right, up
  jumpHeld: 38,
  eat: 40,  // 8 numbers for each toy, see ORDER
};
const PATCH = {x: 0, y: 1, waterHeight: 3, flowX: 4, flowY: 5};  // corner of its patch of ground; water: -99 is none
const ORDER = {given: 0, x: 1, y: 2, z: 3, style: 4, love: 5, juice: 6, stand: 7};  // stand: which side to eat from

/* output, one block for each toy */
const OUTPUT = {
  center: 0,  // 3 numbers, then: touching, velocity (3), seconds in the air, up (3), wet, facing (3), ground height,
              // the ten numbers of the face, asleep, hardest knock, lying down
  mouth: 20, grin: 21,  // two of those ten
  sinceBite: 29,  // seconds since it got hold of the food
  tremble: 30,  // of the food in its mouth
  done: 31,  // nothing left of it
  balls: 32,  // 9 balls (x, y, z, radius) standing in for the body: for shadows, footprints and bending grass
  mode: 68,  // 0 free, 1 sniffing, 2 eating; then: stage, seconds in it, share eaten, cheeks (2), muzzle, nose,
             // tongue (2), stain, how it holds the food
  pose: 9000,  // 0 on the ground, 1 climbing, 2 on a limb, 3 gliding, 4 swinging onto a limb; then: the way out of the
               // wall it holds on to (3), what the jump key would do now (TIP in climb.js), height above the land, speed of
               // the glide
  nodes: 80,  // 12 numbers for every node: a 3x4 matrix that takes the photographed toy to where it is now
};

(() => {
'use strict';
const {hypot, min, max, abs, exp, sin, cos, atan2, acos, sqrt, floor, ceil, PI, random} = Math;
const GRAVITY = Plush.GRAVITY;
const clamp = (x, low, high) => max(low, min(high, x));
const between = (a, b) => a + random() * (b - a);
const oneOf = (a, b) => random() < .5 ? a : b;
/** an angle brought into -PI ... PI */
const wrap = angle => atan2(sin(angle), cos(angle));
/** 0 below a, 1 above b, and a soft curve between */
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

let toys;  // [Bu, Pum]
let forest = null;  // the trees they can climb (Trees)
let input, outputs, sounds;  // the shared memory
let time = 0;  // seconds since the start
let steered = null;  // the toy that was yours in the last frame
let mended = 0;  // how often a toy had to be sewn together again
const camera = {x: 0, y: 0, z: 0};

/* sounds: how many there are this frame, then 24 numbers each: who, kind, delay, volume, count, up to 19 values */
Voice.say = (voice, kind, delay, volume, values) => {
  if (sounds[0] > 40) return;
  const at = 1 + sounds[0] * 24, count = min(values.length, 19);
  sounds[0]++;
  sounds[at] = voice.toy;
  sounds[at + 1] = kind;
  sounds[at + 2] = delay;
  sounds[at + 3] = volume;
  sounds[at + 4] = values.length;
  for (let k = 0; k < count; k++) sounds[at + 5 + k] = values[k];
};

/* ==== the ground around one toy ====

   A small grid that moves along with it: the height of the land, and the undersides and tops of whatever lies on it
   (logs, stones, stumps). Trunks and limbs are not in the grid but have their real shape, see trees.js. */
const GROUND = 0, TRUNK = 1, LIMB = 2;  // what a point has hit
const NOTHING = -1e9;  // in the grid: nothing lies here
const TREE = -2e9;  // in the grid, as an underside: this is a tree (`tree` in Solids.swift, `TREE` in solids.js)
const WALL = 30;
class Ground {
  constructor(size, cell, data) {
    const count = size * size;
    this.size = size;
    this.perMetre = 1 / cell;
    this.x = 0;  // its corner
    this.y = 0;
    this.land = data.subarray(0, count);
    this.under = data.subarray(count, 2 * count);
    this.tops = data.subarray(2 * count, 3 * count);
    // the trees around the toy, and of those the trunks and the pieces of limbs within reach, see `lookForTrees`
    this.near = [];
    this.trunks = [];
    this.limbs = [];
    // the answer of `hit`: how deep, which way is out, and what it is
    this.depth = this.nx = this.ny = this.nz = 0;
    this.what = GROUND;
  }

  /** Finds the trees round a toy, once a frame, and takes them out of the grid: there a trunk is only a rough pillar and a
      thin dead branch a wall down to the ground. center: of the toy. onLimb: the limb it sits on or is about to land on, if any. leaves: the tree it is
      jumping off, if any; it doesn't bump into the limbs of that one */
  lookForTrees(center, onLimb, leaves) {
    const [x, y, z] = center, near = this.near = forest ? forest.near(x, y, 6) : [];
    this.trunks = near.filter(tree => tree.feel(x, y, z, null, 1.8));
    const {size, under, tops} = this;
    for (let k = 0; k < size * size; k++) {
      if (under[k] <= TREE) tops[k] = NOTHING;
    }

    // Limbs hold a toy that comes from above. One that comes from below slips past.
    this.limbs = [];
    for (const tree of near) {
      if (tree === leaves) continue;
      for (const limb of tree.limbs) {
        const {s, distance} = limb.closest(x, y, z);
        if (distance > .6 || limb !== onLimb && z < limb.at(s).z + .02) continue;
        for (let i = 0; i < limb.points.length - 1; i++) {
          if (limb.along[i] < s + .5 && limb.along[i + 1] > s - .5) this.limbs.push([limb.points[i], limb.points[i + 1]]);
        }
      }
    }
  }

  /** is this point in something solid? Then fills depth, nx, ny, nz, what. This is called for every node in every
      small step. */
  hit(x, y, z) {
    let found = this.hitGrid(x, y, z);
    this.what = GROUND;
    for (const tree of this.trunks) {
      if (!tree.feel(x, y, z, this.landAt(x, y), 0) || found && -tree.distance < this.depth) continue;
      found = true;
      this.what = TRUNK;
      this.depth = -tree.distance;
      this.nx = tree.nx;
      this.ny = tree.ny;
      this.nz = tree.nz;
    }
    for (const [a, b] of this.limbs) {
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const share = ((x - a[0]) * dx + (y - a[1]) * dy + (z - a[2]) * dz) / (dx * dx + dy * dy + dz * dz);
      if (share < 0 || share > 1) continue;
      const outX = x - a[0] - dx * share, outY = y - a[1] - dy * share, outZ = z - a[2] - dz * share;
      const thick = a[3] + (b[3] - a[3]) * share, square = outX * outX + outY * outY + outZ * outZ;
      if (square >= thick * thick || square < 1e-8) continue;
      const far = sqrt(square);
      if (found && thick - far < this.depth) continue;
      found = true;
      this.what = LIMB;
      this.depth = thick - far;
      this.nx = outX / far;
      this.ny = outY / far;
      this.nz = outZ / far;
    }
    return found;
  }

  /** height of the bare land */
  landAt(x, y) {
    const i = clamp((x - this.x) * this.perMetre + .5 | 0, 0, this.size - 1);
    const j = clamp((y - this.y) * this.perMetre + .5 | 0, 0, this.size - 1);
    return this.land[j * this.size + i];
  }

  /** `hit` for the grid alone */
  hitGrid(x, y, z) {
    const u = (x - this.x) * this.perMetre, v = (y - this.y) * this.perMetre, i = u | 0, j = v | 0, n = this.size;
    if (u < 0 || v < 0 || i >= n - 1 || j >= n - 1) return false;
    const {land, under, tops} = this, k = j * n + i, a = u - i, b = v - j, reach = z + .03;
    // the four corners of its cell: on top of a thing, unless the point is below that thing
    let h00 = land[k], h10 = land[k + 1], h01 = land[k + n], h11 = land[k + n + 1];
    if (tops[k] > h00 && reach > under[k]) h00 = tops[k];
    if (tops[k + 1] > h10 && reach > under[k + 1]) h10 = tops[k + 1];
    if (tops[k + n] > h01 && reach > under[k + n]) h01 = tops[k + n];
    if (tops[k + n + 1] > h11 && reach > under[k + n + 1]) h11 = tops[k + n + 1];
    const below = (h00 * (1 - a) + h10 * a) * (1 - b) + (h01 * (1 - a) + h11 * a) * b - z;
    if (below <= 0) return false;
    const slopeX = -((h10 - h00) * (1 - b) + (h11 - h01) * b) * this.perMetre;
    const slopeY = -((h01 - h00) * (1 - a) + (h11 - h10) * a) * this.perMetre;
    const scale = 1 / sqrt(slopeX * slopeX + slopeY * slopeY + 1);
    this.nx = slopeX * scale;
    this.ny = slopeY * scale;
    this.nz = scale;
    this.depth = below * scale;
    return true;
  }

  /** What a toy at height z would stand on there. Inside a trunk that is far up: it is a wall */
  height(x, y, z) {
    for (const tree of this.trunks) {
      if (tree.feel(x, y, z, null, 0)) return tree.z + WALL;
    }
    const i = clamp((x - this.x) * this.perMetre + .5 | 0, 0, this.size - 1);
    const j = clamp((y - this.y) * this.perMetre + .5 | 0, 0, this.size - 1), k = j * this.size + i;
    return this.tops[k] > this.land[k] && z > this.under[k] ? this.tops[k] : this.land[k];
  }
}

/* ==== one toy: a body, a brain, and what the game adds ==== */
const FELL = .5;  // it has fallen over when it is less upright than this (1 upright, 0 on its side)

// the stages of a meal. The game knows them by these numbers
const STAGE = {approach: 0, admire: 1, bite: 2, tug: 3, nibble: 4, chew: 5, swallow: 6, bliss: 7};
const STYLE = {nibble: 0, pop: 1, pops: 2, slurp: 3, crunch: 4};  // how a kind of food is eaten (food.json)
const HOLD = {growing: 0, inTeeth: 1, own: 2};  // the food: still rooted, bitten into but still rooted, plucked

class Toy {
  constructor(data, id, ground) {
    this.id = id;
    this.isPum = data.kind === 'axolotl';
    this.ground = ground;
    this.friend = null;
    const body = this.body = new Plush(data.phys, data.stuff);
    body.ground = ground;
    body.beforeStep = step => {
      this.feelWeather(step);
      this.climber.stretchCorners(step);
    };
    this.balls = data.phys.blob;  // which nodes each ball stands for
    this.ballSizes = data.phys.blobR;
    this.faceAngle = atan2(data.face.F[1], data.face.F[0]);  // which way it looks in the photos
    body.noseWay = [cos(this.faceAngle), sin(this.faceAngle)];

    this.brain = new (this.isPum ? Axolotl : Brain)(body, data.face, camera, {
      pickSpot: () => this.spotNearFriend(),
      isFree: place => this.isWayFree(place),
      dine: (step, squash) => this.moveSmallMuscles(squash),
      shape: squash => this.climber.shape(squash),
    });
    this.brain.voice.toy = id;
    const nose = this.brain.nose, middle = body.seatedCenter;
    this.mouthSpot = [nose[0] - middle[0], nose[1] - middle[1], nose[2] - middle[2]];
    this.reach = hypot(this.mouthSpot[0], this.mouthSpot[1]);  // from its middle to its nose

    this.climber = new Climber(this);  // climbs, sits on limbs and glides

    // getting about
    this.want = [0, 0];  // where it is heading
    this.hopCount = 0;
    this.side = 1;
    this.nextHop = 0;  // when it may hop again
    this.jumpWish = 0;  // you pressed jump: seconds this stays valid
    this.balanceUntil = 0;  // it minds its balance until then
    this.landedAt = -99;  // when it last came down from a glide
    this.stuck = 0;  // seconds without getting anywhere
    this.mark = [0, 0];  // where it was at the last check, and when that was
    this.markTime = 0;
    this.wet = 0;  // 0 ... 1: how deep it is in water
    this.water = null;  // {z, x, y}: surface and flow
    // falling over
    this.down = false;
    this.tipTime = 0;  // seconds it has been over, before it counts as fallen
    this.lain = 0;  // seconds it has been lying there
    this.rising = 0;  // seconds left to try and get up
    // following
    this.crumbs = [];  // the way you went, for the other one to follow
    this.chasing = false;
    this.lost = 0;  // seconds it has been far behind
    // sniffing and eating
    this.sniffing = null;
    this.meal = null;
    const spring = () => ({at: 0, speed: 0, goal: 0});
    this.cheeks = [spring(), spring()];
    this.muzzle = spring();
    this.noseTwitch = 0;
    this.tongue = 0;
    this.tongueSway = 0;
    this.stain = 0;  // berry juice round the mouth
    this.mouthMove = {share: 0, mouth: 0, grin: 0};  // takes the mouth over from the mood
    this.squash = [0, 0];  // extra height and width while it eats
  }

  /** set it down on the ground at x, y, z */
  put(x, y, z, yaw) {
    this.lastGood = null;
    this.body.put([x, y, z + this.body.seatedCenter[2]], yaw - this.faceAngle);
    this.body.broken = false;
    this.brain.reset();
    this.climber.reset();
    this.brain.groundHeight = z;
    this.stuck = 0;
    this.nextHop = 0;
    this.down = false;
    this.tipTime = 0;
    this.rising = 0;
    this.meal = this.sniffing = null;
  }

  /* ---- Very rarely the stuffing is squeezed so hard that its numbers blow up, and a toy touching it goes too. Then it
     is sewn together again where it last was. The tests check that this doesn't happen. ---- */

  isBroken() {
    const {body, lastGood: good} = this, c = body.center;
    const all = [
      ...c, ...body.velocity, ...body.spin, body.up[2], body.place[0], body.tailBend, body.headTurn, body.headNod,
      body.stretch[0], body.stretch[2], body.long,
    ].reduce((a, b) => a + b, 0);
    return body.broken || !isFinite(all) || good && hypot(c[0] - good[0], c[1] - good[1], c[2] - good[2]) > 1.6;
  }

  mend() {
    const {body, brain} = this, good = this.lastGood || [0, 0, 0];
    mended++;
    for (const ear of body.ears) {
      ear.quaternion = [0, 0, 0, 1];
      ear.angle = 0;
      ear.tone = .12;
    }
    body.turns.fill(0);
    body.hit = body.bump = body.touching = 0;
    body.stretch = [1, 1, 1];
    body.long = 1;
    for (const muscle of brain.muscles) Object.assign(muscle, {at: 1, speed: 0, goal: 1});
    for (const ear of brain.ears) Object.assign(ear, {at: 0, speed: 0, goal: 0, reach: 0});
    brain.neck = null;
    brain.wagPhase = 0;
    brain.eyelid = 1;
    Object.assign(
        brain.face,
        {open: 1, happy: 0, eyes: 0, wide: 1, mouth: 0, grin: 0, glint: 0, blush: 0, lookX: 0, lookY: 0});
    let z = this.ground.height(good[0], good[1], good[2] + .05);
    if (!isFinite(z) || abs(z - good[2]) > .8) z = good[2] - .05;
    this.put(good[0], good[1], z + .03, this.lastHeading || 0);
    this.wet = 0;
    this.jumpWish = 0;
    this.want = [0, 0];
    brain.feel('wow', .6);
  }

  /** air, waves and the creek push on every bit of it, in every small step */
  feelWeather(step) {
    const {body, water} = this, {place: x, speed: v, nodeCount} = body;
    const speed = hypot(...body.velocity), slow = 1 - min(.5, .23 * speed * step);
    if (!body.touching || speed > 3) {
      for (let i = 0; i < 3 * nodeCount; i++) v[i] *= slow;
    }
    if (!water || body.center[2] - .12 > water.z) return;
    const fall = GRAVITY * step;
    for (let j = 0; j < 3 * nodeCount; j += 3) {
      const depth = clamp((water.z - x[j + 2]) / .07, 0, 1);
      if (depth <= 0) continue;
      const drag = depth * 3.6 * step;
      v[j] += (water.x - v[j]) * drag;
      v[j + 1] += (water.y - v[j + 1]) * drag;
      v[j + 2] += fall * 2.0 * depth - v[j + 2] * drag;  // it floats: water carries twice its weight
    }
  }

  heading() {
    const facing = this.brain.facing();
    return atan2(facing[1], facing[0]);
  }

  distanceTo(other) {
    const a = this.body.center, b = other.body.center;
    return hypot(b[0] - a[0], b[1] - a[1]);
  }

  /** for its own pottering: somewhere near the other toy */
  spotNearFriend() {
    const friend = this.friend.body.center, c = this.body.center;
    for (let i = 0; i < 14; i++) {
      const angle = between(0, 2 * PI), r = between(.32, .75);
      const place = [friend[0] + cos(angle) * r, friend[1] + sin(angle) * r];
      if (hypot(place[0] - c[0], place[1] - c[1]) > .14 && (i > 9 || this.isWayFree(place))) return place;
    }
    return [c[0], c[1]];
  }

  /** no steps, holes or friends in the way? */
  isWayFree(place) {
    const c = this.body.center, z = this.brain.groundHeight, a = place[0] - c[0], b = place[1] - c[1];
    if (abs(a) > .7 || abs(b) > .7) return true;  // beyond the patch of ground it knows
    for (let k = 1; k <= 4; k++) {
      const t = k / 4, step = this.ground.height(c[0] + a * t, c[1] + b * t, z + .2) - z;
      if (step > .10 || step < -.14) return false;
    }
    const friend = this.friend.body.center;
    const t = clamp(((friend[0] - c[0]) * a + (friend[1] - c[1]) * b) / (a * a + b * b + 1e-6), 0, 1);
    return hypot(c[0] + a * t - friend[0], c[1] + b * t - friend[1]) > .26;
  }

  /* ==== getting about ==== */

  /** One hop towards (x, y). pace: metres a second it would like to make. */
  hop(x, y, pace) {
    const {body, brain, ground, isPum} = this, c = body.center, z = brain.groundHeight;
    const way = atan2(y, x), turn = wrap(way - this.heading()), run = pace > 1.2;
    const ahead = distance => ground.height(c[0] + cos(way) * distance, c[1] + sin(way) * distance, z + .25) - z;
    this.hopCount++;
    this.side = -this.side;

    // look ahead: is there a step up, a log?
    let step = 0, wall = false;
    for (let k = 1; k <= 9; k++) {
      const h = ground.height(c[0] + cos(way) * k * .055, c[1] + sin(way) * k * .055, z + .25) - z;
      if (h > step) step = h;
      if (h > .62) wall = true;
    }

    // how high: `up` is the speed it takes off with
    let up = isPum ? (run ? between(1.25, 1.5) : between(.72, .92)) : (run ? between(1.4, 1.7) : between(.88, 1.12));
    let big = false;  // now and then a proper one, with a little extra
    if (!run && !isPum && this.hopCount % 5 === 4) {
      up = between(1.3, 1.5);
      big = true;
    }
    if (isPum && this.hopCount % 6 === 5) {
      up = between(1.2, 1.4);
      big = true;
    }
    if (step > .05 && !wall) up = max(up, sqrt(2 * 9.81 * (step + .07)));
    if (this.stuck > .6) up = max(up, between(1.6, 2.6));
    if (this.wet > .3) up = max(up, 1.0);
    const tilt = acos(clamp(body.up[2], -1, 1)), lean = tilt > .40 ? hypot(body.up[0], body.up[1]) : 0;
    if (lean) up = max(up, 1.0 + .42 * tilt);  // leaning: this hop also sets it upright

    // how far: enough to keep the pace, although it sits still for a moment between hops
    const slope = clamp(ahead(.2) / .2, -.7, .7), flight = 2 * up / GRAVITY, pause = .075 + (isPum ? .02 : 0);
    const facing = max(.12, cos(turn)), tired = this.wet > .3 ? .55 : 1;
    const go = min(pace * (flight + pause + .05) / flight * facing * tired, run ? 3.5 : 1.75);
    const turnSpeed = clamp(turn, -2.6, 2.6) / flight * (abs(turn) > 1 ? 1.05 : .95);
    const waddle = isPum && !big ? this.side * between(.9, 1.7) : between(-.5, .5);
    const nodding = big ? (isPum ? 2.4 : -1.2) : run ? 1.0 : .5;  // tips forward a little
    const angle = way + (abs(turn) > 1 ? 0 : -turn * .15);
    brain.act = {
      kind: 'hop', time: 0, replace: true, crouch: run ? .055 : .05, squat: big || run ? .80 : .87,
      velocity: [cos(angle) * go, sin(angle) * go, up + max(0, slope) * go * .8],
      spin: lean ? [body.up[1] / lean * tilt / flight * 1.1, -body.up[0] / lean * tilt / flight * 1.1, turnSpeed] :
                   [-sin(way) * nodding * -1, cos(way) * nodding, turnSpeed + waddle],
      quick: !run, soft: true, pull: up < 1 ? .30 : .42,
    };
    this.nextHop = time + flight + pause;
    brain.hopped(up);
    if (big) {
      brain.flick(isPum ? 5 : 6);
      if (random() < .30) brain.voice.squeak([[0, 1150], [.06, 1500]], .025);
    }
    if (brain.mood === 'idle' || brain.mood === 'awake') {
      brain.feel(run ? oneOf('whee', 'joy') : random() < .25 ? 'joy' : 'awake', .5);
    }
  }

  /** the jump key */
  leap(x, y, pace) {
    const {brain} = this, moving = hypot(x, y) > .1, heading = this.heading(), way = moving ? atan2(y, x) : heading;
    const up = this.wet > .3 ? 2.1 : between(3.0, 3.2), flight = 2 * up / GRAVITY;
    const go = moving ? min(3.0, pace * 1.25 + .2) : 0;
    brain.stir();
    brain.act = {
      kind: 'hop', time: 0, replace: true, crouch: .085, squat: .72, velocity: [cos(way) * go, sin(way) * go, up],
      spin: [0, 0, clamp(wrap(way - heading), -2.6, 2.6) / flight], quick: false, soft: false, pull: .5,
    };
    this.nextHop = time + flight;
    brain.feel('whee', .6);
    brain.flick(9);
    if (random() < .5) brain.voice.eep();
  }

  /** stays the right way up, and in the air drifts the way it wants to go */
  steer(step, x, y, pace) {
    const {body, brain} = this, {up, spin, velocity: v} = body, on = body.touching > 0, length = hypot(x, y);
    if (!on && (brain.act?.kind === 'hop' || brain.air < 1.2)) {
      const share = min(1, step * 9), s = 5.5;
      body.push([0, 0, 0], [(up[1] * s - spin[0]) * share * .8, (-up[0] * s - spin[1]) * share * .8, 0]);
    } else if (on && time < this.balanceUntil && up[2] < .86 && up[2] > .2) {
      const share = min(1, step * 7), s = 5;
      body.push([0, 0, 0], [(up[1] * s - spin[0]) * share, (-up[0] * s - spin[1]) * share, 0]);
    }
    if (length <= .1) return;
    if (!on) {
      const share = min(1, step * 3.2);
      body.push([(x / length * pace * 1.2 - v[0]) * share * .5, (y / length * pace * 1.2 - v[1]) * share * .5, 0],
                [0, 0, 0]);
    }
    if (this.wet > .3) {  // paddling
      const share = min(1, step * 2.5);
      body.push([(x / length * .6 - v[0]) * share * .6, (y / length * .6 - v[1]) * share * .6, 0], [0, 0, 0]);
    }
  }

  /* ==== toppled over: it stays where it fell, quite happy about it, until you press jump ==== */

  get isOver() { return this.body.up[2] < FELL; }

  topple(step) {
    if (this.climber.isUp) return;
    const {body, brain} = this, on = body.touching > 0 || this.wet > .3;
    const calm = hypot(...body.velocity) < .5 && hypot(...body.spin) < 4;
    if (this.rising > 0) {  // you pressed jump: it tries until it is up
      this.rising -= step;
      if (body.up[2] > .8 && on) {
        this.rising = 0;
        this.balanceUntil = time + 9;
        brain.feel('joy', 1.1);
        brain.voice.giggle();
      } else if (on && calm && this.isOver && !brain.act && time > this.nextHop + .12) {
        this.heaveUp();
      }
      this.tipTime = 0;
      if (this.rising > 0) return;
    }
    if (this.down) {
      // it may also roll back onto its bottom by itself
      const up = body.up[2];
      this.righted = up > .66 ? (this.righted || 0) + step * (this.lain < 1.2 || up > .8 ? 1 : .4) : 0;
      if (this.righted > .22) {
        this.down = false;
        this.tipTime = 0;
        return;
      }
      this.lain += step;
      // The friend rolled over as it came down from a tree, or while you are up in one, where the jump key does something
      // else: then it gets up by itself and follows you
      const isYours = this.id === (input[INPUT.active] | 0);
      if (!isYours && this.lain > 1 && (this.friend.climber.isUp || time < this.landedAt + 12)) return this.rise();
      this.lounge(step);
      return;
    }
    this.tipTime = this.isOver && on ? this.tipTime + step * (calm ? 1 : .2) : 0;
    if (this.isOver) brain.due.turn = max(brain.due.turn, brain.time + .3);
    const busy = this.meal || this.sniffing;
    if (busy && !busy.loose && this.tipTime > .10 && (busy.saves || 0) < 4) {
      busy.saves = (busy.saves || 0) + 1;  // whoops: with food in front of its nose it catches itself
      this.tipTime = 0;
      this.heaves = 0;
      this.heaveUp();
      return;
    }
    if (this.tipTime > .2) {  // down it goes
      this.down = true;
      this.lain = 0;
      this.plops = 0;
      this.nextPlop = time + between(.35, .8);
      this.righted = 0;
      this.jumpWish = 0;
      this.nextAntic = brain.time + between(1.5, 2.4);
      brain.act = null;
      brain.roam = null;
      if (brain.nextMood !== 'dizzy') {
        brain.nextMood = 'joy';
        if (brain.moodLeft <= 0) brain.feel('wow', .35);
      }
      this.friend.checkOn = this.friend.brain.time + between(.9, 1.8);
    }
  }

  /** what it does with itself down there: looks at the sky, kicks, giggles, sighs, dozes off */
  lounge(step) {
    const {body, brain, isPum} = this, now = brain.time, act = brain.act, up = body.up, side = hypot(up[0], up[1]);
    if (body.touching && up[2] > .12 && side > .05 && time > this.nextPlop) {
      // half over is not over: it teeters, then plops onto its back
      this.nextPlop = time + .9;
      this.plops = min(4, this.plops + 1);
      const speed = 5.2 + .9 * this.plops;
      brain.act = null;
      body.push([0, 0, .55 + .12 * this.plops], [-up[1] / side * speed, up[0] / side * speed, 0]);
      brain.flick(6);
      if (this.plops === 1) brain.voice.squeak([[0, 1250], [.09, 1000], [.2, 760]], .035);
    }
    this.keepStill();
    if (!brain.asleep) brain.bored = min(brain.bored, 80);
    if (act && act.kind === 'rock') {  // rocking to and fro
      const share = act.time / act.lasts;
      if (share >= 1) {
        brain.act = null;
      } else if (body.touching) {
        const turn = sin(act.time * act.rate) * sin(PI * share) * act.strength * step * clamp((.62 - up[2]) / .6, .12, 1);
        body.push([0, 0, 0], [act.x * turn, act.y * turn, 0]);
        act.earPause = (act.earPause || 0) - step;
        if (!isPum && act.earPause <= 0) {
          act.earPause = .16;
          act.ear = 1 - (act.ear || 0);
          brain.ears[act.ear].speed += 7;
        }
      }
    }
    if (brain.asleep || brain.act || brain.mood === 'dizzy' || now < this.nextAntic) return;
    if (this.lain > 26 && random() < .4) {
      brain.voice.yawn();
      brain.feel('yawn', 1.5);
      brain.asleep = true;
      brain.wakeAt = now + between(30, 60);
      return;
    }
    this.antic(random());
    this.nextAntic = now + between(2.2, 5.2);
  }

  /** no pottering about for now */
  keepStill() {
    const {brain} = this, {due, time: now} = brain;
    brain.roam = null;
    for (const kind of ['turn', 'hop', 'roam', 'fluff']) due[kind] = max(due[kind], now + 1);
    due.visit = max(due.visit, now + 4);
  }

  rock(lasts, rate, strength) {
    const facing = this.brain.facing();
    const angle = hypot(facing[0], facing[1]) > .35 ? atan2(facing[1], facing[0]) : between(0, 2 * PI);
    this.brain.act = {kind: 'rock', time: 0, lasts, rate, strength, x: cos(angle), y: sin(angle)};
  }

  /** one of the things it does lying down. dice: 0 ... 1 */
  antic(dice) {
    const {brain} = this, {voice, time: now} = brain;
    if (this.isPum) {
      const side = brain.side = oneOf(-1, 1);
      if (dice < .28) {
        brain.act = {kind: 'paddle', time: 0};
        brain.feel('joy', 1.6);
        voice.giggle();
      } else if (dice < .42) {
        brain.act = {kind: 'wave', time: 0, side};
        brain.feel('joy', 1.6);
        voice.squeak([[0, 1100], [.10, 1500], [.22, 1250], [.34, 1600]], .045);
      } else if (dice < .56) {
        brain.act = {kind: 'pat', time: 0};
        brain.feel('content', 1.8);
        voice.coo();
      } else if (dice < .68) {
        brain.act = {kind: 'wag', time: 0};
        brain.feel('content', 2.2);
      } else if (dice < .80) {
        this.rock(1.5, 8, 20);
        brain.feel('squint', .5);
        brain.nextMood = 'joy';
      } else if (dice < .90) {
        brain.glance = side;
        brain.glanceUntil = now + 1.7;
        brain.feel('awake', 1.8);
      } else {
        brain.act = {kind: 'gulp', time: 0};
      }
      brain.wag = max(brain.wag, .7);
    } else if (dice < .30) {
      this.rock(1.6, 9, 22);
      brain.feel('joy', 1.7);
      voice.giggle();
    } else if (dice < .46) {
      brain.act = {kind: 'jiggle', time: 0};
      brain.feel('joy', 1.2);
      brain.flick(9);
      voice.eep();
    } else if (dice < .64) {
      brain.feel('content', 2.6);
      voice.coo();
      brain.flick(4);
    } else if (dice < .78) {
      brain.glance = oneOf(-1, 1);
      brain.glanceUntil = now + 1.8;
      brain.feel('awake', 2);
      brain.ears[random() * 2 | 0].speed += 9;
    } else if (dice < .90) {
      brain.act = {kind: 'stretch', time: 0};
      brain.feel('squint', 1);
      brain.nextMood = 'joy';
    } else {
      brain.feel('shy', 2);
    }
  }

  /** pressing the stick while it lies there: it does try */
  strain() {
    const {brain} = this;
    if (brain.act || brain.time < (this.nextStrain || 0)) return;
    if (brain.asleep) brain.stir();
    this.nextStrain = brain.time + between(1.5, 2.1);
    this.nextAntic = brain.time + 2.4;
    this.rock(.8, 15, 15);
    brain.feel('squint', .6);
    brain.nextMood = oneOf('joy', null);
    brain.wag = 1.2;
    brain.voice.squeak([[0, 900], [.1, 1150], [.2, 1000]], .03);
  }

  /** up it comes */
  rise() {
    const {brain} = this;
    this.down = false;
    this.tipTime = 0;
    this.jumpWish = 0;
    this.rising = 3.5;
    this.heaves = 0;
    brain.asleep = false;
    brain.nextMood = null;
    brain.bored = 0;
    brain.roam = null;
    this.friend.checkOn = 0;
    this.heaveUp();
    brain.feel('whee', .7);
    brain.voice.eep();
    brain.flick(9);
  }

  /** one hop that turns it the right way up, higher with every try */
  heaveUp() {
    const {brain} = this, up = this.body.up, side = hypot(up[0], up[1]), facing = brain.facing();
    const axis = side > .12 ? [up[1] / side, -up[0] / side, 0] : [facing[1], -facing[0], 0];
    const tilt = acos(clamp(up[2], -1, 1)), speed = 1.9 + .22 * min(4, this.heaves++), flight = 2 * speed / GRAVITY;
    brain.act = {
      kind: 'hop', time: 0, replace: true, crouch: .07, squat: .80, velocity: [0, 0, speed],
      spin: axis.map(q => q * min(18, tilt / flight * 1.15)), upright: true, axis: [1, 0, 0],
    };
    this.nextHop = time + flight;
    brain.due.turn = brain.time + 1.2;
  }

  /* ==== a nose and an appetite: small movements that sniffing and eating share ==== */

  /** where its mouth is */
  mouth() {
    const {rotation: R, center} = this.body, spot = this.mouthSpot;
    return [0, 1, 2].map(r => center[r] + R[3 * r] * spot[0] + R[3 * r + 1] * spot[1] + R[3 * r + 2] * spot[2]);
  }

  /** Leans on its bottom: `forward` (below 0: back, nose in the air) and `aside`, both in radians, and turns to face
      `way` (null: doesn't turn). */
  lean(step, forward, aside, way, strength = 1) {
    const {body} = this, {up, spin} = body;
    if (!body.touching) return;
    const a = this.heading();
    // where the top of its head should point
    const x = cos(a) * sin(forward) - sin(a) * sin(aside), y = sin(a) * sin(forward) + cos(a) * sin(aside);
    const z = sqrt(max(.2, 1 - x * x - y * y)), speed = 8 * strength, share = min(1, step * 11 * strength);
    body.push([0, 0, 0], [
      ((up[1] * z - up[2] * y) * speed - spin[0]) * share,
      ((up[2] * x - up[0] * z) * speed - spin[1]) * share,
      way === null ? 0 : (clamp(wrap(way - a) * 6, -5, 5) - spin[2]) * min(1, step * 9),
    ]);
  }

  /** slides on its bottom */
  shuffle(step, vx, vy) {
    const {body} = this, v = body.velocity, share = min(1, step * 14);
    if (body.touching) body.push([(vx - v[0]) * share, (vy - v[1]) * share, 0], [0, 0, 0]);
  }

  /** a tiny hop of (x, y) metres */
  skip(x, y, up, turn) {
    const flight = 2 * up / GRAVITY;
    this.brain.act = {
      kind: 'hop', time: 0, replace: true, crouch: .05, squat: .85, velocity: [x / flight * 1.15, y / flight * 1.15, up],
      spin: [0, 0, turn / flight * 1.05], quick: true, soft: true, pull: .3,
    };
    this.nextHop = time + flight + .10;
  }

  /** its mind is on food: no ideas of its own, and its small muscles belong to moveSmallMuscles */
  concentrate() {
    const {brain} = this;
    this.keepStill();
    brain.nextMood = null;
    brain.asleep = false;
    brain.bored = 0;
    brain.glance = 0;
    if (!brain.act || ['nuzzle', 'waggle', 'jiggle'].includes(brain.act.kind)) brain.act = {kind: 'dine', time: 0};
  }

  stopConcentrating() {
    if (this.brain.act?.kind === 'dine') this.brain.act = null;
  }

  /** sits, and isn't in the middle of a hop */
  get isSettled() {
    const act = this.brain.act;
    return this.body.touching > 0 && (!act || act.kind === 'dine') && time > this.nextHop;
  }

  /** ears for Bu, both arms for Pum */
  perkUp(pum, bu) {
    if (this.isPum) {
      this.brain.ears[2].speed += pum;
      this.brain.ears[3].speed += pum;
    } else {
      this.brain.flick(bu);
    }
  }

  /** called by the brain once a frame while the act is 'dine' */
  moveSmallMuscles(squash) {
    const {brain, sniffing, meal} = this;
    squash.tall += this.squash[0];
    squash.wide += this.squash[1];
    if (!this.isPum) return;
    if (sniffing && !sniffing.found) {
      brain.extraNod = .20 * min(1, sniffing.time * 4) + .07 * sniffing.puff;
      brain.extraTurn = .05 * sin(sniffing.time * 7);
    } else if (meal) {
      brain.extraNod = meal.stage === STAGE.tug ? .10 :
          meal.stage === STAGE.bite ? clamp((meal.place[2] - this.mouth()[2]) * 2.2, -.12, .16) :
          meal.stage === STAGE.chew ? .04 : 0;
    }
  }

  /** cheeks and muzzle are springs too. When it isn't eating, everything goes back to normal */
  moveCheeks(step) {
    const springs = [...this.cheeks, this.muzzle], parts = max(1, ceil(step / .006)), h = step / parts;
    for (let i = 0; i < parts; i++) {
      for (const s of springs) {
        s.speed += ((s.goal - s.at) * 900 - s.speed * 30) * h;
        s.at = clamp(s.at + s.speed * h, -.8, 1.35);
      }
    }
    this.stain = max(0, this.stain - step / 22);
    if (!this.meal) this.mouthMove.share *= exp(-step * 7);
    if (!this.meal && !this.sniffing) {
      for (const s of springs) s.goal = 0;
      this.noseTwitch *= exp(-step * 9);
      this.tongue *= exp(-step * 9);
      this.squash = [0, 0];
    }
  }

  /* ==== snf snf snf ==== */

  /** quick: only three sniffs. following: the other one started it */
  startSniffing(quick, following) {
    if (this.climber.isUp || this.meal || this.down || this.sniffing) return;
    this.brain.stir();
    this.sniffing = {
      time: 0,
      sniffs: quick ? [.24, .40, .56] :
          following ? [.30, .47, .64, 1.02, 1.20, 1.38, 1.56] :
                      [.36, .53, .70, 1.06, 1.22, 1.38, 1.54],  // when, in seconds
      count: 0,  // how many it has done
      puff: 0,  // 1 at every sniff, then fades
      heading: this.heading(),
      side: oneOf(-1, 1),  // which way it tries first
      found: false,
      told: false,
    };
  }

  /** one frame of sniffing the air */
  sniff(step) {
    const now = this.sniffing;
    now.time += step;
    now.puff *= exp(-step * 8.5);
    if (this.down) {
      this.sniffing = null;
      return;
    }
    this.concentrate();
    if (now.found) {
      this.showTheWay(now, step);
    } else {
      this.testTheAir(now, step);
    }
  }

  /** nose up, a little to one side, then to the other */
  testTheAir(now, step) {
    const {brain, isPum} = this, last = now.sniffs[now.sniffs.length - 1];
    const aside = now.sniffs.length < 5 ? 0 : now.time < .82 ? -.30 : .34, up = min(1, now.time * 4.5);
    brain.feel('content', .2);
    this.lean(step, -.34 * up - .07 * now.puff, .10 * now.side * sin(now.time * 5), now.heading + aside * now.side, .9);
    if (now.count < now.sniffs.length && now.time > now.sniffs[now.count]) {
      now.count++;
      now.puff = 1;
      const ear = now.count % 2;
      brain.ears[ear].speed += isPum ? 3 : 6.5;
      brain.ears[1 - ear].speed += isPum ? -2 : 2;
      Voice.say(brain.voice, SOUND.sniff, 0, between(.16, .20), [isPum ? .78 : 1, now.count % 3 === 0 ? 1.35 : 1]);
    }
    this.noseTwitch = sin(now.time * 41) * (.25 + .75 * now.puff) * up;
    this.muzzle.goal = .25 + .75 * now.puff;
    this.squash = [.03 * up + .055 * now.puff, -.012 * up - .03 * now.puff];
    if (now.time <= last + .22) return;
    if (input[INPUT.hasLead] > .5) {  // there!
      const c = this.body.center, way = atan2(input[INPUT.lead + 1] - c[1], input[INPUT.lead] - c[0]);
      now.found = true;
      now.time = 0;
      now.way = way;
      brain.feel('wow', .55);
      this.perkUp(9, 10);
      if (isPum) {
        brain.ears[0].speed += 5;
        brain.ears[1].speed += 5;
        brain.wag = 1.4;
      }
      brain.voice.eep();
      this.skip(0, 0, 1.25, clamp(wrap(way - this.heading()), -2.9, 2.9));
    } else if (now.time > last + 1.6) {
      this.sniffing = null;
    }
  }

  /** has hopped round to face the food, and wiggles */
  showTheWay(now, step) {
    const {brain, isPum} = this;
    const wiggle = sin(now.time * 24) * min(1, max(0, now.time - .42) * 6) * max(0, 1 - max(0, now.time - .95) * 3);
    this.muzzle.goal = .15;
    this.noseTwitch = sin(now.time * 44) * .35;
    this.squash = [.03, -.01];
    if (now.time > .30) {
      this.lean(step, .12, 0, now.way + wiggle * .10);
      if (!now.told) {
        now.told = true;
        brain.feel('joy', 1.1);
        if (random() < .8) brain.voice.giggle();
      }
    }
    if (isPum) brain.wag = max(brain.wag, 1.2);
    if (now.time > 1.25) {
      this.sniffing = null;
      brain.act = null;
      brain.feel('joy', .5);
    }
  }

  /* ==== supper: go to it, admire it, bite, tug, nom nom nom, chew with fat cheeks, gulp, bliss ==== */

  /** the game wants it to eat something. at: where the order starts in `input` */
  startMeal(at) {
    if (this.climber.isUp || this.meal || this.down) return;
    this.sniffing = null;
    this.brain.stir();
    this.brain.act = null;
    const stand = input[at + ORDER.stand];
    this.meal = {
      stage: STAGE.approach,
      time: 0,  // in this stage
      total: 0,  // altogether
      place: [input[at + ORDER.x], input[at + ORDER.y], input[at + ORDER.z]],
      style: input[at + ORDER.style] | 0,
      love: input[at + ORDER.love],  // above 0.5: a favourite
      juice: input[at + ORDER.juice],
      stand: stand > -50 ? stand : null,  // which side of the food to stand on (an angle), if that matters
      hold: HOLD.growing,
      owned: 0,  // seconds since it came off
      eaten: 0,  // 0 ... 1
      bites: 0,
      full: 1,  // how full its cheeks are
      near: 0,  // seconds spent wriggling into place
      tremble: 0,
      hurry: 1,  // goes faster when you want to move on
      loose: false,  // you walked off: it finishes chewing on the way
      done: 0,  // something each stage does once, or counts
      way: 0,  // towards the food
      turnedAside: 0,  // away from it, to show you its prize
    };
  }

  quitMeal() {
    this.meal = null;
    this.squash = [0, 0];
    this.nextHop = min(this.nextHop, time);
    this.stopConcentrating();
  }

  nextStage(meal) {
    meal.stage++;
    meal.time = 0;
    meal.done = 0;
  }

  /** one frame of a meal */
  eat(step) {
    const {meal, brain, body} = this, c = body.center;
    meal.time += step * meal.hurry;
    meal.total += step;
    if (meal.hold === HOLD.own) meal.owned += step;
    if (this.down) {
      if (meal.stage < STAGE.nibble) return this.quitMeal();
      meal.loose = true;
    }
    const x = meal.place[0] - c[0], y = meal.place[1] - c[1], sitting = !meal.loose;
    if (sitting) {
      this.concentrate();
      if (meal.stage < STAGE.nibble) brain.gazeAt = meal.place;
    }
    this.mouthMove.share = 1;
    this.noseTwitch = 0;
    this.muzzle.goal = 0;
    this.squash = [0, 0];
    this.cheeks[0].goal = this.cheeks[1].goal = 0;
    this.tongue = 0;

    if (meal.stage < STAGE.nibble) {
      meal.way = atan2(y, x);
      meal.turnedAside = 0;
    } else {  // once it has its prize it turns to show you
      const toCamera = clamp(wrap(atan2(camera.y - c[1], camera.x - c[0]) - meal.way), -.85, .85);
      meal.turnedAside += (toCamera - meal.turnedAside) * (1 - exp(-step * 3.5));
    }
    const way = meal.way + meal.turnedAside;
    if (meal.stage >= STAGE.nibble && sitting && body.touching) {
      const turn = wrap(way - this.heading());
      if (abs(turn) > .20 && time > (meal.nextShuffle || 0)) {
        meal.nextShuffle = time + .42;
        body.push([0, 0, .50], [0, 0, clamp(turn, -.8, .8) * 9.5]);
      }
    }

    // each stage returns how far its mouth is open and how much it grins
    let mouth, grin;
    switch (meal.stage) {
      case STAGE.approach: [mouth, grin] = this.approachFood(meal, step, way, x, y); break;
      case STAGE.admire: [mouth, grin] = this.admire(meal, step, way); break;
      case STAGE.bite: [mouth, grin] = this.bite(meal, step, way); break;
      case STAGE.tug: [mouth, grin] = this.tug(meal, step, way); break;
      case STAGE.nibble: [mouth, grin] = this.eatPieces(meal, step, way, sitting); break;
      case STAGE.chew: [mouth, grin] = this.chew(meal, step, way, sitting); break;
      case STAGE.swallow: [mouth, grin] = this.swallow(meal, step, way, sitting); break;
      case STAGE.bliss: [mouth, grin] = this.bliss(meal, step, way, sitting); break;
    }
    if (mouth === undefined) return;  // that was all
    const soon = 1 - exp(-step * 30);
    this.mouthMove.mouth += (mouth - this.mouthMove.mouth) * soon;
    this.mouthMove.grin += (grin - this.mouthMove.grin) * soon;
  }

  /** over to it, with little steps. x, y: the way from its middle to the food */
  approachFood(meal, step, way, x, y) {
    const {brain, isPum} = this, c = this.body.center, near = this.reach + .014;
    // stand on the right side of it, with the nose just touching
    const side = meal.stand === null ? way + PI : meal.stand;
    let goalX = meal.place[0] + cos(side) * near, goalY = meal.place[1] + sin(side) * near;
    const now = atan2(-y, -x), round = wrap(side - now);
    if (meal.stand !== null && abs(round) > .75) {  // on the wrong side: go round, not through
      const angle = now + clamp(round, -.8, .8), r = this.reach + .17;
      goalX = meal.place[0] + cos(angle) * r;
      goalY = meal.place[1] + sin(angle) * r;
    }
    const dx = goalX - c[0], dy = goalY - c[1], far = hypot(dx, dy), turn = wrap(way - this.heading());
    brain.feel('awake', .2);
    if (this.isSettled) {
      if (far > .10 || abs(turn) > .9) {
        const share = min(1, .24 / max(far, .01));
        this.skip(dx * share, dy * share, far > .10 ? between(.72, .9) : 1.0, clamp(turn, -2.4, 2.4));
        if (random() < .3) brain.voice.squeak([[0, 1150], [.06, 1500]], .025);
      } else {
        const speed = min(.30, far * 7), length = max(far, 1e-3);
        this.shuffle(step, dx / length * speed, dy / length * speed);
        this.lean(step, .05, 0, way + .10 * sin(meal.total * 26));
        if (isPum) brain.wag = max(brain.wag, 1);
        meal.near += step;
        if (far < .018 && abs(turn) < .22 || meal.near > 1.1) this.nextStage(meal);
      }
    }
    if (meal.total > (meal.stand === null ? 6 : 5)) this.quitMeal();  // can't get there
    return [.12, 0];
  }

  /** ooooh */
  admire(meal, step, way) {
    const {brain, isPum} = this;
    if (!meal.done) {
      meal.done = 1;
      brain.feel('wow', .75);
      brain.voice.squeak([[0, 900], [.10, 1350], [.26, 1500]], .05);
      this.perkUp(8, 8);
    }
    const share = min(1, meal.time * 5), wiggle = sin(meal.time * 27) * min(1, max(0, meal.time - .12) * 7);
    this.lean(step, .13 * share, 0, way + .17 * wiggle, 1.1);
    if (isPum) brain.wag = 1.5;
    this.squash = [-.03 * share, .02 * share];
    const mouth = .16 + .5 * max(0, meal.time - .4) * 2.5;
    if (meal.time > .72) this.nextStage(meal);
    return [mouth, .8];
  }

  /** aaam */
  bite(meal, step, way) {
    const {brain} = this, share = min(1, meal.time * 7);
    const down = clamp((this.mouth()[2] - meal.place[2]) / this.reach * 1.15, -.40, .55);  // how far to lean to reach it
    this.lean(step, .13 + down * share, 0, way, 1.5);
    if (down < -.05) this.squash = [.13 * share, -.04 * share];  // high up: makes itself tall
    const mouth = meal.time < .17 ? .9 : 0;
    brain.feel('wow', .1);
    if (meal.time > .20 && !meal.done) {
      meal.done = 1;
      meal.hold = HOLD.inTeeth;
      Voice.say(brain.voice, SOUND.munch, 0, .16, [meal.style]);
      brain.voice.squeak([[0, 640], [.05, 820], [.11, 560]], .05);
      this.muzzle.speed += 14;
    }
    if (meal.time > .30) this.nextStage(meal);
    return [mouth, .25];
  }

  /** it won't come off! pull! pop */
  tug(meal, step, way) {
    const {brain, isPum} = this, {style} = meal;
    const pulls = style === STYLE.pop || style === STYLE.pops ? 1 : 2 + (meal.love > .5 ? 1 : 0);
    const progress = meal.time / .27, pull = progress | 0;
    const share = sin(min(1, (progress - pull) * 1.25) * PI), harder = .5 + .5 * pull;
    brain.feel('squint', .15);
    this.lean(step, -.10 - .24 * share * harder, .07 * sin(meal.time * 31) * share, way, 1.4);
    this.shuffle(step, -cos(way) * .16 * share * harder, -sin(way) * .16 * share * harder);
    this.squash = [.05 * share, -.03 * share];
    meal.tremble = sin(meal.time * 52) * share * .5;
    this.muzzle.goal = .8;
    if (isPum) {
      brain.ears[2].reach = brain.ears[3].reach = .7 * share;
    } else {
      brain.ears[0].goal = brain.ears[1].goal = -.5 * share;
    }
    if (pull >= meal.done && pull < pulls) {  // a little grunt with every pull
      meal.done = pull + 1;
      brain.voice.squeak([[0, 820 + 110 * pull], [.08, 1080 + 130 * pull], [.17, 980 + 110 * pull]], .045);
    }
    if (meal.time > pulls * .27 - .03) {
      meal.hold = HOLD.own;
      meal.owned = 0;
      Voice.say(brain.voice, SOUND.pop, 0, .30, [style === STYLE.nibble || style === STYLE.slurp ? .8 : 1.25]);
      this.body.push([-cos(way) * .42, -sin(way) * .42, .55], [sin(way) * 2.6, -cos(way) * 2.6, 0]);
      this.nextHop = time + .16;
      brain.feel('wow', .3);
      this.perkUp(12, 11);
      this.nextStage(meal);
    }
    return [0, 0];
  }

  /* ---- eating it, in one of three ways ---- */

  eatPieces(meal, step, way, sitting) {
    switch (meal.style) {
      case STYLE.nibble:
      case STYLE.crunch: return this.nibble(meal, step, way, sitting);
      case STYLE.pop:
      case STYLE.pops: return this.popIn(meal, step, way, sitting);
      default: return this.slurp(meal, step, way, sitting);
    }
  }

  /** nomnomnomnom: twelve quick bites */
  nibble(meal, step, way, sitting) {
    const {brain, isPum, cheeks} = this, bites = 12, rate = bites / (meal.style === STYLE.crunch ? 1.75 : 2.15);
    const progress = meal.time * rate, bite = min(bites, progress | 0), within = progress - bite;
    const phase = within * 2 * PI, side = bite % 2 ? 1 : -1;
    meal.eaten = min(1, (bite + clamp(within * 2.2, 0, 1)) / bites);
    const mouth = .10 + .42 * max(0, cos(phase));
    this.muzzle.goal = .55 - .75 * cos(phase);
    meal.tremble = .55 * sin(phase + 1);
    this.noseTwitch = .5 * sin(phase * 2);
    if (sitting) {
      brain.feel(meal.time < .35 ? 'awake' : 'content', .15);
      this.lean(step, -.10 + .045 * cos(phase), .05 * side, way + .05 * side, 1.2);
      this.squash = [.022 * cos(phase), -.014 * cos(phase)];
      if (isPum) {
        brain.ears[2].reach = brain.ears[3].reach = .62 + .16 * sin(phase);
        brain.wag = max(brain.wag, .9);
      } else {
        brain.ears[0].goal = .10 + .14 * cos(phase);
        brain.ears[1].goal = .10 - .14 * cos(phase);
      }
    }
    cheeks[0].goal = smoothstep(.12, .9, meal.eaten) * (.75 + (side > 0 ? .25 : 0));
    cheeks[1].goal = smoothstep(.25, 1, meal.eaten) * (.75 + (side < 0 ? .25 : 0));
    if (bite > meal.bites) {
      meal.bites = bite;
      Voice.say(brain.voice, SOUND.munch, 0, between(.10, .14), [meal.style]);
      if (bite % 3 === 1) {
        const pitch = between(.92, 1.12);
        brain.voice.squeak([[0, 620 * pitch], [.035, 860 * pitch], [.08, 640 * pitch]], .035);
      }
      this.dribble(meal, .12);
    }
    if (progress >= bites) this.finishPiece(meal, .95);
    return [mouth, .2];
  }

  /** pop! Into the cheeks, one after the other */
  popIn(meal, step, way, sitting) {
    const {brain, isPum, cheeks} = this, single = meal.style === STYLE.pop, pieces = single ? 1 : 3;
    const progress = meal.time / (single ? .46 : .36), piece = min(pieces - 1, progress | 0);
    const within = min(1, progress - piece), inside = smoothstep(.35, .75, within);
    meal.eaten = min(1, (piece + inside) / pieces);
    const mouth = within > .20 && within < .72 ? .8 : .04;
    this.muzzle.goal = within < .72 ? .7 : -.4;
    if (sitting) {
      const up = sin(within * PI);
      brain.feel(within < .6 ? 'awake' : 'content', .15);
      this.lean(step, -.16 - .14 * up, 0, way, 1.3);
      this.squash = [.05 * up, -.02 * up];
      if (isPum) brain.ears[2].reach = brain.ears[3].reach = .7;
    }
    if (inside > .6 && meal.bites <= piece) {
      meal.bites = piece + 1;
      Voice.say(brain.voice, SOUND.pop, 0, .20, [1.5 + .22 * piece]);
      cheeks[piece % 2].speed += 16;
      this.dribble(meal, .5);
      if (!isPum) brain.ears[piece % 2].speed += 7;
    }
    const count = meal.bites, third = count > 2;
    cheeks[0].goal = single ? count : min(1, count * .5) + (third ? .15 : 0);
    cheeks[1].goal = single ? .12 * count : count > 1 ? .8 + (third ? .2 : 0) : 0;
    if (progress >= pieces) this.finishPiece(meal, 1);
    return [mouth, 0];
  }

  /** sluuuurp */
  slurp(meal, step, way, sitting) {
    const {brain, isPum, cheeks} = this, lasts = 1.25, share = min(1, meal.time / lasts);
    meal.eaten = share * share * (.45 + .55 * share);
    this.muzzle.goal = 1.1;
    meal.tremble = sin(meal.time * 38) * (.4 + 1.2 * share);
    if (!meal.bites) {
      meal.bites = 1;
      Voice.say(brain.voice, SOUND.slurp, 0, .22, [lasts, isPum ? .8 : 1]);
    }
    if (sitting) {
      brain.feel('wow', .1);
      this.lean(step, -.06 - .22 * share, .03 * sin(meal.time * 38), way, 1.2);
      this.squash = [.02 + .07 * share, -.01 - .03 * share];
      if (isPum) {
        brain.ears[2].reach = brain.ears[3].reach = .5 + .4 * share;
        brain.wag = 1.4;
      } else {
        brain.ears[0].goal = brain.ears[1].goal = .5 * share;
      }
    }
    cheeks[0].goal = cheeks[1].goal = smoothstep(.4, 1, share) * .85;
    const mouth = .30 + .05 * sin(meal.time * 50);
    if (share >= 1) {
      Voice.say(brain.voice, SOUND.pop, 0, .22, [1.7]);
      this.muzzle.speed -= 20;
      this.dribble(meal, .7);
      if (sitting) brain.flick(8);
      this.finishPiece(meal, .95);
    }
    return [mouth, 0];
  }

  dribble(meal, much) { this.stain = min(1, this.stain + much * meal.juice); }

  finishPiece(meal, full) {
    meal.eaten = 1;
    meal.full = full;
    meal.hurry = 1;
    this.nextStage(meal);
  }

  /** a mouthful: chews with fat cheeks, swaying from side to side */
  chew(meal, step, way, sitting) {
    const {brain, isPum, cheeks} = this, lasts = meal.love > .5 ? 1.9 : 1.45, rate = isPum ? 2.3 : 2.75;
    const share = min(1, (lasts - meal.time) * 3), phase = meal.time * rate * 2 * PI, sway = sin(phase);
    if (sitting) {
      brain.feel('content', .2);
      this.lean(step, -.09, .11 * sway, way, .9);
      this.squash = [.018 * sin(2 * phase), -.012 * sin(2 * phase)];
      if (isPum) {
        brain.ears[2].reach = .45 + .35 * sway;
        brain.ears[3].reach = .45 - .35 * sway;
        brain.wag = max(brain.wag, .8);
      } else {
        brain.ears[0].goal = .32 * sway;
        brain.ears[1].goal = -.32 * sway;
      }
    }
    cheeks[0].goal = meal.full * share * (.62 + .48 * sway);
    cheeks[1].goal = meal.full * share * (.62 - .48 * sway);
    this.muzzle.goal = .35 + .25 * sin(2 * phase);
    const bite = floor(meal.time * rate * 2);
    if (bite !== meal.done) {
      meal.done = bite;
      const {style} = meal;
      Voice.say(brain.voice, SOUND.munch, 0, .055, [style === STYLE.crunch || style === STYLE.slurp ? style : 0]);
    }
    if (!meal.hummed && meal.time > .2) {  // mmmh
      meal.hummed = true;
      const pitch = isPum ? 620 : 760;
      brain.voice.squeak(
          [[0, pitch], [.12, pitch * 1.22], [.24, pitch * 1.05], [.36, pitch * 1.28], [.55, pitch * 1.02]],
          meal.love > .5 ? .05 : .035);
    }
    if (meal.time > lasts) this.nextStage(meal);
    return [.05 + .10 * max(0, sin(2 * phase)), 0];
  }

  /** glp */
  swallow(meal, step, way, sitting) {
    const {brain, isPum} = this;
    const gulp = meal.time < .16 ? sin(meal.time / .16 * PI / 2) : max(0, 1 - (meal.time - .16) / .2);
    if (sitting) {
      this.squash = meal.time < .30 ? [.12 * gulp, -.04 * gulp] :
                                      [-.07 * sin(min(1, (meal.time - .3) / .16) * PI), .05];
      this.lean(step, -.16 * gulp, 0, way);
    }
    if (!meal.done && meal.time > .13) {
      meal.done = 1;
      brain.feel('gulp', .22);
      Voice.say(brain.voice, SOUND.blub, 0, .10, [isPum ? .8 : 1.05]);
      Voice.say(brain.voice, SOUND.blub, .11, .06, [isPum ? 1.25 : 1.6]);
    }
    this.muzzle.goal = -.3;
    if (meal.time > .50) this.nextStage(meal);
    return [0, 0];
  }

  /** so good. Returns nothing when it is over */
  bliss(meal, step, way, sitting) {
    const {brain, isPum} = this, loves = meal.love > .5;
    if (!meal.done) {
      meal.done = 1;
      meal.burp = random() < .22;
      brain.feel('joy', 1.5);
      if (loves) {
        brain.voice.whee();
        if (sitting && this.body.touching) {  // a twirl
          brain.act = {
            kind: 'hop', time: 0, replace: true, crouch: .10, squat: .78, velocity: [0, 0, 2.15],
            spin: [0, 0, oneOf(-1, 1) * 13.6], soft: true,
          };
          this.nextHop = time + .55;
        }
      } else {
        brain.voice.giggle();
      }
      if (isPum) brain.wag = 1.8;
    }
    // licks its lips
    const licking = max(0, min(1, (meal.time - .10) * 8, (.95 - meal.time) * 8));
    this.tongue = loves && meal.time < .5 ? 0 : licking;
    this.tongueSway = sin((meal.time - .10) * 8.5);
    if (sitting && this.isSettled) {
      const wiggle = sin(meal.time * 24) * max(0, 1 - meal.time * .9);
      this.lean(step, 0, .09 * sin(meal.time * 9), way + .12 * wiggle);
    }
    if (meal.burp && meal.time > .85) {  // oh, excuse me
      meal.burp = false;
      brain.feel('wow', .3);
      brain.nextMood = null;
      Voice.say(brain.voice, SOUND.squeak, 0, .16, [0, 300, .05, 420, .15, 250]);
      this.squash = [.1, -.04];
      this.muzzle.speed += 10;
    }
    if (meal.time > (loves ? 1.5 : 1.15)) {
      this.quitMeal();
      brain.feel(oneOf('content', 'shy'), 1.1);
      return [];
    }
    return [licking > .05 ? .10 : .75, 1];
  }
}

/* ==== steering ==== */

/** its mind is on food, so it doesn't walk */
const isBusy = toy => toy.sniffing || toy.meal && !toy.meal.loose;

/** move a toy towards (x, y) at `pace` metres a second; with x = y = 0 it stays */
function drive(toy, step, x, y, pace) {
  // `on`: it has something under it to push off from. Touching a wall is not enough, or it could jump up any wall
  const {body, brain} = toy, on = body.standing > 1, moving = hypot(x, y) > .1, act = brain.act;
  if (moving && !toy.down) toy.balanceUntil = max(toy.balanceUntil, time + 1.1);  // while it walks and just after
  if (moving && on && act && !toy.down && !toy.isOver && !(toy.rising > 0) &&
      (act.kind === 'wriggle' || act.kind === 'hop' && act.upright && (!act.started || act.time > .34))) {
    brain.act = null;  // it was busy sitting up straight: your way comes first, and the hop straightens it
  }
  if (toy.down) {
    toy.stuck = 0;
    if (moving) toy.strain();
    return;
  }
  if (toy.rising > 0) {
    toy.jumpWish = 0;
    return;
  }
  toy.jumpWish = max(0, toy.jumpWish - step);
  if (toy.jumpWish > 0 && (on || toy.wet > .3) && !(brain.act?.kind === 'hop' && !brain.act.started)) {
    toy.jumpWish = 0;
    toy.leap(x, y, moving ? pace : 0);
    return;
  }
  const c = body.center;
  if (moving) {
    if (time > toy.markTime + .5) {  // is it getting anywhere?
      const far = hypot(c[0] - toy.mark[0], c[1] - toy.mark[1]);
      toy.stuck = far < pace * .16 ? toy.stuck + .5 : max(0, toy.stuck - .5);
      toy.mark = [c[0], c[1]];
      toy.markTime = time;
    }
    const inTheMiddle = brain.act && ['hop', 'wriggle', 'sneeze'].includes(brain.act.kind);
    if ((on || toy.wet > .4) && !inTheMiddle && time > toy.nextHop) {
      brain.asleep = false;
      brain.nextMood = null;
      if (!toy.isOver || toy.wet > .3) toy.hop(x, y, pace);
    }
  } else {
    toy.stuck = 0;
    toy.mark = [c[0], c[1]];
    toy.markTime = time;
  }
  toy.steer(step, x, y, pace);
}

/** where the other one likes to be best: beside you and a touch ahead, where you can both see each other */
function placeBeside(toy, leader, step, pace) {
  const q = leader.body.center, c = toy.body.center, [wx, wy] = leader.want;
  if (!pace) {
    toy.beside = 0;
    return q;
  }
  toy.beside = (toy.beside || 0) + step;
  // lane: 1 on your left, -1 on your right. It starts on the side it is on, and now and then changes over
  const px = -wy, py = wx, side = (c[0] - q[0]) * px + (c[1] - q[1]) * py;
  if (!toy.lane || toy.beside < .1) toy.lane = side >= 0 ? 1 : -1;
  if (random() < step * .06) toy.lane = -toy.lane;
  const z = leader.brain.groundHeight;
  for (const lane of [toy.lane, -toy.lane]) {
    const isFlat = [.25, .5].every(d => {
      const h = leader.ground.height(q[0] + px * lane * d + wx * .2, q[1] + py * lane * d + wy * .2, z + .3) - z;
      return !(abs(h) > .28);
    });
    if (isFlat) {
      toy.lane = lane;
      return [q[0] + px * lane * .46 + wx * .30, q[1] + py * lane * .46 + wy * .30];
    }
  }
  return [q[0] - wx * .45, q[1] - wy * .45];  // no room on either side: behind you
}

/** The other one keeps up, takes its own little detours and is never far away. pace: yours, 0 when you stand still */
function follow(toy, leader, step, pace) {
  const {brain} = toy, {due} = brain, c = toy.body.center, lead = leader.body.center;
  const goal = placeBeside(toy, leader, step, pace);

  // you leave a trail of crumbs
  const crumbs = leader.crumbs, last = crumbs[crumbs.length - 1];
  if (!last || hypot(last[0] - lead[0], last[1] - lead[1]) > .22) {
    crumbs.push([lead[0], lead[1], leader.brain.groundHeight]);
    if (crumbs.length > 90) crumbs.shift();
  }

  if (toy.down) {
    toy.want = [0, 0];
    toy.chasing = false;
    toy.lost = 0;
    if (hypot(lead[0] - c[0], lead[1] - c[1]) > 2.2 && !brain.asleep && brain.time > (toy.nextCall || 0)) {
      toy.nextCall = brain.time + between(5, 9);  // hey, wait for me!
      brain.voice.eep();
      if (!brain.act) toy.antic(0);
    }
    return;
  }
  if (toy.checkOn && brain.time > toy.checkOn && !pace && !brain.act && !toy.chasing) {
    if (leader.down) {  // you fell over: are you all right?
      toy.checkOn = brain.time + between(9, 16);
      brain.stir();
      brain.watchUntil = brain.time + 4;
      brain.roam = {hops: 9, to: lead, toFriend: true};
      due.turn = brain.time;
    } else {
      toy.checkOn = 0;
    }
  }

  const distance = hypot(goal[0] - c[0], goal[1] - c[1]);
  const isFar = distance > (pace ? (toy.chasing ? .10 : .22) : toy.chasing ? .50 : 1.05);
  if (!isFar || brain.act?.kind === 'nuzzle') {
    if (toy.chasing) {
      toy.chasing = false;
      due.roam = brain.time + between(1.2, 4);
      due.turn = brain.time + between(.2, .6);
      brain.roam = null;
      if (!pace && random() < .35) due.visit = brain.time;
    }
    toy.want = [0, 0];
    toy.lost = 0;
    toy.steer(step, 0, 0, 0);
    return;
  }
  toy.chasing = true;
  brain.roam = null;
  if (brain.asleep || brain.bored > 5) brain.stir();
  due.turn = brain.time + 1;

  // when you are some way off it aims along your trail, so that it goes round logs the way you did
  let to = goal;
  if (distance > 1.1 && crumbs.length > 3) {
    let nearest = 0, best = 1e9;
    crumbs.forEach((crumb, i) => {
      const d = hypot(crumb[0] - c[0], crumb[1] - c[1]);
      if (d < best) {
        best = d;
        nearest = i;
      }
    });
    to = crumbs[min(crumbs.length - 1, nearest + 3)];
  }
  if (toy.stray === undefined || random() < step * .5) toy.stray = between(-.3, .3);  // never quite straight
  const way = atan2(to[1] - c[1], to[0] - c[0]) + toy.stray * min(1, distance);
  toy.want = [cos(way), sin(way)];
  toy.lost = distance > 3 ? toy.lost + step : 0;
  const isFlying = [POSE.glide, POSE.swing].includes(leader.climber.pose);
  if ((distance > 9 || toy.lost > 6) && !isFlying) {  // left behind for good: it comes bounding in from just out of sight
    const crumb = crumbs[max(0, crumbs.length - 9)];
    const from = crumb && hypot(crumb[0] - camera.x, crumb[1] - camera.y) ? crumb : goal;
    const x = camera.x - goal[0], y = camera.y - goal[1], length = hypot(x, y) || 1;
    globalThis.LOST = [toy.id, from[0] + x / length * .4, from[1] + y / length * .4];  // the game puts it there
    toy.lost = 0;
  }
  const speed = pace ? clamp(pace * (.75 + distance * .9) + (distance > 1 ? (distance - 1) * .8 : 0), .5, 3.1) :
                       clamp((distance - .35) * 1.6, .5, 3.1);
  drive(toy, step, toy.want[0], toy.want[1], speed);
}

/** the play key: a little trick */
function trick(toy) {
  const {brain} = toy, {voice, time: now} = brain, friend = toy.friend.brain;
  brain.due.hop = now;
  if (toy.isPum) {
    brain.idea(now);
  } else {
    const dice = random();
    if (dice < .3) {
      brain.act = {kind: 'shake', time: 0};
      brain.feel('squint', .7);
      voice.squeak([[0, 1000], [.08, 1250], [.16, 1050], [.24, 1300]], .05);
    } else if (dice < .55) {
      brain.act = {kind: 'waggle', time: 0};
      brain.feel('joy', 1);
      voice.giggle();
    } else if (dice < .78) {  // a pirouette
      brain.act = {
        kind: 'hop', time: 0, replace: true, crouch: .12, velocity: [0, 0, 2.3], spin: [0, 0, oneOf(-1, 1) * 13.2],
        soft: false,
      };
      brain.feel('whee', .7);
      voice.whee();
    } else {
      brain.act = {kind: 'sneeze', time: 0};
      brain.feel('squint', .3);
      voice.achoo();
    }
  }
  brain.due.turn = now + 1.6;
  if (friend.mood === 'idle' || friend.mood === 'awake') {
    friend.watchUntil = friend.time + 2.2;
    if (random() < .5) friend.feel('joy', 1.2);
  }
}

/* ==== one frame, in the order things happen ==== */

/** where each toy is: its patch of ground, the water there */
function readSurroundings(step) {
  for (const toy of toys) {
    const at = INPUT.surroundings + toy.id * 8, {ground, body, brain} = toy, c = body.center;
    ground.x = input[at + PATCH.x];
    ground.y = input[at + PATCH.y];
    ground.lookForTrees(c, toy.climber.pose === POSE.perch ? toy.climber.limb : null, toy.climber.leaves);
    toy.climber.moveArms(step);
    brain.groundHeight = ground.height(c[0], c[1], c[2]);
    const z = input[at + PATCH.waterHeight];
    toy.water = z > -50 ? {z, x: input[at + PATCH.flowX], y: input[at + PATCH.flowY]} : null;
    toy.wet += ((toy.water ? clamp((z - (c[2] - .06)) / .08, 0, 1) : 0) - toy.wet) * min(1, step * 8);
    body.floorGrip = toy.meal?.stage === STAGE.approach ? .16 : toy.want[0] || toy.want[1] ? .34 : .62;
    brain.gazeAt = [camera.x, camera.y, camera.z];
  }
}

/** Jumping, sniffing and eating. `me` is the toy you steer, `other` the other one. */
function followOrders(me, other, step, jump, moving) {
  const {brain} = me;
  if (moving && !me.down) {
    brain.stir();
    brain.due.turn = brain.time + between(.9, 1.4);
    brain.due.hop = max(brain.due.hop, brain.time + 2.5);
  }
  if (jump) me.jumpWish = .22;
  if (input[INPUT.play] > .5) {
    if (me.climber.isUp) {
      me.climber.trick();
    } else if (me.down) {
      if (brain.asleep) brain.stir();
      if (!brain.act) me.antic(random() * .5);
    } else if (!brain.act && me.body.touching && !isBusy(me)) {
      brain.stir();
      trick(me);
    }
  }

  // the nose leads the way, and the other one joins in a moment later
  if (input[INPUT.sniff] > .5) {
    const quick = input[INPUT.quickSniff] > .5;
    me.startSniffing(quick, false);
    if (!other.meal && !other.down && me.distanceTo(other) < 2) {
      other.joinIn = time + between(.22, .45);
      other.joinQuick = quick;
    }
  }
  if (other.joinIn && time > other.joinIn) {
    other.joinIn = 0;
    if (me.sniffing) other.startSniffing(other.joinQuick, true);
  }
  for (const toy of toys) {
    const at = INPUT.eat + toy.id * 8;
    if (input[at + ORDER.given] > .5) toy.startMeal(at);
  }

  // you want to go on: stop sniffing, or finish the mouthful on the way
  if (moving || jump || me.jumpWish > 0) {
    if (me.sniffing) {
      me.sniffing = null;
      me.stopConcentrating();
    }
    if (me.meal) {
      if (me.meal.stage < STAGE.nibble) {
        me.quitMeal();
      } else {
        me.meal.hurry = me.meal.stage === STAGE.nibble ? 4 : 1;
        if (me.meal.stage > STAGE.nibble && !me.meal.loose) eatOnTheWay(me);
      }
    }
  }
  if (other.meal && other.meal.stage > STAGE.nibble && !other.meal.loose && me.distanceTo(other) > 1.3) {
    eatOnTheWay(other);
  }
  for (const toy of toys) {
    if (toy.meal) {
      toy.eat(step);
    } else if (toy.sniffing) {
      toy.sniff(step);
    }
    toy.moveCheeks(step);
  }
}

function eatOnTheWay(toy) {
  toy.meal.loose = true;
  toy.squash = [0, 0];
  toy.stopConcentrating();
}

/** what your keys mean to a toy in a tree or in the air, see climb.js */
function yourOrders(me, jump) {
  const {climber} = me, [nx, ny] = climber.normal, c = me.body.center;
  // "right" is right as you see it: the other way round while you look at the climber through the trunk
  const alignment = unit2(c[1] - camera.y, camera.x - c[0], -ny, nx);
  if (abs(alignment) > .25) climber.mirrored = alignment < 0 ? -1 : 1;
  return {
    x: me.want[0],
    y: me.want[1],
    right: input[INPUT.rawStick] * (climber.pose === POSE.climb ? climber.mirrored : 1),
    up: input[INPUT.rawStick + 1],
    run: input[INPUT.run] > .5,
    jump,
    held: input[INPUT.jumpHeld] > .5,
  };
}

/** how far two directions seen from above point the same way: 1 the same, -1 opposite */
const unit2 = (ax, ay, bx, by) => (ax * bx + ay * by) / (hypot(ax, ay) * hypot(bx, by) || 1);

/** where both of them go */
function moveAbout(me, other, step, pace, moving, jump) {
  me.climber.isYours = true;
  other.climber.isYours = false;
  if (me.climber.update(step, yourOrders(me, jump))) {
    me.stuck = 0;
  } else if (isBusy(me)) {
    me.jumpWish = 0;
  } else {
    drive(me, step, me.want[0], me.want[1], pace);
  }
  if ((other.climber.isUp || !isBusy(other)) && other.climber.accompany(me, step)) {
    other.want = [0, 0];
    return;
  }
  if (me.meal && !other.meal && !me.meal.loose) {  // you eat: it watches
    const {brain} = other;
    brain.watchUntil = brain.time + .5;
    for (const kind of ['roam', 'visit', 'hop']) brain.due[kind] = max(brain.due[kind], brain.time + 1.5);
    brain.roam = null;
    other.want = [0, 0];
    other.steer(step, 0, 0, 0);
  } else if (isBusy(other)) {
    other.want = [0, 0];
    other.lost = 0;
    other.chasing = false;
  } else {
    follow(other, me, step, moving ? pace : 0);
  }
}

/** what the picture needs, written into the shared memory */
function report(toy) {
  const {body, brain, meal, sniffing, mouthMove, cheeks} = toy, {face} = brain, out = outputs[toy.id];
  let at = OUTPUT.center;
  const write = (...values) => {
    for (const value of values) out[at++] = value;
  };
  write(
      ...body.center, body.touching > 0 ? 1 : 0, ...body.velocity, brain.air, ...body.up, toy.wet, ...brain.facing(),
      brain.groundHeight);
  write(
      face.open, face.happy, face.eyes, face.wide, face.mouth, face.grin, face.glint, face.blush, face.lookX,
      face.lookY, brain.asleep ? 1 : 0, body.hit, toy.down ? 1 : 0);
  if (mouthMove.share > .01) {
    out[OUTPUT.mouth] += (mouthMove.mouth - out[OUTPUT.mouth]) * mouthMove.share;
    out[OUTPUT.grin] += (mouthMove.grin - out[OUTPUT.grin]) * mouthMove.share;
  }

  out[OUTPUT.sinceBite] = meal ? meal.owned : 9;
  out[OUTPUT.tremble] = meal ? meal.tremble : 0;
  out[OUTPUT.done] = meal && meal.stage > STAGE.nibble ? 1 : 0;
  at = OUTPUT.mode;
  const sniffStage = sniffing ? sniffing.found + sniffing.told : 0;  // 0 sniffing, 1 found it, 2 showing you
  write(meal ? 2 : sniffing ? 1 : 0, meal ? meal.stage : sniffStage, meal ? meal.time : sniffing ? sniffing.time : 0);
  write(
      meal ? meal.eaten : 0, cheeks[0].at, cheeks[1].at, toy.muzzle.at, toy.noseTwitch, toy.tongue, toy.tongueSway,
      toy.stain, meal ? meal.hold : 0);

  const {climber} = toy;
  at = OUTPUT.pose;
  write(climber.pose, ...climber.normal, climber.tip, climber.altitude, climber.air.speed);

  const {turns: A, place: x, seated: X} = body;
  at = OUTPUT.balls;
  toy.balls.forEach((nodes, i) => {
    const sum = [0, 0, 0];
    for (const node of nodes) {
      for (let k = 0; k < 3; k++) sum[k] += x[3 * node + k];
    }
    write(sum[0] / nodes.length, sum[1] / nodes.length, sum[2] / nodes.length, toy.ballSizes[i]);
  });
  at = OUTPUT.nodes;
  for (let i = 0; i < body.nodeCount; i++) {
    for (let r = 0; r < 3; r++) {  // one row: turn and stretch, then the shift that puts the node where it is
      const a = 9 * i + 3 * r;
      out[at++] = A[a];
      out[at++] = A[a + 1];
      out[at++] = A[a + 2];
      out[at++] = x[3 * i + r] - A[a] * X[3 * i] - A[a + 1] * X[3 * i + 1] - A[a + 2] * X[3 * i + 2];
    }
  }
}

/* ==== what the game calls (ToySim.swift) ==== */

/** Set everything up. bu, pum: the text of mouse.json and axolotl.json. size, cell: of the patches of ground. Then the
    shared memory. trees: the text of climb.json, or nothing for a world without trees */
globalThis.start = (bu, pum, size, cell, groundBu, groundPum, inputs, outBu, outPum, soundList, trees) => {
  forest = trees ? new Trees(JSON.parse(trees)) : null;
  input = inputs;
  sounds = soundList;
  outputs = [outBu, outPum];
  toys = [
    new Toy(JSON.parse(bu), 0, new Ground(size, cell, groundBu)),
    new Toy(JSON.parse(pum), 1, new Ground(size, cell, groundPum)),
  ];
  toys[0].friend = toys[1];
  toys[1].friend = toys[0];
  toys[0].brain.friend = toys[1].brain;
  toys[1].brain.friend = toys[0].brain;
  Climber.walk = (toy, step, way, pace) => {
    toy.want = [way[0], way[1]];
    drive(toy, step, way[0], way[1], pace);
  };
  globalThis.toys = toys;  // for Workshop/tools/toytest.mjs
};

/** how many nodes each toy has */
globalThis.counts = () => toys.map(toy => toy.body.nodeCount);

/** set toy number `who` down */
globalThis.put = (who, x, y, z, yaw) => toys[who].put(x, y, z, yaw);

/** how often a toy had to be sewn together again */
globalThis.mended = () => mended;

/** for tests: tips a toy over towards `angle` */
globalThis.knock = (who, angle) => {
  const {body} = toys[who], c = body.center, tilt = 1.35;
  body.put([c[0], c[1], c[2] + .14], 0, [cos(angle) * sin(tilt), sin(angle) * sin(tilt), 0, cos(tilt)]);
};

/** one frame */
globalThis.frame = () => {
  const seconds = input[INPUT.seconds], step = min(seconds, .04);  // after a hiccup, go on rather than catch up
  time += seconds;
  Voice.now = time;
  sounds[0] = 0;
  camera.x = input[INPUT.camera];
  camera.y = input[INPUT.camera + 1];
  camera.z = input[INPUT.camera + 2];
  Climber.now = time;
  Climber.camera = camera;
  if (step <= 0) return;
  const me = toys[input[INPUT.active] | 0], other = me.friend;
  if (steered && steered !== me) {  // you switched toys: the one you leave in a tree waits up there
    steered.climber.stays = steered.climber.isUp;
    me.climber.stays = false;
  }
  steered = me;
  readSurroundings(step);

  // jump also gets everybody back up
  let jump = input[INPUT.jump] > .5;
  if (jump) {
    for (const toy of toys) {
      if (toy.down || toy.isOver && toy.tipTime > .05) {
        toy.rise();
        if (toy === me) jump = false;
      }
    }
  }
  for (const toy of toys) toy.topple(step);

  const x = input[INPUT.stick], y = input[INPUT.stick + 1], stick = min(1, hypot(x, y)), moving = stick > .12;
  const pace = input[INPUT.run] > .5 ? 1.9 : .85 * max(.4, stick);
  me.want = moving ? [x / stick, y / stick] : [0, 0];
  me.brain.roam = null;  // yours doesn't wander off
  me.brain.due.roam = me.brain.time + 9;
  me.brain.due.visit = max(me.brain.due.visit, me.brain.time + 5);
  followOrders(me, other, step, jump, moving);
  moveAbout(me, other, step, pace, moving, jump);

  for (const toy of toys) toy.brain.before(step);
  Plush.advance(toys.map(toy => toy.body), step, 24);
  for (const toy of toys) {
    if (toy.isBroken()) toy.mend();
  }
  for (const toy of toys) {
    const {brain, body} = toy, {face} = brain;
    brain.after(step, seconds);
    for (const part in face) {
      if (!isFinite(face[part])) face[part] = part === 'open' || part === 'wide' ? 1 : 0;
    }
    report(toy);
    toy.lastGood = body.center.slice();
    toy.lastHeading = toy.heading();
  }
};
})();
