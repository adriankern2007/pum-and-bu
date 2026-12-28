// Loads everything the game shows from the Assets folder: models, pictures, the ground, the plan of the world.

import Foundation
import Metal
import simd

/// one material of a model, with its levels of detail
struct Part {
  // material: which way of drawing (see `mats` in meshes.json); texture: which picture
  var material = 0, texture = 0
  var lods: [(firstIndex: Int, indexCount: Int, firstVertex: Int)] = []
}

/// one kind of thing that can stand in the world, as described in meshes.json
struct Kind {
  var name = ""
  var parts: [Part] = []
  var center = F3(), radius: Float = 0  // a ball round the whole thing, to tell quickly whether it can be seen
  var switchDistances: [Float] = []  // from which distance on the next, simpler version is drawn
  var maxDistance: Float = 0  // farther away than this it isn't drawn at all
  var solid = false  // whether toys bump into it
  var low = F3(), high = F3()  // the box round it
}

final class Assets {
  let folder: URL
  let device: MTLDevice
  // models
  var kinds: [Kind] = []
  var kindNumber: [String: Int] = [:]  // name of a kind -> its place in `kinds`
  var materialNames: [String] = []
  let vertices: MTLBuffer, indices: MTLBuffer  // the triangles of all models, one after the other
  // pictures
  var textureNames: [String] = []
  var textures: [[MTLTexture]] = []  // for each name: colour, surface direction (normals), roughness
  var groundTextures: [MTLTexture] = []  // the same three, each a stack of the 8 kinds of ground
  // the world
  let objects: MTLBuffer  // every placed thing, as `PlacedObject`
  let count: Int  // how many
  let world: [String: Any]  // world.json: trails, shoreline, grid of leaves
  let height: MTLTexture  // height of the ground
  let groundMix0: MTLTexture, groundMix1: MTLTexture  // how much of each of the 8 kinds of ground lies where
  let leaves: MTLTexture  // how dense the foliage is, in a coarse 3D grid, for the light under the trees
  let sky: MTLTexture  // the photographed sky, all round
  let creekVertices: MTLBuffer, creekIndices: MTLBuffer, creekIndexCount: Int
  let shoreline: MTLBuffer
  let land: GroundShape

  /// a number out of parsed JSON
  static func number(_ value: Any?) -> Float { (value as? NSNumber)?.floatValue ?? 0 }

  /// three numbers out of parsed JSON
  static func v3(_ value: Any?) -> F3 {
    let numbers = value as! [NSNumber]
    return F3(numbers[0].floatValue, numbers[1].floatValue, numbers[2].floatValue)
  }

