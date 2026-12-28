// Foraging: where the wild food grows, how it is bitten into, and the scent that leads to it. (The Mac version of this file
// is Food.swift. The tool that decides where food grows is only there; its result is Assets/food/spots.json.)

'use strict';

/** The wild food: where it grows, which bits have been eaten, the piece in somebody's mouth, and the scent. */
class Forage {
  static STYLES = { nibble: 0, pop: 1, pops: 2, slurp: 3, crunch: 4 }; // how a food is eaten
  static REACH = 0.78; // E works this close to food (metres)
  static NUMBERS_EACH = 21 * 4; // numbers the shaders get for every plant or piece
  static MOST_DRAWN = 400;
  // what each of them likes best: Bu strawberries and chanterelles, Pum sea lettuce and salmonberries
  static LOVE = [[5, 0], [6, 3]];
  // how much juice each kind leaves round the mouth
  static STAIN = [0.25, 0.1, 0.15, 1, 1, 1, 0.5, 0.35];

  static async load(engine, solids, art) {
    const food = new Forage();
    await food.loadAll(engine, solids, art);
    return food;
  }

  async loadAll(engine, solids, art) {
    const { graphics } = engine;
    this.graphics = graphics;
    this.solids = solids;
    this.land = solids.assets.land;
    this.groundWorker = null; // finds the way to food; set by the game
    const folder = engine.assets.folder + '/food/';
    const [vertices, indices, description, spots] = await Promise.all([
      loadFile(folder + 'food.verts'), loadFile(folder + 'food.idx'), loadJSON(folder + 'food.json'),
      loadJSON(folder + 'spots.json')]);
    this.vertices = graphics.memory(vertices);
    this.indices = graphics.memory(indices, GPUBufferUsage.INDEX);

    // the eight kinds of food
    this.kinds = description.kinds.map((kind) => ({
      name: kind.name,
      style: Forage.STYLES[kind.way],
      flesh: kind.flesh, // colours
      juice: kind.juice,
      biteRadius: kind.rb, // how much one bite takes away
      bites: kind.bite, // where the mouth takes hold, bite after bite, on the piece at rest
      lean: kind.lean, // how far it hangs forward out of the mouth
      height: kind.h,
      size: kind.size,
      // which triangles to draw: [first index, count], for the fine and the simple version
      plant: [kind.plant, kind.plantLo],
      pieces: [0, 1, 2].map((slot) => [kind.pieces[slot], kind.piecesLo[slot]]),
      // where on the plant each of the three pieces sits, how it is turned and how big it is
      slots: kind.slots.map(({ p, m, s }) => placement(
        scale(m.slice(0, 3), s), scale(m.slice(3, 6), s), scale(m.slice(6, 9), s), p)),
    }));
    // every plant (or group of mushrooms) in the world. Each carries three pieces
    this.spots = spots.map(([kind, x, y, yaw, size]) => ({
      kind,
      place: [x, y, this.land.at(x, y)],
      yaw,
      size,
      left: [true, true, true], // which pieces are still there
      gone: -1, // when the last one was eaten; grows back later
      tilt: [0, 0], // how far it leans, and how fast that changes
      swing: [0, 0],
      settled: false, // already set exactly on the ground
    }));
    this.bites = [Forage.noBite(), Forage.noBite()]; // for Bu and Pum
    this.lips = art.models.map((model, who) => new Lip(model, art.info[who])); // where their mouths are
    this.eaten = new Array(this.kinds.length).fill(0); // how many of each kind
    this.standPlace = [[0, 0], [0, 0]]; // where each of them stands to eat
    this.scent = null;

    // drawing
    this.surfacePipeline = graphics.pipeline('foodVertex', 'foodFragment', Engine.SURFACE_FORMATS, { front: 'ccw' });
    this.shadowPipeline = graphics.pipeline('foodShadowVertex', null, [], { depth: 'shadow' });
    this.scentPipeline = graphics.pipeline(
      'scentVertex', 'scentFragment', Engine.LIGHT_FORMATS, { depth: 'test', blend: true, keepSecond: true });
    this.numbers = new Float32Array(Forage.MOST_DRAWN * Forage.NUMBERS_EACH);
    this.memory = graphics.memory(this.numbers.byteLength);
    this.scentMemory = graphics.memory(170 * 16);
    this.draws = []; // {first, count, at, near}
    this.placesNow = new Map(); // where every plant and piece was drawn, this frame and the one before
    this.placesBefore = new Map();
  }

