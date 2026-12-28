// All sound. Nothing is recorded: surf, wind, creek, birds, footsteps and the toys' voices are calculated while they play.
//
// `update` runs once per picture and decides what there is to hear. soundmixer.js runs on the sound thread and makes the
// samples. (The Mac version of both is Sound.swift.)

'use strict';

/** how loud something is from here, and from which side it comes (-1 left … 1 right) */
function heardFrom(position, shot) {
  const { eye, target } = shot.camera;
  const offset = subtract(position, eye);
  const distance = lengthOf(offset);
  const forward = normalize(subtract(target, eye));
  const right = normalize(cross(forward, [0, 0, 1]));
  return { gain: 1 / Math.max(0.7, distance), pan: dot(offset, right) / Math.max(0.4, distance) * 0.8 };
}

class Sound {
  /** the usual one plays through the speakers; tests use `new Sound()` and read `outbox` instead */
  static async start() {
    const sound = new Sound();
    const context = new AudioContext({ latencyHint: 'interactive' });
    // the browser wants the worklet from an address it trusts, and a file on the disk isn't one: hand over its text
    const script = await loadFile('source/soundmixer.js', true);
    const address = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    await context.audioWorklet.addModule(address);
    const mixer = new AudioWorkletNode(context, 'mixer', { numberOfInputs: 0, outputChannelCount: [2] });
    mixer.connect(context.destination);
    sound.context = context;
    sound.port = mixer.port;
    return sound;
  }

  constructor() {
    this.outbox = []; // short sounds that begin in this picture, each a list of numbers for the mixer (see SLOT there)
    this.want = new Float32Array(12); // the levels of the sounds that never stop, in the order of CHANNEL there
    this.muted = false;
    this.clock = 0;
    this.nextBird = 3;
    this.nextGull = 4;
    this.plants = null; // how leafy each square metre is
    this.lastShot = null;
  }

  mute() {
    this.muted = !this.muted;
  }

  /** browsers keep quiet until a key or the mouse is pressed */
  wake() {
    if (this.context?.state === 'suspended') {
      this.context.resume();
    }
  }

  // ---------------------------------------------------------------- short sounds

  /**
   * One short sound: a gliding tone (whistles, squeaks), or with `noise` a puff of filtered noise.
   * path: points of the glide, [seconds, pitch] each.
   */
  add({
    noise = false, at = 0, attack = 0.018, decay = 0.2, volume = 0.1, pan = 0, echo = 0.2, path = [], cutoff = 3800,
    sharpness = 0.7, band = false, overtone = 0.25, tremor = 0, tremorDepth = 0, sine = false,
  }) {
    if (this.outbox.length >= 64) {
      return;
    }
    const side = (clamp(pan, -1, 1) + 1) * Math.PI / 4;
    const points = path.slice(0, 6);
    const sixOf = (list) => [...list, 0, 0, 0, 0, 0, 0].slice(0, 6);
    this.outbox.push([
      1, noise ? 1 : 0, -at, attack, Math.max(0.01, decay), volume, Math.cos(side) * 1.2, Math.sin(side) * 1.2, echo,
      points.length, ...sixOf(points.map(([time]) => time)), ...sixOf(points.map(([, pitch]) => pitch)),
      0, 0, 0, 0, // phases and filter memory start at rest
      cutoff, sharpness, band ? 1 : 0, overtone, tremor, tremorDepth, 0, 0, sine ? 1 : 0, 0, 0, 0, 0, 0,
    ]);
  }

  /** a round little tone, like a bubble */
  bubble(details) {
    this.add({ attack: 0.004, cutoff: 6000, overtone: 0, sine: true, ...details });
  }

