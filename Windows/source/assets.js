// Loads everything the game shows from the Assets folder: models, pictures, the ground, the plan of the world.
// (The Mac version of this file is Assets.swift.)

'use strict';

const OBJECT_BYTES = 32; // one placed thing in instances.bin: x, y, z, scale, rotation (4 x 16 bit), kind, flags, random
const VERTEX_BYTES = 28; // one corner of a model in verts.bin; starts with its place as three numbers

class Assets {
  /** progress(done, name) is called while loading; `done` runs from 0 to 1 */
  static async load(graphics, folder, progress = () => {}) {
    const assets = new Assets();
    await assets.loadAll(graphics, folder, progress);
    return assets;
  }

  async loadAll(graphics, folder, progress) {
    this.graphics = graphics;
    this.folder = folder;
    const file = (name) => loadFile(folder + '/' + name);
    const [models, world] = await Promise.all([loadJSON(folder + '/meshes.json'), loadJSON(folder + '/world.json')]);
    this.world = world;

    // --- models
    this.materialNames = models.mats;
    this.textureNames = models.tex;
    // one kind of thing that can stand in the world
    this.kinds = models.types.map((type) => ({
      name: type.name,
      center: type.c, // with `radius`: a ball round the whole thing, to tell quickly whether it can be seen
      radius: type.r,
      switchDistances: type.dist, // from which distance on the next, simpler version is drawn
      maxDistance: type.cull, // farther away than this it isn't drawn at all
      solid: Number(type.solid) > 0, // whether toys bump into it
      low: type.lo, // the box round it
      high: type.hi,
      parts: type.parts.map((part) => ({
        material: part.mat, // which way of drawing
        texture: part.tex, // which picture
        lods: part.lods.map((level) => ({ firstIndex: level.i, indexCount: level.n, firstVertex: level.v })),
      })),
    }));
    this.kindNumber = Object.fromEntries(this.kinds.map((kind, number) => [kind.name, number]));

    const [vertices, indices, objects, heights, mix0, mix1, sky, creek] = await Promise.all([
      'verts.bin', 'index.bin', 'instances.bin', 'height.bin', 'splat0.bin', 'splat1.bin', 'sky.bin', 'creek.bin',
    ].map(file));
    progress(0.1, 'models');
    // the processor needs the models too, to work out what the toys can stand on
    this.vertexNumbers = new Float32Array(vertices);
    this.indexNumbers = new Uint32Array(indices);
    this.vertices = graphics.memory(vertices);
    this.indices = graphics.memory(indices, GPUBufferUsage.INDEX);
    this.objects = graphics.memory(objects);
    this.objectBytes = new DataView(objects);
    this.count = objects.byteLength / OBJECT_BYTES;

    // --- the ground, and how much of each of the 8 kinds of ground lies where
    const picture = (format, side, data) => {
      const made = graphics.picture(format, side, side, { render: false });
      graphics.queue.writeTexture({ texture: made.texture }, data, { bytesPerRow: side * 4 }, [side, side]);
      return made;
    };
    this.height = picture('r32float', 2048, heights);
    this.groundMix0 = picture('rgba8unorm', 2048, mix0);
    this.groundMix1 = picture('rgba8unorm', 2048, mix1);
    this.land = new GroundShape(new Float32Array(heights), world.shore);

    // the photographed sky, all round, with ever smaller and blurrier versions for soft reflections
    this.sky = graphics.picture('rgb9e5ufloat', 4096, 1024, { levels: 11, render: false });
    let offset = 0;
    for (let level = 0; level < 11; level++) {
      const width = 4096 >> level;
      const height = Math.max(1, 1024 >> level);
      graphics.queue.writeTexture(
        { texture: this.sky.texture, mipLevel: level }, sky, { offset, bytesPerRow: width * 4 }, [width, height]);
      offset += width * height * 4;
    }

    // --- the creek: rows of 9 points across, joined to triangles
    const rows = world.creek;
    this.creekPoints = Assets.levelCreek(new Float32Array(creek), rows, this.land);
    this.creekVertices = graphics.memory(this.creekPoints);
    const cells = [];
    for (let row = 0; row < rows - 1; row++) {
      for (let column = 0; column < 8; column++) {
        const corner = row * 9 + column;
        cells.push(corner, corner + 1, corner + 10, corner, corner + 10, corner + 9);
      }
    }
    this.creekIndexCount = cells.length;
    this.creekIndices = graphics.memory(new Uint32Array(cells), GPUBufferUsage.INDEX);
    this.shoreline = graphics.memory(new Float32Array(world.shore));
    progress(0.15, 'pictures');
    await this.loadPictures(file, progress);
  }

