// What the toys can touch: the ground with everything solid on it (`Solids`), the waves (`Waves`) and the creek (`Creek`).

import Foundation
import Metal
import simd

/// What the toys can stand on and bump into: the land, plus the tops and undersides of logs, stones, stumps and trunks,
/// worked out from the very meshes you see, in 8 m squares, when somebody comes near.
final class Solids {
  static let cell: Float = 0.04  // one height every 4 cm
  static let side = 200  // 200 x 200 of them to a square
  static let span: Float = 8  // so a square is 8 m wide
  static let none: Float = -1e9  // "nothing here"
  // The underside of a tree: it reaches the ground, too. The toys leave these places out, because they know the exact shape
  // of every trunk (Assets/toys/trees.js); in this grid a thin dead branch would be a wall down to the ground
  static let tree: Float = -2e9

  /// One square of the world.
  final class Tile {
    var ground = [Float](repeating: 0, count: Solids.side * Solids.side)  // the land itself
    var underside = [Float](repeating: 1e9, count: Solids.side * Solids.side)  // a thing's lower side (`none` = it reaches the ground)
    var top = [Float](repeating: Solids.none, count: Solids.side * Solids.side)  // its upper side (`none` = nothing there)

    /// A log, a stone, a stump at this height. Where a tree was already, this counts instead: a toy can stand on a log
    /// that lies under a branch.
    func addThing(_ at: Int, _ surface: Float) {
      if underside[at] == Solids.tree {
        underside[at] = 1e9
        top[at] = Solids.none
      }
      top[at] = max(top[at], surface)
      underside[at] = min(underside[at], surface)
    }

    /// A tree, only where nothing else is.
    func addTree(_ at: Int, _ surface: Float) {
      let isFree = top[at] == Solids.none || underside[at] == Solids.tree
      if !isFree { return }
      top[at] = max(top[at], surface)
      underside[at] = Solids.tree
    }
  }
  let assets: Assets
  private var objectsIn: [Int: [Int32]] = [:]  // square -> the solid things that reach into it
  private var tiles: [Int: Tile] = [:]  // squares worked out so far
  private var making: Set<Int> = []  // squares being worked out in the background
  private let lock = NSLock()
  private let work = DispatchQueue(label: "ground", qos: .userInitiated)
  private let objects: UnsafePointer<PlacedObject>, indices: UnsafePointer<UInt32>, vertices: UnsafeRawPointer
  private var isTree: [Bool] = []  // for each kind

  /// one number for each square, to look it up by
  static func key(_ column: Int, _ row: Int) -> Int { (column + 4096) * 16384 + row + 4096 }

  init(_ assets: Assets) {
    self.assets = assets
    objects = UnsafePointer(assets.objects.contents().bindMemory(to: PlacedObject.self, capacity: assets.count))
    indices = UnsafePointer(assets.indices.contents().bindMemory(to: UInt32.self, capacity: assets.indices.length / 4))
    vertices = UnsafeRawPointer(assets.vertices.contents())
    isTree = assets.kinds.map { kind in ["spruce", "hemlock", "edge"].contains { kind.name.hasPrefix($0) } }
    // note down which squares every solid thing touches
    for i in 0..<assets.count {
      let object = objects[i]
      let kind = assets.kinds[Int(object.kind)]
      if !(kind.solid || isTree[Int(object.kind)]) || kind.name.hasPrefix("twig") || kind.name.hasPrefix("stack") {
        continue
      }
      let reach =
        isTree[Int(object.kind)] ? 2.4 * object.scale : (simd_length(kind.center) + kind.radius) * object.scale
      let firstX = Int(((object.x - reach) / Solids.span).rounded(.down))
      let lastX = Int(((object.x + reach) / Solids.span).rounded(.down))
      let firstY = Int(((object.y - reach) / Solids.span).rounded(.down))
      let lastY = Int(((object.y + reach) / Solids.span).rounded(.down))
      for x in firstX...lastX { for y in firstY...lastY { objectsIn[Solids.key(x, y), default: []].append(Int32(i)) } }
    }
  }
  var made = 0

