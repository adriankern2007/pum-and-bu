// Foraging: where the wild food grows, how it is bitten into, and the scent that leads to it.

import Foundation
import Metal
import simd

/// The wild food: where it grows, which bits have been eaten, the piece in somebody's mouth, and the scent that leads to it.
final class Forage {
  /// Where on a plant a piece of food sits, how it is turned and how big it is.
  struct Slot { var place = F3(), turn = simd_float3x3(1), size: Float = 1 }

  /// One of the eight kinds of food, as described in food.json.
  struct FoodKind {
    var name = ""
    var style = 0  // how it is eaten, see `styles`
    var flesh = F3(), juice = F3()  // colours
    var biteRadius: Float = 0  // how much one bite takes away
    var bites: [F3] = []  // where the mouth takes hold, bite after bite, on the piece at rest
    var lean: Float = 0  // how far it hangs forward out of the mouth
    var height: Float = 0, radius: Float = 0, size: Float = 0
    // which triangles to draw: first index and count, for the fine and the simple version
    var plant = [(Int, Int)](), pieces = [[(Int, Int)]]()
    var slots: [Slot] = []
  }

  /// One plant (or group of mushrooms) in the world. Each carries three pieces.
  struct Spot {
    var kind = 0, place = F3(), yaw: Float = 0, scale: Float = 1
    var left = [Bool](repeating: true, count: 3)  // which pieces are still there
    var gone: Float = -1  // when the last one was eaten; grows back later
    var tilt = F2(), swing = F2()  // how far it leans, and how fast that changes
    var settled = false  // already set exactly on the ground
  }

  /// What one toy has hold of.
  struct Bite {
    var spot = -1, slot = 0
    var hold = 0  // 0 still growing, 1 in its teeth but rooted, 2 its own, 3 all gone
    var since: Float = 0  // seconds since that changed
    var twist: Float = 0  // how far round mushrooms are turned, so that the bites start on the toy's side
    var was = simd_float4x4(0), now = simd_float4x4(1)  // where the piece is: when that changed, and now
    var fresh = true
  }

  static let styles = ["nibble": 0, "pop": 1, "pops": 2, "slurp": 3, "crunch": 4]
  static let reach: Float = 0.78  // E works this close to food (metres)
  static let numbersEach = 21  // F4s the shaders get for every plant or piece
  let solids: Solids, assets: Assets
  var kinds: [FoodKind] = [], spots: [Spot] = []
  var bites = [Bite(), Bite()]  // for Bu and Pum
  var lips: [Lip] = []  // where their mouths are
  var eaten = [Int](repeating: 0, count: 8)  // how many of each kind
  var standPlace = [F2(), F2()]  // where each of them stands to eat
  // drawing
  let vertices: MTLBuffer, indices: MTLBuffer
  private var buffers: [MTLBuffer] = []
  private var placesBefore: [Int: simd_float4x4] = [:], placesNow: [Int: simd_float4x4] = [:]
  private var surfacePipeline: MTLRenderPipelineState, shadowPipeline: MTLRenderPipelineState,
    scentPipeline: MTLRenderPipelineState
  private var draws: [(first: Int, count: Int, at: Int, near: Bool)] = [], numbers: [F4] = []

  init(_ engine: Engine, _ solids: Solids, _ art: ToyArt) {
    self.solids = solids
    assets = engine.assets
    let folder = engine.assets.folder.appendingPathComponent("food")
    func file(_ name: String) -> Data { try! Data(contentsOf: folder.appendingPathComponent(name)) }

    func buffer(_ data: Data) -> MTLBuffer {
      data.withUnsafeBytes { engine.device.makeBuffer(bytes: $0.baseAddress!, length: data.count)! }
    }
    vertices = buffer(file("food.verts"))
    indices = buffer(file("food.idx"))
    for _ in 0..<3 { buffers.append(engine.device.makeBuffer(length: 400 * Forage.numbersEach * 16)!) }
    let json = try! JSONSerialization.jsonObject(with: file("food.json")) as! [String: Any]
    func vector(_ value: Any?) -> F3 { Assets.v3(value) }

    func range(_ value: Any?) -> (Int, Int) {
      let pair = value as! [NSNumber]
      return (pair[0].intValue, pair[1].intValue)
    }
    for entry in json["kinds"] as! [[String: Any]] {
      var kind = FoodKind()
      kind.name = entry["name"] as! String
      kind.style = Forage.styles[entry["way"] as! String]!
      kind.flesh = vector(entry["flesh"])
      kind.juice = vector(entry["juice"])
      kind.biteRadius = Assets.number(entry["rb"])
      kind.lean = Assets.number(entry["lean"])
      kind.height = Assets.number(entry["h"])
      kind.radius = Assets.number(entry["r"])
      kind.size = Assets.number(entry["size"])
      kind.bites = (entry["bite"] as! [Any]).map { vector($0) }
      kind.plant = [range(entry["plant"]), range(entry["plantLo"])]
      let fine = entry["pieces"] as! [Any]
      let coarse = entry["piecesLo"] as! [Any]
      kind.pieces = (0..<3).map { [range(fine[$0]), range(coarse[$0])] }
      kind.slots = (entry["slots"] as! [[String: Any]]).map { slot in
        let numbers = (slot["m"] as! [NSNumber]).map { $0.floatValue }
        return Slot(
          place: vector(slot["p"]),
          turn: simd_float3x3(
            F3(numbers[0], numbers[1], numbers[2]), F3(numbers[3], numbers[4], numbers[5]),
            F3(numbers[6], numbers[7], numbers[8])),
          size: Assets.number(slot["s"]))
      }
      kinds.append(kind)
    }
    if let data = try? Data(contentsOf: folder.appendingPathComponent("spots.json")),
      let list = try? JSONSerialization.jsonObject(with: data) as? [[NSNumber]]
    {
      for numbers in list {
        let x = numbers[1].floatValue
        let y = numbers[2].floatValue
        spots.append(
          Spot(
            kind: numbers[0].intValue, place: F3(x, y, engine.assets.land.at(x, y)), yaw: numbers[3].floatValue,
            scale: numbers[4].floatValue))
      }
    }
    surfacePipeline = engine.pipeline("foodVertex", "foodFragment", Engine.surfaceFormats)
    shadowPipeline = engine.pipeline("foodShadowVertex", nil, [])
    scentPipeline = art.blendedPipeline(engine, "scentVertex", "scentFragment")
    lips = art.models.enumerated().map { Lip($1, sim: art.info[$0]) }
  }

  // --- which food is where

  /// anything left on it?
  func ripe(_ spot: Int) -> Bool { spots[spot].left.contains(true) }