  /** what one toy has hold of: nothing */
  static noBite() {
    return {
      spot: -1,
      slot: 0,
      hold: 0, // 0 still growing, 1 in its teeth but rooted, 2 its own, 3 all gone
      since: 0, // seconds since that changed
      twist: 0, // how far round mushrooms are turned, so that the bites start on the toy's side
      was: new Array(16).fill(0), // where the piece was when that changed …
      now: placement([1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, 0]), // … and where it is now
    };
  }

  // ---------------------------------------------------------------- which food is where

  /** anything left on it? */
  isRipe(spot) {
    return this.spots[spot].left.includes(true);
  }

  /** does one of the toys have hold of this piece? */
  isTaken(spot, slot) {
    return this.bites.some((bite) => bite.spot === spot && bite.slot === slot);
  }

  /** where a whole plant is and how it leans, as a matrix */
  plantMatrix(spot) {
    const plant = this.spots[spot];
    const [tiltX, tiltY] = plant.tilt;
    const angle = Math.hypot(tiltX, tiltY);
    let axes = [
      [Math.cos(plant.yaw), Math.sin(plant.yaw), 0], [-Math.sin(plant.yaw), Math.cos(plant.yaw), 0], [0, 0, 1]];
    if (angle > 1e-4) {
      const around = [-tiltY / angle, tiltX / angle, 0];
      axes = axes.map((axis) => turnRound(axis, around, Math.min(angle, 1.25)));
    }
    return placement(...axes.map((axis) => scale(axis, plant.size)), plant.place);
  }

  /** the middle of a piece, in the world */
  piecePlace(spot, slot) {
    const kind = this.kinds[this.spots[spot].kind];
    return transformPoint(multiply(this.plantMatrix(spot), kind.slots[slot]), [0, 0, kind.height * 0.6]);
  }

  /** the closest piece somebody could eat right now, seen from a place: {spot, slot, distance} or null */
  nearest(place, reach) {
    let best = null;
    this.spots.forEach((plant, spot) => {
      const [x, y, z] = plant.place;
      const far = Math.abs(x - place[0]) > reach + 0.3 || Math.abs(y - place[1]) > reach + 0.3
        || Math.abs(z - place[2]) > reach + 1;
      if (far) {
        return;
      }
      for (let slot = 0; slot < 3; slot++) {
        if (plant.left[slot] && !this.isTaken(spot, slot)) {
          const distance = distanceOnGround(this.piecePlace(spot, slot), place);
          if (distance < reach && distance < (best?.distance ?? 1e9)) {
            best = { spot, slot, distance };
          }
        }
      }
    });
    return best;
  }

  /**
   * Begins a meal: the piece belongs to this toy from now on. Gives the order for the simulation: where the mouth has to
   * go (spot), how it is eaten (style), whether it is a favourite (love), how much juice it leaves (stain), and from which
   * side (stand: an angle, or -99 for wherever it stands).
   */
  claim(who, spot, slot, from, stand = -99) {
    const kind = this.spots[spot].kind;
    const food = this.kinds[kind];
    const matrix = multiply(this.plantMatrix(spot), food.slots[slot]);
    const origin = columnOf(matrix, 3);
    // turn round pieces so that the first bite is on the side where the toy is
    const firstBite = food.bites[0];
    const bite = { ...Forage.noBite(), spot, slot };
    let direction = [from[0] - origin[0], from[1] - origin[1]];
    if (stand > -50) {
      direction = [Math.cos(stand), Math.sin(stand)];
    }
    const length = Math.max(Math.hypot(...direction), 1e-3);
    direction = [direction[0] / length, direction[1] / length];
    const fromMiddle = Math.hypot(firstBite[0], firstBite[1]);
    let mouth = transformPoint(matrix, firstBite);
    if (fromMiddle > 0.012) {
      const outward = transformDirection(matrix, [firstBite[0], firstBite[1], 0]);
      bite.twist = Math.atan2(
        outward[0] * direction[1] - outward[1] * direction[0], outward[0] * direction[0] + outward[1] * direction[1]);
      mouth = addScaled(
        transformPoint(matrix, [0, 0, firstBite[2]]), [...direction, 0], fromMiddle * lengthOf(columnOf(matrix, 0)));
    }
    this.bites[who] = bite;
    this.standPlace[who] = [mouth[0] + direction[0] * 0.15, mouth[1] + direction[1] * 0.15];
    const love = Forage.LOVE[who].includes(kind) ? 1 : 0;
    return { spot: mouth, style: food.style, love, stain: Forage.STAIN[kind], stand };
  }

