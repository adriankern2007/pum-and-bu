// A thin layer over WebGPU, the browser's way to the graphics card, that works like Metal on the Mac: things are handed to
// a shader function by number ("texture 3", "buffer 0"). That keeps engine.js close to Engine.swift.
//
// shaders.json (made by tools/metal2wgsl.py from the Mac's shader files) says for every shader function which numbers it uses.

'use strict';

/** A picture on the graphics card. */
class Picture {
  static count = 0;

  constructor(texture) {
    this.id = Picture.count++;
    this.texture = texture;
    this.width = texture.width;
    this.height = texture.height;
    this.format = texture.format;
    this.levels = texture.mipLevelCount;
    this.view = texture.createView();
    this.levelViews = [];
  }

  /** only one of its smaller versions: for drawing or writing into it */
  level(number) {
    this.levelViews[number] ??= this.texture.createView({
      baseMipLevel: number, mipLevelCount: 1, dimension: this.texture.dimension === '3d' ? '3d' : '2d',
    });
    return this.levelViews[number];
  }

  destroy() {
    this.texture.destroy();
  }
}

/** Memory on the graphics card. */
class Memory {
  static count = 0;

  constructor(buffer) {
    this.id = Memory.count++;
    this.buffer = buffer;
    this.size = buffer.size;
  }
}

/** The small blocks of numbers that change with every frame and every draw call. All go into one big buffer. */
class Uniforms {
  static STEP = 256; // every block starts on a multiple of this

  constructor(device, bytes) {
    this.data = new ArrayBuffer(bytes);
    this.bytes = new Uint8Array(this.data);
    this.memory = new Memory(device.createBuffer({ size: bytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
    this.used = 0;
  }

  /** puts a block in and tells where it starts */
  add(values) {
    const start = this.used;
    this.used += Math.ceil(values.byteLength / Uniforms.STEP) * Uniforms.STEP;
    if (this.used > this.data.byteLength) {
      throw new Error('too many small blocks of numbers in one frame');
    }
    this.bytes.set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), start);
    return start;
  }

  /** copies everything to the graphics card; the next frame starts from the beginning */
  send(queue) {
    queue.writeBuffer(this.memory.buffer, 0, this.data, 0, this.used);
    this.used = 0;
  }
}

/** One shader function, with the list of what it needs. */
class ShaderFunction {
  static count = 0;

  constructor(graphics, name, description) {
    this.id = ShaderFunction.count++;
    this.name = name;
    this.workgroup = description.workgroup;
    this.bindings = [...description.bindings].sort((a, b) => a.binding - b.binding);
    this.module = graphics.device.createShaderModule({ label: name, code: description.code });
    const stage = { kernel: GPUShaderStage.COMPUTE, vertex: GPUShaderStage.VERTEX, fragment: GPUShaderStage.FRAGMENT };
    this.samplers = {};
    const entries = this.bindings.map((binding) => {
      const entry = { binding: binding.binding, visibility: stage[description.stage] };
      if (binding.sort === 'uniform') {
        entry.buffer = { type: 'uniform', hasDynamicOffset: true };
      } else if (binding.sort === 'read') {
        entry.buffer = { type: 'read-only-storage' };
      } else if (binding.sort === 'storage') {
        entry.buffer = { type: 'storage' };
      } else if (binding.sort === 'texture') {
        entry.texture = { sampleType: binding.depth ? 'depth' : 'float', viewDimension: binding.shape };
      } else if (binding.sort === 'storageTexture') {
        const access = binding.access === 'write' ? 'write-only' : 'read-write';
        entry.storageTexture = { access, format: binding.format, viewDimension: binding.shape };
      } else {
        const sampler = graphics.sampler(binding.settings);
        this.samplers[binding.binding] = sampler.sampler;
        entry.sampler = { type: sampler.type };
      }
      return entry;
    });
    this.layout = graphics.device.createBindGroupLayout({ label: name, entries });
    this.groups = new Map(); // sets of things that were handed to it before
  }
}

/** What has been handed to one stage (vertex, fragment or compute) so far, by number. */
class Slots {
  constructor() {
    this.items = [];
    this.offsets = [];
    this.changed = true;
  }

  set(number, item, offset = 0) {
    if (this.items[number] !== item) {
      this.items[number] = item;
      this.changed = true;
    }
    this.offsets[number] = offset;
  }
}

/** Something that shaders are run with: hands over pictures, memory and numbers. */
class Pass {
  constructor(graphics) {
    this.graphics = graphics;
  }

