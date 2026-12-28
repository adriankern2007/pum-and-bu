// Small tools the whole game shares: vectors, easing, the data block every shader reads, the shape of the ground,
// and loading files. (The Mac version of this file is Kit.swift.)
//
// The world is in metres; z points up, the sea lies towards -x. A place or a direction is a plain list [x, y, z].

'use strict';

// ---------------------------------------------------------------- numbers

const clamp = (value, low, high) => Math.min(Math.max(value, low), high);

/** the value `amount` (0 to 1) of the way from one number to the other */
const mix = (from, to, amount) => from + (to - from) * amount;

/** 0 before `start`, 1 after `end`, and a soft S-curve in between */
function smooth(start, end, x) {
  const amount = clamp((x - start) / (end - start), 0, 1);
  return amount * amount * (3 - 2 * amount);
}

/** how far to move towards a goal in this step, so that the motion looks the same at any frame rate */
const ease = (rate, seconds) => 1 - Math.exp(-rate * seconds);

/** an angle brought into the range from -180 to 180 degrees */
const wrap = (angle) => Math.atan2(Math.sin(angle), Math.cos(angle));

const DEGREES = Math.PI / 180;

/** a random number from `low` to `high` */
const randomBetween = (low, high) => low + Math.random() * (high - low);

// ---------------------------------------------------------------- vectors

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const subtract = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, factor) => [a[0] * factor, a[1] * factor, a[2] * factor];
/** a + b * factor */
const addScaled = (a, b, factor) => [a[0] + b[0] * factor, a[1] + b[1] * factor, a[2] + b[2] * factor];
const mixVectors = (a, b, amount) => [mix(a[0], b[0], amount), mix(a[1], b[1], amount), mix(a[2], b[2], amount)];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const lengthOf = (a) => Math.hypot(a[0], a[1], a[2]);
const distanceBetween = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** the distance along the ground, whatever the heights */
const distanceOnGround = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function normalize(a) {
  const length = lengthOf(a);
  return length > 0 ? scale(a, 1 / length) : [0, 0, 0];
}

// ---------------------------------------------------------------- matrices: 16 numbers, column after column

/** a * b */
function multiply(a, b) {
  const result = new Float64Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let i = 0; i < 4; i++) {
        sum += a[i * 4 + row] * b[column * 4 + i];
      }
      result[column * 4 + row] = sum;
    }
  }
  return result;
}

/** the matrix that undoes `m` */
function inverse(m) {
  // Gauss-Jordan: turn m into the identity, and do the same steps to an identity matrix
  const rows = [];
  for (let row = 0; row < 4; row++) {
    const identity = [0, 0, 0, 0];
    identity[row] = 1;
    rows.push([m[row], m[4 + row], m[8 + row], m[12 + row], ...identity]);
  }
  for (let column = 0; column < 4; column++) {
    let best = column;
    for (let row = column + 1; row < 4; row++) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[best][column])) {
        best = row;
      }
    }
    [rows[column], rows[best]] = [rows[best], rows[column]];
    const pivot = rows[column][column];
    rows[column] = rows[column].map((value) => value / pivot);
    for (let row = 0; row < 4; row++) {
      if (row !== column) {
        const factor = rows[row][column];
        rows[row] = rows[row].map((value, i) => value - factor * rows[column][i]);
      }
    }
  }
  const result = new Float64Array(16);
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      result[column * 4 + row] = rows[row][4 + column];
    }
  }
  return result;
}

/** the four sides of what a camera (or a shadow map) sees, as planes [x, y, z, distance] */
function sidePlanes(matrix) {
  const row = (number) => [matrix[number], matrix[4 + number], matrix[8 + number], matrix[12 + number]];
  const planes = [];
  for (const axis of [0, 1]) {
    for (const sign of [1, -1]) {
      const plane = row(3).map((value, i) => value + sign * row(axis)[i]);
      const length = Math.hypot(plane[0], plane[1], plane[2]);
      planes.push(plane.map((value) => value / length));
    }
  }
  return planes;
}

