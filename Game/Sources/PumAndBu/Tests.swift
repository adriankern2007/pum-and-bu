// Tests that play the game without drawing it, as fast as the Mac can.

import Foundation
import Metal
import simd

/// --test toys: walks both toys along a trail, on the real ground, and counts how often they fall or get stuck.
/// --trail, --from and --to choose the way, --who the leader, --sec how long, --run 1 makes them run.
func testWalking() {
  let queue = dev.makeCommandQueue()!
  let loaded = Assets(dev, queue, assets)
  let solids = Solids(loaded)
  let sim = ToySim(solids, assets.appendingPathComponent("toys"))
  let trail = (loaded.world["trails"] as! [[[NSNumber]]])[Int(number("trail", 0))].map {
    F2($0[0].floatValue, $0[1].floatValue)
  }
  let who = Int(number("who", 0))
  let first = Int(number("from", 0))
  let end = min(trail.count, Int(number("to", 9999)))
  var falls = 0  // how often one had to be helped up
  var lying = 0  // frames one has been lying down
  var worst = 0.0
  var sum = 0.0
  var farthest: Float = 0
  var fallen = 0
  var next = first + 2
  var stuck = 0
  var last = 0  // the last frame with any progress
  var frames = 0
  sim.put(who, trail[first].x, trail[first].y, yaw: 0)
  sim.put(1 - who, trail[first].x - 0.4, trail[first].y, yaw: 0)
  let total = Int(number("sec", 60) * 60)
  for frame in 0..<total {
    let place = sim.state[who].center
    while next < trail.count - 1 && simd_distance(trail[next], F2(place.x, place.y)) < 0.7 {
      next += 1
      last = frame
    }
    if frame - last > 480 {
      stuck += 1
      last = frame
      next += 1
      print("stuck near", place)
    }
    if next >= end - 1 {
      frames = frame
      break
    }
    var control = Control()
    control.active = who
    control.stick = simd_normalize(trail[next] - F2(place.x, place.y))
    control.run = number("run", 0) > 0
    if sim.state[who].down || sim.state[1 - who].down {
      lying += 1
      if lying == 60 {
        control.jump = true
        falls += 1
        print(
          String(
            format: "  %@ down at (%.1f, %.1f), tilt %.2f", sim.state[who].down ? "leader" : "friend", place.x, place.y,
            sim.state[sim.state[who].down ? who : 1 - who].up.z))
      }
      if lying > 60 && lying < 120 { last = frame } else if lying >= 120 { lying = 0 }
    } else {
      lying = 0
    }
    let start = CFAbsoluteTimeGetCurrent()
    sim.kick(control, place + F3(-1, 0, 0.5), Float(frame) / 60, 1 / 60)
    sim.wait()
    let ms = (CFAbsoluteTimeGetCurrent() - start) * 1000
    if frame > 60 {
      worst = max(worst, ms)
      sum += ms
    }
    farthest = max(farthest, simd_distance(sim.state[0].center, sim.state[1].center))
    if sim.state[who].up.z < 0.4 { fallen += 1 }
    frames = frame
  }
  let place = sim.state[who].center
  print(
    String(
      format:
        "%@ reached point %d of %d in %.0f s, at (%.1f, %.1f, %.2f) on ground %.2f; friend at most %.1f m away; fallen %.0f%%; got up %d times; mended %d times; stuck %d times; %.1f ms a frame, worst %.0f",
      who == 0 ? "Bu" : "Pum", next, trail.count, Float(frames) / 60, place.x, place.y, place.z,
      solids.top(place.x, place.y, under: place.z + 0.1),
      farthest, Float(fallen) * 100 / Float(max(1, frames)), falls, sim.mended, stuck, sum / Double(max(1, frames)),
      worst))
}

