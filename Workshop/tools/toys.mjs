/* Takes Bu and Pum out of the toy-box page (squish-mouse/playground) and writes them in the form the game reads:

     Game/Assets/toys/mouse.*, axolotl.*    .verts: the points, .idx: the triangles, .json: stuffing, face and ranges
     Workshop/work/toys/*.webp              their photographed fabric and faces, which toypics.py goes on with

     node Workshop/tools/toys.mjs

   A point of the skin is 112 bytes:
     place, facing, offset (3 floats each), place in the picture (2),
     the 8 nodes of the stuffing that carry it (2 bytes each) and their shares (2 bytes each),
     how deep in a fold, how much light reaches it, edge (3 floats), colour (3), nothing (1)
   "Edge" is, for ears and gills: how far from the rim, 1 on the front, 1 for an arm. The last one is 2 for yarn, 3 for
   the label. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(HERE, '../../../squish-mouse/playground');
const OUT = path.join(HERE, '../../Game/Assets/toys');
const PICTURES = path.join(HERE, '../work/toys');
const POINT_SIZE = 112;

// the page keeps its models in two scripts that set window.MOUSE and window.AXOLOTL
globalThis.window = globalThis;
for (const file of ['model-data.js', 'axolotl-data.js']) {
  (0, eval)(fs.readFileSync(path.join(SOURCE, file), 'utf8'));
}

// ---- numbers packed as text

const bytesOf = text => {
  const buffer = Buffer.from(text, 'base64');
  return new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length));
};

/** places: two bytes for each number, spread between a lowest and a highest value */
const placesOf = packed => {
  const numbers = new Uint16Array(bytesOf(packed.d).buffer);
  return Float32Array.from(numbers, (number, i) => packed.lo[i % 3] + number / 65535 * packed.sc[i % 3]);
};

/** directions: one byte for each number */
const directionsOf = text => Float32Array.from(new Int8Array(bytesOf(text).buffer), number => number / 127);

// ---- arrows

const minus = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = a => {
  const length = Math.hypot(...a) || 1;
  return [a[0] / length, a[1] / length, a[2] / length];
};
/** number i out of a flat list x, y, z, x, y, z … */
const triple = (list, i) => [list[3 * i], list[3 * i + 1], list[3 * i + 2]];
const distanceSquared = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** which way every point faces: the average of the triangles around it */
function facings(points, triangles) {
  const sums = new Float64Array(points.length * 3);
  for (let t = 0; t < triangles.length; t += 3) {
    const corners = [triangles[t], triangles[t + 1], triangles[t + 2]];
    const [a, b, c] = corners.map(i => points[i].place);
    const normal = cross(minus(b, a), minus(c, a));
    for (const i of corners) {
      for (let axis = 0; axis < 3; axis++) sums[3 * i + axis] += normal[axis];
    }
  }
  return points.map((_, i) => unit(triple(sums, i)));
}

/** every row or column of a grid, and every second one for toys that are far away */
const allOf = count => Array.from({length: count}, (_, i) => i);
const everySecondOf = count => {
  const list = [];
  for (let i = 0; i < count - 1; i += 2) list.push(i);
  list.push(count - 1);
  return list;
};

/** the 8 nodes from `first` to `end` that are closest to a place, and how much each of them carries */
function carriers(nodes, place, first, end, soft) {
  // nine, closest first: the ninth is where the influence ends
  const distances = Array(9).fill(9), found = Array(9).fill(0);
  for (let node = first; node < end; node++) {
    const distance = distanceSquared(triple(nodes, node), place);
    if (distance >= distances[8]) continue;
    let k = 8;
    while (k && distances[k - 1] > distance) {
      distances[k] = distances[k - 1];
      found[k] = found[k - 1];
      k--;
    }
    distances[k] = distance;
    found[k] = node;
  }
  const shares = [];
  let sum = 0;
  for (let k = 0; k < 8; k++) {
    const closeness = 1 - distances[k] / distances[8];
    shares.push((soft ? closeness * closeness : closeness * closeness * closeness) + 1e-9);
    sum += shares[k];
  }
  return {nodes: found.slice(0, 8), shares: shares.map(share => share / sum)};
}

const NONE = [0, 0, 0];

/** the body: a cube of 6 square grids, blown up into the shape of the toy */
function addBody(model, points, triangles) {
  const size = model.body.N, places = placesOf(model.body.p), directions = directionsOf(model.body.n);
  const folds = bytesOf(model.body.cav), light = bytesOf(model.body.ao);
  const margin = .5 / 384;  // half a pixel, so that neighbouring squares in the picture don't bleed into each other
  const inSquare = i => margin + (1 - 2 * margin) * i / (size - 1);

  for (let side = 0, k = 0; side < 6; side++) {
    for (let row = 0; row < size; row++) {
      for (let column = 0; column < size; column++, k++) {
        const place = triple(places, k);
        points.push({
          place, facing: triple(directions, k), offset: NONE,
          picture: [(side % 3 + inSquare(column)) / 3, (Math.floor(side / 3) + inSquare(row)) / 2],
          carriers: carriers(model.phys.x, place, 0, model.phys.nb, false),
          fold: folds[k] / 255, light: light[k] / 255, edge: NONE, color: NONE,
        });
      }
    }
  }
  for (let side = 0; side < 6; side++) {
    for (const [lines, list] of [[allOf(size), triangles.body], [everySecondOf(size), triangles.bodyLo]]) {
      for (let j = 0; j < lines.length - 1; j++) {
        for (let i = 0; i < lines.length - 1; i++) {
          const at = (x, y) => side * size * size + lines[y] * size + lines[x];
          list.push(at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j), at(i + 1, j + 1), at(i, j + 1));
        }
      }
    }
  }
}

