/* The soft bodies of Pum and Bu.

   Each toy is about 650 points of stuffing and cloth, called nodes here. Neighbouring nodes form little four-cornered
   blocks ("tets", for tetrahedra) that fill the toy.

   Stuffing  The tets resist being squeezed and bent, but like old, tired stuffing: past a small bend the clumps slide
             over each other and stay where they land, like rice in a sack, and only slowly fluff back into shape.
   Cloth     Threads along the skin that only resist being pulled, never being pushed.

   Method: "extended position-based dynamics". Every frame is cut into about 12 tiny steps. In each one, everything
   first moves as if nothing held it, then every tet, thread and contact nudges its nodes to where they belong, and
   the new speed is simply how far each node ended up moving.

   Units are metres, kilograms and seconds; z points up. brain.js decides what a toy wants, play.js runs the show. */
(() => {
'use strict';
const {sqrt, min, max, abs, exp, hypot} = Math;
const GRAVITY = 9.81;
const AIR_DRAG = .10;  // share of its speed a toy loses to the air every second
const SLIDE_EVERY = 3;  // the stuffing slides only every third small step, which is enough and saves time

// Ears, gills and arms are light flaps: soft padding inside a weave that hardly stretches, slowed by the air.
const EAR = {
  pad: 4000,     // how firm the padding is (pascal)
  mass: 1.2e-4,  // no node of an ear is lighter than this (kg), or it would jitter
  air: 7,        // how quickly the air makes it move along with the head (1/s)
};

// How the stuffing behaves. These are Bu's values; Pum's differ a little (see "stuff" in axolotl.json).
const DEFAULT_STUFFING = {
  stiff: 620,  // how firm it is (pascal)
  bulk: .44,   // how strongly it keeps its volume: high means it spreads sideways instead of shrinking
  // sliding: it holds while it lies still, and flows once disturbed
  hold: .075,  // how far it can bend before the clumps slide
  flow: .75,   // how much of that hold is lost while it is being churned
  slide: 140,  // how fast it gives way (1/s)
  rub: 60,     // friction between clumps (1/s)
  stir: 120,   // extra friction while churning (1/s)
  // squeezing
  sink: .25,   // how much of a squeeze stays squeezed
  deep: .15,   // the most volume it can lose that way
  give: 60,    // how fast squeezed stuffing stops pushing back (1/s)
  // springing back
  dead: 30,    // how much weaker it pushes on the way out than on the way in, which is what kills a bounce
  snap: .2,    // how much of a stretch the cloth gives back
  heal: .1,    // how fast it fluffs back up (1/s)
  far: .9,     // the most it can be kneaded out of shape
  roll: 6,     // how quickly it stops rocking once it lies on something (1/s)
};

/* ---- small sums. A 3x3 matrix is a list of nine numbers, row after row ---- */

/** determinant of the matrix that starts at `at` */
const determinant = (M, at = 0) =>
    M[at] * (M[at + 4] * M[at + 8] - M[at + 5] * M[at + 7]) - M[at + 1] * (M[at + 3] * M[at + 8] - M[at + 5] * M[at + 6]) +
    M[at + 2] * (M[at + 3] * M[at + 7] - M[at + 4] * M[at + 6]);

const inverse = (M) => {
  const a = M[4] * M[8] - M[5] * M[7];
  const b = M[5] * M[6] - M[3] * M[8];
  const c = M[3] * M[7] - M[4] * M[6];
  const d = 1 / (M[0] * a + M[1] * b + M[2] * c);
  return [
    a * d, (M[2] * M[7] - M[1] * M[8]) * d, (M[1] * M[5] - M[2] * M[4]) * d,  //
    b * d, (M[0] * M[8] - M[2] * M[6]) * d, (M[2] * M[3] - M[0] * M[5]) * d,  //
    c * d, (M[1] * M[6] - M[0] * M[7]) * d, (M[0] * M[4] - M[1] * M[3]) * d,
  ];
};

/** a vector turned by a quaternion (x, y, z, w) */
const turnedBy = ([x, y, z, w], v) => {
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx];
};

/** the same turn as a matrix */
const matrixOf = ([x, y, z, w]) => [
  1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),  //
  2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),  //
  2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
];

/** Which way round is it? Improves the quaternion `q` until it is the turn that best explains the matrix `A`, which
    sums up where the nodes are now against where they sit at rest (Müller and others, 2016). */
const refineTurn = (A, q, rounds) => {
  let [x, y, z, w] = q;
  for (let round = 0; round < rounds; round++) {
    const R = matrixOf([x, y, z, w]);
    // the axis to turn about to bring the three columns of R closer to those of A
    let a = 0, b = 0, c = 0, agreement = 0;
    for (let i = 0; i < 3; i++) {
      const r0 = R[i], r1 = R[3 + i], r2 = R[6 + i];
      const a0 = A[i], a1 = A[3 + i], a2 = A[6 + i];
      a += r1 * a2 - r2 * a1;
      b += r2 * a0 - r0 * a2;
      c += r0 * a1 - r1 * a0;
      agreement += r0 * a0 + r1 * a1 + r2 * a2;
    }
    const scale = 1 / (abs(agreement) + 1e-12);
    a *= scale;
    b *= scale;
    c *= scale;
    const angle = hypot(a, b, c);
    if (angle < 1e-7) break;
    // turn by that much: multiply the two quaternions, and keep the length at 1
    const half = min(angle, 1) * .5, S = Math.sin(half) / angle, C = Math.cos(half);
    a *= S;
    b *= S;
    c *= S;
    const nx = C * x + a * w + b * z - c * y, ny = C * y + b * w + c * x - a * z, nz = C * z + c * w + a * y - b * x,
          nw = C * w - a * x - b * y - c * z, l = 1 / hypot(nx, ny, nz, nw);
    x = nx * l;
    y = ny * l;
    z = nz * l;
    w = nw * l;
  }
  return [x, y, z, w];
};

