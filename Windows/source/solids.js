// What the toys can touch: the ground with everything solid on it (Solids), the waves (Waves) and the creek (Creek).
// (The Mac version of this file is Solids.swift.)

'use strict';

/**
 * What the toys can stand on and bump into: the land, plus the tops and undersides of logs, stones, stumps and trunks,
 * worked out from the very meshes you see, in 8 m squares, when somebody comes near.
 *
 * One square has three grids of 200 x 200 heights:
 *   ground     the land itself
 *   underside  the lower side of the things on it (NONE = it reaches the ground)
 *   top        their upper side (NONE = nothing there)
 */
class Solids {
  static CELL = 0.04; // one height every 4 cm
  static SIDE = 200; // 200 x 200 of them to a square
  static SPAN = 8; // so a square is 8 m wide
  static NONE = -1e9;
  // The underside of a tree: it reaches the ground, too. The toys leave these places out, because they know the exact shape of
  // every trunk (Assets/toys/trees.js); in this grid a thin dead branch would be a wall down to the ground
  static TREE = -2e9;

  /** one number for each square, to look it up by */
  static key(column, row) {
    return (column + 4096) * 16384 + row + 4096;
  }

  constructor(assets) {
    this.assets = assets;
    this.objectsIn = new Map(); // square -> the solid things that reach into it
    this.squares = new Map(); // squares worked out so far
    this.making = new Set(); // squares being worked out in the background
    this.askFor = null; // set from outside: works out squares in the background (see GroundWorker)
    const startsWith = (kind, names) => names.some((name) => kind.name.startsWith(name));
    this.isTree = assets.kinds.map((kind) => startsWith(kind, ['spruce', 'hemlock', 'edge']));
    // note down which squares every solid thing touches
    for (let number = 0; number < assets.count; number++) {
      const kindNumber = assets.objectBytes.getUint16(number * OBJECT_BYTES + 24, true);
      const kind = assets.kinds[kindNumber];
      const tree = this.isTree[kindNumber];
      if (!(kind.solid || tree) || startsWith(kind, ['twig', 'stack'])) {
        continue;
      }
      const object = assets.object(number);
      const reach = tree ? 2.4 * object.scale : (lengthOf(kind.center) + kind.radius) * object.scale;
      const [x, y] = object.place;
      for (let column = Math.floor((x - reach) / Solids.SPAN); column <= Math.floor((x + reach) / Solids.SPAN); column++) {
        for (let row = Math.floor((y - reach) / Solids.SPAN); row <= Math.floor((y + reach) / Solids.SPAN); row++) {
          const key = Solids.key(column, row);
          if (!this.objectsIn.has(key)) {
            this.objectsIn.set(key, []);
          }
          this.objectsIn.get(key).push(number);
        }
      }
    }
  }

  /**
   * Works out one square: first the bare ground, then every triangle of every solid thing is laid over the grid of
   * heights.
   */
  make(column, row) {
    const side = Solids.SIDE;
    const cornerX = column * Solids.SPAN;
    const cornerY = row * Solids.SPAN;
    const square = {
      ground: this.bareGround(cornerX, cornerY),
      underside: new Float32Array(side * side).fill(1e9),
      top: new Float32Array(side * side).fill(Solids.NONE),
    };
    for (const number of this.objectsIn.get(Solids.key(column, row)) ?? []) {
      this.addObject(square, cornerX, cornerY, this.assets.object(number));
    }
    // things thinner than 8 mm don't count, and gaps under 7 cm are closed: no toy fits in there
    for (let at = 0; at < side * side; at++) {
      if (square.top[at] < square.ground[at] + 0.008) {
        square.top[at] = Solids.NONE;
      } else if (square.underside[at] !== Solids.TREE && square.underside[at] < square.ground[at] + 0.07) {
        square.underside[at] = Solids.NONE;
      }
    }
    return square;
  }

