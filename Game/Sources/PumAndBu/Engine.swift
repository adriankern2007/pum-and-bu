// The renderer. `render` turns one `Shot` (where the camera is, what the toys do) into a picture. The order of work:
//
//   1. camera, shadow maps to refresh, visible ground tiles
//   2. things that move: ripples, wakes, waves, bent plants, footprints
//   3. the graphics chip itself picks out what can be seen, and in how much detail
//   4. shadow maps
//   5. surfaces: colour, direction, roughness and movement of whatever is in front, without any light yet
//   6. light: creases, mist, sun, bounced light, reflections
//   7. the toys' fur, then the water and everything see-through
//   8. blending with earlier frames, which also enlarges the picture to full size
//   9. the lens: glow, exposure, soft background, film colours
//
// The shaders are in Assets/shaders. Names in quotes, like "cullObjects", are functions there.

import Foundation
import Metal
import simd

// Small blocks of numbers for the shaders. Their layouts must match the structs of the same name there.

/// What picking out visible things needs to know about one kind of thing.
struct KindInfo {
  var ball = F4()  // middle and radius of a ball round it
  var distances = F4()  // where the three simpler versions take over, and where it disappears
  var list = SIMD4<UInt32>()  // start of its part of the list, room in it, number of versions, 1 for trees
}

struct CullSettings {
  var planes = (F4(), F4(), F4(), F4(), F4())  // the sides of what the camera sees
  var eye = F4()
  var settings = F4()  // how many versions simpler, farthest distance, zoom
  var numbers = SIMD4<UInt32>()  // unused, 1 for the small stuff round you, 1 to blend between versions
}

/// A square of ground: its corner, side, and how often it was halved.
struct GroundTile { var x: Float, y: Float, side: Float, level: Float }

struct DrawSettings {
  var material: UInt32 = 0, flags: UInt32 = 0
  var pad = F2()
}

struct Camera { var eye = F3(0, 0, 2), target = F3(1, 0, 2), fov: Float = 52 }

/// Everything the renderer has to know about a moment in the game.
struct Shot {
  var camera = Camera()
  var focus = F3()  // what is in sharp focus
  var time: Float = 0, dt: Float = 1 / 60
  var balls: [Ball] = []  // the toys as plants and sand feel them
  var toyCenters: [F4] = [F4(), F4()]
  var toyVelocities: [F4] = [F4(0, 0, 0, -99), F4(0, 0, 0, -99)]  // w: height of the water there
  var drops: [F4] = []  // where something fell into the water: x, y, width, strength
  var cut = false  // a jump to somewhere else: forget the frames before
}

final class Engine {
  let device: MTLDevice, queue: MTLCommandQueue, assets: Assets
  var library: MTLLibrary
  var toys: ToyArt?, food: Forage?
  var width = 0, height = 0  // the size everything is drawn at…
  var outputWidth = 0, outputHeight = 0  // …and the size of the finished picture
  var quality: Float = 0.5  // the first divided by the second
  var frame = 0  // counts up
  var frameData = Frame()

  // The graphics chip works up to three frames behind, so everything it reads exists three times.
  let ring = DispatchSemaphore(value: 3)
  var frameBuffers: [MTLBuffer] = [], tileBuffers: [MTLBuffer] = [], ballBuffers: [MTLBuffer] = []

  // --- ways of drawing
  var plantPipeline: MTLRenderPipelineState!, solidPipeline: MTLRenderPipelineState!,
    landPipeline: MTLRenderPipelineState!
  var plantShadow: MTLRenderPipelineState!, solidShadow: MTLRenderPipelineState!, landShadow: MTLRenderPipelineState!
  var surfPipeline: MTLRenderPipelineState!  // the breaking waves near you
  var seaPipeline: MTLRenderPipelineState!  // the sea behind them
  var horizonPipeline: MTLRenderPipelineState!  // and out to the horizon
  var creekPipeline: MTLRenderPipelineState!, sprayPipeline: MTLRenderPipelineState!
  var lensPipeline: MTLRenderPipelineState!
  var compute: [String: MTLComputePipelineState] = [:]  // shader functions that calculate instead of draw
  // Depth is stored upside down (1 = near, 0 = endlessly far) because that keeps far things precise. So "in front" means greater.
  let depthWrite: MTLDepthStencilState, depthTestOnly: MTLDepthStencilState, shadowDepth: MTLDepthStencilState

  // --- pictures the frame is built from
  var albedo: MTLTexture!  // the plain colour of every surface
  var normals: MTLTexture!  // which way it faces, how rough it is, what sort of thing it is
  var motion: MTLTexture!  // where this spot was one frame ago
  var depth: MTLTexture!, depthBefore: MTLTexture!, depthCopy: MTLTexture?
  var lit: MTLTexture!  // the picture with light in it, before the lens
  var behindWater: MTLTexture!  // a copy without the water, to look through it
  var litBefore: MTLTexture!  // the last frame, with blurred versions, for reflections
  var creases: MTLTexture!  // how much light reaches into corners
  var history: [MTLTexture] = []  // the full-size picture that builds up over the frames: new, old
  var fullSize: MTLTexture!  // the newest of the two
  var glowDown: [MTLTexture] = [], glowUp: [MTLTexture] = []  // ever smaller versions, and back up again, for the glow
  let shadowMaps: MTLTexture
  var shadowViews: [MTLTexture] = []  // each of the four on its own
  // --- mist, light and water, each in a texture of its own
  var fog: [MTLTexture] = [], fogSum: MTLTexture!, bouncedLight: [[MTLTexture]] = [], sunVolume: MTLTexture!,
    plantBend: [MTLTexture] = [], footprints: MTLTexture!, ripples: MTLTexture!, foam: MTLTexture!,
    wakes: [MTLTexture] = [],
    creekMap: MTLTexture!
  let surfVertices: MTLBuffer, surfIndices: MTLBuffer, surfIndexCount: Int, dropBuffers: [MTLBuffer]
  // where the ripple patch lay in the last frame
  var lastWakeCorner = F2(9e5, 0)
  // the mesh of the breaking waves, and how many drops of spray fly off them
  static let surfColumns = 520, surfRows = 309, sprayDrops = 12000
  // what is where
  // --- what is where
  let kindInfos: MTLBuffer, counts: MTLBuffer, clutter: MTLBuffer
  // for the camera (0) and each shadow map (1 to 4): what can be seen, and the drawing commands made from it
  var visibleLists: [MTLBuffer] = [], drawArguments: [MTLBuffer] = []
  // the triangles of one ground tile
  let tileIndices: MTLBuffer
  // two bits of small stuff (moss, sorrel, grass, twigs) on every spot of a 170 x 170 grid that moves with you
  let clutterCount = 170 * 170 * 2
  // brightness of the picture, and the exposure that makes up for it
  let exposure: MTLBuffer
  // one entry for every kind, version and material
  var drawCalls: [(arg: Int, material: Int, texture: Int, flags: Int, small: Bool)] = []
  // four shadow maps, each covering more ground in less detail. Far ones are refreshed less often
  let shadowRadii: [Float] = [3.2, 13, 48, 190]
  var shadowCenters = [F3](repeating: F3(9e5, 0, 0), count: 4)
  var shadowAges = [99, 99, 99, 99]
  // --- the sun
  let sunDir: F3
  var sunColor = F3(15.5, 10.6, 6.1), seaLevel: Float = 0
  var gpuMs = 0.0, gpuLast = 0.0  // how long the graphics chip needs for a frame: on average, and the last one
  var lowest: [[Float]] = [], highest: [[Float]] = []
  var lastFocus = F3(), lastPushCorner = F2(), lastTime: Float = 0