/* ==== one toy ==== */
class Plush {
  /** data: "phys" from mouse.json or axolotl.json. stuffing: how this toy differs from DEFAULT_STUFFING */
  constructor(data, stuffing) {
    this.stuffing = stuffing ? {...DEFAULT_STUFFING, ...stuffing} : DEFAULT_STUFFING;
    this.heal = this.stuffing.heal;  // brain.js turns this up while the toy shakes itself

    // Nodes come in this order: skin, then the inside of the body, then the ears (for Pum: gills and arms).
    const n = this.nodeCount = data.m.length;
    this.skinCount = data.ns;  // nodes 0 ..< skinCount
    this.bodyCount = data.nb;  // skinCount ..< bodyCount are inside, the rest belongs to ears
    this.seated = Float64Array.from(data.x);  // the toy as photographed, sitting on a table
    this.weightless = Float64Array.from(data.x0 || data.x);  // its shape with the pull of gravity taken away

    // where every node is (x, y, z, x, y, z, ...), where it was one small step ago, and how fast it moves
    this.place = Float64Array.from(data.x);
    this.before = Float64Array.from(data.x);
    this.speed = new Float64Array(3 * n);
    this.mass = Float64Array.from(data.m, (m, i) => i < data.nb ? m : max(m, EAR.mass));
    this.lightness = this.mass.map(m => 1 / m);  // how readily a node lets itself be moved
    this.totalMass = this.mass.reduce((a, b) => a + b, 0);
    this.bodyMass = this.mass.subarray(0, data.nb).reduce((a, b) => a + b, 0);

    // tets: four node numbers each
    this.tets = Int32Array.from(data.tet);
    const count = this.tetCount = data.mat.length;
    this.isEar = Uint8Array.from(data.mat);  // 1: padding of an ear, 0: stuffing of the body
    this.volume = new Float64Array(count);
    this.shape = new Float64Array(9 * count);  // the shape it wants to have, as an inverse matrix; changes as clumps slide
    this.sewnShape = new Float64Array(9 * count);  // the shape it was sewn with
    this.sewnEdges = new Float64Array(9 * count);  // the same, not inverted
    this.fullness = new Float64Array(count).fill(1);  // volume now, 1 = as sewn
    this.packed = new Float64Array(count);  // volume it has given up for now: 0 or less
    this.shapeGive = new Float64Array(count);  // how soft it is against bending
    this.volumeGive = new Float64Array(count);  // ... and against squeezing
    this.restFullness = new Float64Array(count);  // the fullness at which bending and squeezing are in balance

    this.triangles = Int32Array.from(data.tri);  // the skin
    // where ears are sewn on: a node of the ear, the body nodes it hangs from, and each one's share
    this.stitches =
        data.att.map(([node, onto, shares]) => ({node, onto: Int32Array.from(onto), shares: Float64Array.from(shares)}));

    this.#findEdges(data);
    this.fit = new Float64Array(9 * n);  // helps to read a turn and stretch off a node's neighbours
    this.turns = new Float32Array(9 * n);  // how the surface round each node is turned and stretched now (for the picture)
    this.#prepareFit();
    this.seatedCenter = this.#centerOfMass(this.seated);
    this.bodyCenter = [0, 1, 2].map(k => {  // the same without the ears
      let sum = 0;
      for (let i = 0; i < this.bodyCount; i++) sum += this.mass[i] * this.seated[3 * i + k] / this.bodyMass;
      return sum;
    });

    // the toy as a whole, brought up to date by findPose and finishFrame
    this.center = [0, 0, 0];
    this.quaternion = [0, 0, 0, 1];
    this.rotation = null;  // the same as a matrix
    this.up = [0, 0, 1];  // where the top of its head points
    this.velocity = [0, 0, 0];
    this.spin = [0, 0, 0];

    this.broken = false;  // its numbers have blown up

    // what it feels
    this.floorGrip = .62;  // friction with the ground
    this.touching = 0;  // how many nodes rest on something
    this.standing = 0;  // how many of those have it below them: a wall or a trunk doesn't count
    this.touches = [0, 0, 0];  // how many touch the ground, a trunk, a limb
    this.gravity = [0, 0, -GRAVITY];  // which way it falls. Climbing changes that, see climb.js
    this.hit = 0;  // the hardest knock of the last frame
    this.bump = 0;  // the hardest knock from the other toy
    this.churn = 0;  // 0 ... 1: how much it is being kneaded
    this.lump = 0;  // how far out of shape it is

    // its muscles, set by brain.js: stretch along x, y, z, and for Pum a tail to swish and a head to turn and nod
    this.stretch = [1, 1, 1];
    this.long = 1;  // and once more along its nose: below 1 it bunches up, above 1 it makes itself long
    this.noseWay = [1, 0];  // where its nose points when it sits as sewn, seen from above
    this.tailBend = this.headTurn = this.headNod = 0;

    this.normals = new Float64Array(3 * n);
    this.ears = data.ears.map(ear => this.#makeEar(ear));
    this.earOf = Int8Array.from({length: n}, (_, i) => data.ears.findIndex(e => i >= e.start && i < e.start + e.n));
    this.#measureRest();
    this.#findMuscles(data.bend);
    this.#setSoftness();
    this.finishFrame();
    for (const ear of this.ears) {
      for (let i = 0; i < ear.count; i++) {  // how far each node of an ear stands off the skin
        const p = 3 * (ear.start + i), q = 3 * ear.nearest[i], X = this.seated, N = this.normals;
        ear.gap[i] = min(
            .003, (X[p] - X[q]) * N[q] + (X[p + 1] - X[q + 1]) * N[q + 1] + (X[p + 2] - X[q + 2]) * N[q + 2] - .001);
      }
    }
  }

  /** every pair of nodes that belongs together: for friction, for the threads and for the picture */
  #findEdges(data) {
    const n = this.nodeCount, unique = new Set();
    for (let t = 0; t < this.tetCount; t++) {
      for (let a = 0; a < 4; a++) {
        for (let b = a + 1; b < 4; b++) {
          const i = this.tets[4 * t + a], j = this.tets[4 * t + b];
          unique.add(min(i, j) * n + max(i, j));
        }
      }
    }
    const edges = this.edges = Int32Array.from([...unique].flatMap(k => [k / n | 0, k % n]));

    // threads: every edge of the skin, and the whole weave of the ears
    const weave = [];
    for (let e = 0; e < edges.length; e += 2) {
      if (edges[e] >= data.nb && edges[e + 1] >= data.nb) weave.push(edges[e], edges[e + 1]);
    }
    this.threads = Int32Array.from([...data.seam, ...weave]);
    this.threadLength = new Float64Array(this.threads.length / 2);

    const neighbours = Array.from({length: n}, () => []);
    for (let e = 0; e < edges.length; e += 2) {
      neighbours[edges[e]].push(edges[e + 1]);
      neighbours[edges[e + 1]].push(edges[e]);
    }
    for (const {node, onto} of this.stitches) {
      if (neighbours[node].length < 6) neighbours[node].push(...onto);
    }
    this.neighbours = neighbours.map(list => Int32Array.from(list));
  }