  bareGround(cornerX, cornerY) {
    const side = Solids.SIDE;
    // the land curves gently: every other point is enough, the rest lies between
    const coarseSide = side / 2 + 1;
    const coarse = new Float32Array(coarseSide * coarseSide);
    for (let y = 0; y < coarseSide; y++) {
      for (let x = 0; x < coarseSide; x++) {
        coarse[y * coarseSide + x] = this.assets.land.at(cornerX + x * 2 * Solids.CELL, cornerY + y * 2 * Solids.CELL);
      }
    }
    const ground = new Float32Array(side * side);
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const at = (y >> 1) * coarseSide + (x >> 1);
        const right = x & 1;
        const below = (y & 1) * coarseSide;
        ground[y * side + x] = (coarse[at] + coarse[at + right] + coarse[at + below] + coarse[at + right + below]) * 0.25;
      }
    }
    return ground;
  }

  addObject(square, cornerX, cornerY, object) {
    const { assets } = this;
    const kind = assets.kinds[object.kind];
    const tree = this.isTree[object.kind];
    const size = object.scale;
    const [originX, originY, originZ] = object.place;
    // the quaternion as a turning matrix, column after column
    const [qx, qy, qz, qw] = object.rotation;
    const turn = [
      1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qz * qw), 2 * (qx * qz - qy * qw),
      2 * (qx * qy - qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qx * qw),
      2 * (qx * qz + qy * qw), 2 * (qy * qz - qx * qw), 1 - 2 * (qx * qx + qy * qy),
    ];
    const upright = [turn[6], turn[7], turn[8]];
    const followsGround = (object.flags & 16) !== 0;
    const numbers = assets.vertexNumbers;
    const numbersEach = VERTEX_BYTES / 4;

    /** a corner of a triangle in the world: x, y, z, and its height above the thing's own foot */
    const corner = (index, into) => {
      const at = index * numbersEach;
      const px = numbers[at];
      const py = numbers[at + 1];
      const pz = numbers[at + 2];
      const x = (turn[0] * px + turn[3] * py + turn[6] * pz) * size + originX;
      const y = (turn[1] * px + turn[4] * py + turn[7] * pz) * size + originY;
      let z = (turn[2] * px + turn[5] * py + turn[8] * pz) * size + originZ;
      if (followsGround) {
        // roots and stumps follow the slope: the lower the point, the more (the shader `rest` in 10_scene.metal does the
        // same)
        const follow = clamp(tree ? (1.7 - pz) / 1.55 : (0.55 - pz) / 0.35, 0, 1);
        if (follow > 0) {
          const plane = originZ - ((x - originX) * upright[0] + (y - originY) * upright[1]) / Math.max(upright[2], 0.2);
          z += (assets.land.at(x, y) - plane) * follow * follow * (3 - 2 * follow);
        }
      }
      into[0] = x;
      into[1] = y;
      into[2] = z;
      into[3] = pz * size;
    };

    const a = new Float64Array(4);
    const b = new Float64Array(4);
    const c = new Float64Array(4);
    for (const part of tree ? kind.parts.slice(0, 1) : kind.parts) {
      const mesh = part.lods[Math.min(1, part.lods.length - 1)]; // the second level of detail is exact enough
      for (let index = mesh.firstIndex; index < mesh.firstIndex + mesh.indexCount; index += 3) {
        corner(mesh.firstVertex + assets.indexNumbers[index], a);
        corner(mesh.firstVertex + assets.indexNumbers[index + 1], b);
        corner(mesh.firstVertex + assets.indexNumbers[index + 2], c);
        if (!tree || Math.min(a[3], b[3], c[3]) <= 2.4) { // only the lowest 2.4 m of a tree matter
          this.addTriangle(square, cornerX, cornerY, a, b, c, tree);
        }
      }
    }
    if (tree) {
      this.fillTrunk(square, cornerX, cornerY, object);
    }
  }

  /** A log, a stone, a stump at this height. Where a tree was already, this counts instead: a toy can stand on a log that
      lies under a branch. */
  static addThing({ top, underside }, at, surface) {
    if (underside[at] === Solids.TREE) {
      underside[at] = 1e9;
      top[at] = Solids.NONE;
    }
    top[at] = Math.max(top[at], surface);
    underside[at] = Math.min(underside[at], surface);
  }

  /** a tree, only where nothing else is */
  static addTree({ top, underside }, at, surface) {
    const isFree = top[at] === Solids.NONE || underside[at] === Solids.TREE;
    if (!isFree) {
      return;
    }
    top[at] = Math.max(top[at], surface);
    underside[at] = Solids.TREE;
  }

  /** lays a triangle over the grid: at every grid point under it, its height there counts */
  addTriangle(square, cornerX, cornerY, a, b, c, tree) {
    const side = Solids.SIDE;
    const cell = Solids.CELL;
    const firstX = Math.max(0, Math.ceil((Math.min(a[0], b[0], c[0]) - cornerX) / cell));
    const lastX = Math.min(side - 1, Math.floor((Math.max(a[0], b[0], c[0]) - cornerX) / cell));
    const firstY = Math.max(0, Math.ceil((Math.min(a[1], b[1], c[1]) - cornerY) / cell));
    const lastY = Math.min(side - 1, Math.floor((Math.max(a[1], b[1], c[1]) - cornerY) / cell));
    if (firstX > lastX || firstY > lastY) {
      return;
    }
    const area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
    if (Math.abs(area) < 1e-9) {
      return;
    }
    const perArea = 1 / area;
    for (let y = firstY; y <= lastY; y++) {
      const fromAY = cornerY + y * cell - a[1];
      for (let x = firstX; x <= lastX; x++) {
        const fromAX = cornerX + x * cell - a[0];
        const alongB = (fromAX * (c[1] - a[1]) - (c[0] - a[0]) * fromAY) * perArea;
        const alongC = ((b[0] - a[0]) * fromAY - fromAX * (b[1] - a[1])) * perArea;
        if (alongB < -0.001 || alongC < -0.001 || alongB + alongC > 1.001) {
          continue;
        }
        const surface = a[2] + alongB * (b[2] - a[2]) + alongC * (c[2] - a[2]);
        const at = y * side + x;
        if (tree) {
          Solids.addTree(square, at, surface);
        } else {
          Solids.addThing(square, at, surface);
        }
      }
    }
  }

  /** inside a trunk everything is solid, so nobody can end up in there */
  fillTrunk(square, cornerX, cornerY, object) {
    const side = Solids.SIDE;
    const cell = Solids.CELL;
    // how thick the trunk of each kind of tree is, in metres
    const thickness = { spruceA: 0.92, spruceB: 0.58, hemlockA: 0.44, hemlockB: 0.25, edgeA: 0.40, edgeB: 0.27 };
    const radius = (thickness[this.assets.kinds[object.kind].name] ?? 0.3) * 0.93 * object.scale;
    const [x, y, z] = object.place;
    for (let gridY = Math.max(0, Math.trunc((y - radius - cornerY) / cell));
      gridY <= Math.min(side - 1, Math.trunc((y + radius - cornerY) / cell)); gridY++) {
      for (let gridX = Math.max(0, Math.trunc((x - radius - cornerX) / cell));
        gridX <= Math.min(side - 1, Math.trunc((x + radius - cornerX) / cell)); gridX++) {
        const fromMiddleX = cornerX + gridX * cell - x;
        const fromMiddleY = cornerY + gridY * cell - y;
        if (fromMiddleX * fromMiddleX + fromMiddleY * fromMiddleY < radius * radius) {
          Solids.addTree(square, gridY * side + gridX, z + 3);
        }
      }
    }
  }

  /** the square at this place, worked out now if it wasn't ready yet */
  square(column, row) {
    const key = Solids.key(column, row);
    let square = this.squares.get(key);
    if (!square) {
      square = this.make(column, row);
      this.squares.set(key, square);
    }
    return square;
  }

  /** gets the squares around a place ready before anyone gets there */
  ready(x, y) {
    const column = Math.floor(x / Solids.SPAN);
    const row = Math.floor(y / Solids.SPAN);
    if (this.squares.size > 60) { // forget squares that are far away
      for (const key of this.squares.keys()) {
        const far = Math.abs(Math.floor(key / 16384) - 4096 - column) >= 4 || Math.abs(key % 16384 - 4096 - row) >= 4;
        if (far) {
          this.squares.delete(key);
        }
      }
    }
    for (let stepY = -1; stepY <= 1; stepY++) {
      for (let stepX = -1; stepX <= 1; stepX++) {
        const key = Solids.key(column + stepX, row + stepY);
        if (this.askFor && !this.squares.has(key) && !this.making.has(key)) {
          this.making.add(key);
          this.askFor(column + stepX, row + stepY);
        }
      }
    }
  }

  /** a square that was worked out in the background */
  receive(column, row, square) {
    const key = Solids.key(column, row);
    this.making.delete(key);
    if (!this.squares.has(key)) {
      this.squares.set(key, square);
    }
  }

  /** a small patch for the simulation: `size` x `size` heights of the land, undersides, tops. Returns its corner */
  patch(x, y, size, output) {
    const cell = Solids.CELL;
    const side = Solids.SIDE;
    const firstX = Math.floor(x / cell) - size / 2;
    const firstY = Math.floor(y / cell) - size / 2;
    const total = size * size;
    let currentColumn = null;
    let currentRow = null;
    let square = null;
    for (let y_ = 0; y_ < size; y_++) {
      const gridY = firstY + y_;
      const row = Math.floor(gridY / side);
      for (let x_ = 0; x_ < size; x_++) {
        const gridX = firstX + x_;
        const column = Math.floor(gridX / side);
        if (column !== currentColumn || row !== currentRow) {
          square = this.square(column, row);
          currentColumn = column;
          currentRow = row;
        }
        const from = (gridY - row * side) * side + gridX - column * side;
        const to = y_ * size + x_;
        output[to] = square.ground[from];
        output[total + to] = square.underside[from];
        output[2 * total + to] = square.top[from];
      }
    }
    return [firstX * cell, firstY * cell];
  }

  /** highest thing at a place that lies below `limit` */
  top(x, y, limit = 1e9) {
    const side = Solids.SIDE;
    const gridX = Math.round(x / Solids.CELL);
    const gridY = Math.round(y / Solids.CELL);
    const column = Math.floor(gridX / side);
    const row = Math.floor(gridY / side);
    const square = this.square(column, row);
    const at = (gridY - row * side) * side + gridX - column * side;
    const counts = square.top[at] > square.ground[at] && limit > square.underside[at];
    return counts ? square.top[at] : square.ground[at];
  }
}