  /** a friend close by wants some too: another piece of the same plant, from a side where there is room */
  share(who, game) {
    const firstBite = this.bites[1 - who];
    if (firstBite.spot < 0 || this.bites[who].spot >= 0) {
      return null;
    }
    const mine = game.state[who].center;
    const other = game.state[1 - who].center;
    const { spot } = firstBite;
    const plant = this.spots[spot];
    if (distanceBetween(mine, plant.place) > 1.7) {
      return null;
    }
    const its = this.piecePlace(spot, firstBite.slot);
    const itsAngle = Math.atan2(other[1] - its[1], other[0] - its[0]);
    const cameraAngle = game.view.face + Math.PI + game.view.angle;
    const towardsCamera = [-Math.cos(cameraAngle), -Math.sin(cameraAngle)];
    const alongCamera = (x, y) => x * towardsCamera[0] + y * towardsCamera[1];
    let best = null;
    for (let slot = 0; slot < 3; slot++) {
      if (!plant.left[slot] || slot === firstBite.slot) {
        continue;
      }
      const piece = this.piecePlace(spot, slot);
      // try places left and right of the first toy; the one with the least trouble wins
      for (const around of [1.1, -1.1, 1.4, -1.4, 1.7, -1.7, 2.1, -2.1, 2.7, -2.7]) {
        const angle = itsAngle + around;
        const place = [piece[0] + Math.cos(angle) * 0.16, piece[1] + Math.sin(angle) * 0.16];
        if (distanceOnGround(place, other) < 0.262) { // no room for both of them
          continue;
        }
        if (Math.abs(this.solids.top(place[0], place[1]) - plant.place[2]) > 0.09) {
          continue;
        }
        // not between the camera and the face you want to see
        const fromOther = [place[0] - other[0], place[1] - other[1]];
        const along = clamp(alongCamera(...fromOther), 0, 0.7);
        const blocks = 6 * Math.max(
          0, 0.30 - Math.hypot(fromOther[0] - towardsCamera[0] * along, fromOther[1] - towardsCamera[1] * along));
        // the short way round
        const from = Math.atan2(mine[1] - piece[1], mine[0] - piece[0]);
        const detour = Math.abs(wrap(angle - from)) * 0.20;
        // not walking through the picture on the way there
        const route = [place[0] - mine[0], place[1] - mine[1]];
        let crossing = 0;
        for (let step = 1; step <= 6; step++) {
          const x = mine[0] + route[0] * step / 6 - other[0];
          const y = mine[1] + route[1] * step / 6 - other[1];
          const ahead = alongCamera(x, y);
          if (ahead > 0.05) {
            const reach = Math.min(ahead, 0.7);
            const off = Math.hypot(x - towardsCamera[0] * reach, y - towardsCamera[1] * reach);
            crossing = Math.max(crossing, Math.max(0, 0.22 - off) * 3);
          }
        }
        // not through the other one
        const closest = clamp(
          ((other[0] - mine[0]) * route[0] + (other[1] - mine[1]) * route[1])
            / Math.max(route[0] * route[0] + route[1] * route[1], 1e-4), 0, 1);
        const passing = [mine[0] + route[0] * closest, mine[1] + route[1] * closest];
        const through = Math.max(0, 0.24 - distanceOnGround(passing, other)) * 4;
        const cost = distanceOnGround(place, mine) + Math.abs(around) * 0.16 + blocks + detour + through + crossing;
        if (cost < (best?.cost ?? 1e9)) {
          best = { slot, angle, cost };
        }
      }
    }
    return best ? this.claim(who, spot, best.slot, mine, best.angle) : null;
  }

