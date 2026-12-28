// Draws Pum and Bu, and the small things that fly through the air (needles, sand, drops, crumbs).

import Foundation
import Metal
import simd

/// One small thing in the air, as `bitV` in 40_toys.metal reads it.
struct FlyingBit {
  var placeAndSize = F4()
  var look = F4()  // how far it has turned, kind (0 needle, 1 leaf, 2 sand, 3 drop, 4 dust, 5 mist, 6 sheet of water, 7 crumb), shade, how solid
  var flight = F4()  // which way it flies
}

/// What the shaders need to know about one toy. Same layout as `ToySettings` in 40_toys.metal.
struct ToySettings {
  var faceRight = F4(), faceUp = F4(), faceFront = F4()  // which way the face looks on the toy at rest
  var faceBox = F4()  // middle and size of the face
  var eyes = F4()  // x and y of both
  var mouth = F4()  // x and y, how open, how wide the grin
  var eyeState = F4()  // how open the eyes are, happy, wide, mode
  var mood = F4()  // glint, blush, where it looks (x, y)
  var coat = F4()  // how wet, length of the pile, which toy, number of layers
  var center = F4()
  var friendBalls: (F4, F4, F4, F4, F4, F4, F4, F4, F4) = (F4(), F4(), F4(), F4(), F4(), F4(), F4(), F4(), F4())  // throw a soft shadow on this one
  var state = F4()  // x: 1 if it was just set down somewhere else, so there is no movement to blur
  var cheeks = F4()  // how far both cheeks, the muzzle and the nose are pushed out
  var tongue = F4()
  var stain = F4()  // colour of the juice, how much
}

/// Draws Pum and Bu: their skin follows the simulated stuffing, and a short velvet pile is laid over it in layers.
final class ToyArt {
  final class ToyModel {
    var vertices, indices: MTLBuffer  // 112 bytes for each corner of the skin
    var light: MTLBuffer  // light on every corner, worked out each frame
    var around: MTLBuffer  // the bounced light round the toy
    var nodes: [MTLBuffer] = []  // how the stuffing has moved, for three frames in flight
    var skin: [MTLBuffer] = []  // where every corner of the skin is: now, and one frame ago
    var textures: [MTLTexture] = []  // fibres, folds, face, relief of the face, and Pum's colour map
    var ranges: [String: (Int, Int)] = [:]  // which triangles are the body, the ears, the yarn: first index, count
    var count = 0, nodeCount = 0
    var settings = ToySettings()
    var data: [Float] = []
    var layers = 10  // of velvet: fewer when it is far away
    var simple = false  // use the coarse mesh
    var fine = false  // so close that the velvet needs the fine mesh too

    init(_ device: MTLDevice, _ vertexData: Data, _ indexData: Data) {
      func buffer(_ data: Data) -> MTLBuffer {
        data.withUnsafeBytes { device.makeBuffer(bytes: $0.baseAddress!, length: data.count)! }
      }
      vertices = buffer(vertexData)
      indices = buffer(indexData)
      count = vertexData.count / 112
      light = device.makeBuffer(length: count * 8, options: .storageModePrivate)!
      around = device.makeBuffer(length: 64, options: .storageModePrivate)!
      for _ in 0..<2 { skin.append(device.makeBuffer(length: count * 72, options: .storageModePrivate)!) }
    }
  }
  let device: MTLDevice
  var models: [ToyModel] = []
  let skinPipeline: MTLComputePipelineState, lightPipeline: MTLComputePipelineState
  let surfacePipeline: MTLRenderPipelineState, shadowPipeline: MTLRenderPipelineState,
    velvetBasePipeline: MTLRenderPipelineState, velvetPipeline: MTLRenderPipelineState,
    bitPipeline: MTLRenderPipelineState
  // mouse.json and axolotl.json
  let info: [[String: Any]]
  var stainColors = [F3(), F3()]
  var bits: [FlyingBit] = []
  private var bitBuffers: [MTLBuffer] = []
  // false until the simulation has given a first result
  var on = false

