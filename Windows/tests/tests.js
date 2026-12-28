// Plays the game without showing it, as fast as the computer can. run.mjs puts this into the game's page (index.html?tests);
// the matching tests of the Mac version are in Pictures.swift and Tests.swift.

'use strict';

const problems = [];

function reportProblem(error) {
  problems.push(String(error.stack ?? error));
}

let graphics;
let assets;
let engine;
let game;
let output; // the picture to draw into

/** loads everything; gives a line about how long it took */
async function loadEverything(width, height) {
  const start = performance.now();
  graphics = await Graphics.start();
  graphics.device.onuncapturederror = ({ error }) => reportProblem(new Error(error.message.slice(0, 1500)));
  graphics.shaders = await loadJSON('Assets/shaders.json');
  assets = await Assets.load(graphics, 'Assets', () => {});
  engine = new Engine(graphics, assets, 'rgba8unorm');
  output = graphics.picture('rgba8unorm', width, height);
  const drawing = engine.prepare('Assets');
  game = await Game.load(engine, assets);
  await drawing;
  await graphics.ready();
  await graphics.queue.onSubmittedWorkDone();
  return `loaded in ${((performance.now() - start) / 1000).toFixed(1)} s`;
}

/** the finished picture as a PNG file, in letters (base64) */
async function pictureFile() {
  const pixels = await graphics.readPixels(output);
  for (let i = 3; i < pixels.length; i += 4) {
    pixels[i] = 255;
  }
  const { width, height } = output;
  const canvas = new OffscreenCanvas(width, height);
  const image = new ImageData(new Uint8ClampedArray(pixels.buffer), width, height);
  canvas.getContext('2d').putImageData(image, 0, 0);
  const file = await canvas.convertToBlob({ type: 'image/png' });
  const bytes = new Uint8Array(await file.arrayBuffer());
  let letters = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    letters += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(letters);
}

/** still pictures from a fixed place: "x,y,height,yaw,pitch[,fov]" */
async function still(text, frames) {
  const [x, y, above, yaw, pitch, fov = 52] = text.split(',').map(Number);
  const height = Math.max(assets.land.at(x, y), x < -40 ? 0 : -99) + above;
  const shot = new Shot();
  const direction = [
    Math.cos(yaw * DEGREES) * Math.cos(pitch * DEGREES), Math.sin(yaw * DEGREES) * Math.cos(pitch * DEGREES),
    Math.sin(pitch * DEGREES)];
  const eye = [x, y, height];
  shot.camera = { eye, target: add(eye, direction), fov };
  shot.focus = addScaled(eye, direction, 1.1);
  const { toys, food, depthOfField } = engine;
  engine.toys = null;
  engine.food = null;
  engine.depthOfField = 0;
  engine.frame = 0;
  for (let frame = 0; frame < frames; frame++) {
    shot.time = 20 + frame / 60;
    shot.cut = frame === 0;
    engine.render(shot, output.view, output.width, output.height);
    if (frame % 4 === 3) {
      await graphics.queue.onSubmittedWorkDone();
    }
  }
  Object.assign(engine, { toys, food, depthOfField });
  return pictureFile();
}

/** how the toy you play is doing, in one line */
function describe() {
  const toy = game.state[game.who];
  const [x, y, z] = toy.center;
  return `at (${x.toFixed(1)} ${y.toFixed(1)} ${z.toFixed(2)}) ground ${toy.ground.toFixed(2)} `
    + `speed ${lengthOf(toy.velocity).toFixed(2)} up ${toy.up[2].toFixed(2)} wet ${toy.wet.toFixed(1)}`
    + `${toy.down ? ' DOWN' : ''}, mode ${toy.mode} stage ${toy.stage}, `
    + `friend ${distanceBetween(game.state[0].center, game.state[1].center).toFixed(2)} m away`;
}

/** one frame of the game: waits for the toys, plays, and draws if `drawn` */
async function step(input, drawn) {
  await game.sim.wait();
  const shot = game.frame(1 / 60, input);
  if (drawn) {
    engine.render(shot, output.view, output.width, output.height);
  }
  return shot;
}

/**
 * Plays with made-up key presses: "seconds,stickX,stickY,flags;…".
 * flags: r run, j jump, h hold the jump key, s swap, e eat or play, n sniff, k knock it over, p take a picture at the end of that part.
 * Gives a list of {line, picture}.
 */