  /// where a whole plant is and how it leans, as a matrix
  func plantMatrix(_ spot: Int) -> simd_float4x4 {
    let plant = spots[spot]
    let tilt = plant.tilt
    let angle = simd_length(tilt)
    let turn =
      angle > 1e-4
      ? simd_quatf(angle: min(angle, 1.25), axis: F3(-tilt.y / angle, tilt.x / angle, 0))
      : simd_quatf(angle: 0, axis: F3(0, 0, 1))
    let rotation = simd_float3x3(turn * simd_quatf(angle: plant.yaw, axis: F3(0, 0, 1)))
    return simd_float4x4(
      F4(rotation.columns.0 * plant.scale, 0), F4(rotation.columns.1 * plant.scale, 0),
      F4(rotation.columns.2 * plant.scale, 0), F4(plant.place, 1))
  }

  /// where a piece sits on its plant
  func slotMatrix(_ kind: Int, _ slot: Int) -> simd_float4x4 {
    let piece = kinds[kind].slots[slot]
    return simd_float4x4(
      F4(piece.turn.columns.0 * piece.size, 0), F4(piece.turn.columns.1 * piece.size, 0),
      F4(piece.turn.columns.2 * piece.size, 0), F4(piece.place, 1))
  }

  /// the middle of a piece, in the world
  func piecePlace(_ spot: Int, _ slot: Int) -> F3 {
    let matrix = plantMatrix(spot) * slotMatrix(spots[spot].kind, slot)
    return (matrix * F4(0, 0, kinds[spots[spot].kind].height * 0.6, 1)).xyz
  }

  /// the closest piece somebody could eat right now, seen from a place
  func nearest(_ place: F3, within reach: Float, not: (Int, Int) = (-1, -1)) -> (spot: Int, slot: Int, d: Float)? {
    var best: (Int, Int, Float)?
    for spot in spots.indices {
      let plant = spots[spot].place
      if abs(plant.x - place.x) > reach + 0.3 || abs(plant.y - place.y) > reach + 0.3
        || abs(plant.z - place.z) > reach + 1
      {
        continue
      }
      for slot in 0..<3
      where spots[spot].left[slot] && !(not.0 == spot && not.1 == slot)
        && !bites.contains(where: { $0.spot == spot && $0.slot == slot })
      {
        let piece = piecePlace(spot, slot)
        let distance = simd_distance(F2(piece.x, piece.y), F2(place.x, place.y))
        if distance < reach && distance < (best?.2 ?? 1e9) { best = (spot, slot, distance) }
      }
    }
    return best.map { ($0.0, $0.1, $0.2) }
  }

  /// begin a meal: the piece belongs to this toy from now on. Says where its mouth has to go
  func claim(_ who: Int, _ spot: Int, _ slot: Int, _ from: F3, stand: Float = -99) -> Order {
    let kind = spots[spot].kind
    let food = kinds[kind]
    let pieceMatrix = plantMatrix(spot) * slotMatrix(kind, slot)
    // turn round pieces so that the first bite is on the side where the toy is
    let firstBite = food.bites[0]
    var bite = Bite(spot: spot, slot: slot)
    var direction = F2(from.x, from.y) - F2(pieceMatrix.columns.3.x, pieceMatrix.columns.3.y)
    if stand > -50 { direction = F2(cos(stand), sin(stand)) }
    direction = direction / max(simd_length(direction), 1e-3)
    let fromMiddle = simd_length(F2(firstBite.x, firstBite.y))
    var mouth = (pieceMatrix * F4(firstBite, 1)).xyz
    if fromMiddle > 0.012 {
      let outward = (pieceMatrix * F4(firstBite.x, firstBite.y, 0, 0)).xyz
      bite.twist = atan2(
        outward.x * direction.y - outward.y * direction.x, outward.x * direction.x + outward.y * direction.y)
      mouth =
        (pieceMatrix * F4(0, 0, firstBite.z, 1)).xyz + F3(direction.x, direction.y, 0) * fromMiddle
        * simd_length(pieceMatrix.columns.0.xyz)
    }
    bites[who] = bite
    self.standPlace[who] = F2(mouth.x, mouth.y) + direction * 0.15
    return Order(
      spot: mouth, style: Float(food.style), love: Forage.love[who].contains(kind) ? 1 : 0,
      stain: [0.25, 0.1, 0.15, 1, 1, 1, 0.5, 0.35][kind], stand: stand)
  }

  /// what each of them likes best: Bu strawberries and chanterelles, Pum sea lettuce and salmonberries
  static let love: [Set<Int>] = [[5, 0], [6, 3]]

  /// a friend close by wants some too: another piece of the same plant, from a side where there is room
  func share(_ who: Int, _ game: Game) -> Order? {
    let firstBite = bites[1 - who]
    if firstBite.spot < 0 || bites[who].spot >= 0 { return nil }
    let mine = game.state[who].center
    let spot = firstBite.spot
    if simd_distance(mine, spots[spot].place) > 1.7 { return nil }
    let its = piecePlace(spot, firstBite.slot)
    let other = game.state[1 - who].center
    let itsAngle = atan2(other.y - its.y, other.x - its.x)
    var best: (Int, Float, Float)?
    for slot in 0..<3 where spots[spot].left[slot] && slot != firstBite.slot {
      let piece = piecePlace(spot, slot)
      // try places left and right of the first toy; the one with the least trouble wins
      for around in [Float(1.1), -1.1, 1.4, -1.4, 1.7, -1.7, 2.1, -2.1, 2.7, -2.7] {
        let angle = itsAngle + around
        let place = F2(piece.x, piece.y) + F2(cos(angle), sin(angle)) * 0.16
        let apart = simd_distance(place, F2(other.x, other.y))
        // room for both of them
        if apart < 0.262 { continue }
        let ground = solids.top(place.x, place.y)
        if abs(ground - spots[spot].place.z) > 0.09 { continue }
        let fromOther = place - F2(other.x, other.y)
        let cameraAngle = game.view.face + .pi + game.view.angle
        let towardsCamera = F2(-cos(cameraAngle), -sin(cameraAngle))
        let along = clamp(simd_dot(fromOther, towardsCamera), 0, 0.7)
        // not between the camera and the face you want to see
        let blocks = max(0, 0.30 - simd_distance(fromOther, towardsCamera * along)) * 6
        let from = atan2(mine.y - piece.y, mine.x - piece.x)
        // the short way round
        let detour = abs(wrap(angle - from)) * 0.20
        var crossing: Float = 0
        for step in 1...6 {
          let onTheWay = F2(mine.x, mine.y) + (place - F2(mine.x, mine.y)) * (Float(step) / 6) - F2(other.x, other.y)
          let ahead = simd_dot(onTheWay, towardsCamera)
          if ahead > 0.05 {
            crossing = max(crossing, max(0, 0.22 - simd_distance(onTheWay, towardsCamera * min(ahead, 0.7))) * 3)
          }
        }
        let route = place - F2(mine.x, mine.y)
        let closest = clamp(
          simd_dot(F2(other.x - mine.x, other.y - mine.y), route) / max(simd_dot(route, route), 1e-4), 0, 1)
        // not through the other one
        let through = max(0, 0.24 - simd_distance(F2(mine.x, mine.y) + route * closest, F2(other.x, other.y))) * 4
        let cost = simd_distance(place, F2(mine.x, mine.y)) + abs(around) * 0.16 + blocks + detour + through + crossing
        if cost < (best?.2 ?? 1e9) { best = (slot, angle, cost) }
      }
    }
    guard let found = best else { return nil }
    return claim(who, spot, found.0, mine, stand: found.1)
  }