  #centerOfMass(x) {
    let a = 0, b = 0, c = 0;
    for (let i = 0; i < this.nodeCount; i++) {
      const m = this.mass[i];
      a += m * x[3 * i];
      b += m * x[3 * i + 1];
      c += m * x[3 * i + 2];
    }
    return [a / this.totalMass, b / this.totalMass, c / this.totalMass];
  }

  /** Half of a least-squares fit that never changes: how a node's neighbours lie round it at rest. See finishFrame. */
  #prepareFit() {
    const X = this.seated, B = new Float64Array(9);
    for (let i = 0; i < this.nodeCount; i++) {
      B.fill(0);
      let size = 0;
      for (const j of this.neighbours[i]) {
        const a = X[3 * j] - X[3 * i], b = X[3 * j + 1] - X[3 * i + 1], c = X[3 * j + 2] - X[3 * i + 2];
        B[0] += a * a;
        B[1] += a * b;
        B[2] += a * c;
        B[4] += b * b;
        B[5] += b * c;
        B[8] += c * c;
        size += a * a + b * b + c * c;
      }
      // a touch of "stay as you are", so that nodes with few or flat neighbours don't blow up
      B[0] += size * .004;
      B[4] += size * .004;
      B[8] += size * .004;
      B[3] = B[1];
      B[6] = B[2];
      B[7] = B[5];
      this.fit.set(inverse(B), 9 * i);
    }
  }

  #makeEar({start, n: count, root, tip}) {
    const X = this.seated, [from, to] = root;  // the two ends of the seam it is sewn on along
    const axis = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    const seamLength = hypot(...axis);
    const middle = from.map((a, i) => (a + to[i]) / 2);
    const rootSkin = [...Array(this.skinCount).keys()]
                         .map(i => [hypot(X[3 * i] - middle[0], X[3 * i + 1] - middle[1], X[3 * i + 2] - middle[2]), i])
                         .sort((a, b) => a[0] - b[0])
                         .slice(0, 26)
                         .map(a => a[1]);
    const toTip = tip.map((t, i) => t - middle[i]), length = hypot(...toTip);
    return {
      start, count,  // its nodes
      root: middle,
      axis: axis.map(a => a / seamLength),  // it swings about this
      rootSkin: Int32Array.from(rootSkin),  // the 26 skin nodes round its root: they carry it along
      quaternion: [0, 0, 0, 1], rotation: null, rootNow: null,  // how those are turned now, and where the root is
      angle: 0,  // set by brain.js: how far it wants to swing
      tone: .12,  // set by brain.js: how strongly it wants to
      nearest: new Int32Array(count),  // for every node the closest one of the skin ...
      gap: new Float64Array(count).fill(-1),  // ... and how much room to leave there
      along: Float64Array.from(  // 0 at the root, 1 at the tip
          {length: count},
          (_, i) => {
            const p = 3 * (start + i);
            return max(0, ((X[p] - middle[0]) * toTip[0] + (X[p + 1] - middle[1]) * toTip[1] +
                           (X[p + 2] - middle[2]) * toTip[2]) / (length * length));
          }),
    };
  }

  /** the volume and shape of every tet and the length of every thread, from the shape without gravity */
  #measureRest() {
    const X = this.weightless, D = new Float64Array(9);
    for (let t = 0; t < this.tetCount; t++) {
      const [a, b, c, d] = this.tets.subarray(4 * t, 4 * t + 4);
      for (let k = 0; k < 3; k++) {  // columns: the way from corner a to b, to c and to d
        D[3 * k] = X[3 * b + k] - X[3 * a + k];
        D[3 * k + 1] = X[3 * c + k] - X[3 * a + k];
        D[3 * k + 2] = X[3 * d + k] - X[3 * a + k];
      }
      this.volume[t] = max(1e-10, abs(determinant(D)) / 6);
      this.sewnShape.set(inverse(D), 9 * t);
      this.sewnEdges.set(D, 9 * t);
    }
    this.shape.set(this.sewnShape);
    for (let e = 0; e < this.threadLength.length; e++) {
      const i = 3 * this.threads[2 * e], j = 3 * this.threads[2 * e + 1];
      this.threadLength[e] = hypot(X[i] - X[j], X[i + 1] - X[j + 1], X[i + 2] - X[j + 2]);
    }
  }

  /** Pum only: how much each tet takes part when the tail swishes or the head turns. Both bend the sewn shape itself. */
  #findMuscles(bend) {
    this.tailShare = new Float64Array(this.tetCount);
    this.headShare = new Float64Array(this.tetCount);
    if (!bend) return;
    const [tailFrom, tailLength, headFrom, headLength] = bend;
    for (let t = 0; t < this.tetCount; t++) {
      if (this.isEar[t]) continue;
      let along = 0;  // x runs from tail to head
      for (let k = 0; k < 4; k++) along += this.weightless[3 * this.tets[4 * t + k]] / 4;
      this.tailShare[t] = max(0, min(1, (tailFrom - along) / tailLength));
      this.headShare[t] = max(0, min(1, (along - headFrom) / headLength));
    }
  }

  /** from "how firm" to the numbers the solver needs */
  #setSoftness() {
    for (let t = 0; t < this.tetCount; t++) {
      const ear = this.isEar[t] === 1;
      const firmness = ear ? EAR.pad : this.stuffing.stiff, bulk = ear ? .3 : this.stuffing.bulk;
      const againstBending = firmness / (2 * (1 + bulk));  // the two Lamé numbers of an elastic material
      const againstSqueezing = firmness * bulk / ((1 + bulk) * (1 - 2 * bulk));
      this.shapeGive[t] = 1 / (againstBending * this.volume[t]);
      this.volumeGive[t] = 1 / (againstSqueezing * this.volume[t]);
      this.restFullness[t] = 1 + againstBending / againstSqueezing;
    }
  }

  /** Puts it down, at rest and freshly fluffed, with its centre at `at`. tilt: a quaternion, instead of the yaw */
  put(at, yaw = 0, tilt = null) {
    const turn = tilt || [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)], X = this.seated, C = this.seatedCenter;
    for (let i = 0; i < this.nodeCount; i++) {
      const r = turnedBy(turn, [X[3 * i] - C[0], X[3 * i + 1] - C[1], X[3 * i + 2] - C[2]]);
      for (let k = 0; k < 3; k++) this.place[3 * i + k] = this.before[3 * i + k] = at[k] + r[k];
    }
    this.tailBend = this.headTurn = this.headNod = 0;
    this.speed.fill(0);
    this.packed.fill(0);
    this.shape.set(this.sewnShape);
    this.churn = 0;
    this.lump = 0;
    this.quaternion = turn.slice();
    this.finishFrame();
  }

  /** A shove: adds a velocity and a spin. pull: 0 pushes it evenly, more pulls it up by its back so that the bottom
      trails behind */
  push(velocity, spin, pull = 0) {
    const {place: x, speed: v, center: c} = this;
    for (let i = 0; i < 3 * this.nodeCount; i += 3) {
      const a = x[i] - c[0], b = x[i + 1] - c[1], d = x[i + 2] - c[2];
      const extra = velocity[2] * pull * max(-1, min(1, d / .07));
      v[i] += velocity[0] + spin[1] * d - spin[2] * b;
      v[i + 1] += velocity[1] + spin[2] * a - spin[0] * d;
      v[i + 2] += velocity[2] + extra + spin[0] * b - spin[1] * a;
    }
  }

  /* ==== one frame ==== */

  /** Moves all toys on by `seconds`, in small steps of about 1.4 ms, at most `most` of them. */
  static advance(toys, seconds, most) {
    const steps = min(most, max(1, Math.round(seconds * 720))), h = seconds / steps;
    for (const toy of toys) {
      toy.hitNow = toy.touchingNow = toy.standingNow = toy.bump = 0;
      toy.touchesNow = [0, 0, 0];
    }
    const pairs = [];
    for (let a = 0; a < toys.length; a++) {
      for (let b = a + 1; b < toys.length; b++) pairs.push(new Pair(toys[a], toys[b]));
    }
    for (let step = 0; step < steps; step++) {
      for (const toy of toys) {
        if (toy.broken) continue;
        toy.beforeStep(h);  // wind and water, see play.js
        toy.#begin(h);
      }
      for (const pair of pairs) pair.solve(h, step);
      for (const toy of toys) {
        if (toy.broken) continue;
        toy.#finish(h);
        if (step % 4 === 3) {
          toy.findPose();
          toy.#measureChurn(4 * h);
        }
      }
    }
    for (const toy of toys) toy.#settle(seconds);
  }

  /** first half of a small step: fall freely, then pull everything together */
  #begin(h) {
    const {place: x, before, speed: v} = this;
    const [fallX, fallY, fallZ] = this.gravity.map(g => g * h), slow = 1 - AIR_DRAG * h, ears = 3 * this.bodyCount;
    for (let i = 0; i < 3 * this.nodeCount; i += 3) {
      const share = i < ears ? 1 : .3;  // light ears hardly droop
      v[i] = v[i] * slow + fallX * share;
      v[i + 1] = v[i + 1] * slow + fallY * share;
      v[i + 2] = v[i + 2] * slow + fallZ * share;
      before[i] = x[i];
      before[i + 1] = x[i + 1];
      before[i + 2] = x[i + 2];
      x[i] += v[i] * h;
      x[i + 1] += v[i + 1] * h;
      x[i + 2] += v[i + 2] * h;
    }
    this.#pressStuffing(h);
    this.#pullThreads(h);
    this.#holdEars(h);
  }

  /** second half: stay out of the ground, then read the speed off how far everything moved */
  #finish(h) {
    this.#touchGround(h);
    const {place: x, before, speed: v} = this, perSecond = 1 / h;
    let fastest = 0;
    for (let i = 0; i < 3 * this.nodeCount; i++) {
      v[i] = (x[i] - before[i]) * perSecond;
      fastest = max(fastest, abs(v[i]));
    }
    // No plush flies at 60 m/s: something went wrong. Slow it down, or give up on it (play.js then mends it).
    // Written as "not less than" because that also catches "not a number".
    if (!(fastest < 60)) {
      if (!(fastest < 1e6)) {
        this.broken = true;
        return;
      }
      const slow = 30 / fastest;
      for (let i = 0; i < 3 * this.nodeCount; i++) v[i] *= slow;
    }
    this.#rubStuffing(h);
  }

  /** The heart of it: every tet looks at how it is bent and squeezed and moves its four corners back.

      For one tet, F is the 3x3 matrix that turns its rest shape into its present shape ("deformation gradient"). Two
      rules pull on the corners, a stable "neo-Hookean" pair (Macklin and Müller, 2021):
        bending   the size of F wants to be small
        volume    the determinant of F, which is the volume compared with rest, wants to be `restFullness`
      The two are solved together, which takes a 2x2 system per tet. This runs about 60,000 times a frame, so it is
      written out number by number: F is f0 ... f8, row after row. */
  #pressStuffing(h) {
    const {tets, isEar, shape: Q, place: x, lightness: w, shapeGive, volumeGive, restFullness, packed, fullness} = this;
    const {tailShare, headShare, tailBend, headTurn, headNod} = this;
    const {deep, sink, dead, slide, give, hold, flow} = this.stuffing;
    this.stepCount = (this.stepCount | 0) + 1;
    const slides = this.stepCount % SLIDE_EVERY === 0;
    const canBend = hold * (1 - flow * this.churn);  // past this the clumps slide
    const slideShare = 1 - exp(-h * SLIDE_EVERY * slide), giveShare = 1 - exp(-h * SLIDE_EVERY * give);
    const perStep2 = 1 / (h * h);
    // stretching muscles make every tet want to be that much longer
    const [noseX, noseY] = this.noseWay, along = 1 / this.long - 1;
    const thinX = 1 / this.stretch[0] + along * noseX * noseX, thinY = 1 / this.stretch[1] + along * noseY * noseY;
    const thinXY = along * noseX * noseY, thinZ = 1 / this.stretch[2];

    for (let t = 0, q = 0, e = 0; t < this.tetCount; t++, q += 9, e += 4) {
      const a = 3 * tets[e], b = 3 * tets[e + 1], c = 3 * tets[e + 2], d = 3 * tets[e + 3];
      const body = isEar[t] === 0;

      // the shape it wants, with the muscles in it: stretched, tail swished, head turned and nodding
      const sx = body ? thinX : 1, sy = body ? thinY : 1, sz = body ? thinZ : 1, sxy = body ? thinXY : 0;
      const sideways = tailShare[t] * tailBend + headShare[t] * headTurn, upwards = headShare[t] * headNod;
      const q1 = Q[q] * sxy + Q[q + 1] * sy, q2 = Q[q + 2] * sz;
      const q4 = Q[q + 3] * sxy + Q[q + 4] * sy, q5 = Q[q + 5] * sz;
      const q7 = Q[q + 6] * sxy + Q[q + 7] * sy, q8 = Q[q + 8] * sz;
      const q0 = Q[q] * sx + Q[q + 1] * sxy - sideways * q1 - upwards * q2;
      const q3 = Q[q + 3] * sx + Q[q + 4] * sxy - sideways * q4 - upwards * q5;
      const q6 = Q[q + 6] * sx + Q[q + 7] * sxy - sideways * q7 - upwards * q8;

      // F = (the ways from corner a to b, c and d) times that
      const ax = x[a], ay = x[a + 1], az = x[a + 2];
      const bx = x[b] - ax, by = x[b + 1] - ay, bz = x[b + 2] - az;
      const cx = x[c] - ax, cy = x[c + 1] - ay, cz = x[c + 2] - az;
      const dx = x[d] - ax, dy = x[d + 1] - ay, dz = x[d + 2] - az;
      const f0 = bx * q0 + cx * q3 + dx * q6, f1 = bx * q1 + cx * q4 + dx * q7, f2 = bx * q2 + cx * q5 + dx * q8;
      const f3 = by * q0 + cy * q3 + dy * q6, f4 = by * q1 + cy * q4 + dy * q7, f5 = by * q2 + cy * q5 + dy * q8;
      const f6 = bz * q0 + cz * q3 + dz * q6, f7 = bz * q1 + cz * q4 + dz * q7, f8 = bz * q2 + cz * q5 + dz * q8;
      // its cofactors: how the volume changes with each number of F
      const k0 = f4 * f8 - f5 * f7, k1 = f5 * f6 - f3 * f8, k2 = f3 * f7 - f4 * f6;
      const k3 = f2 * f7 - f1 * f8, k4 = f0 * f8 - f2 * f6, k5 = f1 * f6 - f0 * f7;
      const k6 = f1 * f5 - f2 * f4, k7 = f2 * f3 - f0 * f5, k8 = f0 * f4 - f1 * f3;
      const full = f0 * k0 + f1 * k1 + f2 * k2;  // volume, 1 = as sewn
      const size = sqrt(f0 * f0 + f1 * f1 + f2 * f2 + f3 * f3 + f4 * f4 + f5 * f5 + f6 * f6 + f7 * f7 + f8 * f8) + 1e-12;

      // on its way out again it pushes much more weakly: that is what makes a landing a "flop" and not a bounce
      const swelling = body ? (full - fullness[t]) / h - .3 : 0;
      const weaker = swelling > 0 ? 1 + dead * min(1, swelling * .4) : 1;
      fullness[t] = full;

      if (slides && body) {
        const wanted = max(-deep, sink * (full - 1));  // squeezed stuffing gives up some of its volume
        if (wanted < packed[t]) packed[t] += (wanted - packed[t]) * giveShare;
      }
      if (slides && body && full > .08) {
        // Clumps sliding past each other: the shape it has now becomes, bit by bit, the shape it wants to have.
        // e0 ... e8 is how much it is bent, whatever its volume (the "deviatoric strain", a symmetric matrix).
        const even = Math.cbrt(1 / (full * full));
        let e0 = .5 * (f0 * f0 + f3 * f3 + f6 * f6) * even;
        let e4 = .5 * (f1 * f1 + f4 * f4 + f7 * f7) * even;
        let e8 = .5 * (f2 * f2 + f5 * f5 + f8 * f8) * even;
        const e1 = .5 * (f0 * f1 + f3 * f4 + f6 * f7) * even;
        const e2 = .5 * (f0 * f2 + f3 * f5 + f6 * f8) * even;
        const e5 = .5 * (f1 * f2 + f4 * f5 + f7 * f8) * even;
        const mean = (e0 + e4 + e8) / 3;
        e0 -= mean;
        e4 -= mean;
        e8 -= mean;
        const bent = sqrt(e0 * e0 + e4 * e4 + e8 * e8 + 2 * (e1 * e1 + e2 * e2 + e5 * e5));
        if (bent > canBend) {
          const part = min((bent - canBend) / bent * slideShare, .3 / bent);
          const m0 = 1 - part * e0, m4 = 1 - part * e4, m8 = 1 - part * e8;
          const m1 = -part * e1, m2 = -part * e2, m5 = -part * e5;
          const keepVolume =
              1 / Math.cbrt(m0 * (m4 * m8 - m5 * m5) - m1 * (m1 * m8 - m5 * m2) + m2 * (m1 * m5 - m4 * m2));
          for (let row = q; row < q + 9; row += 3) {
            const u = Q[row], v = Q[row + 1], z = Q[row + 2];
            Q[row] = (u * m0 + v * m1 + z * m2) * keepVolume;
            Q[row + 1] = (u * m1 + v * m4 + z * m5) * keepVolume;
            Q[row + 2] = (u * m2 + v * m5 + z * m8) * keepVolume;
          }
        }
      }

      // Which way to move each corner. "bend…": what changes the size of F most, "vol…": what changes the volume most.
      const inv = 1 / size;
      const bendBx = (f0 * q0 + f1 * q1 + f2 * q2) * inv, volBx = k0 * q0 + k1 * q1 + k2 * q2;
      const bendBy = (f3 * q0 + f4 * q1 + f5 * q2) * inv, volBy = k3 * q0 + k4 * q1 + k5 * q2;
      const bendBz = (f6 * q0 + f7 * q1 + f8 * q2) * inv, volBz = k6 * q0 + k7 * q1 + k8 * q2;
      const bendCx = (f0 * q3 + f1 * q4 + f2 * q5) * inv, volCx = k0 * q3 + k1 * q4 + k2 * q5;
      const bendCy = (f3 * q3 + f4 * q4 + f5 * q5) * inv, volCy = k3 * q3 + k4 * q4 + k5 * q5;
      const bendCz = (f6 * q3 + f7 * q4 + f8 * q5) * inv, volCz = k6 * q3 + k7 * q4 + k8 * q5;
      const bendDx = (f0 * q6 + f1 * q7 + f2 * q8) * inv, volDx = k0 * q6 + k1 * q7 + k2 * q8;
      const bendDy = (f3 * q6 + f4 * q7 + f5 * q8) * inv, volDy = k3 * q6 + k4 * q7 + k5 * q8;
      const bendDz = (f6 * q6 + f7 * q7 + f8 * q8) * inv, volDz = k6 * q6 + k7 * q7 + k8 * q8;
      // corner a goes the other way, so that the tet as a whole stays where it is
      const bendAx = -bendBx - bendCx - bendDx, volAx = -volBx - volCx - volDx;
      const bendAy = -bendBy - bendCy - bendDy, volAy = -volBy - volCy - volDy;
      const bendAz = -bendBz - bendCz - bendDz, volAz = -volBz - volCz - volDz;

      // how far: two equations with two unknowns
      const wa = w[tets[e]], wb = w[tets[e + 1]], wc = w[tets[e + 2]], wd = w[tets[e + 3]];
      const crushed = full < .2 ? 1 + 60 * min(.4, .2 - full) : 1;  // pressed flat: volume wins, so it always springs back
      const m11 = wa * (bendAx * bendAx + bendAy * bendAy + bendAz * bendAz) +
          wb * (bendBx * bendBx + bendBy * bendBy + bendBz * bendBz) +
          wc * (bendCx * bendCx + bendCy * bendCy + bendCz * bendCz) +
          wd * (bendDx * bendDx + bendDy * bendDy + bendDz * bendDz) + shapeGive[t] * crushed * weaker * perStep2;
      const m22 = wa * (volAx * volAx + volAy * volAy + volAz * volAz) +
          wb * (volBx * volBx + volBy * volBy + volBz * volBz) + wc * (volCx * volCx + volCy * volCy + volCz * volCz) +
          wd * (volDx * volDx + volDy * volDy + volDz * volDz) + volumeGive[t] * weaker * perStep2;
      const m12 = wa * (bendAx * volAx + bendAy * volAy + bendAz * volAz) +
          wb * (bendBx * volBx + bendBy * volBy + bendBz * volBz) +
          wc * (bendCx * volCx + bendCy * volCy + bendCz * volCz) +
          wd * (bendDx * volDx + bendDy * volDy + bendDz * volDz);
      const tooFull = full - restFullness[t] - packed[t];
      const solve = 1 / (m11 * m22 - m12 * m12);
      const moveBend = (-size * m22 + tooFull * m12) * solve, moveVol = (-tooFull * m11 + size * m12) * solve;

      x[a] += wa * (moveBend * bendAx + moveVol * volAx);
      x[a + 1] += wa * (moveBend * bendAy + moveVol * volAy);
      x[a + 2] += wa * (moveBend * bendAz + moveVol * volAz);
      x[b] += wb * (moveBend * bendBx + moveVol * volBx);
      x[b + 1] += wb * (moveBend * bendBy + moveVol * volBy);
      x[b + 2] += wb * (moveBend * bendBz + moveVol * volBz);
      x[c] += wc * (moveBend * bendCx + moveVol * volCx);
      x[c + 1] += wc * (moveBend * bendCy + moveVol * volCy);
      x[c + 2] += wc * (moveBend * bendCz + moveVol * volCz);
      x[d] += wd * (moveBend * bendDx + moveVol * volDx);
      x[d + 1] += wd * (moveBend * bendDy + moveVol * volDy);
      x[d + 2] += wd * (moveBend * bendDz + moveVol * volDz);
    }
  }

  /** threads pull back when they are stretched, and ears stay sewn on */
  #pullThreads(h) {
    const {threads, threadLength, place: x, before, lightness: w} = this, {snap} = this.stuffing;
    const give = 1 / (130 * h * h);  // cloth stretches a little; 130 N/m
    const longer = max(1.03, 1.03 * max(...this.stretch) * max(1, this.long));  // room for the muscles
    for (let e = 0, s = 0; e < threadLength.length; e++, s += 2) {
      const i = 3 * threads[s], j = 3 * threads[s + 1];
      const a = x[j] - x[i], b = x[j + 1] - x[i + 1], c = x[j + 2] - x[i + 2];
      const length = sqrt(a * a + b * b + c * c), over = length - threadLength[e] * longer;
      if (over <= 0) continue;  // slack
      const wi = w[threads[s]], wj = w[threads[s + 1]];
      // old cloth gives little back as it draws in again
      const u = before[j] - before[i], v = before[j + 1] - before[i + 1], z = before[j + 2] - before[i + 2];
      const drawingIn = (sqrt(u * u + v * v + z * z) - length) / (length * h);
      const pull = over / ((wi + wj + (over > .10 * threadLength[e] ? give * .12 : give)) * length) *
          (drawingIn > 0 ? 1 - (1 - snap) * min(1, drawingIn * .7) : 1);
      x[i] += wi * pull * a;
      x[i + 1] += wi * pull * b;
      x[i + 2] += wi * pull * c;
      x[j] -= wj * pull * a;
      x[j + 1] -= wj * pull * b;
      x[j + 2] -= wj * pull * c;
    }

    for (const {node, onto, shares} of this.stitches) {
      const i = 3 * node;
      let a = 0, b = 0, c = 0, weight = w[node];  // the point on the body it is sewn to
      for (let k = 0; k < onto.length; k++) {
        const j = 3 * onto[k], share = shares[k];
        a += share * x[j];
        b += share * x[j + 1];
        c += share * x[j + 2];
        weight += share * share * w[onto[k]];
      }
      a = (x[i] - a) / weight;
      b = (x[i + 1] - b) / weight;
      c = (x[i + 2] - c) / weight;
      x[i] -= w[node] * a;
      x[i + 1] -= w[node] * b;
      x[i + 2] -= w[node] * c;
      for (let k = 0; k < onto.length; k++) {
        const j = 3 * onto[k], share = shares[k] * w[onto[k]];
        x[j] += share * a;
        x[j + 1] += share * b;
        x[j + 2] += share * c;
      }
    }
  }

  /** ear muscles steer towards a pose, and ears stay outside the head */
  #holdEars(h) {
    const {place: x, lightness: w, seated: X, normals: N} = this;
    for (const ear of this.ears) {
      const {axis, root, rootNow, rotation: R} = ear, give = 1 / (ear.tone * h * h);
      for (let i = 0; i < ear.count; i++) {
        const along = ear.along[i], node = ear.start + i, p = 3 * node;
        if (along > .18) {
          // where it would be with the ear swung by `angle` about its seam, bending more towards the tip
          const a = X[p] - root[0], b = X[p + 1] - root[1], d = X[p + 2] - root[2];
          const angle = ear.angle * min(1, along * 1.3), C = Math.cos(angle), S = Math.sin(angle);
          const k = (axis[0] * a + axis[1] * b + axis[2] * d) * (1 - C);
          const u = a * C + (axis[1] * d - axis[2] * b) * S + axis[0] * k;
          const v = b * C + (axis[2] * a - axis[0] * d) * S + axis[1] * k;
          const z = d * C + (axis[0] * b - axis[1] * a) * S + axis[2] * k;
          const share = w[node] / (w[node] + give);
          x[p] += (rootNow[0] + R[0] * u + R[1] * v + R[2] * z - x[p]) * share;
          x[p + 1] += (rootNow[1] + R[3] * u + R[4] * v + R[5] * z - x[p + 1]) * share;
          x[p + 2] += (rootNow[2] + R[6] * u + R[7] * v + R[8] * z - x[p + 2]) * share;
        }
        if (along > .3) {
          const skin = ear.nearest[i], q = 3 * skin;
          const inside = (x[p] - x[q]) * N[q] + (x[p + 1] - x[q + 1]) * N[q + 1] + (x[p + 2] - x[q + 2]) * N[q + 2] -
              ear.gap[i];
          if (inside < 0 && inside > -.03) {
            const out = -inside / (w[node] + w[skin]);
            for (let k = 0; k < 3; k++) {
              x[p + k] += N[q + k] * out * w[node];
              x[q + k] -= N[q + k] * out * w[skin];
            }
          }
        }
      }
    }
  }

  /** push nodes out of the ground (see Ground in play.js), with friction */
  #touchGround(h) {
    const {place: x, before, mass, ground} = this, perSecond = 1 / h, grip = this.floorGrip;
    const touches = [0, 0, 0];
    let knock = 0, touching = 0, standing = 0;
    for (let i = 0; i < this.nodeCount; i++) {
      if (i >= this.skinCount && i < this.bodyCount) continue;  // the inside can't touch anything
      const j = 3 * i;
      if (!ground.hit(x[j], x[j + 1], x[j + 2])) continue;
      const {nx, ny, nz, depth} = ground;
      touching++;
      touches[ground.what]++;
      if (nz > .5) standing++;
      if (depth > .016) {  // buried: lift it out bit by bit, moving `before` along so that it gains no speed
        const lift = .004;
        x[j] += nx * lift;
        x[j + 1] += ny * lift;
        x[j + 2] += nz * lift;
        before[j] += nx * lift;
        before[j + 1] += ny * lift;
        before[j + 2] += nz * lift;
        continue;
      }
      x[j] += nx * depth;
      x[j + 1] += ny * depth;
      x[j + 2] += nz * depth;
      knock += depth * mass[i] * perSecond;
      // friction: take back what it slid along the ground, all of it if it slid only a little
      let a = x[j] - before[j], b = x[j + 1] - before[j + 1], c = x[j + 2] - before[j + 2];
      const away = a * nx + b * ny + c * nz;
      a -= away * nx;
      b -= away * ny;
      c -= away * nz;
      const slid = sqrt(a * a + b * b + c * c);
      if (slid < 1e-12) continue;
      const hold = slid < grip * depth * 1.25 ? 1 : min(1, grip * depth / slid);
      x[j] -= a * hold;
      x[j + 1] -= b * hold;
      x[j + 2] -= c * hold;
    }
    this.hitNow = max(this.hitNow, knock);
    this.touchingNow = max(this.touchingNow, touching);
    this.standingNow = max(this.standingNow, standing);
    for (let what = 0; what < 3; what++) this.touchesNow[what] = max(this.touchesNow[what], touches[what]);
  }

  /** Stuffing rubs on stuffing: this slows only motion along each edge, so spinning and flying stay untouched. */
  #rubStuffing(h) {
    const {edges, place: x, speed: v, lightness: w} = this, {rub, stir} = this.stuffing;
    const slow = 1 - exp(-h * (rub + stir * this.churn));
    for (let e = 0; e < edges.length; e += 2) {
      const i = edges[e], j = edges[e + 1], a = 3 * i, b = 3 * j;
      const dx = x[b] - x[a], dy = x[b + 1] - x[a + 1], dz = x[b + 2] - x[a + 2];
      const apart = (v[b] - v[a]) * dx + (v[b + 1] - v[a + 1]) * dy + (v[b + 2] - v[a + 2]) * dz;
      const share = apart / (dx * dx + dy * dy + dz * dz + 1e-9) * slow / (w[i] + w[j]);
      const si = share * w[i], sj = share * w[j];
      v[a] += si * dx;
      v[a + 1] += si * dy;
      v[a + 2] += si * dz;
      v[b] -= sj * dx;
      v[b + 1] -= sj * dy;
      v[b + 2] -= sj * dz;
    }
    // the air makes ears move along with the skin next to them
    const along = 1 - exp(-h * EAR.air);
    for (const ear of this.ears) {
      for (let i = 0; i < ear.count; i++) {
        const p = 3 * (ear.start + i), q = 3 * ear.nearest[i];
        v[p] += (v[q] - v[p]) * along;
        v[p + 1] += (v[q + 1] - v[p + 1]) * along;
        v[p + 2] += (v[q + 2] - v[p + 2]) * along;
      }
    }
  }

  /* ---- things done less often than every small step ---- */

  /** where its centre is and which way round it is, also for each ear */
  findPose() {
    const {place: x, seated: X, mass, bodyCount, bodyMass, center, bodyCenter: C} = this;
    let a = 0, b = 0, c = 0;
    for (let i = 0; i < bodyCount; i++) {
      a += mass[i] * x[3 * i];
      b += mass[i] * x[3 * i + 1];
      c += mass[i] * x[3 * i + 2];
    }
    center[0] = a / bodyMass;
    center[1] = b / bodyMass;
    center[2] = c / bodyMass;

    const A = [0, 0, 0, 0, 0, 0, 0, 0, 0];  // now against rest, added up over all nodes
    for (let i = 0; i < bodyCount; i++) {
      const m = mass[i];
      const u = (X[3 * i] - C[0]) * m, v = (X[3 * i + 1] - C[1]) * m, w = (X[3 * i + 2] - C[2]) * m;
      const p = x[3 * i] - center[0], q = x[3 * i + 1] - center[1], r = x[3 * i + 2] - center[2];
      A[0] += p * u;
      A[1] += p * v;
      A[2] += p * w;
      A[3] += q * u;
      A[4] += q * v;
      A[5] += q * w;
      A[6] += r * u;
      A[7] += r * v;
      A[8] += r * w;
    }
    this.quaternion = refineTurn(A, this.quaternion, 10);
    this.rotation = matrixOf(this.quaternion);

    for (const ear of this.ears) {  // the same for the patch of skin each ear grows from
      const B = [0, 0, 0, 0, 0, 0, 0, 0, 0], now = [0, 0, 0], rest = [0, 0, 0], count = ear.rootSkin.length;
      for (const i of ear.rootSkin) {
        for (let k = 0; k < 3; k++) {
          now[k] += x[3 * i + k] / count;
          rest[k] += X[3 * i + k] / count;
        }
      }
      for (const i of ear.rootSkin) {
        for (let r = 0; r < 3; r++) {
          for (let s = 0; s < 3; s++) B[3 * r + s] += (x[3 * i + r] - now[r]) * (X[3 * i + s] - rest[s]);
        }
      }
      ear.quaternion = refineTurn(B, ear.rotation ? ear.quaternion : this.quaternion, 8);
      const R = ear.rotation = matrixOf(ear.quaternion);
      const d = [ear.root[0] - rest[0], ear.root[1] - rest[1], ear.root[2] - rest[2]];
      ear.rootNow = [0, 1, 2].map(r => now[r] + R[3 * r] * d[0] + R[3 * r + 1] * d[1] + R[3 * r + 2] * d[2]);
    }
  }

  /** how fast it is being kneaded, apart from flying and spinning. Also slows its rocking once it lies on something */
  #measureChurn(seconds) {
    const {place: x, speed: v, mass, bodyCount, bodyMass, center} = this;
    const {velocity: [a, b, c], spin: [sx, sy, sz]} = this.#motion();
    let sum = 0;
    for (let i = 0, j = 0; i < bodyCount; i++, j += 3) {
      const p = x[j] - center[0], q = x[j + 1] - center[1], r = x[j + 2] - center[2];
      sum += mass[i] *
          ((v[j] - a - sy * r + sz * q) ** 2 + (v[j + 1] - b - sz * p + sx * r) ** 2 +
           (v[j + 2] - c - sx * q + sy * p) ** 2);
    }
    if (this.touchingNow) {
      const slow = 1 - exp(-seconds * this.stuffing.roll);
      for (let i = 0, j = 0; i < this.nodeCount; i++, j += 3) {
        const p = x[j] - center[0], q = x[j + 1] - center[1], r = x[j + 2] - center[2];
        v[j] -= (sy * r - sz * q) * slow;
        v[j + 1] -= (sz * p - sx * r) * slow;
        v[j + 2] -= (sx * q - sy * p) * slow;
      }
    }
    this.churn = max(this.churn * exp(-seconds * 7), min(1, max(0, sqrt(sum / bodyMass) - .05) * 3));
  }

  /** speed and spin of the body as a whole */
  #motion() {
    const {place: x, speed: v, mass, bodyCount, bodyMass, center} = this;
    let vx = 0, vy = 0, vz = 0, lx = 0, ly = 0, lz = 0, inertia = 0;
    for (let i = 0, j = 0; i < bodyCount; i++, j += 3) {
      vx += mass[i] * v[j];
      vy += mass[i] * v[j + 1];
      vz += mass[i] * v[j + 2];
    }
    vx /= bodyMass;
    vy /= bodyMass;
    vz /= bodyMass;
    for (let i = 0, j = 0; i < bodyCount; i++, j += 3) {
      const m = mass[i], a = x[j] - center[0], b = x[j + 1] - center[1], c = x[j + 2] - center[2];
      const p = v[j] - vx, q = v[j + 1] - vy, r = v[j + 2] - vz;
      lx += m * (b * r - c * q);
      ly += m * (c * p - a * r);
      lz += m * (a * q - b * p);
      inertia += m * (a * a + b * b + c * c) * 2 / 3;
    }
    return {velocity: [vx, vy, vz], spin: [lx / inertia, ly / inertia, lz / inertia]};
  }

  /** the end of a frame: slow changes of the stuffing, and everything others want to know */
  #settle(seconds) {
    this.hit = this.hitNow;
    this.touching = this.touchingNow;
    this.standing = this.standingNow;
    this.touches = this.touchesNow;
    const {fullness, packed} = this, {deep, sink} = this.stuffing;
    for (let t = 0; t < this.tetCount; t++) {
      const full = max(.05, min(1.6, fullness[t])), wanted = max(-deep, sink * (full - 1));
      // squeezed for long, the stuffing moves out of the way and leaves a dent
      const dent = full < .8 && !this.isEar[t] ? max(-.40, wanted + .95 * (full - .8)) : wanted;
      if (dent < packed[t]) {
        packed[t] += (dent - packed[t]) * (1 - exp(-seconds * 5));
      } else if (wanted > packed[t]) {  // it takes a moment to fluff back out
        packed[t] += (wanted - packed[t]) * (1 - exp(-seconds * max(packed[t] < -.2 ? 1.1 : .6, this.heal * 2.5)));
      }
    }
    this.#fluffUp(seconds);
    this.finishFrame();
  }

  /** the stuffing remembers the shape it was sewn in, and there is a limit to how far it can be kneaded */
  #fluffUp(seconds) {
    const {shape: Q, sewnShape, sewnEdges: D, isEar, volume} = this;
    const share = 1 - exp(-seconds * this.heal), most = this.stuffing.far;
    let sum = 0, total = 0;
    for (let t = 0, q = 0; t < this.tetCount; t++, q += 9) {
      if (isEar[t]) continue;
      let off = 0;  // how far its shape is from the sewn one
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
          const difference = D[q + 3 * r] * Q[q + c] + D[q + 3 * r + 1] * Q[q + 3 + c] +
              D[q + 3 * r + 2] * Q[q + 6 + c] - (r === c ? 1 : 0);
          off += difference * difference;
        }
      }
      total += volume[t];
      if (off < 1e-10) continue;
      off = sqrt(off);
      sum += off * volume[t];
      const back = max(share, 1 - most / off);
      for (let i = q; i < q + 9; i++) Q[i] += (sewnShape[i] - Q[i]) * back;
      const keepVolume = Math.cbrt(determinant(sewnShape, q) / determinant(Q, q));
      if (keepVolume > .5 && keepVolume < 2) {
        for (let i = q; i < q + 9; i++) Q[i] *= keepVolume;
      } else {
        for (let i = q; i < q + 9; i++) Q[i] = sewnShape[i];
      }
    }
    this.lump = sum / total;
  }

  /** which way the skin faces at every skin node */
  findNormals() {
    const {place: x, normals: N, triangles} = this;
    N.fill(0);
    for (let t = 0; t < triangles.length; t += 3) {
      if (triangles[t] >= this.bodyCount) continue;
      const a = 3 * triangles[t], b = 3 * triangles[t + 1], c = 3 * triangles[t + 2];
      const ux = x[b] - x[a], uy = x[b + 1] - x[a + 1], uz = x[b + 2] - x[a + 2];
      const vx = x[c] - x[a], vy = x[c + 1] - x[a + 1], vz = x[c + 2] - x[a + 2];
      const p = uy * vz - uz * vy, q = uz * vx - ux * vz, r = ux * vy - uy * vx;
      for (const i of [a, b, c]) {
        N[i] += p;
        N[i + 1] += q;
        N[i + 2] += r;
      }
    }
    for (let i = 0; i < 3 * this.skinCount; i += 3) {
      const l = sqrt(N[i] ** 2 + N[i + 1] ** 2 + N[i + 2] ** 2) || 1;
      N[i] /= l;
      N[i + 1] /= l;
      N[i + 2] /= l;
    }
  }

  /** what the picture and the moods need once a frame */
  finishFrame() {
    this.findPose();
    this.findNormals();
    const {place: x, seated: X, skinCount, bodyCount, fit: B, turns: A} = this;
    for (const ear of this.ears) {
      for (let i = 0; i < ear.count; i++) {
        const p = 3 * (ear.start + i);
        let best = 9;
        ear.nearest[i] = 0;
        for (let j = 0; j < skinCount; j++) {
          const q = 3 * j, d = (x[p] - x[q]) ** 2 + (x[p + 1] - x[q + 1]) ** 2 + (x[p + 2] - x[q + 2]) ** 2;
          if (d < best) {
            best = d;
            ear.nearest[i] = j;
          }
        }
      }
    }
    Object.assign(this, this.#motion());
    const R = this.rotation;
    this.up = [R[2], R[5], R[8]];

    // How the toy is turned and stretched round every node: the matrix that best takes its neighbours from where they
    // sit at rest to where they are now. The picture bends the fluffy surface with these.
    for (let i = 0; i < this.nodeCount; i++) {
      const list = this.neighbours[i], j = 3 * i, b = 9 * i;
      let a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0, a7 = 0, a8 = 0, size = 0;
      for (let n = 0; n < list.length; n++) {
        const k = 3 * list[n];
        const u = X[k] - X[j], v = X[k + 1] - X[j + 1], w = X[k + 2] - X[j + 2];
        const p = x[k] - x[j], q = x[k + 1] - x[j + 1], r = x[k + 2] - x[j + 2];
        a0 += p * u;
        a1 += p * v;
        a2 += p * w;
        a3 += q * u;
        a4 += q * v;
        a5 += q * w;
        a6 += r * u;
        a7 += r * v;
        a8 += r * w;
        size += u * u + v * v + w * w;
      }
      size *= .004;  // the same touch of "just turn with the rest" as in #prepareFit
      const T = i >= bodyCount ? this.ears[this.earOf[i]].rotation : R;
      a0 += size * T[0];
      a1 += size * T[1];
      a2 += size * T[2];
      a3 += size * T[3];
      a4 += size * T[4];
      a5 += size * T[5];
      a6 += size * T[6];
      a7 += size * T[7];
      a8 += size * T[8];
      A[b] = a0 * B[b] + a1 * B[b + 3] + a2 * B[b + 6];
      A[b + 1] = a0 * B[b + 1] + a1 * B[b + 4] + a2 * B[b + 7];
      A[b + 2] = a0 * B[b + 2] + a1 * B[b + 5] + a2 * B[b + 8];
      A[b + 3] = a3 * B[b] + a4 * B[b + 3] + a5 * B[b + 6];
      A[b + 4] = a3 * B[b + 1] + a4 * B[b + 4] + a5 * B[b + 7];
      A[b + 5] = a3 * B[b + 2] + a4 * B[b + 5] + a5 * B[b + 8];
      A[b + 6] = a6 * B[b] + a7 * B[b + 3] + a8 * B[b + 6];
      A[b + 7] = a6 * B[b + 1] + a7 * B[b + 4] + a8 * B[b + 7];
      A[b + 8] = a6 * B[b + 2] + a7 * B[b + 5] + a8 * B[b + 8];
    }
  }
}