  /** a toy's little noises, as the simulation asked for them: {kind, at, volume, values} */
  say({ kind, at, volume: wanted, values }, position, shot) {
    const { gain, pan } = heardFrom(position, shot);
    const volume = wanted * gain * 0.95;
    const pitch = values[0] ?? 1; // what the first value means for most of them
    if (kind === 0) { // a squeak along a line of pitches
      const path = [];
      for (let i = 0; i + 1 < values.length; i += 2) {
        path.push([values[i], values[i + 1]]);
      }
      if (path.length > 0) {
        this.add({ at, decay: path[path.length - 1][0], volume, pan, echo: 0.22, path });
      }
    } else if (kind === 1) { // a puff
      if (values.length > 3) {
        this.add({
          noise: true, at, attack: 0.004, decay: values[1], volume: volume * 1.3, pan, echo: 0.12, cutoff: values[0],
          sharpness: values[2], band: values[3] > 0,
        });
      }
    } else if (kind === 2) { // a soft thump
      this.bubble({ decay: 0.15, volume: volume * 0.50, pan, echo: 0.06, path: [[0, 120], [0.12, 52]], cutoff: 900 });
      this.add({
        noise: true, attack: 0.004, decay: 0.10, volume: Math.min(0.4, 0.09 * pitch) * gain, pan, echo: 0.08, cutoff: 420,
      });
    } else if (kind === 4) {
      this.sniff(at, volume, pan, pitch, values[1] ?? 1);
    } else if (kind === 5) { // pop!
      this.bubble({
        at, attack: 0.002, decay: 0.055, volume: volume * 0.9, pan, echo: 0.22, path: [[0, 300 * pitch], [0.045, 1050 * pitch]],
      });
      this.add({
        noise: true, at, attack: 0.001, decay: 0.018, volume: volume * 0.7, pan, echo: 0.1, cutoff: 1800, sharpness: 1.0,
        band: true,
      });
    } else if (kind === 6) {
      this.munch(at, volume, pan, Math.trunc(values[0] ?? 0));
    } else if (kind === 7) {
      this.slurp(at, volume, pan, pitch, values[1] ?? 1);
    } else { // gulp
      this.bubble({
        at, attack: 0.006, decay: 0.10, volume, pan, echo: 0.2, path: [[0, 260 * pitch], [0.085, 820 * pitch]],
      });
    }
  }

  sniff(at, volume, pan, pitch, length) {
    this.add({
      noise: true, at, attack: 0.035, decay: 0.055 * length, volume: volume * 1.5, pan, echo: 0.10,
      cutoff: 2500 * pitch * randomBetween(0.9, 1.1), sharpness: 1.3, band: true,
    });
    this.add({
      noise: true, at: at + 0.01, attack: 0.03, decay: 0.05, volume: volume * 0.6, pan, echo: 0.08, cutoff: 5200 * pitch,
      sharpness: 0.9, band: true,
    });
    this.add({
      at, attack: 0.03, decay: 0.07, volume: volume * 0.13, pan, echo: 0.15,
      path: [[0, 900 * pitch], [0.07, 1350 * pitch]],
    });
  }

  /** chewing, crunchier for some foods */
  munch(at, volume, pan, style) {
    const hard = style === 4 ? 1 : style === 0 ? 0.45 : 0.15;
    for (let i = 0; i < (style === 4 ? 6 : 4); i++) {
      this.add({
        noise: true, at: at + randomBetween(0, 0.045), attack: 0.0015, decay: randomBetween(0.010, 0.028),
        volume: volume * randomBetween(0.35, 1.05) * (0.5 + hard), pan, echo: 0.05,
        cutoff: 1300 + hard * 2400 + randomBetween(0, 1500), sharpness: 1.6, band: true,
      });
    }
    this.add({
      noise: true, at, attack: 0.006, decay: 0.05, volume: volume * 0.85, pan, echo: 0.05, cutoff: 620, sharpness: 0.9,
      band: true,
    });
  }

  /** sluuurp */
  slurp(at, volume, pan, duration, pitch) {
    for (let step = 0; step < 10; step++) {
      const progress = step / 9;
      const start = at + progress * duration * 0.92;
      this.add({
        noise: true, at: start, attack: 0.035, decay: 0.11, volume: volume * (0.45 + 0.55 * progress), pan, echo: 0.08,
        cutoff: (650 + 2300 * progress * progress) * pitch, sharpness: 3.2, band: true,
      });
      this.bubble({
        at: start + randomBetween(0, 0.03), decay: 0.045, volume: volume * 0.16, pan, echo: 0.12,
        path: [[0, (330 + 500 * progress) * pitch], [0.04, (620 + 900 * progress) * pitch]], cutoff: 5000,
      });
    }
  }