  // ---------------------------------------------------------------- once a frame

  /** plants spring back, food grows again when nobody is looking, and what is being eaten follows the mouth */
  update(game, seconds, eye) {
    this.spots.forEach((plant, spot) => this.movePlant(plant, spot, game, seconds, eye));
    for (let who = 0; who < 2; who++) {
      this.updateBite(who, game, seconds);
    }
  }

  movePlant(plant, spot, game, seconds, eye) {
    const { time } = game;
    const distance = distanceBetween(plant.place, eye);
    // grows back after two and a half minutes, but only where nobody sees it
    if (distance > 36) {
      if (plant.gone >= 0 && time - plant.gone > 150) {
        plant.left = [true, true, true];
        plant.gone = -1;
      }
      return;
    }
    const [x, y, z] = plant.place;
    // set it exactly on the ground, now that somebody comes near
    if (!plant.settled && distance < 26) {
      plant.settled = true;
      plant.place[2] = Math.min(this.land.at(x, y) + 0.10, this.solids.top(x, y, z + 0.4));
    }
    if (distance > 14) {
      plant.tilt = [0, 0];
      plant.swing = [0, 0];
      return;
    }
    const food = this.kinds[plant.kind];
    const isTall = food.size > 0.12;
    // wind, and a little trembling
    const wind = Waves.noise(x * 0.6 - time * 0.9, y * 0.6 - time * 0.35) - 0.4;
    const soft = isTall ? 1 : 0.35;
    const want = [
      (0.93 * wind * 0.16 + Math.sin(time * 2.3 + x * 9) * 0.012) * soft,
      (0.36 * wind * 0.16 + Math.cos(time * 1.9 + y * 7) * 0.012) * soft,
    ];
    // brushed aside by toys
    for (const toy of game.state) {
      const away = [x - toy.center[0], y - toy.center[1]];
      const near = Math.hypot(...away);
      const reach = 0.105 + Math.min(food.size, 0.10);
      if (near < reach && toy.center[2] - z < 0.30) {
        const push = (1 - near / reach) * 1.5 / Math.max(near, 0.02);
        want[0] += away[0] * push;
        want[1] += away[1] * push;
      }
    }
    // tugged at
    this.bites.forEach((bite, who) => {
      if (bite.spot === spot && bite.hold === 1) {
        const pull = [game.state[who].center[0] - x, game.state[who].center[1] - y];
        const strength = (isTall ? 0.30 : 0.12) * (1 + 0.4 * Math.sin(time * 40)) / Math.max(Math.hypot(...pull), 0.02);
        want[0] += pull[0] * strength;
        want[1] += pull[1] * strength;
      }
    });
    // a spring: it swings back and wobbles
    const halfStep = Math.min(seconds, 0.033) / 2;
    for (let round = 0; round < 2; round++) {
      for (const axis of [0, 1]) {
        plant.swing[axis] += ((want[axis] - plant.tilt[axis]) * 150 - plant.swing[axis] * 7.5) * halfStep;
        plant.tilt[axis] += plant.swing[axis] * halfStep;
      }
    }
  }

  updateBite(who, game, seconds) {
    const toy = game.state[who];
    const bite = this.bites[who];
    if (bite.spot < 0) {
      return;
    }
    if (toy.mode !== 2) { // not eating (any more)
      if (bite.since > 0.2) {
        if (toy.done || bite.hold === 2) {
          this.eat(who, game.time);
        }
        this.bites[who] = Forage.noBite();
      } else {
        bite.since += seconds;
      }
      return;
    }
    bite.since += seconds;
    // the simulation has bitten into it, or pulled it off
    if (toy.hold > bite.hold) {
      if (toy.hold === 2) {
        const { swing } = this.spots[bite.spot];
        swing[0] += Math.cos(game.time * 7) * 3.4;
        swing[1] += Math.sin(game.time * 7) * 3.4;
      }
      bite.was = bite.now;
      bite.hold = toy.hold;
      bite.since = 0;
    }
    if (toy.hold === 2 && toy.eaten >= 1) {
      this.eat(who, game.time);
      bite.hold = 3;
    }
  }