// ---------------------------------------------------------------- the waves

/** The same waves the picture shows, so the toys can float on them. */
class Waves {
  constructor(land) {
    this.land = land;
  }

  // ---- noise, the same as in the shaders

  /** turns a whole number into another one that looks unrelated */
  static scramble(number) {
    let x = number >>> 0;
    x ^= x >>> 16;
    x = Math.imul(x, 0x7feb352d);
    x ^= x >>> 15;
    x = Math.imul(x, 0x846ca68b);
    x ^= x >>> 16;
    return x >>> 0;
  }

  /** a random number from 0 to 1 that belongs to a whole number */
  static random(number) {
    return (Waves.scramble(number) >>> 8) / 16777216;
  }

  static randomAt(x, y) {
    return Waves.random(Math.imul(x, 73856093) ^ Math.imul(y, 19349663));
  }

  /** smooth random hills: a random value at every whole position, blended in between */
  static noise(x, y) {
    const column = Math.floor(x);
    const row = Math.floor(y);
    let fracX = x - column;
    let fracY = y - row;
    fracX = fracX * fracX * (3 - 2 * fracX);
    fracY = fracY * fracY * (3 - 2 * fracY);
    return mix(
      mix(Waves.randomAt(column, row), Waves.randomAt(column + 1, row), fracX),
      mix(Waves.randomAt(column, row + 1), Waves.randomAt(column + 1, row + 1), fracX), fracY);
  }