// ---------------------------------------------------------------- the data block every shader reads

/**
 * Everything about the current picture that the shaders need to know. The fields and their order must stay the same as in
 * `Frame` in 00_common.metal; what they mean is explained there and in Kit.swift.
 */
class Frame {
  static FIELDS = [
    ...['viewProj', 'viewProjSteady', 'prevViewProj', 'invViewProj', 'view'].map((name) => [name, 16]),
    ...['shadowMatrix0', 'shadowMatrix1', 'shadowMatrix2', 'shadowMatrix3'].map((name) => [name, 16]),
    ...['eye', 'sunDir', 'sunColor', 'time', 'resolution', 'jitter', 'focus', 'shadowRadius', 'pushArea',
      'pushAreaBefore', 'lightGridOrigin', 'lightGridSize', 'misc', 'lens', 'fogStrength', 'toyPlace0', 'toyPlace1',
      'toyVelocity0', 'toyVelocity1', 'spare'].map((name) => [name, 4]),
  ];

  constructor() {
    let total = 0;
    for (const [, count] of Frame.FIELDS) {
      total += count;
    }
    this.data = new Float32Array(total);
    let start = 0;
    for (const [name, count] of Frame.FIELDS) {
      this[name] = this.data.subarray(start, start + count);
      start += count;
    }
  }
}

// ---------------------------------------------------------------- the ground

/** The shape of the bare ground, for walking on. */
class GroundShape {
  /**
   * heights: a grid of 2048 x 2048, 25 cm apart, with the middle of the world at its centre
   * shore: where the waterline lies (its x), every 4 m along the coast
   */
  constructor(heights, shore) {
    this.samples = 2048;
    this.heights = heights;
    this.shore = shore;
  }

  /**
   * Height at a place. Blends the 16 samples around it along a smooth curve (a cubic B-spline), exactly as the shaders do,
   * so that the toys stand on the ground you see.
   */
  at(x, y) {
    const samples = this.samples;
    const heights = this.heights;
    const gridX = clamp((x + 256) * 4 - 0.5, 1, samples - 3);
    const gridY = clamp((y + 256) * 4 - 0.5, 1, samples - 3);
    const column = Math.trunc(gridX);
    const row = Math.trunc(gridY);
    // how much each of the four neighbours counts, along x …
    const fracX = gridX - column;
    const restX = 1 - fracX;
    const x0 = restX * restX * restX / 6;
    const x1 = (4 - 6 * fracX * fracX + 3 * fracX * fracX * fracX) / 6;
    const x2 = (4 - 6 * restX * restX + 3 * restX * restX * restX) / 6;
    const x3 = fracX * fracX * fracX / 6;
    // … and along y
    const fracY = gridY - row;
    const restY = 1 - fracY;
    const y0 = restY * restY * restY / 6;
    const y1 = (4 - 6 * fracY * fracY + 3 * fracY * fracY * fracY) / 6;
    const y2 = (4 - 6 * restY * restY + 3 * restY * restY * restY) / 6;
    const y3 = fracY * fracY * fracY / 6;
    const line = (at) => x0 * heights[at - 1] + x1 * heights[at] + x2 * heights[at + 1] + x3 * heights[at + 2];
    const at = row * samples + column;
    return y0 * line(at - samples) + y1 * line(at) + y2 * line(at + samples) + y3 * line(at + 2 * samples);
  }

  /** the x of the waterline at this place along the coast */
  shoreX(y) {
    const position = clamp((y + 256) / 4 - 0.03, 0, 126.99);
    const index = Math.trunc(position);
    return mix(this.shore[index], this.shore[index + 1], position - index);
  }
}

// ---------------------------------------------------------------- random numbers that come out the same every time

class SplitMix {
  constructor(seed) {
    this.state = BigInt(seed);
  }