  /// Works out one square: first the bare ground, then every triangle of every solid thing is laid over the grid of
  /// heights.
  func make(_ column: Int, _ row: Int) -> Tile {
    made += 1
    let tile = Tile()
    let side = Solids.side
    let cellSize = Solids.cell
    let cornerX = Float(column) * Solids.span
    let cornerY = Float(row) * Solids.span
    // the land curves gently: every other point is enough, the rest lies between
    let coarseSide = side / 2 + 1
    var coarse = [Float](repeating: 0, count: coarseSide * coarseSide)
    for y in 0..<coarseSide {
      for x in 0..<coarseSide {
        coarse[y * coarseSide + x] = assets.land.at(
          cornerX + Float(x) * 2 * cellSize, cornerY + Float(y) * 2 * cellSize)
      }
    }
    tile.ground.withUnsafeMutableBufferPointer { heights in
      for y in 0..<side {
        for x in 0..<side {
          let halfX = x / 2
          let halfY = y / 2
          let at = halfY * coarseSide + halfX
          heights[y * side + x] =
            (x & 1, y & 1) == (0, 0)
            ? coarse[at]
            : (coarse[at] + coarse[at + (x & 1)] + coarse[at + (y & 1) * coarseSide]
              + coarse[at + (x & 1) + (y & 1) * coarseSide]) * 0.25
        }
      }
    }
    for number in objectsIn[Solids.key(column, row)] ?? [] {
      let object = objects[Int(number)]
      let kind = assets.kinds[Int(object.kind)]
      let tree = isTree[Int(object.kind)]
      let turn = simd_quatf(
        ix: Float(object.rotation.x) / 32767, iy: Float(object.rotation.y) / 32767,
        iz: Float(object.rotation.z) / 32767, r: Float(object.rotation.w) / 32767)
      let rotation = simd_float3x3(turn)
      let origin = F3(object.x, object.y, object.z)
      let upright = rotation * F3(0, 0, 1)
      for part in tree ? Array(kind.parts.prefix(1)) : kind.parts {
        // the second level of detail is exact enough
        let mesh = part.lods[min(1, part.lods.count - 1)]

        /// a corner of the triangle in the world, and its height above the thing's own foot
        func corner(_ index: Int) -> (F3, Float) {
          let vertex = vertices + (mesh.firstVertex + Int(indices[index])) * 28
          let point = F3(
            vertex.load(as: Float.self), vertex.load(fromByteOffset: 4, as: Float.self),
            vertex.load(fromByteOffset: 8, as: Float.self)
          )
          var world = rotation * (point * object.scale) + origin
          if object.flags & 16 != 0 {
            // roots and stumps follow the slope: the lower the point, the more (the shader `rest` in 10_scene.metal does the same)
            let follow = tree ? min(1, max(0, (1.7 - point.z) / 1.55)) : min(1, max(0, (0.55 - point.z) / 0.35))
            world.z +=
              (assets.land.at(world.x, world.y)
                - (origin.z - ((world.x - origin.x) * upright.x + (world.y - origin.y) * upright.y)
                  / max(upright.z, 0.2)))
              * follow * follow
              * (3 - 2 * follow)
          }
          return (world, point.z * object.scale)
        }
        var index = mesh.firstIndex
        while index < mesh.firstIndex + mesh.indexCount {
          let (cornerA, heightA) = corner(index)
          let (cornerB, heightB) = corner(index + 1)
          let (cornerC, heightC) = corner(index + 2)
          index += 3
          // only the lowest 2.4 m of a tree matter
          if tree && min(heightA, heightB, heightC) > 2.4 { continue }
          let firstX = max(0, Int(((min(cornerA.x, cornerB.x, cornerC.x) - cornerX) / cellSize).rounded(.up)))
          let lastX = min(side - 1, Int(((max(cornerA.x, cornerB.x, cornerC.x) - cornerX) / cellSize).rounded(.down)))
          let firstY = max(0, Int(((min(cornerA.y, cornerB.y, cornerC.y) - cornerY) / cellSize).rounded(.up)))
          let lastY = min(side - 1, Int(((max(cornerA.y, cornerB.y, cornerC.y) - cornerY) / cellSize).rounded(.down)))
          if firstX > lastX || firstY > lastY { continue }
          // is this grid point under the triangle? then its height there counts
          let area =
            (cornerB.x - cornerA.x) * (cornerC.y - cornerA.y) - (cornerC.x - cornerA.x) * (cornerB.y - cornerA.y)
          if abs(area) < 1e-9 { continue }
          let perArea = 1 / area
          for y in firstY...lastY {
            let placeY = cornerY + Float(y) * cellSize
            for x in firstX...lastX {
              let placeX = cornerX + Float(x) * cellSize
              let alongB =
                ((placeX - cornerA.x) * (cornerC.y - cornerA.y) - (cornerC.x - cornerA.x) * (placeY - cornerA.y))
                * perArea
              let alongC =
                ((cornerB.x - cornerA.x) * (placeY - cornerA.y) - (placeX - cornerA.x) * (cornerB.y - cornerA.y))
                * perArea
              if alongB < -0.001 || alongC < -0.001 || alongB + alongC > 1.001 { continue }
              let surface = cornerA.z + alongB * (cornerB.z - cornerA.z) + alongC * (cornerC.z - cornerA.z)
              let at = y * side + x
              if tree {
                tile.addTree(at, surface)
              } else {
                tile.addThing(at, surface)
              }
            }
          }
        }
      }
      if tree {
        // inside a trunk everything is solid, so nobody can end up in there
        let trunkRadius = (radius(Int(object.kind)) * 0.93) * object.scale
        let firstX = max(0, Int((object.x - trunkRadius - cornerX) / cellSize))
        let lastX = min(side - 1, Int((object.x + trunkRadius - cornerX) / cellSize))
        let firstY = max(0, Int((object.y - trunkRadius - cornerY) / cellSize))
        let lastY = min(side - 1, Int((object.y + trunkRadius - cornerY) / cellSize))
        if firstX <= lastX && firstY <= lastY {
          for y in firstY...lastY {
            for x in firstX...lastX {
              let fromMiddleX = cornerX + Float(x) * cellSize - object.x
              let fromMiddleY = cornerY + Float(y) * cellSize - object.y
              if fromMiddleX * fromMiddleX + fromMiddleY * fromMiddleY < trunkRadius * trunkRadius {
                tile.addTree(y * side + x, object.z + 3)
              }
            }
          }
        }
      }
    }
    // things thinner than 8 mm don't count, and gaps under 7 cm are closed: no toy fits in there
    for at in 0..<(side * side) {
      if tile.top[at] < tile.ground[at] + 0.008 {
        tile.top[at] = Solids.none
      } else if tile.underside[at] != Solids.tree && tile.underside[at] < tile.ground[at] + 0.07 {
        tile.underside[at] = Solids.none
      }
    }
    return tile
  }