/// --test forage: sniffs, follows the scent, eats, and does it again, from many places.
/// --mess 1 also interrupts: walks off, jumps, swaps, tips a toy over in the middle of things. --seed picks other places.
func testForaging() {
  let engine = Engine(dev, assets)
  let game = Game(engine)
  let mess = number("mess", 0) > 0
  var generator = SplitMix(UInt64(number("seed", 1)) &* 7919 &+ 3)

  func between(_ low: Float, _ high: Float) -> Float {
    low + (high - low) * Float(generator.next() >> 40) / Float(1 << 24)
  }
  let trails = engine.assets.world["trails"] as! [[[NSNumber]]]
  var counted = [String: Int]()
  var walks: [Float] = []
  var walkTimes: [Float] = []
  var hidden = 0
  var seen = 0
  var longestMs: Float = 0
  func count(_ what: String) { counted[what, default: 0] += 1 }
  let until = Int(number("sec", 300) * 60)
  var frame = 0

  func play(_ input: Game.Input) {
    _ = game.frame(1 / 60, input)
    frame += 1
    longestMs = max(longestMs, Float(game.sim.ms))
    for who in 0..<2 {
      let center = game.state[who].center
      if !(center.x + center.y + center.z).isFinite { count("broken numbers") }
    }
    let toy = game.state[game.who]
    if toy.mode == 2 && toy.stage > 1 && toy.stage < 7 && game.view.blend > 0.8 {
      seen += 1
      let mouth = game.food.lips[game.who].at(toy).place
      let toCamera = game.lastEye - mouth
      let friend = game.state[1 - game.who].center - mouth
      let along = clamp(simd_dot(friend, toCamera) / simd_dot(toCamera, toCamera), 0, 1)
      if along > 0.02 && simd_distance(friend, toCamera * along) < 0.10 { hidden += 1 }
    }
  }
  while frame < until {

    // set both down somewhere on a trail
    let trail = trails[options["trail"] != nil ? Int(number("trail", 0)) : Int(between(0, 0.999) * Float(trails.count))]
    let point = min(
      trail.count - 1, Int(number("from", 0) + between(0, 0.999) * (Float(trail.count) - number("from", 0))))
    let angle = between(0, 6.28)
    let x = trail[point][0].floatValue
    let y = trail[point][1].floatValue
    game.sim.put(0, x, y, yaw: angle)
    game.sim.put(1, x + 0.4 * cos(angle), y + 0.4 * sin(angle), yaw: angle)
    game.who = between(0, 1) < 0.5 ? 0 : 1
    for _ in 0..<50 { play(Game.Input()) }
    for _ in 0..<3 where frame < until {
      let me = game.who
      let eatenBefore = game.food.eaten.reduce(0, +)
      if game.state[me].down {
        var input = Game.Input()
        input.jump = true
        play(input)
        for _ in 0..<70 { play(Game.Input()) }
      }

      // sniff, and wait for the scent
      var input = Game.Input()
      input.sniff = true
      play(input)
      count("sniffs")
      game.food.scent = nil
      var waited = 0
      while game.food.scent == nil && waited < 260 {
        play(Game.Input())
        waited += 1
      }
      guard let scent = game.food.scent else {
        count("nothing smelled")
        print(
          "  no scent at", game.state[me].center, game.state[me].down ? "lying down" : "", "mode", game.state[me].mode)
        break
      }
      if scent.path.count > 1 {
        let food = game.food.spots[scent.spot].place
        let end = scent.path.last!
        if simd_distance(F2(food.x, food.y), F2(end.x, end.y)) > 1 && scent.length < 15 { count("scent ends early") }
      }
      if mess && between(0, 1) < 0.25 { for _ in 0..<Int(between(1, 40)) { play(Game.Input()) } }

      // follow it, as a player would
      let way = scent.path
      var ahead = 0
      waited = 0
      var lastProgress = 0
      var best: Float = 1e9
      let goal = game.food.spots[scent.spot].place
      while !game.prompt && waited < 60 * 40 {
        let place = F2(game.state[me].center.x, game.state[me].center.y)
        while ahead < way.count - 1 && simd_distance(F2(way[ahead].x, way[ahead].y), place) < 0.45 { ahead += 1 }
        let towards = ahead >= way.count - 1 ? F2(goal.x, goal.y) : F2(way[ahead].x, way[ahead].y)
        let direction = towards - place
        game.yaw = atan2(direction.y, direction.x)
        var input = Game.Input()
        input.stick = F2(0, 1)
        let distance = simd_distance(place, F2(goal.x, goal.y))
        if distance < best - 0.1 {
          best = distance
          lastProgress = waited
        }
        if waited - lastProgress > 90 && waited % 30 == 0 { input.jump = true }
        if game.state[me].down && waited % 40 == 0 { input.jump = true }
        play(input)
        waited += 1
      }
      if !game.prompt {
        count("never got there")
        print(
          "  could not reach", game.food.kinds[game.food.spots[scent.spot].kind].name, goal, "from",
          game.state[me].center,
          game.state[me].down ? "lying down" : "", "heading for", way[min(ahead, way.count - 1)], "way",
          way.enumerated().filter { $0.offset % 6 == 0 }.map {
            String(format: "%.1f %.1f %.2f", $0.element.x, $0.element.y, $0.element.z)
          }.joined(separator: " | "))
        break
      }

      // eat
      walks.append(scent.length)
      walkTimes.append(Float(waited) / 60)
      count("found")
      for _ in 0..<20 { play(Game.Input()) }
      var eat = Game.Input()
      eat.play = true
      if !game.prompt {
        count("slid away")
        continue
      }
      play(eat)
      play(Game.Input())
      play(Game.Input())
      if game.state[me].mode != 2 {
        count("E did nothing")
        continue
      }
      count("meals")
      waited = 0
      var friend = false
      let stopAt = mess && between(0, 1) < 0.6 ? Int(between(5, 520)) : 99999
      let trick = Int(between(0, 3.999))
      while game.state[me].mode == 2 && waited < 1500 {
        var input = Game.Input()
        if waited == stopAt {
          count(["walked off", "jumped", "swapped", "tipped over"][trick])
          if trick == 1 {
            input.jump = true
          } else if trick == 2 {
            input.swap = true
          } else if trick == 3 {
            game.sim.knock(me, between(0, 6))
          }
        }
        if waited >= stopAt && waited < stopAt + 30 && trick == 0 { input.stick = F2(0, 1) }
        play(input)
        waited += 1
        if game.state[1 - me].mode == 2 { friend = true }
      }
      if waited >= 1500 {
        count("meal never ended")
        print("  stuck eating", game.food.kinds[game.food.spots[scent.spot].kind].name, "stage", game.state[me].stage)
      }
      for _ in 0..<200 where game.state[1 - me].mode == 2 || waited < 5 { play(Game.Input()) }
      let eatenNow = game.food.eaten.reduce(0, +) - eatenBefore
      if stopAt > 9999 && eatenNow == 0 {
        count("nothing eaten")
        print(
          "  gave up on", game.food.kinds[game.food.spots[scent.spot].kind].name, goal, "at", game.state[me].center,
          "took",
          Float(waited) / 60)
      }
      if friend { count("friend joined") }
      if eatenNow > 1 { count("friend ate too") }
      for _ in 0..<30 { play(Game.Input()) }
    }
  }
  let kinds = zip(game.food.kinds, game.food.eaten).map { "\($0.0.name) \($0.1)" }.joined(separator: ", ")
  print(counted.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: ", "))
  print("eaten:", kinds)
  print(
    String(
      format:
        "%.0f s played; way %.1f m on average, %.1f s to walk; friend in front of the face %.1f%% of the close-up; mended %d; longest toy step %.0f ms",
      Float(frame) / 60, walks.reduce(0, +) / Float(max(1, walks.count)),
      walkTimes.reduce(0, +) / Float(max(1, walkTimes.count)),
      100 * Float(hidden) / Float(max(1, seen)), game.sim.mended, longestMs))
}