/* ==== two toys leaning on, landing on or rolling over each other ====

   Every skin node of one is kept outside the skin of the other.

   Careful when changing this part: the fastest stage of Apple's JavaScript engine once compiled a simpler version of it
   wrongly, and a point came out as "not a number", which takes both toys with it. That is why it goes in short
   functions over flat lists of numbers, and why nothing doubtful is ever written. */

/** nodes of one toy, each with the three nodes of the other's skin that it faces and their shares */
class ContactList {
  constructor() {
    this.count = 0;
    this.nodes = new Int32Array(4 * 900);
    this.shares = new Float64Array(3 * 900);
  }

  add(node, a, b, c, shareA, shareB, shareC) {
    const n = this.count;
    if (n >= 900) return;
    this.nodes[4 * n] = node;
    this.nodes[4 * n + 1] = a;
    this.nodes[4 * n + 2] = b;
    this.nodes[4 * n + 3] = c;
    this.shares[3 * n] = shareA;
    this.shares[3 * n + 1] = shareB;
    this.shares[3 * n + 2] = shareC;
    this.count = n + 1;
  }
}

class Pair {
  constructor(a, b) {
    this.a = a;
    this.b = b;
    this.ofA = new ContactList;  // nodes of a against the skin of b
    this.ofB = new ContactList;
    this.close = false;
  }