  // ---- once a frame: plants spring back, food grows again when nobody is looking, and what is being eaten follows the mouth
  func update(_ game: Game, _ seconds: Float, _ eye: F3) {
    let time = game.time
    for spot in spots.indices {
      let distance = simd_distance(spots[spot].place, eye)
      // grows back after two and a half minutes, but only where nobody sees it
      if distance > 36 {
        if spots[spot].gone >= 0 && time - spots[spot].gone > 150 {
          spots[spot].left = [true, true, true]
          spots[spot].gone = -1
        }
        continue
      }
      // set it exactly on the ground, now that somebody comes near
      if !spots[spot].settled && distance < 26 {
        spots[spot].settled = true
        let place = spots[spot].place
        spots[spot].place.z = min(
          solids.assets.land.at(place.x, place.y) + 0.10, solids.top(place.x, place.y, under: place.z + 0.4))
      }
      if distance > 14 {
        spots[spot].tilt = F2()
        spots[spot].swing = F2()
        continue
      }
      var want = F2()
      let food = kinds[spots[spot].kind]
      let place = spots[spot].place
      let wind = Waves.noise(place.x * 0.6 - time * 0.9, place.y * 0.6 - time * 0.35) - 0.4
      let soft = food.size > 0.12 ? Float(1) : 0.35
      want =
        F2(0.93, 0.36) * wind * 0.16 * soft + F2(sin(time * 2.3 + place.x * 9), cos(time * 1.9 + place.y * 7)) * 0.012
        * soft
      // brushed aside by toys
      for toy in game.state {
        let away = F2(place.x - toy.center.x, place.y - toy.center.y)
        let distance = simd_length(away)
        let reach: Float = 0.105 + min(food.size, 0.10)
        if distance < reach && toy.center.z - place.z < 0.30 {
          want += away / max(distance, 0.02) * (1 - distance / reach) * 1.5
        }
      }
      // tugged at
      for who in 0..<2 where bites[who].spot == spot && bites[who].hold == 1 {
        let pull = F2(game.state[who].center.x - place.x, game.state[who].center.y - place.y)
        want += pull / max(simd_length(pull), 0.02) * (food.size > 0.12 ? 0.30 : 0.12) * (1 + 0.4 * sin(time * 40))
      }
      // a spring: it swings back and wobbles
      let halfStep = min(seconds, 0.033) / 2
      for _ in 0..<2 {
        spots[spot].swing += ((want - spots[spot].tilt) * 150 - spots[spot].swing * 7.5) * halfStep
        spots[spot].tilt += spots[spot].swing * halfStep
      }
    }
    // --- what they are eating
    for who in 0..<2 {
      let toy = game.state[who]
      if bites[who].spot < 0 { continue }
      let spot = bites[who].spot
      if toy.mode != 2 {
        if bites[who].since > 0.2 {
          if toy.done || bites[who].hold == 2 { eat(who, time) }
          bites[who] = Bite()
        } else {
          bites[who].since += seconds
        }
        continue
      }
      bites[who].since += seconds
      // the simulation has bitten into it, or pulled it off
      if toy.hold > bites[who].hold {
        if toy.hold == 2 {
          spots[spot].swing += F2(cos(time * 7), sin(time * 7)) * 3.4
          if bites[who].hold == 0 { bites[who].was = bites[who].now }
        }
        bites[who].was = bites[who].now
        bites[who].hold = toy.hold
        bites[who].since = 0.0
        bites[who].fresh = false
      }
      if toy.hold == 2 && toy.eaten >= 1 {
        eat(who, time)
        bites[who].hold = 3
      }
    }
  }

  /// one piece less
  private func eat(_ who: Int, _ time: Float) {
    let bite = bites[who]
    if bite.spot >= 0 && spots[bite.spot].left[bite.slot] {
      spots[bite.spot].left[bite.slot] = false
      spots[bite.spot].gone = time
      eaten[spots[bite.spot].kind] += 1
    }
  }