/// --test climb: walks to a tree, climbs it, sits on a limb, waits for the friend, jumps off and glides, over and over.
/// --mess 1 presses random keys instead once it is up there. --seed picks other trees, --near x,y only those around there.
/// --say 1 tells every change of pose. (tests.js has the same test for Windows.)
func testClimbing() {
  let engine = Engine(dev, assets)
  let game = Game(engine)
  let mess = number("mess", 0) > 0
  var generator = SplitMix(UInt64(number("seed", 1)) &* 7919 &+ 3)

  func between(_ low: Float, _ high: Float) -> Float {
    low + (high - low) * Float(generator.next() >> 40) / Float(1 << 24)
  }
  // the lowest limbs of all trees: which tree, and the first point of the limb
  let data = try! Data(contentsOf: assets.appendingPathComponent("climb.json"))
  let world = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
  let trees = (world["trees"] as! [[NSNumber]]).map { F3($0[1].floatValue, $0[2].floatValue, $0[3].floatValue) }
  let limbs = (world["limbs"] as! [[NSNumber]]).map { numbers in
    (foot: trees[numbers[0].intValue], root: F3(numbers[9].floatValue, numbers[10].floatValue, numbers[11].floatValue))
  }.filter { limb in
    if let near = options["near"]?.split(separator: ",").map({ Float($0)! }) {
      return simd_distance(F2(limb.root.x, limb.root.y), F2(near[0], near[1])) < 1
    }
    return limb.root.z - limb.foot.z < 3.4
  }

  var counted = [String: Int]()
  var frame = 0
  var glides: [Float] = []
  var longestMs = 0.0
  var lastBlind = -99
  var setDownAt = 0
  var posesBefore: [Int] = []
  func count(_ what: String) { counted[what, default: 0] += 1 }

  /// where both are and what they are doing, for the notes
  func describe(me: Int) -> String {
    let poses = ["on the ground", "climbing", "sitting", "gliding", "swinging"]
    let toys = [me, 1 - me].map { who -> String in
      let toy = game.state[who]
      return String(
        format: "%@ %@%@ at %.2f, %.2f, %.2f (%.2f above land)", who == 0 ? "Bu" : "Pum", poses[toy.pose],
        toy.down ? " lying down" : "", toy.center.x, toy.center.y, toy.center.z, toy.altitude)
    }
    let eye = game.lastEye
    return toys.joined(separator: "; ")
      + String(format: "; camera at %.2f, %.2f, %.2f, yaw %.2f, %.2f m away", eye.x, eye.y, eye.z, game.yaw, game.room)
  }

  func play(_ input: Game.Input) {
    _ = game.frame(1 / 60, input)
    frame += 1
    longestMs = max(longestMs, game.sim.lastMs)
    if options["say"] != nil && game.state.map(\.pose) != posesBefore {
      posesBefore = game.state.map(\.pose)
      print(String(format: "  %.2f s", Float(frame) / 60), describe(me: game.who))
    }
    for toy in game.state {
      if !(toy.center.x + toy.center.y + toy.center.z).isFinite { count("broken numbers") }
      if toy.center.z < engine.assets.land.at(toy.center.x, toy.center.y) - 0.05 { count("frames under the ground") }
    }
    if frame > setDownAt + 30 && game.forest.blocks(game.lastEye, 0) {
      count("frames with the camera in a trunk")
      if frame - lastBlind > 60 { print("  camera in a trunk:", describe(me: game.who)) }
      lastBlind = frame
    }
  }

  /// plays on like this until something is true; false if that takes too long
  func play(_ seconds: Float, _ input: Game.Input, until isDone: () -> Bool = { false }) -> Bool {
    for _ in 0..<Int(seconds * 60) {
      if isDone() { return true }
      play(input)
    }
    return isDone()
  }
  var nothing = Game.Input()
  nothing.stick = F2()
  var ahead = nothing
  ahead.stick = F2(0, 1)

  while frame < Int(number("sec", 120) * 60) {
    let limb = limbs[Int(between(0, 0.9999) * Float(limbs.count))]
    let me = between(0, 1) < 0.5 ? 0 : 1
    let friend = 1 - me
    game.who = me
    // some way in front of the limb's side of the trunk, looking at it
    let out = atan2(limb.root.y - limb.foot.y, limb.root.x - limb.foot.x) + between(-0.4, 0.4)
    let start = F2(limb.foot.x, limb.foot.y) + F2(cos(out), sin(out)) * 1.7
    game.sim.put(me, start.x, start.y, yaw: out + .pi)
    game.sim.put(friend, start.x + 0.4 * cos(out + 1.3), start.y + 0.4 * sin(out + 1.3), yaw: out + .pi)
    game.yaw = out + .pi
    setDownAt = frame
    _ = play(0.7, nothing)
    count("trees")
    if !play(5, ahead, until: { game.state[me].tip == 1 }) {
      count("never reached the trunk")
      print("  never reached the trunk of", limb.foot, describe(me: me))
      continue
    }
    var jump = ahead
    jump.jump = true
    play(jump)
    if !play(1, ahead, until: { game.state[me].pose == 1 }) {
      count("no grip")
      print("  no grip:", describe(me: me))
      continue
    }
    if mess {
      var input = Game.Input()
      for step in 0..<900 {
        if step % 25 == 0 {
          input = Game.Input()
          input.stick = F2(between(-1, 1), between(-0.6, 1.4))
          input.run = between(0, 1) < 0.4
          input.held = between(0, 1) < 0.5
          input.jump = between(0, 1) < 0.3
          input.swap = between(0, 1) < 0.08
          input.sniff = between(0, 1) < 0.08
          input.play = between(0, 1) < 0.15
          if between(0, 1) < 0.04 { game.sim.knock(game.who, 1) }
        }
        play(input)
        (input.jump, input.swap, input.sniff, input.play) = (false, false, false, false)
      }
      continue
    }
    // up to the limb; if it was only a stone or it slipped off, press jump again, as you would
    var hasLimb = false
    for _ in 0..<4 where !hasLimb {
      hasLimb = play(14, ahead, until: { game.state[me].pose == 2 || game.state[me].pose == 0 && game.state[me].tip == 1 })
        && game.state[me].pose == 2
      if !hasLimb { play(jump) }
    }
    if !hasLimb {
      count("found no limb")
      print("  no limb at", limb.root, describe(me: me))
      continue
    }
    count("sat down")
    if play(9, nothing, until: { game.state[friend].pose == 2 }) { count("friend came up") }
    _ = play(3, nothing)
    // it may lean, wobble and even hang upside down for fun, but it has to stay on the limb
    if game.state[me].pose != 2 {
      count("fell off the limb")
      print("  fell off the limb:", describe(me: me), "tilt", game.state[me].up.z)
    }

    // off it goes, away from the trunk
    let from = game.state[me].center
    var leap = Game.Input()
    leap.stick = F2(0, -1)
    leap.held = true
    leap.jump = true
    play(leap)
    leap.jump = false
    if !play(1.5, leap, until: { game.state[me].pose == 3 }) {
      count("did not glide")
      print("  did not glide:", describe(me: me), "from", from)
      continue
    }
    count("glided")
    leap.stick = F2()
    if !play(12, leap, until: { game.state[me].pose != 3 }) { count("never came down") }
    let far = simd_distance(from, game.state[me].center)
    glides.append(far)
    if game.state.contains(where: \.down) {
      count("toppled over")
      var help = nothing
      help.jump = true
      play(help)
    }
    count(["landed", "caught a trunk", "landed on a limb", "still in the air", "landed on a limb"][game.state[me].pose])
    if play(12, nothing, until: { simd_distance(game.state[0].center, game.state[1].center) < 1.5 }) {
      count("friend followed")
    } else {
      print("  friend stayed behind:", describe(me: me))
    }
  }
  print(counted.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: ", "))
  print(
    String(
      format: "%.0f s played; glided %.1f m on average, at most %.1f m; mended %d; toys %.1f ms a frame, at most %.0f ms",
      Float(frame) / 60, glides.reduce(0, +) / Float(max(1, glides.count)), glides.max() ?? 0, game.sim.mended,
      game.sim.ms, longestMs))
}