  /** one piece less */
  eat(who, time) {
    const { spot, slot } = this.bites[who];
    if (spot >= 0 && this.spots[spot].left[slot]) {
      this.spots[spot].left[slot] = false;
      this.spots[spot].gone = time;
      this.eaten[this.spots[spot].kind] += 1;
    }
  }

  // ---------------------------------------------------------------- the piece in its mouth

  /** where the piece in its mouth is (matrix), and which bites are missing from it (cuts: places and radii); or null */
  held(who, toy) {
    const bite = this.bites[who];
    if (bite.spot < 0 || bite.hold === 3) {
      return null;
    }
    const kind = this.spots[bite.spot].kind;
    const food = this.kinds[kind];
    const mouth = this.lips[who].at(toy);
    const root = multiply(this.plantMatrix(bite.spot), food.slots[bite.slot]);
    if (bite.hold === 0) {
      return { matrix: root, cuts: [] };
    }
    if (bite.hold === 1) {
      return { matrix: this.stretched(bite, food, mouth, root), cuts: [] };
    }
    return this.inMouth(bite, kind, food, mouth, toy, lengthOf(columnOf(root, 0)));
  }

  /** rooted, and being pulled: it stretches between the ground and the mouth */
  stretched(bite, food, mouth, root) {
    const cosine = Math.cos(bite.twist);
    const sine = Math.sin(bite.twist);
    const turned = multiply(root, placement([cosine, sine, 0], [-sine, cosine, 0], [0, 0, 1], [0, 0, 0]));
    const foot = columnOf(turned, 3);
    const grip = food.bites[0];
    const pull = subtract(mouth.place, foot);
    const distance = lengthOf(pull);
    const axis = scale(pull, 1 / Math.max(distance, 1e-4));
    const axisBefore = normalize(transformDirection(turned, grip));
    const stretch = clamp(distance / (lengthOf(grip) * lengthOf(columnOf(root, 0))), 0.75, 1.75);
    const thinner = 1 / Math.sqrt(stretch);
    const pulled = (vector) => {
      const leaning = turnFromTo(vector, axisBefore, axis);
      const along = dot(leaning, axis);
      return addScaled(scale(addScaled(leaning, axis, -along), thinner), axis, along * stretch);
    };
    const axes = [0, 1, 2].map((number) => pulled(columnOf(turned, number)));
    return mixMatrices(root, placement(...axes, foot), smooth(0, 1, Math.min(1, bite.since / 0.11)));
  }