  // ---- the waves themselves. The same sums are in 05_sea.metal, so that the toys float on the sea you see.
  // Each wave has a number. From the number come its size, and the moment it reaches the beach at every place along the
  // coast.
  static PERIOD = 7.8; // seconds between two waves
  static SPEED = 3.7; // how fast they travel: slower the shallower the water

  /** a random number that belongs to one wave */
  static waveRandom(wave, salt) {
    return Waves.random(wave + salt);
  }

  /** seconds a wave needs from this distance out to the waterline */
  static travelTime(distance) {
    return Waves.SPEED * (Math.sqrt(Math.max(distance + 4, 0)) - 2);
  }

  /** and the other way round */
  static distanceAfter(seconds) {
    const root = seconds / Waves.SPEED + 2;
    return seconds > 0 ? root * root - 4 : seconds * 1.08;
  }

  /** when wave number `wave` reaches the shore at `y`: not quite regular, and not straight */
  static arrival(wave, y) {
    return Waves.PERIOD * (wave + 0.30 * (Waves.waveRandom(wave, 777) - 0.5)
      + (Waves.noise(y * 0.021 + wave * 5.1, wave * 1.7) - 0.5) * 0.34
      + (Waves.noise(y * 0.09 + wave * 2.3, wave * 4.1) - 0.5) * 0.06);
  }

  /** how big it is there */
  static big(wave, y) {
    return (0.50 + 0.65 * Waves.waveRandom(wave, 5000)) * (0.62 + 0.76 * Waves.noise(y * 0.05 + wave * 7.3, wave * 3.1));
  }

  /** the scalloped edge of the water running up the sand */
  static lobes(y, wave, width) {
    let edge = -9;
    const middle = Math.floor(y / width);
    for (let lobe = middle - 1; lobe <= middle + 1; lobe++) {
      const shift = Waves.random((lobe * 131 + wave * 977 + 40000) | 0);
      const length = Waves.random((lobe * 57 + wave * 313 + 90000) | 0);
      const across = (y / width - lobe - 0.2 - 0.6 * shift) * 1.25;
      edge = Math.max(edge, length - across * across);
    }
    return edge;
  }