  next() {
    const all = 0xFFFFFFFFFFFFFFFFn;
    this.state = (this.state + 0x9E3779B97F4A7C15n) & all;
    let mixed = this.state;
    mixed = ((mixed ^ (mixed >> 30n)) * 0xBF58476D1CE4E5B9n) & all;
    mixed = ((mixed ^ (mixed >> 27n)) * 0x94D049BB133111EBn) & all;
    return mixed ^ (mixed >> 31n);
  }
}

// ---------------------------------------------------------------- half precision numbers (16 bit)

const halfConverter = { float: new Float32Array(1) };
halfConverter.bits = new Uint32Array(halfConverter.float.buffer);

/** the 16 bits that stand for a number in the textures of the graphics card */
function toHalf(value) {
  halfConverter.float[0] = value;
  const bits = halfConverter.bits[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = ((bits >>> 23) & 0xff) - 112;
  if (exponent <= 0) {
    return sign;
  }
  if (exponent >= 31) {
    return sign | 0x7bff;
  }
  return sign | Math.min(0x7bff, (exponent << 10) + (((bits & 0x7fffff) + 0x1000) >>> 13));
}

// ---------------------------------------------------------------- files

/** what was typed after the ? in the address: "?w=800&mute" becomes {w: '800', mute: ''} */
const options = Object.fromEntries(new URLSearchParams(globalThis.location ? location.search : ''));

/** loads a file of the game; gives an ArrayBuffer, or a string if `asText` */
function loadFile(path, asText = false) {
  return new Promise((done, failed) => {
    const request = new XMLHttpRequest();
    request.open('GET', path);
    request.responseType = asText ? 'text' : 'arraybuffer';
    request.onload = () => {
      const size = asText ? request.response.length : request.response?.byteLength;
      if (size > 0) {
        done(request.response);
      } else {
        failed(new Error('This file could not be read: ' + path));
      }
    };
    request.onerror = () => failed(new Error('This file could not be read: ' + path));
    request.send();
  });
}

const loadJSON = async (path) => JSON.parse(await loadFile(path, true));

// ---------------------------------------------------------------- placing things: a matrix of three axes and an origin

const columnOf = (m, number) => [m[number * 4], m[number * 4 + 1], m[number * 4 + 2]];

const placement = (axisX, axisY, axisZ, origin) => [...axisX, 0, ...axisY, 0, ...axisZ, 0, ...origin, 1];

/** where a point of a thing is in the world */
const transformPoint = (m, p) => [0, 1, 2].map((i) => m[i] * p[0] + m[4 + i] * p[1] + m[8 + i] * p[2] + m[12 + i]);

/** the same for a direction */
const transformDirection = (m, v) => [0, 1, 2].map((i) => m[i] * v[0] + m[4 + i] * v[1] + m[8 + i] * v[2]);

/** turns a vector round an axis (of length 1) */
function turnRound(vector, axis, angle) {
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const along = dot(axis, vector) * (1 - cosine);
  const sideways = cross(axis, vector);
  return [0, 1, 2].map((i) => vector[i] * cosine + sideways[i] * sine + axis[i] * along);
}

/** turns a vector the way that brings direction `from` to direction `to` (both of length 1) */
function turnFromTo(vector, from, to) {
  const axis = cross(from, to);
  const cosine = dot(from, to);
  const along = dot(axis, vector) / Math.max(1 + cosine, 1e-6);
  const sideways = cross(axis, vector);
  return [0, 1, 2].map((i) => vector[i] * cosine + sideways[i] + axis[i] * along);
}

/** a value `amount` of the way between two matrices */
const mixMatrices = (a, b, amount) => Array.from(a, (value, i) => mix(value, b[i], amount));

/** the length of a walk in metres */
function lengthOfWay(way) {
  let length = 0;
  for (let step = 1; step < way.length; step++) {
    length += distanceBetween(way[step - 1], way[step]);
  }
  return length;
}
