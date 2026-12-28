// What you do and what happens: steering, the camera, swapping toys, sniffing and eating, and everything that flies up
// when a toy lands, bites or falls into the water. `frame` is called once for every picture.
// (The Mac version of this file is Game.swift.)

'use strict';

/** What keys, mouse and controller say in one frame. */
class Input {
  constructor() {
    this.stick = [0, 0]; // x: to the right, y: ahead
    this.look = [0, 0];
    this.zoom = 0;
    this.run = false;
    this.jump = false;
    this.play = false;
    this.swap = false;
    this.sniff = false;
    this.held = false; // the jump key is down
  }
}

// kinds of small things in the air, as the shader `bitFragment` knows them
const NEEDLE = 0;
const LEAF = 1;
const SAND = 2;
const DROP = 3;
const DUST = 4;
const MIST = 5;
const SHEET = 6; // of water
const CRUMB = 7;

const MOST_MOTES = 2300;

class Game {
  static async load(engine, assets) {
    const game = new Game();
    game.engine = engine;
    game.land = assets.land;
    game.world = assets.world;
    game.solids = new Solids(assets);
    game.groundWorker = new GroundWorker(game.solids);
    const trees = await loadFile(assets.folder + '/climb.json', true);
    game.forest = new Forest(trees);
    game.sim = await ToySim.start(game.solids, assets.folder, trees);
    game.art = await ToyArt.load(engine, game.sim.info);
    game.food = await Forage.load(engine, game.solids, game.art);
    game.food.groundWorker = game.groundWorker;
    game.groundMix = new Uint8Array(await loadFile(assets.folder + '/splat1.bin'));
    engine.toys = game.art;
    engine.food = game.food;
    return game;
  }

  constructor() {
    this.who = 0; // the toy you play: 0 Bu, 1 Pum
    this.time = 20;
    this.state = []; // how both toys are doing
    this.started = false;

    // --- the camera
    this.yaw = Math.PI; // which way you look
    this.pitch = 0.24;
    this.distance = 1.10; // how far away you would like it …
    this.room = 1.10; // … and how far away there is room for it
    this.aim = [0, 0, 0]; // the point it looks at, following the toy softly
    this.glide = 1; // 0 to 1 while it glides over to the other toy
    this.glideFrom = [0, 0, 0];
    this.quiet = 9; // seconds since the mouse was moved
    this.fov = 52;
    this.lastEye = [0, 0, 0];
    this.loft = 0; // 0 on the ground … 1 up in a tree or in the air: then the camera follows its height, too
    this.soar = 0; // 0 … 1 while it glides: the camera hangs back behind it
    this.hold = 0; // 0 … 1 while it climbs
    this.sits = 0; // 0 … 1 while it sits on a limb
    this.climbPace = 0; // how fast it gets up the trunk, over several hops, in metres a second
    this.squeezed = 0; // seconds that something has kept the camera close while it climbs
    this.climbSide = 0; // the side from which the camera watches a climb: -1 or 1, 0 while nobody climbs
    this.dryHeight = -99; // never dip into the water: the lowest height for the lens
    this.moved = 0; // seconds you have walked so far
    this.settling = 0; // frames until everything has settled after being set down
    // The camera steps round to look at a face, or along the scent, and hands itself back.
    this.view = {
      blend: 0, // 0 your own view … 1 this one
      blendSpeed: 0,
      yaw: 0,
      pitch: 0,
      distance: 0.6,
      fov: 44,
      aim: [0, 0, 0],
      face: 0, // which way the toy looks
      angle: 0.9, // where to stand: this far round from its front
      lift: 0, // higher up, to see over the friend
      side: 1,
      brighter: 1,
      due: 0, // seconds until it looks for a better place
      kind: 0, // 1 sniffing, 2 eating
      kindBefore: 0,
      off: false, // you moved the mouse: leave the camera alone
    };

    // --- told to the window and the sound
    this.onSwap = () => {}; // (who)
    this.onSmell = () => {}; // (kind of food, how far)
    this.onFed = () => {}; // (who, kind of food)
    this.heard = () => {}; // (sounds the toys want to make)
    this.landed = () => {}; // (who, how hard, on what)
    this.sloshing = () => {}; // (who, how fast)

    // --- water, for each toy
    this.wetness = [0, 0]; // how soaked its fur is
    this.water = [null, null]; // the water where it is, if any
    this.waterLevel = [-99, -99];
    this.depth = [0, 0];
    this.splashPause = [0, 0];
    this.sloshPause = [0, 0];
    this.dropsDue = [0, 0];
    this.drops = []; // rings to make on the water in this frame

    // --- sniffing and eating
    this.trail = null; // the way to the food, while it is being worked out
    this.lead = null; // where to turn the nose
    this.smelledAt = -99; // when it last smelled something
    this.inviteAt = -1; // when to ask the friend to the meal
    this.prompt = false; // something to eat within reach: shows "E  eat"
    this.hint = ''; // what a key would do now, for the screen
    this.tipFor = 0;
    this.tipTime = 0; // for how long the space bar has had this use
    this.crumbsFor = [0, 0]; // how much of the meal has already made crumbs

    // --- small things in the air
    this.motes = [];
    this.wasTouching = [false, false];
    this.fallSpeed = [0, 0];
  }

  /** begins some way along the main trail */
  start(point) {
    const trail = this.world.trails[0];
    const index = clamp(Math.trunc(point), 1, trail.length - 3);
    const place = trail[index];
    const ahead = trail[index + 2];
    this.go(place, Math.atan2(ahead[1] - place[1], ahead[0] - place[0]));
  }

  /** sets both down side by side, facing the camera */
  go([x, y], direction) {
    this.yaw = direction;
    const aside = [-Math.sin(direction) * 0.17, Math.cos(direction) * 0.17];
    this.sim.put(0, x + aside[0], y + aside[1], direction + Math.PI * 0.85);
    this.sim.put(1, x - aside[0], y - aside[1], direction - Math.PI * 0.85);
    this.state = this.sim.state.slice();
    this.aim = this.lookPoint(this.who);
    this.glide = 1;
    this.loft = 0;
    this.soar = 0;
    this.hold = 0;
    this.sits = 0;
    this.climbPace = 0;
    this.room = this.distance;
    this.started = false;
  }