  /** touching down: needles crunch, sand hushes, stone and wood knock, water plops */
  land(hit, ground, position, shot) {
    const { gain, pan } = heardFrom(position, shot);
    const strength = Math.min(1, hit / 3) * gain;
    const puff = (at, decay, volume, cutoff, sharpness = 0.8, band = true) => this.add({
      noise: true, at, attack: 0.003, decay, volume: strength * volume, pan, echo: 0.10, cutoff, sharpness, band,
    });
    if (ground === 0) { // needles
      for (let i = 0; i < 4; i++) {
        puff(i * 0.016 + randomBetween(0, 0.012), randomBetween(0.03, 0.08), randomBetween(0.16, 0.30),
          randomBetween(1800, 5000));
      }
    } else if (ground === 1) { // sand
      puff(0, 0.13, 0.42, 1300, 0.5);
      puff(0.02, 0.20, 0.16, 4200, 0.5);
    } else if (ground === 2) { // stone and wood
      puff(0, 0.05, 0.38, 700, 1.6);
      puff(0.004, 0.025, 0.18, 2600);
    } else { // water, with drops falling back and bubbles
      puff(0, 0.10, 0.55, 520, 0.7, false);
      puff(0.012, 0.30, 0.42, 1100, 0.6);
      puff(0.05, 0.42, 0.16, 3600, 0.5);
      for (let i = 0; i < 9; i++) {
        puff(randomBetween(0.16, 0.61), randomBetween(0.012, 0.027), randomBetween(0.05, 0.15),
          randomBetween(2200, 5800), 2.2);
      }
      for (let i = 0; i < 7; i++) {
        const pitch = randomBetween(380, 1280);
        this.bubble({
          at: 0.03 + i * 0.045 + randomBetween(0, 0.03), decay: 0.07, volume: strength * 0.10,
          pan: pan + randomBetween(-0.15, 0.15), echo: 0.2, path: [[0, pitch], [0.06, pitch * 1.9]],
        });
      }
    }
  }

  /** wading: water shoved aside, with a few bubbles in it */
  slosh(speed, position, shot) {
    const { gain, pan } = heardFrom(position, shot);
    const strength = Math.min(1, speed / 2.4) * gain;
    this.add({
      noise: true, attack: randomBetween(0.03, 0.06), decay: randomBetween(0.16, 0.30), volume: strength * 0.26, pan,
      echo: 0.10, cutoff: randomBetween(620, 1320), sharpness: 0.8, band: true,
    });
    this.add({
      noise: true, at: 0.03, attack: 0.02, decay: randomBetween(0.14, 0.26), volume: strength * 0.08, pan, echo: 0.10,
      cutoff: randomBetween(2600, 4400), sharpness: 0.6, band: true,
    });
    for (let i = 0; i < 2; i++) {
      const pitch = randomBetween(320, 1020);
      this.bubble({
        at: randomBetween(0.03, 0.15), decay: randomBetween(0.05, 0.09), volume: strength * 0.06, pan, echo: 0.18,
        path: [[0, pitch], [0.06, pitch * randomBetween(1.4, 2)]],
      });
    }
  }

  // ---------------------------------------------------------------- the forest and the shore