  /// Where the piece in its mouth is, and which bites are missing from it.
  private func held(_ who: Int, _ toy: ToyState) -> (simd_float4x4, [F4])? {
    let bite = bites[who]
    if bite.spot < 0 || bite.hold == 3 { return nil }
    let kind = spots[bite.spot].kind
    let food = kinds[kind]
    let mouth = lips[who].at(toy)
    let root = plantMatrix(bite.spot) * slotMatrix(kind, bite.slot)
    var matrix = root
    if abs(bite.twist) > 1e-3 && bite.hold > 0 {
      let turn = simd_float4x4(simd_quatf(angle: bite.twist, axis: F3(0, 0, 1)))
      matrix = root * turn
    }
    let turned = matrix
    let scale = simd_length(root.columns.0.xyz)
    if bite.hold == 1 {  // rooted, and being pulled: it stretches between the ground and the mouth
      let foot = turned.columns.3.xyz
      let grip = food.bites[0]
      let length = simd_length(grip) * scale
      let pull = mouth.place - foot
      let distance = simd_length(pull)
      let axis = pull / max(distance, 1e-4)
      let axisBefore = simd_normalize((turned * F4(grip, 0)).xyz)
      let turn = simd_quatf(from: axisBefore, to: axis)
      let stretch = clamp(distance / length, 0.75, 1.75)
      let thinner = 1 / stretch.squareRoot()

      func stretched(_ vector: F3) -> F3 {
        let turned = turn.act(vector)
        let along = simd_dot(turned, axis)
        return (turned - axis * along) * thinner + axis * along * stretch
      }
      matrix = simd_float4x4(
        F4(stretched(turned.columns.0.xyz), 0), F4(stretched(turned.columns.1.xyz), 0),
        F4(stretched(turned.columns.2.xyz), 0),
        F4(foot, 1))
      let blend = smooth(0, 1, min(1, bite.since / 0.11))
      matrix = root + (matrix - root) * blend
    }
    var cuts: [F4] = []
    if bite.hold == 2 {
      let eaten = clamp(toy.eaten, 0, 1)
      let count = food.bites.count - 1
      let progress = eaten * Float(count)
      let number = min(count - 1, Int(progress))
      let step = smooth(0.1, 0.9, progress - Float(number))
      var grip = food.bites[number] + (food.bites[number + 1] - food.bites[number]) * step
      // mushrooms are turned like a corn cob, and their caps go first
      var spin: Float = 0
      if spots[bite.spot].kind < 3 {
        let from = food.bites[number]
        let to = food.bites[number + 1]
        let radiusFrom = simd_length(F2(from.x, from.y))
        let radiusTo = simd_length(F2(to.x, to.y))
        spin = min(5, Float(number) + step) * .pi / 3
        if number < 5 {
          grip = F3(
            -(radiusFrom + (radiusTo - radiusFrom) * step) * cos(spin),
            -(radiusFrom + (radiusTo - radiusFrom) * step) * sin(spin), grip.z)
        }
      }
      let upright = simd_normalize(
        F3(0, 0, 1) * 0.75 + mouth.upward * 0.25 - mouth.forward
          * simd_dot(F3(0, 0, 1) * 0.75 + mouth.upward * 0.25, mouth.forward))
      let cosLean = cos(food.lean + toy.tremble * 0.10)
      let sinLean = sin(food.lean + toy.tremble * 0.10)
      let up = upright * cosLean - mouth.forward * sinLean
      let sideways = mouth.forward * cosLean + upright * sinLean
      let across = simd_cross(up, sideways)
      let right = sideways * cos(spin) - across * sin(spin)
      let forward = sideways * sin(spin) + across * cos(spin)
      var size = scale
      // what is left at the end is gulped down
      let shrink = food.style == 0 || food.style == 4 ? smooth(1, 0.80, eaten) : 1
      size *= 0.25 + 0.75 * shrink
      let origin =
        mouth.place + mouth.forward
        * (food.style == 1 || food.style == 2 ? 0.010 * (1 - eaten) - 0.012 * eaten : food.style == 3 ? -0.004 : 0.002)
        - (right * grip.x + forward * grip.y + up * grip.z) * size
      matrix = simd_float4x4(F4(right * size, 0), F4(forward * size, 0), F4(up * size, 0), F4(origin, 1))
      // from where it grew into the mouth, in a little arc
      if toy.sinceBite < 0.16 {
        let blend = smooth(0, 1, toy.sinceBite / 0.16)
        matrix = bite.was + (matrix - bite.was) * blend
        let lift = sin(.pi * blend) * 0.02
        matrix.columns.3.z += lift
      }
      if food.style == 0 || food.style == 4 {
        let bitesTaken = Int(eaten * Float(count) + 0.35)
        for index in 0..<min(12, bitesTaken) {
          cuts.append(
            F4(food.bites[index], food.biteRadius * (0.92 + 0.16 * Waves.random(UInt32(index * 7 + bite.slot)))))
        }
      }
    }
    return (matrix, cuts)
  }

  // --- drawing

  /// Collects everything edible that can be seen.
  func prepare(_ toys: [ToyState], eye: F3, look: F3, cut: Bool) {
    draws = []
    numbers = []
    placesBefore = placesNow
    placesNow = [:]
    if cut { placesBefore = [:] }

    /// the numbers for one plant or piece, in the order the shaders expect them: where it is, where it was, kind and
    /// state, colours, bites
    func put(
      _ number: Int, _ kind: Int, _ range: (Int, Int), _ matrix: simd_float4x4, near: Bool, cuts: [F4] = [],
      popped: Float = 0
    ) {
      if numbers.count >= 400 * Forage.numbersEach { return }
      let before = placesBefore[number] ?? matrix
      placesNow[number] = matrix
      let position = numbers.count / Forage.numbersEach
      let food = kinds[kind]
      let rows = matrix.transpose
      let rowsBefore = before.transpose
      numbers += [
        rows.columns.0, rows.columns.1, rows.columns.2, rowsBefore.columns.0, rowsBefore.columns.1,
        rowsBefore.columns.2,
        F4(Float(kind), Float(cuts.count), popped, near ? 1 : 0), F4(food.flesh, food.biteRadius), F4(food.juice, 0),
      ]
      numbers += cuts
      numbers += [F4](repeating: F4(), count: 12 - cuts.count)
      draws.append((range.0, range.1, position, near))
    }
    for who in 0..<2 {
      if let (matrix, cuts) = held(who, toys[who]) {
        bites[who].now = matrix
        let plantEaten = spots[bites[who].spot]
        put(
          who, plantEaten.kind, kinds[plantEaten.kind].pieces[bites[who].slot][0], matrix, near: true, cuts: cuts,
          popped: bites[who].hold == 2 && kinds[plantEaten.kind].style == 2 ? floor(toys[who].eaten * 3 + 0.02) : 0)
      }
    }
    for spot in spots.indices {
      let toPlant = spots[spot].place - eye
      let distance = simd_length(toPlant)
      if distance > 34 || distance > 0.8 && simd_dot(toPlant, look) < -0.3 { continue }
      let food = kinds[spots[spot].kind]
      let plant = plantMatrix(spot)
      let version = distance > 3 ? 1 : 0
      put(10 + spot * 4, spots[spot].kind, food.plant[version], plant, near: distance < 9)
      for slot in 0..<3 where spots[spot].left[slot] {
        if bites.contains(where: { $0.spot == spot && $0.slot == slot && $0.hold > 0 }) { continue }
        let matrix = plant * slotMatrix(spots[spot].kind, slot)
        for who in 0..<2 where bites[who].spot == spot && bites[who].slot == slot { bites[who].now = matrix }
        put(11 + spot * 4 + slot, spots[spot].kind, food.pieces[slot][version], matrix, near: distance < 9)
      }
    }
  }

  func upload(_ slot: Int) {
    numbers.withUnsafeBytes { if $0.count > 0 { memcpy(buffers[slot].contents(), $0.baseAddress!, $0.count) } }
  }

  private func drawAll(_ encoder: MTLRenderCommandEncoder, _ slot: Int, _ near: Bool) {
    encoder.setVertexBuffer(vertices, offset: 0, index: 0)
    encoder.setVertexBuffer(buffers[slot], offset: 0, index: 1)
    for call in draws where !near || call.near {
      encoder.drawIndexedPrimitives(
        type: .triangle, indexCount: call.count, indexType: .uint32, indexBuffer: indices,
        indexBufferOffset: call.first * 4,
        instanceCount: 1, baseVertex: 0, baseInstance: call.at)
    }
  }

  func shadow(_ encoder: MTLRenderCommandEncoder, _ slot: Int) {
    if draws.isEmpty { return }
    encoder.setRenderPipelineState(shadowPipeline)
    drawAll(encoder, slot, true)
  }

  func solid(_ encoder: MTLRenderCommandEncoder, _ slot: Int) {
    if draws.isEmpty { return }
    encoder.setRenderPipelineState(surfacePipeline)
    encoder.setFragmentBuffer(buffers[slot], offset: 0, index: 1)
    encoder.setCullMode(.none)
    encoder.setFrontFacing(.counterClockwise)
    drawAll(encoder, slot, false)
    encoder.setFrontFacing(.clockwise)
  }

