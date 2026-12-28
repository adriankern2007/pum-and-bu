// The renderer. `render` turns one shot (where the camera is, what the toys do) into a picture. The order of work:
//
//   1. camera, shadow maps to refresh, visible ground tiles
//   2. things that move: ripples, wakes, waves, bent plants, footprints
//   3. the graphics card itself picks out what can be seen, and in how much detail
//   4. shadow maps
//   5. surfaces: colour, direction, roughness and movement of whatever is in front, without any light yet
//   6. light: creases, mist, sun, bounced light, reflections
//   7. the toys' fur, then the water and everything see-through
//   8. blending with earlier frames, which also enlarges the picture to full size
//   9. the lens: glow, exposure, soft background, film colours
//
// (The Mac version of this file is Engine.swift. The shaders are shared: Game/Assets/shaders. Names in quotes, like
// 'cullObjects', are functions there.)

'use strict';

/** Everything the renderer has to know about a moment in the game. */
class Shot {
  constructor() {
    this.camera = { eye: [0, 0, 2], target: [1, 0, 2], fov: 52 };
    this.focus = [0, 0, 0]; // what is in sharp focus
    this.time = 0;
    this.seconds = 1 / 60; // since the last frame
    this.balls = []; // the toys as plants and sand feel them: x, y, z, radius, velocity x, y, z, 0 for each
    this.toyCenters = [[0, 0, 0, 0], [0, 0, 0, 0]];
    this.toyVelocities = [[0, 0, 0, -99], [0, 0, 0, -99]]; // the last number: height of the water there
    this.drops = []; // where something fell into the water: x, y, width, strength for each
    this.cut = false; // a jump to somewhere else: forget the frames before
  }
}

class Engine {
  static SURFACE_FORMATS = ['rgba8unorm-srgb', 'rgba16float', 'rg16float'];
  static LIGHT_FORMATS = ['rgba16float', 'rg16float'];
  // the mesh of the breaking waves, and how many drops of spray fly off them
  static SURF_COLUMNS = 520;
  static SURF_ROWS = 309;
  static SPRAY_DROPS = 12000;
  // two bits of small stuff (moss, sorrel, grass, twigs) on every spot of a 170 x 170 grid that moves with you
  static CLUTTER_COUNT = 170 * 170 * 2;
  // four shadow maps, each covering more ground in less detail. Far ones are refreshed less often
  static SHADOW_RADII = [3.2, 13, 48, 190];
  static REFRESH_EVERY = [1, 2, 4, 12];
  static MOST_TILES = 18000;