  /** Called once per picture: how loud is the surf, the wind, the creek from here? Is it time for a bird? */
  update(game, shot) {
    this.lastShot = shot;
    if (!this.plants) {
      this.listen(game);
    }
    this.clock += shot.seconds;
    const toShore = Math.max(0, shot.camera.eye[0] - game.land.shoreX(shot.camera.eye[1]));
    const surf = this.surfLevels(game, shot, toShore);
    const [windX, windY] = shot.camera.eye;
    const gust = Waves.noise(windX * 0.055 - shot.time * 0.39, windY * 0.055 - shot.time * 0.15);
    const inForest = smooth(0, 25, windX);
    const rushing = game.soar * clamp(lengthOf(game.state[game.who].velocity) / 5, 0, 1); // past its ears as it glides
    const wind = 0.028 + 0.075 * gust * gust + 0.13 * rushing;
    const hiss = (0.006 + 0.030 * gust * gust) * inForest;
    const creek = this.creekLevels(game, shot);
    const rustle = this.rustleLevels(game, shot);
    // in the order of CHANNEL in soundmixer.js
    this.want.set([
      surf.crash, surf.wash, surf.rumble, surf.tone, wind, hiss, creek.level, creek.pan, rustle.level, rustle.pan, surf.pan,
      this.muted ? 0 : 1]);
    this.birds(inForest);
    this.gulls(toShore);
    for (const wish of game.sim.says.slice(0, 12)) {
      this.say(wish, game.state[clamp(wish.who, 0, 1)].center, shot);
    }
    if (this.port) {
      this.port.postMessage({ want: this.want, voices: this.outbox });
      this.outbox = [];
    }
  }

  /** the surf: loud when a wave breaks at your height of the coast */
  surfLevels(game, shot, toShore) {
    const { waves } = game.sim;
    const { eye, target } = shot.camera;
    const near = 1 / (1 + (toShore / 26) ** 1.25);
    const breaking = waves.crash(eye[1], shot.time) * 0.85 + waves.crash(eye[1] + 26, shot.time) * 0.45;
    const edgeSpeed = Math.abs(waves.swash(eye[1], shot.time + 0.3) - waves.swash(eye[1], shot.time));
    const forward = normalize(subtract(target, eye));
    return {
      crash: Math.min(1.3, breaking) * near * 0.50,
      wash: clamp(edgeSpeed * 0.8, 0, 1.2) * near * near * 0.30 + near * 0.02,
      rumble: 0.030 + near * 0.16,
      tone: 300 + 5200 * near,
      pan: clamp(-forward[1], -1, 1) * 0.75, // the sea is in the west
    };
  }

  /** the creek: how far is the nearest bit of it, and on which side */
  creekLevels(game, shot) {
    const { creek } = game.sim;
    const { eye } = shot.camera;
    let nearest = null;
    let least = 1e9;
    for (let row = 0; row < creek.rows; row += 5) {
      const { x, y, z } = creek.middle(row);
      const point = [x, y, z];
      const distance = distanceOnGround(point, eye);
      if (distance < least) {
        least = distance;
        nearest = point;
      }
    }
    const level = 0.20 / (1 + (least / 3.2) ** 1.7);
    const { pan } = heardFrom(nearest, shot);
    // now and then a single bubble
    if (level > 0.02 && Math.random() < shot.seconds * 22) {
      const pitch = 420 + 1300 * Math.random() * Math.random();
      this.bubble({
        at: randomBetween(0, 0.016), attack: 0.003, decay: randomBetween(0.03, 0.09),
        volume: level * (0.05 + 0.28 * Math.random() * Math.random()), pan: pan + randomBetween(-0.4, 0.4), echo: 0.15,
        path: [[0, pitch], [0.05, pitch * randomBetween(1.2, 1.9)]],
      });
    }
    return { level, pan };
  }

  /** leaves brushing past the toys */
  rustleLevels(game, shot) {
    let sum = 0;
    let panSum = 0;
    for (const { center, velocity, ground } of game.state) {
      const column = clamp(Math.trunc(center[0] + 256), 0, 511);
      const row = clamp(Math.trunc(center[1] + 256), 0, 511);
      const { gain, pan } = heardFrom(center, shot);
      const isLow = center[2] - ground < 0.7;
      const loudness = isLow ? this.plants[row * 512 + column] * Math.min(2.4, lengthOf(velocity)) * gain : 0;
      sum += loudness;
      panSum += loudness * pan;
    }
    return { level: Math.min(0.20, sum * 0.085), pan: sum > 0.001 ? panSum / sum : 0 };
  }