  // --- the scent

  /// A way to the food, being worked out in the background while the toy sniffs.
  final class Trail {
    private let lock = NSLock()
    private var result: (Int, [F3])?, finished = false

    func finish(_ found: (Int, [F3])?) {
      lock.lock()
      result = found
      finished = true
      lock.unlock()
    }
    var ready: Bool {
      lock.lock()
      defer { lock.unlock() }
      return finished
    }
    var found: (Int, [F3])? {
      lock.lock()
      defer { lock.unlock() }
      return result
    }
  }

  /// The visible scent.
  struct Scent {
    var path: [F4] = []  // points through the air; w: metres from the nose
    var spot = -1  // which food it leads to
    var born: Float = 0, length: Float = 0, fade: Float = 1
  }
  var scent: Scent?
  private let work = DispatchQueue(label: "nose", qos: .userInitiated)

  /// candidates in order of distance; the one with the shortest walk wins
  func followNose(_ nose: F3) -> Trail {
    let trail = Trail()
    let candidates = spots.indices.filter { ripe($0) }.map {
      ($0, simd_distance(F2(spots[$0].place.x, spots[$0].place.y), F2(nose.x, nose.y)))
    }.sorted { $0.1 < $1.1 }.prefix(4).map { ($0.0, $0.1, spots[$0.0].place) }
    work.async { [solids] in
      var best: (Int, [F3])?
      var shortest: Float = 1e9
      for (spot, distance, food) in candidates {
        if distance > shortest { break }
        if let way = Forage.findWay(solids, nose, food) {
          var length: Float = 0
          for step in 1..<max(1, way.count) where step < way.count { length += simd_distance(way[step - 1], way[step]) }
          if length < shortest {
            shortest = length
            best = (spot, way)
          }
        }
      }
      if best == nil, let first = candidates.first { best = (first.0, [nose, first.2]) }
      trail.finish(best)
    }
    return trail
  }

  /// the shortest walk over real ground: round trunks, over low logs, not through deep water
  /// (the method is called A*: always look next at the place with the best sum of "way so far" and "straight line to the goal")
  static func findWay(_ solids: Solids, _ start: F3, _ goal: F3) -> [F3]? {
    let cell: Float = 0.25
    let distance = simd_distance(F2(start.x, start.y), F2(goal.x, goal.y))
    if distance > 60 { return nil }
    if distance < 0.5 { return [start, goal] }
    let margin: Float = 5
    let cornerX = min(start.x, goal.x) - margin
    let cornerY = min(start.y, goal.y) - margin
    let columns = Int((abs(start.x - goal.x) + 2 * margin) / cell) + 1
    let rows = Int((abs(start.y - goal.y) + 2 * margin) / cell) + 1
    // for every square of 25 cm: height, cheapest way there so far, and where that came from
    var heights = [Float](repeating: .nan, count: columns * rows)
    var costs = [Float](repeating: 1e9, count: columns * rows)
    var cameFrom = [Int32](repeating: -1, count: columns * rows)
    var open: [(Float, Int32)] = []

    func height(_ square: Int) -> Float {
      if heights[square].isNaN {
        heights[square] = solids.top(cornerX + Float(square % columns) * cell, cornerY + Float(square / columns) * cell)
      }
      return heights[square]
    }

    /// add a place to the list; the cheapest is always kept in front
    func push(_ cost: Float, _ square: Int) {
      open.append((cost, Int32(square)))
      var at = open.count - 1
      while at > 0 {
        let parent = (at - 1) / 2
        if open[parent].0 <= open[at].0 { break }
        open.swapAt(parent, at)
        at = parent
      }
    }
    var tightness = [Float](repeating: -1, count: columns * rows)

    /// how closely things stand round a place: squeezing past trunks and between roots is no fun
    func crowded(_ square: Int) -> Float {
      if tightness[square] < 0 {
        let column = square % columns
        let row = square / columns
        let here = height(square)
        var walls: Float = 0
        for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)]
        where column + dx >= 0 && row + dy >= 0 && column + dx < columns && row + dy < rows {
          if height((row + dy) * columns + column + dx) - here > 0.24 { walls += 1 }
        }
        for (dx, dy) in [
          (2, 0), (-2, 0), (0, 2), (0, -2), (2, 1), (-2, 1), (1, 2), (1, -2), (2, -1), (-2, -1), (-1, 2), (-1, -2),
        ] where column + dx >= 0 && row + dy >= 0 && column + dx < columns && row + dy < rows {
          if height((row + dy) * columns + column + dx) - here > 0.36 { walls += 0.25 }
        }
        tightness[square] = min(walls, 5)
      }
      return tightness[square]
    }

    /// take the cheapest place out of the list
    func pop() -> (Float, Int32) {
      let cheapest = open[0]
      let last = open.removeLast()
      if !open.isEmpty {
        open[0] = last
        var at = 0
        while true {
          var smallest = at
          for child in [2 * at + 1, 2 * at + 2] where child < open.count && open[child].0 < open[smallest].0 {
            smallest = child
          }
          if smallest == at { break }
          open.swapAt(smallest, at)
          at = smallest
        }
      }
      return cheapest
    }

    func squareAt(_ place: F3) -> Int {
      clamp(Int(((place.y - cornerY) / cell).rounded()), 0, rows - 1) * columns
        + clamp(Int(((place.x - cornerX) / cell).rounded()), 0, columns - 1)
    }
    let first = squareAt(start)
    let last = squareAt(goal)
    let lastX = Float(last % columns)
    let lastY = Float(last / columns)
    heights[first] = start.z
    costs[first] = 0
    push(0, first)
    var visited = 0
    while !open.isEmpty {
      let (_, k_) = pop()
      let square = Int(k_)
      if square == last { break }
      visited += 1
      if visited > 60000 { return nil }
      let column = square % columns
      let row = square / columns
      let here = height(square)
      let soFar = costs[square]
      for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)] {
        let newColumn = column + dx
        let newRow = row + dy
        if newColumn < 0 || newRow < 0 || newColumn >= columns || newRow >= rows { continue }
        let neighbour = newRow * columns + newColumn
        let climb = height(neighbour) - here
        // toys can climb 26 cm and drop 70
        if climb > 0.26 || climb < -0.7 { continue }
        let length: Float = dx != 0 && dy != 0 ? 1.4142 : 1
        let wetness: Float = heights[neighbour] < 0.05 ? 3 : 0
        let cost = soFar + length * (1 + max(0, climb) * 9 + max(0, -climb) * 2 + wetness + crowded(neighbour) * 2.2)
        if cost < costs[neighbour] {
          costs[neighbour] = cost
          cameFrom[neighbour] = k_
          let farX = abs(Float(newColumn) - lastX)
          let farY = abs(Float(newRow) - lastY)
          push(cost + max(farX, farY) + 0.4142 * min(farX, farY), neighbour)
        }
      }
    }
    if costs[last] > 1e8 { return nil }
    var way: [F3] = [goal]
    var square = Int(cameFrom[last])
    while square >= 0 && square != first {
      way.append(
        F3(cornerX + Float(square % columns) * cell, cornerY + Float(square / columns) * cell, heights[square]))
      square = Int(cameFrom[square])
    }
    way.append(start)
    way.reverse()
    // round off the corners
    for _ in 0..<8 {
      if way.count > 2 {
        var o = way
        for i in 1..<(way.count - 1) { o[i] = way[i] * 0.5 + (way[i - 1] + way[i + 1]) * 0.25 }
        way = o
      }
    }
    return way
  }

  /// lay the scent along that walk
  func layScent(_ nose: F3, _ trail: (Int, [F3]), _ time: Float) {
    var way = trail.1
    way[0] = nose
    var points: [F4] = []
    var length: Float = 0
    var segment = 0
    var carry: Float = 0
    // points every 12 cm, up to 18 m
    let step: Float = 0.12
    while segment < way.count - 1 && points.count < 150 {
      let start = way[segment]
      let end = way[segment + 1]
      let segmentLength = simd_distance(start, end)
      while carry < segmentLength && points.count < 150 {
        let part = carry / max(segmentLength, 1e-4)
        points.append(F4(start + (end - start) * part, length))
        length += step
        carry += step
      }
      carry -= segmentLength
      segment += 1
    }
    let reachesFood = segment >= way.count - 1
    let food = kinds[spots[trail.0].kind]
    for point in points.indices {
      let metres = Float(point) * step
      let height = 0.085 + 0.06 * smooth(0, 1.2, metres)
      points[point].z =
        point == 0
        ? points[point].z : max(points[point].z, solids.assets.land.at(points[point].x, points[point].y)) + height
      if point < 5 { points[point].z = mix(nose.z, points[point].z, Float(point) / 5) }
    }
    for _ in 0..<3 where points.count > 4 {
      var smoothed = points
      for point in 2..<(points.count - 2) {
        smoothed[point].z = max(points[point].z, (points[point - 2].z + points[point].z + points[point + 2].z) / 3)
      }
      points = smoothed
    }
    // a little spiral over the food itself
    if reachesFood {
      let plant = spots[trail.0].place
      for point in 0..<14 {
        let part = Float(point) / 13
        let angle = part * 7.5
        let radius = 0.085 * (1 - part * 0.75)
        points.append(
          F4(
            plant.x + cos(angle) * radius, plant.y + sin(angle) * radius,
            plant.z + 0.07 + food.height * 0.5 + part * 0.34, length))
        length += 0.05
      }
    }
    if points.count < 4 { return }
    scent = Scent(path: points, spot: trail.0, born: time, length: length)
  }

  struct ScentSettings { var color = F4(), numbers = F4() }  // colour and strength | points, length, age, time

  func drawScent(_ encoder: MTLRenderCommandEncoder, _ time: Float) {
    guard let scent = scent else { return }
    let count = min(170, scent.path.count)
    let age = time - scent.born
    var settings = ScentSettings(
      color: F4(kinds[spots[scent.spot].kind].juice, scent.fade), numbers: F4(Float(count), scent.length, age, time))
    // fades away after nine seconds
    let fading = min(1, max(0, 9 - age) / 2.5)
    settings.color.w *= fading
    if settings.color.w <= 0.002 { return }
    encoder.setRenderPipelineState(scentPipeline)
    scent.path.withUnsafeBytes { encoder.setVertexBytes($0.baseAddress!, length: count * 16, index: 0) }
    encoder.setVertexBytes(&settings, length: MemoryLayout<ScentSettings>.stride, index: 2)
    encoder.setFragmentBytes(&settings, length: MemoryLayout<ScentSettings>.stride, index: 2)
    encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 6 * 159, instanceCount: 4)
  }
}