  /**
   * Pictures: each .tex file holds colour, surface direction (normals) and roughness, already compressed (BC7).
   * A short header, then for each picture: width, height, number of sizes, 1 for a colour; then the data, largest first.
   */
  async loadPictures(file, progress) {
    const graphics = this.graphics;

    const parse = (data) => {
      const numbers = new DataView(data);
      const pictures = [];
      let offset = 8;
      for (let i = 0; i < numbers.getUint32(4, true); i++) {
        const width = numbers.getUint32(offset, true);
        const levels = numbers.getUint32(offset + 8, true);
        const isColor = numbers.getUint32(offset + 12, true) === 1;
        offset += 16;
        pictures.push({ width, levels, isColor, offset });
        for (let level = 0; level < levels; level++) {
          const blocks = Math.max(1, (width >> level) / 4);
          offset += blocks * blocks * 16;
        }
      }
      return pictures;
    };
    const describe = (picture, layers) => graphics.picture(
      picture.isColor ? 'bc7-rgba-unorm-srgb' : 'bc7-rgba-unorm', picture.width, picture.width,
      { layers, levels: picture.levels, render: false });
    /** copies one picture, with all its smaller versions, to the graphics card */
    const upload = (target, layer, data, picture) => {
      let offset = picture.offset;
      for (let level = 0; level < picture.levels; level++) {
        const side = Math.max(4, picture.width >> level);
        const blocks = side / 4;
        graphics.queue.writeTexture(
          { texture: target.texture, mipLevel: level, origin: [0, 0, layer] }, data,
          { offset, bytesPerRow: blocks * 16 }, [side, side]);
        offset += blocks * blocks * 16;
      }
    };

    this.textures = this.textureNames.map(() => []); // for each name: colour, normals, roughness
    this.groundTextures = []; // the same three, each a stack of the 8 kinds of ground
    // the order here is the order of the channels in splat0.bin and splat1.bin
    const groundNames = ['g_litter', 'mosscarpet', 'g_trail', 'g_mud', 'g_sand', 'g_shingle', 'g_pebble', 'g_rock'];
    const names = [...new Set([...this.textureNames, ...groundNames])];
    let next = 0;
    let done = 0;
    const worker = async () => { // a few of these run side by side
      while (next < names.length) {
        const name = names[next++];
        const data = await file('tex/' + name + '.tex');
        const pictures = parse(data);
        const isGroundOnly = name.startsWith('g_') && name !== 'g_rock' && name !== 'g_lichen';
        const number = this.textureNames.indexOf(name);
        if (number >= 0 && !isGroundOnly) {
          this.textures[number] = pictures.map((picture) => {
            const made = describe(picture, 1);
            upload(made, 0, data, picture);
            return made;
          });
        }
        const layer = groundNames.indexOf(name);
        if (layer >= 0) {
          pictures.slice(0, 3).forEach((picture, i) => {
            this.groundTextures[i] ??= describe(picture, 8);
            upload(this.groundTextures[i], layer, data, picture);
          });
        }
        done += 1;
        progress(0.15 + 0.75 * done / names.length, 'pictures');
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  texture(name) {
    return this.textures[this.textureNames.indexOf(name)];
  }

  /** one of the things placed in the world */
  object(number) {
    const at = number * OBJECT_BYTES;
    const bytes = this.objectBytes;
    return {
      place: [bytes.getFloat32(at, true), bytes.getFloat32(at + 4, true), bytes.getFloat32(at + 8, true)],
      scale: bytes.getFloat32(at + 12, true),
      rotation: [16, 18, 20, 22].map((offset) => bytes.getInt16(at + offset, true) / 32767), // a quaternion: x, y, z, w
      kind: bytes.getUint16(at + 24, true),
      flags: bytes.getUint16(at + 26, true), // 16: follows the ground under it
      random: bytes.getFloat32(at + 28, true),
    };
  }

  /**
   * Lets the creek find its own level: every stretch stands at least a few centimetres over its bed, runs downhill, and
   * reaches out until it meets the bank. One point is 8 numbers: x, y, z, side, along, fall, dirX, dirY (see Creek).
   */
  static levelCreek(points, rows, land) {
    const at = (row, column) => (row * 9 + column) * 8;

    /** a place beside the middle of a row */
    const beside = (row, sideways) => {
      const middle = at(row, 4);
      return [points[middle] - points[middle + 7] * sideways, points[middle + 1] + points[middle + 6] * sideways];
    };
    // which way "positive side" points in the file
    const edge = at(0, 0);
    const center = at(0, 4);
    const isLeft = (points[edge] - points[center]) * -points[center + 7]
      + (points[edge + 1] - points[center + 1]) * points[center + 6] > 0;
    const sideSign = isLeft === points[edge + 3] > 0 ? 1 : -1;

    // the water stands at least 7.5 cm over the lowest point of the bed
    let level = new Float32Array(rows);
    for (let row = 0; row < rows; row++) {
      const halfWidth = Math.max(points[at(row, 8) + 3], 0.6);
      let lowest = 1e9;
      for (let step = -6; step <= 6; step++) {
        const [x, y] = beside(row, halfWidth * 0.85 * step / 6);
        lowest = Math.min(lowest, land.at(x, y));
      }
      level[row] = Math.max(points[at(row, 4) + 2], lowest + 0.075);
    }
    // water never runs uphill: walking up the creek, each row is at least as high as the one below it
    for (let row = rows - 2; row >= 0; row--) {
      level[row] = Math.max(level[row], level[row + 1] + 0.0006);
    }
    // smooth out the steps
    for (let round = 0; round < 3; round++) {
      const smoothed = level.slice();
      for (let row = 1; row < rows - 1; row++) {
        smoothed[row] = level[row] * 0.5 + (level[row - 1] + level[row + 1]) * 0.25;
      }
      level = smoothed;
    }

    /** walks sideways from the middle until the ground rises out of the water: that is the bank */
    const reach = (row, direction) => {
      const halfWidth = points[at(row, 8) + 3];
      let distance = 0;
      while (distance < halfWidth * 1.5 + 0.8) {
        distance += 0.08;
        const [x, y] = beside(row, direction * distance);
        if (distance > halfWidth * 0.3 && land.at(x, y) > level[row] + 0.035) {
          return distance;
        }
      }
      return distance;
    };
    let reachLeft = new Float32Array(rows);
    let reachRight = new Float32Array(rows);
    for (let row = 0; row < rows; row++) {
      reachLeft[row] = reach(row, -1);
      reachRight[row] = reach(row, 1);
    }
    // no sudden narrow spots
    const widen = (old) => old.map((value, row) => (
      row > 0 && row < rows - 1 ? Math.max(value, (old[row - 1] + old[row + 1]) * 0.5) : value));
    for (let round = 0; round < 2; round++) {
      reachLeft = widen(reachLeft);
      reachRight = widen(reachRight);
    }
    // spread the nine points of every row evenly from bank to bank
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < 9; column++) {
        const point = at(row, column);
        if (column !== 4) {
          const across = (column - 4) / 4;
          const distance = across < 0 ? across * reachLeft[row] : across * reachRight[row];
          const [x, y] = beside(row, distance * sideSign);
          points[point] = x;
          points[point + 1] = y;
          points[point + 3] = distance;
        }
        points[point + 2] = level[row];
        // how steeply it runs here, measured over three rows each way: makes white water
        let fall = 0;
        if (row + 3 < rows && row > 2) {
          const above = at(row - 3, 4);
          const below = at(row + 3, 4);
          const run = Math.hypot(points[above] - points[below], points[above + 1] - points[below + 1]);
          fall = Math.max(0, level[row - 3] - level[row + 3]) / Math.max(0.1, run);
        }
        points[point + 5] = fall;
      }
    }
    return points;
  }
}
