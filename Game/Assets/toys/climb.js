/* Up in the trees: climbing, sitting on a limb, and gliding down like a flying squirrel.

   Each toy has a Climber. Most of the time its pose is `ground` and play.js moves the toy about as usual. In the other
   poses the Climber takes over:

     climb   It goes up a trunk or a rock face like a squirrel: tummy on the bark, nose where it is going, in little
             hops. For the soft body the wall is simply a floor that stands upright: "down" points into the bark. Every
             hop has the same steps as one on the ground: gather, leap, settle; and `cling` while it rests.
     swing   A short arc through the air that ends on a limb.
     perch   It sits on a limb. A round plush would roll off, so it is gently kept above the middle of the limb. It gets
             along it in hops, wobbles, and has its own ideas of what to do up there, see "what they get up to".
     glide   Stretched out flat with its four corners pulled wide, it sails forward and slowly sinks.

   What the toy should do comes in as `orders`, for yours from the keys and for the other one from `accompany`:
     x, y     where to go, seen from above (a direction, 0 0 for nowhere)
     right    the same as the stick feels it: to the right on the wall ...
     up       ... and up it
     run      in a hurry
     jump     the jump key was pressed just now
     held     it is being held down */
(() => {
'use strict';
const {hypot, min, max, abs, exp, sin, cos, atan2, acos, sqrt, PI, random} = Math;
const GRAVITY = Plush.GRAVITY;
const POSE = {ground: 0, climb: 1, perch: 2, glide: 3, swing: 4};
const TIP = {none: 0, climb: 1, branch: 2, leap: 3, glide: 4};  // what the jump key would do now, for the hint on screen
const UP = [0, 0, 1];
const FALLING = [0, 0, -GRAVITY];

const clamp = (x, low, high) => max(low, min(high, x));
const between = (a, b) => a + random() * (b - a);
const oneOf = (...things) => things[random() * things.length | 0];
const wrap = angle => atan2(sin(angle), cos(angle));
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const minus = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
/** a + b * much */
const plus = (a, b, much = 1) => [a[0] + b[0] * much, a[1] + b[1] * much, a[2] + b[2] * much];
const unit = a => {
  const length = hypot(...a) || 1;
  return [a[0] / length, a[1] / length, a[2] / length];
};
/** how much of the way to go in this frame, to get there at `rate` per second */
const soon = (step, rate) => 1 - exp(-step * rate);

// One hop up a trunk: how far it goes (metres), and how long it flies, crouches before it and settles after it (seconds)
const CLIMB_HOP = {reach: .25, flight: .21, gather: .085, settle: .07};
const CLIMB_HOP_FAST = {reach: .36, flight: .21, gather: .045, settle: .03};
const SEAT_APART = .27;  // two toys side by side on a limb

// One hop along a limb. Bu bounces; Pum waddles, with lower and shorter hops, and rolls from side to side.
// roll: how far it leans over, in radians. The rest as above
const LIMB_HOP = {
  Bu: {reach: .18, flight: .25, gather: .075, settle: .07, roll: .10},
  Pum: {reach: .13, flight: .17, gather: .060, settle: .06, roll: .22},
};
const LIMB_HOP_FAST = {
  Bu: {reach: .28, flight: .25, gather: .04, settle: .03, roll: .12},
  Pum: {reach: .21, flight: .18, gather: .03, settle: .03, roll: .26},
};
const LEAPFROG = .43;  // seconds in the air: enough to clear the other one

// What they get up to on a limb: how long it takes (seconds) and how likely it is, alone and next to the other one
const PLAYS = {
  look: {lasts: 2.2, alone: 2, together: 1},  // what's over there?
  trick: {lasts: 1.8, alone: 2.5, together: 1.8},  // waves, stretches, shakes itself ...
  wobble: {lasts: 1.5, alone: 1.4, together: 1},  // whoa, whoa ... phew
  peer: {lasts: 2.3, alone: 2.2, together: 1.4},  // leans out and looks down
  bounce: {lasts: 2.6, alone: 1.4, together: 2.8},  // hops on the spot, and the limb throws the other one up
  sing: {lasts: 1.3, alone: 1.3, together: 2},  // three notes, and the other one answers
  doze: {lasts: 5.5, alone: .7, together: .9},  // nods off, against the other one if it is there
  dangle: {lasts: 9, alone: 1.2, together: 1.2},  // slips, hangs upside down, and swings up again
  nudge: {lasts: .8, alone: 0, together: 1.8},  // hey, you
  snuggle: {lasts: 4.2, alone: 0, together: 2.4},  // heads together
};

// gliding, in metres a second: forwards and down
const GLIDE = {
  cruise: {speed: 3.4, sink: 1.05},
  dive: {speed: 5.0, sink: 1.9},  // stick forwards
  float: {speed: 2.1, sink: .95},  // stick back
  steep: {speed: 1.9, sink: 2.3},  // only the other toy, when you are right below it
};

class Climber {
  constructor(toy) {
    this.toy = toy;
    this.reset();
    this.#findCorners();
  }

  reset() {
    this.pose = POSE.ground;
    this.time = 0;  // seconds in this pose
    this.isYours = false;  // do you steer it? play.js keeps this up to date
    this.rest = this.toy.body.seatedCenter[2];  // its middle is this far from what it sits on
    this.girth = this.#howWide();  // and this far from what it leans on with its side
    this.tip = TIP.none;
    this.notBefore = 0;  // no new grip until then
    this.reachesUntil = 0;  // you have just pressed the jump key: it grabs the next wall it meets until then
    this.leftTree = null;  // the tree it has just jumped off ...
    this.leftAt = -9;  // ... and when
    // climbing
    this.tree = null;  // the tree it climbs, or null for a rock
    this.normal = [1, 0, 0];  // which way is away from the wall
    this.hop = {stage: 'cling', time: 0};  // cling (or sit), gather, leap or settle
    this.nose = [0, 1];  // where its nose points on the wall: right, up
    this.side = 1;  // every hop goes a little to the other side
    this.splat = 0;  // how flat it is squashed from landing, 1 ... 0
    this.sagged = 0;  // so far its weight has pulled it down since it last hitched itself up, in metres
    this.hopsSinceSlip = 0;
    this.peek = 0;  // looking round while it rests: how far its nose is turned aside
    this.nextPeek = 0;
    this.leaving = false;  // is crouching for the jump off
    this.lostGrip = 0;
    this.mirrored = 1;  // -1 while you look at the climber from the far side of the trunk
    // on a limb
    this.limb = null;
    this.along = 0;  // where on the limb it wants to be, in metres
    this.idle = 0;  // seconds without an order
    this.pressing = 0;  // seconds of pushing against the trunk
    this.stickHeld = false;  // the stick has not been let go since it sat down
    this.pushes = 0;  // you steer it this way along the limb: 1 outwards, -1 to the trunk
    this.goal = null;  // where on the limb it is hopping to by itself
    this.hurries = false;
    // how far it leans, see #balance. extra: its flat bottom wants to lie flat, so it takes this much more to get there
    this.lean = {along: {at: 0, speed: 0, goal: 0, extra: 0}, across: {at: 0, speed: 0, goal: 0, extra: 0}};
    this.outlook = 1;  // it sits across the limb and looks out to this side of it: 1 or -1
    this.turned = 0;  // ... and turns its head this far aside
    this.lookAt = null;  // what it looks at, or null for nothing special
    this.nextLook = 0;
    this.play = null;  // what it is up to: {kind, time, lasts, side}
    this.lastPlay = '';
    this.answer = null;  // what it will do in reply to the other one: {kind, at}
    this.bounces = 0;  // so many hops on the spot are still to come
    this.dangle = null;  // it hangs from the limb: {angle, speed, time, stage}
    this.shaken = 0;  // seconds until the limb throws it up, 0 for never
    this.likes = SEAT_APART;  // how far from you it wants to sit just now
    this.nextWhim = 0;  // when it changes its mind about that
    this.nextAntic = 0;
    this.path = null;  // of a swing
    // gliding
    this.air = {speed: 0, sink: 0, heading: 0, turn: 0};
    this.spread = 0;  // 0 ... 1: how far its corners are pulled out
    // the other toy
    this.patience = 0;  // how long until it comes after you
    this.chases = false;  // it has jumped after you
    this.lane = 1;  // which side of you it likes: -1 or 1
    this.detour = 0;  // seconds of going round something on the way to your tree
    this.stays = false;  // you left it sitting up here on purpose (you switched to the other toy)
    this.toy.body.gravity = FALLING.slice();
  }

  get isUp() { return this.pose !== POSE.ground; }

  /** the tree it is on, climbing or sitting */
  get home() { return this.limb ? this.limb.tree : this.pose === POSE.climb ? this.tree : null; }

  /** the tree it is jumping off right now with its arms about to open: its limbs shall not catch it again */
  get leaves() {
    const isGliding = this.pose === POSE.glide || this.pose === POSE.ground && this.wantsToGlide;
    return isGliding && this.toy.brain.time < this.leftAt + 1.8 ? this.leftTree : null;
  }

  /** height of its middle above the land */
  get altitude() {
    const {body, ground} = this.toy;
    return body.center[2] - ground.landAt(body.center[0], body.center[1]);
  }

  #enter(pose) {
    this.pose = pose;
    this.time = 0;
    this.idle = 0;
    this.pressing = 0;
    this.leaving = false;
    this.lostGrip = 0;
    this.play = this.dangle = this.goal = null;
    this.pushes = 0;
    if (pose !== POSE.perch && pose !== POSE.swing) this.limb = null;
    this.toy.body.gravity = FALLING.slice();
    if (pose !== POSE.ground) {
      this.toy.down = false;
      this.toy.tipTime = this.toy.rising = 0;
      this.toy.jumpWish = 0;
    }
  }

  /** let go of everything and be an ordinary toy again */
  release(pause = .35) {
    this.#enter(POSE.ground);
    this.notBefore = this.toy.brain.time + pause;
    this.toy.balanceUntil = Climber.now + 2;
  }

  /** Opens the arms for a glide and folds them up again after it. play.js calls this for both toys in every frame,
      whoever moves them: `update` alone won't do, because the other toy only gets there while it is up in a tree. */
  moveArms(step) {
    this.spread += ((this.pose === POSE.glide ? 1 : 0) - this.spread) * soon(step, 14);
  }

  /** One frame. Returns true if the Climber has moved the toy, so that nobody else should. */
  update(step, orders) {
    const {toy} = this;
    this.time += step;
    this.tip = TIP.none;
    this.wantsToGlide = orders.held;
    if (this.isUp && this.pose !== POSE.climb && toy.wet > .35) this.release();
    switch (this.pose) {
      case POSE.climb: this.#climb(step, orders); break;
      case POSE.swing: this.#swing(step); break;
      case POSE.perch: this.#perch(step, orders); break;
      case POSE.glide: this.#glide(step, orders); break;
      default: return this.#onGround(step, orders);
    }
    this.toy.keepStill();
    return true;
  }

  /* ==== turning and shoving ==== */

  /** Turns the toy so that the top of its head points along `up` and its face along `ahead` (null: no matter).
      Returns how far the face still has to turn. */
  #turnTo(step, up, ahead, strength = 1) {
    const {body, brain} = this.toy;
    const tilt = cross(body.up, up), size = hypot(...tilt), angle = atan2(size, dot(body.up, up));
    let left = 0;
    let spin = size > 1e-4 ? tilt.map(q => q / size * angle * 10) : angle > 1 ? unit(cross(up, [.3, .8, .5])).map(q => q * 8) : [0, 0, 0];
    if (ahead) {
      const face = brain.facing(), flat = minus(face, up.map(q => q * dot(face, up)));
      const goal = minus(ahead, up.map(q => q * dot(ahead, up)));
      if (hypot(...flat) > .15 && hypot(...goal) > .15) {
        left = atan2(dot(cross(flat, goal), up), dot(flat, goal));
        spin = plus(spin, up, clamp(left * 7, -7, 7));
      }
    }
    const share = min(1, step * 13 * strength);
    body.push([0, 0, 0], spin.map((q, i) => (clamp(q, -14, 14) - body.spin[i]) * share));
    return abs(left);
  }

  /* ==== on the ground, or in the air after a jump ==== */

  #onGround(step, orders) {
    const {toy} = this, {body, brain, ground} = toy, {time: now} = brain;
    if (toy.down || toy.rising > 0 || toy.sniffing || toy.meal && !toy.meal.loose) return false;
    const moving = hypot(orders.x, orders.y) > .1, flying = !body.touching && brain.air > .10;

    // it came down on a limb, or is about to
    if (body.touches[2] > 2 && now > this.notBefore) {
      const limb = this.#limbBelow(.30);
      if (limb) {
        this.#sitDown(limb, limb.closest(...body.center).s);
        return true;
      }
    }
    if (flying && body.velocity[2] < .3 && now > this.notBefore) {
      const limb = this.#limbBelow(.42);
      if (limb) {
        this.#startSwing(limb, limb.closest(...body.center).s);
        return true;
      }
    }

    // is there something to climb right in front of it?
    if (now < this.notBefore) return false;
    const way = moving ? unit([orders.x, orders.y, 0]) : unit([cos(toy.heading()), sin(toy.heading()), 0]);
    if (orders.jump) this.reachesUntil = now + .6;
    const wall = this.#findWall(way);
    if (wall) {
      this.tip = TIP.climb;
      const catches = flying && orders.held && moving;  // jumped at it with the key still down
      if (now < this.reachesUntil || catches) {
        this.#grab(wall, hypot(...body.velocity));
        return true;
      }
    }

    // past the top of a jump with the key still held (or pressed once more): out go the arms
    const high = this.altitude > .32 && toy.wet < .3;
    if (flying && high && (orders.held && body.velocity[2] < .5 && brain.air > .16 || orders.jump)) {
      this.#startGlide(orders);
      return true;
    }
    if (flying && this.altitude > 1.2) this.tip = TIP.glide;
    return false;
  }

  /** a limb whose upper side is close below the toy's middle */
  #limbBelow(reach) {
    const {body, ground} = this.toy, [x, y, z] = body.center;
    let best = null, nearest = reach;
    for (const tree of ground.near) {
      if (tree === this.leaves) continue;
      for (const limb of tree.limbs) {
        const {s, distance} = limb.closest(x, y, z);
        if (distance > nearest || s < limb.first - .15 || s > limb.last + .12 || z < limb.at(s).z + .03) continue;
        nearest = distance;
        best = limb;
      }
    }
    return best;
  }

  /* ==== walls ==== */

  /** Something to climb in this direction: a trunk, or a rock face too high to hop onto. */
  #findWall(way) {
    const {body, ground} = this.toy, c = body.center;
    let best = null;
    for (const tree of ground.trunks) {
      if (c[2] > tree.top - .2 || !tree.feel(...c, null, this.rest + .20)) continue;
      const normal = [tree.nx, tree.ny, tree.nz];
      if (dot(normal, way) > -.35 || best && best.distance < tree.distance) continue;
      best = {tree, normal, distance: tree.distance};
    }
    if (best) return best;

    const foot = c[2] - this.rest, ahead = this.#ray(c, way, .36), higher = this.#ray(plus(c, UP, .30), way, .44);
    if (ahead === null || higher === null) return null;
    const top = ground.height(c[0] + way[0] * (ahead + .10), c[1] + way[1] * (ahead + .10), c[2]);
    if (top - foot < .55) return null;  // a hop will do
    const felt = this.#feelRock(way.map(q => -q));
    return felt && felt.normal[2] < .6 ? {tree: null, ...felt} : null;  // on a gentle slope it can walk
  }

  /** how far it is from a point to something solid in the grid of heights, or null */
  #ray(from, way, longest) {
    const {ground} = this.toy;
    for (let far = 0; far <= longest; far += .02) {
      if (ground.hitGrid(from[0] + way[0] * far, from[1] + way[1] * far, from[2] + way[2] * far)) return far;
    }
    return null;
  }

  /** Feels a rock face with five fingers: straight in, to both sides, above and below. From how far each one gets
      comes the way the rock is tilted. */
  #feelRock(normal) {
    const c = this.toy.body.center, into = normal.map(q => -q), [right, upwards] = this.#axes(normal), far = .5;
    const middle = this.#ray(c, into, far);
    const finger = (axis, by) => this.#ray(plus(c, axis, by), into, far) ?? far;
    const sideways = (finger(right, .08) - finger(right, -.08)) / .16;
    const steep = (finger(upwards, .10) - finger(upwards, -.10)) / .20;
    if (middle === null && steep <= 0) return null;
    return {
      normal: unit(plus(plus(normal, right, clamp(sideways, -1, 1)), upwards, clamp(steep, -1.3, 1.3))),
      distance: middle ?? far,
    };
  }

  /** the two directions along a wall: to the right for somebody who looks at it, and up */
  #axes(normal) {
    let right = cross(UP, normal);
    right = hypot(...right) > .05 ? unit(right) : [1, 0, 0];
    return [right, cross(normal, right)];
  }

  /* ==== climbing ==== */

  #grab({tree, normal, distance}, speed) {
    const {toy} = this, {body, brain} = toy;
    this.#enter(POSE.climb);
    this.tree = tree;
    this.normal = normal;
    this.nose = [0, 1];
    this.sagged = this.hopsSinceSlip = this.peek = 0;
    // From the ground it hops onto the wall. When it comes flying it goes splat and slides down a bit
    this.splat = speed > 2 ? 1 : 0;
    this.hop = speed > 2 ? {stage: 'settle', time: 0, lasts: .30, slide: .30} :
        {stage: 'leap', time: 0, way: [0, 1], reach: .20, flight: .22, run: false};
    brain.act = null;
    brain.stir();
    brain.flick(speed > 2 ? -9 : 6);
    body.push(body.velocity.map(v => -v * .8), body.spin.map(q => -q * .7));
    if (speed > 2) {
      brain.voice.thump(speed);
      brain.voice.oof(1.5);
      brain.feel('oof', .3);
      brain.nextMood = 'joy';
    } else {
      brain.voice.eep();
      brain.feel('joy', .8);
    }
    this.#scuff(.08);
  }

  /** claws on bark */
  #scuff(volume) {
    const {voice} = this.toy.brain;
    voice.puff(volume, between(2300, 3400), .05, 0, .9, true);
    voice.puff(volume * .7, between(1500, 2300), .06, .035, .9, true);
  }

  #climb(step, orders) {
    const {toy, tree} = this, {body, brain, ground} = toy, c = body.center;

    // where is the bark?
    let distance = .5;
    if (tree) {
      tree.feel(...c, null, 9);
      distance = tree.distance;
      this.normal = unit([tree.nx, tree.ny, clamp(tree.nz, -.35, .35)]);
    } else {
      const felt = this.#feelRock(this.normal);
      if (felt) {
        distance = felt.distance;
        this.normal = unit(plus(this.normal, minus(felt.normal, this.normal), soon(step, 9)));
      }
    }
    const {normal} = this, [right, upwards] = this.#axes(normal);
    const flat = dot(body.up, normal);  // 1: its tummy is on the bark, 0: it stands beside it
    const snug = hypot(this.rest * flat, this.girth * .88 * sqrt(max(0, 1 - flat * flat)));
    this.lostGrip = distance > snug + .22 ? this.lostGrip + step : 0;
    if (this.lostGrip > .5) return this.release(.1);
    if (!tree && normal[2] > .72) return this.#stepOff(true);  // over the top edge: it can stand here

    if (this.leaving) {  // crouched, and now it lets go
      // No new hold before it has fallen below where it was: or it could jump up any wall, off and on, off and on
      if (!brain.act || brain.act.started) this.release(.8);
      return;
    }

    let goRight = clamp(orders.right, -1, 1), goUp = clamp(orders.up, -1, 1);
    const wantsUp = goUp > .3;
    if (tree && c[2] > tree.top) goUp = min(goUp, 0);  // the crown is too thick from here on
    const branch = tree && this.#branchNearby(c, right);
    if (branch) {
      const {limb, aside, above} = branch;
      if (abs(aside) < .75 && above < .55 && above > -.5) this.tip = TIP.branch;
      // it grows right where the toy wants to go: up onto it, or on the way down round it
      const inTheWay = abs(aside) < .34 && above > -.05 && above < .42 && wantsUp ||
          abs(above) < .22 && abs(aside) < .44 && goRight * aside > .1;
      if (inTheWay || orders.jump && this.tip === TIP.branch) return this.#startSwing(limb, limb.first + .05);
      // nearly below it and going straight up: it heads for the limb by itself
      if (wantsUp && abs(goRight) < .1 && abs(aside) < .60 && above > .1) goRight = clamp(aside * 1.6, -.6, .6);
      if (goUp < -.2 && abs(aside) < .36 && above < 0 && above > -.5) {
        goRight = aside > 0 ? -1 : 1;
        goUp *= .25;
      }
    }
    if (this.tip === TIP.none) this.tip = TIP.leap;
    if (orders.jump && this.time > .15) return this.#leapOff(right, orders);

    // back at the foot of it, or down in the water
    if (toy.wet > .6 && goUp < -.2) return this.#stepOff(false);
    const feet = c[2] - ground.landAt(c[0] + normal[0] * .05, c[1] + normal[1] * .05);
    if (feet < .21 && goUp < -.2 || feet < .16 && this.time > .8 && goUp < .1) return this.#stepOff(false);

    this.idle = hypot(goRight, goUp) > .1 ? 0 : this.idle + step;
    const slide = this.#nextStage(step, goRight, goUp, orders.run);

    // How fast along the wall: in the air quicker at first and slower towards the top of the hop, the way real things fly
    const {hop} = this, inTheAir = hop.stage === 'leap';
    let wanted = UP.map(q => -q * slide);
    if (hop.stage === 'gather') {
      wanted = plus(right.map(q => -q * hop.way[0] * .10), upwards, -hop.way[1] * .10);  // draws back a little
    } else if (inTheAir) {
      const pace = hop.reach / hop.flight * (1 - (hop.time / hop.flight - .5) * hop.way[1] * .7);
      wanted = plus(right.map(q => q * hop.way[0] * pace), upwards, hop.way[1] * pace);
    }
    const v = body.velocity, outwards = dot(v, normal), along = minus(v, normal.map(q => q * outwards));
    let shove = minus(wanted, along).map(q => q * min(1, step * (inTheAir ? 26 : 20)));
    const gap = distance - snug;
    if (!inTheAir && gap > .01) shove = plus(shove, normal, (-min(1.6, gap * 9) - outwards) * min(1, step * 12));
    body.push(shove, [0, 0, 0]);

    // "down" is into the wall, with some of its real weight left, so that it hangs from the bark a bit
    body.gravity = plus(normal.map(q => -q * GRAVITY * (inTheAir ? 1 : .7)), UP, inTheAir ? 0 : -GRAVITY * .16);
    this.splat *= exp(-step * 9);

    this.#pointNose(step, right, upwards);
    if (this.idle > 4 && brain.time > this.nextAntic) this.#calmAntic();
  }

  /** Goes on to the next stage of the hop when it is time. Returns how fast it slips down the bark right now. */
  #nextStage(step, goRight, goUp, run) {
    const {hop, toy} = this, {body, brain} = toy, effort = min(1, hypot(goRight, goUp));
    hop.time += step;
    switch (hop.stage) {
      case 'gather':
        if (hop.time > hop.lasts) this.#spring();
        return 0;

      case 'leap': {
        const outwards = dot(body.velocity, this.normal), isBack = body.touching > 2 && outwards < .15;
        if (hop.time > hop.flight * .7 && isBack || hop.time > hop.flight * 2) this.#touchDown();
        return 0;
      }

      case 'settle':
        if (hop.time < hop.lasts) return hop.slide * (1 - hop.time / hop.lasts * .5);
        if (effort > .1) {
          this.#gather(goRight, goUp, run);
        } else {
          this.hop = {stage: 'cling', time: 0};
        }
        return 0;

      default: {  // cling
        if (effort > .1) {
          this.#gather(goRight, goUp, run);
          return 0;
        }
        // its weight pulls it down very slowly, until it hitches itself up again
        const sag = hop.time > .5 ? .013 : 0;
        this.sagged += sag * step;
        if (this.sagged > .035) this.#hitch();
        return sag;
      }
    }
  }

  /** crouches for the next hop */
  #gather(goRight, goUp, run) {
    const effort = min(1, hypot(goRight, goUp)), like = run ? CLIMB_HOP_FAST : CLIMB_HOP;
    this.side = -this.side;
    const angle = atan2(goUp, goRight) + this.side * between(.05, .19) * effort;  // never quite straight
    const way = [cos(angle), sin(angle)], wasResting = this.hop.stage === 'cling' && this.idle === 0 && this.hop.time > .3;
    this.hop = {
      stage: 'gather', time: 0, lasts: like.gather + (wasResting ? .04 : 0), way, run,
      reach: like.reach * max(.25, effort) * between(.90, 1.10), flight: like.flight * (.7 + .3 * effort),
    };
    // Going sideways it still keeps its nose up a bit
    this.nose = [way[0], way[1] + .45 * abs(way[0])];
    this.peek = 0;
    this.sagged = 0;
  }

  /** up it goes */
  #spring() {
    const {hop, normal, toy} = this, {body, brain} = toy;
    hop.stage = 'leap';
    hop.time = 0;
    const outwards = GRAVITY * hop.flight / 2 - dot(body.velocity, normal);
    body.push(normal.map(q => q * outwards), [0, 0, 0]);
    this.#scuff(hop.run ? .035 : .025);
    brain.flick(hop.run ? 3 : 4);
    if (hop.reach > .1 && random() < .22) brain.voice.squeak([[0, 1150], [.06, 1500]], .018);
    if (brain.moodLeft <= .05) brain.feel(hop.run ? 'whee' : random() < .3 ? 'joy' : 'awake', .5);
  }

  /** Back on the bark with a squish. Once in a while it doesn't get a proper hold and slips a bit. */
  #touchDown() {
    const {hop, toy} = this, {body, brain} = toy, isBig = hop.reach > .1;
    this.splat = isBig ? .75 : .3;
    this.#scuff(isBig ? .05 : .025);
    this.hopsSinceSlip++;
    const slips = hop.way[1] > .5 && isBig && !hop.run && this.hopsSinceSlip > 6 && random() < .14;
    if (slips) {
      this.hopsSinceSlip = 0;
      this.hop = {stage: 'settle', time: 0, lasts: .42, slide: .30, slips};
      brain.feel('wow', .5);
      brain.nextMood = 'joy';
      brain.flick(9);
      brain.voice.eep();
      this.#scuff(.09);
      return;
    }
    this.hop = {stage: 'settle', time: 0, lasts: (hop.run ? CLIMB_HOP_FAST : CLIMB_HOP).settle, slide: isBig ? .12 : 0};
  }

  /** a tiny hop on the spot: it hitches itself up again, and turns its nose upwards if it was pointing sideways */
  #hitch() {
    if (this.nose[1] > -.5) this.nose = [0, 1];
    this.sagged = 0;
    this.hop = {stage: 'gather', time: 0, lasts: .10, way: [0, 1], reach: .035, flight: .11, run: false};
  }

  /** Tummy to the bark and nose where it is going. The nose goes up as it takes off and down again as it lands. */
  #pointNose(step, right, upwards) {
    const {hop, normal, toy} = this, {body, brain} = toy, resting = hop.stage === 'cling' && this.idle > .6;
    if (resting && brain.time > this.nextPeek) {  // what's over there?
      this.nextPeek = brain.time + between(1.1, 2.8);
      this.peek = this.peek ? 0 : oneOf(-1, 1) * between(.35, .75);
      if (this.peek) brain.flick(4);
    }
    const lift = hop.stage === 'gather' ? -.06 : hop.stage === 'leap' ? .50 - .72 * min(1, hop.time / hop.flight) :
        hop.slips ? .16 * sin(hop.time * 40) : resting ? .24 : .10;
    const size = hypot(...this.nose), turned = resting ? this.peek : hop.slips ? .22 * sin(hop.time * 26) : 0;
    const a = (this.nose[0] * cos(turned) + this.nose[1] * sin(turned)) / size;
    const b = (this.nose[1] * cos(turned) - this.nose[0] * sin(turned)) / size;
    const nose = plus(right.map(q => q * a), upwards, b);
    const back = plus(normal.map(q => q * cos(lift)), nose, -sin(lift));
    const left = this.#turnTo(step, unit(back), nose, 1.3);
    body.floorGrip = hop.stage === 'leap' ? .10 : left > .25 ? .05 : hop.stage === 'settle' ? .5 : .85;
    // the eyes look where the nose goes, too
    brain.gazeAt = plus(plus(body.center, nose, 2), normal, .5);
  }

  /** the nearest limb of this tree, seen from the climber: how far to the right and how far above it grows */
  #branchNearby(c, right) {
    let best = null, nearest = .95;
    for (const limb of this.tree.limbs) {
      if (!this.#isOnMySide(limb)) continue;
      const root = limb.at(.24), way = [root.x - c[0], root.y - c[1], root.z - c[2]], distance = hypot(...way);
      if (distance > nearest) continue;
      nearest = distance;
      best = {limb, aside: dot(way, right), above: way[2]};
    }
    return best;
  }

  /** does this limb grow on the side of the trunk where the climber is? */
  #isOnMySide(limb) {
    const {way} = limb.at(.24);
    return (way[0] * this.normal[0] + way[1] * this.normal[1]) / hypot(way[0], way[1]) > .30;
  }

  /** off the wall with a little hop: down at its foot, or over the top edge */
  #stepOff(overTheTop) {
    const {toy, normal} = this, {body, brain} = toy;
    this.release(.5);
    if (overTheTop) {
      body.push([-normal[0] * .3, -normal[1] * .3, .5], [0, 0, 0]);
      brain.feel('joy', 1.1);
      brain.voice.giggle();
    } else {
      // it lands on its bottom again: like a cat it twists itself the right way up in the air
      brain.act = {
        kind: 'hop', time: 0, replace: true, crouch: 0, velocity: [normal[0] * .8, normal[1] * .8, 1.7], spin: [0, 0, 0],
        quick: false, soft: true, upright: true, axis: [1, 0, 0],
      };
      brain.feel('awake', .6);
    }
  }

  /** jumps off the wall, away from it and to where the stick points */
  #leapOff(right, orders) {
    const {toy, normal} = this, {brain} = toy;
    let away = unit([normal[0], normal[1], 0]);
    away = unit(plus(away, right, clamp(orders.right, -1, 1) * .9));
    this.#hop([away[0] * 2.1, away[1] * 2.1, 2.5]);
    this.leaving = true;
  }

  /** gets ready, and up it goes with this velocity */
  #hop(velocity) {
    const {brain} = this.toy;
    this.leftTree = this.home;
    this.leftAt = brain.time;
    brain.stir();
    brain.act = {
      kind: 'hop', time: 0, replace: true, crouch: .07, squat: .74, velocity, spin: [0, 0, 0], quick: false, soft: false,
      upright: true, axis: [1, 0, 0],
    };
    brain.feel('whee', .7);
    brain.flick(9);
    if (random() < .6) brain.voice.eep();
  }

  /* ==== onto a limb ==== */

  /** An arc that ends on top of the limb, `s` metres along. From below it swings round the side of the limb. */
  #startSwing(limb, s) {
    const {body, brain} = this.toy, from = body.center.slice();
    s = clamp(s, limb.first, limb.last);
    const seat = limb.at(s), to = [seat.x, seat.y, seat.z + seat.thick + this.rest + .015];
    const aside = unit(cross(seat.way, UP)), side = dot(minus(from, to), aside);
    const fromBelow = clamp((to[2] - from[2]) / .25, 0, 1);
    const middle = plus(from, minus(to, from), .5);
    const via = plus(plus(middle, aside, (side < 0 ? -1 : 1) * .34 * fromBelow), UP, .06 + .30 * fromBelow);
    this.#enter(POSE.swing);
    this.limb = limb;
    this.along = s;
    this.path = {from, via, to, lasts: clamp(hypot(...minus(to, from)) / 1.5, .26, .62)};
    brain.act = null;
    brain.stir();
    brain.feel('whee', .6);
    brain.flick(8);
    if (fromBelow > .5) {
      brain.voice.squeak([[0, 1000], [.09, 1450], [.2, 1700]], .05);
      this.#scuff(.05);
    }
  }

  #swing(step) {
    const {path, limb} = this, {body} = this.toy, c = body.center;
    const share = min(1, this.time / path.lasts), left = 1 - share;
    const spot = [0, 1, 2].map(k => left * left * path.from[k] + 2 * left * share * path.via[k] + share * share * path.to[k]);
    const speed = [0, 1, 2].map(k => 2 * (left * (path.via[k] - path.from[k]) + share * (path.to[k] - path.via[k])) / path.lasts);
    const wanted = plus(speed.map(q => share < 1 ? q : 0), minus(spot, c), 9);
    body.gravity = [0, 0, 0];
    body.push(minus(wanted, body.velocity).map(q => q * min(1, step * 22)), [0, 0, 0]);
    this.#turnTo(step, UP, limb.at(this.along).way, .8);
    if (hypot(...minus(spot, c)) > .5 || this.time > path.lasts + .5) return this.release();  // something was in the way
    if (share >= 1 || share > .75 && body.touches[2] > 2) this.#sitDown(limb, this.along);
  }

  #sitDown(limb, s) {
    const {toy} = this, {body, brain} = toy, fall = max(0, -body.velocity[2]);
    this.#enter(POSE.perch);
    this.limb = limb;
    this.along = clamp(s, limb.first, limb.last);
    this.stickHeld = true;
    this.hop = {stage: 'settle', time: 0, lasts: .25, reach: 0};
    this.splat = .8;
    this.goal = this.play = this.answer = this.dangle = this.lookAt = null;
    this.bounces = this.shaken = this.turned = 0;
    for (const lean of [this.lean.along, this.lean.across]) {
      Object.assign(lean, {at: 0, speed: oneOf(-1, 1) * between(.8, 1.8), goal: 0, extra: 0});
    }
    this.likes = SEAT_APART;
    this.nextWhim = brain.time + between(5, 10);
    this.nextAntic = brain.time + between(.8, 2);
    this.heading = limb.at(this.along).way;
    brain.act = null;
    brain.voice.thump(.8 + fall);
    this.#scuff(.03);
    body.push(body.velocity.map((v, k) => k < 2 ? -v * .8 : -max(0, v) * .8), body.spin.map(q => -q * .6));
    if (brain.moodLeft < .4) brain.feel('joy', 1.2);
    if (random() < .6) brain.voice.giggle();
  }

  /* ==== sitting on it ==== */

  #perch(step, orders) {
    const {toy, limb} = this, {body, brain} = toy, c = body.center;
    const now = limb.closest(...c), seat = limb.at(now.s), {way} = seat, across = unit(cross(way, UP));
    this.normal = unit([way[0], way[1], 0]);  // away from the trunk
    const isPushedOff = !this.dangle && c[2] < seat.z - .06 || now.distance > (this.hop.stage === 'leap' ? .75 : .45);
    if (isPushedOff) return this.release(.6);
    if (this.leaving) {
      if (!brain.act || brain.act.started) this.release(.45);
      return;
    }
    this.tip = TIP.leap;
    if (orders.jump && this.time > .15) return this.#leapFromLimb(orders);

    // The key that brought it up here may still be down: that is no order to go on
    const pointing = hypot(orders.x, orders.y) > .1;
    if (!pointing) this.stickHeld = false;
    if (this.stickHeld) orders = {...orders, x: 0, y: 0};
    const isTold = pointing && !this.stickHeld;
    if (this.dangle) return this.#dangleOn(step, isTold, way, across);

    // which way along the limb?
    const flat = hypot(way[0], way[1]), forth = (orders.x * way[0] + orders.y * way[1]) / flat;
    this.pushes = abs(forth) > .35 ? forth > 0 ? 1 : -1 : 0;
    let wish = 0;
    if (this.pushes) {
      wish = this.pushes * 9;
      this.goal = null;
      this.hurries = orders.run;
    } else {
      if (this.isYours) this.#makeRoom();
      if (this.goal !== null) wish = clamp(this.goal, limb.first, limb.last) - this.along;
    }
    if (isTold) {
      this.play = this.answer = null;
      this.bounces = 0;
    }

    // pushing on towards the trunk: up it goes again
    this.pressing = forth < -.5 && this.along <= limb.first + .01 ? this.pressing + step : 0;
    if (this.pressing > .28) return this.#backToTrunk(c);
    // out at the tip there is nothing left to hop to
    if (forth > .5 && this.along >= limb.last - .01 && !this.play && this.hop.stage === 'sit') this.#start('wobble');

    this.#hopAlong(step, wish, across);
    const isBusy = isTold || this.hop.reach > .05 || this.play || this.goal !== null;
    this.idle = isBusy ? 0 : this.idle + step;
    if (this.play) {
      this.#playOn(step, way, across);
    } else {
      this.lean.along.goal = this.lean.across.goal = 0;
      if (this.idle > .5) this.#lookAbout();
      if (this.answer && brain.time > this.answer.at) {
        const {kind} = this.answer;
        this.answer = null;
        if (this.hop.stage === 'sit') this.#start(kind, true);
      } else if (this.idle > .7 && this.hop.stage === 'sit' && brain.time > this.nextAntic) {
        this.#antic();
      }
    }
    if (!this.dangle) this.#balance(step, seat, now.s, across);
  }

  /** Goes from hop to hop. wish: how far along the limb it still wants to go */
  #hopAlong(step, wish, across) {
    const {hop, toy, limb} = this, {body, brain} = toy;
    hop.time += step;
    this.splat *= exp(-step * 9);
    if (this.shaken > 0) {  // the other one has landed: the limb throws this one up a moment later
      this.shaken -= step;
      if (this.shaken <= 0 && hop.stage === 'sit') {
        this.shaken = 0;
        this.#takeOff({reach: 0, from: this.along, to: this.along, flight: between(.19, .25)});
        if (brain.moodLeft < .3) brain.feel(random() < .4 ? 'wow' : 'whee', .6);
        return;
      }
    }

    switch (hop.stage) {
      case 'gather':
        if (hop.time > hop.lasts) this.#takeOff(hop);
        break;

      case 'leap': {
        this.along = hop.from + (hop.to - hop.from) * min(1, hop.time / hop.flight);
        const isBack = body.touches[2] > 2 && hop.time > hop.flight * .6;
        if (isBack || hop.time > hop.flight * 1.7) this.#landOnLimb(wish);
        break;
      }

      case 'settle':
        if (hop.time < hop.lasts) break;
        this.hop = {stage: 'sit', time: 0, reach: 0};
        // fall through: maybe straight into the next hop

      default:
        if (this.bounces > 0) {
          this.bounces--;
          this.#hopOnTheSpot(.09, .29);
          this.hop.bounces = true;
        } else if (abs(wish) > .05) {
          this.#gatherOnLimb(wish);
        } else {
          this.goal = null;
          this.#sitAcross(across);
        }
    }
  }

  /** crouches for a hop along the limb, or over the other one if that sits in its way */
  #gatherOnLimb(wish) {
    const {toy, limb, along} = this, name = toy.isPum ? 'Pum' : 'Bu';
    const like = (this.hurries ? LIMB_HOP_FAST : LIMB_HOP)[name], way = wish < 0 ? -1 : 1;
    const other = toy.friend.climber, isNear = other.limb === limb && other.pose === POSE.perch && !other.dangle;
    const room = isNear ? (other.along - along) * way : -1;  // so far ahead sits the other one
    let to = along + way * min(abs(wish), like.reach * between(.88, 1.12)), {flight} = like, isOver = false;
    if (room > 0 && !this.isYours && abs(wish) > room && room < SEAT_APART * 1.5) {
      to = other.along + way * SEAT_APART;  // leapfrog
      flight = LEAPFROG;
      isOver = true;
    } else if (room > 0) {
      to = way > 0 ? min(to, other.along - SEAT_APART * .9) : max(to, other.along + SEAT_APART * .9);
    }
    to = clamp(to, limb.first, limb.last);
    const reach = abs(to - along);
    if (reach < .03 || (to - along) * way < 0) {  // no room to go on
      this.goal = null;
      return;
    }
    this.side = -this.side;
    // Moving over a little it shuffles sideways. For anything further it turns round and looks where it goes
    if (reach > .12 || abs(wish) > .2) this.heading = limb.at(along).way.map(q => q * way);
    this.hop = {
      stage: 'gather', time: 0, lasts: isOver ? .16 : like.gather, from: along, to, reach, isOver,
      flight: flight * (isOver ? 1 : .75 + .25 * min(1, reach / like.reach)),
    };
    this.turned = 0;
    this.lookAt = null;
  }

  /** up it goes, just fast enough to be back on the limb when `flight` is over */
  #takeOff(hop) {
    const {toy, limb} = this, {body, brain} = toy, rise = limb.at(hop.to).z - limb.at(hop.from).z;
    this.hop = {...hop, stage: 'leap', time: 0};
    body.push([0, 0, GRAVITY * hop.flight / 2 + rise / hop.flight - body.velocity[2]], [0, 0, 0]);
    this.#scuff(.018);
    brain.flick(hop.isOver ? 11 : 4);
    if (hop.isOver) {  // boing
      brain.feel('whee', .7);
      brain.voice.whee();
      const under = toy.friend;
      under.brain.watchUntil = under.brain.time + 1;
      under.brain.feel('wow', .7);
      under.brain.nextMood = 'joy';
      under.climber.splat = .5;  // it ducks
    } else if (hop.reach > .1 && random() < .2) {
      brain.voice.squeak([[0, 1150], [.06, 1500]], .018);
    }
    if (brain.moodLeft <= .05) brain.feel(this.hurries ? 'whee' : random() < .35 ? 'joy' : 'awake', .5);
  }

  /** Lands with a squish, leans over to one side, and the limb shakes a bit under the other one. */
  #landOnLimb(wish) {
    const {hop, toy} = this, {brain} = toy, name = toy.isPum ? 'Pum' : 'Bu';
    const like = (this.hurries ? LIMB_HOP_FAST : LIMB_HOP)[name], much = hop.isOver || hop.bounces ? 1 : .6;
    this.along = hop.to;
    this.splat = much;
    this.lean.across.speed += this.side * like.roll * (hop.reach > .05 ? 11 : 4) * between(.7, 1.3);
    this.hop = {stage: 'settle', time: 0, lasts: like.settle + (hop.isOver ? .15 : 0), reach: hop.reach};
    this.#scuff(.03);
    if (toy.isPum) brain.wag = max(brain.wag, .6);

    const other = toy.friend.climber;
    if (other.limb === this.limb && other.pose === POSE.perch && !other.dangle) {
      if (hop.bounces) {
        other.shaken = .07;
      } else {
        other.lean.across.speed += oneOf(-1, 1) * between(.3, .8);
      }
    }
    // stopping is the hard part
    const isLast = abs(wish) < .05;
    if (isLast && hop.reach > .1 && random() < (this.hurries ? .6 : .12)) this.#start('wobble');
  }

  /** Done hopping along: with one more little hop it turns to sit across the limb, like a bird. */
  #sitAcross(across) {
    const {toy} = this, c = toy.body.center, other = toy.friend.climber;
    if (this.hop.stage !== 'sit' || this.hop.time < .30 || this.isAcross) return;
    const eye = Climber.camera, isTogether = other.limb === this.limb && other.isAcross;
    this.outlook = isTogether && random() < .75 ? other.outlook :
        dot([eye.x - c[0], eye.y - c[1], 0], across) < 0 ? -1 : 1;
    this.heading = across.map(q => q * this.outlook);
    this.#hopOnTheSpot(.08, .19);
  }

  /** turns to look aside with a tiny hop. angle: how far from straight ahead */
  #hopRound(angle) {
    this.turned = angle;
    if (this.hop.stage === 'sit') this.#hopOnTheSpot(.06, .15);
  }

  #hopOnTheSpot(lasts, flight) {
    this.hop = {stage: 'gather', time: 0, lasts, from: this.along, to: this.along, reach: 0, flight};
  }

  /** does it sit across the limb already? */
  get isAcross() {
    if (this.pose !== POSE.perch) return false;
    const {way} = this.limb.at(this.along);
    return abs(dot(this.heading, way)) < .3;
  }

  /** Keeps it over the middle of the limb. It leans round its feet: along the limb and across it, each on a soft spring,
      so that every hop, shove and gust makes it wobble. */
  #balance(step, seat, s, across) {
    const {toy, hop, lean, rest} = this, {body, brain} = toy, c = body.center, v = body.velocity, {way} = seat;
    const flies = hop.stage === 'leap';
    for (const [part, direction] of [[lean.along, way], [lean.across, across]]) {
      part.speed += ((part.goal - part.at) * 60 - part.speed * 5) * step;
      part.at = clamp(part.at + part.speed * step, -.6, .6);
      const missing = part.at - dot(body.up, direction);
      part.extra = clamp(part.extra * (1 - step) + missing * step * 11, -.95, .95);
    }
    const breeze = .03 * sin(brain.time * (toy.isPum ? .9 : 1.3) + toy.id * 2);

    const off = dot([c[0] - seat.x, c[1] - seat.y, 0], across) - lean.across.at * rest;
    const sideways = (-off * 9 - dot(v, across)) * min(1, step * 13);
    const pace = flies ? (hop.to - hop.from) / hop.flight : 0;
    const catchUp = clamp((this.along + lean.along.at * rest - s) * 8, -1.3, 1.3);
    const forwards = (pace + catchUp - dot(v, way)) * min(1, step * (flies ? 20 : 11));
    // along the limb, but in the air only level: up and down is left to the hop
    const level = flies ? unit([way[0], way[1], 0]) : way;
    body.push(plus(across.map(q => q * sideways), level, forwards), [0, 0, 0]);
    body.floorGrip = flies || hop.stage === 'gather' && hop.reach > .05 ? .20 : .85;

    // the nose goes up as it takes off and down as it lands
    const lift = hop.reach > .1 && flies ? .34 - .60 * min(1, hop.time / hop.flight) : 0;
    const ahead = this.isAcross ? plus(this.heading.map(q => q * cos(this.turned)), way, sin(this.turned)) : this.heading;
    const leansAcross = lean.across.at + lean.across.extra + breeze, leansAlong = lean.along.at + lean.along.extra;
    const leaning = plus(plus(UP, across, leansAcross), way, leansAlong);
    const up = plus(leaning, unit(ahead), -lift);
    this.#turnTo(step, unit(up), ahead, flies ? 1.7 : 1);

    brain.gazeAt = this.lookAt || plus(plus(c, this.heading, 3), UP, .2);
  }

  /** while nothing happens: at the other one, down there, up into the crown, at a bird far away */
  #lookAbout() {
    const {toy, heading} = this, {body, brain} = toy, c = body.center;
    if (brain.time < this.nextLook) return;
    this.nextLook = brain.time + between(.9, 2.4);
    const {way} = this.limb.at(this.along), side = oneOf(-1, 1), dice = random();
    if (abs(this.turned) > .2) this.#hopRound(0);
    if (dice < .30 && toy.distanceTo(toy.friend) < 2) {
      brain.watchUntil = brain.time + between(.8, 2);
      this.lookAt = toy.friend.body.center;
    } else if (dice < .48) {
      this.lookAt = plus(plus(c, heading, .6), UP, -1.5);
    } else if (dice < .62) {
      this.lookAt = plus(plus(c, heading, 1), UP, 1.2);
    } else if (dice < .90) {
      this.#hopRound(side * between(.30, .70));
      this.lookAt = plus(plus(c, heading, 2), way, side * 2);
      brain.flick(3);
    } else {
      this.lookAt = null;
    }
  }

  /** You are in the way of the other one: scooch over, but only if there is no room for it on either side. */
  #makeRoom() {
    const {toy, limb, along} = this, other = toy.friend.climber, apart = along - other.along;
    if (other.limb !== limb || other.pose !== POSE.perch || other.time < .3 || this.goal !== null) return;
    if (abs(apart) > SEAT_APART - .05) return;
    const hasRoom = along - SEAT_APART >= limb.first - .02 || along + SEAT_APART <= limb.last + .02;
    if (!hasRoom) this.goal = apart < 0 ? limb.first : limb.last;
  }

  /** The other toy on your limb. It has its own idea of where to sit, notices late that you have moved on, and comes
      after you in hops of its own. */
  #keepCompany(lead, step) {
    const {limb, along} = this, {brain} = this.toy, apart = along - lead.along, side = apart < 0 ? -1 : 1;
    if (brain.time > this.nextWhim) {
      this.nextWhim = brain.time + between(5, 11);
      // off for a little stroll along the limb, and back to your side again
      const wasClose = this.likes < SEAT_APART + .1;
      this.likes = wasClose && random() < .65 ? between(.45, 1.0) : SEAT_APART + .01;
    }
    // you sit on its toes, or you are coming its way
    const isInTheWay = lead.pushes === side && abs(apart) < SEAT_APART + .20;
    const isCrowded = isInTheWay || abs(apart) < SEAT_APART - .05, room = SEAT_APART + (isInTheWay ? .15 : -.05);
    let seat = clamp(lead.along + side * (isInTheWay ? room + .15 : this.likes), limb.first, limb.last);
    if (abs(seat - lead.along) < room) {  // no room on this side of you: to the other one
      const beyond = lead.along - side * SEAT_APART;
      if (beyond > limb.first - .02 && beyond < limb.last + .02) seat = beyond;
    }
    const far = abs(seat - along);
    if (far < .08 || this.play && !isCrowded || this.dangle) {
      this.patience = between(.25, 1.1);
      return;
    }
    this.patience -= step * (isCrowded ? 3 : 1);
    if (this.patience > 0) {  // it watches you go
      brain.watchUntil = max(brain.watchUntil, brain.time + .2);
      return;
    }
    this.play = null;
    this.goal = seat;
    this.hurries = far > .55;
  }

  /* ==== what they get up to ==== */

  /** has an idea, but not the one it or the other one had last */
  #antic(isTrick = false) {
    const {toy} = this, {brain} = toy, other = toy.friend.climber;
    if (brain.asleep || brain.act || this.dangle) return;
    const apart = this.#isBesideFriend() ? abs(this.along - other.along) : 9, isTogether = apart < SEAT_APART + .12;
    if (isTogether && other.play && !isTrick) {  // first it watches what the other one is doing
      this.nextAntic = brain.time + between(.5, 1.4);
      return;
    }
    const likely = Object.entries(PLAYS).map(([kind, {alone, together}]) => {
      if (kind === this.lastPlay || kind === other.lastPlay && apart < 9) return [kind, 0];
      if (isTrick && ['look', 'peer', 'doze'].includes(kind)) return [kind, 0];  // you want to see something
      if (kind === 'dangle' && (other.dangle || this.isYours && !isTrick)) return [kind, other.dangle ? 0 : alone * .4];
      return [kind, isTogether ? together : alone];
    });
    let dice = random() * likely.reduce((sum, [, chance]) => sum + chance, 0);
    const [kind] = likely.find(([, chance]) => (dice -= chance) < 0) ?? ['look'];
    this.#start(kind);
  }

  /** do both of them sit on this limb? */
  #isBesideFriend() {
    const other = this.toy.friend.climber;
    return other.limb === this.limb && other.pose === POSE.perch && !other.dangle;
  }

  /** the key for a little trick, up here */
  trick() {
    this.toy.brain.stir();
    if (this.pose === POSE.perch && !this.play && this.hop.stage === 'sit') this.#antic(true);
    if (this.pose === POSE.climb) this.#calmAntic();
  }

  /** isAnswer: the other one has just done something, and this is the reply */
  #start(kind, isAnswer = false) {
    const {toy} = this, {brain, isPum, friend} = toy, {voice, time: now} = brain, other = friend.climber;
    const {lasts} = PLAYS[kind], side = other.along < this.along ? -1 : 1;  // where the other one sits
    this.play = {kind, time: 0, lasts, side, isAnswer, notes: 0};
    this.lastPlay = kind;
    this.nextAntic = now + lasts + between(.3, this.isYours ? 2.6 : 1.8);
    this.turned = 0;
    this.lookAt = null;
    const isBeside = this.#isBesideFriend();
    if (isBeside) {  // the other one looks up and waits with its own ideas
      friend.brain.watchUntil = friend.brain.time + min(3, lasts);
      other.nextAntic = max(other.nextAntic, now + lasts + between(.1, 1.2));
    }
    switch (kind) {
      case 'wobble':
        brain.feel('wow', 1.0);
        brain.flick(9);
        voice.eep();
        break;
      case 'bounce':
        this.bounces = isAnswer ? 2 : 3;
        brain.feel('whee', 1.6);
        if (isBeside && !isAnswer && random() < .5) other.answer = {kind: 'bounce', at: now + 1.7};
        break;
      case 'sing':
        brain.feel('joy', 1.4);
        if (isBeside && !isAnswer) other.answer = {kind: 'sing', at: now + 1.45};
        break;
      case 'doze':
        brain.feel('sleepy', 1.0);
        break;
      case 'nudge':
        brain.feel('joy', .9);
        brain.watchUntil = now + 1.6;
        break;
      case 'snuggle':
        brain.feel('shy', lasts);
        voice.coo();
        if (isPum) brain.wag = 1.4;
        if (isBeside && !isAnswer) other.answer = {kind: 'snuggle', at: now + between(.25, .6)};
        break;
      case 'dangle':
        this.play = null;
        this.nextAntic += 3;
        this.#slip(oneOf(-1, 1));
        break;
      case 'trick':
        brain.act = {
          kind: isPum ? oneOf('wave', 'pat', 'wag', 'ripple', 'yawn') : oneOf('stretch', 'shake', 'waggle'), time: 0, side: oneOf(-1, 1),
        };
        brain.feel(brain.act.kind === 'yawn' ? 'yawn' : brain.act.kind === 'shake' ? 'squint' : 'joy', 1.2);
        if (random() < .5 && !['yawn', 'shake'].includes(brain.act.kind)) voice.giggle();
        break;
    }
  }

  /** one frame of it: how it leans, and what it looks at */
  #playOn(step, way, across) {
    const {play, toy, lean, heading} = this, {body, brain} = toy, {voice} = brain, c = body.center;
    const friend = toy.friend, other = friend.climber, {lasts, side} = play;
    play.time += step;
    const {time} = play;
    const leanTo = (direction, much) => {
      lean.along.goal = dot(direction, way) * much;
      lean.across.goal = dot(direction, across) * much;
    };
    /** true once, when the time has come */
    const isTime = (note, when) => {
      if (play.notes !== note || time < when) return false;
      play.notes++;
      return true;
    };
    leanTo(heading, 0);

    switch (play.kind) {
      case 'look':
        if (isTime(0, 0)) this.#hopRound(oneOf(-1, 1) * between(.5, .9));
        if (isTime(1, 1.1)) this.#hopRound(-this.turned * between(.7, 1.1));
        this.lookAt = plus(plus(c, heading, 2), way, this.turned * 4);
        break;

      case 'wobble': {  // forwards, backwards, forwards ... and it stays on after all
        const much = min(1, time * 4) * max(0, 1 - time / lasts);
        leanTo(heading, .40 * much * sin(time * 8.5));
        if (random() < step * 6) brain.flick(oneOf(-7, 7));
        if (isTime(0, 1.15)) {  // phew
          brain.feel('content', 1.2);
          voice.coo();
        }
        break;
      }

      case 'peer': {
        const leansOut = time < 1.45;
        leanTo(heading, leansOut ? .42 * min(1, time * 2) : -.22);
        this.lookAt = other.dangle ? friend.body.center : plus(plus(c, heading, .7), UP, leansOut ? -1.6 : .1);
        if (isTime(0, .5)) brain.feel('awake', .9);
        if (isTime(1, 1.45)) {  // that is a long way down!
          brain.feel('wow', .8);
          brain.flick(10);
          voice.eep();
        }
        break;
      }

      case 'bounce':
        if (this.bounces === 0 && this.hop.stage === 'sit') play.time = max(time, lasts - .2);
        if (isTime(0, .5)) voice.giggle();
        break;

      case 'sing': {  // do, mi, sol
        const starts = [.10, .42, .74], pitches = play.isAnswer ? [1320, 1180, 1500] : [1050, 1320, 1580];
        const k = play.notes;
        if (k < 3 && isTime(k, starts[k])) {
          voice.squeak([[0, pitches[k] * .92], [.05, pitches[k]], [.22, pitches[k] * .97]], .05);
          brain.flick(4);
        }
        leanTo(way, .20 * sin(time * 9.8));
        this.lookAt = plus(plus(c, heading, 1), UP, .9);
        break;
      }

      case 'doze': {
        const leansOn = this.#isBesideFriend() && abs(other.along - this.along) < SEAT_APART + .1;
        const wakes = leansOn ? lasts - .6 : 3.1;
        if (isTime(0, .9)) brain.feel('sleep', wakes - .9);
        if (time < wakes) {  // over it goes, slower than you can see. Alone it nods
          const nod = leansOn ? 0 : .06 * sin(time * 4);
          leanTo(way, side * (leansOn ? .38 : .36) * clamp((time - .7) / 1.8, 0, 1) + nod);
          if (leansOn && isTime(1, 2.4)) {
            friend.brain.feel('shy', 2.6);
            friend.brain.watchUntil = friend.brain.time + 2.4;
            other.lean.along.goal = -side * .12;
          }
        } else if (play.notes < 5) {  // huh?
          play.notes = 5;
          play.time = lasts - .6;
          brain.feel(leansOn ? 'sleepy' : 'wow', .6);
          brain.nextMood = 'joy';
          brain.flick(9);
          if (!leansOn) voice.eep();
          lean.along.speed -= side * 3;
        }
        break;
      }

      case 'nudge':
        leanTo(way, side * (time < .28 ? -.28 : time < .5 ? .60 : 0));
        if (isTime(0, .40) && this.#isBesideFriend()) {
          other.lean.along.speed += side * 3.6;
          friend.brain.feel('wow', .5);
          friend.brain.nextMood = 'joy';
          friend.brain.flick(8);
          friend.brain.voice.eep();
          brain.voice.puff(.05, 500, .06, 0, .7, false);
          if (!play.isAnswer) {
            other.answer = {kind: oneOf('nudge', 'nudge', 'snuggle', 'wobble'), at: brain.time + between(.7, 1.3)};
          }
        }
        if (isTime(1, .65)) voice.giggle();
        break;

      case 'snuggle':
        leanTo(way, side * .30 * min(1, time * 2, max(0, (lasts - time) * 2)) + .03 * sin(time * 3.5));
        if (toy.isPum) brain.wag = max(brain.wag, .8);
        break;
    }
    if (play.time > lasts) {
      this.play = null;
      brain.gazeAt = plus(c, heading, 3);
    }
  }

  /** what the muscles do meanwhile */
  #shapeOfPlay(squash) {
    const {play, toy} = this, {ears} = toy.brain, {kind, time, lasts} = play;
    if (kind === 'wobble') {
      const much = max(0, 1 - time / 1.2);
      squash.tall += .05 * much - (time > 1.15 ? .07 * sin((time - 1.15) / (lasts - 1.15) * PI) : 0);
      if (toy.isPum && much > 0) {  // the arms go round and round
        ears[2].goal = .6 + .6 * sin(time * 27);
        ears[3].goal = .6 - .6 * sin(time * 27);
      }
    } else if (kind === 'peer') {
      squash.long += time < 1.45 ? .08 * min(1, time * 2) : -.08 * max(0, 1 - (time - 1.45) * 3);
      if (toy.isPum && time > 1.45 && time < 1.9) ears[2].goal = ears[3].goal = 1;
    } else if (kind === 'sing') {
      squash.tall += .13 * [.10, .42, .74].reduce((sum, start) => sum + max(0, 1 - abs(time - start - .11) / .13), 0);
    } else if (kind === 'doze') {
      squash.tall -= .05 * clamp(time - .7, 0, 1) * (time < lasts - .6 ? 1 : 0);
    }
  }

  /* ---- upside down ---- */

  /** Oops. It slips off the top of the limb, and hangs on with its bottom.  side: over which side it goes */
  #slip(side) {
    const {toy} = this, {brain} = toy;
    this.dangle = {angle: side * .20, speed: side * 1.3, side, time: 0, stage: 'hangs', hangsFor: between(1.9, 3.2)};
    this.goal = null;
    this.bounces = this.shaken = 0;
    this.hop = {stage: 'sit', time: 0, reach: 0};
    brain.feel('wow', 1.3);
    brain.flick(10);
    brain.voice.eep();
    this.#scuff(.06);
    if (!this.#isBesideFriend()) return;
    const friend = toy.friend;
    friend.climber.play = null;
    friend.climber.answer = {kind: 'peer', at: friend.brain.time + between(.5, .9)};  // where did it go?
    friend.brain.feel('wow', .8);
  }

  /** Swings under the limb like a pendulum, then heaves itself up again. angle: 0 on top of the limb, PI below it */
  #dangleOn(step, isTold, way, across) {
    const {toy, dangle: d, limb, rest} = this, {body, brain} = toy, c = body.center, seat = limb.at(this.along);
    d.time += step;
    const top = cross(across, way);  // straight up from the limb
    if (d.stage === 'hangs') {
      d.speed += (sin(d.angle) * 30 - d.speed * 1.7) * step;
      if (brain.moodLeft < .1) brain.feel(d.time < 2 ? 'awake' : 'joy', .8);
      if (d.time > d.hangsFor || isTold && d.time > .7) {
        d.stage = 'heaves';
        d.time = 0;
        d.goal = d.side * (random() < .5 ? 0 : 2 * PI);  // back the way it came, or all the way round
        brain.feel('squint', .8);
        brain.voice.squeak([[0, 900], [.12, 1100], [.25, 1500]], .05);
      }
    } else if (d.stage === 'heaves') {  // draws back first
      const back = d.goal > d.angle ? -1 : 1;
      d.speed += ((d.side * PI + back * .7 - d.angle) * 40 - d.speed * 7) * step;
      if (d.time > .38) d.stage = 'rises';
    } else {
      d.speed += ((d.goal - d.angle) * 46 - d.speed * 9.5) * step;
      if (abs(d.goal - d.angle) < .12) return this.#isBackOnTop(d);
    }
    d.speed = clamp(d.speed, -11, 11);
    d.angle += d.speed * step;

    const outwards = plus(top.map(q => q * cos(d.angle)), across, sin(d.angle));
    const round = plus(top.map(q => -q * sin(d.angle)), across, cos(d.angle));  // the way it swings
    const radius = seat.thick + rest * .96;
    const spot = plus([seat.x, seat.y, seat.z], outwards, radius);
    const wanted = plus(round.map(q => q * d.speed * radius), minus(spot, c), 12);
    body.gravity = outwards.map(q => -q * GRAVITY * .5);
    body.push(minus(wanted, body.velocity).map(q => q * min(1, step * 20)), [0, 0, 0]);
    body.floorGrip = .1;
    // Rolling round the limb has turned its face to the other side. As it hangs there it twists back, to see and be seen
    const facesOut = abs(dot(this.heading, across)) > .5, isTwisted = d.stage === 'hangs' && d.time > .55;
    this.#turnTo(step, outwards, facesOut ? round.map(q => q * this.outlook * (isTwisted ? -1 : 1)) : this.heading, 1.6);
    brain.gazeAt = this.#isBesideFriend() ? toy.friend.body.center : plus(c, UP, -2);
  }

  /** ta-da */
  #isBackOnTop(d) {
    const {toy} = this, {body, brain} = toy;
    this.dangle = null;
    body.gravity = FALLING.slice();
    this.splat = .6;
    this.hop = {stage: 'settle', time: 0, lasts: .2, reach: 0};
    this.lean.across.speed = clamp(d.speed * .4, -2.5, 2.5);
    brain.feel('joy', 1.8);
    brain.voice.giggle();
    if (toy.isPum) brain.wag = 1.4;
    if (!this.#isBesideFriend()) return;
    toy.friend.brain.feel('joy', 1.6);  // well done!
    if (random() < .6) toy.friend.climber.answer = {kind: 'bounce', at: brain.time + .3};
  }

  /** little things it does while it rests on the bark */
  #calmAntic() {
    const {brain, isPum} = this.toy, {voice, time: now} = brain, dice = random();
    this.nextAntic = now + between(3, 7);
    if (brain.asleep || brain.act) return;
    if (dice < .3) {
      brain.glance = oneOf(-1, 1);
      brain.glanceUntil = now + 1.8;
      brain.feel('awake', 1.9);
    } else if (dice < .65) {
      brain.feel('content', 2.6);
      voice.coo();
      brain.flick(4);
      if (isPum) brain.wag = 1.2;
    } else if (isPum) {
      brain.act = {kind: oneOf('wag', 'ripple'), time: 0, side: oneOf(-1, 1)};
      brain.feel('joy', 1.5);
    } else {
      brain.act = {kind: 'stretch', time: 0};
      brain.feel('squint', .9);
      brain.nextMood = 'joy';
    }
  }

  #backToTrunk(c) {
    const {tree} = this.limb;
    if (c[2] > tree.top - .1 || !tree.feel(...c, null, .8)) return;
    this.#grab({tree, normal: [tree.nx, tree.ny, tree.nz], distance: tree.distance}, 0);
  }

  /** where the stick points, or the way it is looking */
  #leapFromLimb(orders) {
    if (this.dangle) {  // it hangs below the limb: it just lets go
      this.leftTree = this.home;
      this.leftAt = this.toy.brain.time;
      return this.release(.45);
    }
    const {toy} = this, moving = hypot(orders.x, orders.y) > .1, a = toy.heading();
    const way = moving ? unit([orders.x, orders.y, 0]) : [cos(a), sin(a), 0], pace = orders.run ? 2.8 : 2.2;
    this.#hop([way[0] * pace, way[1] * pace, 2.7]);
    this.leaving = true;
  }

  /* ==== gliding ==== */

  #startGlide(orders) {
    const {toy} = this, {body, brain} = toy, v = body.velocity, level = hypot(v[0], v[1]);
    this.#enter(POSE.glide);
    const heading = level > .6 ? atan2(v[1], v[0]) : hypot(orders.x, orders.y) > .1 ? atan2(orders.y, orders.x) : toy.heading();
    this.air = {speed: max(level, 1.2), sink: -v[2], heading, turn: 0};
    this.nextFlap = 0;
    brain.act = null;
    brain.stir();
    brain.feel('whee', .6);
    brain.flick(12);
    if (this.altitude > .9) brain.voice.whee();
    brain.voice.puff(.12, 900, .16, 0, .7, false);  // fwoomp
  }

  #glide(step, orders) {
    const {toy, air} = this, {body, brain, ground} = toy, c = body.center;
    if (!orders.held && this.time > .10) return this.release(.05);  // folds up and drops
    if (body.standing > 1 && this.time > .05) return this.#land();
    const limb = this.time > .35 && this.#limbBelow(.50);
    if (limb && air.sink > -.2) {
      return this.#startSwing(limb, limb.closest(...c).s);
    }
    const ahead = [cos(air.heading), sin(air.heading), 0];
    const wall = this.time > .12 && !orders.dodges && this.#findWall(ahead);
    if (wall && wall.distance < this.rest + .10) return this.#grab(wall, air.speed);

    // how fast, how steep: the stick leans it forwards or back
    const lean = clamp(orders.up, -1, 1), flight = orders.steep ? GLIDE.steep : lean > 0 ? GLIDE.dive : GLIDE.float;
    const much = orders.steep ? 1 : abs(lean);
    let speed = GLIDE.cruise.speed + (flight.speed - GLIDE.cruise.speed) * much;
    let sink = GLIDE.cruise.sink + (flight.sink - GLIDE.cruise.sink) * much;
    const above = c[2] - ground.height(c[0] + ahead[0] * .3, c[1] + ahead[1] * .3, c[2]) - this.rest;
    if (above < .55) {  // close to the ground it rears up and settles softly
      const near = 1 - max(0, above) / .55;
      sink += (.65 - sink) * near;
      speed += (1.5 - speed) * near * .7;
    }
    const slower = (air.sink - sink) * soon(step, 3.6);  // a fall turns into speed: swoosh
    air.sink -= slower;
    if (slower > 0) air.speed = min(6.5, air.speed + slower * .75);
    air.speed += (speed - air.speed) * soon(step, 1.1);

    // banks into the turn
    const steering = hypot(orders.x, orders.y) > .1 && (orders.turnsFreely || lean > -.5 || abs(orders.right) > .4);
    const turn = steering ? clamp(wrap(atan2(orders.y, orders.x) - air.heading) * 2.4, -1, 1) * (orders.steep ? 3 : 2.3) : 0;
    air.turn += (turn - air.turn) * soon(step, 5);
    air.heading = wrap(air.heading + air.turn * step);
    const bob = .10 * sin(this.time * 3.3);
    const wanted = [cos(air.heading) * air.speed, sin(air.heading) * air.speed, -air.sink + bob];
    body.gravity = [0, 0, -1.2];
    body.push(minus(wanted, body.velocity).map(q => q * soon(step, 11)), [0, 0, 0]);

    const front = [cos(air.heading), sin(air.heading), 0], left = [-front[1], front[0], 0];
    const nose = clamp((air.speed - 3) * .10 + (air.sink - 1) * .08, -.25, .40);
    this.#turnTo(step, unit(plus(plus(UP, front, nose), left, clamp(air.turn * .26, -.6, .6))), front, 1.1);

    // fff fff fff: the cloth flutters
    if (this.time > this.nextFlap) {
      this.nextFlap = this.time + between(.09, .15);
      brain.voice.puff(.012 + .008 * air.speed, between(420, 760), .10, 0, .5, false);
    }
    if (brain.moodLeft < .1) brain.feel('whee', .4);
    if (this.time > 1.5 && random() < step * .22) brain.voice.whee();
  }

  /** pff */
  #land() {
    const {toy, air} = this, {body, brain} = toy, long = this.time > .7;
    this.release(.15);
    toy.landedAt = Climber.now;
    body.push([-body.velocity[0] * .35, -body.velocity[1] * .35, 0], [0, 0, 0]);
    brain.voice.puff(.16, 500, .14, 0, .8, false);
    if (!long) return;
    brain.feel('joy', 1.4);
    brain.voice.giggle();
    brain.flick(6);
    toy.nextHop = Climber.now + .25;
    toy.balanceUntil = Climber.now + 4;
    air.speed = 0;
  }

  /* ==== its shape ==== */

  /** called once a frame before the muscles move. squash: how tall, wide and long it wants to be */
  shape(squash) {
    const {brain, isPum} = this.toy, {ears} = brain;
    if (this.pose === POSE.climb) {
      const {stage, time, lasts, flight} = this.hop;
      // bunches up short and round, flies long and slim, lands flat
      const bunched = stage === 'gather' ? min(1, time / lasts * 1.5) : 0;
      const flying = stage === 'leap' ? min(1, 1.6 * (1 - time / flight / 1.4)) : 0;
      squash.long += -.27 * bunched + .26 * max(0, flying) - .06 * this.splat;
      squash.tall += -.02 + .10 * bunched - .07 * max(0, flying) - .24 * this.splat;
      squash.wide += .03 * bunched - .07 * max(0, flying) + .10 * this.splat;
      if (isPum) {  // his arms reach out in the air and hold on tight on the bark
        ears[2].goal = ears[3].goal = stage === 'leap' ? 1.0 : stage === 'gather' ? .15 : .55;
        if (this.hop.slips) {
          ears[2].goal = .5 + .5 * sin(time * 38);
          ears[3].goal = .5 - .5 * sin(time * 38);
        }
        if (stage === 'leap') brain.wag = max(brain.wag, .7);
      }
    } else if (this.pose === POSE.swing) {
      squash.tall += .10;
      squash.wide -= .04;
    } else if (this.pose === POSE.perch) {
      const {stage, time, lasts, flight, reach} = this.hop;
      const bunched = stage === 'gather' ? min(1, time / lasts * 1.5) : 0;
      const flying = stage === 'leap' ? max(0, min(1, 1.5 * (1 - time / flight / 1.3))) : 0;
      squash.tall += -.03 - .17 * bunched + .13 * flying - .24 * this.splat;
      squash.wide += .015 + .07 * bunched - .05 * flying + .10 * this.splat;
      if (reach > .1) squash.long += .10 * flying - .06 * bunched;
      if (this.dangle) {  // its own weight makes it long
        squash.tall += .09;
        squash.wide -= .03;
      }
      if (this.play) this.#shapeOfPlay(squash);
      if (isPum && this.dangle) {  // he waves about with his arms
        ears[2].goal = ears[3].goal = .8 + .25 * sin(this.time * 9);
      } else if (isPum && stage === 'leap') {
        ears[2].goal = ears[3].goal = 1;
      }
    }
    if (this.spread > .02) {
      const flutter = sin(this.time * 31) * .012 + sin(this.time * 19) * .010;
      squash.tall += (.70 - squash.tall) * this.spread;
      squash.wide += (1.25 + flutter - squash.wide) * this.spread;
      if (this.pose !== POSE.glide) return;
      const shiver = .10 * sin(this.time * 27);
      if (isPum) {  // gills streaming back, arms spread wide
        ears[0].goal = -.30 + shiver;
        ears[1].goal = -.30 - shiver;
        ears[2].goal = 1.05 + shiver * .5;
        ears[3].goal = 1.05 - shiver * .5;
        brain.wag = max(brain.wag, .8);
      } else {
        ears[0].goal = -.42 + shiver;
        ears[1].goal = -.42 - shiver;
      }
    }
  }

  /** from its middle to its side, on average */
  #howWide() {
    const {body} = this.toy, X = body.seated, C = body.seatedCenter;
    let widest = 0;
    for (let i = 0; i < body.skinCount; i++) {
      if (abs(X[3 * i + 2] - C[2]) < .03) widest = max(widest, hypot(X[3 * i] - C[0], X[3 * i + 1] - C[1]));
    }
    return widest * .92;
  }

  /** Which skin nodes belong to the four corners it stretches out when it glides, and which way each is pulled. */
  #findCorners() {
    const {body, faceAngle} = this.toy, X = body.seated, C = body.seatedCenter;
    this.corners = [];
    let widest = 0;
    for (let i = 0; i < body.skinCount; i++) widest = max(widest, hypot(X[3 * i] - C[0], X[3 * i + 1] - C[1]));
    for (const corner of [.80, -.80, PI - .72, .72 - PI]) {
      const way = [cos(faceAngle + corner), sin(faceAngle + corner)];
      for (let i = 0; i < body.skinCount; i++) {
        const x = X[3 * i] - C[0], y = X[3 * i + 1] - C[1], far = hypot(x, y);
        const towards = max(0, (x * way[0] + y * way[1]) / (far || 1)) ** 14 * clamp(far / widest * 2 - .8, 0, 1);
        if (towards > .05) this.corners.push({node: 3 * i, much: towards, way});
      }
    }
  }

  /** in every small step: pulls the corners out */
  stretchCorners(h) {
    if (this.spread < .02) return;
    const {body} = this.toy, {speed: v, rotation: R} = body, pull = Climber.CORNER_PULL * this.spread * h;
    for (const {node, much, way} of this.corners) {
      const x = way[0] * much * pull, y = way[1] * much * pull;
      v[node] += R[0] * x + R[1] * y;
      v[node + 1] += R[3] * x + R[4] * y;
      v[node + 2] += R[6] * x + R[7] * y;
    }
  }

  /* ==== the other toy comes along ==== */

  /** What the toy you don't steer does about trees. Returns true if it is up in one or on its way there. */
  accompany(leader, step) {
    const {toy} = this, {body, brain, ground} = toy, lead = leader.climber, c = body.center, q = leader.body.center;
    const orders = {x: 0, y: 0, right: 0, up: 0, run: false, jump: false, held: false};
    const toLeader = [q[0] - c[0], q[1] - c[1], 0], distance = hypot(...toLeader), way = unit(toLeader);
    const tree = lead.home;
    if (this.isUp || lead.isUp && distance < 6) toy.lost = 0;

    if (this.stays) {  // you left it up here: it waits, unless you walk off
      if (distance < 7 && !lead.isUp) {
        if (this.pose === POSE.perch || this.pose === POSE.climb) return this.update(step, orders);
      }
      this.stays = false;
    }

    switch (this.pose) {
      case POSE.ground: {
        if (toy.down || toy.rising > 0) return false;
        if (!body.touching && this.chases) {  // it has jumped after you: glide
          return this.update(step, {...orders, x: way[0], y: way[1], held: true, turnsFreely: true});
        }
        if (body.touching) this.chases = false;
        const isHigh = tree && (lead.pose === POSE.perch || q[2] - tree.z > .8);
        if (!isHigh || distance > 6) return this.#followOverRocks(leader, way);
        // to the foot of your tree, and up
        if (!tree.feel(...c, null, 6)) return false;
        let towards = [-tree.nx, -tree.ny, 0];
        if (tree.distance < this.rest + .16 && brain.time > this.notBefore) {
          this.#grab({tree, normal: [tree.nx, tree.ny, tree.nz], distance: tree.distance}, 0);
          this.lane = oneOf(-1, 1);
          return true;
        }
        if (toy.stuck > .9) {  // something is in the way: hop, and round it
          toy.stuck = 0;
          toy.jumpWish = .22;
          this.detour = 1.4;
          this.lane = -this.lane;
        }
        if (this.detour > 0) {
          this.detour -= step;
          towards = unit([towards[0] - towards[1] * this.lane, towards[1] + towards[0] * this.lane, 0]);
        }
        Climber.walk(toy, step, towards, 1.4);
        return true;
      }

      case POSE.climb: {
        if (!this.tree) {  // up a rock after you
          orders.up = q[2] > c[2] - .3 ? 1 : -1;
          return this.update(step, orders);
        }
        if (tree !== this.tree) return this.#comeAfter(leader, step, orders, way);
        const [right] = this.#axes(this.normal), goal = lead.limb && lead.pose !== POSE.climb ? lead.limb.at(.24) : null;
        let aside, above;
        if (goal) {  // you sit on a limb: climb to it and hop on
          aside = dot([goal.x - c[0], goal.y - c[1], 0], right);
          above = goal.z - c[2];
          const mySide = this.#isOnMySide(lead.limb), isClose = hypot(goal.x - c[0], goal.y - c[1]) < .62 && abs(above) < .5;
          if (isClose && mySide && lead.pose === POSE.perch && this.time > .3 && lead.limb.hasRoomForTwo) {
            this.#startSwing(lead.limb, this.#seatBeside(lead));
            return true;
          }
          if (!mySide) aside = (aside < 0 ? -1 : 1) * max(.5, abs(aside));  // the way round the trunk is longer than it looks
          else if (above > .3) aside += (aside < 0 ? 1 : -1) * .30;  // not from right below
          above -= .12;
        } else {
          aside = dot(toLeader, right) + (this.lane || 1) * .22;
          above = q[2] - c[2] - .36;
          // when it is on the other side of the trunk, the way round is longer than it looks
          if (dot(lead.normal, this.normal) < 0) aside = (aside < 0 ? -1 : 1) * max(.5, abs(aside));
        }
        // You are coming down and it is in your way: down it goes, and to the side
        const comesDown = lead.pose === POSE.climb && lead.hop.way?.[1] < -.3;
        if (comesDown && above > -.5 && above < .4 && abs(dot(toLeader, right)) < .34) {
          aside = (this.lane || 1) * .5;
          above = -1;
        }
        orders.right = abs(aside) > .08 ? clamp(aside * 3, -1, 1) : 0;
        orders.up = abs(above) > .08 ? clamp(above * 3, -1, 1) : 0;
        orders.run = max(abs(aside), abs(above)) > .7;
        this.patience = between(.30, .75);
        return this.update(step, orders);
      }

      case POSE.perch: {
        if (lead.limb === this.limb) {
          if (lead.pose === POSE.perch) this.#keepCompany(lead, step);
          return this.update(step, orders);
        }
        if (tree === this.limb.tree) {  // you climbed on: back to the trunk and after you
          this.patience -= step;
          const {way: along} = this.limb.at(this.along);
          if (this.patience < 0) Object.assign(orders, {x: -along[0], y: -along[1], run: true});
          return this.update(step, orders);
        }
        return this.#comeAfter(leader, step, orders, way);
      }

      case POSE.glide: {
        const high = c[2] - q[2];
        let heading = atan2(way[1], way[0]);
        Object.assign(orders, {held: true, turnsFreely: true});
        if (lead.pose === POSE.glide) {  // wing to wing
          const {air} = lead, side = cos(air.heading) * toLeader[1] - sin(air.heading) * toLeader[0] > 0 ? -1 : 1;
          const goal = [
            q[0] - sin(air.heading) * side * .75 + cos(air.heading) * .25,
            q[1] + cos(air.heading) * side * .75 + sin(air.heading) * .25,
          ];
          const ahead = (goal[0] - c[0]) * cos(air.heading) + (goal[1] - c[1]) * sin(air.heading);
          const aside = (goal[1] - c[1]) * cos(air.heading) - (goal[0] - c[0]) * sin(air.heading);
          heading = distance > 1.8 ? atan2(goal[1] - c[1], goal[0] - c[0]) : air.heading + clamp(aside * 1.2, -.7, .7);
          orders.up = clamp(ahead * 1.2, -1, 1);
        } else if (!tree) {
          if (distance < 1.3 && high > .9) heading += (this.lane || 1) * 1.75;  // round and round, down to you
          orders.steep = high > distance * .45 + .4;
          if (high < .5 && distance < .5) orders.up = -1;
        }
        heading = this.#dodgeTrunks(heading, tree);
        orders.dodges = !tree;
        orders.x = cos(heading);
        orders.y = sin(heading);
        return this.update(step, orders);
      }
      default:
        return this.update(step, orders);
    }
  }

  /** the free seat next to you, on the side with more room */
  #seatBeside(lead) {
    const {limb, along} = lead, inwards = along - SEAT_APART, outwards = along + SEAT_APART;
    if (inwards < limb.first - .02) return min(outwards, limb.last);
    if (outwards > limb.last + .02) return inwards;  // no room on either side of you: you will scooch over
    return this.limb === limb && this.pose === POSE.perch && this.along > along ? outwards : inwards;
  }

  /** you are gone from the tree it sits in: a moment later it jumps after you */
  #comeAfter(leader, step, orders, way) {
    this.patience -= step;
    if (this.patience < 0 && !this.leaving) {
      orders.jump = true;
      orders.x = way[0];
      orders.y = way[1];
      if (this.pose === POSE.climb) orders.right = clamp(dot([way[0], way[1], 0], this.#axes(this.normal)[0]), -1, 1);
      this.chases = true;
      this.lane = oneOf(-1, 1);
      this.tip = TIP.none;
    }
    return this.update(step, orders);
  }

  /** steers round the trunks ahead, except the one it is heading for */
  #dodgeTrunks(heading, goal) {
    const {body, ground} = this.toy, [x, y, z] = body.center;
    for (const by of [0, .45, -.45, .9, -.9, 1.4, -1.4]) {
      const a = heading + by;
      const isFree = ground.near.every(tree => tree === goal || [.5, 1.0, 1.6].every(far =>
          !tree.feel(x + cos(a) * far, y + sin(a) * far, z - far * .25, null, .22)));
      if (isFree) return a;
    }
    return heading;
  }

  /** you stand on top of a rock and it can't hop up there: it climbs too */
  #followOverRocks(leader, way) {
    const {body, brain} = this.toy, isAbove = leader.body.center[2] - body.center[2] > .35;
    if (!isAbove || leader.brain.air > .2 || !body.touching || brain.time < this.notBefore) return false;
    const wall = this.toy.stuck > .4 && this.#findWall(way);
    if (!wall || wall.tree) return false;
    this.#grab(wall, 0);
    return true;
  }
}

Climber.CORNER_PULL = 420;  // how hard the corners are pulled out, in m/s²

Climber.now = 0;  // seconds since the start, and where you look from; play.js keeps both up to date
Climber.camera = {x: 0, y: 0, z: 0};
Climber.walk = (toy, step, way, pace) => {};  // play.js puts the real one here
Object.assign(globalThis, {Climber, POSE});
})();