/// A place on a toy's skin, found again every frame from the stuffing round it: here, the middle of the mouth.
struct Lip {
  var place = F3(), normal = F3(), upward = F3()  // on the toy at rest
  var nodes = [Int](), weights = [Float]()  // which points of the stuffing it hangs on, and how much on each

  init(_ toy: ToyArt.ToyModel, sim json: [String: Any]) {
    let face = json["face"] as! [String: Any]
    let center = (face["cen"] as! [NSNumber]).map { $0.floatValue }
    let right = toy.settings.faceRight.xyz
    let up = toy.settings.faceUp.xyz
    let front = toy.settings.faceFront.xyz
    upward = up
    let mouthX = toy.settings.mouth.x / 1000 + center[0]
    let mouthY = toy.settings.mouth.y / 1000 + center[1]
    let body = toy.ranges["body"]!
    let corners = toy.indices.contents().bindMemory(to: UInt32.self, capacity: body.0 + body.1)
    var lastVertex = 0
    for i in body.0..<(body.0 + body.1) { lastVertex = max(lastVertex, Int(corners[i])) }
    let bytes = UnsafeRawPointer(toy.vertices.contents())
    var best: Float = 1e9
    var chosen = 0
    // the point of the skin closest to where the mouth is drawn
    for vertex in 0...lastVertex {
      let start = bytes + vertex * 112
      let point = F3(
        start.load(as: Float.self), start.load(fromByteOffset: 4, as: Float.self),
        start.load(fromByteOffset: 8, as: Float.self))
      let direction = F3(
        start.load(fromByteOffset: 12, as: Float.self), start.load(fromByteOffset: 16, as: Float.self),
        start.load(fromByteOffset: 20, as: Float.self))
      if simd_dot(direction, front) < 0.1 { continue }
      let distance =
        simd_length(F2(simd_dot(point, right) - mouthX, simd_dot(point, up) - mouthY)) - simd_dot(point, front) * 0.05
      if distance < best {
        best = distance
        chosen = vertex
        place = point
        normal = direction
      }
    }
    let start = bytes + chosen * 112
    // each point of the skin hangs on eight points of the stuffing
    for number in 0..<8 {
      nodes.append(Int(start.load(fromByteOffset: 44 + number * 2, as: UInt16.self)))
      weights.append(Float(start.load(fromByteOffset: 60 + number * 2, as: UInt16.self)) / 65535)
    }
  }