  /** the set of things a shader function needs, put together from what lies in the slots */
  group(shader, slots) {
    const missing = (binding) => new Error(`${shader.name}: nothing was handed over for ${binding.name}`);
    let key = '';
    for (const binding of shader.bindings) {
      if (binding.sort !== 'sampler') {
        const item = slots.items[binding.binding];
        const isInRing = binding.sort === 'uniform' && item === null; // see setUniform
        if (!item && !isInRing) {
          throw missing(binding);
        }
        key += (isInRing ? '' : item.id) + ',';
      }
    }
    let group = shader.groups.get(key);
    if (!group) {
      const entries = shader.bindings.map((binding) => {
        const item = slots.items[binding.binding];
        let resource;
        if (binding.sort === 'uniform') {
          // usually in the ring of numbers for this frame, but it may also have memory of its own
          const { buffer } = item ?? this.graphics.uniforms.memory;
          resource = { buffer, size: Math.ceil(binding.size / 16) * 16 };
        } else if (binding.sort === 'sampler') {
          resource = shader.samplers[binding.binding];
        } else if (binding.sort === 'texture') {
          resource = item.view;
        } else if (binding.sort === 'storageTexture') {
          resource = item.level(0);
        } else {
          resource = { buffer: item.buffer };
        }
        return { binding: binding.binding, resource };
      });
      group = this.graphics.device.createBindGroup({ label: shader.name, layout: shader.layout, entries });
      if (shader.groups.size > 400) {
        shader.groups.clear(); // pictures of an earlier window size
      }
      shader.groups.set(key, group);
    }
    return group;
  }

  /** hands a set to the graphics card, if something in it is new */
  bind(encoder, number, shader, slots) {
    if (slots.changed || slots.shader !== shader) {
      slots.group = this.group(shader, slots);
      slots.shader = shader;
      slots.changed = false;
    }
    const starts = [];
    for (const binding of shader.bindings) {
      if (binding.sort === 'uniform') {
        starts.push(slots.offsets[binding.binding] ?? 0);
      }
    }
    encoder.setBindGroup(number, slots.group, starts);
  }
}

/** Runs a shader function that calculates instead of drawing. */
class ComputePass extends Pass {
  constructor(graphics, commands, name) {
    super(graphics);
    this.shader = graphics.compute(name);
    this.encoder = commands.beginComputePass({ label: name, timestampWrites: graphics.timer?.next(name) });
    this.encoder.setPipeline(this.shader.pipeline);
    this.slots = new Slots();
  }

  setBuffer(number, memory) {
    this.slots.set(number, memory);
  }

  setTexture(number, picture) {
    this.slots.set(32 + number, picture);
  }

  setTextures(pictures) {
    pictures.forEach((picture, number) => this.setTexture(number, picture));
  }

  /** numbers that were put into `uniforms` before */
  setUniform(number, start) {
    this.slots.set(number, null, start);
  }

  setBytes(number, values) {
    this.setUniform(number, this.graphics.uniforms.add(values));
  }

  /** once for every place of a grid of this size */
  run(width, height = 1, depth = 1) {
    const shader = this.shader.shader;
    this.setUniform(120, this.graphics.uniforms.add(new Uint32Array([width, height, depth])));
    this.bind(this.encoder, 0, shader, this.slots);
    const [stepX, stepY, stepZ] = shader.workgroup;
    this.encoder.dispatchWorkgroups(Math.ceil(width / stepX), Math.ceil(height / stepY), Math.ceil(depth / stepZ));
  }

  end() {
    this.encoder.end();
  }
}

/** Draws into pictures. */
class RenderPass extends Pass {
  constructor(graphics, commands, name, description) {
    super(graphics);
    this.encoder = commands.beginRenderPass({ label: name, timestampWrites: graphics.timer?.next(name), ...description });
    this.vertex = new Slots();
    this.fragment = new Slots();
  }

  setPipeline(pipeline) {
    if (pipeline !== this.pipeline) {
      this.pipeline = pipeline;
      this.encoder.setPipeline(pipeline.pipeline);
    }
  }

  setVertexBuffer(number, memory) {
    this.vertex.set(number, memory);
  }

  setFragmentBuffer(number, memory) {
    this.fragment.set(number, memory);
  }

