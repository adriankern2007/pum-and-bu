// Finds the shortest walk over real ground, for the scent that leads to food: round trunks, over low logs, not through
// deep water. (On the Mac this is in Food.swift.)
//
// The method is called A*: always look next at the place with the best sum of "way so far" and "straight line to the goal".

'use strict';

/** A list whose cheapest entry can always be taken out quickly (a "heap"). */
class CheapestFirst {
  constructor() {
    this.entries = []; // [cost, item]; every entry is cheaper than the two at 2n+1 and 2n+2
  }

  push(cost, item) {
    const { entries } = this;
    let at = entries.length;
    entries.push([cost, item]);
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (entries[parent][0] <= entries[at][0]) {
        break;
      }
      [entries[parent], entries[at]] = [entries[at], entries[parent]];
      at = parent;
    }
  }

  pop() {
    const { entries } = this;
    const cheapest = entries[0];
    const last = entries.pop();
    if (entries.length > 0) {
      entries[0] = last;
      let at = 0;
      for (;;) {
        let smallest = at;
        for (const child of [2 * at + 1, 2 * at + 2]) {
          if (child < entries.length && entries[child][0] < entries[smallest][0]) {
            smallest = child;
          }
        }
        if (smallest === at) {
          break;
        }
        [entries[smallest], entries[at]] = [entries[at], entries[smallest]];
        at = smallest;
      }
    }
    return cheapest;
  }

  get isEmpty() {
    return this.entries.length === 0;
  }
}

const NEIGHBOURS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const SECOND_RING = [
  [2, 0], [-2, 0], [0, 2], [0, -2], [2, 1], [-2, 1], [1, 2], [1, -2], [2, -1], [-2, -1], [-1, 2], [-1, -2]];

/** a list of places from `start` to `goal`, or null if there is no way */
function findWay(solids, start, goal) {
  const cell = 0.25;
  const distance = distanceOnGround(start, goal);
  if (distance > 60) {
    return null;
  }
  if (distance < 0.5) {
    return [start, goal];
  }
  const margin = 5;
  const cornerX = Math.min(start[0], goal[0]) - margin;
  const cornerY = Math.min(start[1], goal[1]) - margin;
  const columns = Math.trunc((Math.abs(start[0] - goal[0]) + 2 * margin) / cell) + 1;
  const rows = Math.trunc((Math.abs(start[1] - goal[1]) + 2 * margin) / cell) + 1;
  // for every square of 25 cm: height, cheapest way there so far, where that came from, and how narrow it is there
  const heights = new Float32Array(columns * rows).fill(NaN);
  const costs = new Float32Array(columns * rows).fill(1e9);
  const cameFrom = new Int32Array(columns * rows).fill(-1);
  const tightness = new Float32Array(columns * rows).fill(-1);

  const height = (square) => {
    if (Number.isNaN(heights[square])) {
      heights[square] = solids.top(cornerX + (square % columns) * cell, cornerY + Math.floor(square / columns) * cell);
    }
    return heights[square];
  };
  /** how closely things stand round a place: squeezing past trunks and between roots is no fun */
  const crowded = (square) => {
    if (tightness[square] < 0) {
      const column = square % columns;
      const row = Math.floor(square / columns);
      const here = height(square);
      const wallsIn = (ring, higher) => ring.filter(([dx, dy]) => column + dx >= 0 && row + dy >= 0
        && column + dx < columns && row + dy < rows
        && height((row + dy) * columns + column + dx) - here > higher).length;
      tightness[square] = Math.min(wallsIn(NEIGHBOURS, 0.24) + 0.25 * wallsIn(SECOND_RING, 0.36), 5);
    }
    return tightness[square];
  };
  const squareAt = (place) => clamp(Math.round((place[1] - cornerY) / cell), 0, rows - 1) * columns
    + clamp(Math.round((place[0] - cornerX) / cell), 0, columns - 1);

  const first = squareAt(start);
  const last = squareAt(goal);
  const lastX = last % columns;
  const lastY = Math.floor(last / columns);
  heights[first] = start[2];
  costs[first] = 0;
  const open = new CheapestFirst();
  open.push(0, first);
  let visited = 0;
  while (!open.isEmpty) {
    const [, square] = open.pop();
    if (square === last) {
      break;
    }
    visited += 1;
    if (visited > 60000) {
      return null;
    }
    const column = square % columns;
    const row = Math.floor(square / columns);
    const here = height(square);
    const soFar = costs[square];
    for (const [dx, dy] of NEIGHBOURS) {
      const newColumn = column + dx;
      const newRow = row + dy;
      if (newColumn < 0 || newRow < 0 || newColumn >= columns || newRow >= rows) {
        continue;
      }
      const neighbour = newRow * columns + newColumn;
      const climb = height(neighbour) - here;
      if (climb > 0.26 || climb < -0.7) { // toys can climb 26 cm and drop 70
        continue;
      }
      const length = dx !== 0 && dy !== 0 ? 1.4142 : 1;
      const wetness = heights[neighbour] < 0.05 ? 3 : 0;
      const effort = 1 + Math.max(0, climb) * 9 + Math.max(0, -climb) * 2 + wetness + crowded(neighbour) * 2.2;
      const cost = soFar + length * effort;
      if (cost < costs[neighbour]) {
        costs[neighbour] = cost;
        cameFrom[neighbour] = square;
        const farX = Math.abs(newColumn - lastX);
        const farY = Math.abs(newRow - lastY);
        open.push(cost + Math.max(farX, farY) + 0.4142 * Math.min(farX, farY), neighbour);
      }
    }
  }
  if (costs[last] > 1e8) {
    return null;
  }
  let way = [goal];
  for (let square = cameFrom[last]; square >= 0 && square !== first; square = cameFrom[square]) {
    way.push([cornerX + (square % columns) * cell, cornerY + Math.floor(square / columns) * cell, heights[square]]);
  }
  way.push(start);
  way.reverse();
  // round off the corners
  for (let round = 0; round < 8; round++) {
    way = way.map((place, i) => (i === 0 || i === way.length - 1
      ? place : place.map((value, axis) => value * 0.5 + (way[i - 1][axis] + way[i + 1][axis]) * 0.25)));
  }
  return way;
}

/** candidates: food in order of distance, as {spot, distance, place}. The one with the shortest walk wins */
function followNose(solids, nose, candidates) {
  let best = null;
  let shortest = 1e9;
  for (const { spot, distance, place } of candidates) {
    if (distance > shortest) {
      break;
    }
    const way = findWay(solids, nose, place);
    if (way && lengthOfWay(way) < shortest) {
      shortest = lengthOfWay(way);
      best = { spot, way };
    }
  }
  if (!best && candidates.length > 0) {
    best = { spot: candidates[0].spot, way: [nose, candidates[0].place] };
  }
  return best;
}