  /// where the mouth is now, where it points, and which way is up for it
  func at(_ toy: ToyState) -> (place: F3, forward: F3, upward: F3) {
    var rows = [F4](repeating: F4(), count: 3)
    var total: Float = 0
    for number in 0..<8 {
      total += weights[number]
      for row in 0..<3 {
        let offset = nodes[number] * 12 + row * 4
        if offset + 3 < toy.nodes.count {
          rows[row] +=
            weights[number] * F4(toy.nodes[offset], toy.nodes[offset + 1], toy.nodes[offset + 2], toy.nodes[offset + 3])
        }
      }
    }
    for row in 0..<3 { rows[row] /= max(total, 1e-4) }
    let rest = F4(place, 1)
    let columnX = F3(rows[0].x, rows[1].x, rows[2].x)
    let columnY = F3(rows[0].y, rows[1].y, rows[2].y)
    let columnZ = F3(rows[0].z, rows[1].z, rows[2].z)
    let normalMatrix = simd_float3x3(
      simd_cross(columnY, columnZ), simd_cross(columnZ, columnX), simd_cross(columnX, columnY))
    let forward = simd_normalize(normalMatrix * normal + F3(0, 0, 1e-6))
    let upNow = normalMatrix * upward
    return (
      F3(simd_dot(rows[0], rest), simd_dot(rows[1], rest), simd_dot(rows[2], rest)) + forward * 0.004
        * (1 + toy.muzzle), forward,
      simd_normalize(upNow - forward * simd_dot(upNow, forward) + F3(0, 0, 1e-6))
    )
  }
}