  /** its own: it goes along with the mouth, bite after bite */
  inMouth(bite, kind, food, mouth, toy, size) {
    const eaten = clamp(toy.eaten, 0, 1);
    const count = food.bites.length - 1;
    const progress = eaten * count;
    const number = Math.min(count - 1, Math.trunc(progress));
    const step = smooth(0.1, 0.9, progress - number);
    const from = food.bites[number];
    const to = food.bites[number + 1];
    let grip = mixVectors(from, to, step);
    // mushrooms are turned like a corn cob, and their caps go first
    let spin = 0;
    if (kind < 3) {
      spin = Math.min(5, number + step) * Math.PI / 3;
      if (number < 5) {
        const radius = mix(Math.hypot(from[0], from[1]), Math.hypot(to[0], to[1]), step);
        grip = [-radius * Math.cos(spin), -radius * Math.sin(spin), grip[2]];
      }
    }
    const { forward, upward } = mouth;
    const roughlyUp = addScaled(scale([0, 0, 1], 0.75), upward, 0.25);
    const upright = normalize(addScaled(roughlyUp, forward, -dot(roughlyUp, forward)));
    const cosLean = Math.cos(food.lean + toy.tremble * 0.10);
    const sinLean = Math.sin(food.lean + toy.tremble * 0.10);
    const up = addScaled(scale(upright, cosLean), forward, -sinLean);
    const sideways = addScaled(scale(forward, cosLean), upright, sinLean);
    const across = cross(up, sideways);
    const axisX = addScaled(scale(sideways, Math.cos(spin)), across, -Math.sin(spin));
    const axisY = addScaled(scale(sideways, Math.sin(spin)), across, Math.cos(spin));
    // what is left at the end is gulped down
    const bitesOff = food.style === 0 || food.style === 4;
    const sizeNow = size * (0.25 + 0.75 * (bitesOff ? smooth(1, 0.80, eaten) : 1));
    let inFront = 0.002;
    if (food.style === 1 || food.style === 2) {
      inFront = 0.010 * (1 - eaten) - 0.012 * eaten;
    } else if (food.style === 3) {
      inFront = -0.004;
    }
    let origin = addScaled(mouth.place, forward, inFront);
    origin = addScaled(origin, axisX, -grip[0] * sizeNow);
    origin = addScaled(origin, axisY, -grip[1] * sizeNow);
    origin = addScaled(origin, up, -grip[2] * sizeNow);
    let matrix = placement(scale(axisX, sizeNow), scale(axisY, sizeNow), scale(up, sizeNow), origin);
    // from where it grew into the mouth, in a little arc
    if (toy.sinceBite < 0.16) {
      const blend = smooth(0, 1, toy.sinceBite / 0.16);
      matrix = mixMatrices(bite.was, matrix, blend);
      matrix[14] += Math.sin(Math.PI * blend) * 0.02;
    }
    const cuts = [];
    if (bitesOff) {
      for (let index = 0; index < Math.min(12, Math.trunc(progress + 0.35)); index++) {
        cuts.push([
          ...food.bites[index], food.biteRadius * (0.92 + 0.16 * Waves.random(index * 7 + bite.slot))]);
      }
    }
    return { matrix, cuts };
  }

  // ---------------------------------------------------------------- drawing

  /** collects everything edible that can be seen */
  prepare(toys, eye, look, cut) {
    this.draws = [];
    this.placesBefore = cut ? new Map() : this.placesNow;
    this.placesNow = new Map();
    toys.forEach((toy, who) => {
      const held = this.held(who, toy);
      if (held) {
        const bite = this.bites[who];
        const { kind } = this.spots[bite.spot];
        const popsOff = bite.hold === 2 && this.kinds[kind].style === 2;
        bite.now = held.matrix;
        this.put(who, kind, this.kinds[kind].pieces[bite.slot][0], held.matrix, true, held.cuts,
          popsOff ? Math.floor(toy.eaten * 3 + 0.02) : 0);
      }
    });
    this.spots.forEach((plant, spot) => {
      const toPlant = subtract(plant.place, eye);
      const distance = lengthOf(toPlant);
      if (distance > 34 || (distance > 0.8 && dot(toPlant, look) < -0.3)) {
        return;
      }
      const food = this.kinds[plant.kind];
      const matrix = this.plantMatrix(spot);
      const version = distance > 3 ? 1 : 0;
      const near = distance < 9;
      this.put(10 + spot * 4, plant.kind, food.plant[version], matrix, near);
      for (let slot = 0; slot < 3; slot++) {
        const biters = this.bites.filter((bite) => bite.spot === spot && bite.slot === slot);
        if (!plant.left[slot] || biters.some((bite) => bite.hold > 0)) {
          continue;
        }
        const piece = multiply(matrix, food.slots[slot]);
        biters.forEach((bite) => {
          bite.now = piece;
        });
        this.put(11 + spot * 4 + slot, plant.kind, food.pieces[slot][version], piece, near);
      }
    });
  }

