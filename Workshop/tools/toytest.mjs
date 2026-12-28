/* Puts both toys on made-up ground and checks that they hop where they are told, stay upright, keep together and never
   blow up. Needs no window and no game.

     node Workshop/tools/toytest.mjs [grounds, such as flat,log] [0 for Bu, 1 for Pum]

   The layout of the shared memory is described at the top of Game/Assets/toys/play.js. */
import fs from 'node:fs';
import vm from 'node:vm';

const TOYS = new URL('../../Game/Assets/toys/', import.meta.url).pathname;
for (const file of ['plush.js', 'brain.js', 'trees.js', 'climb.js', 'play.js']) {
  vm.runInThisContext(fs.readFileSync(TOYS + file, 'utf8'), {filename: file});
}

const SIZE = 40, CELL = .04;  // the patch of ground each toy feels: 40 by 40 cells of 4 cm
const FRAMES = 60 * 6, NOTHING = -1e9;
const patches = [new Float32Array(3 * SIZE * SIZE), new Float32Array(3 * SIZE * SIZE)];
const input = new Float64Array(64), sounds = new Float32Array(1200);
start(
    fs.readFileSync(TOYS + 'mouse.json', 'utf8'), fs.readFileSync(TOYS + 'axolotl.json', 'utf8'), SIZE, CELL,
    patches[0], patches[1], input, new Float32Array(12000), new Float32Array(12000), sounds);

/** made-up grounds: the height of the land, and of something solid that lies on it */
const GROUNDS = {
  flat: () => [0, 0],
  bumpy: (x, y) => [.03 * Math.sin(x * 3) + .03 * Math.cos(y * 4), 0],
  hill: x => [.35 * x, 0],
  downhill: x => [-.35 * x, 0],
  log: x => [0, x > 1.5 && x < 1.8 ? .22 : 0],
  water: () => [-.5, 0],
};

/** lays a patch of the ground under a toy, as the game does every frame */
function layGround(toy, ground) {
  const {center} = toy.body, {land, under, tops} = toy.ground, at = 10 + toy.id * 8;
  const column0 = Math.floor(center[0] / CELL) - SIZE / 2, row0 = Math.floor(center[1] / CELL) - SIZE / 2;
  input[at] = column0 * CELL;
  input[at + 1] = row0 * CELL;
  input[at + 3] = ground === GROUNDS.water ? 0 : -99;
  for (let row = 0; row < SIZE; row++) {
    for (let column = 0; column < SIZE; column++) {
      const [height, solid] = ground((column0 + column) * CELL, (row0 + row) * CELL), i = row * SIZE + column;
      land[i] = height;
      tops[i] = solid ? height + solid : NOTHING;
      under[i] = NOTHING;
    }
  }
}

/** five seconds straight ahead and one second of rest */
function walk(name, me, run) {
  const ground = GROUNDS[name], toy = toys[me], {body} = toy;
  put(me, 0, 0, ground(0, 0)[0], 0);
  put(1 - me, -.4, .1, ground(-.4, .1)[0], 0);
  input.fill(0);
  input[0] = 1 / 60;
  input[1] = me;
  input[4] = run;
  input[7] = -1.5;  // the camera
  input[9] = .6;

  let upright = 0, fallen = 0, broken = 0, highest = 0, slowest = 0, total = 0, heard = 0, apart = 0;
  for (let f = 0; f < FRAMES; f++) {
    for (const each of toys) layGround(each, ground);
    input[2] = f < FRAMES - 60 ? 1 : 0;
    const before = performance.now();
    frame();
    const took = performance.now() - before;
    total += took;
    slowest = Math.max(slowest, took);
    heard += sounds[0];
    upright += body.up[2];
    fallen += body.up[2] < .5;
    highest = Math.max(highest, body.center[2] - ground(body.center[0], body.center[1])[0]);
    const [a, b] = toys.map(each => each.body.center);
    apart = Math.max(apart, Math.hypot(a[0] - b[0], a[1] - b[1]));
    if (!Number.isFinite(body.center[0])) broken++;
  }

  const [x, y] = body.center;
  console.log([
    `${name.padEnd(9)}${(toy.isPum ? 'axolotl' : 'mouse').padEnd(8)} ${run ? 'run ' : 'walk'} went ${x.toFixed(2)} m, ` +
        `aside ${y.toFixed(2)}, speed ${(x / 5).toFixed(2)} m/s`,
    `upright ${(upright / FRAMES).toFixed(2)}, fallen ${(100 * fallen / FRAMES).toFixed(0)}%`,
    `highest ${highest.toFixed(2)}`,
    `friend within ${apart.toFixed(2)}`,
    `${(total / FRAMES).toFixed(1)} ms a frame, worst ${slowest.toFixed(0)}`,
    `sounds ${heard} bad ${broken}`,
  ].join(' | '));
}

const chosen = process.argv[2]?.split(',') || Object.keys(GROUNDS);
const who = process.argv[3] ? [+process.argv[3]] : [0, 1];
for (const name of chosen) {
  for (const me of who) {
    for (const run of [0, 1]) walk(name, me, run);
  }
}