  solve(h, step) {
    const {a, b, ofA, ofB} = this;
    if (a.broken || b.broken) return;
    if (step % 4 === 0) {  // who faces whom changes slowly, so look only every fourth step
      ofA.count = ofB.count = 0;
      this.close = hypot(a.center[0] - b.center[0], a.center[1] - b.center[1], a.center[2] - b.center[2]) < .46;
      if (this.close) {
        const boxA = Pair.box(a), boxB = Pair.box(b);
        if ([0, 1, 2].every(k => boxA[0][k] < boxB[1][k] + .03 && boxB[0][k] < boxA[1][k] + .03)) {
          a.findNormals();
          b.findNormals();
          Pair.findContacts(a, b, boxB, ofA);
          Pair.findContacts(b, a, boxA, ofB);
        }
      }
    }
    if (ofA.count) Pair.pushApart(a, b, ofA, h);
    if (ofB.count) Pair.pushApart(b, a, ofB, h);

    if (this.close) {  // wedged right into each other: ease them apart
      const way = [0, 1, 2].map(k => a.center[k] - b.center[k]), distance = hypot(...way);
      if (distance < .075) {
        const out = distance > 1e-4 ? way.map(v => v / distance) : [0, 0, 1], far = (.075 - distance) * .05;
        for (const [toy, by] of [[a, far], [b, -far]]) {
          for (let i = 0; i < toy.nodeCount; i++) {
            for (let k = 0; k < 3; k++) toy.place[3 * i + k] += out[k] * by;
          }
        }
      }
    }
  }