  /// Lets the creek find its own level: every stretch stands at least a few centimetres over its bed, runs downhill, and reaches out until it meets the bank.
  static func level(_ data: Data, _ rows: Int, _ land: GroundShape) -> Data {
    var data = data
    data.withUnsafeMutableBytes { raw in
      let points = raw.bindMemory(to: Creek.Point.self)

      func put(_ row: Int, _ sideways: Float) -> F2 {
        let middle = points[row * 9 + 4]
        return F2(middle.x - middle.dirY * sideways, middle.y + middle.dirX * sideways)
      }
      var level = [Float](repeating: 0, count: rows)
      var sideSign: Float = 1
      // which way "positive side" points in the file
      do {
        let edge = points[0]
        let middle = points[4]
        sideSign =
          (((edge.x - middle.x) * -middle.dirY + (edge.y - middle.y) * middle.dirX) > 0) == (edge.side > 0) ? 1 : -1
      }
      // the water stands at least 7.5 cm over the lowest point of the bed
      for row in 0..<rows {
        let halfWidth = max(points[row * 9 + 8].side, 0.6)
        var lowest: Float = 1e9
        for step in -6...6 {
          let place = put(row, halfWidth * 0.85 * Float(step) / 6)
          lowest = min(lowest, land.at(place.x, place.y))
        }
        level[row] = max(points[row * 9 + 4].z, lowest + 0.075)
      }
      // water never runs uphill: walking up the creek, each row is at least as high as the one below it
      for row in stride(from: rows - 2, through: 0, by: -1) { level[row] = max(level[row], level[row + 1] + 0.0006) }
      var smoothed = level
      // smooth out the steps
      for _ in 0..<3 {
        for row in 1..<(rows - 1) { smoothed[row] = level[row] * 0.5 + (level[row - 1] + level[row + 1]) * 0.25 }
        level = smoothed
      }
      var reachLeft = [Float](repeating: 0, count: rows)
      var reachRight = reachLeft
      for row in 0..<rows {
        let halfWidth = points[row * 9 + 8].side

        /// walk sideways from the middle until the ground rises out of the water: that is the bank
        func reach(_ direction: Float) -> Float {
          var distance: Float = 0
          while distance < halfWidth * 1.5 + 0.8 {
            distance += 0.08
            let place = put(row, direction * distance)
            if distance > halfWidth * 0.3 && land.at(place.x, place.y) > level[row] + 0.035 { return distance }
          }
          return distance
        }
        reachLeft[row] = reach(-1)
        reachRight[row] = reach(1)
      }
      // no sudden narrow spots
      for _ in 0..<2 {
        let oldLeft = reachLeft
        let oldRight = reachRight
        for row in 1..<(rows - 1) {
          reachLeft[row] = max(oldLeft[row], (oldLeft[row - 1] + oldLeft[row + 1]) * 0.5)
          reachRight[row] = max(oldRight[row], (oldRight[row - 1] + oldRight[row + 1]) * 0.5)
        }
      }
      for row in 0..<rows {
        // spread the nine points of the row evenly from bank to bank
        for column in 0..<9 where column != 4 {
          let across = Float(column - 4) / 4
          let distance = across < 0 ? across * reachLeft[row] : across * reachRight[row]
          let place = put(row, distance * sideSign)
          points[row * 9 + column].x = place.x
          points[row * 9 + column].y = place.y
          points[row * 9 + column].side = distance
        }
        for column in 0..<9 {
          points[row * 9 + column].z = level[row]
          // how steeply it runs here, measured over three rows each way: makes white water
          points[row * 9 + column].fall =
            row + 3 < rows && row > 2
            ? max(0, level[row - 3] - level[row + 3])
              / max(
                0.1,
                simd_distance(
                  F2(points[(row - 3) * 9 + 4].x, points[(row - 3) * 9 + 4].y),
                  F2(points[(row + 3) * 9 + 4].x, points[(row + 3) * 9 + 4].y))) : 0
        }
      }
    }
    return data
  }