  /**
   * The numbers for one plant or piece, in the order the shaders expect them: where it is, where it was, kind and state,
   * colours, bites. `name` is a number of its own, to find where it was one frame ago.
   */
  put(name, kind, [first, count], matrix, near, cuts = [], popped = 0) {
    if (this.draws.length >= Forage.MOST_DRAWN) {
      return;
    }
    const before = this.placesBefore.get(name) ?? matrix;
    this.placesNow.set(name, matrix);
    const food = this.kinds[kind];
    const rows = (m) => [0, 1, 2].flatMap((row) => [m[row], m[4 + row], m[8 + row], m[12 + row]]);
    const at = this.draws.length;
    const start = at * Forage.NUMBERS_EACH;
    this.numbers.fill(0, start, start + Forage.NUMBERS_EACH);
    this.numbers.set([
      ...rows(matrix), ...rows(before), kind, cuts.length, popped, near ? 1 : 0, ...food.flesh, food.biteRadius,
      ...food.juice, 0, ...cuts.flat()], start);
    this.draws.push({ first, count, at, near });
  }

  upload() {
    if (this.draws.length > 0) {
      this.graphics.write(this.memory, this.numbers, this.draws.length * Forage.NUMBERS_EACH);
    }
  }

  drawAll(pass, onlyNear) {
    pass.setVertexBuffer(0, this.vertices);
    pass.setVertexBuffer(1, this.memory);
    for (const { first, count, at, near } of this.draws) {
      if (near || !onlyNear) {
        pass.drawIndexed(this.indices, 'uint32', count, { first, firstCopy: at });
      }
    }
  }

  shadow(pass) {
    if (this.draws.length > 0) {
      pass.setPipeline(this.shadowPipeline);
      this.drawAll(pass, true);
    }
  }

  solid(pass) {
    if (this.draws.length > 0) {
      pass.setPipeline(this.surfacePipeline);
      pass.setFragmentBuffer(1, this.memory);
      this.drawAll(pass, false);
    }
  }

  // ---------------------------------------------------------------- the scent

  /**
   * Looks for the way to food while the toy sniffs. Gives {found}, which stays undefined until the way is known;
   * then it is {spot, way} or null.
   */
  followNose(nose) {
    const candidates = this.spots
      .map((plant, spot) => ({ spot, distance: distanceOnGround(plant.place, nose), place: plant.place.slice() }))
      .filter(({ spot }) => this.isRipe(spot))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 4);
    const trail = { found: undefined };
    this.groundWorker.followNose(nose, candidates).then((found) => {
      trail.found = found;
    });
    return trail;
  }

  /** lays the scent along a walk from the nose to the food */
  layScent(nose, { spot, way }, time) {
    const walk = [nose, ...way.slice(1)];
    const points = []; // x, y, z, metres from the nose
    const step = 0.12; // points every 12 cm, up to 18 m
    let length = 0;
    let segment = 0;
    let carry = 0;
    while (segment < walk.length - 1 && points.length < 150) {
      const start = walk[segment];
      const end = walk[segment + 1];
      const segmentLength = distanceBetween(start, end);
      while (carry < segmentLength && points.length < 150) {
        points.push([...mixVectors(start, end, carry / Math.max(segmentLength, 1e-4)), length]);
        length += step;
        carry += step;
      }
      carry -= segmentLength;
      segment += 1;
    }
    const reachesFood = segment >= walk.length - 1;
    // it floats at the height of the nose, a little over the ground
    points.forEach((point, i) => {
      if (i > 0) {
        const height = 0.085 + 0.06 * smooth(0, 1.2, i * step);
        point[2] = Math.max(point[2], this.land.at(point[0], point[1])) + height;
      }
      if (i < 5) {
        point[2] = mix(nose[2], point[2], i / 5);
      }
    });
    if (points.length > 4) {
      for (let round = 0; round < 3; round++) {
        const heights = points.map((point) => point[2]);
        for (let i = 2; i < points.length - 2; i++) {
          points[i][2] = Math.max(heights[i], (heights[i - 2] + heights[i] + heights[i + 2]) / 3);
        }
      }
    }
    const plant = this.spots[spot];
    const food = this.kinds[plant.kind];
    if (reachesFood) { // a little spiral over the food itself
      for (let i = 0; i < 14; i++) {
        const part = i / 13;
        const radius = 0.085 * (1 - part * 0.75);
        points.push([
          plant.place[0] + Math.cos(part * 7.5) * radius, plant.place[1] + Math.sin(part * 7.5) * radius,
          plant.place[2] + 0.07 + food.height * 0.5 + part * 0.34, length]);
        length += 0.05;
      }
    }
    if (points.length >= 4) {
      this.scent = { path: points, spot, born: time, length, fade: 1 };
    }
  }

  drawScent(pass, time) {
    const { scent } = this;
    if (!scent) {
      return;
    }
    const count = Math.min(170, scent.path.length);
    const age = time - scent.born;
    const strength = scent.fade * Math.min(1, Math.max(0, 9 - age) / 2.5); // fades away after nine seconds
    if (strength <= 0.002) {
      return;
    }
    const settings = new Float32Array([
      ...this.kinds[this.spots[scent.spot].kind].juice, strength, count, scent.length, age, time]);
    this.graphics.write(this.scentMemory, new Float32Array(scent.path.slice(0, count).flat()));
    pass.setPipeline(this.scentPipeline);
    pass.setVertexBuffer(0, this.scentMemory);
    pass.setVertexBytes(2, settings);
    pass.setFragmentBytes(2, settings);
    pass.draw(6 * 159, 4);
  }
}