  /// how thick the trunk of each kind of tree is, in metres
  private func radius(_ kind: Int) -> Float {
    ["spruceA": 0.92, "spruceB": 0.58, "hemlockA": 0.44, "hemlockB": 0.25, "edgeA": 0.40, "edgeB": 0.27][
      assets.kinds[kind].name] ?? 0.3
  }

  /// the square at this place, worked out now if it wasn't ready yet
  func tile(_ column: Int, _ row: Int) -> Tile {
    let key = Solids.key(column, row)
    lock.lock()
    if let tile = tiles[key] {
      lock.unlock()
      return tile
    }
    lock.unlock()
    let tile = make(column, row)
    lock.lock()
    tiles[key] = tile
    making.remove(key)
    lock.unlock()
    return tile
  }

  /// get the squares around a place ready before anyone gets there
  func ready(_ place: F3) {
    let column = Int((place.x / Solids.span).rounded(.down))
    let row = Int((place.y / Solids.span).rounded(.down))
    lock.lock()
    defer { lock.unlock() }
    // forget squares that are far away
    if tiles.count > 60 {
      tiles = tiles.filter { kv in abs(kv.key / 16384 - 4096 - column) < 4 && abs(kv.key % 16384 - 4096 - row) < 4 }
    }
    for y in -1...1 {
      for x in -1...1 {
        let key = Solids.key(column + x, row + y)
        if tiles[key] == nil && !making.contains(key) {
          making.insert(key)
          work.async { _ = self.tile(column + x, row + y) }
        }
      }
    }
  }