  /** output: the format of the finished picture */
  constructor(graphics, assets, outputFormat) {
    this.graphics = graphics;
    this.assets = assets;
    this.outputFormat = outputFormat;
    this.toys = null; // draws Pum and Bu, see toyart.js
    this.food = null; // draws what grows, see food.js
    this.width = 0; // the size everything is drawn at …
    this.height = 0;
    this.outputWidth = 0; // … and the size of the finished picture
    this.outputHeight = 0;
    this.quality = 0.5; // the first divided by the second
    this.frame = 0; // counts up
    this.frameData = new Frame();
    this.lastWakeCorner = [9e5, 0]; // where the ripple patch lay in the last frame
    this.lastPushCorner = [0, 0];
    this.lastFocus = [0, 0, 0];
    this.lastTime = 0;
    this.shadowCenters = [[9e5, 0, 0], [9e5, 0, 0], [9e5, 0, 0], [9e5, 0, 0]];
    this.shadowAges = [99, 99, 99, 99];
    // how strongly leaves are steadied: see `blendFrames` in 20_compute.metal
    this.calm = [1.8, 22, 2.9, 11];
    this.portrait = 1; // longer exposure for a face against the sun
    this.exposureBias = 1; // a manual correction
    this.sharpness = 0.6;
    this.depthOfField = 0.5; // blur in the background

    // a low sun over the sea
    const elevation = 21 * DEGREES;
    const azimuth = 197 * DEGREES;
    this.sunDir = [Math.cos(azimuth) * Math.cos(elevation), Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation)];
    this.sunColor = [15.5, 10.6, 6.1];
    this.frameData.misc.set([azimuth, 1, 0, 0]);
    this.makeLists();
    this.makeMeshes();
    this.makePipelines();
    this.makeHeightPyramid();
    this.makeVolumes();
  }

  /** what has to be fetched or calculated before the first frame */
  async prepare(folder) {
    await this.graphics.ready();
    this.loadLight(await loadFile(folder + '/light.bin'));
    this.prepareWater();
  }

  // ---------------------------------------------------------------- setting up

  /** lists of what to draw, one set for your eyes and one for each shadow map */
  makeLists() {
    const { assets, graphics } = this;
    const placed = new Array(assets.kinds.length).fill(0);
    for (let number = 0; number < assets.count; number++) {
      placed[assets.objectBytes.getUint16(number * OBJECT_BYTES + 24, true)] += 1;
    }
    const startsWith = (kind, names) => names.some((name) => kind.name.startsWith(name));
    // for each kind: ball round it, distances of the simpler versions, and its part of the list
    const infos = new ArrayBuffer(assets.kinds.length * 48);
    const drawArguments = [];
    // far shadows of trunks use the same detail as the trunks you see, or they would fall on them
    const fineArguments = [];
    this.drawCalls = []; // one entry for every kind, version and material
    let offset = 0;
    assets.kinds.forEach((kind, number) => {
      const isClutter = startsWith(kind, ['moss', 'sorrel', 'grass', 'blade', 'twig']);
      const isTree = startsWith(kind, ['spruce', 'hemlock', 'edge', 'young2', 'young3']);
      const room = placed[number] + (isClutter ? 9000 : 0);
      const versions = kind.parts[0].lods.length;
      const distances = [...kind.switchDistances, 1e9, 1e9, 1e9];
      new Float32Array(infos, number * 48, 8).set([
        ...kind.center, kind.radius, distances[0], distances[1], versions > 3 ? distances[2] : 1e9, kind.maxDistance]);
      new Uint32Array(infos, number * 48 + 32, 4).set([offset, room, versions, isTree ? 1 : 0]);
      for (let version = 0; version < 4; version++) {
        for (let part = 0; part < 3; part++) {
          if (part >= kind.parts.length || version >= versions) {
            drawArguments.push(0, 0, 0, 0, 0);
            fineArguments.push(0, 0, 0, 0, 0);
            continue;
          }
          const { material, texture, lods } = kind.parts[part];
          // triangles, copies (filled in later by 'writeArguments'), first index, first corner, start of the list
          const first = offset + version * room;
          const mesh = lods[version];
          drawArguments.push(mesh.indexCount, 0, mesh.firstIndex, mesh.firstVertex, first);
          const shadowMesh = isTree && material < 3 ? lods[Math.max(0, version - 1)] : mesh;
          fineArguments.push(shadowMesh.indexCount, 0, shadowMesh.firstIndex, shadowMesh.firstVertex, first);
          if (room > 0) {
            this.drawCalls.push({
              argument: (number * 4 + version) * 3 + part,
              material,
              texture,
              flags: (material >= 3 && material <= 10 ? 1 : 0) | (isTree ? 3 : 0),
              isPlant: material >= 3 && material <= 10,
              isSmall: kind.radius < 0.5,
            });
          }
        }
      }
      offset += room * versions;
    });
    // things with the same pipeline and picture one after the other, so there is less switching
    this.drawCalls.sort((a, b) => a.material - b.material || a.texture - b.texture || a.argument - b.argument);
    this.kindInfos = graphics.memory(infos);
    this.counts = graphics.memory(assets.kinds.length * 16);
    this.clutter = graphics.memory(Engine.CLUTTER_COUNT * OBJECT_BYTES);
    // for the camera (0) and each shadow map (1 to 4): what can be seen, and the drawing commands made from it
    this.visibleLists = [];
    this.drawArguments = [];
    for (let view = 0; view < 5; view++) {
      this.visibleLists.push(graphics.memory(offset * 8));
      this.drawArguments.push(
        graphics.memory(new Uint32Array(view < 2 ? drawArguments : fineArguments), GPUBufferUsage.INDIRECT));
    }
    const kindNumber = (name) => assets.kindNumber[name];
    this.clutterKinds = [
      kindNumber('moss0'), kindNumber('sorrel0'), kindNumber('grass0'), kindNumber('blade0'), kindNumber('twig0'),
    ];
  }

  makeMeshes() {
    const { graphics } = this;
    // the triangles of one ground tile: 20 x 20 squares, their diagonals taking turns
    const triangles = [];
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 20; x++) {
        const corner = y * 21 + x;
        if (((x + y) & 1) === 0) {
          triangles.push(corner, corner + 1, corner + 22, corner, corner + 22, corner + 21);
        } else {
          triangles.push(corner, corner + 1, corner + 21, corner + 1, corner + 22, corner + 21);
        }
      }
    }
    this.tileIndices = graphics.memory(new Uint32Array(triangles), GPUBufferUsage.INDEX);
    // the breaking waves: a sheet of triangles
    const columns = Engine.SURF_COLUMNS;
    const corners = new Uint32Array((Engine.SURF_ROWS - 1) * (columns - 1) * 6);
    let at = 0;
    for (let row = 0; row < Engine.SURF_ROWS - 1; row++) {
      for (let column = 0; column < columns - 1; column++) {
        const corner = row * columns + column;
        corners.set([corner, corner + 1, corner + columns, corner + 1, corner + columns + 1, corner + columns], at);
        at += 6;
      }
    }
    this.surfIndexCount = corners.length;
    this.surfIndices = graphics.memory(corners, GPUBufferUsage.INDEX);
    this.surfVertices = graphics.memory(columns * Engine.SURF_ROWS * 48);
    // brightness of the picture, and the exposure that makes up for it
    this.exposure = graphics.memory(16);
    this.tileMemory = graphics.memory(Engine.MOST_TILES * 16);
    this.tileNumbers = new Float32Array(Engine.MOST_TILES * 4);
    this.ballMemory = graphics.memory(64 * 32);
    this.dropMemory = graphics.memory(64 * 16);
  }

  makePipelines() {
    const { graphics } = this;
    const surface = Engine.SURFACE_FORMATS;
    const light = Engine.LIGHT_FORMATS;
    this.plantPipeline = graphics.pipeline('plantVertex', 'plantFragment', surface);
    this.solidPipeline = graphics.pipeline('plantVertex', 'solidFragment', surface);
    this.landPipeline = graphics.pipeline('landVertex', 'landFragment', surface);
    this.plantShadow = graphics.pipeline('plantShadowVertex', 'plantShadowFragment', [], { depth: 'shadow' });
    this.solidShadow = graphics.pipeline('plantShadowVertex', null, [], { depth: 'shadow' });
    this.landShadow = graphics.pipeline('landShadowVertex', null, [], { depth: 'shadow' });
    this.seaPipeline = graphics.pipeline('seaVertex', 'seaFragment', light);
    this.horizonPipeline = graphics.pipeline('horizonVertex', 'seaFragment', light);
    this.creekPipeline = graphics.pipeline('creekVertex', 'creekFragment', light);
    this.surfPipeline = graphics.pipeline('surfVertex', 'seaFragment', light);
    this.sprayPipeline = graphics.pipeline(
      'sprayVertex', 'sprayFragment', light, { depth: 'test', blend: true, keepSecond: true });
    this.lensPipeline = graphics.pipeline('screenVertex', 'lensFragment', [this.outputFormat], { depth: null });
    for (const name of [
      'cullObjects', 'writeArguments', 'scatterClutter', 'bendPlants', 'pressFootprints', 'makeRipples', 'shapeWaves',
      'makeFoam', 'moveWakes', 'shadeCreases', 'lightMist', 'addUpMist', 'lightScene', 'blendFrames', 'shrink',
      'spreadGlow', 'measureBrightness',
    ]) {
      graphics.prepareCompute(name);
    }
  }

  /** pictures that do not depend on the size of the window */
  makeVolumes() {
    const { graphics } = this;
    const grid = this.assets.world.grid; // corner x, y, z, size of a cell, number of cells along x, y, z
    this.frameData.lightGridOrigin.set(grid.slice(0, 4));
    this.frameData.lightGridSize.set([grid[4], grid[5], grid[6], 0]);
    const storage = { storage: true };
    this.fog = [];
    this.plantBend = [];
    this.wakes = [];
    for (let i = 0; i < 2; i++) {
      this.fog.push(graphics.picture('rgba16float', 160, 100, { depth: 72, storage: true }));
      this.plantBend.push(graphics.picture('rgba16float', 256, 256, storage));
      this.wakes.push(graphics.picture('rgba16float', 512, 512, storage));
    }
    this.fogSum = graphics.picture('rgba16float', 160, 100, { depth: 72, storage: true });
    this.footprints = graphics.picture('r32float', 1024, 1024, storage);
    this.ripples = graphics.picture('rgba16float', 256, 256, { levels: 9, storage: true });
    this.foam = graphics.picture('rgba8unorm', 1024, 1024, { levels: 9, storage: true });
    this.shadowMaps = graphics.picture('depth32float', 2048, 2048, { layers: 4 });
    this.shadowViews = [0, 1, 2, 3].map((map) => this.shadowMaps.texture.createView({
      dimension: '2d', baseArrayLayer: map, arrayLayerCount: 1,
    }));
  }

  /**
   * The light under the trees: how much light comes from which side, every 2 m between the ground and the tree tops, and
   * how much sun gets through the leaves. The Mac version worked it out once and kept it in light.bin.
   */
  loadLight(data) {
    const { graphics } = this;
    const [columns, rows, layers] = this.frameData.lightGridSize;
    let offset = 0;
    const volume = (format, bytes) => {
      const picture = graphics.picture(format, columns, rows, { depth: layers });
      graphics.queue.writeTexture(
        { texture: picture.texture }, data, { offset, bytesPerRow: columns * bytes, rowsPerImage: rows },
        [columns, rows, layers]);
      offset += columns * rows * layers * bytes;
      return picture;
    };
    this.bouncedLight = [volume('rgba16float', 8), volume('rgba16float', 8), volume('rgba16float', 8)];
    this.sunVolume = volume('r16float', 2);
  }

  /** things the water needs once: the foam pattern, and a map of where the creek stands and runs */
  prepareWater() {
    const { graphics } = this;
    const side = 1024;
    const cell = 0.5;
    const pixels = new Uint16Array(side * side * 4);
    const creek = new Creek(this.assets);
    const one = toHalf(1);
    for (let creekRow = 0; creekRow < creek.rows; creekRow++) {
      const middle = creek.middle(creekRow);
      const halfWidth = creek.side(creekRow, 8) + 0.6;
      const reach = Math.ceil(halfWidth / cell);
      const middleColumn = Math.trunc((middle.x + 256) / cell);
      const middleRow = Math.trunc((middle.y + 256) / cell);
      for (let row = Math.max(0, middleRow - reach); row <= Math.min(side - 1, middleRow + reach); row++) {
        for (let column = Math.max(0, middleColumn - reach); column <= Math.min(side - 1, middleColumn + reach); column++) {
          const x = (column + 0.5) * cell - 256;
          const y = (row + 0.5) * cell - 256;
          const at = (row * side + column) * 4;
          if ((x - middle.x) ** 2 + (y - middle.y) ** 2 > halfWidth * halfWidth || pixels[at + 3] > 0) {
            continue;
          }
          const found = creek.nearby(x, y);
          if (found) {
            pixels.set([toHalf(found.z), toHalf(found.flow[0]), toHalf(found.flow[1]), one], at);
          }
        }
      }
    }
    this.creekMap = graphics.picture('rgba16float', side, side);
    graphics.queue.writeTexture({ texture: this.creekMap.texture }, pixels, { bytesPerRow: side * 8 }, [side, side]);
    const commands = graphics.device.createCommandEncoder();
    const pass = new ComputePass(graphics, commands, 'makeFoam');
    pass.setTexture(0, this.foam);
    pass.run(1024, 1024);
    pass.end();
    graphics.makeLevels(commands, this.foam);
    graphics.uniforms.send(graphics.queue);
    graphics.queue.submit([commands.finish()]);
  }

  /** lowest and highest ground in squares of 0.5 m, 1 m, 2 m …: tells quickly how high a ground tile can reach */
  makeHeightPyramid() {
    this.lowest = [];
    this.highest = [];
    let low = this.assets.land.heights;
    let high = low;
    let side = 2048;
    for (let level = 0; level < 9; level++) {
      const half = side / 2;
      const nextLow = new Float32Array(half * half);
      const nextHigh = new Float32Array(half * half);
      for (let y = 0; y < half; y++) {
        for (let x = 0; x < half; x++) {
          const at = (y * side + x) * 2;
          nextLow[y * half + x] = Math.min(low[at], low[at + 1], low[at + side], low[at + side + 1]);
          nextHigh[y * half + x] = Math.max(high[at], high[at + 1], high[at + side], high[at + side + 1]);
        }
      }
      this.lowest.push(nextLow);
      this.highest.push(nextHigh);
      low = nextLow;
      high = nextHigh;
      side = half;
    }
  }

  /** new pictures when the window changes its size */
  resize(newWidth, newHeight) {
    if (newWidth === this.outputWidth && newHeight === this.outputHeight && this.quality === this.madeForQuality) {
      return;
    }
    const { graphics } = this;
    this.sized?.forEach((picture) => picture.destroy());
    this.sized = [];
    const picture = (format, width, height, more = {}) => {
      const made = graphics.picture(format, width, height, more);
      this.sized.push(made);
      return made;
    };
    const storage = { storage: true };
    this.outputWidth = newWidth;
    this.outputHeight = newHeight;
    this.madeForQuality = this.quality;
    this.width = Math.max(64, Math.trunc(newWidth * this.quality)) & ~1;
    this.height = Math.max(64, Math.trunc(newHeight * this.quality)) & ~1;
    const { width, height } = this;
    this.albedo = picture('rgba8unorm-srgb', width, height); // the plain colour of every surface
    this.normals = picture('rgba16float', width, height); // which way it faces, how rough, what sort of thing it is
    this.motion = picture('rg16float', width, height); // where this spot was one frame ago
    this.depth = picture('depth32float', width, height);
    this.depthBefore = picture('depth32float', width, height);
    this.depthForWater = picture('depth32float', width, height);
    this.lit = picture('rgba16float', width, height, storage); // the picture with light in it, before the lens
    this.behindWater = picture('rgba16float', width, height); // a copy without the water, to look through it
    this.litBefore = picture('rgba16float', width, height, { levels: 7 }); // the last frame, for reflections
    this.creases = picture('rgba8unorm', width / 2, height / 2, storage); // how much light reaches into corners
    // the full-size picture that builds up over the frames: new, old
    this.history = [0, 1].map(() => picture('rgba16float', newWidth, newHeight, storage));
    // ever smaller versions, and back up again, for the glow
    this.glowDown = [];
    this.glowUp = [];
    let glowWidth = newWidth >> 1;
    let glowHeight = newHeight >> 1;
    for (let level = 0; level < 7; level++) {
      this.glowDown.push(picture('rgba16float', Math.max(1, glowWidth), Math.max(1, glowHeight), storage));
      this.glowUp.push(picture('rgba16float', Math.max(1, glowWidth), Math.max(1, glowHeight), storage));
      glowWidth >>= 1;
      glowHeight >>= 1;
    }
    this.frame = 0;
  }

  // ---------------------------------------------------------------- the ground, in square tiles

  /** lowest and highest ground inside a square: [low, high] */
  heightRange(x, y, side) {
    let level = 0;
    while (level < 8 && 0.5 * (1 << level) < side * 0.6) {
      level += 1;
    }
    const squares = 1024 >> level;
    const size = 0.5 * (1 << level);
    const index = (value) => clamp(Math.floor((value + 256) / size), 0, squares - 1);
    const lowest = this.lowest[level];
    const highest = this.highest[level];
    let low = 1e9;
    let high = -1e9;
    for (let row = index(y - 0.5); row <= index(y + side + 0.5); row++) {
      for (let column = index(x - 0.5); column <= index(x + side + 0.5); column++) {
        low = Math.min(low, lowest[row * squares + column]);
        high = Math.max(high, highest[row * squares + column]);
      }
    }
    return [low - 0.15, high + 0.15];
  }

  /**
   * The squares of ground to draw, small near you and large far away: starts with one that covers everything and halves
   * it until the squares near you are small. Leaves out what is behind one of the planes.
   */
  visibleTiles(eye, planes) {
    const tiles = [];
    const visit = (x, y, side, level) => {
      const [low, high] = this.heightRange(x, y, side);
      for (const plane of planes) {
        const cornerX = plane[0] > 0 ? x + side : x;
        const cornerY = plane[1] > 0 ? y + side : y;
        const cornerZ = plane[2] > 0 ? high : low;
        if (plane[0] * cornerX + plane[1] * cornerY + plane[2] * cornerZ + plane[3] < 0) {
          return;
        }
      }
      const dx = Math.max(x - eye[0], eye[0] - x - side, 0);
      const dy = Math.max(y - eye[1], eye[1] - y - side, 0);
      if (level === 0 || Math.hypot(dx, dy) > 2.6 * side) {
        tiles.push([x, y, side, level]);
        return;
      }
      const half = side / 2;
      visit(x, y, half, level - 1);
      visit(x + half, y, half, level - 1);
      visit(x, y + half, half, level - 1);
      visit(x + half, y + half, half, level - 1);
    };
    visit(-409.6, -409.6, 819.2, 11);
    return tiles;
  }

  /** numbers between 0 and 1 that fill the range evenly, however many you take */
  static halton(number, base) {
    let fraction = 1;
    let result = 0;
    for (let rest = number; rest > 0; rest = Math.floor(rest / base)) {
      fraction /= base;
      result += fraction * (rest % base);
    }
    return result;
  }

  // ---------------------------------------------------------------- one frame

  /** draws a shot into `output` (a view of a picture of this size) */
  render(shot, output, outputWidth, outputHeight) {
    this.resize(outputWidth, outputHeight);
    const { graphics } = this;
    const first = this.frame === 0 || shot.cut; // nothing to build on: the first frame, or a jump
    const now = { shot, first, commands: graphics.device.createCommandEncoder() };
    this.aimCamera(now);
    this.placePatches(now);
    this.refreshShadows(now);
    now.frameStart = graphics.uniforms.add(this.frameData.data);
    this.pickTiles(now);
    const balls = shot.balls.length > 0 ? shot.balls : [0, 0, -99, 0.01, 0, 0, 0, 0];
    now.ballCount = Math.min(64, balls.length / 8);
    graphics.write(this.ballMemory, new Float32Array(balls), now.ballCount * 8);

    this.moveThings(now);
    this.pickThings(now);
    this.toys?.skin(now, this.assets.height);
    this.food?.upload();
    this.drawShadows(now);
    this.drawSurfaces(now);
    this.lightEverything(now);
    this.drawFur(now);
    this.drawWater(now);
    this.blend(now);
    this.finish(now, output);

    const readTimes = graphics.timer?.finish(now.commands);
    graphics.uniforms.send(graphics.queue);
    graphics.queue.submit([now.commands.finish()]);
    readTimes?.();
    this.frame += 1;
  }

  /** runs one shader function that calculates; `handOver` gives it what it needs */
  run(now, name, handOver) {
    const pass = new ComputePass(this.graphics, now.commands, name);
    handOver(pass);
    pass.end();
  }

  // ---- 1. the camera, the shadow maps and the ground tiles

  aimCamera(now) {
    const { shot, first } = now;
    const { frameData, width, height } = this;
    const eye = shot.camera.eye;
    const forward = normalize(subtract(shot.camera.target, eye));
    const right = normalize(cross(forward, [0, 0, 1]));
    const upward = cross(right, forward);
    const view = [
      right[0], upward[0], -forward[0], 0,
      right[1], upward[1], -forward[1], 0,
      right[2], upward[2], -forward[2], 0,
      -dot(right, eye), -dot(upward, eye), dot(forward, eye), 1,
    ];
    const aspect = this.outputWidth / this.outputHeight;
    // narrow windows show more height instead of cutting off the sides
    const zoomY = 1 / Math.tan(shot.camera.fov * Math.PI / 360) * (aspect < 1.4 ? Math.max(aspect / 1.4, 0.6) : 1);
    const zoomX = zoomY / aspect;
    const near = 0.03;
    const projection = [zoomX, 0, 0, 0, 0, zoomY, 0, 0, 0, 0, 0, -1, 0, 0, near, 0];
    // shift the picture by a fraction of a pixel; over many frames this samples every spot in between
    const jitterX = Engine.halton(this.frame % 32 + 1, 2) - 0.5;
    const jitterY = Engine.halton(this.frame % 32 + 1, 3) - 0.5;
    const shifted = projection.slice();
    shifted[8] = -jitterX * 2 / width;
    shifted[9] = jitterY * 2 / height;

    const before = frameData.viewProjSteady.slice();
    const viewProj = multiply(shifted, view);
    const steady = multiply(projection, view);
    frameData.view.set(view);
    frameData.viewProj.set(viewProj);
    frameData.viewProjSteady.set(steady);
    frameData.prevViewProj.set(first ? steady : before);
    frameData.invViewProj.set(inverse(viewProj));
    frameData.eye.set([...eye, 1]);
    frameData.lens.set([near, zoomY, 1 / zoomX, 1 / zoomY]);
    frameData.jitter.set([jitterX, jitterY, 0, 0]);
    frameData.time.set([shot.time, first ? shot.time : this.lastTime, Math.max(shot.seconds, 1e-4), this.frame]);
    this.lastTime = shot.time;
    frameData.resolution.set([width, height, 1 / width, 1 / height]);
    frameData.sunDir.set([...this.sunDir, 0]);
    frameData.sunColor.set([...this.sunColor, 0]);
    frameData.fogStrength.set([1.45, 0.9, 0, 0]);
    frameData.toyPlace0.set(shot.toyCenters[0]);
    frameData.toyPlace1.set(shot.toyCenters[1]);
    frameData.toyVelocity0.set(shot.toyVelocities[0]);
    frameData.toyVelocity1.set(shot.toyVelocities[1]);
    Object.assign(now, { eye, forward, zoomY });
    now.cameraPlanes = [...sidePlanes(steady), [...forward, -dot(forward, eye)]];
  }

  /** the patches of ripples and of bent plants move with the toy, in whole pixels so that what is in them stays sharp */
  placePatches(now) {
    const { shot, first } = now;
    const { frameData } = this;
    const wakePixel = 0.025;
    const wakeCorner = [0, 1].map((axis) => Math.round((shot.focus[axis] - 6.4) / wakePixel) * wakePixel);
    const jumped = Math.hypot(wakeCorner[0] - this.lastWakeCorner[0], wakeCorner[1] - this.lastWakeCorner[1]) > 12;
    now.wakeMove = first || jumped
      ? [9999, 9999]
      : wakeCorner.map((value, axis) => Math.round((value - this.lastWakeCorner[axis]) / wakePixel));
    frameData.misc[2] = wakeCorner[0];
    frameData.misc[3] = wakeCorner[1];
    this.lastWakeCorner = wakeCorner;

    const pushPixel = 8 / 256;
    const pushCorner = [0, 1].map((axis) => Math.round((shot.focus[axis] - 4) / pushPixel) * pushPixel);
    frameData.pushAreaBefore.set([...(first ? pushCorner : this.lastPushCorner), 8, 0]);
    frameData.pushArea.set([...pushCorner, 8, 0]);
    this.lastPushCorner = pushCorner;
    now.focusBefore = first ? [9e5, 9e5, 0, 0] : [...this.lastFocus, 0];
    frameData.focus.set([...shot.focus, 0]);
    this.lastFocus = shot.focus.slice();
  }

  /** which shadow maps to draw again, and what each of them covers */
  refreshShadows(now) {
    const { shot, first, eye, forward } = now;
    const sun = this.sunDir;
    const lightRight = normalize(cross([0, 0, 1], sun));
    const lightUp = cross(sun, lightRight);
    const ahead = normalize([forward[0] + 1e-5, forward[1], 0]);
    const middles = [
      shot.focus, addScaled(shot.focus, ahead, 5), addScaled(eye, ahead, 26), addScaled(eye, ahead, 60)];
    now.fresh = [];
    for (let map = 0; map < 4; map++) {
      const wanted = middles[map];
      const radius = Engine.SHADOW_RADII[map];
      this.shadowAges[map] += 1;
      const moved = distanceBetween(wanted, this.shadowCenters[map]) > radius * 0.25;
      if (!first && !moved && this.shadowAges[map] < Engine.REFRESH_EVERY[map]) {
        continue;
      }
      if (map >= 2 && !first && !moved && (this.frame + map) % 2 === 1) {
        continue; // not both big ones in the same frame
      }
      this.shadowAges[map] = 0;
      this.shadowCenters[map] = wanted;
      // move it in steps of whole shadow pixels, or the edges of all shadows would crawl
      const step = 2 * radius / 2048 * 16;
      const alongRight = Math.round(dot(wanted, lightRight) / step) * step;
      const alongUp = Math.round(dot(wanted, lightUp) / step) * step;
      let middle = scale(lightRight, alongRight);
      middle = addScaled(middle, lightUp, alongUp);
      middle = addScaled(middle, sun, dot(wanted, sun));
      this.frameData['shadowMatrix' + map].set([
        lightRight[0] / radius, lightUp[0] / radius, -sun[0] / 600, 0,
        lightRight[1] / radius, lightUp[1] / radius, -sun[1] / 600, 0,
        lightRight[2] / radius, lightUp[2] / radius, -sun[2] / 600, 0,
        -dot(middle, lightRight) / radius, -dot(middle, lightUp) / radius, 0.5 + dot(middle, sun) / 600, 1,
      ]);
      now.fresh.push(map);
    }
    this.frameData.shadowRadius.set(Engine.SHADOW_RADII);
  }

  /** ground tiles that can be seen: one set for the camera (0), one for the sea (1), one for each shadow map (2 to 5) */
  pickTiles(now) {
    const { assets } = this;
    now.tileSets = [];
    let used = 0;
    const put = (tiles) => {
      const count = Math.min(tiles.length, Engine.MOST_TILES - used);
      for (let i = 0; i < count; i++) {
        this.tileNumbers.set(tiles[i], (used + i) * 4);
      }
      now.tileSets.push({ start: used, count });
      used += count;
    };
    const cameraTiles = this.visibleTiles(now.eye, now.cameraPlanes);
    put(cameraTiles);
    put(cameraTiles.filter(([x, y, side]) => x < -256
      || (this.heightRange(x, y, side)[0] < 1.1 && x < assets.land.shoreX(y + side / 2) + 18 + side * 0.5)));
    now.shadowPlanes = [0, 1, 2, 3].map((map) => sidePlanes(this.frameData['shadowMatrix' + map]));
    for (let map = 0; map < 4; map++) {
      put(now.fresh.includes(map) ? this.visibleTiles(now.eye, now.shadowPlanes[map]) : []);
    }
    this.graphics.write(this.tileMemory, this.tileNumbers, used * 4);
    now.seaOn = now.tileSets[1].count > 0;
  }

  // ---- 2. things that move

  moveThings(now) {
    const { shot, first, frameStart } = now;
    const { assets, graphics } = this;
    this.run(now, 'makeRipples', (pass) => {
      pass.setTexture(0, this.ripples);
      pass.setUniform(0, frameStart);
      pass.run(256, 256);
    });
    // the water round the toys, in small steps of time so that rings stay sharp
    const steps = clamp(Math.ceil(shot.seconds / 0.0085), 1, 4);
    const drops = Math.min(64, shot.drops.length / 4);
    if (drops > 0) {
      graphics.write(this.dropMemory, new Float32Array(shot.drops), drops * 4);
    }
    for (let step = 0; step < steps; step++) {
      this.wakes.reverse();
      this.run(now, 'moveWakes', (pass) => {
        pass.setTextures([this.wakes[1], this.wakes[0], assets.height, this.creekMap]);
        pass.setUniform(0, frameStart);
        pass.setBuffer(1, this.dropMemory);
        pass.setBytes(2, new Int32Array([step === 0 ? now.wakeMove[0] : 0, step === 0 ? now.wakeMove[1] : 0, step, drops]));
        pass.setBytes(3, new Float32Array([Math.min(shot.seconds, 0.034) / steps, 0, 0, 0]));
        pass.setBuffer(5, assets.shoreline);
        pass.run(512, 512);
      });
    }
    if (now.seaOn) {
      this.run(now, 'shapeWaves', (pass) => {
        pass.setTextures([assets.height, this.wakes[0]]);
        pass.setUniform(0, frameStart);
        pass.setBuffer(1, this.surfVertices);
        pass.setBuffer(5, assets.shoreline);
        pass.run(Engine.SURF_COLUMNS, Engine.SURF_ROWS);
      });
    }
    this.plantBend.reverse();
    if (first) { // all plants stand straight
      const empty = new Uint8Array(256 * 256 * 8);
      for (const picture of this.plantBend) {
        graphics.queue.writeTexture({ texture: picture.texture }, empty, { bytesPerRow: 256 * 8 }, [256, 256]);
      }
    }
    const ballCount = new Uint32Array([now.ballCount]);
    this.run(now, 'bendPlants', (pass) => {
      pass.setTextures([this.plantBend[1], this.plantBend[0], assets.height]);
      pass.setUniform(0, frameStart);
      pass.setBuffer(1, this.ballMemory);
      pass.setBytes(2, ballCount);
      pass.run(256, 256);
    });
    this.run(now, 'pressFootprints', (pass) => {
      pass.setTextures([this.footprints, assets.height, assets.groundMix1, assets.groundMix0]);
      pass.setUniform(0, frameStart);
      pass.setBuffer(1, this.ballMemory);
      pass.setBytes(2, ballCount);
      pass.setBytes(3, new Float32Array(now.focusBefore));
      pass.run(1024, 1024);
    });
    // small stuff on the ground round you: invented on the spot, always the same in the same place
    const settings = new ArrayBuffer(64);
    new Float32Array(settings, 0, 3).set(now.eye);
    new Uint32Array(settings, 16, 5).set(this.clutterKinds);
    this.run(now, 'scatterClutter', (pass) => {
      pass.setBuffer(0, this.clutter);
      pass.setBytes(1, new Uint8Array(settings));
      pass.setBuffer(2, assets.shoreline);
      pass.setTextures([assets.height, assets.groundMix0, assets.groundMix1]);
      pass.run(Engine.CLUTTER_COUNT);
    });
  }

  // ---- 3. what can be seen. The card goes through all things by itself and writes down the ones in view

  pickThings(now) {
    this.pickFor(now, 0, now.cameraPlanes, { simpler: 0, reach: 1e9, dither: true });
    for (const map of now.fresh) {
      const simpler = [0, 1, 1, 2][map];
      const reach = [40, 60, 400, 900][map];
      this.pickFor(now, map + 1, now.shadowPlanes[map], { simpler, reach, dither: false });
    }
  }

  /** simpler: how many versions simpler; reach: farthest distance; dither: blend softly between versions */
  pickFor(now, view, planes, { simpler, reach, dither }) {
    const { assets } = this;
    for (const round of [0, 1]) { // first everything placed in the world, then the small stuff
      if (round === 1 && view > 2) {
        continue;
      }
      const settings = new ArrayBuffer(128);
      const numbers = new Float32Array(settings, 0, 28);
      [0, 1, 2, 3, 4].forEach((i) => numbers.set(planes[i] ?? [0, 0, 0, 1], i * 4));
      numbers.set([...now.eye, 0], 20);
      numbers.set([simpler, reach, now.zoomY < 2 ? 1 : 2 / now.zoomY, 0], 24);
      new Uint32Array(settings, 112, 4).set([0, round, dither ? 1 : 0, 0]);
      this.run(now, 'cullObjects', (pass) => {
        pass.setBuffer(0, round === 0 ? assets.objects : this.clutter);
        pass.setBuffer(1, this.kindInfos);
        pass.setBuffer(2, this.counts);
        pass.setBuffer(3, this.visibleLists[view]);
        pass.setBytes(4, new Uint8Array(settings));
        pass.run(round === 0 ? assets.count : Engine.CLUTTER_COUNT);
      });
    }
    this.run(now, 'writeArguments', (pass) => {
      pass.setBuffer(0, this.counts);
      pass.setBuffer(1, this.drawArguments[view]);
      pass.setBuffer(2, this.kindInfos);
      pass.run(assets.kinds.length * 4);
    });
  }

  // ---- drawing helpers

  /** every tree, plant, log and stone in one of the lists */
  drawThings(now, pass, view, isShadow) {
    const { assets } = this;
    now.drawSettings ??= new Map();
    pass.setVertexBuffer(0, assets.vertices);
    pass.setVertexBuffer(1, this.visibleLists[view]);
    pass.setVertexBuffer(2, assets.objects);
    pass.setVertexBuffer(3, this.clutter);
    pass.setVertexTextures([this.plantBend[0], this.plantBend[1], assets.height]);
    if (!isShadow) {
      const moss = assets.texture('mosscarpet');
      const lichen = assets.texture('g_lichen');
      pass.setFragmentTexture(3, moss[0]);
      pass.setFragmentTexture(4, moss[1]);
      pass.setFragmentTexture(5, lichen[0]);
      pass.setFragmentTexture(6, lichen[1]);
    }
    for (const call of this.drawCalls) {
      if (isShadow && (call.material === 9 || (view >= 3 && call.isSmall))) {
        continue;
      }
      if (isShadow) {
        pass.setPipeline(call.isPlant ? this.plantShadow : this.solidShadow);
      } else {
        pass.setPipeline(call.isPlant ? this.plantPipeline : this.solidPipeline);
      }
      const pictures = assets.textures[call.texture];
      if (!isShadow) {
        pass.setFragmentTexture(0, pictures[0]);
        pass.setFragmentTexture(1, pictures[1]);
        pass.setFragmentTexture(2, pictures[2]);
      } else if (call.isPlant) {
        pass.setFragmentTexture(0, pictures[0]);
      }
      // the same few settings come up again and again
      const key = call.material * 8 + call.flags;
      if (!now.drawSettings.has(key)) {
        now.drawSettings.set(key, this.graphics.uniforms.add(new Uint32Array([call.material, call.flags, 0, 0])));
      }
      pass.setVertexUniform(5, now.drawSettings.get(key));
      pass.setFragmentUniform(5, now.drawSettings.get(key));
      pass.drawIndexedIndirect(assets.indices, 'uint32', this.drawArguments[view], call.argument * 20);
    }
  }

  drawTiles(now, pass, set) {
    const { start, count } = now.tileSets[set];
    if (count > 0) {
      pass.setVertexBuffer(0, this.tileMemory);
      pass.drawIndexed(this.tileIndices, 'uint32', 2400, { copies: count, firstCopy: start });
    }
  }

  // ---- 4. shadow maps: the world as the sun sees it, only how far away everything is

  drawShadows(now) {
    for (const map of now.fresh) {
      const pass = new RenderPass(this.graphics, now.commands, 'shadow ' + map, {
        colorAttachments: [],
        depthStencilAttachment: {
          view: this.shadowViews[map], depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store',
        },
      });
      pass.setVertexUniform(4, now.frameStart);
      pass.setVertexBytes(6, new Uint32Array([map]));
      this.drawThings(now, pass, map + 1, true);
      pass.setPipeline(this.landShadow);
      pass.setVertexTexture(0, this.assets.height);
      this.drawTiles(now, pass, 2 + map);
      if (map < 3) {
        this.toys?.shadow(pass, map);
        if (map < 2) {
          this.food?.shadow(pass);
        }
      }
      pass.end();
    }
  }

  // ---- 5. what everything is made of: colour, direction, roughness, movement. No light yet

  drawSurfaces(now) {
    const { assets } = this;
    const pass = new RenderPass(this.graphics, now.commands, 'surfaces', {
      colorAttachments: [this.albedo, this.normals, this.motion].map((picture) => ({
        view: picture.view, loadOp: 'clear', storeOp: 'store',
      })),
      depthStencilAttachment: { view: this.depth.view, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
    });
    pass.setVertexUniform(4, now.frameStart);
    pass.setFragmentUniform(4, now.frameStart);
    this.toys?.solid(pass);
    this.food?.solid(pass);
    this.drawThings(now, pass, 0, false);
    pass.setPipeline(this.landPipeline);
    pass.setVertexTextures([
      assets.height, assets.groundMix0, assets.groundMix1, assets.groundTextures[0], this.footprints]);
    pass.setFragmentTextures([
      assets.height, assets.groundMix0, assets.groundMix1, ...assets.groundTextures, this.footprints]);
    pass.setFragmentBuffer(5, assets.shoreline);
    this.drawTiles(now, pass, 0);
    pass.end();
  }

  // ---- 6. light

  lightEverything(now) {
    const { assets } = this;
    this.run(now, 'shadeCreases', (pass) => {
      pass.setTextures([this.depth, this.normals, this.creases]);
      pass.setUniform(0, now.frameStart);
      pass.run(this.creases.width, this.creases.height);
    });
    this.fog.reverse();
    this.run(now, 'lightMist', (pass) => {
      pass.setTextures([
        this.fog[0], this.fog[1], this.shadowMaps, ...this.bouncedLight, this.sunVolume, assets.height]);
      pass.setUniform(0, now.frameStart);
      pass.run(160, 100, 72);
    });
    this.run(now, 'addUpMist', (pass) => {
      pass.setTextures([this.fog[0], this.fogSum]);
      pass.setUniform(0, now.frameStart);
      pass.run(160, 100);
    });
    this.run(now, 'lightScene', (pass) => {
      pass.setTextures([
        this.depth, this.albedo, this.normals, this.creases, this.shadowMaps, ...this.bouncedLight, this.sunVolume,
        assets.sky, this.fogSum, this.litBefore, this.lit]);
      pass.setUniform(0, now.frameStart);
      pass.run(this.width, this.height);
    });
    this.toys?.light(now, [assets.height, this.shadowMaps, ...this.bouncedLight]);
  }

  // ---- 7. the toys' fur, then water and everything else you can see through

  /** draws on top of the picture so far */
  passOver(now, name) {
    const pass = new RenderPass(this.graphics, now.commands, name, {
      colorAttachments: [this.lit, this.motion].map((picture) => ({ view: picture.view, loadOp: 'load', storeOp: 'store' })),
      depthStencilAttachment: { view: this.depth.view, depthLoadOp: 'load', depthStoreOp: 'store' },
    });
    pass.setVertexUniform(4, now.frameStart);
    pass.setFragmentUniform(4, now.frameStart);
    return pass;
  }

  drawFur(now) {
    if (this.toys) {
      const pass = this.passOver(now, 'toys');
      this.toys.velvet(pass, this.fogSum, this.assets.sky);
      pass.end();
    }
  }

  copyPicture(now, from, to) {
    now.commands.copyTextureToTexture({ texture: from.texture }, { texture: to.texture }, [from.width, from.height]);
  }

  drawWater(now) {
    const { assets } = this;
    this.copyPicture(now, this.lit, this.behindWater);
    this.copyPicture(now, this.depth, this.depthForWater);
    this.graphics.makeLevels(now.commands, this.ripples);
    const pass = this.passOver(now, 'water');
    pass.setVertexBuffer(5, assets.shoreline);
    pass.setFragmentBuffer(5, assets.shoreline);
    pass.setVertexTextures([assets.height, this.wakes[0]]);
    pass.setFragmentTextures([
      this.depthForWater, this.behindWater, this.ripples, assets.sky, ...this.bouncedLight, this.sunVolume, this.fogSum,
      this.litBefore, this.shadowMaps, assets.height, this.foam, this.wakes[0]]);
    if (now.seaOn) {
      pass.setPipeline(this.surfPipeline);
      pass.setVertexBuffer(0, this.surfVertices);
      pass.drawIndexed(this.surfIndices, 'uint32', this.surfIndexCount);
    }
    pass.setPipeline(this.seaPipeline);
    this.drawTiles(now, pass, 1);
    pass.setPipeline(this.horizonPipeline);
    pass.draw(18);
    pass.setPipeline(this.creekPipeline);
    pass.setVertexBuffer(0, assets.creekVertices);
    pass.drawIndexed(assets.creekIndices, 'uint32', assets.creekIndexCount);
    if (now.seaOn) {
      pass.setPipeline(this.sprayPipeline);
      pass.draw(6, Engine.SPRAY_DROPS);
    }
    this.toys?.bitsOver(pass, this.fogSum, assets.sky, this.shadowMaps);
    if (this.toys?.on && this.food) {
      pass.setVertexBuffer(1, this.toys.models[0].around);
      pass.setFragmentTexture(5, this.fogSum);
      pass.setFragmentTexture(6, assets.sky);
      this.food.drawScent(pass, now.shot.time);
    }
    pass.end();
    this.copyPicture(now, this.lit, this.litBefore);
    this.graphics.makeLevels(now.commands, this.litBefore);
  }

  // ---- 8. blend with the frames before and enlarge

  blend(now) {
    this.history.reverse();
    const calm = this.calm;
    this.run(now, 'blendFrames', (pass) => {
      pass.setTextures([
        this.lit, this.normals, this.motion, this.depth, this.history[1], this.history[0], this.depthBefore]);
      pass.setUniform(0, now.frameStart);
      pass.setBuffer(1, this.exposure);
      pass.setBytes(2, new Float32Array([calm[0], calm[1], now.first ? 0 : calm[3], calm[2]]));
      pass.run(this.outputWidth, this.outputHeight);
    });
    this.copyPicture(now, this.depth, this.depthBefore);
  }

  // ---- 9. the lens: glow, exposure, soft background, colours

  finish(now, output) {
    const { glowDown, glowUp } = this;
    const fullSize = this.history[0];
    glowDown.forEach((picture, level) => {
      this.run(now, 'shrink', (pass) => {
        pass.setTextures([level === 0 ? fullSize : glowDown[level - 1], picture]);
        pass.setBytes(0, new Float32Array([level === 0 ? 1 : 0, 0.15, 0, 0]));
        pass.setBuffer(1, this.exposure);
        pass.run(picture.width, picture.height);
      });
    });
    const last = glowDown.length - 2;
    for (let level = last; level >= 0; level--) {
      this.run(now, 'spreadGlow', (pass) => {
        pass.setTextures([level === last ? glowDown[level + 1] : glowUp[level + 1], glowDown[level], glowUp[level]]);
        pass.run(glowUp[level].width, glowUp[level].height);
      });
    }
    this.run(now, 'measureBrightness', (pass) => {
      pass.setTexture(0, glowDown[6]);
      pass.setBuffer(0, this.exposure);
      pass.setBytes(1, new Float32Array([0.22, 7.0, 1.12, now.first ? 1 : ease(1.4, now.shot.seconds)]));
      pass.run(1);
    });
    const pass = new RenderPass(this.graphics, now.commands, 'lens', {
      colorAttachments: [{ view: output, loadOp: 'clear', storeOp: 'store' }],
    });
    pass.setPipeline(this.lensPipeline);
    const focusDistance = dot(subtract(now.shot.focus, now.eye), now.forward);
    pass.setFragmentBytes(0, new Float32Array([
      this.outputWidth, this.outputHeight, 0, 0,
      this.exposureBias * this.portrait, this.sharpness, 0, 0,
      Math.max(0.12, focusDistance - 0.35), Math.max(focusDistance * 1.6, 1.2), this.depthOfField, 0,
    ]));
    pass.setFragmentBuffer(1, this.exposure);
    pass.setFragmentUniform(4, now.frameStart);
    pass.setFragmentTextures([fullSize, glowUp[0], this.depth, glowDown[0]]);
    pass.draw(3);
    pass.end();
  }
}
