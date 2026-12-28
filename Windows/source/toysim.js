// Runs Pum and Bu's bodies and moods. The simulation itself is on another thread (toyworker.js), one frame ahead of the
// picture; this file feeds it the ground, the water and your commands, and reads back where every bit of the toys is.
// (The Mac version of this file is ToySim.swift.)

'use strict';

/** How one toy is doing after a step of the simulation, unpacked from the numbers it sends (listed in play.js). */
function readToyState(out, nodeCount, before) {
  const vector = (at) => [out[at], out[at + 1], out[at + 2]];
  const nothingYet = out[0] === 0 && out[1] === 0 && out[2] === 0;
  const balls = [];
  for (let ball = 0; ball < 9; ball++) {
    balls.push(Array.from(out.subarray(32 + ball * 4, 36 + ball * 4)));
  }
  return {
    // --- what it is up to
    mode: out[68], // 0 as usual, 1 sniffing, 2 having a meal
    stage: out[69], // which part of that (for a meal: 0 going there … 7 and up done; see play.js)
    stageT: out[70], // seconds in this stage
    sinceBite: out[29], // seconds since it pulled the food off
    done: out[31] > 0,
    // --- the meal
    hold: out[79], // the food is: 0 still growing, 1 in its teeth but rooted, 2 its own
    eaten: out[71], // how much is gone, 0 to 1
    cheek: [out[72], out[73]], // how far they are pushed out
    muzzle: out[74],
    nose: out[75],
    tongue: [out[76], out[77]],
    stain: out[78], // juice round the mouth
    tremble: out[30],
    // --- where it is
    center: nothingYet ? before.center : vector(0), // of its body
    velocity: vector(4),
    up: vector(8), // where its head points: z near 1 is upright, near 0 lying on its side
    facing: vector(12),
    ground: out[15], // height of what is under it
    touching: out[3] > 0, // on the ground
    air: out[7], // seconds in the air
    wet: out[11], // how much of it is in the water
    hit: out[27], // how hard it just landed
    asleep: out[26] > 0,
    down: out[28] > 0, // toppled over, waiting for the space bar
    // --- in the trees and in the air
    pose: out[9000], // 0 on the ground, 1 climbing, 2 sitting on a limb, 3 gliding, 4 swinging onto a limb
    wall: vector(9001), // climbing: away from what it holds on to
    tip: out[9004], // what the space bar would do now: 1 climb, 2 onto the limb, 3 jump off, 4 glide
    altitude: out[9005], // of its middle above the land
    // --- its shape
    face: Array.from(out.subarray(16, 26)), // eyes, mouth and blush, see ToyArt.set
    balls, // nine balls that roughly fill it: centre and radius
    nodes: out.slice(80, 80 + nodeCount * 12), // for each point its skin hangs on: how that point moved and turned
  };
}

class ToySim {
  static PATCH = 40; // each toy gets a patch of ground of 40 x 40 heights, 1.6 m wide

  /** trees: what is in Assets/climb.json */
  static async start(solids, folder, trees) {
    const sim = new ToySim();
    sim.solids = solids;
    sim.waves = new Waves(solids.assets.land);
    sim.creek = new Creek(solids.assets);
    const [mouse, axolotl] = await Promise.all(
      ['mouse.json', 'axolotl.json'].map((name) => loadFile(`${folder}/toys/${name}`, true)));
    sim.info = [JSON.parse(mouse), JSON.parse(axolotl)];
    sim.worker = new Worker('source/toyworker.js');
    sim.worker.onerror = (event) => reportProblem(new Error('toys: ' + event.message));
    sim.worker.onmessage = ({ data }) => sim.receive(data);
    const absolute = (name) => new URL(`${folder}/toys/${name}`, location.href).href;
    sim.worker.postMessage({
      kind: 'start', scripts: ['plush.js', 'brain.js', 'trees.js', 'climb.js', 'play.js'].map(absolute), mouse, axolotl, trees,
      patchSize: ToySim.PATCH, cell: Solids.CELL,
    });
    await new Promise((started) => {
      sim.whenStarted = started;
    });
    return sim;
  }

  constructor() {
    const nobody = { center: [0, 0, 0], velocity: [0, 0, 0], pose: 0, wall: [1, 0, 0], tip: 0, altitude: 0 };
    this.state = [nobody, nobody];
    this.says = []; // sounds asked for in the last step: {who, kind, at (seconds from now), volume, values}
    this.ms = 0; // how long a step takes on average
    this.mended = 0; // how often a toy had to be put back because its body had come apart (should stay 0)
    this.lost = null; // a toy that was left behind, and where to put it
    this.answer = Promise.resolve(); // done when the last step has come back
    const patchNumbers = 3 * ToySim.PATCH * ToySim.PATCH;
    // travels to the other thread and back
    this.packet = {
      input: new Float64Array(64),
      grounds: [new Float32Array(patchNumbers), new Float32Array(patchNumbers)],
      outs: [new Float32Array(12000), new Float32Array(12000)],
      sounds: new Float32Array(1200),
    };
  }

