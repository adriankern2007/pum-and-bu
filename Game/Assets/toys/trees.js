/* The trees, as the toys feel them.

   The ground a toy stands on is a grid of heights (class Ground in play.js). That works for anything you can look down
   on, but not for a trunk you climb or a limb you sit on. So this file knows the exact shape of every trunk and limb.
   Workshop/tools/limbs.py takes it from the very models you see and writes it to climb.json:

     trunks   the six kinds of trunk: at many heights the middle, and how thick it is in 48 directions
     trees    where each tree stands: which trunk, foot (x, y, z), size, turn (a quaternion), follows the slope or not
     limbs    the thick mossy branches: which tree, then x, y, z, thickness of the points along its middle */
(() => {
'use strict';
const {hypot, min, max, abs, sqrt, atan2, floor, ceil, PI} = Math;
const clamp = (x, low, high) => max(low, min(high, x));

const ROW = .1;  // trunks are stored in rows, one every 10 cm
const SQUARE = 4;  // trees are looked up by squares of 4 m
const FULL_TURN = 2 * PI;
const FOLLOWS_BELOW = 1.7;  // below this height the foot of a trunk follows the slope (followGround in 10_scene.metal)

/** The shape of one kind of trunk, for a tree of size 1. */
class Trunk {
  constructor({heights, middle, radius, top}) {
    this.top = top;  // so high a toy may climb
    this.lowest = heights[0];
    this.rows = floor((heights[heights.length - 1] - this.lowest) / ROW) + 1;
    this.angles = radius[0].length;
    this.middleX = new Float32Array(this.rows);
    this.middleY = new Float32Array(this.rows);
    this.widest = new Float32Array(this.rows);  // the thickest direction of each row, to rule points out quickly
    this.radius = new Float32Array(this.rows * this.angles);

    // the model has its rings at uneven heights: lay even rows over them
    for (let row = 0, ring = 0; row < this.rows; row++) {
      const height = this.lowest + row * ROW;
      while (ring < heights.length - 2 && heights[ring + 1] < height) ring++;
      const share = clamp((height - heights[ring]) / (heights[ring + 1] - heights[ring]), 0, 1);
      const blend = (a, b) => a + (b - a) * share;
      this.middleX[row] = blend(middle[ring][0], middle[ring + 1][0]);
      this.middleY[row] = blend(middle[ring][1], middle[ring + 1][1]);
      for (let k = 0; k < this.angles; k++) {
        const thick = blend(radius[ring][k], radius[ring + 1][k]);
        this.radius[row * this.angles + k] = thick;
        this.widest[row] = max(this.widest[row], thick);
      }
    }
  }
}

/** One tree in the forest. */
class Tree {
  constructor([kind, x, y, z, size, a, b, c, d, followsSlope], trunks) {
    this.trunk = trunks[kind];
    this.x = x;
    this.y = y;
    this.z = z;
    this.size = size;
    this.followsSlope = followsSlope === 1;
    this.top = z + this.trunk.top * size;
    this.limbs = [];
    // the quaternion as a matrix: takes a point of the model into the world
    this.turn = [
      1 - 2 * (b * b + c * c), 2 * (a * b - c * d), 2 * (a * c + b * d),
      2 * (a * b + c * d), 1 - 2 * (a * a + c * c), 2 * (b * c - a * d),
      2 * (a * c - b * d), 2 * (b * c + a * d), 1 - 2 * (a * a + b * b),
    ];
    // the last answer of `feel`
    this.distance = 9;
    this.nx = this.ny = this.nz = 0;
  }

  /** How far a point is from the bark (below 0: inside the wood) and which way is out. Fills distance, nx, ny, nz.
      Gives up early, and returns false, when it is farther away than `reach`. land: height of the ground there */
  feel(x, y, z, land, reach) {
    const {trunk, turn: T, size} = this, px = x - this.x, py = y - this.y;
    let pz = z - this.z;
    if (this.followsSlope && land !== null && pz < (FOLLOWS_BELOW + .6) * size) {
      // the foot was pushed up or down with the slope: find the height this spot had before that
      const shift = land - (this.z - (px * T[2] + py * T[5]) / max(T[8], .2));
      let before = pz;
      for (let i = 0; i < 4; i++) {
        const share = clamp((FOLLOWS_BELOW - before / size) / 1.55, 0, 1);
        before = pz - clamp(shift, -.6, .6) * share * share * (3 - 2 * share);
      }
      pz = before;
    }

    // into the model's own coordinates
    const u = (T[0] * px + T[3] * py + T[6] * pz) / size;
    const v = (T[1] * px + T[4] * py + T[7] * pz) / size;
    const w = (T[2] * px + T[5] * py + T[8] * pz) / size;
    const at = clamp((w - trunk.lowest) / ROW, 0, trunk.rows - 1.001), row = at | 0, up = at - row;
    const {middleX, middleY, radius: R, angles} = trunk;
    const leanX = middleX[row + 1] - middleX[row], leanY = middleY[row + 1] - middleY[row];
    const a = u - middleX[row] - leanX * up, b = v - middleY[row] - leanY * up;
    const far = sqrt(a * a + b * b), widest = max(trunk.widest[row], trunk.widest[row + 1]);
    if (far > widest + reach / size) return false;

    // how thick is it in this direction, and how does that change round it and upwards?
    let direction = atan2(b, a) / FULL_TURN;
    if (direction < 0) direction += 1;
    const step = direction * angles, k0 = (step | 0) % angles, k1 = (k0 + 1) % angles, side = step - (step | 0);
    const low = row * angles, high = low + angles;
    const r00 = R[low + k0], r01 = R[low + k1], r10 = R[high + k0], r11 = R[high + k1];
    const thick = (r00 * (1 - side) + r01 * side) * (1 - up) + (r10 * (1 - side) + r11 * side) * up;
    const perAngle = ((r01 - r00) * (1 - up) + (r11 - r10) * up) * angles / FULL_TURN;
    const perHeight = ((r10 - r00) * (1 - side) + (r11 - r01) * side) / ROW;

    // the way out is where the distance grows fastest
    const ex = far > 1e-6 ? a / far : 1, ey = far > 1e-6 ? b / far : 0;
    const around = -perAngle / max(far, .05), upwards = -perHeight - (ex * leanX + ey * leanY) / ROW;
    const outX = ex - ey * around, outY = ey + ex * around, outZ = upwards;
    const scale = 1 / sqrt(outX * outX + outY * outY + outZ * outZ);
    this.distance = (far - thick) * scale * size;
    this.nx = (T[0] * outX + T[1] * outY + T[2] * outZ) * scale;
    this.ny = (T[3] * outX + T[4] * outY + T[5] * outZ) * scale;
    this.nz = (T[6] * outX + T[7] * outY + T[8] * outZ) * scale;
    return this.distance < reach;
  }

  /** the middle of the trunk at a height of the world */
  middleAt(z) {
    const {trunk, turn: T, size} = this, w = (z - this.z) / size;
    const row = clamp(Math.round((w - trunk.lowest) / ROW), 0, trunk.rows - 1);
    const u = trunk.middleX[row], v = trunk.middleY[row];
    return [
      this.x + (T[0] * u + T[1] * v + T[2] * w) * size, this.y + (T[3] * u + T[4] * v + T[5] * w) * size,
    ];
  }
}

/** One mossy limb: a bent line that gets thinner towards its tip. */
class Limb {
  constructor([tree, ...numbers], trees) {
    this.tree = trees[tree];
    this.points = [];
    for (let i = 0; i < numbers.length; i += 4) this.points.push(numbers.slice(i, i + 4));
    this.along = [0];  // how far along the limb each point is, in metres
    for (let i = 1; i < this.points.length; i++) {
      const a = this.points[i - 1], b = this.points[i];
      this.along.push(this.along[i - 1] + hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
    }
    this.length = this.along[this.along.length - 1];
    // where a toy can sit: clear of the trunk, and not where it is thinner than a broomstick
    this.first = .40;
    this.last = this.first;
    for (let s = this.first; s < this.length - .3; s += .05) {
      if (this.at(s).thick > .036) this.last = s;
    }
  }

  /** can both toys sit here, side by side? */
  get hasRoomForTwo() { return this.last - this.first > .24; }

  /** the point `s` metres along: x, y, z, how thick it is, and which way the limb runs there */
  at(s) {
    const {points, along} = this;
    let i = 0;
    while (i < points.length - 2 && along[i + 1] < s) i++;
    const a = points[i], b = points[i + 1], length = along[i + 1] - along[i], share = clamp((s - along[i]) / length, 0, 1);
    const blend = k => a[k] + (b[k] - a[k]) * share;
    return {
      x: blend(0), y: blend(1), z: blend(2), thick: blend(3),
      way: [(b[0] - a[0]) / length, (b[1] - a[1]) / length, (b[2] - a[2]) / length],
    };
  }

  /** the spot of the limb closest to a point: how far along, and how far away from its middle */
  closest(x, y, z) {
    let best = {s: 0, distance: 1e9};
    for (let i = 0; i < this.points.length - 1; i++) {
      const a = this.points[i], b = this.points[i + 1], length = this.along[i + 1] - this.along[i];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const share = clamp(((x - a[0]) * dx + (y - a[1]) * dy + (z - a[2]) * dz) / (length * length), 0, 1);
      const distance = hypot(x - a[0] - dx * share, y - a[1] - dy * share, z - a[2] - dz * share);
      if (distance < best.distance) best = {s: this.along[i] + length * share, distance};
    }
    return best;
  }
}

/** The whole forest, with a quick way to find what is close by. */
class Trees {
  constructor(data) {
    const trunks = data.trunks.map(each => new Trunk(each));
    this.trees = data.trees.map(each => new Tree(each, trunks));
    this.limbs = data.limbs.map(each => new Limb(each, this.trees));
    this.squares = new Map();
    for (const tree of this.trees) {
      const key = Trees.key(floor(tree.x / SQUARE), floor(tree.y / SQUARE));
      if (!this.squares.has(key)) this.squares.set(key, []);
      this.squares.get(key).push(tree);
    }
    for (const limb of this.limbs) limb.tree.limbs.push(limb);
  }

  static key(column, row) { return (column + 512) * 1024 + row + 512; }

  /** the trees whose foot is within `reach` metres */
  near(x, y, reach) {
    const found = [];
    for (let column = floor((x - reach) / SQUARE); column <= floor((x + reach) / SQUARE); column++) {
      for (let row = floor((y - reach) / SQUARE); row <= floor((y + reach) / SQUARE); row++) {
        for (const tree of this.squares.get(Trees.key(column, row)) || []) {
          if (hypot(tree.x - x, tree.y - y) < reach) found.push(tree);
        }
      }
    }
    return found;
  }
}

Object.assign(globalThis, {Trees});
})();