  init(_ device: MTLDevice, _ queue: MTLCommandQueue, _ folder: URL) {
    self.device = device
    self.folder = folder

    func file(_ name: String) -> Data {
      try! Data(contentsOf: folder.appendingPathComponent(name), options: .alwaysMapped)
    }

    func buffer(_ data: Data) -> MTLBuffer {
      data.withUnsafeBytes {
        device.makeBuffer(bytes: $0.baseAddress!, length: data.count, options: .storageModeShared)!
      }
    }
    // --- models
    let modelJSON = try! JSONSerialization.jsonObject(with: file("meshes.json")) as! [String: Any]
    materialNames = modelJSON["mats"] as! [String]
    textureNames = modelJSON["tex"] as! [String]
    var loadedKinds: [Kind] = []
    var numbers: [String: Int] = [:]
    for type in modelJSON["types"] as! [[String: Any]] {
      var kind = Kind()
      kind.name = type["name"] as! String
      kind.center = Assets.v3(type["c"])
      kind.radius = Assets.number(type["r"])
      kind.switchDistances = (type["dist"] as! [NSNumber]).map { $0.floatValue }
      kind.maxDistance = Assets.number(type["cull"])
      kind.solid = Assets.number(type["solid"]) > 0
      kind.low = Assets.v3(type["lo"])
      kind.high = Assets.v3(type["hi"])
      for json in type["parts"] as! [[String: Any]] {
        var part = Part()
        part.material = Int(Assets.number(json["mat"]))
        part.texture = Int(Assets.number(json["tex"]))
        for level in json["lods"] as! [[String: NSNumber]] {
          part.lods.append((level["i"]!.intValue, level["n"]!.intValue, level["v"]!.intValue))
        }
        kind.parts.append(part)
      }
      numbers[kind.name] = loadedKinds.count
      loadedKinds.append(kind)
    }
    kinds = loadedKinds
    kindNumber = numbers
    vertices = buffer(file("verts.bin"))
    indices = buffer(file("index.bin"))
    // --- the world
    let objectData = file("instances.bin")
    objects = buffer(objectData)
    count = objectData.count / 32
    let worldJSON = try! JSONSerialization.jsonObject(with: file("world.json")) as! [String: Any]
    world = worldJSON

    func picture(
      _ name: String, _ format: MTLPixelFormat, _ width: Int, _ height: Int, _ bytesPerPixel: Int,
      _ withMips: Bool = false
    ) -> MTLTexture {
      let description = MTLTextureDescriptor.texture2DDescriptor(
        pixelFormat: format, width: width, height: height, mipmapped: withMips)
      description.usage = withMips ? [.shaderRead, .renderTarget] : .shaderRead
      let texture = device.makeTexture(descriptor: description)!
      file(name).withUnsafeBytes {
        texture.replace(
          region: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0, withBytes: $0.baseAddress!,
          bytesPerRow: width * bytesPerPixel)
      }
      return texture
    }
    height = picture("height.bin", .r32Float, 2048, 2048, 4)
    groundMix0 = picture("splat0.bin", .rgba8Unorm, 2048, 2048, 4)
    groundMix1 = picture("splat1.bin", .rgba8Unorm, 2048, 2048, 4)
    sky = picture("sky.bin", .rgb9e5Float, 4096, 1024, 4, true)
    // the grid of foliage: corner x, y, z, size of a cell, then the number of cells each way
    let grid = (worldJSON["grid"] as! [NSNumber]).map { $0.intValue }
    let leavesDescription = MTLTextureDescriptor()
    leavesDescription.textureType = .type3D
    leavesDescription.pixelFormat = .r8Unorm
    leavesDescription.width = grid[4]
    leavesDescription.height = grid[5]
    leavesDescription.depth = grid[6]
    leavesDescription.usage = .shaderRead
    let leavesTexture = device.makeTexture(descriptor: leavesDescription)!
    leaves = leavesTexture
    file("leaves.bin").withUnsafeBytes {
      leavesTexture.replace(
        region: MTLRegionMake3D(0, 0, 0, grid[4], grid[5], grid[6]), mipmapLevel: 0, slice: 0,
        withBytes: $0.baseAddress!,
        bytesPerRow: grid[4], bytesPerImage: grid[4] * grid[5])
    }
    // --- the creek: rows of 9 points across, joined to triangles
    let rows = Int(Assets.number(worldJSON["creek"]))
    let shoreX = (worldJSON["shore"] as! [NSNumber]).map { $0.floatValue }
    let groundShape = GroundShape(folder, shoreX)
    creekVertices = buffer(Assets.level(file("creek.bin"), rows, groundShape))
    var cells: [UInt32] = []
    for row in 0..<(rows - 1) {
      for column in 0..<8 {
        let corner = UInt32(row * 9 + column)
        cells += [corner, corner + 1, corner + 10, corner, corner + 10, corner + 9]
      }
    }
    creekIndexCount = cells.count
    creekIndices = device.makeBuffer(bytes: cells, length: cells.count * 4)!
    let shorePoints = (worldJSON["shore"] as! [NSNumber]).map { $0.floatValue }
    shoreline = device.makeBuffer(bytes: shorePoints, length: shorePoints.count * 4)!
    land = groundShape

    /// pictures: each file holds colour, normals and roughness, already compressed
    /// where each picture starts inside a file: a short header, then size, number of mip levels and colour kind of
    /// every picture
    func parse(_ name: String) -> (Data, [(width: Int, mipCount: Int, isColor: Bool, offset: Int)]) {
      let data = file("tex/" + name + ".tex")
      var offset = 8
      var pictures: [(Int, Int, Bool, Int)] = []

      func number(_ position: Int) -> Int {
        Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: position, as: UInt32.self) })
      }
      for _ in 0..<number(4) {
        let width = number(offset)
        let mipCount = number(offset + 8)
        let isColor = number(offset + 12) == 1
        offset += 16
        pictures.append((width, mipCount, isColor, offset))
        for mip in 0..<mipCount {
          let blocks = max(1, (width >> mip) / 4)
          offset += blocks * blocks * 16
        }
      }
      return (data, pictures)
    }

    /// copy one picture, with all its smaller versions, to the graphics chip
    func upload(
      _ texture: MTLTexture, _ slice: Int, _ data: Data,
      _ picture: (width: Int, mipCount: Int, isColor: Bool, offset: Int)
    ) {
      var offset = picture.offset
      data.withUnsafeBytes { bytes in
        for mip in 0..<picture.mipCount {
          let side = max(4, picture.width >> mip)
          let blocks = side / 4
          texture.replace(
            region: MTLRegionMake2D(0, 0, side, side), mipmapLevel: mip, slice: slice,
            withBytes: bytes.baseAddress! + offset,
            bytesPerRow: blocks * 16, bytesPerImage: blocks * blocks * 16)
          offset += blocks * blocks * 16
        }
      }
    }

    func describe(_ picture: (width: Int, mipCount: Int, isColor: Bool, offset: Int), _ layers: Int)
      -> MTLTextureDescriptor
    {
      let description = MTLTextureDescriptor()
      description.textureType = layers > 1 ? .type2DArray : .type2D
      description.arrayLength = layers
      description.pixelFormat = picture.isColor ? .astc_4x4_srgb : .astc_4x4_ldr
      description.width = picture.width
      description.height = picture.width
      description.mipmapLevelCount = picture.mipCount
      description.usage = .shaderRead
      return description
    }
    var loadedTextures = [[MTLTexture]](repeating: [], count: (modelJSON["tex"] as! [String]).count)
    let lock = NSLock()
    let names = modelJSON["tex"] as! [String]
    // load on all processor cores at once; ground pictures are packed together below
    DispatchQueue.concurrentPerform(iterations: names.count) { i in
      if names[i].hasPrefix("g_") && names[i] != "g_rock" && names[i] != "g_lichen" { return }
      let (data, pictures) = parse(names[i])
      let loaded = pictures.map { picture -> MTLTexture in
        let loaded = device.makeTexture(descriptor: describe(picture, 1))!
        upload(loaded, 0, data, picture)
        return loaded
      }
      lock.lock()
      loadedTextures[i] = loaded
      lock.unlock()
    }
    textures = loadedTextures
    // the order here is the order of the channels in splat0.bin and splat1.bin
    let groundNames = ["g_litter", "mosscarpet", "g_trail", "g_mud", "g_sand", "g_shingle", "g_pebble", "g_rock"]
    let first = parse(groundNames[0]).1
    groundTextures = first.map { device.makeTexture(descriptor: describe($0, 8))! }
    let groundStacks = groundTextures
    DispatchQueue.concurrentPerform(iterations: 8) { i in
      let (data, pictures) = parse(groundNames[i])
      for layer in 0..<3 { upload(groundStacks[layer], i, data, pictures[layer]) }
    }
    // smaller, blurrier versions of the sky, for soft reflections
    let commands = queue.makeCommandBuffer()!
    let copier = commands.makeBlitCommandEncoder()!
    copier.generateMipmaps(for: sky)
    copier.endEncoding()
    commands.commit()
    commands.waitUntilCompleted()
  }

  func texture(_ name: String) -> [MTLTexture] { textures[textureNames.firstIndex(of: name)!] }
}