  /** the lowest and highest x, y and z of its skin and ears */
  static box(toy) {
    const x = toy.place, low = [1e9, 1e9, 1e9], high = [-1e9, -1e9, -1e9];
    for (let i = 0; i < toy.nodeCount; i++) {
      if (i >= toy.skinCount && i < toy.bodyCount) continue;
      for (let k = 0; k < 3; k++) {
        const v = x[3 * i + k];
        if (v < low[k]) low[k] = v;
        if (v > high[k]) high[k] = v;
      }
    }
    return [low, high];
  }

  /** which patch of B's skin does each nearby node of A face? */
  static findContacts(A, B, [low, high], list) {
    list.count = 0;
    const x = A.place, y = B.place, margin = .03;
    // nodes of A inside B's box, and the box round those
    const nearby = [], from = [1e9, 1e9, 1e9], to = [-1e9, -1e9, -1e9];
    for (let i = 0; i < A.nodeCount; i++) {
      if (i >= A.skinCount && i < A.bodyCount) continue;
      const j = 3 * i;
      if (x[j] > low[0] - margin && x[j] < high[0] + margin && x[j + 1] > low[1] - margin &&
          x[j + 1] < high[1] + margin && x[j + 2] > low[2] - margin && x[j + 2] < high[2] + margin) {
        nearby.push(i);
        for (let k = 0; k < 3; k++) {
          from[k] = min(from[k], x[j + k]);
          to[k] = max(to[k], x[j + k]);
        }
      }
    }
    if (!nearby.length) return;
    // skin of B round there
    const skin = [];
    for (let i = 0; i < B.skinCount; i++) {
      const j = 3 * i;
      if (y[j] > from[0] - .05 && y[j] < to[0] + .05 && y[j + 1] > from[1] - .05 && y[j + 1] < to[1] + .05 &&
          y[j + 2] > from[2] - .05 && y[j + 2] < to[2] + .05) {
        skin.push(i);
      }
    }
    for (const i of nearby) {
      const a = x[3 * i], b = x[3 * i + 1], c = x[3 * i + 2];
      let d0 = 9, d1 = 9, d2 = 9, j0 = -1, j1 = -1, j2 = -1;  // the three closest, and how far (squared)
      for (const j of skin) {
        const u = y[3 * j] - a, v = y[3 * j + 1] - b, w = y[3 * j + 2] - c, d = u * u + v * v + w * w;
        if (d < d0) {
          d2 = d1;
          j2 = j1;
          d1 = d0;
          j1 = j0;
          d0 = d;
          j0 = j;
        } else if (d < d1) {
          d2 = d1;
          j2 = j1;
          d1 = d;
          j1 = j;
        } else if (d < d2) {
          d2 = d;
          j2 = j;
        }
      }
      if (j2 < 0 || d0 > .0036) continue;
      const w0 = 1 / (d0 + 4e-6), w1 = 1 / (d1 + 4e-6), w2 = 1 / (d2 + 4e-6), scale = 1 / (w0 + w1 + w2);
      list.add(i, j0, j1, j2, w0 * scale, w1 * scale, w2 * scale);
    }
  }