/// --place spots.json: works out where food can grow. Only on open ground a toy can walk to from the trail, tucked in beside logs and trunks, each kind where it belongs.
func placeFood(_ assets: Assets, _ output: String) {
  let solids = Solids(assets)
  let side = 2048
  let cell: Float = 0.25
  let creek = Creek(assets)
  var heights = [Float](repeating: 0, count: side * side)
  var blocked = [Bool](repeating: false, count: side * side)
  let start = CFAbsoluteTimeGetCurrent()
  let lock = NSLock()
  DispatchQueue.concurrentPerform(iterations: 64) { tileRow in
    for tileColumn in 0..<64 {
      let tile = solids.make(tileColumn - 32, tileRow - 32)
      var tileHeights = [Float](repeating: 0, count: 1024)
      var tileBlocked = [Bool](repeating: false, count: 1024)
      for y in 0..<32 {
        for x in 0..<32 {
          let at = min(199, Int(Float(y) * 6.25)) * 200 + min(199, Int(Float(x) * 6.25))
          let solid = tile.top[at] > tile.ground[at]
          tileHeights[y * 32 + x] = solid ? tile.top[at] : tile.ground[at]
          tileBlocked[y * 32 + x] = solid && tile.top[at] > tile.ground[at] + 0.012
        }
      }
      lock.lock()
      for y in 0..<32 {
        for x in 0..<32 {
          let at = (tileRow * 32 + y) * side + tileColumn * 32 + x
          heights[at] = tileHeights[y * 32 + x]
          blocked[at] = tileBlocked[y * 32 + x]
        }
      }
      lock.unlock()
    }
  }
  print(String(format: "ground read in %.1fs", CFAbsoluteTimeGetCurrent() - start))

  func squareAt(_ x: Float, _ y: Float) -> Int {
    clamp(Int((y + 256) / cell), 0, side - 1) * side + clamp(Int((x + 256) / cell), 0, side - 1)
  }
  // how overgrown every quarter metre is: food should be something you can see and walk up to, not lost inside a fern
  var overgrown = [Float](repeating: 0, count: side * side)
  let plantRadius = assets.kinds.map { kind -> Float in
    for (prefix, share) in [
      ("fern", 0.62), ("deerfern", 0.7), ("salal", 0.75), ("berry", 0.6), ("huckle", 0.6), ("young", 0.6),
      ("grass", 0.8), ("sorrel", 0.7), ("blade", 0.7),
    ] as [(String, Float)] where kind.name.hasPrefix(prefix) {
      return share * max(kind.high.x - kind.low.x, kind.high.y - kind.low.y) / 2
    }
    return 0
  }
  let isTiny = assets.kinds.map { $0.name.hasPrefix("sorrel") || $0.name.hasPrefix("blade") }
  let objects = assets.objects.contents().bindMemory(to: PlacedObject.self, capacity: assets.count)
  for index in 0..<assets.count {
    let object = objects[index]
    let radius = plantRadius[Int(object.kind)] * object.scale
    if radius <= 0 { continue }
    let column = Int((object.x + 256) / cell)
    let row = Int((object.y + 256) / cell)
    let reach = Int(radius / cell) + 1
    for dy in -reach...reach {
      for dx in -reach...reach where column + dx >= 0 && row + dy >= 0 && column + dx < side && row + dy < side {
        let distance = Float(dx * dx + dy * dy).squareRoot() * cell
        if distance < radius + 0.12 {
          overgrown[(row + dy) * side + column + dx] += isTiny[Int(object.kind)] ? 0.25 : 1
        }
      }
    }
  }
  // fallen branches are not solid, so keep well clear of them
  for index in 0..<assets.count {
    let object = objects[index]
    let kind = assets.kinds[Int(object.kind)]
    if !kind.name.hasPrefix("twig") { continue }
    let turn = simd_normalize(
      simd_quatf(
        ix: Float(object.rotation.x), iy: Float(object.rotation.y), iz: Float(object.rotation.z),
        r: Float(object.rotation.w)))
    let along = turn.act(F3(0, 1, 0)) * kind.high.y * object.scale
    let middle = F2(object.x, object.y)
    let reach = Int(simd_length(along) / cell) + 3
    let column = Int((object.x + 256) / cell)
    let row = Int((object.y + 256) / cell)
    for dy in -reach...reach {
      for dx in -reach...reach where column + dx >= 0 && row + dy >= 0 && column + dx < side && row + dy < side {
        let fromMiddle =
          F2(Float(column + dx) * cell - 256 + cell / 2, Float(row + dy) * cell - 256 + cell / 2) - middle
        let flat = F2(along.x, along.y)
        let nearest = clamp(simd_dot(fromMiddle, flat) / max(simd_dot(flat, flat), 1e-4), -1, 1)
        if simd_distance(fromMiddle, flat * nearest) < 0.52 { overgrown[(row + dy) * side + column + dx] += 3 }
      }
    }
  }
  // everywhere a toy can walk to, starting from the trails
  let trails = (assets.world["trails"] as! [[[NSNumber]]]).map { $0.map { F2($0[0].floatValue, $0[1].floatValue) } }
  var reachable = [Bool](repeating: false, count: side * side)
  var waiting: [Int] = []
  for trail in trails {
    for place in trail {
      let square = squareAt(place.x, place.y)
      if !reachable[square] {
        reachable[square] = true
        waiting.append(square)
      }
    }
  }
  var index = 0
  while index < waiting.count {
    let square = waiting[index]
    index += 1
    let column = square % side
    let row = square / side
    for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
      let newColumn = column + dx
      let newRow = row + dy
      if newColumn < 4 || newRow < 4 || newColumn > side - 5 || newRow > side - 5 { continue }
      let neighbour = newRow * side + newColumn
      if reachable[neighbour] || heights[neighbour] - heights[square] > 0.24
        || heights[square] - heights[neighbour] > 0.6 || heights[neighbour] < 0.0
      {
        continue
      }
      reachable[neighbour] = true
      waiting.append(neighbour)
    }
  }
  print("reachable:", Float(waiting.count) / 16, "square metres")
  var random = SystemRandom(7)
  func between(_ low: Float, _ high: Float) -> Float { low + (high - low) * random.next() }
  let mix0 = [UInt8](try! Data(contentsOf: assets.folder.appendingPathComponent("splat0.bin")))
  let mix1 = [UInt8](try! Data(contentsOf: assets.folder.appendingPathComponent("splat1.bin")))

  struct Candidate {
    var place: F2
    var good: Float  // how nice it is
    var sea: Float  // metres from the sea
    var snug: Float  // metres to the nearest log or trunk
    var trail: Float  // metres from the trail
    var wet: Float  // 1 near the creek
  }
  var candidates: [Candidate] = []
  // try very many random places and judge each one
  for _ in 0..<420000 {
    let place = F2(between(-190, 246), between(-246, 246))
    let square = squareAt(place.x, place.y)
    if !reachable[square] || blocked[square] { continue }
    let sea = place.x - assets.land.shoreX(place.y)
    if sea < 9 { continue }
    let ground = assets.land.at(place.x, place.y)
    if ground < 0.12 { continue }
    // flat enough for two toys, and room to stand
    var fits = true
    var snug: Float = 9
    let reach = 7
    for dy in -reach...reach {
      for dx in -reach...reach {
        let near = square + dy * side + dx
        if near < 0 || near >= side * side {
          fits = false
          continue
        }
        let distance = Float(dx * dx + dy * dy).squareRoot() * cell
        if blocked[near] {
          snug = min(snug, distance)
          if distance < 0.40 { fits = false }
        } else if distance < 0.55 && (abs(heights[near] - ground) > 0.10 + 0.36 * distance || !reachable[near]) {
          fits = false
        }
      }
    }
    if !fits || creek.at(F3(place.x, place.y, 0), 0.6) != nil { continue }
    var toTrail: Float = 1e9
    for trail in trails {
      for point in stride(from: 0, to: trail.count, by: 2) {
        toTrail = min(toTrail, simd_distance(trail[point], place))
      }
    }
    if toTrail < 0.9 { continue }
    let creekNear: Float = creek.at(F3(place.x, place.y, 0), 5) != nil ? 1 : 0
    var bushes: Float = 0
    for dy in -2...2 { for dx in -2...2 { bushes += overgrown[square + dy * side + dx] / 25 } }
    // open, but beside something, and not far from the trail
    let good =
      -min(3, overgrown[square] * 1.6 + bushes * 2.4) + (snug < 1.2 ? 0.8 : 0) + exp(-pow((toTrail - 3.5) / 5, 2)) * 1.3
      + between(0, 0.8)
    candidates.append(Candidate(place: place, good: good, sea: sea, snug: snug, trail: toTrail, wet: creekNear))
  }
  // the best ones first; each keeps its distance from those already chosen
  candidates.sort { $0.good > $1.good }
  print("candidates:", candidates.count)
  var results: [[NSNumber]] = []
  var placed: [(F2, Int)] = []
  var count = [Int](repeating: 0, count: 8)
  for candidate in candidates {
    let forest =
      candidate.place.x > -4
      && mix1[
        ((clamp(Int((candidate.place.y + 256) * 4), 0, 2047)) * 2048
          + clamp(Int((candidate.place.x + 256) * 4), 0, 2047)) * 4] < 60
    let apart: Float = !forest ? 9.5 : candidate.trail < 14 ? 10.5 : 15
    var nearestSame = [Float](repeating: 99, count: 8)
    var free = true
    for (place, kind) in placed {
      let distance = simd_distance(place, candidate.place)
      if distance < apart {
        free = false
        break
      }
      nearestSame[kind] = min(nearestSame[kind], distance)
    }
    if !free { continue }
    let pixel =
      ((clamp(Int((candidate.place.y + 256) * 4), 0, 2047)) * 2048 + clamp(Int((candidate.place.x + 256) * 4), 0, 2047))
      * 4
    let moss = Float(mix0[pixel + 1]) / 255
    // how well each kind likes it here
    var suits = [Float](repeating: 0, count: 8)
    if forest {
      suits[0] = 1
      suits[1] = 0.8
      suits[2] = 0.8 + 0.3 * moss
      suits[3] = 0.75 + candidate.wet * 1.2
      suits[4] = candidate.snug < 1.3 ? 1.1 : 0.6
      suits[5] = candidate.sea < 75 ? 0.8 : 0
    } else {
      suits[6] = candidate.sea < 20 ? 1.3 : 0
      suits[7] = candidate.sea > 15 && candidate.sea < 42 ? 1 : 0
      suits[5] = candidate.sea > 32 ? 1.2 : 0
      if candidate.sea > 70 { continue }
    }
    // take the kind that likes it most and doesn't grow nearby already
    var chosen = -1
    var best: Float = 0
    for kind in 0..<8 where suits[kind] > 0 {
      let score = suits[kind] * (0.35 + min(1, nearestSame[kind] / 34)) * between(0.8, 1.2)
      if score > best {
        best = score
        chosen = kind
      }
    }
    if chosen < 0 { continue }
    placed.append((candidate.place, chosen))
    count[chosen] += 1
    results.append([
      chosen as NSNumber, NSNumber(value: (Double(candidate.place.x) * 1000).rounded() / 1000),
      NSNumber(value: (Double(candidate.place.y) * 1000).rounded() / 1000),
      NSNumber(value: (Double(between(0, 6.283)) * 1000).rounded() / 1000),
      NSNumber(
        value: (Double(between(0.94, 1.14) * [1, 1, 1, 1.12, 1.15, 1.25, 1.1, 1.05][chosen]) * 1000).rounded() / 1000),
    ])
  }
  try! JSONSerialization.data(withJSONObject: results).write(to: URL(fileURLWithPath: output))
  print("placed", placed.count, count)
  // how far it is to food from everywhere on the trails
  var worst: Float = 0
  var sum: Float = 0
  var samples = 0
  for trail in trails {
    for place in trail {
      let distance = placed.map { simd_distance($0.0, place) }.min()!
      worst = max(worst, distance)
      sum += distance
      samples += 1
    }
  }
  print(
    String(
      format: "from the trail the nearest food is %.1f m away on average, %.1f at most", sum / Float(samples), worst))
}

struct SystemRandom {
  var state: UInt64
  init(_ seed: UInt64) { state = seed &* 0x9E3779B97F4A7C15 }

  mutating func next() -> Float {
    state ^= state << 13
    state ^= state >> 7
    state ^= state << 17
    return Float(state >> 40) / 16777216
  }
}