async function playScript(script, { go, who = 0, zoom, sound }) {
  const results = [];
  if (zoom) {
    game.distance = zoom;
  }
  game.who = who;
  if (go) {
    await game.sim.wait();
    game.go(go, go[2] * DEGREES);
  }
  for (const part of script.split(';')) {
    const [seconds, stickX, stickY, flags = ''] = part.split(',');
    const frames = Math.trunc(Number(seconds) * 60);
    for (let frame = 0; frame < frames; frame++) {
      const input = new Input();
      input.stick = [Number(stickX), Number(stickY)];
      input.run = flags.includes('r');
      input.held = flags.includes('h');
      if (frame === 0) {
        input.jump = flags.includes('j');
        input.swap = flags.includes('s');
        input.play = flags.includes('e');
        input.sniff = flags.includes('n');
        if (flags.includes('k')) {
          game.sim.knock(game.who, 1);
        }
      }
      // pictures need a run-up of some frames; until then only the game goes on
      const shot = await step(input, flags.includes('p') && frame > frames - 50);
      sound?.(shot);
      if (frame % 4 === 3) {
        await graphics.queue.onSubmittedWorkDone();
      }
    }
    if (flags.includes('p')) {
      results.push({ line: describe(), picture: await pictureFile() });
    }
  }
  return results;
}

/** what a stretch of play sounds like: loudest and average level, broken samples, and how much time the mixer takes */
async function listen(script, details) {
  const sound = new Sound();
  const mixer = new Mixer(48000);
  const left = new Float32Array(800);
  const right = new Float32Array(800);
  const samples = [];
  const marks = { loudest: 0, broken: 0, busy: 0, voices: 0 };
  let sum = 0;
  await playScript(script, {
    ...details,
    sound: (shot) => {
      sound.update(game, shot);
      mixer.want.set(sound.want);
      marks.voices += sound.outbox.length;
      sound.outbox.forEach((voice) => mixer.add(voice));
      sound.outbox = [];
      const start = performance.now();
      mixer.render(left, right);
      marks.busy += performance.now() - start;
      for (let i = 0; i < 800; i++) {
        marks.broken += Number.isFinite(left[i]) && Number.isFinite(right[i]) ? 0 : 1;
        marks.loudest = Math.max(marks.loudest, Math.abs(left[i]), Math.abs(right[i]));
        sum += left[i] * left[i] + right[i] * right[i];
        samples.push(left[i], right[i]);
      }
    },
  });
  const seconds = samples.length / 96000;
  return `${seconds.toFixed(0)} s of sound: loudest ${marks.loudest.toFixed(2)}, average `
    + `${Math.sqrt(sum / samples.length).toFixed(3)}, broken samples ${marks.broken}, ${marks.voices} short sounds, `
    + `uses ${(marks.busy / seconds / 10).toFixed(1)}% of one core`;
}

/**
 * Sniffs, follows the scent, eats, and does it again, from many places. `mess` also interrupts: walks off, jumps, swaps, tips a
 * toy over in the middle of a meal.
 */