  /// a small patch for the simulation: land, undersides, tops. Returns its corner.
  func patch(_ x: Float, _ y: Float, _ size: Int, _ output: UnsafeMutablePointer<Float>) -> (Float, Float) {
    let cellSize = Solids.cell
    let side = Solids.side
    let firstX = Int((x / cellSize).rounded(.down)) - size / 2
    let firstY = Int((y / cellSize).rounded(.down)) - size / 2
    let total = size * size
    var currentColumn = Int.min
    var currentRow = Int.min
    var square: Tile! = nil
    for y in 0..<size {
      let gridY = firstY + y
      let tileRow = Int((Float(gridY) / Float(side)).rounded(.down))
      let rowInTile = gridY - tileRow * side
      for x in 0..<size {
        let gridX = firstX + x
        let tileColumn = Int((Float(gridX) / Float(side)).rounded(.down))
        if tileColumn != currentColumn || tileRow != currentRow {
          square = tile(tileColumn, tileRow)
          currentColumn = tileColumn
          currentRow = tileRow
        }
        let from = rowInTile * side + gridX - tileColumn * side
        let to = y * size + x
        output[to] = square.ground[from]
        output[total + to] = square.underside[from]
        output[2 * total + to] = square.top[from]
      }
    }
    return (Float(firstX) * cellSize, Float(firstY) * cellSize)
  }

  /// highest thing at a place that lies below `z`
  func top(_ x: Float, _ y: Float, under limit: Float = 1e9) -> Float {
    let cellSize = Solids.cell
    let side = Solids.side
    let gridX = Int((x / cellSize).rounded())
    let gridY = Int((y / cellSize).rounded())
    let tileColumn = Int((Float(gridX) / Float(side)).rounded(.down))
    let tileRow = Int((Float(gridY) / Float(side)).rounded(.down))
    let square = tile(tileColumn, tileRow)
    let at = (gridY - tileRow * side) * side + gridX - tileColumn * side
    return square.top[at] > square.ground[at] && limit > square.underside[at] ? square.top[at] : square.ground[at]
  }
}

/// The same waves the picture shows, so the toys can float on them.
struct Waves {
  let land: GroundShape

  // --- noise, the same as in the shaders

  /// turns a whole number into another one that looks unrelated
  static func scramble(_ number: UInt32) -> UInt32 {
    var x = number
    x ^= x >> 16
    x = x &* 0x7feb352d
    x ^= x >> 15
    x = x &* 0x846ca68b
    x ^= x >> 16
    return x
  }

  /// a random number from 0 to 1 that belongs to a whole number
  static func random(_ number: UInt32) -> Float { Float(scramble(number) >> 8) / 16777216 }

  static func randomAt(_ x: Int32, _ y: Int32) -> Float {
    random(UInt32(bitPattern: x) &* 73856093 ^ UInt32(bitPattern: y) &* 19349663)
  }