  /** Everything about one wave at one place and time. */
  static swell(wave, y, time) {
    const arrives = Waves.arrival(wave, y); // when it reaches the shore
    const size = Waves.big(wave, y); // 0.5 is small, 1.2 is big
    const crest = Waves.distanceAfter(arrives - time); // how far out its crest is now, in metres
    const fullHeight = 0.95 * size; // how high it stands just before it breaks
    // how far out it breaks
    const breaksAt = fullHeight / 0.024 + (Waves.noise(y * 0.9, wave * 5.7) - 0.5) * 1.3
      + (Waves.noise(y * 3.1, wave * 2.9) - 0.5) * 0.5;
    // seconds since its lip was thrown (negative: not yet), and seconds the lip needs to fall
    const sinceBreak = (breaksAt - crest) * Waves.SPEED / (2 * Math.sqrt(breaksAt + 4));
    const fallTime = 0.42 * Math.sqrt(fullHeight);
    // it stands up as the water gets shallower, then falls apart
    const rising = mix(0.30, 1, smooth(breaksAt * 3.2, breaksAt * 1.02, crest));
    const spent = 0.10 + 0.50 * clamp(crest / breaksAt, 0, 1);
    const height = fullHeight * mix(rising, spent, smooth(fallTime * 0.7, fallTime + 1.1, sinceBreak))
      * smooth(-2.5, 0.8, crest); // how high it stands now
    return { crest, height, fullHeight, sinceBreak, fallTime, breaksAt };
  }

  /** how far up the sand the last sheets of water have run */
  swash(y, time) {
    let edge = -9;
    const newest = Math.floor(time / Waves.PERIOD);
    for (let step = -1; step < 3; step++) {
      const wave = newest - step;
      const phase = (time - Waves.arrival(wave, y)) / (Waves.PERIOD * 1.35);
      if (phase < 0 || phase > 1) {
        continue;
      }
      const size = Waves.big(wave, y);
      // runs up fast, slows, and slides back more slowly
      const runUp = phase < 0.34 ? 1 - (1 - phase / 0.34) ** 2 : 1 - ((phase - 0.34) / 0.66) ** 1.7;
      const scallops = Waves.lobes(y, wave, 2.9) * 1.25 + Waves.lobes(y + 7, wave + 3, 0.93) * 0.34 - 0.55;
      edge = Math.max(edge, -1 + (3.6 + 6.4 * size) * runUp + smooth(0, 0.25, phase) * scallops);
    }
    return edge;
  }

  /** height of the sea, and how fast its broken water is rushing in, a way out from the shore */
  height(distance, y, time) {
    const newest = Math.floor((time + Waves.travelTime(Math.max(distance, 0))) / Waves.PERIOD);
    let water = 0;
    let rush = 0;
    for (let step = -2; step < 3; step++) {
      const wave = Waves.swell(newest - step, y, time);
      // metres in front of (negative) or behind this wave's crest
      const ahead = distance - wave.crest;
      if (ahead < -9 || ahead > 34 || wave.height < 0.002) {
        continue;
      }
      const broken = smooth(wave.fallTime * 0.6, wave.fallTime + 0.5, wave.sinceBreak);
      // the front gets steeper until it breaks; the back is long and gentle
      const steep = mix(5.5, wave.fullHeight + 0.25, smooth(-16, 0, wave.breaksAt - wave.crest));
      const frontLength = mix(steep, 1.25 * wave.height + 0.12, broken);
      const backLength = mix(2 + 3 * wave.fullHeight, 3.2 + 1.2 * wave.fullHeight, broken);
      let shape;
      if (ahead < 0) {
        const rise = clamp(1 + ahead / frontLength, 0, 1);
        shape = rise * rise * (3 - 2 * rise);
      } else {
        const fall = ahead / backLength;
        shape = Math.exp(-fall * fall / (fall + 0.30));
      }
      water += wave.height * shape;
      const speed = 2 * Math.sqrt(Math.max(wave.crest, 0) + 4) / Waves.SPEED;
      rush = Math.max(rush, speed * (ahead < 0 ? shape : Math.exp(-ahead / 1.4))
        * smooth(wave.fallTime * 0.5, wave.fallTime, wave.sinceBreak) * smooth(-2, 0.3, wave.crest));
    }
    return { water, rush };
  }