  init(_ engine: Engine, _ info: [[String: Any]]) {
    device = engine.device
    self.info = info
    skinPipeline = try! device.makeComputePipelineState(function: engine.library.makeFunction(name: "bendSkin")!)
    lightPipeline = try! device.makeComputePipelineState(function: engine.library.makeFunction(name: "lightSkin")!)
    surfacePipeline = engine.pipeline("toyVertex", "toyBodyFragment", Engine.surfaceFormats)
    shadowPipeline = engine.pipeline("toyShadowVertex", nil, [])

    func pipeline(_ vertexName: String, _ fragmentName: String, _ blended: Bool) -> MTLRenderPipelineState {
      let description = MTLRenderPipelineDescriptor()
      description.vertexFunction = engine.library.makeFunction(name: vertexName)!
      description.fragmentFunction = engine.library.makeFunction(name: fragmentName)!
      description.colorAttachments[0].pixelFormat = .rgba16Float
      description.colorAttachments[1].pixelFormat = .rg16Float
      description.colorAttachments[1].writeMask = []
      description.depthAttachmentPixelFormat = .depth32Float
      if blended {
        let color = description.colorAttachments[0]!
        color.isBlendingEnabled = true
        color.sourceRGBBlendFactor = .sourceAlpha
        color.destinationRGBBlendFactor = .oneMinusSourceAlpha
        color.sourceAlphaBlendFactor = .zero
        color.destinationAlphaBlendFactor = .one
      }
      return try! engine.device.makeRenderPipelineState(descriptor: description)
    }
    velvetBasePipeline = pipeline("toyVertex", "toyFragment", false)
    velvetPipeline = pipeline("toyVertex", "toyFragment", true)
    bitPipeline = pipeline("bitVertex", "bitFragment", true)
    for _ in 0..<3 { bitBuffers.append(device.makeBuffer(length: 2400 * 48)!) }
    let folder = engine.assets.folder.appendingPathComponent("toys")
    let commands = engine.queue.makeCommandBuffer()!
    let copier = commands.makeBlitCommandEncoder()!

    func picture(_ name: String, _ isColor: Bool, _ withMips: Bool) -> MTLTexture {
      let data = try! Data(contentsOf: folder.appendingPathComponent(name + ".rgba"))
      return data.withUnsafeBytes { bytes in
        let width = Int(bytes.loadUnaligned(as: UInt32.self))
        let height = Int(bytes.loadUnaligned(fromByteOffset: 4, as: UInt32.self))
        let description = MTLTextureDescriptor.texture2DDescriptor(
          pixelFormat: isColor ? .rgba8Unorm_srgb : .rgba8Unorm, width: width, height: height, mipmapped: withMips)
        description.usage = [.shaderRead, .renderTarget]
        let texture = engine.device.makeTexture(descriptor: description)!
        texture.replace(
          region: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0, withBytes: bytes.baseAddress! + 8,
          bytesPerRow: width * 4)
        if withMips { copier.generateMipmaps(for: texture) }
        return texture
      }
    }
    let fibres = picture("fibre", false, true)
    for (who, name) in ["mouse", "axolotl"].enumerated() {
      func file(_ ending: String) -> Data { try! Data(contentsOf: folder.appendingPathComponent(name + ending)) }
      let model = ToyModel(device, file(".verts"), file(".idx"))
      let toyInfo = info[who]
      for (key, range) in toyInfo["ranges"] as! [String: [NSNumber]] {
        model.ranges[key] = (range[0].intValue, range[1].intValue)
      }
      model.nodeCount = (toyInfo["n"] as! NSNumber).intValue
      for _ in 0..<3 { model.nodes.append(device.makeBuffer(length: model.nodeCount * 48)!) }
      model.textures = [
        fibres, picture(name + "-nrm", false, false), picture(name + "-faceC", true, true),
        picture(name + "-faceH", false, true),
        who == 1 ? picture("axolotl-map", false, false) : fibres,
      ]
      let face = toyInfo["face"] as! [String: Any]

      func vector(_ name: String) -> F4 {
        let numbers = (face[name] as! [NSNumber]).map { $0.floatValue }
        return F4(numbers[0], numbers[1], numbers[2], 0)
      }
      let center = (face["cen"] as! [NSNumber]).map { $0.floatValue }
      let eyes = (face["eyes"] as! [[NSNumber]]).map { $0.map { $0.floatValue } }
      let mouth = ((face["mouth"] as! [String: Any])["m0"] as! [[NSNumber]])[2].map { $0.floatValue }
      model.settings.faceRight = vector("R")
      model.settings.faceUp = vector("U")
      model.settings.faceFront = vector("F")
      model.settings.faceBox = F4(
        center[0], center[1], (face["W"] as! NSNumber).floatValue, (face["H"] as! NSNumber).floatValue)
      model.settings.eyes = F4(eyes[0][0], eyes[0][1], eyes[1][0], eyes[1][1])
      model.settings.mouth = F4(mouth[0], mouth[1], 0, 0)
      model.settings.coat = F4(0, 0.0020, Float(who), 10)
      model.settings.state.x = 1
      models.append(model)
    }
    copier.endEncoding()
    commands.commit()
  }