  setVertexTexture(number, picture) {
    this.vertex.set(32 + number, picture);
  }

  setVertexTextures(pictures) {
    pictures.forEach((picture, number) => this.setVertexTexture(number, picture));
  }

  setFragmentTexture(number, picture) {
    this.fragment.set(32 + number, picture);
  }

  setFragmentTextures(pictures) {
    pictures.forEach((picture, number) => this.setFragmentTexture(number, picture));
  }

  setVertexUniform(number, start) {
    this.vertex.set(number, null, start);
  }

  setFragmentUniform(number, start) {
    this.fragment.set(number, null, start);
  }

  setVertexBytes(number, values) {
    this.setVertexUniform(number, this.graphics.uniforms.add(values));
  }

  setFragmentBytes(number, values) {
    this.setFragmentUniform(number, this.graphics.uniforms.add(values));
  }

  prepare() {
    this.bind(this.encoder, 0, this.pipeline.vertex, this.vertex);
    if (this.pipeline.fragment) {
      this.bind(this.encoder, 1, this.pipeline.fragment, this.fragment);
    }
  }

  setIndices(memory, format) {
    if (this.indices !== memory) {
      this.indices = memory;
      this.encoder.setIndexBuffer(memory.buffer, format);
    }
  }

  draw(cornerCount, copies = 1) {
    this.prepare();
    this.encoder.draw(cornerCount, copies);
  }

  drawIndexed(memory, format, count, { first = 0, copies = 1, firstCopy = 0 } = {}) {
    this.prepare();
    this.setIndices(memory, format);
    this.encoder.drawIndexed(count, copies, first, 0, firstCopy);
  }

  /** how much to draw was worked out by the graphics card itself */
  drawIndexedIndirect(memory, format, drawArguments, start) {
    this.prepare();
    this.setIndices(memory, format);
    this.encoder.drawIndexedIndirect(drawArguments.buffer, start);
  }