  /** how loudly the breakers are falling, straight out from here */
  crash(y, time) {
    const newest = Math.floor(time / Waves.PERIOD);
    let loudness = 0;
    for (let step = -1; step < 8; step++) {
      const wave = Waves.swell(newest + step, y, time);
      if (wave.crest >= 0 && wave.sinceBreak >= 0) {
        loudness += wave.fullHeight * smooth(0, 0.30, wave.sinceBreak)
          * (0.85 * Math.exp(-wave.sinceBreak * 0.9) + 0.15 * smooth(0, 6, wave.crest));
      }
    }
    return loudness;
  }

  /** water at a place: how high it stands (z) and which way it runs (flow), or null */
  at(place, time, creek) {
    const found = creek.at(place);
    if (found) {
      return found;
    }
    const [x, y] = place;
    // metres up the beach from the waterline (negative: out at sea)
    const inland = x - this.land.shoreX(y);
    if (inland > 16) {
      return null;
    }
    const edge = inland > -3 ? this.swash(y, time) : 9;
    if (inland > -0.5 && edge < inland) {
      return null;
    }
    const wave = this.height(-inland, y, time);
    const ground = this.land.at(x, y);
    if (inland < -4) {
      return { z: Math.max(wave.water, ground + 0.01), flow: [wave.rush * 0.8 - 0.10, 0] };
    }
    // on the wet sand: a thin sheet of water that thins out towards its edge
    const level = Math.max(
      wave.water, ground + 0.003 + 0.040 * smooth(0, 3, edge - inland) * smooth(10, -1, inland));
    const flowUp = clamp((this.swash(y, time + 0.25) - edge) * 4, -2.2, 3.2);
    return { z: level, flow: [Math.max(wave.rush * 0.8, 0) + flowUp * 0.45, 0] };
  }
}

// ---------------------------------------------------------------- the creek

/**
 * The creek: a list of cross-sections running down to the beach. Nine points make a row, the fifth is the middle. A point
 * is 8 numbers: x, y, z, metres from the middle (negative on one side), metres from the spring, how steeply it runs here,
 * and which way the water goes (x, y).
 */
class Creek {
  constructor(assets) {
    this.points = assets.creekPoints;
    this.rows = this.points.length / 72;
    this.middles = [];
    for (let row = 0; row < this.rows; row++) {
      const at = (row * 9 + 4) * 8;
      const [x, y, z, , , fall, dirX, dirY] = this.points.subarray(at, at + 8);
      this.middles.push({ x, y, z, fall, dirX, dirY });
    }
  }

  middle(row) {
    return this.middles[row];
  }

  /** how far a point of a row lies from the middle */
  side(row, column) {
    return this.points[(row * 9 + column) * 8 + 3];
  }

  /** like `at`, but also a little beyond the banks */
  nearby(x, y) {
    return this.at([x, y], 0.6);
  }

  /** height and flow of the water at a place, or null if it is dry. First finds the nearest row, roughly, then exactly */
  at(place, spare = 0) {
    const [x, y] = place;
    let nearest = 0;
    let nearestDistance = 1e9;
    const check = (row) => {
      const middle = this.middles[row];
      const distance = (middle.x - x) * (middle.x - x) + (middle.y - y) * (middle.y - y);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = row;
      }
    };
    for (let row = 0; row < this.rows; row += 6) {
      check(row);
    }
    if (nearestDistance > 36) {
      return null;
    }
    const roughly = nearest;
    for (let row = Math.max(0, roughly - 6); row <= Math.min(this.rows - 1, roughly + 6); row++) {
      check(row);
    }
    const middle = this.middles[nearest];
    const sideways = -(x - middle.x) * middle.dirY + (y - middle.y) * middle.dirX;
    const edge = (nearest * 9 + 8) * 8;
    const edgeSide = -(this.points[edge] - middle.x) * middle.dirY + (this.points[edge + 1] - middle.y) * middle.dirX;
    const bank = Math.abs(this.side(nearest, edgeSide > 0 === sideways > 0 ? 8 : 0));
    const halfWidth = Math.max(bank, 0.05);
    const across = Math.abs(sideways);
    if (across > halfWidth + spare) {
      return null;
    }
    const speed = (0.45 + Math.min(1.2, middle.fall * 4)) * (1 - 0.6 * Math.min(1, across / halfWidth));
    return { z: middle.z, flow: [middle.dirX * speed, middle.dirY * speed] };
  }
}