  receive(message) {
    if (message.kind === 'started') {
      this.nodeCounts = message.counts;
      this.whenStarted();
      return;
    }
    this.packet = message.packet;
    this.lost = message.lost;
    this.mended = message.mended;
    this.ms += (message.ms - this.ms) * 0.05;
    this.state = this.state.map((before, who) => readToyState(this.packet.outs[who], this.nodeCounts[who], before));
    const sounds = this.packet.sounds;
    this.says = Array.from({ length: sounds[0] }, (_, i) => {
      const at = 1 + i * 24;
      return {
        who: sounds[at], kind: sounds[at + 1], at: sounds[at + 2], volume: sounds[at + 3],
        values: Array.from(sounds.subarray(at + 5, at + 5 + Math.min(19, sounds[at + 4]))),
      };
    });
    this.whenStepped();
  }

  /** wait for this before reading `state` */
  wait() {
    return this.answer;
  }

  /** sets a toy down somewhere; `yaw` is the way it looks */
  put(who, x, y, yaw) {
    const z = this.solids.top(x, y);
    const ground = new Float32Array(3 * ToySim.PATCH * ToySim.PATCH);
    const corner = this.solids.patch(x, y, ToySim.PATCH, ground);
    this.worker.postMessage({ kind: 'put', who, ground, corner, place: [x, y, z + 0.02], yaw });
    this.state[who] = {
      ...this.state[who], center: [x, y, z + 0.08], velocity: [0, 0, 0], up: [0, 0, 1],
      facing: [Math.cos(yaw), Math.sin(yaw), 0], ground: z,
    };
  }

  /** pushes a toy over, for tests */
  knock(who, angle) {
    this.worker.postMessage({ kind: 'knock', who, angle });
  }

  /**
   * Hands the next frame to the toys' thread. control: active (which toy you play: 0 Bu, 1 Pum), stick (which way to go,
   * along the ground), rawStick (the same as you hold it: right, up), run, jump, held (the space bar is down), play, sniff, quick, lead (where the scent comes from), eat (an order for each toy).
   * What the numbers mean is written down in play.js as well.
   */
  kick(control, eye, time, seconds) {
    if (this.lost) { // it was left behind: it comes bounding in from just out of sight, towards the one you play
      const [who, x, y] = this.lost;
      const [leaderX, leaderY] = this.state[control.active].center;
      this.put(who, x, y, Math.atan2(leaderY - y, leaderX - x));
      this.lost = null;
    }
    const { input, grounds } = this.packet;
    input.fill(0);
    input.set([
      seconds, control.active, control.stick[0], control.stick[1], control.run, control.jump, control.play, ...eye]);
    input[30] = control.sniff;
    if (control.lead) {
      input.set([...control.lead, 1], 31);
    }
    input[35] = control.quick;
    input.set([...control.rawStick, control.held], 36);
    for (let who = 0; who < 2; who++) {
      const order = control.eat[who];
      if (order) {
        input.set([1, ...order.spot, order.style, order.love, order.stain, order.stand], 40 + who * 8);
      }
      const { center, velocity } = this.state[who];
      this.solids.ready(center[0] + velocity[0] * 0.6, center[1] + velocity[1] * 0.6);
      const at = 10 + who * 8;
      input.set(this.solids.patch(center[0], center[1], ToySim.PATCH, grounds[who]), at);
      const water = this.waves.at(center, time, this.creek);
      input.set(water ? [water.z, ...water.flow] : [-99], at + 3);
    }
    this.answer = new Promise((done) => {
      this.whenStepped = done;
    });
    const { packet } = this;
    const buffers = [packet.input, ...packet.grounds, ...packet.outs, packet.sounds].map((array) => array.buffer);
    this.worker.postMessage({ kind: 'step', packet }, buffers);
  }
}

/** The other helper thread: solid ground ahead of the toys, and the way to food. */
class GroundWorker {
  constructor(solids) {
    const { assets } = solids;
    this.solids = solids;
    this.questions = new Map(); // noses that wait for an answer
    this.worker = new Worker('source/groundworker.js');
    this.worker.onerror = (event) => reportProblem(new Error('ground: ' + event.message));
    this.worker.onmessage = ({ data }) => {
      if (data.kind === 'square') {
        solids.receive(data.column, data.row, data.square);
      } else {
        this.questions.get(data.number)(data.found);
        this.questions.delete(data.number);
      }
    };
    const { kinds, count, objectBytes, vertexNumbers, indexNumbers, land } = assets;
    this.worker.postMessage({
      kind: 'start', assets: { kinds, count, objectBytes, vertexNumbers, indexNumbers }, heights: land.heights,
      shore: land.shore,
    });
    solids.askFor = (column, row) => this.worker.postMessage({ kind: 'square', column, row });
  }

  /** the food with the shortest walk: a promise for {spot, way} */
  followNose(nose, candidates) {
    const number = (this.lastNumber ?? 0) + 1;
    this.lastNumber = number;
    this.worker.postMessage({ kind: 'nose', number, nose, candidates });
    return new Promise((answer) => {
      this.questions.set(number, answer);
    });
  }
}
