/* What the toys feel and what they do of their own accord.

   A Brain reads the simulation (how fast am I, am I touching something, who is next to me?), picks a mood with a face
   that goes with it, and moves only with the toy's own small muscles: squash and stretch of the stuffing, ears, gills,
   arms, a tail, little hops. It also gives the toy its voice.

   Brain is Bu the mouse; Axolotl changes what is different about Pum. The body itself is in plush.js. What you steer,
   falling over, sniffing and eating are in play.js. */
(() => {
'use strict';
const {hypot, min, max, abs, exp, sin, cos, atan2, acos, PI, random} = Math;
const GRAVITY = Plush.GRAVITY;
const clamp = (x, low, high) => max(low, min(high, x));
const between = (a, b) => a + random() * (b - a);
const oneOf = (a, b) => random() < .5 ? a : b;
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** the difference between two directions, from -PI to PI */
const turnBetween = (from, to) => atan2(sin(to - from), cos(to - from));

/* ==== voices ====

   The game makes all sounds itself (Sound.swift). A voice only says what it wants played, through Voice.say. */
const SOUND = {squeak: 0, puff: 1, thump: 2, blub: 3, sniff: 4, pop: 5, munch: 6, slurp: 7};

class Voice {
  constructor(pitch = 1) {
    this.pitch = pitch;
    this.toy = 0;  // whose voice it is: 0 Bu, 1 Pum
    this.last = {};  // when each kind of sound was last made
  }

  /** false if the last sound of this kind was less than `pause` seconds ago */
  mayStart(kind, pause) {
    if (Voice.now - (this.last[kind] ?? -9) < pause) return false;
    this.last[kind] = Voice.now;
    return true;
  }

  /** notes: [seconds, pitch in Hz] pairs, sung as one little glide */
  squeak(notes, volume = .1, delay = 0) {
    const pitch = between(.95, 1.06) * this.pitch;
    Voice.say(this, SOUND.squeak, delay, volume * 1.7, notes.flatMap(([at, hertz]) => [at, hertz * pitch]));
  }

  /** a puff of air: a hiss around `hertz`. band: only that pitch, instead of everything below it */
  puff(volume, hertz, length, delay, sharpness, band) {
    Voice.say(this, SOUND.puff, delay, volume, [hertz, length, sharpness, band ? 1 : 0]);
  }

  /** landing on its bottom at `speed` */
  thump(speed) {
    if (this.mayStart('thump', .07)) Voice.say(this, SOUND.thump, 0, min(.8, .16 * speed), [speed]);
  }

  eep() {
    if (this.mayStart('voice', .12)) this.squeak([[0, 1050], [.05, 1650], [.13, 1500]], .10);
  }

  oof(speed) {
    if (this.mayStart('voice', .12)) {
      this.squeak([[0, 1500], [.05, 1150], [.16, 620]], min(.13, .05 + .015 * speed));
    }
  }

  whee() {
    if (this.mayStart('voice', .5)) this.squeak([[0, 880], [.18, 1500], [.45, 1900], [.62, 1650]], .075);
  }

  giggle() {
    if (!this.mayStart('voice', .5)) return;
    [0, .11, .21, .30].forEach((delay, i) => {
      this.squeak([[0, 1350 + i * 70], [.03, 1700 + i * 70], [.075, 1250 + i * 60]], .075, delay);
    });
  }

  coo() {
    if (this.mayStart('voice', .9)) this.squeak([[0, 780], [.14, 960], [.34, 860]], .055);
  }

  woozy() {
    if (this.mayStart('voice', .9)) this.squeak([[0, 900], [.12, 700], [.26, 940], [.40, 640], [.6, 560]], .06);
  }

  achoo() {
    if (!this.mayStart('voice', .3)) return;
    this.squeak([[0, 1100], [.10, 1500]], .05);
    this.puff(.35, 2600, .12, .15, .8, true);
    this.squeak([[0, 1900], [.05, 1300], [.10, 900]], .09, .15);
  }

  yawn() {
    if (this.mayStart('voice', 1)) this.squeak([[0, 700], [.3, 1050], [.8, 520]], .045);
  }
}
Voice.now = 0;  // seconds since the start; play.js keeps this up to date
Voice.say = (voice, kind, delay, volume, values) => {};  // play.js puts the real one here

/** Pum talks lower and rounder, and in bubbles */
class BubbleVoice extends Voice {
  constructor() { super(.70); }

  blub(delay, pitch, volume) { Voice.say(this, SOUND.blub, delay, volume, [pitch * between(.92, 1.1)]); }

  gulp() {
    if (!this.mayStart('voice', .4)) return;
    this.blub(0, .8, .09);
    this.blub(.12, 1.25, .06);
  }

  giggle() {
    if (!this.mayStart('voice', .5)) return;
    [0, .10, .19, .27, .36].forEach((delay, i) => this.blub(delay, 1 + .16 * (i % 3), .10));
  }

  eep() {
    if (!this.mayStart('voice', .12)) return;
    this.squeak([[0, 1050], [.05, 1650], [.13, 1450]], .10);
    this.blub(.12, 1.4, .05);
  }

  achoo() {
    if (!this.mayStart('voice', .3)) return;
    this.squeak([[0, 1100], [.10, 1500]], .05);
    this.puff(.28, 1700, .12, .15, .8, true);
    [.16, .22, .30].forEach((delay, i) => this.blub(delay, 1.1 + .2 * i, .08));
  }
}

/* ==== faces ====

   open: eyelids · happy: eyes turn into upward arcs · eyes: 0 round, 1 squeezed shut (> <), 2 dizzy spirals ·
   wide: size of the eyes · mouth: how far it is open · grin: its corners · glint: sparkle in the eyes · blush: cheeks */
const NEUTRAL = {open: 1, happy: 0, eyes: 0, wide: 1, mouth: 0, grin: 0, glint: 0, blush: 0};
const FACES = {
  idle: {},
  awake: {glint: .7},
  wow: {wide: 1.16, mouth: .85, glint: 1},
  whee: {wide: 1.12, mouth: 1, grin: 1, glint: 1, blush: .55},
  joy: {happy: 1, mouth: .8, grin: 1, blush: .9},
  content: {happy: 1, blush: 1},
  squint: {eyes: 1},
  oof: {eyes: 1, mouth: .42},
  dizzy: {eyes: 2, mouth: .4},
  sleep: {open: 0, blush: .25},
  sleepy: {open: .45},
  yawn: {open: .06, mouth: 1, blush: .2},
  gulp: {wide: 1.06, mouth: .7},
  shy: {happy: 1, blush: 1},
};

/* ==== acts ====

   What a toy is busy with is one object, `act`, with a `kind`, the seconds it has been going on (`time`) and whatever
   that kind needs. The most common one is a hop:

     velocity, spin    how it takes off
     crouch, squat     seconds it crouches first, and how low (1 = not at all)
     replace           take off with exactly that velocity, instead of adding it to what it has
     pull              see Plush.push
     quick, soft       a small shove; no squeak at take-off
     upright, axis     twist the right way up in the air, about this axis if it can't tell which

   Others: jiggle, sneeze, shake, wriggle (before rolling over), nuzzle, stretch, waggle, dine (see play.js), rock (see
   play.js), and Pum's own ones in Axolotl.moveOwn. */
const CAT_AXIS = [1, 0, 0];

class Brain {
  /** face: which way the face looks, from mouse.json. camera: {x, y, z}.
      hooks, from play.js: pickSpot() a place to potter to · isFree(place) is the way there clear? ·
      dine(step, squash) moves it while it sniffs or eats */
  constructor(body, face, camera, hooks) {
    this.body = body;
    this.face3 = face;  // F, R, U: which way forward, right and up are on the toy at rest
    this.camera = camera;
    this.hooks = hooks;
    this.friend = null;  // the other toy's brain
    this.nose = this.findNose(face);
    this.voice = this.makeVoice();
    this.face = {...NEUTRAL, lookX: 0, lookY: 0};  // what is drawn: glides after the mood
    this.lids = 1;  // closes while the eyes change style
    this.eyelid = 1;
    // muscles are springs: `at` runs after `goal`. Stretch along x, y, z, along the nose, and one for each ear (gill, arm)
    this.muscles = [1, 2, 3, 4].map(() => ({at: 1, speed: 0, goal: 1}));
    this.ears = body.ears.map(() => ({at: 0, speed: 0, goal: 0}));
    this.reset();
  }

  makeVoice() { return new Voice; }

  /** the bit of skin that sticks out furthest along the line of the nose in the face */
  findNose(face) {
    const [right, up] = face.noseMM || [0, 0];
    const a = right / 1e3 + face.cen[0], b = up / 1e3 + face.cen[1];
    const X = this.body.seated;
    let best = -9, nose = [0, 0, 0];
    for (let i = 0; i < this.body.skinCount; i++) {
      const dot = k => X[3 * i] * k[0] + X[3 * i + 1] * k[1] + X[3 * i + 2] * k[2];
      const aside = hypot(dot(face.R) - a, dot(face.U) - b), forward = dot(face.F);
      if (forward - aside * 3 > best) {
        best = forward - aside * 3;
        nose = [0, 1, 2].map(k => face.R[k] * a + face.U[k] * b + face.F[k] * forward);
      }
    }
    return nose;
  }

  reset() {
    this.time = 0;
    this.mood = 'idle';
    this.moodLeft = 0;  // seconds this mood lasts
    this.nextMood = null;  // 'joy', 'shake' or 'dizzy': what comes after it
    this.act = null;
    // what is going on
    this.air = 0;  // seconds in the air
    this.highest = 0;  // on this flight
    this.fallSpeed = [0, 0, 0];  // just before touching down
    this.still = 0;  // seconds of quiet
    this.dizzy = 0;
    this.flips = 0;  // tries at getting back onto its bottom
    this.bored = 0;  // seconds without anything happening
    this.asleep = false;
    this.wakeAt = 0;
    // the other one
    this.approach = 0;  // how fast they move against each other
    this.apart = 9;  // seconds since they last touched
    this.under = 0;  // seconds with the other one sitting on top
    this.watchUntil = 0;
    // pottering about
    this.roam = null;  // {hops: how many are left, to: place, toFriend}
    this.glance = 0;  // looking to one side: -1 or 1, until glanceUntil
    this.glanceUntil = 0;
    // when it may do each thing next (compared with this.time)
    this.due = {
      friend: between(5, 9), bump: 0, visit: between(14, 26), blink: 1.6, ear: 2.4, hop: between(9, 16),
      roam: between(3.5, 6), fluff: 2, turn: .8,
    };
  }

  feel(mood, seconds) {
    this.mood = mood;
    this.moodLeft = seconds;
  }

  /** how lively the ears twitch */
  get liveliness() { return 1; }

  /** how fast it breathes. Not the same for both, or they would look like one toy and its mirror image */
  get breathing() { return 2.5; }

  /** 1 upright, 0 on its side, -1 on its head */
  get uprightness() { return this.body.up[2]; }

  /** where its face points */
  facing() {
    const R = this.body.rotation, F = this.face3.F;
    return [0, 1, 2].map(r => R[3 * r] * F[0] + R[3 * r + 1] * F[1] + R[3 * r + 2] * F[2]);
  }

  /** something happened: no longer bored, and wide awake */
  stir() {
    this.bored = 0;
    this.roam = null;
    this.due.roam = this.time + between(4.5, 9);
    if (!this.asleep) return;
    this.asleep = false;
    this.feel('wow', .5);
    this.voice.eep();
    this.flick(9);
  }

  flick(speed) {
    this.ears[0].speed += speed;
    this.ears[1].speed += speed;
  }

  landed(velocity) {
    const speed = hypot(...velocity);
    if (speed < .45) return;
    this.voice.thump(speed);
    this.highest = 0;
    if (!this.roam) {
      this.flick(-speed * 2.2);
      this.due.turn = this.time + .55;
    }
    if (speed > 1.5) {
      this.feel('oof', .2 + .06 * speed);
      this.voice.oof(speed);
      this.nextMood = this.dizzy > .75 ? 'dizzy' : speed > 2.2 && random() < .6 ? 'shake' : 'joy';
    }
  }

  /* ---- pottering about: little shoves, a pause, now and then a bigger hop that swings it round ---- */

  /** what the next hop is like. turn: how far to turn, dice: 0 ... 1 */
  gait(turn, dice) {
    return dice < .62 ?
        {up: between(.62, .85), go: between(.05, .085), spin: turn * .6, rest: random() < .3 ? .06 : between(.3, .75)} :
        {up: between(1.1, 1.45), go: between(.10, .16), spin: turn * .8, rest: between(.45, .95)};
  }

  potter() {
    const {body, time, roam} = this, [x, y] = body.center;
    const facing = this.facing(), heading = atan2(facing[1], facing[0]);
    if (roam.hops <= 0) {  // that will do
      this.roam = null;
      this.due.roam = time + between(5, 12);
      this.due.turn = time + between(.5, 1.1);
      this.due.hop = max(this.due.hop, time + 4);
      return;
    }
    if (roam.toFriend) {
      const friend = this.friend.body.center, distance = hypot(x - friend[0], y - friend[1]) || 1;
      roam.to = friend;
      if (distance < .272 || (roam.hops < 2 && distance < .33)) {
        this.roam = null;
        this.due.roam = time + between(6, 12);
        this.cuddle();
        return;
      }
      if (!this.friend.body.touching) roam.toFriend = false;
    } else if (hypot(roam.to[0] - x, roam.to[1] - y) < .08 || !this.hooks.isFree(roam.to)) {
      roam.to = this.hooks.pickSpot();
    }
    const turn = turnBetween(heading, atan2(roam.to[1] - y, roam.to[0] - x));
    const far = hypot(roam.to[0] - x, roam.to[1] - y);
    const dice = random(), swing = abs(turn) > .9;
    roam.hops--;
    let {up, go, spin, rest} = swing ?
        {up: between(1.15, 1.4), go: .12, spin: clamp(turn, -2.3, 2.3), rest: between(.35, .8)} :
        this.gait(turn, dice);
    const flight = 2 * up / GRAVITY + .05;  // seconds
    const way = heading + (swing ? spin : turn * .7);
    const speed = min(go, far + .02) / flight;  // the landing drags, so aim a little long
    this.act = {
      kind: 'hop', time: 0, velocity: [cos(way) * speed * 1.25, sin(way) * speed * 1.25, up],
      spin: [0, 0, spin / flight * 1.2], quick: up < 1, soft: true, pull: up < 1 ? .35 : .55,
    };
    if (random() < .22) {  // stop and look around
      rest += between(.7, 1.3);
      this.glance = oneOf(-1, 1);
      this.glanceUntil = time + flight + rest;
    }
    this.due.turn = time + .2 + flight + rest;
    this.hopped(up);
    if (this.mood === 'idle' || this.mood === 'awake') {
      this.feel(up > 1 ? (random() < .4 ? 'joy' : 'awake') : 'awake', .7);
    }
  }

  /** called at every hop, so that a toy can add something */
  hopped(up) {}

  /** a little something while it sits there. turn: how far away it looks from the camera */
  idea(time, turn) {
    if (random() < .5) {
      this.act = {kind: 'hop', time: 0, velocity: [0, 0, .8], spin: [0, 0, turn * 3]};
    } else {
      this.act = {kind: 'waggle', time: 0};
    }
    if (this.mood === 'awake' || this.mood === 'idle') this.feel('content', 1);
    this.due.hop = time + between(9, 18);
  }

  /* ==== before each frame of the simulation: set the muscles ==== */
  before(step) {
    const {body} = this;
    this.time += step;
    const time = this.time;
    const breath = this.asleep ? .024 * sin(time * this.breathing * .65) : .011 * sin(time * this.breathing);
    // how tall, how wide and (from tail to nose) how long it wants to be; acts add to it
    const squash = {tall: 1 + breath, wide: 1 - breath * .35, long: 1};
    if (this.act) {
      this.act.time += step;
      this.move(this.act, this.act.time, step, squash);
    }
    if (this.air > .12) squash.tall += .05;  // stretches out in the air
    this.hooks.shape(squash);  // climbing and gliding

    const [x, y, z, nose] = this.muscles;
    x.goal = y.goal = squash.wide;
    z.goal = squash.tall;
    nose.goal = squash.long;
    const parts = max(1, Math.ceil(step / .004)), h = step / parts;
    for (let i = 0; i < parts; i++) {
      for (const m of this.muscles) {
        m.speed += ((m.goal - m.at) * 1500 - m.speed * 62) * h;
        m.at += m.speed * h;
      }
      for (const ear of this.ears) {
        ear.speed += ((ear.goal - ear.at) * 200 - ear.speed * 11) * h;
        ear.at += ear.speed * h;
      }
    }
    // shaking itself fluffs it up
    body.heal = this.act && (this.act.kind === 'shake' || this.act.kind === 'wriggle') ? 3.5 :
        this.roam ? .5 : body.stuffing.heal;
    for (let k = 0; k < 3; k++) body.stretch[k] = clamp(this.muscles[k].at, .7, 1.3);
    body.long = clamp(nose.at, .7, 1.35);
    this.moveLimbs(step);
  }

  /** one frame of whatever it is busy with */
  move(act, time, step, squash) {
    const {body} = this;
    switch (act.kind) {
      case 'hop':
        this.moveHop(act, time, step, squash);
        break;
      case 'jiggle':
        squash.tall += .07 * sin(time * 34) * exp(-time * 4);
        squash.wide -= .05 * sin(time * 34) * exp(-time * 4);
        if (time > .9) this.act = null;
        break;
      case 'sneeze':
        if (time < .15) {  // aaah ...
          squash.tall = 1.07;
          squash.wide = .97;
          break;
        }
        squash.tall = .9;
        squash.wide = 1.05;
        if (!act.started) {  // choo
          act.started = true;
          const facing = this.facing();
          if (body.touching) {
            body.push([-facing[0] * .55, -facing[1] * .55, .75], cross([0, 0, 1], facing).map(q => -q * 2.2));
          }
          this.flick(-9);
        }
        if (time > .4) {
          this.act = null;
          this.feel('awake', 1);
        }
        break;
      case 'shake':
        if (body.touching) {
          const twist = sin(time * 30) * 14 * sin(min(1, time / .7) * PI) * step * 8;
          body.push([0, 0, 0], body.up.map(q => q * twist));
        }
        if (time > .7) {
          this.act = null;
          this.feel('joy', .9);
        }
        break;
      case 'wriggle': {  // rocks itself loose, then hops round onto its bottom
        const rock = sin(time * 24);
        squash.tall += .05 * rock;
        if (body.touching) body.push([0, 0, 0], act.axis.map(q => q * rock * min(1, time * 3) * step * 22));
        if (time > .45) {
          this.act =
              {kind: 'hop', time: .05, velocity: act.velocity, spin: act.spin, upright: true, axis: act.axis};
        }
        break;
      }
      case 'nuzzle': {
        const [x, y] = [0, 1].map(k => this.friend.body.center[k] - body.center[k]), distance = hypot(x, y) || 1;
        const lean = max(0, sin(time * 7.5));
        if (body.touching) {
          body.push([x / distance * lean * step * 7, y / distance * lean * step * 7, 0],
                    [0, 0, sin(time * 15) * step * 10]);
        }
        squash.tall += .03 * lean;
        if (time > 1.5) this.act = null;
        break;
      }
      case 'stretch': {
        const tall = sin(min(1, time / 1.3) * PI);
        squash.tall += .13 * tall;
        squash.wide -= .05 * tall;
        if (time > 1.3) this.act = null;
        break;
      }
      case 'waggle':
        if (body.touching) body.push([0, 0, 0], [0, 0, sin(time * 22) * step * 30]);
        squash.tall -= .03;
        if (time > .6) this.act = null;
        break;
      case 'dine':
        this.hooks.dine(step, squash);
        break;
      default:
        this.moveOwn(act, time, step, squash);
    }
  }

  moveHop(act, time, step, squash) {
    const {body} = this, crouch = act.crouch ?? (act.quick ? .10 : .17);
    if (time < crouch) {  // down ...
      squash.tall = act.squat ?? (act.quick ? .88 : .80);
      squash.wide = act.squat ? min(1.12, 2 - act.squat) : act.quick ? 1.06 : 1.10;
      return;
    }
    if (!act.started) {  // ... and up
      act.started = true;
      if (act.replace) {
        const v = body.velocity;
        body.push([act.velocity[0] - v[0] * .85, act.velocity[1] - v[1] * .85, act.velocity[2] - min(0, v[2]) * .5],
                  act.spin.map((q, i) => q - body.spin[i] * .7), act.pull || 0);
      } else {
        body.push(act.velocity, act.spin, act.pull || 0);
      }
      if (!act.soft || random() < .35) this.voice.squeak([[0, 1200], [.06, 1550]], act.soft ? .02 : .03);
    }
    squash.tall = time < crouch + .10 ? 1.16 : 1;
    squash.wide = time < crouch + .10 ? .94 : 1;
    if (act.upright && !body.touching) {  // like a cat, it twists itself the right way up on the way down
      const axis = cross(body.up, [0, 0, 1]), length = hypot(...axis), tilt = acos(clamp(body.up[2], -1, 1));
      const about = length > .05 ? axis.map(q => q / length) : act.axis;
      const speed = min(15, tilt * 13), grip = min(1, step * 26);
      body.push([0, 0, 0], about.map((q, i) => (q * speed - body.spin[i]) * grip));
    }
    if (time > (act.upright ? .75 : act.quick ? .3 : act.soft ? .42 : .6)) this.act = null;
  }

  /** acts that only one kind of toy knows */
  moveOwn(act, time, step, squash) {}

  moveLimbs(step) {
    this.body.ears.forEach((ear, i) => {
      const {at, speed, goal} = this.ears[i];
      ear.angle = clamp(at, -1, 1) * (i ? -1 : 1);
      ear.tone = .12 + min(.9, abs(speed) * .05 + abs(goal) * 1.2);
    });
  }

  /* ==== after each frame: notice, react, decide, and pull a face ==== */
  after(step, seconds) {
    const {body} = this, on = body.touching > 0, time = this.time;
    const speed = hypot(...body.velocity), spin = hypot(...body.spin);
    this.moodLeft -= step;
    this.bored += seconds;
    this.dizzy = clamp(this.dizzy + (on ? 0 : max(0, spin - 8) * .16) * step - step * .16, 0, 1.8);
    this.noticeFriend(step, seconds, on);

    if (on) {
      if (this.air > .07) this.landed(this.fallSpeed.map((v, k) => v - body.velocity[k] * .4));
      this.air = 0;
      this.still = speed < .34 && spin < 3 ? this.still + step : 0;
    } else {
      let low = 9;
      for (let i = 0; i < body.bodyCount; i++) low = min(low, body.place[3 * i + 2]);
      low -= this.groundHeight || 0;
      if (this.air > .05 && low > this.highest) this.highest = low;
      this.air += step;
      this.fallSpeed = body.velocity.slice();
      this.still = 0;
      if (this.moodLeft <= 0 && this.air > .16) this.feel(speed > 1.3 || this.highest > .25 ? 'whee' : 'awake', .12);
    }

    if (this.moodLeft <= 0 && this.nextMood) {
      const next = this.nextMood;
      this.nextMood = null;
      if (next === 'dizzy') {
        this.feel('dizzy', 2.1);
        this.voice.woozy();
        this.dizzy = .3;
        this.due.turn = time + 2.4;
      } else if (next === 'shake') {
        this.act = {kind: 'shake', time: 0};
        this.feel('squint', .7);
      } else {
        this.feel('joy', 1);
        this.voice.giggle();
      }
    } else if (this.moodLeft <= 0 && on) {
      this.feel(this.asleep ? 'sleep' : this.bored < 9 ? 'awake' : this.bored > 88 ? 'sleepy' : 'idle', .2);
    }

    if (this.still > (this.roam ? .1 : .3) && !this.act && this.mood !== 'dizzy' && time > this.due.turn) this.decide();
    this.dozeAndWake(on);
    this.twitchEars();
    this.pullFace(step, seconds);
  }

  /** its own ideas, once things are quiet */
  decide() {
    const {body, time, friend, due} = this, [x, y, z] = body.center;
    if (body.up[2] < .80) return this.rollUpright();
    if (friend) {
      const other = friend.body.center;
      if (hypot(x - other[0], y - other[1]) < .17 && z > other[2] + .05) return this.hopOff(other);
    }
    this.flips = 0;
    if (this.roam) return this.potter();
    if (this.asleep) return;
    if (body.lump > .34 && this.still > 1.3 && time > due.fluff) {  // gives itself a shake to plump up again
      this.act = {kind: 'shake', time: 0};
      this.feel('squint', .7);
      this.voice.squeak([[0, 1000], [.08, 1250], [.16, 1050], [.24, 1300]], .03);
      due.turn = time + 1.3;
      due.fluff = time + between(20, 32);
      return;
    }
    if (time > due.roam && this.bored < 85) {
      if (friend && time > due.visit && friend.uprightness > .8 && friend.still > .3) {
        due.visit = time + between(24, 48);
        this.roam = {hops: 11, to: friend.body.center, toFriend: true};
        this.watchUntil = time + 3;
      } else {
        this.roam = {hops: 3 + (random() * 6 | 0), to: this.hooks.pickSpot()};
      }
      return;
    }
    // turn towards the camera, or have an idea
    const facing = this.facing(), heading = atan2(facing[1], facing[0]);
    const turn = turnBetween(heading, atan2(this.camera.y - y, this.camera.x - x));
    if (abs(turn) > .5) {
      const up = .85, flight = 2 * up / GRAVITY;
      this.act =
          {kind: 'hop', time: 0, velocity: [0, 0, up], spin: [0, 0, clamp(turn, -1.3, 1.3) / flight * 1.15]};
      due.turn = time + .95;
    } else if (time > due.hop) {
      this.idea(time, turn);
    }
  }

  /** fallen over: roll back onto its bottom, harder each time it doesn't work */
  rollUpright() {
    const {up} = this.body, axis = cross(up, [0, 0, 1]), length = hypot(...axis), facing = this.facing();
    const about = length > .15 ? axis.map(q => q / length) : [facing[1], -facing[0], 0];
    const tilt = acos(clamp(up[2], -1, 1));
    const speed = 1.0 + .36 * tilt + .18 * this.flips, flight = 2 * speed / GRAVITY;
    const spin = min(20, tilt * 1.05 / flight);
    this.flips = min(4, this.flips + 1);
    this.stir();
    this.feel('squint', .55);
    this.act = {kind: 'wriggle', time: 0, axis: about, velocity: [0, 0, speed], spin: about.map(q => q * spin)};
    this.due.turn = this.time + 1.25;
    this.voice.squeak([[0, 900], [.1, 1150], [.2, 1000]], .035);
  }

  /** sitting on the other one: hop down */
  hopOff(other) {
    const [x, y] = this.body.center;
    let way = atan2(y - other[1], x - other[0]);
    if (random() < .3 + .1) way = between(-PI, PI);
    const speed = 1.35 + .1, flight = 2.3 * speed / GRAVITY;
    this.stir();
    this.feel('awake', .8);
    this.act = {
      kind: 'hop', time: 0, velocity: [cos(way) * .27 / flight, sin(way) * .27 / flight, speed], spin: [0, 0, 0],
      upright: true, axis: CAT_AXIS,
    };
    this.due.turn = this.time + 1.3;
    this.voice.squeak([[0, 1000], [.07, 1400]], .04);
  }

  dozeAndWake(on) {
    const {time, due} = this;
    if (!this.asleep && this.bored > 96 && on && !this.roam && this.uprightness > .8) {
      this.asleep = true;
      this.wakeAt = time + between(16, 28);
      this.voice.yawn();
      this.act = null;
    }
    if (this.asleep && time > this.wakeAt) {
      this.asleep = false;
      this.bored = 12;
      this.feel('sleepy', 1.4);
      due.turn = time + 1.6;
      due.roam = time + between(3, 5);
      this.act = {kind: 'stretch', time: 0};
      this.voice.yawn();
    }
  }

  twitchEars() {
    if (this.time > this.due.ear) {
      this.ears[random() * 2 | 0].speed += between(5, 8) * this.liveliness * oneOf(-1, 1) * (this.asleep ? .5 : 1);
      this.due.ear = this.time + (random() < .2 ? .2 : between(3.5, 8));
    }
    if (this.ears.length === 2) {
      const mood = this.mood;
      this.ears[0].goal = this.ears[1].goal =
          mood === 'wow' || mood === 'whee' ? .5 : mood === 'dizzy' || this.asleep ? -.35 : mood === 'content' ? -.18 : 0;
    }
  }

  /** glide between expressions; a change of eye style hides behind a blink */
  pullFace(step, seconds) {
    const {face, time, due} = this, wanted = {...NEUTRAL, ...FACES[this.mood]};
    const soon = 1 - exp(-seconds * 20), slowly = 1 - exp(-seconds * 9);
    if (wanted.eyes !== face.eyes) {
      this.lids = max(0, this.lids - seconds * 22);
      if (this.lids <= .15) face.eyes = wanted.eyes;
    } else {
      this.lids = min(1, this.lids + seconds * 13);
    }
    if (time > due.blink && !this.asleep) {
      this.blinkedAt = time;
      due.blink = time + (random() < .22 ? .34 : between(2.2, 5.6));
    }
    const since = time - (this.blinkedAt ?? -9);
    const blink = since > .26 ? 1 : since < .09 ? 1 - since / .09 : since < .12 ? 0 : (since - .12) / .14;
    face.happy += (wanted.happy - face.happy) * soon;
    this.eyelid += (wanted.open - this.eyelid) * soon;
    face.open = max(0, min(this.lids, face.eyes ? 1 : min(this.eyelid * blink, 1 - face.happy)));
    for (const part of ['wide', 'mouth', 'grin', 'glint']) face[part] += (wanted[part] - face[part]) * soon;
    face.blush += (wanted.blush - face.blush) * slowly;

    // where the eyes look: at the other one, or at `gazeAt`, which play.js sets to the camera or the food
    const {body, face3} = this, R = body.rotation;
    const target = this.friend && time < this.watchUntil ? this.friend.body.center : this.gazeAt;
    const way = [0, 1, 2].map(k => target[k] - body.center[k]), distance = hypot(...way);
    const along = side => [0, 1, 2].reduce(
        (sum, r) => sum + way[r] * (R[3 * r] * side[0] + R[3 * r + 1] * side[1] + R[3 * r + 2] * side[2]), 0) / distance;
    const lookX = this.glance && time < this.glanceUntil ? this.glance * 1.2 : clamp(along(face3.R) * 3, -1.3, 1.3);
    if (this.glance && time > this.glanceUntil) this.glance = 0;
    const lookY = clamp(along(face3.U) * 2.4, -1, 1);
    face.lookX += (lookX - face.lookX) * slowly;
    face.lookY += (lookY - face.lookY) * slowly;
  }

  /* ---- the other toy: watch it, bump into it, snuggle up to it ---- */

  noticeFriend(step, seconds, on) {
    const {friend, body, time, due} = this;
    if (!friend) return;
    const other = friend.body;
    const way = [0, 1, 2].map(k => other.center[k] - body.center[k]), distance = hypot(...way);
    const approach = hypot(...[0, 1, 2].map(k => other.velocity[k] - body.velocity[k]));
    const itsSpeed = hypot(...other.velocity);
    if (body.bump > 0) {
      const speed = this.approach;
      if (this.apart > .2 && speed > .9 && time > due.bump) {
        due.bump = time + .5;
        this.stir();
        this.flick(-min(9, speed * 2.5));
        this.feel(speed > 2.4 ? 'oof' : 'wow', .3 + .05 * speed);
        this.nextMood = random() < .7 ? 'joy' : 'shake';
        if (speed > 2.2) {
          this.voice.oof(speed);
        } else {
          this.voice.eep();
        }
        this.voice.thump(speed * .8);
      }
      this.apart = 0;
    } else {
      this.apart += step;
    }
    this.approach = approach;

    if (friend.air > .1 && itsSpeed > .5) {  // look, it's flying!
      this.watchUntil = time + .7;
      if ((!this.asleep && this.mood === 'idle' || this.mood === 'awake') && itsSpeed > 2.4 && this.moodLeft <= .1) {
        this.feel('wow', .5);
      }
    } else if (!this.asleep && time > due.friend) {
      this.watchUntil = time + between(1, 2.4);
      due.friend = time + between(6, 14);
      if (friend.watchUntil > time && this.mood === 'idle') {  // caught each other looking
        this.feel('shy', 1.2);
        if (friend.mood === 'idle') friend.feel('shy', 1.2);
      }
    }
    const onTop = distance < .2 && way[2] > .055 && other.touching;
    this.under = onTop && on ? this.under + step : 0;
    if (this.under > .25 && !this.asleep && this.moodLeft <= .05) this.feel('squint', .25);  // somebody sits on me
    if (friend.asleep && !this.asleep) this.bored += seconds * 1.5;  // sleepiness is catching
  }

  cuddle() {
    const {friend} = this;
    this.act = {kind: 'nuzzle', time: 0};
    this.watchUntil = this.time + 2.6;
    friend.watchUntil = friend.time + 2.6;
    this.feel('shy', 2.2);
    this.voice.coo();
    this.due.turn = this.time + 2.8;
    if (!friend.asleep && !friend.act) {
      friend.feel('shy', 2.4);
      friend.roam = null;
      friend.due.turn = max(friend.due.turn, friend.time + 2.8);
      friend.flick(3);
    } else if (friend.asleep) {
      this.bored += 25;
    }
  }
}

/* ==== Pum ====

   He waddles rather than hops, swishes his tail, waves his little arms, flutters his gills, gulps and yawns.
   ears[0] and [1] are the gills, ears[2] and [3] the arms. */
const LEFT_ARM = 2, RIGHT_ARM = 3;
const IDEAS = {  // how likely each is, and how long until the next idea may come
  wave: {chance: 3, lasts: 1.9},
  pat: {chance: 2.4, lasts: 1.5},
  wag: {chance: 2.6, lasts: 1.7},
  gulp: {chance: 2.2, lasts: 1},
  yawn: {chance: .5, lasts: 2.3},
  flop: {chance: 1.6, lasts: 1.3},
  tilt: {chance: 2.2, lasts: 2},
  ripple: {chance: 2.2, lasts: 1.6},
};

class Axolotl extends Brain {
  makeVoice() { return new BubbleVoice; }

  /** gills are frayed felt: they stir, they don't snap */
  get liveliness() { return .45; }

  get breathing() { return 1.9; }

  reset() {
    super.reset();
    this.neck = this.neck || {tail: {at: 0, speed: 0}, turn: {at: 0, speed: 0}, nod: {at: 0, speed: 0}};
    this.wag = 0;  // how happily the tail swishes
    this.wagPhase = this.wagPhase || 0;
    this.extraTurn = this.extraNod = 0;  // of the head, set anew by an act every frame
    this.side = 1;  // which way the next waddle leans
    this.lastIdea = '';
    this.due.hop = between(2.5, 5);
    this.due.roam = between(6, 10);
  }

  flick(speed) {
    this.ears[0].speed += speed * .4;
    this.ears[1].speed += speed * .4;
    this.ears[2].speed += speed * .7;
    this.ears[3].speed += speed * .7;
  }

  gait(turn, dice) {
    this.side = -this.side;
    return dice < .78 ? {  // waddle, waddle, waddle
      up: between(.52, .70), go: between(.05, .075), spin: turn * .5 + this.side * between(.18, .34),
      rest: random() < .72 ? .05 : between(.3, .8),
    } : {  // and a belly flop
      up: between(1.0, 1.3), go: between(.10, .15), spin: turn * .8, rest: between(.6, 1.1),
    };
  }

  hopped(up) {
    this.wag = max(this.wag, .8);
    if (up <= 1) return;
    const facing = this.facing(), {spin} = this.act;
    spin[0] -= facing[1] * 2.6;  // tip forward
    spin[1] += facing[0] * 2.6;
    this.ears[LEFT_ARM].speed += 9;
    this.ears[RIGHT_ARM].speed += 9;
  }

  cuddle() {
    super.cuddle();
    this.wag = 1.6;
  }

  idea(time) {
    // draw one, but never the same twice in a row
    const list = Object.entries(IDEAS)
                     .filter(([name]) => name !== this.lastIdea)
                     .map(([name, {chance}]) => [name, name === 'yawn' && this.bored > 22 ? 2.4 : chance]);
    let left = random() * list.reduce((sum, [, chance]) => sum + chance, 0), kind = list[0][0];
    for (const [name, chance] of list) {
      left -= chance;
      if (left <= 0) {
        kind = name;
        break;
      }
    }
    this.lastIdea = kind;
    this.due.hop = time + between(4, 9.5);
    this.side = oneOf(-1, 1);
    this.due.turn = time + IDEAS[kind].lasts;
    if (kind === 'flop') {
      const facing = this.facing();
      this.act = {
        kind: 'hop', time: 0, velocity: [facing[0] * .10, facing[1] * .10, 1.15],
        spin: [-facing[1] * 3.2, facing[0] * 3.2, 0], soft: true,
      };
      this.feel('joy', 1.1);
      this.voice.gulp();
      this.ears[LEFT_ARM].speed += 12;
      this.ears[RIGHT_ARM].speed += 12;
      return;
    }
    this.act = {kind, time: 0, side: this.side};
    switch (kind) {
      case 'wave':
        this.feel('joy', 1.6);
        this.voice.squeak([[0, 1100], [.10, 1500], [.22, 1250], [.34, 1600]], .045);
        break;
      case 'pat':
        this.feel('content', 1.4);
        this.voice.giggle();
        break;
      case 'wag':
        this.feel('content', 1.6);
        this.voice.coo();
        break;
      case 'yawn':
        this.feel('yawn', 1.5);
        break;
      case 'tilt':
        this.feel('awake', 1.8);
        this.voice.squeak([[0, 900], [.16, 1300]], .03);
        break;
    }
  }

  moveOwn(act, time, step, squash) {
    const {ears} = this, left = ears[LEFT_ARM], right = ears[RIGHT_ARM];
    /** rises within 1/speed seconds, falls again before `end` */
    const during = (speed, end) => min(1, time * speed, max(0, (end - time) * speed));
    let lasts;  // `reach` is how far an act moves a gill or an arm; it adds to what moveLimbs does anyway
    switch (act.kind) {
      case 'wave': {
        lasts = 1.75;
        const [arm, other] = act.side > 0 ? [left, right] : [right, left];
        arm.reach = during(4, 1.7) * (.92 + .34 * sin(time * 14));
        other.reach = 0;
        break;
      }
      case 'pat': {  // pats his tummy
        lasts = 1.35;
        const much = during(5, 1.3);
        left.reach = much * (.12 + .42 * sin(time * 21));
        right.reach = much * (.12 - .42 * sin(time * 21));
        squash.tall += .018 * sin(time * 42) * much;
        this.wag = max(this.wag, .5);
        break;
      }
      case 'wag':
        lasts = 1.6;
        this.wag = max(this.wag, 1.3 * min(1, time * 4));
        this.extraTurn = .07 * sin(time * 11 + 2);
        break;
      case 'gulp': {
        lasts = .9;
        const up = time < .22 ? sin(time / .22 * PI / 2) : max(0, 1 - (time - .22) / .25);
        squash.tall += .10 * up;
        squash.wide += -.03 * up;
        this.extraNod = .16 * up;
        if (!act.started && time > .12) {
          act.started = true;
          this.feel('gulp', .22);
          this.voice.gulp();
          ears[0].speed += 1.6;
          ears[1].speed += 1.6;
        }
        break;
      }
      case 'yawn': {
        lasts = 2.1;
        const wide = sin(min(1, time / 1.7) * PI);
        squash.tall += .11 * wide;
        squash.wide += -.035 * wide;
        this.extraNod = .20 * wide;
        left.reach = right.reach = .5 * wide;
        if (!act.started && time > .15) {
          act.started = true;
          this.voice.yawn();
        }
        if (time > 1.5 && !act.drowsy) {
          act.drowsy = true;
          this.feel('sleepy', .8);
        }
        break;
      }
      case 'tilt': {  // tilts his head, wondering
        lasts = 1.8;
        const much = sin(min(1, time / 1.8) * PI) ** .6;
        this.extraTurn = act.side * .26 * much;
        this.extraNod = .10 * much;
        const facing = this.facing();
        if (this.body.touching) this.body.push([0, 0, 0], facing.map(q => q * act.side * much * step * 70));
        break;
      }
      case 'ripple': {  // a wave runs through his gills
        lasts = 1.45;
        const ripple = gill => .22 * sin(time * 13 - gill * 1.3) * sin(min(1, time / 1.4) * PI);
        ears[0].reach = ripple(0);
        ears[1].reach = ripple(1);
        break;
      }
      case 'paddle': {  // with both arms, on his back
        lasts = 1.5;
        const much = during(4, 1.5);
        left.reach = much * .75 * sin(time * 17);
        right.reach = -much * .75 * sin(time * 17);
        this.wag = max(this.wag, 1.2 * much);
        break;
      }
      default:
        return;
    }
    if (time > lasts) {
      this.act = null;
      for (const ear of ears) ear.reach = 0;
    }
  }

  moveLimbs(step) {
    const {body, ears, face, mood, neck, asleep} = this, flying = this.air > .1;
    const glad = mood === 'joy' || mood === 'content' || mood === 'whee' || mood === 'shy';
    if (!this.act) {
      for (const ear of ears) ear.reach = 0;
    }
    // tail, and with it a little of the head
    this.wag = max(glad ? .32 : 0, this.wag - step * .55);
    const swing = asleep ? .05 : .12 + min(1, this.wag) * .80;
    this.wagPhase = this.wagPhase + step * (asleep ? .7 : 1.5 + min(1.2, this.wag) * 8.5);
    const lookAside = flying ? 0 : clamp(face.lookX * .10, -.13, .13);
    const wanted = {
      tail: swing * sin(this.wagPhase) + (asleep ? .3 : 0),
      turn: lookAside + this.extraTurn + (this.act ? 0 : -.022 * sin(this.wagPhase)),
      nod: clamp(face.lookY * .05, -.05, .08) + this.extraNod + (asleep ? -.10 : 0),
    };
    this.extraTurn = this.extraNod = 0;
    for (const part in wanted) {
      const spring = neck[part];
      spring.speed += ((wanted[part] - spring.at) * 260 - spring.speed * 26) * step;
      spring.at = clamp(spring.at + spring.speed * step, -.95, .95);
    }
    body.tailBend = neck.tail.at;
    body.headTurn = neck.turn.at;
    body.headNod = neck.nod.at;

    // gills and arms never hold quite still
    const perk = mood === 'wow' ? .20 : mood === 'dizzy' || asleep ? -.18 : mood === 'content' || mood === 'shy' ? -.10 : 0;
    for (const i of [0, 1]) ears[i].goal = (ears[i].reach || 0) + perk + .045 * sin(this.time * 1.25 + i * .9);
    for (const i of [LEFT_ARM, RIGHT_ARM]) {
      ears[i].goal = (ears[i].reach || 0) +
          (flying ? .75 : mood === 'wow' ? .4 : asleep ? -.15 : .035 * sin(this.time * 2.3 + i));
    }
    body.ears.forEach((ear, i) => {
      const {at, speed, goal} = ears[i], gill = i < 2;
      ear.angle = clamp(at, gill ? -.55 : -.9, gill ? .55 : 1.15) * (i % 2 ? -1 : 1);
      ear.tone = gill ? .16 + min(.5, abs(goal) * 1.4) : .30 + min(1.7, abs(goal) * 2.2 + abs(speed) * .04);
    });
  }
}

Object.assign(globalThis, {Voice, SOUND, Brain, Axolotl});
})();