  init(_ device: MTLDevice, _ folder: URL) {
    self.device = device
    queue = device.makeCommandQueue()!
    let start = CFAbsoluteTimeGetCurrent()
    assets = Assets(device, queue, folder)
    let loaded = CFAbsoluteTimeGetCurrent()
    // a low sun over the sea
    let elevation: Float = 21 * .pi / 180
    let azimuth: Float = 197 * .pi / 180
    sunDir = F3(cos(azimuth) * cos(elevation), sin(azimuth) * cos(elevation), sin(elevation))
    frameData.misc = F4(azimuth, 1.0, 0, 0)
    // all shader files are joined in the order of their names and compiled at every start
    let files = try! FileManager.default.contentsOfDirectory(
      at: folder.appendingPathComponent("shaders"), includingPropertiesForKeys: nil
    ).filter { $0.pathExtension == "metal" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    var code = ""
    for file in files {
      code += "#line 1 \"\(file.lastPathComponent)\"\n" + (try! String(contentsOf: file, encoding: .utf8)) + "\n"
    }
    let options = MTLCompileOptions()
    options.mathMode = .fast
    do { library = try device.makeLibrary(source: code, options: options) } catch {
      print(
        "\(error)".components(separatedBy: "\n").filter { $0.contains("error") || $0.contains("^") }.prefix(24).joined(
          separator: "\n"))
      exit(3)
    }

    func depthState(_ compare: MTLCompareFunction, _ writes: Bool) -> MTLDepthStencilState {
      let description = MTLDepthStencilDescriptor()
      description.depthCompareFunction = compare
      description.isDepthWriteEnabled = writes
      return device.makeDepthStencilState(descriptor: description)!
    }
    depthWrite = depthState(.greaterEqual, true)
    depthTestOnly = depthState(.greaterEqual, false)
    shadowDepth = depthState(.less, true)
    let shadowDescription = MTLTextureDescriptor()
    shadowDescription.textureType = .type2DArray
    shadowDescription.arrayLength = 4
    shadowDescription.pixelFormat = .depth32Float
    shadowDescription.width = 2048
    shadowDescription.height = 2048
    shadowDescription.usage = [.renderTarget, .shaderRead]
    shadowDescription.storageMode = .private
    shadowMaps = device.makeTexture(descriptor: shadowDescription)!
    // --- lists of what to draw, one set for your eyes and one for each shadow map
    let kindCount = assets.kinds.count
    var placed = [Int](repeating: 0, count: kindCount)
    let objects = assets.objects.contents().bindMemory(to: PlacedObject.self, capacity: assets.count)
    for number in 0..<assets.count { placed[Int(objects[number].kind)] += 1 }
    var infos: [KindInfo] = []
    var offset = 0
    var arguments: [UInt32] = []
    var fine: [UInt32] = []  // fine: far shadows of trunks use the same detail as the trunks you see, or they would fall on them
    for (number, kind) in assets.kinds.enumerated() {
      let isClutter = ["moss", "sorrel", "grass", "blade", "twig"].contains { kind.name.hasPrefix($0) }
      let room = placed[number] + (isClutter ? 9000 : 0)
      var distances = kind.switchDistances
      while distances.count < 3 { distances.append(1e9) }
      let tree = ["spruce", "hemlock", "edge", "young2", "young3"].contains { kind.name.hasPrefix($0) }
      let versions = kind.parts[0].lods.count
      infos.append(
        KindInfo(
          ball: F4(kind.center, kind.radius),
          distances: F4(distances[0], distances[1], versions > 3 ? distances[2] : 1e9, kind.maxDistance),
          list: SIMD4(UInt32(offset), UInt32(room), UInt32(versions), tree ? 1 : 0)))
      for version in 0..<4 {
        for part in 0..<3 {
          // what `drawIndexedPrimitives` needs: triangles, copies (filled in later by "writeArguments"), first
          // index, first vertex, start of the list
          if part < kind.parts.count && version < versions {
            let mesh = kind.parts[part].lods[version]
            arguments += [
              UInt32(mesh.indexCount), 0, UInt32(mesh.firstIndex), UInt32(mesh.firstVertex),
              UInt32(offset + version * room),
            ]
            let shadowMesh = tree && kind.parts[part].material < 3 ? kind.parts[part].lods[max(0, version - 1)] : mesh
            fine += [
              UInt32(shadowMesh.indexCount), 0, UInt32(shadowMesh.firstIndex), UInt32(shadowMesh.firstVertex),
              UInt32(offset + version * room),
            ]
            let material = kind.parts[part].material
            if room > 0 {
              drawCalls.append(
                (
                  (number * 4 + version) * 3 + part, material, kind.parts[part].texture,
                  (material >= 3 && material <= 10 ? 1 : 0) | (tree ? 3 : 0), kind.radius < 0.5
                ))
            }
          } else {
            arguments += [0, 0, 0, 0, 0]
            fine += [0, 0, 0, 0, 0]
          }
        }
      }
      offset += room * versions
    }
    // things with the same pipeline and picture one after the other, so there is less switching
    drawCalls.sort { ($0.material, $0.texture, $0.arg) < ($1.material, $1.texture, $1.arg) }
    kindInfos = device.makeBuffer(bytes: infos, length: infos.count * MemoryLayout<KindInfo>.stride)!
    counts = device.makeBuffer(length: kindCount * 4 * 4, options: .storageModeShared)!
    memset(counts.contents(), 0, counts.length)
    clutter = device.makeBuffer(length: clutterCount * 32, options: .storageModePrivate)!
    for view in 0..<5 {
      visibleLists.append(device.makeBuffer(length: offset * 8, options: .storageModePrivate)!)
      drawArguments.append(
        device.makeBuffer(bytes: view < 2 ? arguments : fine, length: arguments.count * 4, options: .storageModeShared)!
      )
    }
    var tileTriangles: [UInt16] = []
    for y in 0..<20 {
      for x in 0..<20 {
        let corner = UInt16(y * 21 + x)
        if (x + y) & 1 == 0 {
          tileTriangles += [corner, corner + 1, corner + 22, corner, corner + 22, corner + 21]
        } else {
          tileTriangles += [corner, corner + 1, corner + 21, corner + 1, corner + 22, corner + 21]
        }
      }
    }
    tileIndices = device.makeBuffer(bytes: tileTriangles, length: tileTriangles.count * 2)!
    exposure = device.makeBuffer(length: 16, options: .storageModeShared)!
    memset(exposure.contents(), 0, 16)
    for _ in 0..<3 {
      frameBuffers.append(device.makeBuffer(length: MemoryLayout<Frame>.stride)!)
      tileBuffers.append(device.makeBuffer(length: 6 * 3000 * 16)!)
      ballBuffers.append(device.makeBuffer(length: 64 * 32)!)
    }
    surfVertices = device.makeBuffer(length: Engine.surfColumns * Engine.surfRows * 48, options: .storageModePrivate)!
    // --- the breaking waves: a sheet of triangles
    do {
      var corners: [UInt32] = []
      corners.reserveCapacity(Engine.surfColumns * Engine.surfRows * 6)
      let columns = UInt32(Engine.surfColumns)
      for row in 0..<UInt32(Engine.surfRows - 1) {
        for column in 0..<(columns - 1) {
          let corner = row * columns + column
          corners += [corner, corner + 1, corner + columns, corner + 1, corner + columns + 1, corner + columns]
        }
      }
      surfIndexCount = corners.count
      surfIndices = device.makeBuffer(bytes: corners, length: corners.count * 4)!
    }
    dropBuffers = (0..<3).map { _ in device.makeBuffer(length: 64 * 16)! }
    makePipelines()
    makeVolumes()
    makeHeightPyramid()
    prepareWater()
    for number in 0..<4 {
      shadowViews.append(
        shadowMaps.makeTextureView(
          pixelFormat: .depth32Float, textureType: .type2D, levels: 0..<1, slices: number..<(number + 1))!)
    }
    let ready = CFAbsoluteTimeGetCurrent()
    bake()
    print(
      String(
        format: "loaded %.1fs, shaders and setup %.1fs, light under the trees %.1fs", loaded - start, ready - loaded,
        CFAbsoluteTimeGetCurrent() - ready))
  }

  /// an empty picture (or, with a depth, a 3D one)
  func texture(
    _ format: MTLPixelFormat, _ width: Int, _ height: Int, _ depth: Int = 1, mips: Int = 1,
    _ usage: MTLTextureUsage = [.shaderRead, .shaderWrite, .renderTarget]
  ) -> MTLTexture {
    let description = MTLTextureDescriptor()
    description.textureType = depth > 1 ? .type3D : .type2D
    description.pixelFormat = format
    description.width = width
    description.height = height
    description.depth = depth
    description.mipmapLevelCount = mips
    description.usage = depth > 1 ? [.shaderRead, .shaderWrite] : usage
    description.storageMode = .private
    return device.makeTexture(descriptor: description)!
  }

  /// a way of drawing: one function that places corners and one that colours pixels
  func pipeline(
    _ vertexName: String, _ fragmentName: String?, _ formats: [MTLPixelFormat], depth: Bool = true, blend: Bool = false
  )
    -> MTLRenderPipelineState
  {
    let description = MTLRenderPipelineDescriptor()
    description.vertexFunction = library.makeFunction(name: vertexName)!
    if let fragmentName { description.fragmentFunction = library.makeFunction(name: fragmentName)! }
    for (i, format) in formats.enumerated() { description.colorAttachments[i].pixelFormat = format }
    if depth { description.depthAttachmentPixelFormat = .depth32Float }
    if blend {
      let color = description.colorAttachments[0]!
      color.isBlendingEnabled = true
      color.sourceRGBBlendFactor = .sourceAlpha
      color.destinationRGBBlendFactor = .oneMinusSourceAlpha
      color.sourceAlphaBlendFactor = .zero
      color.destinationAlphaBlendFactor = .one
    }
    return try! device.makeRenderPipelineState(descriptor: description)
  }
  static let surfaceFormats: [MTLPixelFormat] = [.rgba8Unorm_srgb, .rgba16Unorm, .rg16Float],
    lightFormats: [MTLPixelFormat] = [.rgba16Float, .rg16Float]

  func makePipelines() {
    plantPipeline = pipeline("plantVertex", "plantFragment", Engine.surfaceFormats)
    solidPipeline = pipeline("plantVertex", "solidFragment", Engine.surfaceFormats)
    landPipeline = pipeline("landVertex", "landFragment", Engine.surfaceFormats)
    plantShadow = pipeline("plantShadowVertex", "plantShadowFragment", [])
    solidShadow = pipeline("plantShadowVertex", nil, [])
    landShadow = pipeline("landShadowVertex", nil, [])
    seaPipeline = pipeline("seaVertex", "seaFragment", Engine.lightFormats)
    horizonPipeline = pipeline("horizonVertex", "seaFragment", Engine.lightFormats)
    creekPipeline = pipeline("creekVertex", "creekFragment", Engine.lightFormats)
    surfPipeline = pipeline("surfVertex", "seaFragment", Engine.lightFormats)
    do {
      let description = MTLRenderPipelineDescriptor()
      description.vertexFunction = library.makeFunction(name: "sprayVertex")!
      description.fragmentFunction = library.makeFunction(name: "sprayFragment")!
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
      sprayPipeline = try! device.makeRenderPipelineState(descriptor: description)
    }
    lensPipeline = pipeline("screenVertex", "lensFragment", [.bgra8Unorm], depth: false)
    for name in [
      "cullObjects", "writeArguments", "scatterClutter", "bendPlants", "pressFootprints", "makeRipples", "shapeWaves",
      "makeFoam", "moveWakes", "shadeCreases", "sunThroughLeaves", "bounceLight",
      "lightMist", "addUpMist", "lightScene", "blendFrames", "shrink", "spreadGlow", "measureBrightness",
    ] { compute[name] = try! device.makeComputePipelineState(function: library.makeFunction(name: name)!) }
  }

  func makeVolumes() {
    let grid = (assets.world["grid"] as! [NSNumber]).map { $0.floatValue }
    frameData.lightGridOrigin = F4(grid[0], grid[1], grid[2], grid[3])
    frameData.lightGridSize = F4(grid[4], grid[5], grid[6], 0)
    for _ in 0..<2 {
      bouncedLight.append((0..<3).map { _ in texture(.rgba16Float, Int(grid[4]), Int(grid[5]), Int(grid[6])) })
      fog.append(texture(.rgba16Float, 160, 100, 72))
      plantBend.append(texture(.rgba16Float, 256, 256))
    }
    sunVolume = texture(.r16Float, Int(grid[4]), Int(grid[5]), Int(grid[6]))
    fogSum = texture(.rgba16Float, 160, 100, 72)
    footprints = texture(.r16Float, 1024, 1024)
    ripples = texture(.rgba16Float, 256, 256, mips: 9)
  }

  /// things the water needs once: the foam pattern, the patch where wakes live, and a map of where the creek stands and runs
  func prepareWater() {
    foam = texture(.rgba8Unorm, 1024, 1024, mips: 9, [.shaderRead, .shaderWrite, .renderTarget])
    for _ in 0..<2 { wakes.append(texture(.rgba16Float, 512, 512)) }
    let side = 1024
    let cell: Float = 0.5
    var pixels = [Float16](repeating: 0, count: side * side * 4)
    let creek = Creek(assets)
    for row in 0..<creek.rows {
      let middle = creek.points[row * 9 + 4]
      let halfWidth = creek.points[row * 9 + 8].side + 0.6
      let reach = Int((halfWidth / cell).rounded(.up))
      let middleColumn = Int((middle.x + 256) / cell)
      let middleRow = Int((middle.y + 256) / cell)
      for row in max(0, middleRow - reach)...min(side - 1, middleRow + reach) {
        for column in max(0, middleColumn - reach)...min(side - 1, middleColumn + reach) {
          let x = (Float(column) + 0.5) * cell - 256
          let y = (Float(row) + 0.5) * cell - 256
          let distance = (x - middle.x) * (x - middle.x) + (y - middle.y) * (y - middle.y)
          if distance > halfWidth * halfWidth { continue }
          let at = (row * side + column) * 4
          if pixels[at + 3] > 0 { continue }
          if let found = creek.nearby(x, y) {
            pixels[at] = Float16(found.z)
            pixels[at + 1] = Float16(found.flow.x)
            pixels[at + 2] = Float16(found.flow.y)
            pixels[at + 3] = 1
          }
        }
      }
    }
    let description = MTLTextureDescriptor.texture2DDescriptor(
      pixelFormat: .rgba16Float, width: side, height: side, mipmapped: false)
    description.usage = .shaderRead
    creekMap = device.makeTexture(descriptor: description)!
    creekMap.replace(
      region: MTLRegionMake2D(0, 0, side, side), mipmapLevel: 0, withBytes: pixels, bytesPerRow: side * 8)
    let commands = queue.makeCommandBuffer()!
    let encoder = commands.makeComputeCommandEncoder()!
    encoder.setComputePipelineState(compute["makeFoam"]!)
    encoder.setTexture(foam, index: 0)
    encoder.dispatchThreads(MTLSizeMake(1024, 1024, 1), threadsPerThreadgroup: MTLSizeMake(16, 16, 1))
    encoder.endEncoding()
    let copier = commands.makeBlitCommandEncoder()!
    copier.generateMipmaps(for: foam)
    copier.endEncoding()
    commands.commit()
  }

  /// lowest and highest ground in squares of 0.5 m, 1 m, 2 m …: tells quickly how high a ground tile can reach
  func makeHeightPyramid() {
    var low = assets.land.heights
    var high = assets.land.heights
    var side = 2048
    for _ in 0..<9 {
      let half = side / 2
      var nextLow = [Float](repeating: 0, count: half * half)
      var nextHigh = nextLow
      for y in 0..<half {
        for x in 0..<half {
          let at = (y * side + x) * 2
          nextLow[y * half + x] = min(min(low[at], low[at + 1]), min(low[at + side], low[at + side + 1]))
          nextHigh[y * half + x] = max(max(high[at], high[at + 1]), max(high[at + side], high[at + side + 1]))
        }
      }
      lowest.append(nextLow)
      highest.append(nextHigh)
      low = nextLow
      high = nextHigh
      side = half
    }
  }

  /// lowest and highest ground inside a square
  func heightRange(_ x: Float, _ y: Float, _ side: Float) -> (Float, Float) {
    var level = 0
    while level < 8 && 0.5 * Float(1 << level) < side * 0.6 { level += 1 }
    let squares = 1024 >> level
    let size = 0.5 * Float(1 << level)
    func index(_ value: Float) -> Int { clamp(Int(((value + 256) / size).rounded(.down)), 0, squares - 1) }
    var low: Float = 1e9
    var high: Float = -1e9
    for row in index(y - 0.5)...index(y + side + 0.5) {
      for column in index(x - 0.5)...index(x + side + 0.5) {
        low = min(low, lowest[level][row * squares + column])
        high = max(high, highest[level][row * squares + column])
      }
    }
    return (low - 0.15, high + 0.15)
  }
  // --- light under the trees, worked out once

  /// What the shaders `sunThroughLeaves` and `bounceLight` need: the grid (corner and size), the sun, and where to go on.
  struct BakeSettings {
    var origin = F4(), size = F4(), sunDir = F4(), sunColor = F4()
    var progress = SIMD4<UInt32>()
  }

  /// Fills the grid of bounced light: how much light comes from which side, every 2 m between the ground and the
  /// tree tops.
  func bake() {
    // kept on disk between starts; worked out again if the file is missing or --bake is given
    let file = assets.folder.appendingPathComponent("light.bin")
    let volumes = bouncedLight[0] + [sunVolume!]
    let columns = Int(frameData.lightGridSize.x)
    let rows = Int(frameData.lightGridSize.y)
    let layers = Int(frameData.lightGridSize.z)
    let sizes = volumes.map { $0.pixelFormat == .r16Float ? 2 : 8 }
    let total = sizes.reduce(0) { $0 + $1 * columns * rows * layers }
    let buffer = device.makeBuffer(length: total, options: .storageModeShared)!

    func copy(_ intoTextures: Bool) {
      let commands = queue.makeCommandBuffer()!
      let copier = commands.makeBlitCommandEncoder()!
      var offset = 0
      for (number, texture) in (bouncedLight[0] + [sunVolume!]).enumerated() {
        let rowBytes = sizes[number] * columns
        if intoTextures {
          copier.copy(
            from: buffer, sourceOffset: offset, sourceBytesPerRow: rowBytes, sourceBytesPerImage: rowBytes * rows,
            sourceSize: MTLSizeMake(columns, rows, layers), to: texture, destinationSlice: 0, destinationLevel: 0,
            destinationOrigin: MTLOrigin())
        } else {
          copier.copy(
            from: texture, sourceSlice: 0, sourceLevel: 0, sourceOrigin: MTLOrigin(),
            sourceSize: MTLSizeMake(columns, rows, layers),
            to: buffer, destinationOffset: offset, destinationBytesPerRow: rowBytes,
            destinationBytesPerImage: rowBytes * rows)
        }
        offset += rowBytes * rows * layers
      }
      copier.endEncoding()
      commands.commit()
      commands.waitUntilCompleted()
    }
    if options["bake"] == nil, let data = try? Data(contentsOf: file), data.count == total {
      data.withUnsafeBytes { memcpy(buffer.contents(), $0.baseAddress!, total) }
      copy(true)
      return
    }
    defer {
      copy(false)
      try? Data(bytes: buffer.contents(), count: total).write(to: file)
    }
    // first how much sun gets through the leaves to every cell
    frameData.sunDir = F4(sunDir, 0)
    frameData.sunColor = F4(sunColor, 0)
    var settings = BakeSettings(
      origin: frameData.lightGridOrigin, size: frameData.lightGridSize, sunDir: F4(sunDir, 0), sunColor: F4(sunColor, 0)
    )
    let cellsX = Int(frameData.lightGridSize.x)
    let cellsY = Int(frameData.lightGridSize.y)
    let cellsZ = Int(frameData.lightGridSize.z)
    var frameCopy = frameData
    let commands = queue.makeCommandBuffer()!
    let encoder = commands.makeComputeCommandEncoder()!
    encoder.setComputePipelineState(compute["sunThroughLeaves"]!)
    encoder.setTextures([assets.leaves, assets.height, sunVolume], range: 0..<3)
    encoder.setBytes(&settings, length: MemoryLayout<BakeSettings>.stride, index: 0)
    encoder.dispatchThreads(MTLSizeMake(cellsX, cellsY, cellsZ), threadsPerThreadgroup: MTLSizeMake(8, 8, 4))
    encoder.endEncoding()
    commands.commit()
    // then three rounds of gathering light from all around; each round adds one more bounce. In thin slices, so the
    // Mac stays responsive
    for round in 0..<3 {
      for layer in stride(from: 0, to: cellsZ, by: 8) {
        let commands = queue.makeCommandBuffer()!
        let encoder = commands.makeComputeCommandEncoder()!
        encoder.setComputePipelineState(compute["bounceLight"]!)
        encoder.setTextures(
          [assets.leaves, assets.height, sunVolume, assets.sky] + bouncedLight[round & 1]
            + bouncedLight[1 - (round & 1)], range: 0..<10)
        settings.progress.x = UInt32(layer)
        encoder.setBytes(&settings, length: MemoryLayout<BakeSettings>.stride, index: 0)
        encoder.setBytes(&frameCopy, length: MemoryLayout<Frame>.stride, index: 1)
        encoder.dispatchThreads(
          MTLSizeMake(cellsX, cellsY, min(8, cellsZ - layer)), threadsPerThreadgroup: MTLSizeMake(8, 8, 1))
        encoder.endEncoding()
        commands.commit()
        if layer + 8 >= cellsZ { commands.waitUntilCompleted() }
      }
    }
    bouncedLight.swapAt(0, 1)
  }

  /// new pictures when the window changes its size
  func resize(_ newWidth: Int, _ newHeight: Int) {
    if newWidth == outputWidth && newHeight == outputHeight { return }
    outputWidth = newWidth
    outputHeight = newHeight
    width = max(64, Int(Float(outputWidth) * quality)) & ~1
    height = max(64, Int(Float(outputHeight) * quality)) & ~1
    let target: MTLTextureUsage = [.renderTarget, .shaderRead]
    albedo = texture(.rgba8Unorm_srgb, width, height, target)
    normals = texture(.rgba16Unorm, width, height, target)
    motion = texture(.rg16Float, width, height, target)
    depth = texture(.depth32Float, width, height, target)
    depthBefore = texture(.depth32Float, width, height, target)
    lit = texture(.rgba16Float, width, height)
    behindWater = texture(.rgba16Float, width, height, target)
    litBefore = texture(.rgba16Float, width, height, mips: 7, target)
    creases = texture(.r8Unorm, width / 2, height / 2)
    history = [texture(.rgba16Float, outputWidth, outputHeight), texture(.rgba16Float, outputWidth, outputHeight)]
    fullSize = history[0]
    glowDown = []
    glowUp = []
    var glowWidth = outputWidth / 2
    var glowHeight = outputHeight / 2
    for _ in 0..<7 {
      glowDown.append(texture(.rgba16Float, max(1, glowWidth), max(1, glowHeight)))
      glowUp.append(texture(.rgba16Float, max(1, glowWidth), max(1, glowHeight)))
      glowWidth /= 2
      glowHeight /= 2
    }
    frame = 0
  }

  func texture(_ format: MTLPixelFormat, _ width: Int, _ height: Int, _ usage: MTLTextureUsage) -> MTLTexture {
    texture(format, width, height, 1, mips: 1, usage)
  }

  func texture(_ format: MTLPixelFormat, _ width: Int, _ height: Int, mips: Int, _ usage: MTLTextureUsage) -> MTLTexture
  {
    texture(format, width, height, 1, mips: mips, usage)
  }

  /// numbers between 0 and 1 that fill the range evenly, however many you take
  static func halton(_ number: Int, _ base: Int) -> Float {
    var fraction: Float = 1
    var result: Float = 0
    var number = number
    while number > 0 {
      fraction /= Float(base)
      result += fraction * Float(number % base)
      number /= base
    }
    return result
  }

  // ---- ground tiles: small near you, large far away

  /// the squares of ground to draw: starts with one that covers everything and halves it until the squares near you
  /// are small
  func visibleTiles(_ eye: F2, _ canSee: (Float, Float, Float, Float, Float) -> Bool) -> [GroundTile] {
    var tiles: [GroundTile] = []

    func visit(_ x: Float, _ y: Float, _ side: Float, _ level: Int) {
      let range = heightRange(x, y, side)
      if !canSee(x, y, side, range.0, range.1) { return }
      let dx = max(max(x - eye.x, eye.x - x - side), 0)
      let dy = max(max(y - eye.y, eye.y - y - side), 0)
      if level == 0 || (dx * dx + dy * dy).squareRoot() > 2.6 * side {
        tiles.append(GroundTile(x: x, y: y, side: side, level: Float(level)))
        return
      }
      let half = side / 2
      visit(x, y, half, level - 1)
      visit(x + half, y, half, level - 1)
      visit(x, y + half, half, level - 1)
      visit(x + half, y + half, half, level - 1)
    }
    visit(-409.6, -409.6, 819.2, 11)
    return tiles
  }

  func render(_ shot: Shot, _ output: MTLTexture, _ present: ((MTLCommandBuffer) -> Void)? = nil) {
    // wait until one of the three slots is free
    ring.wait()
    if timerBuffer != nil {
      lastCommands?.waitUntilCompleted()
      readTimers()
      timedStages = []
    }
    resize(output.width, output.height)
    let slot = frame % 3
    // nothing to build on: the first frame, or a jump
    let first = frame == 0 || shot.cut

    // --- 1. the camera
    let forward = simd_normalize(shot.camera.target - shot.camera.eye)
    let right = simd_normalize(simd_cross(forward, F3(0, 0, 1)))
    let upward = simd_cross(right, forward)
    let eye = shot.camera.eye
    let view = M4(
      F4(right.x, upward.x, -forward.x, 0), F4(right.y, upward.y, -forward.y, 0), F4(right.z, upward.z, -forward.z, 0),
      F4(-simd_dot(right, eye), -simd_dot(upward, eye), simd_dot(forward, eye), 1))
    let aspect = Float(outputWidth) / Float(outputHeight)
    // narrow windows show more height instead of cutting off the sides
    let zoomY = 1 / tan(shot.camera.fov * .pi / 360) * (aspect < 1.4 ? max(aspect / 1.4, 0.6) : 1)
    let zoomX = zoomY / aspect
    let near: Float = 0.03
    let projection = M4(F4(zoomX, 0, 0, 0), F4(0, zoomY, 0, 0), F4(0, 0, 0, -1), F4(0, 0, near, 0))
    let jitter = F2(Engine.halton(frame % 32 + 1, 2) - 0.5, Engine.halton(frame % 32 + 1, 3) - 0.5)
    var shifted = projection
    // shift the picture by a fraction of a pixel; over many frames this samples every spot in between
    shifted.columns.2.x = -jitter.x * 2 / Float(width)
    shifted.columns.2.y = jitter.y * 2 / Float(height)
    let before = frameData.viewProjSteady
    frameData.view = view
    frameData.viewProj = shifted * view
    frameData.viewProjSteady = projection * view
    frameData.prevViewProj = first ? frameData.viewProjSteady : before
    frameData.invViewProj = frameData.viewProj.inverse
    frameData.eye = F4(eye, 1)
    frameData.lens = F4(near, zoomY, 1 / zoomX, 1 / zoomY)
    frameData.jitter = F4(jitter.x, jitter.y, 0, 0)
    frameData.time = F4(shot.time, first ? shot.time : lastTime, max(shot.dt, 1e-4), Float(frame))
    lastTime = shot.time
    frameData.resolution = F4(Float(width), Float(height), 1 / Float(width), 1 / Float(height))
    frameData.sunDir = F4(sunDir, 0)
    frameData.sunColor = F4(sunColor, 0)
    frameData.fogStrength = F4(1.45, 0.9, 0, 0)
    frameData.toyPlace0 = shot.toyCenters[0]
    frameData.toyPlace1 = shot.toyCenters[1]
    frameData.toyVelocity0 = shot.toyVelocities[0]
    frameData.toyVelocity1 = shot.toyVelocities[1]
    // the ripple patch moves with the toy, in whole pixels so that the rings in it stay sharp
    let wakePixel: Float = 0.025
    let wakeCorner = F2(
      ((shot.focus.x - 6.4) / wakePixel).rounded() * wakePixel, ((shot.focus.y - 6.4) / wakePixel).rounded() * wakePixel
    )
    let wakeMove =
      first || simd_distance(wakeCorner, lastWakeCorner) > 12
      ? SIMD2<Int32>(9999, 9999)
      : SIMD2<Int32>(
        Int32(((wakeCorner.x - lastWakeCorner.x) / wakePixel).rounded()),
        Int32(((wakeCorner.y - lastWakeCorner.y) / wakePixel).rounded()))
    frameData.misc.z = wakeCorner.x
    frameData.misc.w = wakeCorner.y
    lastWakeCorner = wakeCorner
    // so does the patch of bent plants
    let pushPixel: Float = 8 / 256
    let pushCorner = F2(
      ((shot.focus.x - 4) / pushPixel).rounded() * pushPixel, ((shot.focus.y - 4) / pushPixel).rounded() * pushPixel)
    frameData.pushAreaBefore = F4(
      first ? pushCorner.x : lastPushCorner.x, first ? pushCorner.y : lastPushCorner.y, 8, 0)
    frameData.pushArea = F4(pushCorner.x, pushCorner.y, 8, 0)
    lastPushCorner = pushCorner
    let focusBefore = F4(first ? F3(9e5, 9e5, 0) : lastFocus, 0)
    frameData.focus = F4(shot.focus, 0)
    lastFocus = shot.focus

    // --- shadow maps: which ones to refresh, and what each of them covers
    let sun = sunDir
    let lightRight = simd_normalize(simd_cross(F3(0, 0, 1), sun))
    let lightUp = simd_cross(sun, lightRight)
    var fresh: [Int] = []
    let refreshEvery = [1, 2, 4, 12]
    let ahead = simd_normalize(F3(forward.x, forward.y, 0) + F3(1e-5, 0, 0))
    for map in 0..<4 {
      let middleWanted =
        map == 0 ? shot.focus : map == 1 ? shot.focus + ahead * 5 : map == 2 ? eye + ahead * 26 : eye + ahead * 60
      let radius = shadowRadii[map]
      // move it in steps of whole shadow pixels, or the edges of all shadows would crawl
      let step = 2 * radius / 2048 * 16
      shadowAges[map] += 1
      let moved = simd_distance(middleWanted, shadowCenters[map]) > radius * 0.25
      if first || moved || shadowAges[map] >= refreshEvery[map] {
        // not both big ones in the same frame
        if map >= 2 && !first && !moved && (frame + map) % 2 == 1 { continue }
        shadowAges[map] = 0
        let alongRight = (simd_dot(middleWanted, lightRight) / step).rounded() * step
        let alongUp = (simd_dot(middleWanted, lightUp) / step).rounded() * step
        let middle = lightRight * alongRight + lightUp * alongUp + sun * simd_dot(middleWanted, sun)
        shadowCenters[map] = middleWanted
        let matrix = M4(
          F4(lightRight.x / radius, lightUp.x / radius, -sun.x / 600, 0),
          F4(lightRight.y / radius, lightUp.y / radius, -sun.y / 600, 0),
          F4(lightRight.z / radius, lightUp.z / radius, -sun.z / 600, 0),
          F4(
            -simd_dot(middle, lightRight) / radius, -simd_dot(middle, lightUp) / radius,
            0.5 + simd_dot(middle, sun) / 600, 1))
        switch map {
        case 0: frameData.shadowMatrix0 = matrix
        case 1: frameData.shadowMatrix1 = matrix
        case 2: frameData.shadowMatrix2 = matrix
        default: frameData.shadowMatrix3 = matrix
        }
        fresh.append(map)
      }
    }
    frameData.shadowRadius = F4(shadowRadii[0], shadowRadii[1], shadowRadii[2], shadowRadii[3])
    frameData.lightGridSize.w = 0
    // everything the shaders need to know about this frame
    memcpy(frameBuffers[slot].contents(), &frameData, MemoryLayout<Frame>.stride)
    let frameBuffer = frameBuffers[slot]

    // --- ground tiles that can be seen: one set for the camera, one for the sea, one for each shadow map

    /// the four sides of what a camera sees, as planes
    func planes(_ matrix: M4) -> [F4] {
      let rows = matrix.transpose
      return [
        rows.columns.3 + rows.columns.0, rows.columns.3 - rows.columns.0, rows.columns.3 + rows.columns.1,
        rows.columns.3 - rows.columns.1,
      ].map { $0 / simd_length($0.xyz) }
    }
    var cameraPlanes = planes(frameData.viewProjSteady)
    cameraPlanes.append(F4(forward, -simd_dot(forward, eye)))

    /// is any part of this square in front of all planes?
    func seen(_ planes: [F4]) -> (Float, Float, Float, Float, Float) -> Bool {
      { x, y, side, low, high in
        for plane in planes {
          let corner = F3(plane.x > 0 ? x + side : x, plane.y > 0 ? y + side : y, plane.z > 0 ? high : low)
          if simd_dot(plane.xyz, corner) + plane.w < 0 { return false }
        }
        return true
      }
    }
    var tileSets: [(Int, Int)] = []
    let tilePointer = tileBuffers[slot].contents().bindMemory(to: GroundTile.self, capacity: 18000)

    func putNodes(_ tiles: [GroundTile]) {
      let start = tileSets.last.map { $0.0 + $0.1 } ?? 0
      let count = min(tiles.count, 18000 - start)
      for i in 0..<count { tilePointer[start + i] = tiles[i] }
      tileSets.append((start, count))
    }
    let eyeOnGround = F2(eye.x, eye.y)
    let cameraTiles = visibleTiles(eyeOnGround, seen(cameraPlanes))
    putNodes(cameraTiles)
    putNodes(
      cameraTiles.filter { tile in
        tile.x < -256
          || heightRange(tile.x, tile.y, tile.side).0 < 1.1
            && tile.x < assets.land.shoreX(tile.y + tile.side / 2) + 18 + tile.side * 0.5
      })
    let shadowMatrices = [
      frameData.shadowMatrix0, frameData.shadowMatrix1, frameData.shadowMatrix2, frameData.shadowMatrix3,
    ]
    for i in 0..<4 { putNodes(fresh.contains(i) ? visibleTiles(eyeOnGround, seen(planes(shadowMatrices[i]))) : []) }

    // --- the toys, for plants and sand
    var balls = shot.balls
    if balls.isEmpty { balls = [Ball(placeAndRadius: F4(0, 0, -99, 0.01), velocity: F4())] }
    memcpy(ballBuffers[slot].contents(), balls, min(64, balls.count) * 32)
    var ballCount = UInt32(min(64, balls.count))

    let commands = queue.makeCommandBuffer()!
    commands.addCompletedHandler { [weak self] finished in
      guard let self else { return }
      self.gpuLast = (finished.gpuEndTime - finished.gpuStartTime) * 1000
      self.gpuMs = self.gpuMs * 0.9 + (finished.gpuEndTime - finished.gpuStartTime) * 100
      self.ring.signal()
    }

    func timePass(_ pass: MTLRenderPassDescriptor, _ name: String) {
      if let at = startTimer(name) {
        let samples = pass.sampleBufferAttachments[0]!
        samples.sampleBuffer = timerBuffer
        samples.startOfVertexSampleIndex = at
        samples.endOfVertexSampleIndex = MTLCounterDontSample
        samples.startOfFragmentSampleIndex = MTLCounterDontSample
        samples.endOfFragmentSampleIndex = at + 1
      }
    }

    /// run one shader function that calculates
    func run(_ name: String, _ body: (MTLComputeCommandEncoder) -> Void) {
      let pass = MTLComputePassDescriptor()
      if let at = startTimer(name) {
        let samples = pass.sampleBufferAttachments[0]!
        samples.sampleBuffer = timerBuffer
        samples.startOfEncoderSampleIndex = at
        samples.endOfEncoderSampleIndex = at + 1
      }
      let encoder = commands.makeComputeCommandEncoder(descriptor: pass)!
      encoder.label = name
      encoder.setComputePipelineState(compute[name]!)
      body(encoder)
      encoder.endEncoding()
    }

    // --- 2. things that move
    run("makeRipples") {
      $0.setTexture(ripples, index: 0)
      $0.setBuffer(frameBuffer, offset: 0, index: 0)
      $0.dispatchThreads(MTLSizeMake(256, 256, 1), threadsPerThreadgroup: MTLSizeMake(16, 16, 1))
    }
    // the water round the toys, in small steps of time so that rings stay sharp
    do {
      let steps = clamp(Int((shot.dt / 0.0085).rounded(.up)), 1, 4)
      let drops = min(64, shot.drops.count)
      if drops > 0 { memcpy(dropBuffers[slot].contents(), shot.drops, drops * 16) }
      for step in 0..<steps {
        wakes.swapAt(0, 1)
        run("moveWakes") {
          $0.setTextures([wakes[1], wakes[0], assets.height, creekMap], range: 0..<4)
          $0.setBuffer(frameBuffer, offset: 0, index: 0)
          $0.setBuffer(dropBuffers[slot], offset: 0, index: 1)
          var wake = SIMD4<Int32>(step == 0 ? wakeMove.x : 0, step == 0 ? wakeMove.y : 0, Int32(step), Int32(drops))
          $0.setBytes(&wake, length: 16, index: 2)
          var length = F4(min(shot.dt, 0.034) / Float(steps), 0, 0, 0)
          $0.setBytes(&length, length: 16, index: 3)
          $0.setBuffer(assets.shoreline, offset: 0, index: 5)
          $0.dispatchThreads(MTLSizeMake(512, 512, 1), threadsPerThreadgroup: MTLSizeMake(16, 16, 1))
        }
      }
    }
    let seaOn = tileSets[1].1 > 0
    if seaOn {
      run("shapeWaves") {
        $0.setTextures([assets.height, wakes[0]], range: 0..<2)
        $0.setBuffer(frameBuffer, offset: 0, index: 0)
        $0.setBuffer(surfVertices, offset: 0, index: 1)
        $0.setBuffer(assets.shoreline, offset: 0, index: 5)
        $0.dispatchThreads(
          MTLSizeMake(Engine.surfColumns, Engine.surfRows, 1), threadsPerThreadgroup: MTLSizeMake(16, 16, 1))
      }
    }
    plantBend.swapAt(0, 1)
    if first {
      let copier = commands.makeBlitCommandEncoder()!
      for texture in plantBend {
        copier.fill(buffer: emptyBuffer, range: 0..<emptyBuffer.length, value: 0)
        copier.copy(
          from: emptyBuffer, sourceOffset: 0, sourceBytesPerRow: 256 * 8, sourceBytesPerImage: 256 * 256 * 8,
          sourceSize: MTLSizeMake(256, 256, 1), to: texture, destinationSlice: 0, destinationLevel: 0,
          destinationOrigin: MTLOrigin())
      }
      copier.endEncoding()
    }
    run("bendPlants") {
      $0.setTextures([plantBend[1], plantBend[0], assets.height], range: 0..<3)
      $0.setBuffer(frameBuffer, offset: 0, index: 0)
      $0.setBuffer(ballBuffers[slot], offset: 0, index: 1)
      $0.setBytes(&ballCount, length: 4, index: 2)
      $0.dispatchThreads(MTLSizeMake(256, 256, 1), threadsPerThreadgroup: MTLSizeMake(16, 16, 1))
    }
    run("pressFootprints") {
      $0.setTextures([footprints, assets.height, assets.groundMix1, assets.groundMix0], range: 0..<4)
      $0.setBuffer(frameBuffer, offset: 0, index: 0)
      $0.setBuffer(ballBuffers[slot], offset: 0, index: 1)
      $0.setBytes(&ballCount, length: 4, index: 2)
      var before = focusBefore
      $0.setBytes(&before, length: 16, index: 3)
      $0.dispatchThreads(MTLSizeMake(1024, 1024, 1), threadsPerThreadgroup: MTLSizeMake(16, 16, 1))
    }

    // --- small stuff on the ground round you: invented on the spot, always the same in the same place
    struct ClutterSettings {
      var eye = F4()
      var kinds = SIMD4<UInt32>(), twig = SIMD4<UInt32>(), spare = SIMD4<UInt32>()
    }

    func number(_ name: String) -> UInt32 { UInt32(assets.kindNumber[name]!) }
    var clutterSettings = ClutterSettings(
      eye: F4(eye, 0), kinds: SIMD4(number("moss0"), number("sorrel0"), number("grass0"), number("blade0")),
      twig: SIMD4(number("twig0"), 0, 0, 0))
    run("scatterClutter") {
      $0.setBuffer(clutter, offset: 0, index: 0)
      $0.setBytes(&clutterSettings, length: MemoryLayout<ClutterSettings>.stride, index: 1)
      $0.setBuffer(assets.shoreline, offset: 0, index: 2)
      $0.setTextures([assets.height, assets.groundMix0, assets.groundMix1], range: 0..<3)
      $0.dispatchThreads(MTLSizeMake(clutterCount, 1, 1), threadsPerThreadgroup: MTLSizeMake(256, 1, 1))
    }

    // --- 3. what can be seen. The chip goes through all things by itself and writes down the ones in view
    func cull(_ view: Int, _ planes: [F4], simpler: Float, reach: Float, dither: Bool) {
      var settings = CullSettings()
      settings.planes = (planes[0], planes[1], planes[2], planes[3], planes.count > 4 ? planes[4] : F4(0, 0, 0, 1))
      settings.eye = F4(eye, 0)
      settings.settings = F4(simpler, reach, zoomY < 2 ? 1 : 2 / zoomY, 0)
      // first everything placed in the world, then the small stuff
      for pass in 0..<2 {
        settings.numbers = SIMD4(0, UInt32(pass), dither ? 1 : 0, 0)
        if pass == 1 && view > 2 { continue }
        run("cullObjects") {
          $0.setBuffer(pass == 0 ? assets.objects : clutter, offset: 0, index: 0)
          $0.setBuffer(kindInfos, offset: 0, index: 1)
          $0.setBuffer(counts, offset: 0, index: 2)
          $0.setBuffer(visibleLists[view], offset: 0, index: 3)
          $0.setBytes(&settings, length: MemoryLayout<CullSettings>.stride, index: 4)
          $0.dispatchThreads(
            MTLSizeMake(pass == 0 ? assets.count : clutterCount, 1, 1), threadsPerThreadgroup: MTLSizeMake(256, 1, 1))
        }
      }
      run("writeArguments") {
        $0.setBuffer(counts, offset: 0, index: 0)
        $0.setBuffer(drawArguments[view], offset: 0, index: 1)
        $0.setBuffer(kindInfos, offset: 0, index: 2)
        $0.dispatchThreads(MTLSizeMake(assets.kinds.count * 4, 1, 1), threadsPerThreadgroup: MTLSizeMake(64, 1, 1))
      }
    }
    cull(0, cameraPlanes, simpler: 0, reach: 1e9, dither: true)
    for map in fresh {
      cull(
        map + 1, planes(shadowMatrices[map]), simpler: [0, 1, 1, 2][map], reach: [40, 60, 400, 900][map], dither: false)
    }
    toys?.skin(commands, slot, assets.height, frameBuffer)
    food?.upload(slot)

    // --- drawing helpers

    /// every tree, plant, log and stone in one of the lists
    func drawThings(_ encoder: MTLRenderCommandEncoder, _ view: Int, _ forShadow: Bool) {
      encoder.setVertexBuffer(assets.vertices, offset: 0, index: 0)
      encoder.setVertexBuffer(visibleLists[view], offset: 0, index: 1)
      encoder.setVertexBuffer(assets.objects, offset: 0, index: 2)
      encoder.setVertexBuffer(clutter, offset: 0, index: 3)
      encoder.setVertexTexture(plantBend[0], index: 0)
      encoder.setVertexTexture(plantBend[1], index: 1)
      encoder.setVertexTexture(assets.height, index: 2)
      var lastMaterial = -1
      var lastTexture = -1
      if !forShadow {
        let moss = assets.texture("mosscarpet")
        let lichen = assets.texture("g_lichen")
        encoder.setFragmentTexture(moss[0], index: 3)
        encoder.setFragmentTexture(moss[1], index: 4)
        encoder.setFragmentTexture(lichen[0], index: 5)
        encoder.setFragmentTexture(lichen[1], index: 6)
      }
      for call in drawCalls {
        let isPlant = call.material >= 3 && call.material <= 10
        if forShadow && (call.material == 9 || view >= 3 && call.small) { continue }
        if call.material != lastMaterial {
          lastMaterial = call.material
          lastTexture = -1
          encoder.setRenderPipelineState(
            forShadow ? (isPlant ? plantShadow : solidShadow) : (isPlant ? plantPipeline : solidPipeline))
        }
        if call.texture != lastTexture {
          lastTexture = call.texture
          let pictures = assets.textures[call.texture]
          if forShadow {
            if isPlant { encoder.setFragmentTexture(pictures[0], index: 0) }
          } else {
            for number in 0..<3 { encoder.setFragmentTexture(pictures[number], index: number) }
          }
        }
        var settings = DrawSettings(material: UInt32(call.material), flags: UInt32(call.flags))
        encoder.setVertexBytes(&settings, length: 16, index: 5)
        if !forShadow { encoder.setFragmentBytes(&settings, length: 16, index: 5) }
        encoder.drawIndexedPrimitives(
          type: .triangle, indexType: .uint32, indexBuffer: assets.indices, indexBufferOffset: 0,
          indirectBuffer: drawArguments[view],
          indirectBufferOffset: call.arg * 20)
      }
    }

    func tiles(_ encoder: MTLRenderCommandEncoder, _ set: Int) {
      if tileSets[set].1 > 0 {
        encoder.setVertexBuffer(tileBuffers[slot], offset: tileSets[set].0 * 16, index: 0)
        encoder.drawIndexedPrimitives(
          type: .triangle, indexCount: 2400, indexType: .uint16, indexBuffer: tileIndices, indexBufferOffset: 0,
          instanceCount: tileSets[set].1)
      }
    }

    // --- 4. shadow maps: the world as the sun sees it, only how far away everything is
    for map in fresh {
      let pass = MTLRenderPassDescriptor()
      pass.depthAttachment.texture = shadowMaps
      pass.depthAttachment.slice = map
      pass.depthAttachment.loadAction = .clear
      pass.depthAttachment.clearDepth = 1
      pass.depthAttachment.storeAction = .store
      timePass(pass, "shadow \(map)")
      let encoder = commands.makeRenderCommandEncoder(descriptor: pass)!
      encoder.label = "shadow \(map)"
      encoder.setDepthStencilState(shadowDepth)
      encoder.setVertexBuffer(frameBuffer, offset: 0, index: 4)
      var number = UInt32(map)
      encoder.setVertexBytes(&number, length: 4, index: 6)
      encoder.setCullMode(.none)
      encoder.setDepthClipMode(.clamp)
      drawThings(encoder, map + 1, true)
      encoder.setRenderPipelineState(landShadow)
      encoder.setVertexTexture(assets.height, index: 0)
      tiles(encoder, 2 + map)
      if map < 3 {
        toys?.shadow(encoder, slot, map)
        if map < 2 { food?.shadow(encoder, slot) }
      }
      encoder.endEncoding()
    }

    // --- 5. what everything is made of: colour, direction, roughness, movement. No light yet
    do {
      let pass = MTLRenderPassDescriptor()
      for (number, texture) in [albedo!, normals!, motion!].enumerated() {
        pass.colorAttachments[number].texture = texture
        pass.colorAttachments[number].loadAction = number == 2 ? .clear : .dontCare
        pass.colorAttachments[number].storeAction = .store
      }
      pass.depthAttachment.texture = depth
      pass.depthAttachment.loadAction = .clear
      pass.depthAttachment.clearDepth = 0
      pass.depthAttachment.storeAction = .store
      timePass(pass, "surfaces")
      let encoder = commands.makeRenderCommandEncoder(descriptor: pass)!
      encoder.label = "surfaces"
      encoder.setDepthStencilState(depthWrite)
      encoder.setVertexBuffer(frameBuffer, offset: 0, index: 4)
      encoder.setFragmentBuffer(frameBuffer, offset: 0, index: 4)
      toys?.solid(encoder, slot)
      food?.solid(encoder, slot)
      encoder.setCullMode(.none)
      drawThings(encoder, 0, false)
      encoder.setRenderPipelineState(landPipeline)
      encoder.setVertexTextures(
        [assets.height, assets.groundMix0, assets.groundMix1, assets.groundTextures[0], footprints], range: 0..<5)
      encoder.setFragmentTextures(
        [assets.height, assets.groundMix0, assets.groundMix1] + assets.groundTextures + [footprints], range: 0..<7)
      encoder.setFragmentBuffer(assets.shoreline, offset: 0, index: 5)
      tiles(encoder, 0)
      encoder.endEncoding()
    }

    // --- 6. light
    run("shadeCreases") {
      $0.setTextures([depth, normals, creases], range: 0..<3)
      $0.setBuffer(frameBuffer, offset: 0, index: 0)
      $0.dispatchThreads(MTLSizeMake(creases.width, creases.height, 1), threadsPerThreadgroup: MTLSizeMake(8, 8, 1))
    }
    fog.swapAt(0, 1)
    run("lightMist") {
      $0.setTextures([fog[0], fog[1], shadowMaps] + bouncedLight[0] + [sunVolume, assets.height], range: 0..<8)
      $0.setBuffer(frameBuffer, offset: 0, index: 0)
      $0.dispatchThreads(MTLSizeMake(160, 100, 72), threadsPerThreadgroup: MTLSizeMake(8, 8, 4))
    }
    run("addUpMist") {
      $0.setTextures([fog[0], fogSum], range: 0..<2)
      $0.setBuffer(frameBuffer, offset: 0, index: 0)
      $0.dispatchThreads(MTLSizeMake(160, 100, 1), threadsPerThreadgroup: MTLSizeMake(8, 8, 1))
    }
    run("lightScene") {
      $0.setTextures(
        [depth, albedo, normals, creases, shadowMaps] + bouncedLight[0] + [
          sunVolume, assets.sky, fogSum, litBefore, lit,
        ], range: 0..<13)
      $0.setBuffer(frameBuffer, offset: 0, index: 0)
      $0.dispatchThreads(MTLSizeMake(width, height, 1), threadsPerThreadgroup: MTLSizeMake(8, 8, 1))
    }
    toys?.light(commands, slot, [assets.height, shadowMaps] + bouncedLight[0], frameBuffer)

    // --- 7. the toys' fur, then water and everything else you can see through
    if let toys {
      let pass = MTLRenderPassDescriptor()
      pass.colorAttachments[0].texture = lit
      pass.colorAttachments[0].loadAction = .load
      pass.colorAttachments[0].storeAction = .store
      pass.colorAttachments[1].texture = motion
      pass.colorAttachments[1].loadAction = .load
      pass.colorAttachments[1].storeAction = .store
      pass.depthAttachment.texture = depth
      pass.depthAttachment.loadAction = .load
      pass.depthAttachment.storeAction = .store
      timePass(pass, "toys")
      let encoder = commands.makeRenderCommandEncoder(descriptor: pass)!
      encoder.label = "toys"
      encoder.setVertexBuffer(frameBuffer, offset: 0, index: 4)
      encoder.setFragmentBuffer(frameBuffer, offset: 0, index: 4)
      toys.velvet(encoder, slot, fogSum, assets.sky, shadowMaps, depthTestOnly)
      encoder.endEncoding()
    }
    do {
      let copier = commands.makeBlitCommandEncoder()!
      copier.copy(from: lit, to: behindWater)
      copier.copy(from: depth, to: depthForWater)
      copier.generateMipmaps(for: ripples)
      copier.endEncoding()
      let pass = MTLRenderPassDescriptor()
      pass.colorAttachments[0].texture = lit
      pass.colorAttachments[0].loadAction = .load
      pass.colorAttachments[0].storeAction = .store
      pass.colorAttachments[1].texture = motion
      pass.colorAttachments[1].loadAction = .load
      pass.colorAttachments[1].storeAction = .store
      pass.depthAttachment.texture = depth
      pass.depthAttachment.loadAction = .load
      pass.depthAttachment.storeAction = .store
      timePass(pass, "water")
      let encoder = commands.makeRenderCommandEncoder(descriptor: pass)!
      encoder.label = "water"
      encoder.setDepthStencilState(depthWrite)
      encoder.setVertexBuffer(frameBuffer, offset: 0, index: 4)
      encoder.setFragmentBuffer(frameBuffer, offset: 0, index: 4)
      encoder.setVertexBuffer(assets.shoreline, offset: 0, index: 5)
      encoder.setFragmentBuffer(assets.shoreline, offset: 0, index: 5)
      encoder.setVertexTexture(assets.height, index: 0)
      encoder.setVertexTexture(wakes[0], index: 1)
      encoder.setFragmentTextures(
        [depthForWater, behindWater, ripples, assets.sky] + bouncedLight[0] + [
          sunVolume, fogSum, litBefore, shadowMaps, assets.height, foam, wakes[0],
        ],
        range: 0..<14)
      if seaOn {
        encoder.setRenderPipelineState(surfPipeline)
        encoder.setVertexBuffer(surfVertices, offset: 0, index: 0)
        encoder.drawIndexedPrimitives(
          type: .triangle, indexCount: surfIndexCount, indexType: .uint32, indexBuffer: surfIndices,
          indexBufferOffset: 0)
      }
      encoder.setRenderPipelineState(seaPipeline)
      tiles(encoder, 1)
      encoder.setRenderPipelineState(horizonPipeline)
      encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 18)
      encoder.setRenderPipelineState(creekPipeline)
      encoder.setVertexBuffer(assets.creekVertices, offset: 0, index: 0)
      encoder.drawIndexedPrimitives(
        type: .triangle, indexCount: assets.creekIndexCount, indexType: .uint32, indexBuffer: assets.creekIndices,
        indexBufferOffset: 0)
      if seaOn {
        encoder.setDepthStencilState(depthTestOnly)
        encoder.setRenderPipelineState(sprayPipeline)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 6, instanceCount: Engine.sprayDrops)
      }
      toys?.bitsOver(encoder, slot, fogSum, assets.sky, shadowMaps, depthTestOnly)
      if let toyArt = toys, toyArt.on, let food {
        encoder.setVertexBuffer(toyArt.models[0].around, offset: 0, index: 1)
        encoder.setFragmentTexture(fogSum, index: 5)
        encoder.setFragmentTexture(assets.sky, index: 6)
        food.drawScent(encoder, shot.time)
      }
      encoder.endEncoding()
    }
    do {
      let copier = commands.makeBlitCommandEncoder()!
      copier.copy(
        from: lit, sourceSlice: 0, sourceLevel: 0, to: litBefore, destinationSlice: 0, destinationLevel: 0,
        sliceCount: 1,
        levelCount: 1)
      copier.generateMipmaps(for: litBefore)
      copier.endEncoding()
    }