/** one ear, gill or arm: a front and a back sheet, sewn together along three edges */
function addSheet(sheet, stuffing, nodes, points, triangles) {
  const places = placesOf(sheet.p), light = bytesOf(sheet.ao), across = sheet.mu, along = sheet.mv;
  const count = across * along, first = points.length;

  for (let side = 0; side < 2; side++) {
    for (let u = 0; u < across; u++) {
      for (let v = 0; v < along; v++) {
        const i = side * count + u * along + v, place = triple(places, i);
        const fromRim = Math.min(Math.min(u, across - 1 - u) * 1.25, (along - 1 - v) * 1.6);
        points.push({
          place, facing: [0, 0, 1], offset: NONE,
          picture: [u * .06, v * .07 + side * .5],
          carriers: carriers(nodes, place, stuffing.start, stuffing.start + stuffing.n, true),
          fold: 0, light: light[i] / 255,
          edge: [Math.min(fromRim, (v - 2) * 1.1), side ? 0 : 1, sheet.arm | 0], color: NONE,
        });
      }
    }
  }

  // do the triangles of the front face outwards, or do they have to be turned round?
  const middle = (across >> 1) * along + (along >> 1), at = i => triple(places, i);
  const outwards = minus(at(middle), at(middle + count));
  const isRight = dot(
      cross(minus(at(middle + along), at(middle)), minus(at(middle + 1), at(middle))), outwards) > 0;
  const point = (u, v, side) => first + side * count + u * along + v;

  for (const [us, vs, list] of [
    [allOf(across), allOf(along), triangles.ears],
    [everySecondOf(across), everySecondOf(along), triangles.earsLo],
  ]) {
    const quad = (a, b, c, d) => isRight ? list.push(a, b, c, a, c, d) : list.push(a, c, b, a, d, c);
    for (let i = 0; i < us.length - 1; i++) {
      for (let j = 0; j < vs.length - 1; j++) {
        const u0 = us[i], u1 = us[i + 1], v0 = vs[j], v1 = vs[j + 1];
        quad(point(u0, v0, 0), point(u1, v0, 0), point(u1, v1, 0), point(u0, v1, 0));
        quad(point(u0, v0, 1), point(u0, v1, 1), point(u1, v1, 1), point(u1, v0, 1));
      }
    }
    // the seams: along the tip, then down both sides
    const tip = along - 1, right = across - 1;
    for (let i = 0; i < us.length - 1; i++) {
      quad(point(us[i], tip, 0), point(us[i + 1], tip, 0), point(us[i + 1], tip, 1), point(us[i], tip, 1));
    }
    for (let j = 0; j < vs.length - 1; j++) {
      const v0 = vs[j], v1 = vs[j + 1];
      quad(point(0, v0, 0), point(0, v1, 0), point(0, v1, 1), point(0, v0, 1));
      quad(point(right, v1, 0), point(right, v0, 0), point(right, v0, 1), point(right, v1, 1));
    }
  }
}

/** the ears can only be shaded once all their triangles are there */
function turnEarsOutwards(points, triangles, firstEar) {
  const normals = facings(points, triangles.ears);
  const isKnown = i => dot(normals[i], normals[i]) > .5;
  for (let i = firstEar; i < points.length; i++) {
    let best = i;
    if (!isKnown(i)) {  // it belongs to no triangle: ask the closest point that does
      let closest = 9;
      for (let j = firstEar; j < points.length; j++) {
        const distance = distanceSquared(points[i].place, points[j].place);
        if (distance < closest && isKnown(j)) {
          closest = distance;
          best = j;
        }
      }
    }
    points[i].facing = normals[best];
  }
}