  /** varied thrush, Pacific wren and Swainson's thrush in the woods */
  birds(inForest) {
    if (this.clock <= this.nextBird || inForest <= 0.3) {
      return;
    }
    this.nextBird = this.clock + randomBetween(2.5, 9.5);
    const pan = randomBetween(-0.9, 0.9);
    const loudness = randomBetween(0.35, 1);
    const pick = Math.random();
    if (pick < 0.42) { // varied thrush: one long, buzzing, lonely note
      const pitch = [2650, 3100, 3520, 4150][Math.trunc(Math.random() * 3.99)];
      this.add({
        attack: 0.25, decay: 1.7, volume: 0.034 * loudness, pan, echo: 0.9, path: [[0, pitch], [1.9, pitch * 0.998]],
        cutoff: 9000, overtone: 0.05, tremor: 74, tremorDepth: 0.45, sine: true,
      });
    } else if (pick < 0.68) { // Pacific wren: a very long, very fast jumble
      let at = 0;
      const notes = Math.trunc(randomBetween(26, 52));
      for (let i = 0; i < notes; i++) {
        const pitch = randomBetween(3800, 7200);
        this.bubble({
          at, decay: 0.045, volume: 0.026 * loudness, pan, echo: 0.7,
          path: [[0, pitch], [0.04, pitch * randomBetween(0.7, 1.3)]], cutoff: 12000,
        });
        at += randomBetween(0.052, 0.077);
      }
    } else { // Swainson's thrush: a flute that spirals upwards
      for (let i = 0; i < 7; i++) {
        const pitch = 1500 * 1.13 ** i;
        this.add({
          at: i * 0.16, attack: 0.02, decay: 0.17, volume: 0.032 * loudness, pan, echo: 0.95,
          path: [[0, pitch], [0.05, pitch * 1.42], [0.10, pitch * 1.18], [0.17, pitch * 1.62]], cutoff: 9000,
          overtone: 0.08, sine: true,
        });
      }
    }
  }

  /** gulls over the sand */
  gulls(toShore) {
    if (this.clock <= this.nextGull) {
      return;
    }
    this.nextGull = this.clock + randomBetween(5, 16);
    const gain = 1 / (1 + (toShore / 45) ** 1.6);
    if (gain <= 0.12) {
      return;
    }
    const pan = randomBetween(-0.9, 0.9);
    const pitch = randomBetween(900, 1250);
    const calls = 1 + Math.trunc(Math.random() * 4.5);
    for (let call = 0; call < calls; call++) {
      this.add({
        at: call * 0.42, attack: 0.03, decay: 0.34, volume: 0.030 * gain, pan, echo: 0.6,
        path: [[0, pitch], [0.07, pitch * 1.75], [0.20, pitch * 1.55], [0.34, pitch * 1.05]], cutoff: 4200, overtone: 0.6,
        tremor: 38, tremorDepth: 0.25,
      });
    }
  }

  /** prepares the map of rustling leaves, and lets the game tell about landings and wading */
  listen(game) {
    const { assets } = game.solids;
    const leavesByName = [['fern', 0.55], ['salal', 0.5], ['berry', 0.5], ['huckle', 0.5], ['deerfern', 0.35], ['young', 0.3]];
    const leavesOfKind = assets.kinds.map(
      ({ name }) => leavesByName.find(([start]) => name.startsWith(start))?.[1] ?? 0);
    this.plants = new Float32Array(512 * 512);
    for (let number = 0; number < assets.count; number++) {
      const { place, scale: size, kind } = assets.object(number);
      const leaves = leavesOfKind[kind] * size;
      const column = Math.trunc(place[0] + 256);
      const row = Math.trunc(place[1] + 256);
      if (leaves > 0 && column > 0 && row > 0 && column < 511 && row < 511) {
        const square = row * 512 + column;
        this.plants[square] += leaves;
        for (const neighbour of [1, -1, 512, -512]) {
          this.plants[square + neighbour] += leaves * 0.3;
        }
      }
    }
    for (let square = 0; square < this.plants.length; square++) {
      this.plants[square] = Math.min(1, this.plants[square]);
    }
    game.sloshing = (who, speed) => this.slosh(speed, game.state[who].center, this.lastShot);
    game.landed = (who, hardness, ground) => this.land(hardness, ground, game.state[who].center, this.lastShot);
  }
}