  /// smooth random hills: a random value at every whole position, blended in between
  static func noise(_ x: Float, _ y: Float) -> Float {
    let cellX = x.rounded(.down)
    let cellY = y.rounded(.down)
    var fracX = x - cellX
    var fracY = y - cellY
    fracX = fracX * fracX * (3 - 2 * fracX)
    fracY = fracY * fracY * (3 - 2 * fracY)
    let column = Int32(cellX)
    let row = Int32(cellY)
    return mix(
      mix(randomAt(column, row), randomAt(column + 1, row), fracX),
      mix(randomAt(column, row + 1), randomAt(column + 1, row + 1), fracX), fracY)
  }
  // --- the waves themselves. The same sums are in 05_sea.metal, so that the toys float on the sea you see.
  // Each wave has a number. From the number come its size, and the moment it reaches the beach at every place along the coast.
  static let wavePeriod: Float = 7.8  // seconds between two waves
  static let waveSpeed: Float = 3.7  // how fast they travel: slower the shallower the water

  /// a random number that belongs to one wave
  static func waveRandom(_ wave: Float, _ salt: Int) -> Float { random(UInt32(bitPattern: Int32(Int(wave) + salt))) }

  /// seconds a wave needs from this distance out to the waterline, and the other way round
  static func travelTime(_ distance: Float) -> Float { waveSpeed * (max(distance + 4, 0).squareRoot() - 2) }

  static func distanceAfter(_ seconds: Float) -> Float {
    let root = seconds / waveSpeed + 2
    return seconds > 0 ? root * root - 4 : seconds * 1.08
  }

  /// when wave number `wave` reaches the shore at `y`: not quite regular, and not straight
  static func arrival(_ wave: Float, _ y: Float) -> Float {
    wavePeriod
      * (wave + 0.30 * (waveRandom(wave, 777) - 0.5) + (noise(y * 0.021 + wave * 5.1, wave * 1.7) - 0.5) * 0.34
        + (noise(y * 0.09 + wave * 2.3, wave * 4.1) - 0.5) * 0.06)
  }

  /// how big it is there
  static func big(_ wave: Float, _ y: Float) -> Float {
    (0.50 + 0.65 * waveRandom(wave, 5000)) * (0.62 + 0.76 * noise(y * 0.05 + wave * 7.3, wave * 3.1))
  }

  /// the scalloped edge of the water running up the sand
  static func lobes(_ y: Float, _ wave: Float, _ width: Float) -> Float {
    var edge: Float = -9
    let middle = (y / width).rounded(.down)
    for neighbour in -1...1 {
      let lobe = middle + Float(neighbour)
      let shift = random(UInt32(bitPattern: Int32(truncatingIfNeeded: Int(lobe) * 131 + Int(wave) * 977 + 40000)))
      let length = random(UInt32(bitPattern: Int32(truncatingIfNeeded: Int(lobe) * 57 + Int(wave) * 313 + 90000)))
      let across = (y / width - lobe - 0.2 - 0.6 * shift) * 1.25
      edge = max(edge, length - across * across)
    }
    return edge
  }

  /// Everything about one wave at one place and time.
  struct Swell {
    var arrives: Float  // when it reaches the shore
    var size: Float  // 0.5 is small, 1.2 is big
    var crest: Float  // how far out its crest is now, in metres
    var height: Float  // how high it stands now
    var fullHeight: Float  // how high it stands just before it breaks
    var sinceBreak: Float  // seconds since its lip was thrown (negative: not yet)
    var fallTime: Float  // seconds the lip needs to fall
    var breaksAt: Float  // how far out it breaks
  }

  static func swell(_ wave: Float, _ y: Float, _ time: Float) -> Swell {
    let arrives = arrival(wave, y)
    let size = big(wave, y)
    let crest = distanceAfter(arrives - time)
    let fullHeight = 0.95 * size
    let breaksAt =
      fullHeight / 0.024 + (noise(y * 0.9, wave * 5.7) - 0.5) * 1.3 + (noise(y * 3.1, wave * 2.9) - 0.5) * 0.5
    let sinceBreak = (breaksAt - crest) * waveSpeed / (2 * (breaksAt + 4).squareRoot())
    let fallTime = 0.42 * fullHeight.squareRoot()
    // it stands up as the water gets shallower, then falls apart
    let rising = mix(0.30, 1, smooth(breaksAt * 3.2, breaksAt * 1.02, crest))
    let spent = 0.10 + 0.50 * clamp(crest / breaksAt, 0, 1)
    return Swell(
      arrives: arrives, size: size, crest: crest,
      height: fullHeight * mix(rising, spent, smooth(fallTime * 0.7, fallTime + 1.1, sinceBreak))
        * smooth(-2.5, 0.8, crest), fullHeight: fullHeight, sinceBreak: sinceBreak,
      fallTime: fallTime, breaksAt: breaksAt)
  }