/** Pum's gills are fringed with short strands of yarn: 8 rings of 4 points each */
function addYarn(yarn, stuffing, nodes, points, triangles) {
  const RINGS = 8, AROUND = 4;
  const places = placesOf(yarn.p), radii = bytesOf(yarn.r), tones = bytesOf(yarn.t), at = i => triple(places, i);

  for (let strand = 0; strand < yarn.n; strand++) {
    const start = strand * RINGS, tone = tones[strand] / 255, brightness = .82 + .36 * (strand * .618 % 1);
    const color = [
      (.86 + .06 * tone) * brightness, (.44 - .14 * tone) * brightness, (.34 - .07 * tone) * brightness,
    ];
    let side = [0, 0, 1];
    for (let ring = 0; ring < RINGS; ring++) {
      const direction = unit(minus(at(start + Math.min(RINGS - 1, ring + 1)), at(start + Math.max(0, ring - 1))));
      // turn `side` along with the strand, so that the tube doesn't twist
      const along = dot(side, direction);
      side = side.map((x, axis) => x - along * direction[axis]);
      if (dot(side, side) < 1e-4) side = [direction[1], -direction[0], 0];
      side = unit(side);
      const up = cross(direction, side), center = at(start + ring);
      const radius = radii[start + ring] * 2.7e-5 * (ring === RINGS - 1 ? .5 : 1);
      const carried = carriers(nodes, center, stuffing.start, stuffing.start + stuffing.n, true);

      for (let m = 0; m < AROUND; m++) {
        const angle = m * Math.PI / 2 + ring * .5;
        const offset = [0, 1, 2].map(
            axis => side[axis] * Math.cos(angle) * radius + up[axis] * Math.sin(angle) * radius);
        const here = points.push({
          place: center, facing: unit(offset), offset, picture: [0, 0], carriers: carried,
          fold: 1, light: 1, edge: [0, 0, 2], color,
        }) - 1;
        if (ring < RINGS - 1) {
          const next = here - m + (m + 1) % AROUND;
          triangles.yarn.push(here, next, next + AROUND, here, next + AROUND, here + AROUND);
        }
      }
    }
  }
}

/** the sewn-in label: small sheets of cloth that hang from one spot */
function addLabels(labels, model, points, triangles) {
  const first = triangles.yarn.length;
  for (const label of labels) {
    const places = placesOf(label.p), rows = label.nl, columns = label.nt;
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const here = points.push({
          place: triple(places, row * columns + column), facing: [0, 0, 1], offset: NONE, picture: [0, 0],
          carriers: carriers(model.phys.x, label.root, 0, model.phys.nb, undefined),
          fold: 1, light: 1, edge: [0, 0, 3], color: [.74, .72, .66],
        }) - 1;
        if (row < rows - 1 && column < columns - 1) {
          triangles.yarn.push(here, here + 1, here + columns + 1, here, here + columns + 1, here + columns);
        }
      }
    }
  }
  const mine = triangles.yarn.slice(first), normals = facings(points, mine);
  for (const i of new Set(mine)) points[i].facing = normals[i];
}

function packPoints(points) {
  const buffer = Buffer.alloc(points.length * POINT_SIZE);
  points.forEach((point, i) => {
    let at = i * POINT_SIZE;
    const float = number => { at = buffer.writeFloatLE(number, at); };
    const short = number => { at = buffer.writeUInt16LE(number, at); };
    [...point.place, ...point.facing, ...point.offset, ...point.picture].forEach(float);
    point.carriers.nodes.forEach(short);
    point.carriers.shares.forEach(share => short(Math.round(share * 65535)));
    [point.fold, point.light, ...point.edge, ...point.color, 0].forEach(float);
  });
  return buffer;
}

fs.mkdirSync(PICTURES, {recursive: true});
for (const [name, model] of [['mouse', MOUSE], ['axolotl', AXOLOTL]]) {
  const points = [], triangles = {body: [], bodyLo: [], ears: [], earsLo: [], yarn: []};
  const nodes = model.phys.x, sheets = Object.keys(model.ears);

  addBody(model, points, triangles);
  const firstEar = points.length;
  sheets.forEach((key, i) => addSheet(model.ears[key], model.phys.ears[i], nodes, points, triangles));
  turnEarsOutwards(points, triangles, firstEar);
  for (const key of Object.keys(model.yarn || {})) {
    addYarn(model.yarn[key], model.phys.ears[sheets.indexOf(key)], nodes, points, triangles);
  }
  if (model.tags?.length) addLabels(model.tags, model, points, triangles);

  // all triangles in one list, and where each part of it begins
  const indices = [], ranges = {};
  for (const part in triangles) {
    ranges[part] = [indices.length, triangles[part].length];
    for (const i of triangles[part]) indices.push(i);
  }
  fs.writeFileSync(path.join(OUT, name + '.verts'), packPoints(points));
  fs.writeFileSync(path.join(OUT, name + '.idx'), Buffer.from(new Uint32Array(indices).buffer));
  fs.writeFileSync(path.join(OUT, name + '.json'), JSON.stringify({
    kind: name, phys: model.phys, stuff: model.stuff || null, face: model.face, ranges, verts: points.length,
    n: model.phys.m.length,
  }));
  // colour and height of the face, the surface of the fabric, and the markings (white tummy, seams)
  for (const picture of ['faceC', 'faceH', 'nrm', 'map']) {
    if (!model[picture]) continue;
    fs.writeFileSync(path.join(PICTURES, `${name}-${picture}.webp`), bytesOf(model[picture].split(',')[1]));
  }
  console.log(name, points.length, 'points', ranges);
}