async function testForaging({ seconds = 90, seed = 1, mess = false }) {
  const generator = new SplitMix(BigInt(seed * 7919 + 3));
  const between = (low, high) => low + (high - low) * Number(generator.next() >> 40n) / 2 ** 24;
  const counted = {};
  const notes = [];
  const count = (what) => {
    counted[what] = (counted[what] ?? 0) + 1;
  };
  const eatenSoFar = () => game.food.eaten.reduce((sum, number) => sum + number, 0);
  let frames = 0;
  const play = async (changes = {}, times = 1) => {
    for (let i = 0; i < times; i++) {
      await step(Object.assign(new Input(), changes), false);
      frames += 1;
      if (game.state.some(({ center }) => !center.every(Number.isFinite))) {
        count('broken numbers');
      }
    }
  };

  /** walks along the scent as a player would; false if it didn't get there */
  const follow = async (me, scent) => {
    const goal = game.food.spots[scent.spot].place;
    const way = scent.path;
    let ahead = 0;
    let lastProgress = 0;
    let best = 1e9;
    for (let waited = 0; waited < 60 * 40; waited++) {
      if (game.prompt) {
        return true;
      }
      const place = game.state[me].center;
      while (ahead < way.length - 1 && distanceOnGround(way[ahead], place) < 0.45) {
        ahead += 1;
      }
      const towards = ahead >= way.length - 1 ? goal : way[ahead];
      game.yaw = Math.atan2(towards[1] - place[1], towards[0] - place[0]);
      const distance = distanceOnGround(place, goal);
      if (distance < best - 0.1) {
        best = distance;
        lastProgress = waited;
      }
      const isStuck = waited - lastProgress > 90 && waited % 30 === 0;
      const standsUp = game.state[me].down && waited % 40 === 0;
      await play({ stick: [0, 1], jump: isStuck || standsUp });
    }
    return false;
  };

  const meal = async (me) => {
    let friendJoined = false;
    const stopAt = mess && between(0, 1) < 0.6 ? Math.trunc(between(5, 520)) : 99999;
    const trick = ['walked off', 'jumped', 'swapped', 'tipped over'][Math.trunc(between(0, 3.999))];
    let waited = 0;
    for (; game.state[me].mode === 2 && waited < 1500; waited++) {
      const now = waited === stopAt;
      if (now) {
        count(trick);
        if (trick === 'tipped over') {
          game.sim.knock(me, between(0, 6));
        }
      }
      const walksOff = trick === 'walked off' && waited >= stopAt && waited < stopAt + 30;
      await play({
        jump: now && trick === 'jumped', swap: now && trick === 'swapped', stick: walksOff ? [0, 1] : [0, 0],
      });
      friendJoined ||= game.state[1 - me].mode === 2;
    }
    if (waited >= 1500) {
      count('meal never ended');
    }
    for (let i = 0; i < 200 && game.state[1 - me].mode === 2; i++) {
      await play();
    }
    if (friendJoined) {
      count('friend joined');
    }
    return stopAt > 9999;
  };

  while (frames < seconds * 60) {
    const { trails } = assets.world;
    const trail = trails[Math.trunc(between(0, 0.999) * trails.length)];
    const [x, y] = trail[Math.trunc(between(0, 0.999) * trail.length)];
    const angle = between(0, 6.28);
    await game.sim.wait();
    game.sim.put(0, x, y, angle);
    game.sim.put(1, x + 0.4 * Math.cos(angle), y + 0.4 * Math.sin(angle), angle);
    game.who = between(0, 1) < 0.5 ? 0 : 1;
    await play({}, 50);
    for (let round = 0; round < 3 && frames < seconds * 60; round++) {
      const me = game.who;
      const eatenBefore = eatenSoFar();
      if (game.state[me].down) {
        await play({ jump: true });
        await play({}, 70);
      }
      await play({ sniff: true });
      count('sniffs');
      game.food.scent = null;
      for (let waited = 0; !game.food.scent && waited < 260; waited++) {
        await play();
      }
      const { scent } = game.food;
      if (!scent) {
        count('nothing smelled');
        notes.push(`no scent: ${describe()}`);
        break;
      }
      if (!await follow(me, scent)) {
        count('never got there');
        const { kind, place } = game.food.spots[scent.spot];
        notes.push(`could not reach ${game.food.kinds[kind].name} at ${place.map((v) => v.toFixed(1))}: ${describe()}`);
        break;
      }
      count('found');
      await play({}, 20);
      if (!game.prompt) {
        count('slid away');
        continue;
      }
      await play({ play: true });
      await play({}, 2);
      if (game.state[me].mode !== 2) {
        count('E did nothing');
        continue;
      }
      count('meals');
      const undisturbed = await meal(me);
      const eaten = eatenSoFar() - eatenBefore;
      if (undisturbed && eaten === 0) {
        count('nothing eaten');
      }
      if (eaten > 1) {
        count('friend ate too');
      }
      await play({}, 30);
    }
  }
  const kinds = game.food.kinds.map(({ name }, i) => `${name} ${game.food.eaten[i]}`).join(', ');
  return [
    Object.keys(counted).sort().map((what) => `${what} ${counted[what]}`).join(', '), `eaten: ${kinds}`,
    `${(frames / 60).toFixed(0)} s played; mended ${game.sim.mended}; toy step ${game.sim.ms.toFixed(1)} ms`, ...notes,
  ].join('\n');
}

/**
 * Walks to a tree, climbs it, sits on a limb, waits for the friend, jumps off and glides, over and over. `mess` presses random
 * keys instead once it is up there.
 */
