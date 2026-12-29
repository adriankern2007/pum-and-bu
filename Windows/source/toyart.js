// Draws Pum and Bu, and the small things that fly through the air (needles, sand, drops, crumbs).
// (The Mac version of this file is ToyArt.swift.)

'use strict';

const SKIN_POINT_BYTES = 112; // one corner of a toy's skin in mouse.verts and axolotl.verts
const FLYING_BIT_NUMBERS = 12; // place and size | turn, kind, shade, how solid | which way it flies, 0

/** What the shaders need to know about one toy. Same fields and order as `ToySettings` in 40_toys.metal. */
class ToySettings {
  static FIELDS = [
    ['faceRight', 4], ['faceUp', 4], ['faceFront', 4], // which way the face looks on the toy at rest
    ['faceBox', 4], // middle and size of the face
    ['eyes', 4], // x and y of both
    ['mouth', 4], // x and y, how open, how wide the grin
    ['eyeState', 4], // how open the eyes are, happy, wide, mode
    ['mood', 4], // glint, blush, where it looks (x, y)
    ['coat', 4], // how wet, length of the pile, which toy, number of layers
    ['center', 4],
    ['friendBalls', 36], // the friend as nine balls, throwing a soft shadow on this one
    ['state', 4], // x: 1 if it was just set down somewhere else, so there is no movement to blur
    ['cheeks', 4], // how far both cheeks, the muzzle and the nose are pushed out
    ['tongue', 4],
    ['stain', 4], // colour of the juice, how much
  ];

  constructor() {
    this.data = new Float32Array(ToySettings.FIELDS.reduce((sum, [, count]) => sum + count, 0));
    let start = 0;
    for (const [name, count] of ToySettings.FIELDS) {
      this[name] = this.data.subarray(start, start + count);
      start += count;
    }
  }
}

/** Draws Pum and Bu: their skin follows the simulated stuffing, and a short velvet pile is laid over it in layers. */
class ToyArt {
  static MOST_BITS = 2400;

  static async load(engine, info) {
    const art = new ToyArt();
    await art.loadAll(engine, info);
    return art;
  }

  async loadAll(engine, info) {
    const { graphics } = engine;
    this.graphics = graphics;
    this.info = info; // mouse.json and axolotl.json
    this.stainColors = [[0, 0, 0], [0, 0, 0]];
    this.bits = []; // what flies through the air: FLYING_BIT_NUMBERS numbers each
    this.on = false; // until the simulation has given a first result
    graphics.prepareCompute('bendSkin');
    graphics.prepareCompute('lightSkin');
    const light = Engine.LIGHT_FORMATS;
    const over = { depth: 'test', keepSecond: true };
    this.surfacePipeline = graphics.pipeline('toyVertex', 'toyBodyFragment', Engine.SURFACE_FORMATS);
    this.shadowPipeline = graphics.pipeline('toyShadowVertex', null, [], { depth: 'shadow' });
    this.velvetBasePipeline = graphics.pipeline('toyVertex', 'toyFragment', light, { ...over, front: 'ccw' });
    this.velvetPipeline = graphics.pipeline('toyVertex', 'toyFragment', light, { ...over, front: 'ccw', blend: true });
    this.bitPipeline = graphics.pipeline('bitVertex', 'bitFragment', light, { ...over, blend: true });
    this.bitMemory = graphics.memory(ToyArt.MOST_BITS * FLYING_BIT_NUMBERS * 4);

    const folder = engine.assets.folder + '/toys/';
    const commands = graphics.device.createCommandEncoder();
    /** a picture file: width, height, then 4 bytes for each pixel */
    const picture = async (name, isColor, withLevels) => {
      const data = await loadFile(folder + name + '.rgba');
      const [width, height] = new Uint32Array(data, 0, 2);
      const levels = withLevels ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
      const made = graphics.picture(isColor ? 'rgba8unorm-srgb' : 'rgba8unorm', width, height, { levels });
      graphics.queue.writeTexture(
        { texture: made.texture }, data, { offset: 8, bytesPerRow: width * 4 }, [width, height]);
      if (withLevels) {
        graphics.makeLevels(commands, made);
      }
      return made;
    };
    const fibres = await picture('fibre', false, true);
    this.models = await Promise.all(['mouse', 'axolotl'].map(async (name, who) => {
      const [vertices, indices, folds, face, relief, markings] = await Promise.all([
        loadFile(folder + name + '.verts'),
        loadFile(folder + name + '.idx'),
        picture(name + '-nrm', false, false),
        picture(name + '-faceC', true, true),
        picture(name + '-faceH', false, true),
        picture(name + '-map', false, false),
      ]);
      return this.makeModel(who, vertices, indices, [fibres, folds, face, relief, markings]);
    }));
    graphics.queue.submit([commands.finish()]);
  }