  /// how far up the sand the last sheets of water have run
  func swash(_ y: Float, _ time: Float) -> Float {
    var edge: Float = -9
    let newest = (time / Waves.wavePeriod).rounded(.down)
    for step in -1..<3 {
      let wave = newest - Float(step)
      let arrives = Waves.arrival(wave, y)
      let phase = (time - arrives) / (Waves.wavePeriod * 1.35)
      if phase < 0 || phase > 1 { continue }
      let size = Waves.big(wave, y)
      // runs up fast, slows, and slides back more slowly
      let runUp = phase < 0.34 ? 1 - (1 - phase / 0.34) * (1 - phase / 0.34) : 1 - pow((phase - 0.34) / 0.66, 1.7)
      let soft = smooth(0, 0.25, phase)
      edge = max(
        edge,
        -1 + (3.6 + 6.4 * size) * runUp + soft
          * (Waves.lobes(y, wave, 2.9) * 1.25 + Waves.lobes(y + 7, wave + 3, 0.93) * 0.34 - 0.55))
    }
    return edge
  }

  /// height of the sea, and how fast its broken water is rushing in, a way out from the shore
  func height(_ distance: Float, _ y: Float, _ time: Float) -> (water: Float, rush: Float) {
    let newest = ((time + Waves.travelTime(max(distance, 0))) / Waves.wavePeriod).rounded(.down)
    var water: Float = 0
    var rush: Float = 0
    for step in -2..<3 {
      let wave = Waves.swell(newest - Float(step), y, time)
      // metres in front of (negative) or behind this wave's crest
      let ahead = distance - wave.crest
      if ahead < -9 || ahead > 34 || wave.height < 0.002 { continue }
      let broken = smooth(wave.fallTime * 0.6, wave.fallTime + 0.5, wave.sinceBreak)
      // the front gets steeper until it breaks; the back is long and gentle
      let frontLength = mix(
        mix(5.5, wave.fullHeight + 0.25, smooth(-16, 0, wave.breaksAt - wave.crest)), 1.25 * wave.height + 0.12, broken)
      let backLength = mix(2 + 3 * wave.fullHeight, 3.2 + 1.2 * wave.fullHeight, broken)
      var shape: Float
      if ahead < 0 {
        let rise = clamp(1 + ahead / frontLength, 0, 1)
        shape = rise * rise * (3 - 2 * rise)
      } else {
        let fall = ahead / backLength
        shape = exp(-fall * fall / (fall + 0.30))
      }
      water += wave.height * shape
      let speed = 2 * (max(wave.crest, 0) + 4).squareRoot() / Waves.waveSpeed
      rush = max(
        rush,
        speed * (ahead < 0 ? shape : exp(-ahead / 1.4)) * smooth(wave.fallTime * 0.5, wave.fallTime, wave.sinceBreak)
          * smooth(-2, 0.3, wave.crest))
    }
    return (water, rush)
  }

  /// how loudly the breakers are falling, straight out from here
  func crash(_ y: Float, _ time: Float) -> Float {
    let newest = (time / Waves.wavePeriod).rounded(.down)
    var loudness: Float = 0
    for step in -1..<8 {
      let wave = Waves.swell(newest + Float(step), y, time)
      if wave.crest < 0 || wave.sinceBreak < 0 { continue }
      loudness +=
        wave.fullHeight * smooth(0, 0.30, wave.sinceBreak)
        * (0.85 * exp(-wave.sinceBreak * 0.9) + 0.15 * smooth(0, 6, wave.crest))
    }
    return loudness
  }