    // --- 8. blend with the frames before and enlarge
    history.swapAt(0, 1)
    fullSize = history[0]
    run("blendFrames") {
      $0.setTextures([lit, normals, motion, depth, history[1], history[0], depthBefore], range: 0..<7)
      $0.setBuffer(frameBuffer, offset: 0, index: 0)
      $0.setBuffer(exposure, offset: 0, index: 1)
      var settings = F4(calm.x, calm.y, first ? 0 : calm.w, calm.z)
      $0.setBytes(&settings, length: 16, index: 2)
      $0.dispatchThreads(MTLSizeMake(outputWidth, outputHeight, 1), threadsPerThreadgroup: MTLSizeMake(8, 8, 1))
    }
    do {
      let copier = commands.makeBlitCommandEncoder()!
      copier.copy(from: depth, to: depthBefore)
      copier.endEncoding()
    }

    // --- 9. the lens: glow, exposure, soft background, colours
    for level in 0..<glowDown.count {
      run("shrink") {
        $0.setTexture(level == 0 ? fullSize : glowDown[level - 1], index: 0)
        $0.setTexture(glowDown[level], index: 1)
        var settings = F4(level == 0 ? 1 : 0, 0.15, 0, 0)
        $0.setBytes(&settings, length: 16, index: 0)
        $0.setBuffer(exposure, offset: 0, index: 1)
        $0.dispatchThreads(
          MTLSizeMake(glowDown[level].width, glowDown[level].height, 1), threadsPerThreadgroup: MTLSizeMake(8, 8, 1))
      }
    }
    for level in stride(from: glowDown.count - 2, through: 0, by: -1) {
      run("spreadGlow") {
        $0.setTexture(level == glowDown.count - 2 ? glowDown[level + 1] : glowUp[level + 1], index: 0)
        $0.setTexture(glowDown[level], index: 1)
        $0.setTexture(glowUp[level], index: 2)
        $0.dispatchThreads(
          MTLSizeMake(glowUp[level].width, glowUp[level].height, 1), threadsPerThreadgroup: MTLSizeMake(8, 8, 1))
      }
    }
    run("measureBrightness") {
      $0.setTexture(glowDown[6], index: 0)
      $0.setBuffer(exposure, offset: 0, index: 0)
      var settings = F4(0.22, 7.0, 1.12, first ? 1 : ease(1.4, shot.dt))
      $0.setBytes(&settings, length: 16, index: 1)
      $0.dispatchThreads(MTLSizeMake(1, 1, 1), threadsPerThreadgroup: MTLSizeMake(1, 1, 1))
    }
    do {
      let pass = MTLRenderPassDescriptor()
      pass.colorAttachments[0].texture = output
      pass.colorAttachments[0].loadAction = .dontCare
      pass.colorAttachments[0].storeAction = .store
      timePass(pass, "lens")
      let encoder = commands.makeRenderCommandEncoder(descriptor: pass)!
      encoder.label = "lens"
      encoder.setRenderPipelineState(lensPipeline)
      struct LensSettings { var resolution = F4(), look = F4(), sharpRange = F4() }
      let focusDistance = simd_dot(shot.focus - self.frameData.eye.xyz, forward)
      var settings = LensSettings(
        resolution: F4(Float(outputWidth), Float(outputHeight), 0, 0),
        look: F4(exposureBias * portrait, sharpness, 0, 0),
        sharpRange: F4(max(0.12, focusDistance - 0.35), max(focusDistance * 1.6, 1.2), depthOfField, 0))
      encoder.setFragmentBytes(&settings, length: 48, index: 0)
      encoder.setFragmentBuffer(exposure, offset: 0, index: 1)
      encoder.setFragmentBuffer(frameBuffer, offset: 0, index: 4)
      encoder.setFragmentTextures([fullSize, glowUp[0], depth, glowDown[0]], range: 0..<4)
      encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
      encoder.endEncoding()
    }
    present?(commands)
    commands.commit()
    lastCommands = commands
    frame += 1
  }
  // --- with --prof: how long each stage of a frame takes on the graphics chip
  var timedStages: [String] = [], stageTimes: [String: Double] = [:], timedFrames = 0
  lazy var timerBuffer: MTLCounterSampleBuffer? = {
    guard options["prof"] != nil,
      let counters = device.counterSets?.first(where: { $0.name == MTLCommonCounterSet.timestamp.rawValue })
    else { return nil }
    let description = MTLCounterSampleBufferDescriptor()
    description.counterSet = counters
    description.sampleCount = 160
    description.storageMode = .shared
    return try? device.makeCounterSampleBuffer(descriptor: description)
  }()

  func startTimer(_ stage: String) -> Int? {
    guard timerBuffer != nil, timedStages.count < 80 else { return nil }
    timedStages.append(stage)
    return (timedStages.count - 1) * 2
  }

  func readTimers() {
    guard let buffer = timerBuffer, !timedStages.isEmpty,
      let data = try? buffer.resolveCounterRange(0..<(timedStages.count * 2))
    else {
      return
    }
    data.withUnsafeBytes {
      let times = $0.bindMemory(to: MTLCounterResultTimestamp.self)
      for (number, stage) in timedStages.enumerated() {
        let from = times[number * 2].timestamp
        let to = times[number * 2 + 1].timestamp
        if to > from && to - from < 1_000_000_000 { stageTimes[stage, default: 0] += Double(to - from) / 1e6 }
      }
    }
    timedFrames += 1
  }
  // how strongly leaves are steadied: see `blendFrames` in 20_compute.metal
  var calm = F4(1.8, 22, 2.9, 11)
  var lastCommands: MTLCommandBuffer?
  // longer exposure for a face against the sun; a manual correction; sharpening; blur in the background
  var portrait: Float = 1, exposureBias: Float = 1, sharpness: Float = 0.6, depthOfField: Float = 0.5
  lazy var emptyBuffer = device.makeBuffer(length: 256 * 256 * 8, options: .storageModeShared)!

  var depthForWater: MTLTexture {
    if depthCopy == nil || depthCopy!.width != width || depthCopy!.height != height {
      depthCopy = texture(.depth32Float, width, height, [.renderTarget, .shaderRead])
    }
    return depthCopy!
  }
}
