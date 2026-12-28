// Runs the toys' stuffing and moods on a thread of its own. The simulation itself is the very same JavaScript as in the Mac
// version (Assets/toys: plush.js, brain.js, trees.js, climb.js and play.js). toysim.js talks to this file with messages:
//
//   start  the names of the scripts and the description of both toys
//   put    set a toy down somewhere
//   knock  push a toy over (for tests)
//   step   one frame: commands and the ground go in, the shape of the toys and their sounds come back

'use strict';

const OUT_NUMBERS = 12000; // results for one toy: 80 numbers about how it is doing, then 12 for each point of its stuffing
const SOUND_NUMBERS = 1200;

let memory; // what the simulation reads and writes

function begin({ scripts, mouse, axolotl, trees, patchSize, cell }) {
  importScripts(...scripts);
  const patchNumbers = 3 * patchSize * patchSize;
  memory = {
    grounds: [new Float32Array(patchNumbers), new Float32Array(patchNumbers)],
    input: new Float64Array(64),
    outs: [new Float32Array(OUT_NUMBERS), new Float32Array(OUT_NUMBERS)],
    sounds: new Float32Array(SOUND_NUMBERS),
  };
  start(mouse, axolotl, patchSize, cell, memory.grounds[0], memory.grounds[1], memory.input, memory.outs[0],
    memory.outs[1], memory.sounds, trees);
  postMessage({ kind: 'started', counts: counts() });
}

function takeGround(who, ground, corner) {
  memory.grounds[who].set(ground);
  memory.input[10 + who * 8] = corner[0];
  memory.input[11 + who * 8] = corner[1];
}

function step(packet) {
  const began = performance.now();
  memory.input.set(packet.input);
  memory.grounds[0].set(packet.grounds[0]);
  memory.grounds[1].set(packet.grounds[1]);
  globalThis.LOST = null;
  frame();
  packet.outs[0].set(memory.outs[0]);
  packet.outs[1].set(memory.outs[1]);
  packet.sounds.set(memory.sounds);
  const buffers = [packet.input, ...packet.grounds, ...packet.outs, packet.sounds].map((array) => array.buffer);
  postMessage(
    { kind: 'stepped', packet, lost: globalThis.LOST, mended: mended(), ms: performance.now() - began }, buffers);
}

onmessage = ({ data }) => {
  if (data.kind === 'start') {
    begin(data);
  } else if (data.kind === 'put') {
    takeGround(data.who, data.ground, data.corner);
    put(data.who, ...data.place, data.yaw);
  } else if (data.kind === 'knock') {
    knock(data.who, data.angle);
  } else if (data.kind === 'step') {
    step(data.packet);
  }
};