/** A place on a toy's skin, found again every frame from the stuffing round it: here, the middle of the mouth. */
class Lip {
  constructor(model, info) {
    const { settings, vertexBytes } = model;
    const right = Array.from(settings.faceRight.subarray(0, 3));
    const up = Array.from(settings.faceUp.subarray(0, 3));
    const front = Array.from(settings.faceFront.subarray(0, 3));
    this.upward = up;
    const mouthX = settings.mouth[0] / 1000 + info.face.cen[0];
    const mouthY = settings.mouth[1] / 1000 + info.face.cen[1];
    const [first, count] = model.ranges.body;
    let lastVertex = 0;
    for (let i = first; i < first + count; i++) {
      lastVertex = Math.max(lastVertex, model.indexNumbers[i]);
    }
    const vector = (at) => [0, 4, 8].map((offset) => vertexBytes.getFloat32(at + offset, true));
    // the point of the skin closest to where the mouth is drawn
    let best = 1e9;
    let chosen = 0;
    for (let vertex = 0; vertex <= lastVertex; vertex++) {
      const at = vertex * SKIN_POINT_BYTES;
      if (dot(vector(at + 12), front) < 0.1) {
        continue;
      }
      const point = vector(at);
      const distance = Math.hypot(dot(point, right) - mouthX, dot(point, up) - mouthY) - dot(point, front) * 0.05;
      if (distance < best) {
        best = distance;
        chosen = at;
      }
    }
    this.place = vector(chosen); // on the toy at rest
    this.normal = vector(chosen + 12);
    // each point of the skin hangs on eight points of the stuffing: which ones, and how much on each
    this.nodes = [];
    this.weights = [];
    for (let i = 0; i < 8; i++) {
      this.nodes.push(vertexBytes.getUint16(chosen + 44 + i * 2, true));
      this.weights.push(vertexBytes.getUint16(chosen + 60 + i * 2, true) / 65535);
    }
  }

  /** where the mouth is now, where it points (forward), and which way is up for it (upward) */
  at(toy) {
    const rows = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
    let total = 0;
    this.nodes.forEach((node, i) => {
      total += this.weights[i];
      for (let row = 0; row < 3; row++) {
        for (let column = 0; column < 4; column++) {
          rows[row][column] += this.weights[i] * (toy.nodes[node * 12 + row * 4 + column] ?? 0);
        }
      }
    });
    const moved = rows.map((row) => row.map((value) => value / Math.max(total, 1e-4)));
    const [x, y, z] = [0, 1, 2].map((column) => moved.map((row) => row[column]));
    const turned = (v) => addScaled(addScaled(scale(cross(y, z), v[0]), cross(z, x), v[1]), cross(x, y), v[2]);
    const forward = normalize(add(turned(this.normal), [0, 0, 1e-6]));
    const up = turned(this.upward);
    const skin = moved.map((row) => dot(row, this.place) + row[3]);
    return {
      place: addScaled(skin, forward, 0.004 * (1 + toy.muzzle)),
      forward,
      upward: normalize(add(addScaled(up, forward, -dot(up, forward)), [0, 0, 1e-6])),
    };
  }
}