  static pushApart(A, B, list, h) {
    let knock = 0, touching = 0, aboveB = 0, aboveA = 0;  // nodes of A that lie on top of B, and the other way round
    const push = Pair.push;
    for (let k = 0; k < list.count; k++) {
      if (!Pair.findPush(A, B, list, k, push)) continue;
      Pair.addFriction(A, B, list, k, push);
      if (!(abs(push[3]) + abs(push[4]) + abs(push[5]) < 1)) continue;
      Pair.move(A, B, list, k, push);
      knock += push[6];
      touching++;
      if (push[2] > .5) aboveB++;
      if (push[2] < -.5) aboveA++;
    }
    knock /= h;
    A.standingNow = max(A.standingNow, aboveB);
    B.standingNow = max(B.standingNow, aboveA);
    for (const toy of [A, B]) {
      toy.touchingNow = max(toy.touchingNow, touching);
      toy.hitNow = max(toy.hitNow, knock);
      toy.bump = max(toy.bump, knock);
    }
  }

  /** Which way out, and how hard? Fills `push`: 0-2 direction, 3-5 the push itself, 6 its size, 7 depth, 8 weight.
      False if this node isn't inside the other toy. */
  static findPush(A, B, list, k, push) {
    const N = B.normals, x = A.place, y = B.place, I = list.nodes, V = list.shares;
    const i = I[4 * k], j0 = I[4 * k + 1], j1 = I[4 * k + 2], j2 = I[4 * k + 3];
    const a = 3 * i, b = 3 * j0, c = 3 * j1, d = 3 * j2;
    const w0 = V[3 * k], w1 = V[3 * k + 1], w2 = V[3 * k + 2];
    let nx = N[b] * w0 + N[c] * w1 + N[d] * w2;
    let ny = N[b + 1] * w0 + N[c + 1] * w1 + N[d + 1] * w2;
    let nz = N[b + 2] * w0 + N[c + 2] * w1 + N[d + 2] * w2;
    const l = sqrt(nx * nx + ny * ny + nz * nz);
    if (!(l >= .3)) return false;
    nx /= l;
    ny /= l;
    nz /= l;
    const outside = (x[a] - y[b] * w0 - y[c] * w1 - y[d] * w2) * nx +
        (x[a + 1] - y[b + 1] * w0 - y[c + 1] * w1 - y[d + 1] * w2) * ny +
        (x[a + 2] - y[b + 2] * w0 - y[c + 2] * w1 - y[d + 2] * w2) * nz - .0025;
    if (!(outside < 0 && outside >= -.05)) return false;
    const w = B.lightness, weight = A.lightness[i] + w0 * w0 * w[j0] + w1 * w1 * w[j1] + w2 * w2 * w[j2];
    const size = -outside / weight;
    push[0] = nx;
    push[1] = ny;
    push[2] = nz;
    push[3] = nx * size;
    push[4] = ny * size;
    push[5] = nz * size;
    push[6] = size;
    push[7] = -outside;
    push[8] = weight;
    return true;
  }

