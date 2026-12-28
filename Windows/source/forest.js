// The trunks of the trees, all the way up: the camera must stay out of them. (What the toys feel when they climb is the
// same data, read by Assets/toys/trees.js.)
// (The Mac version of this file is Forest.swift.)

'use strict';

/** Every tree of the forest as a stack of circles. */
class Forest {
  static SQUARE = 4; // trees are looked up by squares of 4 m

  static key(column, row) {
    return (column + 512) * 1024 + row + 512;
  }

  /** text: what is in Assets/climb.json */
  constructor(text) {
    const world = JSON.parse(text);
    // for a tree of size 1: the heights of its rings, their middles, and their thickest direction
    this.trunks = world.trunks.map(({ heights, middle, radius }) => ({
      heights, middles: middle, radius: radius.map((ring) => Math.max(...ring)),
    }));
    this.trees = world.trees.map(([trunk, x, y, z, size, turnX, turnY, turnZ, turnW]) => ({
      trunk, foot: [x, y, z], size, turn: [turnX, turnY, turnZ, turnW],
    }));
    this.treesIn = new Map(); // square -> trees that stand there
    for (const tree of this.trees) {
      const key = Forest.key(Math.floor(tree.foot[0] / Forest.SQUARE), Math.floor(tree.foot[1] / Forest.SQUARE));
      if (!this.treesIn.has(key)) {
        this.treesIn.set(key, []);
      }
      this.treesIn.get(key).push(tree);
    }
  }

  /** a point of the world as the model of the tree has it: size 1, upright, its foot at 0 */
  static insideModel({ foot, size, turn }, point) {
    const seen = subtract(point, foot);
    const back = [-turn[0], -turn[1], -turn[2]]; // the opposite turn
    const twice = scale(cross(back, seen), 2);
    return scale(add(addScaled(seen, twice, turn[3]), cross(back, twice)), 1 / size);
  }

  /** is this point in a trunk, or closer to one than `margin`? */
  blocks(point, margin) {
    const column = Math.floor(point[0] / Forest.SQUARE);
    const row = Math.floor(point[1] / Forest.SQUARE);
    for (let x = column - 1; x <= column + 1; x++) {
      for (let y = row - 1; y <= row + 1; y++) {
        const trees = this.treesIn.get(Forest.key(x, y)) ?? [];
        if (trees.some((tree) => this.isInTrunk(tree, point, margin))) {
          return true;
        }
      }
    }
    return false;
  }

  isInTrunk(tree, point, margin) {
    const { heights, middles, radius } = this.trunks[tree.trunk];
    const [x, y, z] = Forest.insideModel(tree, point);
    if (z <= 0.6 || z >= heights[heights.length - 1]) { // the foot is in `Solids`
      return false;
    }
    const ring = heights.findIndex((height) => height >= z);
    const below = Math.max(0, ring - 1);
    const share = ring === 0 ? 0 : (z - heights[below]) / (heights[ring] - heights[below]);
    const middle = [mix(middles[below][0], middles[ring][0], share), mix(middles[below][1], middles[ring][1], share)];
    return distanceOnGround([x, y], middle) < mix(radius[below], radius[ring], share) + margin / tree.size;
  }
}