  end() {
    this.encoder.end();
  }
}

/** How long each stage of a frame takes on the graphics card (only with ?prof in the address). */
class StageTimer {
  constructor(device) {
    this.device = device;
    this.set = device.createQuerySet({ type: 'timestamp', count: 256 });
    this.buffer = device.createBuffer({ size: 2048, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    this.names = [];
    this.totals = {};
    this.frames = 0;
  }

  next(name) {
    if (this.names.length >= 128) {
      return undefined;
    }
    this.names.push(name);
    const at = (this.names.length - 1) * 2;
    return { querySet: this.set, beginningOfPassWriteIndex: at, endOfPassWriteIndex: at + 1 };
  }

  finish(commands) {
    commands.resolveQuerySet(this.set, 0, this.names.length * 2, this.buffer, 0);
    const copy = this.device.createBuffer({ size: 2048, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    commands.copyBufferToBuffer(this.buffer, 0, copy, 0, 2048);
    const names = this.names;
    this.names = [];
    return async () => {
      await copy.mapAsync(GPUMapMode.READ);
      const times = new BigUint64Array(copy.getMappedRange());
      names.forEach((name, i) => {
        const took = Number(times[i * 2 + 1] - times[i * 2]) / 1e6;
        this.totals[name] = (this.totals[name] ?? 0) + (took > 0 && took < 1000 ? took : 0);
      });
      this.frames += 1;
      copy.destroy();
    };
  }
}

/** The graphics card, and everything that is made on it. */
class Graphics {
  /** finds the graphics card; throws an error with a readable message if there is none that can do it */
  static async start() {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
      throw new Error('No graphics card was found that can run the game. A newer graphics driver often helps.');
    }
    const needed = ['texture-compression-bc', 'float32-filterable', 'indirect-first-instance', 'depth-clip-control'];
    const missing = needed.filter((name) => !adapter.features.has(name));
    if (missing.length > 0) {
      throw new Error('This graphics card is too old for the game. It lacks: ' + missing.join(', '));
    }
    const wanted = options.prof !== undefined ? ['timestamp-query'] : [];
    const device = await adapter.requestDevice({
      requiredFeatures: [...needed, ...wanted.filter((name) => adapter.features.has(name))],
    });
    return new Graphics(device, adapter);
  }

  constructor(device, adapter) {
    this.device = device;
    this.adapter = adapter;
    this.queue = device.queue;
    this.uniforms = new Uniforms(device, 1 << 21);
    this.shaders = {}; // descriptions out of shaders.json
    this.functions = {};
    this.computePipelines = {};
    this.samplersMade = {};
    this.waiting = []; // pipelines that are still being compiled
    this.asked = 0; // how many so far …
    this.compiled = 0; // … and how many of them are ready
    this.timer = device.features.has('timestamp-query') ? new StageTimer(device) : null;
  }

  // ---- pictures and memory

  /** an empty picture */
  picture(format, width, height, { depth = 1, layers = 1, levels = 1, storage = false, render = true } = {}) {
    let usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;
    if (storage) {
      usage |= GPUTextureUsage.STORAGE_BINDING;
    }
    if (render && depth === 1) {
      usage |= GPUTextureUsage.RENDER_ATTACHMENT;
    }
    return new Picture(this.device.createTexture({
      format, usage, mipLevelCount: levels, dimension: depth > 1 ? '3d' : '2d',
      size: { width, height, depthOrArrayLayers: depth > 1 ? depth : layers },
    }));
  }

  /** memory, empty or filled with `content` */
  memory(content, usage = 0) {
    const size = typeof content === 'number' ? content : content.byteLength;
    const all = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | usage;
    const buffer = this.device.createBuffer({ size: Math.ceil(size / 4) * 4, usage: all });
    if (typeof content !== 'number') {
      const bytes = content.buffer ? new Uint8Array(content.buffer, content.byteOffset, size) : new Uint8Array(content);
      const whole = size & ~3;
      this.queue.writeBuffer(buffer, 0, bytes, 0, whole);
      if (whole < size) { // the last one to three bytes
        const rest = new Uint8Array(4);
        rest.set(bytes.subarray(whole));
        this.queue.writeBuffer(buffer, whole, rest);
      }
    }
    return new Memory(buffer);
  }

  write(memory, values, count = values.length) {
    this.queue.writeBuffer(memory.buffer, 0, values.buffer, values.byteOffset, count * values.BYTES_PER_ELEMENT);
  }

  /** `settings` is what stands in the brackets of a Metal sampler, for example "address::repeat,filter::linear" */
  sampler(settings) {
    if (this.samplersMade[settings]) {
      return this.samplersMade[settings];
    }
    const all = {};
    for (const part of settings.split(',')) {
      const inBrackets = part.match(/^(\w+)\((\d+)\)$/);
      const [name, value] = inBrackets ? [inBrackets[1], inBrackets[2]] : part.split('::');
      all[name] = value;
    }
    const address = (value) => (value === 'repeat' ? 'repeat' : 'clamp-to-edge');
    const filter = all.filter ?? 'nearest';
    const description = {
      addressModeU: address(all.s_address ?? all.address),
      addressModeV: address(all.t_address ?? all.address),
      addressModeW: address(all.r_address ?? all.address),
      magFilter: all.mag_filter ?? filter,
      minFilter: all.min_filter ?? filter,
      mipmapFilter: all.mip_filter ?? 'nearest',
      maxAnisotropy: Number(all.max_anisotropy ?? 1),
    };
    if (!all.mip_filter) {
      description.lodMaxClamp = 0;
    }
    let type = description.magFilter === 'linear' ? 'filtering' : 'non-filtering';
    if (all.compare_func) {
      description.compare = all.compare_func.replace('_', '-');
      type = 'comparison';
    }
    this.samplersMade[settings] = { sampler: this.device.createSampler(description), type };
    return this.samplersMade[settings];
  }

  // ---- shaders

  shaderFunction(name) {
    this.functions[name] ??= new ShaderFunction(this, name, this.shaders[name]);
    return this.functions[name];
  }

  /** gets a shader function that calculates ready */
  prepareCompute(name) {
    const shader = this.shaderFunction(name);
    const entry = { shader };
    this.computePipelines[name] = entry;
    this.whenCompiled(this.device.createComputePipelineAsync({
      label: name,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [shader.layout] }),
      compute: { module: shader.module, entryPoint: name },
    }), entry);
  }

  compute(name) {
    return this.computePipelines[name];
  }

  /**
   * A way of drawing: one function that places corners and one that colours pixels.
   * formats: of the pictures it draws into
   * blend: lets what is behind show through; keepSecond: leaves the second picture (movement) alone
   * depth: 'write' = hides what is behind it, 'test' = only checks, 'shadow' = into a shadow map, null = neither
   */
  pipeline(vertexName, fragmentName, formats, { depth = 'write', blend = false, keepSecond = false, front = 'cw' } = {}) {
    const vertex = this.shaderFunction(vertexName);
    const fragment = fragmentName ? this.shaderFunction(fragmentName) : null;
    const layouts = [vertex.layout];
    if (fragment) {
      layouts.push(fragment.layout);
    }
    const description = {
      label: `${vertexName} ${fragmentName ?? ''}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
      vertex: { module: vertex.module, entryPoint: vertexName },
      primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: front },
    };
    if (fragment) {
      const targets = formats.map((format) => ({ format }));
      if (blend) {
        targets[0].blend = {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
        };
      }
      if (keepSecond) {
        targets[1].writeMask = 0;
      }
      description.fragment = { module: fragment.module, entryPoint: fragmentName, targets };
    }
    if (depth) {
      // Depth is stored upside down (1 = near, 0 = endlessly far), so "in front" means greater. Not in shadow maps.
      description.depthStencil = {
        format: 'depth32float',
        depthWriteEnabled: depth !== 'test',
        depthCompare: depth === 'shadow' ? 'less' : 'greater-equal',
      };
      if (depth === 'shadow') {
        description.primitive.unclippedDepth = true; // things behind the sun's camera still throw shadows
      }
    }
    const result = { vertex, fragment };
    this.whenCompiled(this.device.createRenderPipelineAsync(description), result);
    return result;
  }

  /** puts the pipeline into `entry` as soon as the graphics driver has compiled it */
  whenCompiled(compiling, entry) {
    this.asked += 1;
    this.waiting.push(compiling.then((pipeline) => {
      entry.pipeline = pipeline;
      this.compiled += 1;
    }));
  }

  /** waits until everything asked for so far is compiled */
  async ready() {
    const waiting = this.waiting;
    this.waiting = [];
    await Promise.all(waiting);
  }

  // ---- smaller versions of a picture

  /** fills the smaller versions of a picture, each from the one before */
  makeLevels(commands, picture) {
    this.levelShader ??= this.device.createShaderModule({
      label: 'makeLevels',
      code: `
        @group(0) @binding(0) var larger: texture_2d<f32>;
        @group(0) @binding(1) var linear: sampler;
        @vertex fn corner(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
          return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
        }
        @fragment fn average(@builtin(position) place: vec4f) -> @location(0) vec4f {
          let size = vec2f(max(textureDimensions(larger) / 2u, vec2u(1u)));
          return textureSampleLevel(larger, linear, place.xy / size, 0.0);
        }`,
    });
    this.levelPipelines ??= {};
    this.levelPipelines[picture.format] ??= this.device.createRenderPipeline({
      layout: 'auto', vertex: { module: this.levelShader }, primitive: { topology: 'triangle-list' },
      fragment: { module: this.levelShader, targets: [{ format: picture.format }] },
    });
    const pipeline = this.levelPipelines[picture.format];
    const linear = this.sampler('filter::linear').sampler;
    picture.levelGroups ??= Array.from({ length: picture.levels - 1 }, (_, level) => this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: picture.level(level) }, { binding: 1, resource: linear }],
    }));
    for (let level = 1; level < picture.levels; level++) {
      const pass = commands.beginRenderPass({
        colorAttachments: [{ view: picture.level(level), loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, picture.levelGroups[level - 1]);
      pass.draw(3);
      pass.end();
    }
  }

  // ---- for tests

  /** the pixels of a picture (4 bytes each) */
  async readPixels(picture) {
    const rowBytes = Math.ceil(picture.width * 4 / 256) * 256;
    const buffer = this.device.createBuffer({
      size: rowBytes * picture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const commands = this.device.createCommandEncoder();
    commands.copyTextureToBuffer(
      { texture: picture.texture }, { buffer, bytesPerRow: rowBytes }, [picture.width, picture.height]);
    this.queue.submit([commands.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const all = new Uint8Array(buffer.getMappedRange());
    const pixels = new Uint8Array(picture.width * picture.height * 4);
    for (let row = 0; row < picture.height; row++) {
      pixels.set(all.subarray(row * rowBytes, row * rowBytes + picture.width * 4), row * picture.width * 4);
    }
    buffer.destroy();
    return pixels;
  }
}