  /// draws over the finished picture and lets it show through
  func blendedPipeline(_ engine: Engine, _ vertexName: String, _ fragmentName: String) -> MTLRenderPipelineState {
    let description = MTLRenderPipelineDescriptor()
    description.vertexFunction = engine.library.makeFunction(name: vertexName)!
    description.fragmentFunction = engine.library.makeFunction(name: fragmentName)!
    description.colorAttachments[0].pixelFormat = .rgba16Float
    description.colorAttachments[1].pixelFormat = .rg16Float
    description.colorAttachments[1].writeMask = []
    description.depthAttachmentPixelFormat = .depth32Float
    let color = description.colorAttachments[0]!
    color.isBlendingEnabled = true
    color.sourceRGBBlendFactor = .sourceAlpha
    color.destinationRGBBlendFactor = .oneMinusSourceAlpha
    color.sourceAlphaBlendFactor = .zero
    color.destinationAlphaBlendFactor = .one
    return try! engine.device.makeRenderPipelineState(descriptor: description)
  }

  /// where both toys are this frame, how wet, and how far from the eye
  func set(_ states: [ToyState], wet: [Float], eye: F3, cut: Bool) {
    on = true
    for who in 0..<2 {
      let model = models[who]
      let toy = states[who]
      let friendBalls = states[1 - who].balls
      guard toy.nodes.count == model.nodeCount * 12, friendBalls.count == 9 else {
        on = false
        return
      }
      model.settings.state.x =
        cut || model.data.isEmpty || simd_distance(model.settings.center.xyz, toy.center) > 0.6 ? 1 : 0
      model.data = toy.nodes
      let face = toy.face
      model.settings.center = F4(toy.center, 0)
      model.settings.eyeState = F4(face[0], face[1], face[3], face[2])
      model.settings.mouth.z = face[4]
      model.settings.mouth.w = face[5]
      model.settings.mood = F4(face[6], face[7], face[8], face[9])
      model.settings.friendBalls = (
        friendBalls[0], friendBalls[1], friendBalls[2], friendBalls[3], friendBalls[4], friendBalls[5], friendBalls[6],
        friendBalls[7], friendBalls[8]
      )
      let distance = simd_distance(eye, toy.center)
      model.layers = distance < 0.55 ? 10 : distance < 0.8 ? 8 : distance < 1.7 ? 6 : distance < 3 ? 4 : 2
      model.simple = distance > 1.9
      model.fine = distance < 0.6
      model.settings.coat.x = wet[who]
      model.settings.coat.w = Float(model.layers)
      model.settings.cheeks = F4(toy.cheek.x, toy.cheek.y, toy.muzzle, toy.nose)
      model.settings.tongue = F4(toy.tongue.x, toy.tongue.y, 0, 0)
      model.settings.stain = F4(stainColors[who], toy.stain)
    }
  }

  /// bend the skin to follow the stuffing
  func skin(_ commands: MTLCommandBuffer, _ slot: Int, _ height: MTLTexture, _ frameBuffer: MTLBuffer) {
    guard on else { return }
    let encoder = commands.makeComputeCommandEncoder()!
    encoder.label = "skin"
    encoder.setComputePipelineState(skinPipeline)
    encoder.setTexture(height, index: 0)
    for model in models {
      model.data.withUnsafeBytes { _ = memcpy(model.nodes[slot].contents(), $0.baseAddress!, $0.count) }
      model.skin.swapAt(0, 1)
      encoder.setBuffers(
        [model.vertices, model.nodes[slot], model.skin[0], model.skin[1]], offsets: [0, 0, 0, 0], range: 0..<4)
      encoder.setBytes(&model.settings, length: MemoryLayout<ToySettings>.stride, index: 5)
      encoder.dispatchThreads(MTLSizeMake(model.count, 1, 1), threadsPerThreadgroup: MTLSizeMake(64, 1, 1))
    }
    encoder.endEncoding()
  }

  /// sun, shade and bounced light at every corner of the skin
  func light(_ commands: MTLCommandBuffer, _ slot: Int, _ textures: [MTLTexture], _ frameBuffer: MTLBuffer) {
    guard on else { return }
    let encoder = commands.makeComputeCommandEncoder()!
    encoder.label = "toy light"
    encoder.setComputePipelineState(lightPipeline)
    encoder.setTextures(Array(textures.prefix(5)), range: 0..<5)
    encoder.setBuffer(frameBuffer, offset: 0, index: 4)
    for model in models {
      encoder.setBuffers(
        [model.vertices, model.skin[0], model.light, model.around], offsets: [0, 0, 0, 0], range: 0..<4)
      encoder.setBytes(&model.settings, length: MemoryLayout<ToySettings>.stride, index: 5)
      encoder.dispatchThreads(MTLSizeMake(model.count, 1, 1), threadsPerThreadgroup: MTLSizeMake(64, 1, 1))
    }
    encoder.endEncoding()
  }