  makeModel(who, vertices, indices, textures) {
    const { graphics } = this;
    const info = this.info[who];
    const count = vertices.byteLength / SKIN_POINT_BYTES;
    const face = info.face;
    const settings = new ToySettings();
    settings.faceRight.set(face.R.slice(0, 3));
    settings.faceUp.set(face.U.slice(0, 3));
    settings.faceFront.set(face.F.slice(0, 3));
    settings.faceBox.set([face.cen[0], face.cen[1], face.W, face.H]);
    settings.eyes.set([face.eyes[0][0], face.eyes[0][1], face.eyes[1][0], face.eyes[1][1]]);
    settings.mouth.set([face.mouth.m0[2][0], face.mouth.m0[2][1], 0, 0]);
    settings.coat.set([0, 0.0020, who, 10]);
    settings.state[0] = 1;
    return {
      settings,
      textures, // fibres, folds, face, relief of the face, and the markings (white tummy, seams)
      count,
      ranges: info.ranges, // which triangles are the body, the ears, the yarn: first index, count
      nodeCount: info.n,
      vertexBytes: new DataView(vertices),
      indexNumbers: new Uint32Array(indices),
      vertices: graphics.memory(vertices),
      indices: graphics.memory(indices, GPUBufferUsage.INDEX),
      light: graphics.memory(count * 8), // light on every corner, worked out each frame
      around: graphics.memory(64, GPUBufferUsage.UNIFORM), // the bounced light round the toy
      nodes: graphics.memory(info.n * 48), // how the stuffing has moved
      skin: [graphics.memory(count * 72), graphics.memory(count * 72)], // where every corner is: now, one frame ago
      data: null, // the numbers for `nodes`
      layers: 10, // of velvet: fewer when it is far away
      simple: false, // use the coarse mesh
      fine: false, // so close that the velvet needs the fine mesh too
    };
  }

  /** where both toys are this frame, how wet, and how far from the eye */
  set(states, wetness, eye, cut) {
    this.on = true;
    for (let who = 0; who < 2; who++) {
      const model = this.models[who];
      const toy = states[who];
      const friendBalls = states[1 - who].balls;
      if (toy.nodes?.length !== model.nodeCount * 12 || friendBalls?.length !== 9) {
        this.on = false;
        return;
      }
      const { settings } = model;
      const jumped = cut || !model.data || distanceBetween(settings.center, toy.center) > 0.6;
      settings.state[0] = jumped ? 1 : 0;
      model.data = toy.nodes;
      const face = toy.face;
      settings.center.set([...toy.center, 0]);
      settings.eyeState.set([face[0], face[1], face[3], face[2]]);
      settings.mouth[2] = face[4];
      settings.mouth[3] = face[5];
      settings.mood.set([face[6], face[7], face[8], face[9]]);
      friendBalls.forEach((ball, i) => settings.friendBalls.set(ball, i * 4));
      const distance = distanceBetween(eye, toy.center);
      model.layers = distance < 0.55 ? 10 : distance < 0.8 ? 8 : distance < 1.7 ? 6 : distance < 3 ? 4 : 2;
      model.simple = distance > 1.9;
      model.fine = distance < 0.6;
      settings.coat[0] = wetness[who];
      settings.coat[3] = model.layers;
      settings.cheeks.set([...toy.cheek, toy.muzzle, toy.nose]);
      settings.tongue.set([...toy.tongue, 0, 0]);
      settings.stain.set([...this.stainColors[who], toy.stain]);
    }
  }

  /** bends the skin to follow the stuffing */
  skin(now, height) {
    if (!this.on) {
      return;
    }
    for (const model of this.models) {
      this.graphics.write(model.nodes, model.data);
      model.skin.reverse();
      model.settingsStart = this.graphics.uniforms.add(model.settings.data);
      const pass = new ComputePass(this.graphics, now.commands, 'bendSkin');
      pass.setTexture(0, height);
      [model.vertices, model.nodes, model.skin[0], model.skin[1]].forEach((memory, i) => pass.setBuffer(i, memory));
      pass.setUniform(5, model.settingsStart);
      pass.run(model.count);
      pass.end();
    }
  }