  /** the point the camera looks at: a little above the toy, and it doesn't follow every hop */
  lookPoint(who) {
    const { center, ground } = this.state[who];
    const low = ground + 0.13 + clamp(center[2] - ground - 0.10, 0, 1.2) * 0.35;
    return [center[0], center[1], mix(low, center[2] + 0.05, this.loft)];
  }

  /** One frame. The simulation's last step has to be back (await sim.wait()). Gives the shot to draw. */
  frame(realSeconds, input) {
    // a slow frame counts as at most 1/20 s, so nothing jumps
    const seconds = clamp(realSeconds, 1 / 240, 1 / 20);
    this.state = this.sim.state.slice();
    this.heard(this.sim.says);
    if (!this.started) {
      this.settling = 3;
    }
    this.started = true;
    const first = this.settling > 0;
    this.settling -= 1;
    if (input.swap) {
      this.swapToys();
    }
    const sniffs = this.sniffing(input);
    const orders = this.mealOrders(input);
    this.findHint(this.state[this.who], seconds);
    this.steerCamera(input, seconds, first);
    const way = this.turnWithYou(input, seconds);
    const camera = this.placeCamera(input, seconds, first);
    const { eye } = camera;
    this.lastEye = eye;

    // --- water soaks in, then slowly dries
    this.state.forEach((toy, who) => {
      this.wetness[who] = toy.wet > 0.1
        ? Math.min(1, this.wetness[who] + seconds * 1.4 * toy.wet) : Math.max(0, this.wetness[who] - seconds / 45);
    });
    this.water = this.state.map((toy) => this.sim.waves.at(toy.center, this.time, this.sim.creek));
    this.waterLevel = this.water.map((water) => water?.z ?? -99);
    this.drops = [];
    this.splashes(seconds);
    this.makeCrumbs();
    this.moveMotes(seconds);

    // --- hand it all to the renderer
    const toy = this.state[this.who];
    const friend = this.state[1 - this.who];
    const shot = new Shot();
    shot.camera = camera;
    shot.focus = addScaled(toy.center, subtract(this.view.aim, toy.center), smooth(0, 1, this.view.blend) * 0.6);
    shot.time = this.time;
    shot.seconds = seconds;
    shot.cut = first;
    shot.balls = this.state.flatMap(({ balls, velocity }) => (balls ?? []).flatMap((ball) => [...ball, ...velocity, 0]));
    shot.toyCenters = [[...toy.center, 1], [...friend.center, 1]];
    shot.toyVelocities = [
      [...toy.velocity, this.waterLevel[this.who]], [...friend.velocity, this.waterLevel[1 - this.who]]];
    shot.drops = this.drops.flat();
    this.art.set(this.state, this.wetness, eye, first);
    if (this.art.on) {
      this.food.update(this, seconds, eye);
      this.food.prepare(this.state, eye, normalize(subtract(camera.target, eye)), first);
    }

    // --- and while this frame is drawn, the stuffing works out the next one
    const length = Math.hypot(...way);
    this.time += seconds;
    this.sim.kick({
      active: this.who,
      stick: length > 1 ? [way[0] / length, way[1] / length] : way,
      rawStick: input.stick,
      held: input.held,
      run: input.run,
      jump: input.jump,
      play: input.play && !orders[this.who],
      sniff: sniffs,
      quick: this.time - seconds - this.smelledAt < 14, // it just smelled something: sniff only briefly
      lead: this.lead,
      eat: orders,
    }, eye, this.time, seconds);
    return shot;
  }

  /** the other toy, please */
  swapToys() {
    const old = this.aim;
    this.who = 1 - this.who;
    const target = this.lookPoint(this.who);
    this.glideFrom = [old[0] - target[0], old[1] - target[1], 0];
    this.glide = 0;
    this.onSwap(this.who);
  }

  // ---------------------------------------------------------------- the camera

  /** mouse and stick turn the view; gives the direction to walk along the ground */
  turnWithYou(input, seconds) {
    const turned = Math.hypot(...input.look) > 0;
    this.quiet = turned ? 0 : this.quiet + seconds;
    this.yaw -= input.look[0];
    this.pitch = clamp(this.pitch + input.look[1], -0.22, 1.25);
    this.distance = clamp(this.distance * Math.exp(input.zoom), 0.45, 4.5);
    const [toRight, toFront] = input.stick;
    const push = Math.min(1, Math.hypot(toRight, toFront));
    const ahead = [Math.cos(this.yaw), Math.sin(this.yaw)];
    const right = [ahead[1], -ahead[0]];
    if (push > 0.1) {
      this.moved += seconds;
    }
    // while you leave the mouse alone it turns slowly into the direction you walk
    if (this.quiet > 1.2 && push > 0.3) {
      this.yaw -= toRight * seconds * 0.50 * Math.min(1, this.quiet - 1.2) * (toFront < -0.3 ? 0.3 : 1);
    }
    return [right[0] * toRight + ahead[0] * toFront, right[1] * toRight + ahead[1] * toFront];
  }