async function testClimbing({ seconds = 90, seed = 1, mess = false }) {
  const generator = new SplitMix(BigInt(seed * 7919 + 3));
  const between = (low, high) => low + (high - low) * Number(generator.next() >> 40n) / 2 ** 24;
  const { trees, limbs } = await loadJSON('Assets/climb.json');
  // the lowest limbs of all trees: the foot of the tree, and the first point of the limb
  const low = limbs.map((numbers) => ({ foot: trees[numbers[0]].slice(1, 4), root: numbers.slice(9, 12) }))
    .filter(({ foot, root }) => root[2] - foot[2] < 3.4);
  const counted = {};
  const notes = [];
  const glides = [];
  let frames = 0;
  let setDownAt = 0;
  const count = (what) => {
    counted[what] = (counted[what] ?? 0) + 1;
  };
  const play = async (changes = {}) => {
    const { camera } = await step(Object.assign(new Input(), changes), false);
    frames += 1;
    for (const { center } of game.state) {
      if (!center.every(Number.isFinite)) {
        count('broken numbers');
      }
      if (center[2] < game.land.at(center[0], center[1]) - 0.05) {
        count('frames under the ground');
      }
    }
    if (frames > setDownAt + 30 && game.forest.blocks(camera.eye, 0)) {
      count('frames with the camera in a trunk');
      if (counted['frames with the camera in a trunk'] % 40 === 1) {
        notes.push(`camera in a trunk: ${describe()}`);
      }
    }
  };
  /** plays on like this until something is true; false if that takes too long */
  const playUntil = async (longest, changes, isDone = () => false) => {
    for (let frame = 0; frame < longest * 60; frame++) {
      if (isDone()) {
        return true;
      }
      await play(changes);
    }
    return isDone();
  };
  const ahead = { stick: [0, 1] };

  while (frames < seconds * 60) {
    const { foot, root } = low[Math.trunc(between(0, 0.9999) * low.length)];
    const me = between(0, 1) < 0.5 ? 0 : 1;
    const friend = 1 - me;
    game.who = me;
    const pose = () => game.state[me].pose;
    // some way in front of the limb's side of the trunk, looking at it
    const out = Math.atan2(root[1] - foot[1], root[0] - foot[0]) + between(-0.4, 0.4);
    const [x, y] = [foot[0] + Math.cos(out) * 1.7, foot[1] + Math.sin(out) * 1.7];
    await game.sim.wait();
    game.sim.put(me, x, y, out + Math.PI);
    game.sim.put(friend, x + 0.4 * Math.cos(out + 1.3), y + 0.4 * Math.sin(out + 1.3), out + Math.PI);
    game.yaw = out + Math.PI;
    setDownAt = frames;
    await playUntil(0.7, {});
    count('trees');
    if (!await playUntil(5, ahead, () => game.state[me].tip === 1)) {
      count('never reached the trunk');
      continue;
    }
    await play({ ...ahead, jump: true });
    if (!await playUntil(1, ahead, () => pose() === 1)) {
      count('no grip');
      continue;
    }
    if (mess) {
      let input = {};
      for (let turn = 0; turn < 36; turn++) {
        const chance = (share) => between(0, 1) < share;
        input = { stick: [between(-1, 1), between(-0.6, 1.4)], run: chance(0.4), held: chance(0.5) };
        if (chance(0.04)) {
          game.sim.knock(game.who, 1);
        }
        await play({ ...input, jump: chance(0.3), swap: chance(0.08), sniff: chance(0.08), play: chance(0.15) });
        await playUntil(0.4, input);
      }
      continue;
    }
    // up to the limb; if it was only a stone or it slipped off, press jump again, as you would
    for (let attempt = 0; attempt < 4 && pose() !== 2; attempt++) {
      await playUntil(14, ahead, () => pose() === 2 || (pose() === 0 && game.state[me].tip === 1));
      if (pose() !== 2) {
        await play({ ...ahead, jump: true });
      }
    }
    if (pose() !== 2) {
      count('found no limb');
      notes.push(`no limb at ${root}: ${describe()}`);
      continue;
    }
    count('sat down');
    if (await playUntil(9, {}, () => game.state[friend].pose === 2)) {
      count('friend came up');
    }
    await playUntil(3, {});
    // it may lean, wobble and even hang upside down for fun, but it has to stay on the limb
    if (pose() !== 2) {
      count('fell off the limb');
    }

    // off it goes, away from the trunk
    const from = game.state[me].center;
    await play({ stick: [0, -1], held: true, jump: true });
    if (!await playUntil(1.5, { stick: [0, -1], held: true }, () => pose() === 3)) {
      count('did not glide');
      continue;
    }
    count('glided');
    if (!await playUntil(12, { held: true }, () => pose() !== 3)) {
      count('never came down');
    }
    glides.push(distanceBetween(from, game.state[me].center));
    if (game.state.some(({ down }) => down)) {
      count('toppled over');
      await play({ jump: true });
    }
    count(['landed', 'caught a trunk', 'landed on a limb', 'still in the air', 'landed on a limb'][pose()]);
    const isTogether = () => distanceBetween(game.state[0].center, game.state[1].center) < 1.5;
    if (await playUntil(12, {}, isTogether)) {
      count('friend followed');
    } else {
      notes.push(`friend stayed behind: ${describe()}`);
    }
  }
  const average = glides.reduce((sum, far) => sum + far, 0) / Math.max(1, glides.length);
  return [
    Object.keys(counted).sort().map((what) => `${what} ${counted[what]}`).join(', '),
    `${(frames / 60).toFixed(0)} s played; glided ${average.toFixed(1)} m on average; mended ${game.sim.mended}; `
      + `toy step ${game.sim.ms.toFixed(1)} ms`, ...notes,
  ].join('\n');
}