  /** cloth on cloth drags */
  static addFriction(A, B, list, k, push) {
    const x = A.place, y = B.place, p = A.before, q = B.before, I = list.nodes, V = list.shares;
    const a = 3 * I[4 * k], b = 3 * I[4 * k + 1], c = 3 * I[4 * k + 2], d = 3 * I[4 * k + 3];
    const w0 = V[3 * k], w1 = V[3 * k + 1], w2 = V[3 * k + 2], nx = push[0], ny = push[1], nz = push[2];
    // how far the node slid over the other's skin in this step
    let u = x[a] - p[a] - (y[b] - q[b]) * w0 - (y[c] - q[c]) * w1 - (y[d] - q[d]) * w2;
    let v = x[a + 1] - p[a + 1] - (y[b + 1] - q[b + 1]) * w0 - (y[c + 1] - q[c + 1]) * w1 - (y[d + 1] - q[d + 1]) * w2;
    let z = x[a + 2] - p[a + 2] - (y[b + 2] - q[b + 2]) * w0 - (y[c + 2] - q[c + 2]) * w1 - (y[d + 2] - q[d + 2]) * w2;
    const away = u * nx + v * ny + z * nz;
    u -= away * nx;
    v -= away * ny;
    z -= away * nz;
    const slid = sqrt(u * u + v * v + z * z);
    if (slid > 1e-9) {
      const hold = min(1, .55 * push[7] / slid) / push[8];
      push[3] -= u * hold;
      push[4] -= v * hold;
      push[5] -= z * hold;
    }
  }

  static move(A, B, list, k, push) {
    const I = list.nodes, V = list.shares, u = push[3], v = push[4], z = push[5];
    Pair.shift(A.place, 3 * I[4 * k], A.lightness[I[4 * k]], u, v, z);
    for (let r = 0; r < 3; r++) {
      const j = I[4 * k + 1 + r];
      Pair.shift(B.place, 3 * j, -V[3 * k + r] * B.lightness[j], u, v, z);
    }
  }

  static shift(x, j, by, u, v, z) {
    x[j] += u * by;
    x[j + 1] += v * by;
    x[j + 2] += z * by;
  }
}
Pair.push = new Float64Array(9);

Plush.GRAVITY = GRAVITY;
globalThis.Plush = Plush;
})();