  private func draw(_ encoder: MTLRenderCommandEncoder, _ model: ToyModel, _ part: String, _ copies: Int = 1) {
    let range = model.ranges[part]!
    if range.1 > 0 {
      encoder.drawIndexedPrimitives(
        type: .triangle, indexCount: range.1, indexType: .uint32, indexBuffer: model.indices,
        indexBufferOffset: range.0 * 4,
        instanceCount: copies)
    }
  }

  func shadow(_ encoder: MTLRenderCommandEncoder, _ slot: Int, _ map: Int) {
    guard on else { return }
    encoder.setRenderPipelineState(shadowPipeline)
    for model in models {
      encoder.setVertexBuffer(model.skin[0], offset: 0, index: 0)
      draw(encoder, model, "bodyLo")
      draw(encoder, model, "earsLo")
      if map == 0 && !model.simple { draw(encoder, model, "yarn") }
    }
  }

  /// the bare bodies, first of all, so that everything behind them can be skipped
  func solid(_ encoder: MTLRenderCommandEncoder, _ slot: Int) {
    guard on else { return }
    encoder.setRenderPipelineState(surfacePipeline)
    encoder.setCullMode(.none)
    for model in models {
      bind(encoder, model, 0)
      let version = model.simple ? "Lo" : ""
      draw(encoder, model, "body" + version)
      draw(encoder, model, "ears" + version)
      draw(encoder, model, "yarn")
    }
  }

  private func bind(_ encoder: MTLRenderCommandEncoder, _ model: ToyModel, _ isPile: UInt32) {
    var pile = isPile
    encoder.setVertexBuffers([model.vertices, model.skin[0], model.light], offsets: [0, 0, 0], range: 0..<3)
    encoder.setVertexBytes(&pile, length: 4, index: 3)
    encoder.setVertexBytes(&model.settings, length: MemoryLayout<ToySettings>.stride, index: 5)
  }

  /// The fur: first the cloth itself, then thin see-through shells one above the other, each showing only the fibres
  /// that reach that high.
  func velvet(
    _ encoder: MTLRenderCommandEncoder, _ slot: Int, _ fog: MTLTexture, _ sky: MTLTexture, _ shadow: MTLTexture,
    _ depthState: MTLDepthStencilState
  ) {
    guard on else { return }
    encoder.setDepthStencilState(depthState)
    encoder.setCullMode(.none)
    encoder.setFrontFacing(.counterClockwise)
    encoder.setFragmentTexture(fog, index: 5)
    encoder.setFragmentTexture(sky, index: 6)
    for pass in 0..<2 {
      encoder.setRenderPipelineState(pass == 0 ? velvetBasePipeline : velvetPipeline)
      for model in models {
        bind(encoder, model, UInt32(pass))
        encoder.setFragmentBytes(&model.settings, length: MemoryLayout<ToySettings>.stride, index: 5)
        encoder.setFragmentBuffer(model.around, offset: 0, index: 6)
        encoder.setFragmentTextures(model.textures, range: 0..<5)
        let version = (pass == 0 ? model.simple : !model.fine) ? "Lo" : ""
        let copies = pass == 0 ? 1 : model.layers

        func part(_ number: UInt32) {
          var settings = SIMD2<UInt32>(number, UInt32(pass))
          encoder.setFragmentBytes(&settings, length: 8, index: 7)
        }
        part(0)
        draw(encoder, model, "body" + version, copies)
        part(1)
        draw(encoder, model, "ears" + version, copies)
        if pass == 0 {
          part(2)
          draw(encoder, model, "yarn")
        }
      }
    }
  }

  /// needles, sand and water in the air, drawn after the water so that splashes show in front of it
  func bitsOver(
    _ encoder: MTLRenderCommandEncoder, _ slot: Int, _ fog: MTLTexture, _ sky: MTLTexture, _ shadow: MTLTexture,
    _ depthState: MTLDepthStencilState
  ) {
    guard on else { return }
    encoder.setDepthStencilState(depthState)
    encoder.setCullMode(.none)
    if !bits.isEmpty {
      let count = min(bits.count, 2400)
      memcpy(bitBuffers[slot].contents(), bits, count * 48)
      encoder.setRenderPipelineState(bitPipeline)
      encoder.setFragmentTexture(fog, index: 5)
      encoder.setFragmentTexture(sky, index: 6)
      encoder.setVertexBuffer(bitBuffers[slot], offset: 0, index: 0)
      encoder.setVertexBuffer(models[0].around, offset: 0, index: 1)
      encoder.setVertexTexture(shadow, index: 0)
      encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 6, instanceCount: count)
    }
  }
}