  /** sun, shade and bounced light at every corner of the skin */
  light(now, textures) {
    if (!this.on) {
      return;
    }
    for (const model of this.models) {
      const pass = new ComputePass(this.graphics, now.commands, 'lightSkin');
      pass.setTextures(textures);
      pass.setUniform(4, now.frameStart);
      [model.vertices, model.skin[0], model.light, model.around].forEach((memory, i) => pass.setBuffer(i, memory));
      pass.setUniform(5, model.settingsStart);
      pass.run(model.count);
      pass.end();
    }
  }

  draw(pass, model, part, copies = 1) {
    const [first, count] = model.ranges[part];
    if (count > 0) {
      pass.drawIndexed(model.indices, 'uint32', count, { first, copies });
    }
  }

  shadow(pass, map) {
    if (!this.on) {
      return;
    }
    pass.setPipeline(this.shadowPipeline);
    for (const model of this.models) {
      pass.setVertexBuffer(0, model.skin[0]);
      this.draw(pass, model, 'bodyLo');
      this.draw(pass, model, 'earsLo');
      if (map === 0 && !model.simple) {
        this.draw(pass, model, 'yarn');
      }
    }
  }

  /** isPile: 0 the cloth itself, 1 the velvet on it */
  bind(pass, model, isPile) {
    pass.setVertexBuffer(0, model.vertices);
    pass.setVertexBuffer(1, model.skin[0]);
    pass.setVertexBuffer(2, model.light);
    pass.setVertexBytes(3, new Uint32Array([isPile]));
    pass.setVertexUniform(5, model.settingsStart);
  }

  /** the bare bodies, first of all, so that everything behind them can be skipped */
  solid(pass) {
    if (!this.on) {
      return;
    }
    pass.setPipeline(this.surfacePipeline);
    for (const model of this.models) {
      this.bind(pass, model, 0);
      const version = model.simple ? 'Lo' : '';
      this.draw(pass, model, 'body' + version);
      this.draw(pass, model, 'ears' + version);
      this.draw(pass, model, 'yarn');
    }
  }

  /**
   * The fur: first the cloth itself, then thin see-through shells one above the other, each showing only the fibres
   * that reach that high.
   */
  velvet(pass, fog, sky) {
    if (!this.on) {
      return;
    }
    for (const round of [0, 1]) {
      pass.setPipeline(round === 0 ? this.velvetBasePipeline : this.velvetPipeline);
      for (const model of this.models) {
        this.bind(pass, model, round);
        pass.setFragmentTextures([...model.textures, fog, sky]);
        pass.setFragmentUniform(5, model.settingsStart);
        pass.setFragmentBuffer(6, model.around);
        const useCoarse = round === 0 ? model.simple : !model.fine;
        const version = useCoarse ? 'Lo' : '';
        const copies = round === 0 ? 1 : model.layers;
        const drawPart = (number, name, times) => {
          pass.setFragmentBytes(7, new Uint32Array([number, round]));
          this.draw(pass, model, name, times);
        };
        drawPart(0, 'body' + version, copies);
        drawPart(1, 'ears' + version, copies);
        if (round === 0) {
          drawPart(2, 'yarn', 1);
        }
      }
    }
  }

  /** needles, sand and water in the air, drawn after the water so that splashes show in front of it */
  bitsOver(pass, fog, sky, shadow) {
    const count = Math.min(this.bits.length, ToyArt.MOST_BITS);
    if (!this.on || count === 0) {
      return;
    }
    const numbers = new Float32Array(count * FLYING_BIT_NUMBERS);
    for (let i = 0; i < count; i++) {
      numbers.set(this.bits[i], i * FLYING_BIT_NUMBERS);
    }
    this.graphics.write(this.bitMemory, numbers);
    pass.setPipeline(this.bitPipeline);
    pass.setFragmentTexture(5, fog);
    pass.setFragmentTexture(6, sky);
    pass.setVertexBuffer(0, this.bitMemory);
    pass.setVertexBuffer(1, this.models[0].around);
    pass.setVertexTexture(0, shadow);
    pass.draw(6, count);
  }
}