  /// water at a place: how high it stands and which way it runs, or nothing
  func at(_ place: F3, _ time: Float, _ creek: Creek) -> (z: Float, flow: F2)? {
    if let found = creek.at(place) { return found }
    // metres up the beach from the waterline (negative: out at sea)
    let inland = place.x - land.shoreX(place.y)
    if inland > 16 { return nil }
    let edge = inland > -3 ? swash(place.y, time) : 9
    if inland > -0.5 && edge < inland { return nil }
    let wave = height(-inland, place.y, time)
    // on the wet sand: a thin sheet of water that thins out towards its edge
    let depthOfFilm = edge - inland
    let ground = land.at(place.x, place.y)
    if inland < -4 { return (max(wave.water, ground + 0.01), F2(wave.rush * 0.8 - 0.10, 0)) }
    let level = max(wave.water, ground + 0.003 + 0.040 * smooth(0, 3, depthOfFilm) * smooth(10, -1, inland))
    let flowUp = clamp((swash(place.y, time + 0.25) - edge) * 4, -2.2, 3.2)
    return (level, F2(max(wave.rush * 0.8, 0) + flowUp * 0.45, 0))
  }
}

/// The creek: a list of cross-sections running down to the beach.
final class Creek {
  /// One point of a row across the creek; nine make a row, the fifth is the middle.
  struct Point {
    var x: Float, y: Float, z: Float
    var side: Float  // metres from the middle, negative on one side
    var along: Float  // metres from the spring
    var fall: Float  // how steeply it runs here
    var dirX: Float, dirY: Float  // which way the water goes
  }
  let points: [Point]
  let rows: Int
  private var last = 0

  init(_ assets: Assets) {
    let count = assets.creekVertices.length / 32
    let pointer = assets.creekVertices.contents().bindMemory(to: Point.self, capacity: count)
    points = Array(UnsafeBufferPointer(start: pointer, count: count))
    rows = count / 9
  }

  /// like `at`, but also a little beyond the banks
  func nearby(_ x: Float, _ y: Float) -> (z: Float, flow: F2)? { at(F3(x, y, 0), 0.6) }

  /// height and flow of the water at a place, or nothing if it is dry. First finds the nearest row, roughly and then
  /// exactly
  func at(_ place: F3, _ spare: Float = 0) -> (z: Float, flow: F2)? {
    var nearest = 0
    var nearestDistance: Float = 1e9
    for row in stride(from: 0, to: rows, by: 6) {
      let middle = points[row * 9 + 4]
      let distance = (middle.x - place.x) * (middle.x - place.x) + (middle.y - place.y) * (middle.y - place.y)
      if distance < nearestDistance {
        nearestDistance = distance
        nearest = row
      }
    }
    if nearestDistance > 36 { return nil }
    for row in max(0, nearest - 6)...min(rows - 1, nearest + 6) {
      let middle = points[row * 9 + 4]
      let distance = (middle.x - place.x) * (middle.x - place.x) + (middle.y - place.y) * (middle.y - place.y)
      if distance < nearestDistance {
        nearestDistance = distance
        nearest = row
      }
    }
    let middle = points[nearest * 9 + 4]
    let sideways = -(place.x - middle.x) * middle.dirY + (place.y - middle.y) * middle.dirX
    let edge = points[nearest * 9 + 8]
    let bank =
      ((-(edge.x - middle.x) * middle.dirY + (edge.y - middle.y) * middle.dirX) > 0) == (sideways > 0)
      ? abs(edge.side) : abs(points[nearest * 9].side)
    let halfWidth = max(bank, 0.05)
    let across = abs(sideways)
    if across > halfWidth + spare { return nil }
    let speed = 0.45 + min(1.2, middle.fall * 4)
    return (middle.z, F2(middle.dirX, middle.dirY) * speed * (1 - 0.6 * min(1, across / halfWidth)))
  }
}