  /** swings round your toy, keeps out of trunks, ground and water; gives {eye, target, fov} */
  placeCamera(input, seconds, first) {
    const { view, solids, engine } = this;
    const toy = this.state[this.who];
    this.followIntoTheTrees(toy, seconds);
    const goal = this.lookPoint(this.who);
    // follow the toy softly, or glide over to the other one
    // While it climbs, the camera follows the climb and not every single hop: so you can see the hops
    const follow = this.glide < 1 ? 1 : ease(first ? 1e3 : 10 - 6 * this.hold, seconds);
    // in a tree the camera keeps its height while the toy hops, or you would not see the hops
    const steady = Math.max(this.hold, this.sits);
    this.climbPace += (toy.velocity[2] * steady - this.climbPace) * ease(3.5, seconds);
    const rising = mix(toy.velocity[2] * this.loft * 0.8, this.climbPace, steady);
    this.aim = [
      mix(this.aim[0], goal[0], follow), mix(this.aim[1], goal[1], follow),
      mix(this.aim[2] + rising * seconds, goal[2],
        ease(first ? 1e3 : mix(5 + 5 * this.loft, 3, steady), seconds))];
    const behind = mix(9, 0.10, steady); // at most so far, or it leaves the picture on the way down
    this.aim[2] = Math.min(Math.max(this.aim[2], goal[2] - behind), goal[2] + behind);
    if (this.glide < 1) {
      this.glide = Math.min(1, this.glide + seconds / 0.85);
      const rest = 1 - smooth(0, 1, this.glide);
      this.aim[0] = goal[0] + this.glideFrom[0] * rest;
      this.aim[1] = goal[1] + this.glideFrom[1] * rest;
    }
    const blend = smooth(0, 1, view.blend);
    const yaw = this.yaw + wrap(view.yaw - this.yaw) * blend;
    const pitch = mix(this.pitch, view.pitch, blend);
    const swing = this.glide < 1 ? 1 + 0.35 * Math.sin(Math.PI * this.glide) : 1;
    const far = this.distance * (1 + 0.22 * this.soar - 0.35 * this.hold);
    const wanted = mix(far, Math.min(this.distance, view.distance), blend) * swing;
    const backwards = [-Math.cos(yaw) * Math.cos(pitch), -Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch)];
    /** a point over the one it looks at, drawn towards the face while the camera makes one of its little moves */
    const over = (height) => mixVectors(add(this.aim, [0, 0, height]), view.aim, blend * 0.85);
    const pivot = addScaled(over(0.05), toy.wall, 0.14 * this.hold);

    // a face with the sun behind it needs a longer exposure
    const sunLength = Math.hypot(engine.sunDir[0], engine.sunDir[1]);
    const shady = Math.max(0, -(backwards[0] * engine.sunDir[0] + backwards[1] * engine.sunDir[1]) / sunLength);
    view.brighter += (1 + 0.75 * shady * blend - view.brighter) * ease(2.5, seconds);
    engine.portrait = view.brighter;

    // is something in the way? Then come closer
    const blocked = (distance, margin) => {
      const point = addScaled(pivot, backwards, distance);
      const [x, y, z] = point;
      return solids.top(x, y, z + 0.02) + margin > z || this.forest.blocks(point, margin);
    };
    let clear = wanted;
    for (let step = 1; step <= 16; step++) {
      if (blocked(wanted * step / 16, 0.05)) {
        clear = Math.max(0.30, wanted * (step - 1.2) / 16);
        break;
      }
    }
    const pace = clear < this.room ? 16 : 2.4;
    this.room += (clear - this.room) * ease(first ? 1e3 : pace, seconds);
    while (this.room > 0.24 && blocked(this.room, 0.03)) {
      this.room -= 0.04;
    }
    const eye = addScaled(pivot, backwards, this.room);
    if (this.room < 0.45) {
      eye[2] += (0.45 - this.room) * 0.9;
    }
    // a hand-held camera is never quite still
    eye[0] += Math.sin(this.time * 0.61) * 0.0022;
    eye[1] += Math.sin(this.time * 0.47 + 1) * 0.0022;
    eye[2] += Math.sin(this.time * 0.83 + 2) * 0.0022;
    eye[2] = Math.max(eye[2], this.land.at(eye[0], eye[1]) + 0.07);
    // keep the lens out of the water
    const surface = this.sim.waves.at(eye, this.time, this.sim.creek);
    if (surface) {
      const dry = surface.z + 0.16;
      this.dryHeight += (dry - this.dryHeight)
        * (this.dryHeight < -50 ? 1 : ease(dry > this.dryHeight ? 9 : 2, seconds));
      eye[2] = Math.max(eye[2], this.dryHeight, surface.z + 0.06);
    } else {
      this.dryHeight = -99;
    }
    const speed = Math.hypot(toy.velocity[0], toy.velocity[1]);
    const wide = toy.pose === 3 ? 61 : input.run && speed > 1 ? 57 : 52;
    this.fov += (wide - this.fov) * ease(2.5, seconds);
    return { eye, target: over(0.045), fov: mix(this.fov, view.fov, blend) };
  }

  /**
   * While it climbs, the camera comes round to look at the trunk; while it glides, it hangs behind. The mouse still turns it
   * whenever you like.
   */
  followIntoTheTrees(toy, seconds) {
    const isHigh = toy.pose !== 0 || toy.altitude > 1.0;
    this.loft += ((isHigh ? 1 : 0) - this.loft) * ease(isHigh ? 7 : 3, seconds);
    this.soar += ((toy.pose === 3 ? 1 : 0) - this.soar) * ease(1.8, seconds);
    this.hold += ((toy.pose === 1 ? 1 : 0) - this.hold) * ease(4, seconds);
    this.sits += ((toy.pose === 2 ? 1 : 0) - this.sits) * ease(4, seconds);
    if (toy.pose !== 1 || this.quiet < 0.5) {
      this.climbSide = 0; // chosen anew for the next climb, or after you have looked around
    }
    if (this.quiet < 0.5) {
      return;
    }
    const isSqueezed = this.room < 0.55 && this.room < this.distance * 0.7; // the trunk is in the way: get out from behind it
    if (toy.pose === 1 || ((toy.pose === 2 || toy.pose === 4) && isSqueezed)) {
      const towardsTrunk = Math.atan2(-toy.wall[1], -toy.wall[0]);
      if (toy.pose === 1) {
        // almost square from the side: that shows the hops and the face, and not just its back
        this.squeezed = isSqueezed ? this.squeezed + seconds : 0;
        if (this.climbSide === 0 || this.squeezed > 0.5) {
          this.climbSide = this.freeSide(toy, towardsTrunk);
          this.squeezed = 0;
        }
        this.yaw += wrap(towardsTrunk + 1.4 * this.climbSide - this.yaw) * ease(isSqueezed ? 6 : 2.8, seconds);
        this.pitch += (0.26 - this.pitch) * ease(1.6, seconds);
      } else {
        const aside = wrap(this.yaw - towardsTrunk) > 0 ? 0.42 : -0.42;
        this.yaw += wrap(towardsTrunk + aside - this.yaw) * ease(6, seconds);
        this.pitch += (0.02 - this.pitch) * ease(1.2, seconds);
      }
    } else if (toy.pose === 3 && Math.hypot(toy.velocity[0], toy.velocity[1]) > 0.8) {
      this.yaw += wrap(Math.atan2(toy.velocity[1], toy.velocity[0]) - this.yaw) * ease(1.9, seconds);
      this.pitch += (0.46 - this.pitch) * ease(1.5, seconds);
    } else if (toy.pose === 0 && (this.forest.blocks(this.lastEye, 0.06) || toy.down && isSqueezed)) {
      // on the ground with a trunk in its back, or lying there with the camera pressed against it:
      // round to the side that is free
      const isFree = (turn) => {
        const [x, y, z] = this.aim;
        return !this.forest.blocks([x - Math.cos(this.yaw + turn) * 0.6, y - Math.sin(this.yaw + turn) * 0.6, z + 0.6], 0.1);
      };
      this.yaw += (!isFree(0.8) && isFree(-0.8) ? -1.6 : 1.6) * seconds;
    }
  }

  /** From which side to watch a climb: the one where the camera already is, unless something stands there. */
  freeSide(toy, towardsTrunk) {
    const here = wrap(this.yaw - towardsTrunk) > 0 ? 1 : -1;
    const isFree = (side) => {
      const look = towardsTrunk + 1.4 * side;
      return [0.4, 0.7, 1.0].every((away) => {
        const [x, y, z] = [
          toy.center[0] - Math.cos(look) * away, toy.center[1] - Math.sin(look) * away, toy.center[2] + 0.25];
        return !this.forest.blocks([x, y, z], 0.12) && this.solids.top(x, y, z) < z - 0.1;
      });
    };
    return !isFree(here) && isFree(-here) ? -here : here;
  }

  /** "E  eat", or what the space bar would do. Jumping off a tree is only mentioned for the first few seconds up there. */
  findHint(toy, seconds) {
    this.tipTime = toy.tip === this.tipFor ? this.tipTime + seconds : 0;
    this.tipFor = toy.tip;
    const jumpOff = this.tipTime < 5 ? 'Space  jump off,  then hold it to glide' : '';
    const uses = ['', 'Space  climb', 'Space  sit on the branch', jumpOff, 'hold Space  glide'];
    this.hint = this.prompt ? 'E  eat' : uses[toy.tip] ?? '';
  }

  /** While a toy sniffs or eats, the camera comes close and looks at its face. Any key or mouse movement ends that. */
  steerCamera(input, seconds, first) {
    const { view } = this;
    const toy = this.state[this.who];
    if (toy.mode !== 2 || toy.stage < 3) {
      view.face = Math.atan2(toy.facing[1], toy.facing[0]);
    }
    const facing = view.face;
    const kind = toy.mode === 1 || toy.mode === 2 ? toy.mode : 0;
    if (kind !== view.kind) {
      if (kind > 0) {
        view.off = false;
        if (kind === 1 && view.blend < 0.05) {
          view.side = wrap(this.yaw - facing - Math.PI) > 0 ? 1 : -1;
        }
      }
      view.kind = kind;
    }
    let goal = 0;
    let stiffness = 26;
    const mouth = this.art.on ? this.food.lips[this.who].at(toy).place : toy.center;
    const middle = mixVectors(toy.center, mouth, 0.55);

    /** moves towards this place; jumps there if the camera isn't using it yet */
    const track = (yaw, pitch, distance, aim, rate) => {
      if (view.blend < 0.02) {
        Object.assign(view, { yaw, pitch, distance, aim });
        return;
      }
      const share = ease(rate, seconds);
      view.yaw += wrap(yaw - view.yaw) * share;
      view.pitch += (pitch - view.pitch) * share;
      view.distance += (distance - view.distance) * share;
      view.aim = mixVectors(view.aim, aim, ease(7, seconds));
    };
    if (toy.mode === 1 && toy.stage === 0) {
      goal = 1;
      stiffness = 20;
      track(facing + Math.PI + view.side * 0.50, 0.10, 0.60, add(middle, [0, 0, 0.015]), 3);
    }
    if (toy.mode === 2) {
      this.findGoodView(toy, mouth, facing, seconds);
    } else {
      view.kindBefore = view.kind;
    }
    if (toy.mode === 2 && (toy.stage < 7 || toy.stageT < 0.9)) {
      goal = toy.stage === 0 && toy.stageT < 0.1 ? 0 : 1;
      stiffness = 14;
      const early = toy.stage < 4;
      track(facing + Math.PI + view.angle, (early ? 0.17 : 0.12) + view.lift, early ? 0.62 : 0.50, middle,
        toy.stage === 0 ? 6 : 2.2);
    }
    if (Math.hypot(...input.stick) > 0.12 || input.jump) {
      goal = 0;
      stiffness = 34;
    }
    if (Math.hypot(...input.look) > 0 || input.zoom !== 0) {
      if (view.blend > 0.03 && !view.off) { // you take over from where it is now
        const blend = smooth(0, 1, view.blend);
        this.yaw += wrap(view.yaw - this.yaw) * blend;
        this.pitch = mix(this.pitch, view.pitch, blend);
        view.blend = 0;
        view.blendSpeed = 0;
      }
      view.off = true;
    }
    if (view.off) {
      goal = 0;
    }
    // a spring without wobble, so it starts and stops softly
    const halfStep = seconds / 2;
    for (let round = 0; round < 2; round++) {
      view.blendSpeed += ((goal - view.blend) * stiffness - view.blendSpeed * 2 * Math.sqrt(stiffness)) * halfStep;
      view.blend = clamp(view.blend + view.blendSpeed * halfStep, 0, 1);
    }
    if (first) {
      view.blend = 0;
      view.blendSpeed = 0;
    }
  }

  /**
   * For a meal: stand where nothing is in the way, not the friend, not the friend's place at the table, not a log.
   * Looks round for a better spot ten times a second.
   */
  findGoodView(toy, mouth, facing, seconds) {
    const { view, solids, engine } = this;
    const friend = this.state[1 - this.who];
    const itsBite = this.food.bites[1 - this.who];
    const wantedAngle = toy.stage < 4 ? 0.90 : 0.68;
    const fresh = view.kind !== view.kindBefore;
    view.kindBefore = view.kind;
    view.due -= seconds;
    if (!fresh && view.due >= 0) {
      return;
    }
    view.due = 0.1;
    const directionOf = (angle) => {
      const yaw = facing + Math.PI + angle;
      return [-Math.cos(yaw), -Math.sin(yaw)];
    };
    /** how much something at this place covers the face, seen from this direction */
    const hides = (thing, direction) => {
      const toThing = [thing[0] - mouth[0], thing[1] - mouth[1]];
      const along = toThing[0] * direction[0] + toThing[1] * direction[1];
      if (along < -0.05) {
        return 0;
      }
      const reach = clamp(along, 0, 0.7);
      return Math.max(0, 0.23 - Math.hypot(toThing[0] - direction[0] * reach, toThing[1] - direction[1] * reach)) / 0.23;
    };
    /** everything that speaks against standing there */
    const trouble = (angle) => {
      const direction = directionOf(angle);
      const coming = itsBite.spot >= 0 && friend.mode === 2 && friend.stage === 0;
      let sum = hides(friend.center, direction) * (coming ? 0.35 : 1.6);
      if (coming) {
        sum += hides(this.food.standPlace[1 - this.who], direction) * 1.4;
      }
      for (let step = 1; step <= 6; step++) {
        const x = mouth[0] + direction[0] * step * 0.10;
        const y = mouth[1] + direction[1] * step * 0.10;
        sum += Math.max(0, solids.top(x, y, toy.ground + 0.35) - toy.ground - 0.04);
      }
      const sun = direction[0] * engine.sunDir[0] + direction[1] * engine.sunDir[1];
      return sum + Math.abs(Math.abs(angle) - wantedAngle) * 0.55 - sun * 0.22;
    };
    let bestAngle = view.angle;
    let least = fresh ? 1e9 : trouble(view.angle) - 0.22;
    for (let step = -14; step <= 14; step++) {
      const angle = step * 0.09;
      const farFrom = fresh ? wrap(facing + Math.PI + angle - this.yaw) : angle - view.angle;
      const total = trouble(angle) + Math.abs(farFrom) * 0.10;
      if (total < least) {
        least = total;
        bestAngle = angle;
      }
    }
    view.angle = bestAngle;
    view.lift = clamp(hides(friend.center, directionOf(view.angle)) - 0.35, 0, 0.5);
  }

  // ---------------------------------------------------------------- sniffing and eating

  /** The nose works while a way to the food is found, then the scent shows it. True in the frame it begins. */
  sniffing(input) {
    const { food } = this;
    const toy = this.state[this.who];
    let begins = false;
    if (input.sniff && !toy.down && toy.mode === 0 && toy.pose === 0) {
      this.trail = food.followNose(toy.center);
      this.lead = null;
      begins = true;
      if (food.scent) {
        food.scent.fade = 0.999;
      }
    }
    const found = this.trail?.found; // undefined: still looking
    if (found === null) {
      this.trail = null;
    } else if (found && !this.lead && !begins) {
      // turn the nose towards a point 1.6 m along the way, not straight at the food
      const { spot, way } = found;
      this.lead = way[way.length - 1] ?? food.spots[spot].place;
      let length = 0;
      for (let step = 1; step < way.length; step++) {
        length += distanceBetween(way[step - 1], way[step]);
        if (length > 1.6) {
          this.lead = way[step];
          break;
        }
      }
    }
    if (found && this.lead && toy.mode === 1 && toy.stage >= 1) {
      const mouth = food.lips[this.who].at(toy);
      food.layScent(addScaled(mouth.place, mouth.forward, 0.03), found, this.time);
      this.smelledAt = this.time;
      this.trail = null;
      this.yaw = Math.atan2(this.lead[1] - toy.center[1], this.lead[0] - toy.center[0]);
      this.pitch = Math.min(this.pitch, 0.30);
      this.onSmell(food.spots[found.spot].kind, lengthOfWay(found.way));
    }
    const { scent } = food;
    if (scent) {
      const arrived = distanceBetween(toy.center, food.spots[scent.spot].place) < 0.7;
      if (arrived || !food.isRipe(scent.spot) || scent.fade < 1) {
        scent.fade -= 1 / 60;
      }
      if (scent.fade <= 0 || this.time - scent.born > 9) {
        food.scent = null;
      }
    }
    return begins;
  }

  /** E next to something ripe eats it, and a friend standing by helps itself. Gives an order (or null) for each toy */
  mealOrders(input) {
    const { food, art, who } = this;
    const orders = [null, null];
    const toy = this.state[who];
    const kindOf = (spot) => food.kinds[food.spots[spot].kind];
    const free = toy.mode === 0 && toy.pose === 0 && !toy.down && food.bites[who].spot < 0;
    const nearby = free ? food.nearest(toy.center, Forage.REACH) : null;
    this.prompt = nearby !== null && lengthOf(toy.velocity) < 2.5 && toy.center[2] - toy.ground < 0.30;
    if (input.play && this.prompt) {
      orders[who] = food.claim(who, nearby.spot, nearby.slot, toy.center);
      art.stainColors[who] = kindOf(nearby.spot).juice;
      this.inviteAt = this.time + 0.55;
    }
    const friend = 1 - who;
    if (this.inviteAt > 0 && this.time > this.inviteAt) {
      const busy = this.state[friend].mode !== 0 || this.state[friend].pose !== 0 || this.state[friend].down;
      if (food.bites[who].spot < 0) {
        this.inviteAt = -1;
      } else if (!busy) {
        orders[friend] = food.share(friend, this);
        if (orders[friend]) {
          art.stainColors[friend] = kindOf(food.bites[friend].spot).juice;
        }
        this.inviteAt = -1;
      } else if (this.time > this.inviteAt + 2) {
        this.inviteAt = -1;
      }
    }
    return orders;
  }

  // ---------------------------------------------------------------- small things in the air

  /** adds something small that flies */
  addMote(mote) {
    if (this.motes.length < MOST_MOTES) {
      this.motes.push({
        turn: 0,
        spin: 0,
        shade: Math.random(),
        age: 0,
        sway: 0, // drifts down like a leaf
        floor: -99, // height of the water it falls back into
        splash: false, // makes a ring there
        ...mote,
      });
    }
  }

  /** crumbs and juice fly off with every bite */
  makeCrumbs() {
    const { food } = this;
    const between = randomBetween;
    for (let who = 0; who < 2; who++) {
      const toy = this.state[who];
      const bite = food.bites[who];
      if (bite.spot < 0 || toy.mode !== 2) {
        this.crumbsFor[who] = 0;
        continue;
      }
      const plant = food.spots[bite.spot];
      const kind = food.kinds[plant.kind];
      const juicy = [1, 2, 3].includes(kind.style) || plant.kind === 5;
      const pieces = { 1: 1, 2: 3, 3: 2 }[kind.style] ?? 12;
      const before = Math.trunc(this.crumbsFor[who] * pieces + 0.4);
      const after = Math.trunc(toy.eaten * pieces + 0.4);
      // just pulled off: a little earth comes up with it
      if (toy.hold === 2 && this.crumbsFor[who] === 0 && toy.sinceBite < 0.05) {
        const root = food.piecePlace(bite.spot, bite.slot);
        const onBeach = this.land.shoreX(root[1]) + 45 > root[0];
        for (let i = 0; i < 7; i++) {
          const angle = between(0, 6.28);
          const radius = between(0, 0.015);
          this.addMote({
            place: [root[0] + Math.cos(angle) * radius, root[1] + Math.sin(angle) * radius, plant.place[2] + 0.01],
            velocity: [Math.cos(angle) * between(0.1, 0.4), Math.sin(angle) * between(0.1, 0.4), between(0.4, 1.0)],
            size: between(0.0012, 0.0032), turn: between(0, 6), spin: between(-9, 9), kind: onBeach ? SAND : LEAF,
            life: between(0.7, 1.4),
          });
        }
        this.crumbsFor[who] = 0.0001;
      }
      if (after > before && toy.hold === 2) {
        const mouth = food.lips[who].at(toy);
        const sideways = cross(mouth.forward, mouth.upward);
        const color = Math.random() < 0.5 ? kind.flesh : kind.juice;
        for (let i = 0; i < (juicy ? 5 : 6); i++) {
          const [red, green, blue] = (Math.random() < 0.5 ? color : kind.flesh).map(
            (value) => Math.trunc(clamp(value, 0, 1) * 31));
          let place = addScaled(mouth.place, mouth.forward, 0.006);
          place = addScaled(place, sideways, between(-0.012, 0.012));
          let velocity = addScaled(toy.velocity, mouth.forward, between(0.10, 0.45));
          velocity = addScaled(velocity, sideways, between(-0.35, 0.35));
          velocity[2] += between(0.05, 0.55);
          this.addMote({
            place, velocity, size: juicy ? between(0.0009, 0.0022) : between(0.0010, 0.0030), turn: between(0, 6),
            spin: between(-12, 12), kind: CRUMB, life: between(0.6, 1.5),
            shade: red | green << 5 | blue << 10, // the colour, squeezed into one number: 5 bits each
          });
        }
      }
      if (toy.eaten >= 1 && this.crumbsFor[who] < 1) {
        this.onFed(who, plant.kind);
      }
      this.crumbsFor[who] = Math.max(this.crumbsFor[who], toy.eaten);
    }
  }

  /** what the ground is made of: 0 forest floor, 1 sand, 2 stones or wood, 3 water */
  groundKind([x, y], standingOn) {
    if (standingOn > this.land.at(x, y) + 0.03) {
      return 2;
    }
    const column = clamp(Math.trunc((x + 256) * 4), 0, 2047);
    const row = clamp(Math.trunc((y + 256) * 4), 0, 2047);
    const [sand, shingle, pebble, rock] = this.groundMix.subarray((row * 2048 + column) * 4);
    if (sand > 90) {
      return 1;
    }
    return shingle + pebble + rock > 120 ? 2 : 0;
  }

  // ---- water

  /** A crown of drops when a toy drops in, spray off the bow while it wades, a string of drips when it climbs out. */
  splashes(seconds) {
    for (let who = 0; who < 2; who++) {
      const toy = this.state[who];
      const level = this.waterLevel[who];
      const nowDeep = level < -50 ? 0 : clamp(level - (toy.center[2] - 0.12), 0, 0.24);
      const before = this.depth[who];
      this.depth[who] = nowDeep;
      this.splashPause[who] = Math.max(0, this.splashPause[who] - seconds);
      this.sloshPause[who] = Math.max(0, this.sloshPause[who] - seconds);
      if (level > -50 && nowDeep > 0.004) {
        // how wide the toy is where the water cuts it
        const reach = Math.sqrt(Math.max(0.0016, 0.0156 - Math.max(0, 0.12 - nowDeep) ** 2));
        const falling = -toy.velocity[2];
        const flow = this.water[who].flow;
        const through = [toy.velocity[0] - flow[0], toy.velocity[1] - flow[1]]; // the water may be moving too
        if (before < 0.02 && falling > 0.40 && this.splashPause[who] === 0) {
          this.dropIn(who, toy, level, reach, Math.min(3.6, falling));
        } else if (Math.hypot(...through) > 0.35) {
          this.wade(who, toy, level, reach, nowDeep, flow, through, seconds);
        }
      } else if (before > 0.012 && level > -50 && toy.velocity[2] > 0.3) {
        this.climbOut(who, toy, level);
      }
      if (nowDeep < 0.03 && this.wetness[who] > 0.2) {
        this.drip(who, toy, level, seconds);
      }
    }
  }

  addDrop(place, velocity, size, floor, splash) {
    this.addMote({ place, velocity, size, kind: DROP, life: 1.6, floor, splash });
  }

  addMist(place, velocity, size) {
    this.addMote({
      place, velocity, size, turn: randomBetween(0, 6), spin: randomBetween(-1, 1), kind: MIST,
      life: randomBetween(0.35, 0.7), floor: place[2] - 0.05,
    });
  }

  /** mostly tiny ones, now and then a big one */
  static dropSize() {
    return 0.0013 + 0.0060 * Math.random() ** 4;
  }

  /** dropping in: a crown of drops, a thin sheet of water between them, and mist */
  dropIn(who, toy, level, reach, force) {
    const between = randomBetween;
    const [x, y] = toy.center;
    const [speedX, speedY] = toy.velocity;
    this.splashPause[who] = 0.22;
    const amount = clamp((level - this.land.at(x, y)) / 0.09 + 0.25, 0.1, 1);
    this.landed(who, force * 1.15, 3);
    this.drops.push([x, y, 0.13, 0.016 * force * amount]);
    /** a point on a ring round the toy, and a speed away from it */
    const onRing = (angle, radius, height) => [
      x + Math.cos(angle) * radius, y + Math.sin(angle) * radius, level + height];
    const outward = (angle, speed, upwards) => [
      Math.cos(angle) * speed + speedX * 0.35, Math.sin(angle) * speed + speedY * 0.35, upwards];
    // the crown has lobes
    const lobeAt = (angle) => 0.72 + 0.28 * Math.sin(angle * 7 + who * 2 + x * 9);
    const count = Math.max(1, Math.trunc((50 + force * 130) * amount));
    for (let i = 0; i < count; i++) {
      const angle = i / count * 6.2832 + between(-0.12, 0.12);
      const lobe = lobeAt(angle);
      this.addDrop(
        onRing(angle, reach + 0.015 + between(0, 0.02), 0.004),
        outward(angle, force * between(0.30, 0.72) * between(0.55, 1) * lobe,
          (0.35 + force * (0.45 + 0.85 * Math.random() ** 1.8)) * lobe),
        Game.dropSize() * (1 + 0.35 * amount), level, i % 3 === 0);
    }
    const sheets = Math.trunc(16 + 9 * force);
    for (let i = 0; i < sheets; i++) {
      const angle = i / sheets * 6.2832 + between(-0.1, 0.1);
      const lobe = lobeAt(angle);
      this.addMote({
        place: onRing(angle, reach + 0.012, 0.010),
        velocity: outward(angle, force * 0.34 * lobe, (0.30 + force * 0.55) * lobe),
        size: between(0.012, 0.022) * (0.6 + 0.4 * amount), kind: SHEET, life: between(0.20, 0.34), floor: level,
      });
    }
    for (let i = 0; i < Math.trunc(7 * force * amount); i++) {
      const angle = between(0, 6.2832);
      const speed = force * between(0.2, 0.4);
      this.addMist(
        onRing(angle, reach + 0.02, 0.02),
        [Math.cos(angle) * speed, Math.sin(angle) * speed, force * between(0.2, 0.45)], between(0.030, 0.060));
    }
  }

  /** pushing through the water: spray off the bow */
  wade(who, toy, level, reach, nowDeep, flow, through, seconds) {
    const between = randomBetween;
    const [x, y] = toy.center;
    const speed = Math.hypot(...through);
    const due = Math.min(380, 90 * speed * speed + 60 * speed) * Math.min(1, nowDeep / 0.05);
    this.dropsDue[who] = Math.min(this.dropsDue[who] + seconds * due, 40);
    while (this.dropsDue[who] > 1) {
      this.dropsDue[who] -= 1;
      const angle = Math.atan2(through[1], through[0]) + between(-1.35, 1.35);
      const cosine = Math.cos(angle);
      const sine = Math.sin(angle);
      const push = speed * between(0.25, 0.75);
      this.addDrop(
        [x + cosine * (reach + 0.012), y + sine * (reach + 0.012), level + 0.006],
        [cosine * push * 0.75 + flow[0] * 0.5 + toy.velocity[0] * 0.35,
          sine * push * 0.75 + flow[1] * 0.5 + toy.velocity[1] * 0.35, push * between(0.8, 2.1) + 0.40],
        Game.dropSize(), level, Math.random() < 0.4);
      if (speed > 1.1 && Math.random() < 0.10) {
        this.addMist(
          [x + cosine * (reach + 0.02), y + sine * (reach + 0.02), level + 0.02],
          [cosine * push * 0.5, sine * push * 0.5, 0.35], between(0.015, 0.035));
      }
    }
    if (this.sloshPause[who] === 0 && speed > 0.55) {
      this.sloshPause[who] = between(0.20, 0.34);
      this.sloshing(who, Math.min(2.6, speed));
    }
  }

  /** climbing out: water runs off */
  climbOut(who, toy, level) {
    const between = randomBetween;
    for (let i = 0; i < 16; i++) {
      const angle = between(0, 6.2832);
      const radius = between(0.03, 0.11);
      const velocity = scale(toy.velocity, between(0.25, 0.75));
      const outward = between(0, 0.25);
      velocity[0] += Math.cos(angle) * outward;
      velocity[1] += Math.sin(angle) * outward;
      this.addDrop(add(toy.center, [Math.cos(angle) * radius, Math.sin(angle) * radius, -between(0.06, 0.12)]), velocity,
        Game.dropSize(), level, true);
    }
    if (this.sloshPause[who] === 0) {
      this.sloshPause[who] = 0.2;
      this.sloshing(who, 0.6);
    }
  }

  /** soaked fur drips */
  drip(who, toy, level, seconds) {
    const between = randomBetween;
    const shaken = lengthOf(toy.velocity) > 0.5 ? 2.2 : 1;
    this.dropsDue[who] = Math.min(this.dropsDue[who] + seconds * 15 * (this.wetness[who] - 0.2) * shaken, 40);
    while (this.dropsDue[who] > 1) {
      this.dropsDue[who] -= 1;
      const angle = between(0, 6.2832);
      const radius = between(0.05, 0.12);
      this.addDrop(add(toy.center, [Math.cos(angle) * radius, Math.sin(angle) * radius, -between(0.02, 0.10)]),
        scale(toy.velocity, 0.7), between(0.0011, 0.0026), level, true);
    }
  }

  // ---- needles, sand and dust

  /** everything small that flies: kicked up by landings, falling from the trees, hanging in the light */
  moveMotes(seconds) {
    for (let who = 0; who < 2; who++) {
      const toy = this.state[who];
      const speed = -this.fallSpeed[who];
      if (toy.touching && !this.wasTouching[who] && speed > 0.45) {
        this.kickUp(who, toy, speed);
      }
      this.scratchBark(toy, seconds);
      this.wasTouching[who] = toy.touching;
      this.fallSpeed[who] = toy.touching ? 0 : toy.velocity[2];
    }
    this.fillTheAir(seconds);
    this.motes = this.motes.filter((mote) => this.moveMote(mote, seconds));
    this.art.bits = this.motes.map((mote) => this.drawnMote(mote));
  }

  /** a landing throws up needles, leaves or sand */
  kickUp(who, toy, speed) {
    const between = randomBetween;
    const inWater = toy.wet > 0.15 || this.depth[who] > 0.015;
    if (inWater) {
      return; // splashes() takes care of that
    }
    const isUp = toy.pose !== 0; // on a limb or a trunk
    const floor = isUp ? toy.center[2] - 0.10 : toy.ground;
    const ground = isUp ? 2 : this.groundKind(toy.center, toy.ground);
    this.landed(who, speed, ground);
    const count = isUp ? 6 : ground === 2 ? 2 : Math.trunc(Math.min(26, 5 + speed * 7));
    for (let i = 0; i < count; i++) {
      const angle = between(0, 6.283);
      const radius = between(0.07, 0.15);
      const outward = between(0.15, 0.55) * speed * 0.5;
      const kind = ground === 1 ? SAND : Math.random() < 0.72 ? NEEDLE : LEAF;
      const sizes = { [NEEDLE]: [0.006, 0.012], [LEAF]: [0.004, 0.009], [SAND]: [0.0008, 0.002] }[kind];
      this.addMote({
        place: [toy.center[0] + Math.cos(angle) * radius, toy.center[1] + Math.sin(angle) * radius, floor + 0.012],
        velocity: [
          Math.cos(angle) * outward + toy.velocity[0] * 0.25, Math.sin(angle) * outward + toy.velocity[1] * 0.25,
          between(0.2, 1) * speed * 0.55],
        size: between(...sizes), turn: between(0, 6), spin: between(-14, 14), kind, life: between(1.2, 2.6),
      });
    }
  }

  /** claws on bark: crumbs of it rain down */
  scratchBark(toy, seconds) {
    const between = randomBetween;
    if (toy.pose !== 1 || lengthOf(toy.velocity) < 0.25 || Math.random() > seconds * 14) {
      return;
    }
    const alongBark = normalize([-toy.wall[1], toy.wall[0], 0.001]);
    const place = add(addScaled(toy.center, toy.wall, -0.09), [0, 0, between(-0.09, 0.05)]);
    this.addMote({
      place: addScaled(place, alongBark, between(-0.09, 0.09)),
      velocity: addScaled(scale(toy.wall, between(0.1, 0.4)), alongBark, between(-0.15, 0.15)),
      size: between(0.002, 0.006), turn: between(0, 6), spin: between(-14, 14), kind: LEAF, life: between(1.2, 2.4),
    });
  }

  /** needles that let go up in the trees, and dust hanging where the light comes through */
  fillTheAir(seconds) {
    const between = randomBetween;
    if (this.motes.length >= 420) {
      return;
    }
    const middle = this.state[this.who].center;
    const inForest = middle[0] > 0;
    if (inForest && Math.random() < seconds * 5) {
      this.addMote({
        place: add(middle, [between(-3, 3), between(-3, 3), between(1.5, 2.6)]), velocity: [0.1, 0, -0.45],
        size: between(0.006, 0.010), turn: between(0, 6), spin: between(-5, 5), kind: NEEDLE, life: 7, sway: 1,
      });
    }
    if (Math.random() < seconds * 26) {
      this.addMote({
        place: add(middle, [between(-2.6, 2.6), between(-2.6, 2.6), between(0, 1.5)]),
        velocity: [between(-0.02, 0.05), between(-0.03, 0.03), between(-0.02, 0.03)],
        size: between(0.0007, 0.0016), kind: DUST, shade: 0, life: between(4, 8), sway: 0.3,
      });
    }
  }

  /** moves one of them; false if it is gone */
  moveMote(mote, seconds) {
    const { place, velocity, kind } = mote;
    const isWater = kind === DROP || kind === SHEET;
    mote.age += seconds;
    if (mote.age > mote.life) {
      return false;
    }
    if (kind === DUST) {
      velocity[0] += Math.sin(this.time * 0.7 + place[1] * 3) * seconds * 0.02;
    } else if (mote.sway === 0) {
      const weight = kind === NEEDLE || kind === LEAF ? 0.55 : kind === MIST ? 0.22 : 1;
      const drag = { [DROP]: 0.5, [MIST]: 3.4, [SAND]: 1.6 }[kind] ?? 3.2;
      velocity[2] -= 9.8 * seconds * weight;
      const slower = Math.max(0, 1 - drag * seconds);
      velocity[0] *= slower;
      velocity[1] *= slower;
      velocity[2] *= slower;
    } else {
      velocity[0] = 0.12 + 0.25 * Math.sin(this.time * 1.7 + mote.turn);
      velocity[1] = 0.2 * Math.cos(this.time * 1.3 + mote.turn);
    }
    place[0] += velocity[0] * seconds;
    place[1] += velocity[1] * seconds;
    place[2] += velocity[2] * seconds;
    mote.turn += mote.spin * seconds;
    if (kind !== DUST) {
      const ground = this.land.at(place[0], place[1]) + 0.002;
      if (isWater && mote.floor > ground && place[2] < mote.floor && velocity[2] < 0) {
        if (mote.splash && this.drops.length < 60) { // back in the water: a small ring
          this.drops.push([place[0], place[1], 0.026 + mote.size * 5, Math.min(0.022, 0.004 + mote.size * 1.6)]);
        }
        mote.age = mote.life;
      } else if (place[2] < ground) {
        place[2] = ground;
        velocity.fill(0);
        mote.spin = 0;
        if (isWater) {
          mote.age = mote.life;
        }
      }
    }
    return true;
  }

  /** the numbers for the shader: place, size | turn, kind, shade, how solid | velocity, 0. They fade in and out */
  drawnMote({ place, velocity, size, turn, kind, shade, age, life, floor }) {
    const appears = { [DUST]: 1, [DROP]: 60, [SHEET]: 60 }[kind] ?? 20;
    let solid = Math.min(1, age * appears) * Math.min(1, (life - age) * (kind === DUST ? 1 : 2.5));
    let sizeNow = size;
    if (kind === MIST) {
      sizeNow = size * (1 + age * 3);
      solid *= 0.10 * clamp((place[2] - floor) / sizeNow - 0.4, 0, 1);
    } else if (kind === SHEET) {
      sizeNow = size * (0.7 + age * 2.2);
    }
    return [...place, sizeNow, turn, kind, shade, solid, ...velocity, 0];
  }
}
