// What you do and what happens: steering, the camera, swapping toys, sniffing and eating, and everything that flies up
// when a toy lands, bites or falls into the water. `frame` is called once for every picture.

import Foundation
import simd

/// What you do and what happens: steering, the camera, swapping toys, plants being pushed, bits flying.
final class Game {
  /// What keys, mouse and controller say in this frame.
  struct Input {
    var stick = F2()  // x: to the right, y: ahead
    var look = F2(), zoom: Float = 0
    var run = false, jump = false, play = false, swap = false, sniff = false
    var held = false  // the jump key is down
  }

  let engine: Engine, solids: Solids, forest: Forest, sim: ToySim, art: ToyArt, food: Forage
  var who = 0  // the toy you play: 0 Bu, 1 Pum
  var time: Float = 20
  var state: [ToyState]  // how both toys are doing
  var started = false

  // --- the camera
  var yaw: Float = .pi, pitch: Float = 0.24  // which way you look
  var distance: Float = 1.10  // how far away you would like it…
  var room: Float = 1.10  // …and how far away there is room for it
  var aim = F3(), aimZ: Float = 0  // the point it looks at, following the toy softly
  var glide: Float = 1, glideFrom = F3()  // 0 to 1 while it glides over to the other toy
  var quiet: Float = 9  // seconds since the mouse was moved
  var fov: Float = 52
  var loft: Float = 0  // 0 on the ground … 1 up in a tree or in the air: then the camera follows its height, too
  private var climbSide: Float = 0  // the side from which the camera watches a climb: -1 or 1, 0 while nobody climbs
  var soar: Float = 0  // 0 … 1 while it glides: the camera hangs back behind it
  var hold: Float = 0  // 0 … 1 while it climbs
  private var sits: Float = 0  // 0 … 1 while it sits on a limb
  private var squeezed: Float = 0  // seconds that something has kept the camera close while it climbs
  private var climbPace: Float = 0  // how fast it gets up the trunk, over several hops, in metres a second
  var lastEye = F3()
  var dryHeight: Float = -99  // never dip into the water: the lowest height for the lens
  var view = View()
  var moved: Float = 0  // seconds you have walked so far
  private var settling = 0  // frames until everything has settled after being set down

  // --- told to the window and the sound
  var onSwap: ((Int) -> Void)?
  var onSmell: ((Int, Float) -> Void)?  // kind of food, how far
  var onFed: ((Int, Int) -> Void)?  // who, kind of food
  var heard: (([Say]) -> Void)?
  var landed: ((Int, Float, Int) -> Void)?  // who, how hard, on what
  var sloshing: ((Int, Float) -> Void)?

  // --- water, for each toy
  var wetness: [Float] = [0, 0]  // how soaked its fur is
  private var water: [(z: Float, flow: F2)?] = [nil, nil]  // the water where it is, if any
  private var waterLevel: [Float] = [-99, -99], depth: [Float] = [0, 0]
  private var splashPause: [Float] = [0, 0], sloshPause: [Float] = [0, 0], dropsDue: [Float] = [0, 0]
  var drops: [F4] = []  // rings to make on the water in this frame

  // --- sniffing and eating
  var trail: Forage.Trail?  // the way to the food, while it is being worked out
  var lead: F3?  // where to turn the nose
  var smelledAt: Float = -99  // when it last smelled something
  var inviteAt: Float = -1  // when to ask the friend to the meal
  var prompt = false  // something to eat within reach: shows "E  eat"
  private(set) var hint = ""  // what a key would do now, for the screen
  private var tipFor = 0, tipTime: Float = 0  // for how long the space bar has had this use
  private var crumbsFor: [Float] = [0, 0]  // how much of the meal has already made crumbs

  // --- small things in the air
  var bits: [Mote] = []
  private var wasTouching = [false, false], fallSpeed: [Float] = [0, 0]

  struct Mote {
    var place: F3, velocity: F3, size: Float
    var turn: Float, spin: Float
    var kind: Float  // see `FlyingBit`
    var shade: Float, life: Float, age: Float = 0
    var sway: Float = 0  // drifts down like a leaf
    var floor: Float = -99  // height of the water it falls back into
    var splash = false  // makes a ring there
  }

  /// The camera steps round to look at a face, or along the scent, and hands itself back.
  struct View {
    var blend: Float = 0, blendSpeed: Float = 0  // 0 your own view … 1 this one
    var yaw: Float = 0, pitch: Float = 0, distance: Float = 0.6, fov: Float = 44, aim = F3()
    var face: Float = 0  // which way the toy looks
    var angle: Float = 0.9  // where to stand: this far round from its front
    var lift: Float = 0  // higher up, to see over the friend
    var side: Float = 1
    var brighter: Float = 1
    var due: Float = 0  // seconds until it looks for a better place
    var kind = 0, kindBefore = 0  // 1 sniffing, 2 eating
    var off = false  // you moved the mouse: leave the camera alone
  }

  init(_ engine: Engine) {
    self.engine = engine
    solids = Solids(engine.assets)
    forest = Forest(engine.assets.folder)
    sim = ToySim(solids, engine.assets.folder.appendingPathComponent("toys"))
    art = ToyArt(engine, sim.info)
    engine.toys = art
    food = Forage(engine, solids, art)
    engine.food = food
    state = sim.state
    start(number("at", 0))
  }

  /// begin some way along the main trail
  func start(_ point: Float) {
    let trail = (engine.assets.world["trails"] as! [[[NSNumber]]])[0].map { F2($0[0].floatValue, $0[1].floatValue) }
    let index = clamp(Int(point), 1, trail.count - 3)
    let place = trail[index]
    let direction = simd_normalize(trail[index + 2] - place)
    go(place, direction)
  }

  /// set both down side by side, facing the camera
  func go(_ place: F2, _ direction: F2) {
    yaw = atan2(direction.y, direction.x)
    let aside = F2(-direction.y, direction.x) * 0.17
    sim.put(0, place.x + aside.x, place.y + aside.y, yaw: yaw + .pi * 0.85)
    sim.put(1, place.x - aside.x, place.y - aside.y, yaw: yaw - .pi * 0.85)
    state = sim.state
    for toy in 0..<2 {
      state[toy].ground = solids.top(state[toy].center.x, state[toy].center.y, under: state[toy].center.z)
    }
    aim = lookPoint(who)
    aimZ = aim.z
    glide = 1
    loft = 0
    soar = 0
    hold = 0
    sits = 0
    climbPace = 0
    room = distance
    started = false
  }

  /// the point the camera looks at: a little above the toy, and it doesn't follow every hop
  func lookPoint(_ toy: Int) -> F3 {
    let now = state[toy]
    let low = now.ground + 0.13 + clamp(now.center.z - now.ground - 0.10, 0, 1.2) * 0.35
    return F3(now.center.x, now.center.y, mix(low, now.center.z + 0.05, loft))
  }

  func frame(_ realSeconds: Float, _ input: Input) -> Shot {
    // a slow frame counts as at most 1/20 s, so nothing jumps
    let seconds = clamp(realSeconds, 1.0 / 240, 1.0 / 20)
    sim.wait()
    state = sim.state
    heard?(sim.says)
    if !started { settling = 3 }
    started = true
    let first = settling > 0
    settling -= 1
    // the other toy, please
    if input.swap {
      let old = aim
      who = 1 - who
      glideFrom = old - lookPoint(who)
      glideFrom.z = 0
      glide = 0
      onSwap?(who)
    }

    // --- the camera swings round your toy
    let sniffs = sniffing(input)
    let order = mealOrders(input)
    findHint(state[who], seconds)
    steerCamera(input, seconds, first)
    let turned = simd_length(input.look)
    if turned > 0 { quiet = 0 } else { quiet += seconds }
    yaw -= input.look.x
    pitch = clamp(pitch + input.look.y, -0.22, 1.25)
    distance = clamp(distance * exp(input.zoom), 0.45, 4.5)
    let push = min(1, simd_length(input.stick))
    let ahead = F2(cos(yaw), sin(yaw))
    let right = F2(ahead.y, -ahead.x)
    let way = right * input.stick.x + ahead * input.stick.y
    if push > 0.1 { moved += seconds }
    // while you leave the mouse alone it turns slowly into the direction you walk
    if quiet > 1.2 && push > 0.3 {
      yaw -= input.stick.x * seconds * 0.50 * min(1, quiet - 1.2) * (input.stick.y < -0.3 ? 0.3 : 1)
    }
    let toy = state[who]
    followIntoTheTrees(toy, seconds)
    let goal = lookPoint(who)
    // while it climbs, the camera follows the climb and not every single hop: so you can see the hops
    let follow = ease(first ? 1e3 : 10 - 6 * hold, seconds)
    // in a tree the camera keeps its height while the toy hops, or you would not see the hops
    let steady = max(hold, sits)
    climbPace += (toy.velocity.z * steady - climbPace) * ease(3.5, seconds)
    aim.x += (goal.x - aim.x) * (glide < 1 ? 1 : follow)
    aim.y += (goal.y - aim.y) * (glide < 1 ? 1 : follow)
    aimZ += mix(toy.velocity.z * loft * 0.8, climbPace, steady) * seconds
    aimZ += (goal.z - aimZ) * ease(first ? 1e3 : mix(5 + 5 * loft, 3, steady), seconds)
    let behind = mix(9, 0.10, steady)  // at most so far, or it leaves the picture on the way down
    aimZ = min(max(aimZ, goal.z - behind), goal.z + behind)
    aim.z = aimZ
    if glide < 1 {
      glide = min(1, glide + seconds / 0.85)
      let rest = 1 - smooth(0, 1, glide)
      aim.x = goal.x + glideFrom.x * rest
      aim.y = goal.y + glideFrom.y * rest
    }
    let blend = smooth(0, 1, view.blend)
    let yawNow = yaw + wrap(view.yaw - yaw) * blend
    let pitchNow = mix(pitch, view.pitch, blend)
    let wanted =
      mix(distance * (1 + 0.22 * soar - 0.35 * hold), min(distance, view.distance), blend) * (1 + 0.35 * sin(.pi * glide) * (glide < 1 ? 1 : 0))
    let backwards = F3(-cos(yawNow) * cos(pitchNow), -sin(yawNow) * cos(pitchNow), sin(pitchNow))
    let pivot = aim + F3(0, 0, 0.05) + (view.aim - aim - F3(0, 0, 0.05)) * blend * 0.85 + toy.wall * 0.14 * hold
    let shady = max(0, simd_dot(F2(-backwards.x, -backwards.y), simd_normalize(F2(engine.sunDir.x, engine.sunDir.y))))
    // a face with the sun behind it needs a longer exposure
    view.brighter += ((1 + 0.75 * shady * blend) - view.brighter) * ease(2.5, seconds)
    engine.portrait = view.brighter
    // --- is something in the way? Then come closer
    var clear = wanted
    let steps = 16
    for step in 1...steps {
      let point = pivot + backwards * (wanted * Float(step) / Float(steps))
      if solids.top(point.x, point.y, under: point.z + 0.02) + 0.05 > point.z || forest.blocks(point, 0.05) {
        clear = max(0.30, wanted * (Float(step) - 1.2) / Float(steps))
        break
      }
    }
    room += (clear - room) * ease(first ? 1e3 : clear < room ? 16 : 2.4, seconds)
    func inside(_ point: F3) -> Bool {
      solids.top(point.x, point.y, under: point.z + 0.02) + 0.03 > point.z || forest.blocks(point, 0.03)
    }
    var lift: Float = 0
    while room > 0.24 && inside(pivot + backwards * room) { room -= 0.04 }
    if room < 0.45 { lift = (0.45 - room) * 0.9 }
    var eye = pivot + backwards * room + F3(0, 0, lift)
    // a hand-held camera is never quite still
    let sway = F3(sin(time * 0.61), sin(time * 0.47 + 1), sin(time * 0.83 + 2)) * 0.0022
    eye += sway
    eye.z = max(eye.z, engine.assets.land.at(eye.x, eye.y) + 0.07)
    // keep the lens out of the water
    if let surface = sim.waves.at(eye, time, sim.creek) {
      dryHeight +=
        (surface.z + 0.16 - dryHeight) * (dryHeight < -50 ? 1 : ease(surface.z + 0.16 > dryHeight ? 9 : 2, seconds))
      eye.z = max(eye.z, dryHeight, surface.z + 0.06)
    } else {
      dryHeight = -99
    }
    let speed = simd_length(F2(toy.velocity.x, toy.velocity.y))
    lastEye = eye
    fov += ((toy.pose == 3 ? 61 : input.run && speed > 1 ? 57 : 52) - fov) * ease(2.5, seconds)

    // --- water soaks in, then slowly dries
    for toy in 0..<2 {
      let soaking = state[toy].wet
      wetness[toy] =
        soaking > 0.1 ? min(1, wetness[toy] + seconds * 1.4 * soaking) : max(0, wetness[toy] - seconds / 45)
    }
    water = state.map { sim.waves.at($0.center, time, sim.creek) }
    waterLevel = water.map { $0?.z ?? -99 }
    drops = []
    splashes(seconds)
    makeCrumbs()
    moveBits(seconds)

    // --- hand it all to the renderer
    var shot = Shot()
    shot.camera.eye = eye
    shot.camera.target = aim + F3(0, 0, 0.045) + (view.aim - aim - F3(0, 0, 0.045)) * blend * 0.85
    shot.camera.fov = mix(fov, view.fov, blend)
    shot.focus = toy.center + (view.aim - toy.center) * blend * 0.6
    shot.time = time
    shot.dt = seconds
    shot.cut = first
    for each in state {
      for ball in each.balls { shot.balls.append(Ball(placeAndRadius: ball, velocity: F4(each.velocity, 0))) }
    }
    shot.toyCenters = [F4(toy.center, 1), F4(state[1 - who].center, 1)]
    shot.toyVelocities = [F4(toy.velocity, waterLevel[who]), F4(state[1 - who].velocity, waterLevel[1 - who])]
    shot.drops = drops
    art.set(state, wet: wetness, eye: eye, cut: first)
    food.update(self, seconds, eye)
    food.prepare(state, eye: eye, look: simd_normalize(shot.camera.target - eye), cut: first)

    // --- and while this frame is drawn, the stuffing works out the next one
    var control = Control()
    control.active = who
    control.stick = way * (simd_length(way) > 1 ? 1 / simd_length(way) : 1)
    control.rawStick = input.stick
    control.held = input.held
    control.run = input.run
    control.jump = input.jump
    control.play = input.play && order[who] == nil
    control.sniff = sniffs
    control.quick = time - smelledAt < 14
    control.lead = lead
    control.eat = order
    time += seconds
    sim.kick(control, eye, time, seconds)
    return shot
  }

  // --- up in the trees

  /// While it climbs, the camera comes round to look at the trunk; while it glides, it hangs behind. The mouse still
  /// turns it whenever you like.
  private func followIntoTheTrees(_ toy: ToyState, _ seconds: Float) {
    let isHigh = toy.pose != 0 || toy.altitude > 1.0
    loft += ((isHigh ? 1 : 0) - loft) * ease(isHigh ? 7 : 3, seconds)
    soar += ((toy.pose == 3 ? 1 : 0) - soar) * ease(1.8, seconds)
    hold += ((toy.pose == 1 ? 1 : 0) - hold) * ease(4, seconds)
    sits += ((toy.pose == 2 ? 1 : 0) - sits) * ease(4, seconds)
    let isSqueezed = room < 0.55 && room < distance * 0.7  // the trunk is in the way: get out from behind it
    if toy.pose != 1 || quiet < 0.5 { climbSide = 0 }  // chosen anew for the next climb, or after you have looked around
    if quiet < 0.5 { return }
    if toy.pose == 1 || (toy.pose == 2 || toy.pose == 4) && isSqueezed {
      let towardsTrunk = atan2(-toy.wall.y, -toy.wall.x)
      if toy.pose == 1 {
        // almost square from the side: that shows the hops and the face, and not just its back
        squeezed = isSqueezed ? squeezed + seconds : 0
        if climbSide == 0 || squeezed > 0.5 {
          climbSide = freeSide(toy, towardsTrunk)
          squeezed = 0
        }
        yaw += wrap(towardsTrunk + 1.4 * climbSide - yaw) * ease(isSqueezed ? 6 : 2.8, seconds)
        pitch += (0.26 - pitch) * ease(1.6, seconds)
      } else {
        let aside: Float = wrap(yaw - towardsTrunk) > 0 ? 0.42 : -0.42
        yaw += wrap(towardsTrunk + aside - yaw) * ease(6, seconds)
        pitch += (0.02 - pitch) * ease(1.2, seconds)
      }
    } else if toy.pose == 3 && simd_length(F2(toy.velocity.x, toy.velocity.y)) > 0.8 {
      yaw += wrap(atan2(toy.velocity.y, toy.velocity.x) - yaw) * ease(1.9, seconds)
      pitch += (0.46 - pitch) * ease(1.5, seconds)
    } else if toy.pose == 0 && (forest.blocks(lastEye, 0.06) || toy.down && isSqueezed) {
      // on the ground with a trunk in its back, or lying there with the camera pressed against it:
      // round to the side that is free
      func isFree(_ turn: Float) -> Bool {
        let behind = F3(cos(yaw + turn), sin(yaw + turn), 0) * -0.6
        return !forest.blocks(aim + behind + F3(0, 0, 0.6), 0.1)
      }
      yaw += (!isFree(0.8) && isFree(-0.8) ? -1.6 : 1.6) * seconds
    }
  }

  /// From which side to watch a climb: the one where the camera already is, unless something stands there.
  private func freeSide(_ toy: ToyState, _ towardsTrunk: Float) -> Float {
    let here: Float = wrap(yaw - towardsTrunk) > 0 ? 1 : -1
    func isFree(_ side: Float) -> Bool {
      let look = towardsTrunk + 1.4 * side
      return [Float(0.4), 0.7, 1.0].allSatisfy { away in
        let eye = toy.center + F3(cos(look), sin(look), 0) * -away + F3(0, 0, 0.25)
        return !forest.blocks(eye, 0.12) && solids.top(eye.x, eye.y, under: eye.z) < eye.z - 0.1
      }
    }
    return !isFree(here) && isFree(-here) ? -here : here
  }

  /// "E  eat", or what the space bar would do. Jumping off a tree is only mentioned for the first few seconds up there.
  private func findHint(_ toy: ToyState, _ seconds: Float) {
    tipTime = toy.tip == tipFor ? tipTime + seconds : 0
    tipFor = toy.tip
    switch toy.tip {
    case _ where prompt: hint = "E  eat"
    case 1: hint = "Space  climb"
    case 2: hint = "Space  sit on the branch"
    case 3: hint = tipTime < 5 ? "Space  jump off,  then hold it to glide" : ""
    case 4: hint = "hold Space  glide"
    default: hint = ""
    }
  }

  // --- sniffing

  /// The nose works while a way to the food is found, then the scent shows it. True in the frame it begins.
  private func sniffing(_ input: Input) -> Bool {
    let toy = state[who]
    var begins = false
    if input.sniff && !toy.down && toy.mode == 0 && toy.pose == 0 {
      let place = toy.center
      trail = food.followNose(place)
      lead = nil
      begins = true
      food.scent?.fade = 0.999
    }
    if let found = trail, found.ready, lead == nil, !begins {
      if let (spot, way) = found.found {
        // turn the nose towards a point 1.6 m along the way, not straight at the food
        var length: Float = 0
        var turnTo = way.last ?? food.spots[spot].place
        for step in 1..<max(1, way.count) {
          length += simd_distance(way[step - 1], way[step])
          if length > 1.6 {
            turnTo = way[step]
            break
          }
        }
        lead = turnTo
      } else {
        trail = nil
      }
    }
    if let found = trail, let (spot, way) = found.found, let turnTo = lead, toy.mode == 1 && toy.stage >= 1 {
      let mouth = food.lips[who].at(toy)
      food.layScent(mouth.place + mouth.forward * 0.03, (spot, way), time)
      smelledAt = time
      trail = nil
      yaw = atan2(turnTo.y - toy.center.y, turnTo.x - toy.center.x)
      pitch = min(pitch, 0.30)
      var total: Float = 0
      for step in 1..<max(1, way.count) { total += simd_distance(way[step - 1], way[step]) }
      onSmell?(food.spots[spot].kind, total)
    }
    if var scent = food.scent {
      let arrived = simd_distance(state[who].center, food.spots[scent.spot].place) < 0.7
      if arrived || !food.ripe(scent.spot) || scent.fade < 1 {
        scent.fade -= 1.0 / 60
        food.scent = scent.fade <= 0 ? nil : scent
      } else if time - scent.born > 9 {
        food.scent = nil
      }
    }
    return begins
  }

  // --- eating

  /// E next to something ripe eats it, and a friend standing by helps itself.
  private func mealOrders(_ input: Input) -> [Order?] {
    var orders: [Order?] = [nil, nil]
    let toy = state[who]
    let nearby =
      toy.mode == 0 && toy.pose == 0 && !toy.down && food.bites[who].spot < 0
      ? food.nearest(toy.center, within: Forage.reach) : nil
    prompt =
      nearby != nil && simd_length(toy.velocity) < 2.5 && toy.center.z - toy.ground < 0.30
    if input.play, prompt, let nearby {
      orders[who] = food.claim(who, nearby.spot, nearby.slot, toy.center)
      art.stainColors[who] = food.kinds[food.spots[nearby.spot].kind].juice
      inviteAt = time + 0.55
    }
    let friend = 1 - who
    if inviteAt > 0 && time > inviteAt {
      if food.bites[who].spot < 0 {
        inviteAt = -1
      } else if state[friend].mode == 0 && state[friend].pose == 0 && !state[friend].down {
        if let share = food.share(friend, self) {
          orders[friend] = share
          art.stainColors[friend] = food.kinds[food.spots[food.bites[friend].spot].kind].juice
        }
        inviteAt = -1
      } else if time > inviteAt + 2 {
        inviteAt = -1
      }
    }
    return orders
  }

  // --- the camera's little moves

  /// While a toy sniffs or eats, the camera comes close and looks at its face. Any key or mouse movement ends that.
  private func steerCamera(_ input: Input, _ seconds: Float, _ first: Bool) {
    let toy = state[who]
    if toy.mode != 2 || toy.stage < 3 { view.face = atan2(toy.facing.y, toy.facing.x) }
    let facing = view.face
    var goal: Float = 0
    var stiffness: Float = 26
    var kind = 0
    if toy.mode == 1 { kind = 1 } else if toy.mode == 2 { kind = 2 }
    if kind != view.kind {
      if kind > 0 {
        view.off = false
        if view.blend < 0.05 || kind == 2 && view.kind == 0 {
          if kind == 1 { view.side = wrap(yaw - facing - .pi) > 0 ? 1 : -1 }
        }
      }
      view.kind = kind
    }
    let mouth = food.lips[who].at(toy).place

    func track(_ yaw: Float, _ pitch: Float, _ distance: Float, _ aim: F3, _ rate: Float) {
      if view.blend < 0.02 {
        view.yaw = yaw
        view.pitch = pitch
        view.distance = distance
        view.aim = aim
      } else {
        let share = ease(rate, seconds)
        view.yaw += wrap(yaw - view.yaw) * share
        view.pitch += (pitch - view.pitch) * share
        view.distance += (distance - view.distance) * share
        view.aim += (aim - view.aim) * ease(7, seconds)
      }
    }
    let middle = toy.center * 0.45 + mouth * 0.55
    if toy.mode == 1 && toy.stage == 0 {
      goal = 1
      stiffness = 20
      track(facing + .pi + view.side * 0.50, 0.10, 0.60, middle + F3(0, 0, 0.015), 3)
    }
    // Stand where nothing is in the way: not the friend, not the friend's place at the table, not a log.
    // Looks round for a better spot ten times a second.
    if toy.mode == 2 {
      let friend = state[1 - who]
      let itsBite = food.bites[1 - who]
      let mouthPlace = F2(mouth.x, mouth.y)
      let wantedAngle: Float = toy.stage < 4 ? 0.90 : 0.68

      /// how much something at this place covers the face, seen from this direction
      func hides(_ thing: F2, _ direction: F2) -> Float {
        let toThing = thing - mouthPlace
        let along = simd_dot(toThing, direction)
        if along < -0.05 { return 0 }
        return max(0, 0.23 - simd_distance(toThing, direction * clamp(along, 0, 0.7))) / 0.23
      }

      /// everything that speaks against standing there
      func bad(_ angle: Float) -> Float {
        let yaw = facing + .pi + angle
        let direction = F2(-cos(yaw), -sin(yaw))
        let coming = itsBite.spot >= 0 && friend.mode == 2 && friend.stage == 0
        var trouble = hides(F2(friend.center.x, friend.center.y), direction) * (coming ? 0.35 : 1.6)
        if coming { trouble += hides(food.standPlace[1 - who], direction) * 1.4 }
        for step in 1...6 {
          let point = mouthPlace + direction * Float(step) * 0.10
          trouble += max(0, solids.top(point.x, point.y, under: toy.ground + 0.35) - toy.ground - 0.04)
        }
        return trouble + abs(abs(angle) - wantedAngle) * 0.55 - simd_dot(
          direction, F2(engine.sunDir.x, engine.sunDir.y)) * 0.22
      }
      let fresh = view.kind != view.kindBefore
      view.kindBefore = view.kind
      view.due -= seconds
      if fresh || view.due < 0 {
        view.due = 0.1
        var best: (Float, Float) = (view.angle, fresh ? 1e9 : bad(view.angle) - 0.22)
        for step in -14...14 {
          let angle = Float(step) * 0.09
          let trouble =
            bad(angle) + (fresh ? abs(wrap(facing + .pi + angle - yaw)) * 0.10 : abs(angle - view.angle) * 0.10)
          if trouble < best.1 { best = (angle, trouble) }
        }
        view.angle = best.0
        let yaw = facing + .pi + view.angle
        view.lift = clamp(hides(F2(friend.center.x, friend.center.y), F2(-cos(yaw), -sin(yaw))) - 0.35, 0, 0.5)
      }
    } else {
      view.kindBefore = view.kind
    }
    if toy.mode == 2 && toy.stage < 7 || toy.mode == 2 && toy.stageT < 0.9 {
      goal = toy.stage == 0 && toy.stageT < 0.1 ? 0 : 1
      stiffness = 14
      track(
        facing + .pi + view.angle, (toy.stage < 4 ? 0.17 : 0.12) + view.lift, toy.stage < 4 ? 0.62 : 0.50, middle,
        toy.stage == 0 ? 6 : 2.2)
    }
    if simd_length(input.stick) > 0.12 || input.jump {
      goal = 0
      stiffness = 34
    }
    if simd_length(input.look) > 0 || input.zoom != 0 {
      if view.blend > 0.03 && !view.off {
        let blend = smooth(0, 1, view.blend)
        yaw += wrap(view.yaw - yaw) * blend
        pitch = mix(pitch, view.pitch, blend)
        view.blend = 0
        view.blendSpeed = 0
      }
      view.off = true
    }
    if view.off { goal = 0 }
    // a spring without wobble, so it starts and stops softly
    let halfStep = seconds / 2
    for _ in 0..<2 {
      view.blendSpeed += ((goal - view.blend) * stiffness - view.blendSpeed * 2 * stiffness.squareRoot()) * halfStep
      view.blend = clamp(view.blend + view.blendSpeed * halfStep, 0, 1)
    }
    if first {
      view.blend = 0
      view.blendSpeed = 0
    }
  }

  // --- crumbs and juice fly off with every bite
  private func makeCrumbs() {
    func between(_ low: Float, _ high: Float) -> Float { Float.random(in: low...high) }
    for blend in 0..<2 {
      let now = state[blend]
      let bite = food.bites[blend]
      if bite.spot < 0 || now.mode != 2 {
        crumbsFor[blend] = 0
        continue
      }
      let kind = food.kinds[food.spots[bite.spot].kind]
      let juicy = kind.style == 1 || kind.style == 2 || kind.style == 3 || food.spots[bite.spot].kind == 5
      let pieces = kind.style == 3 ? 2 : kind.style == 2 ? 3 : kind.style == 1 ? 1 : 12
      let before = Int(crumbsFor[blend] * Float(pieces) + 0.4)
      let after = Int(now.eaten * Float(pieces) + 0.4)
      // just pulled off: a little earth comes up with it
      if now.hold == 2 && crumbsFor[blend] == 0 && now.sinceBite < 0.05 {
        let root = food.piecePlace(bite.spot, bite.slot)
        for _ in 0..<7 {
          let angle = between(0, 6.28)
          bits.append(
            Mote(
              place: F3(root.x, root.y, food.spots[bite.spot].place.z + 0.01) + F3(cos(angle), sin(angle), 0)
                * between(0, 0.015),
              velocity: F3(cos(angle) * between(0.1, 0.4), sin(angle) * between(0.1, 0.4), between(0.4, 1.0)),
              size: between(0.0012, 0.0032), turn: between(0, 6),
              spin: between(-9, 9), kind: engine.assets.land.shoreX(root.y) + 45 > root.x ? 2 : 1, shade: between(0, 1),
              life: between(0.7, 1.4)))
        }
        crumbsFor[who] = 0.0001
      }
      if after > before && now.hold == 2 {
        let mouth = food.lips[who].at(now)
        let color = F3(between(0, 1), 0, 0).x < 0.5 ? kind.flesh : kind.juice
        for _ in 0..<(juicy ? 5 : 6) {
          let mixed = between(0, 1) < 0.5 ? color : kind.flesh
          let sideways = simd_cross(mouth.forward, mouth.upward)
          // the colour, squeezed into one number: 5 bits each for red, green and blue
          let packed = Float(
            Int(clamp(mixed.x, 0, 1) * 31) | Int(clamp(mixed.y, 0, 1) * 31) << 5 | Int(clamp(mixed.z, 0, 1) * 31) << 10)
          bits.append(
            Mote(
              place: mouth.place + mouth.forward * 0.006 + sideways * between(-0.012, 0.012),
              velocity: now.velocity + mouth.forward * between(0.10, 0.45) + sideways * between(-0.35, 0.35)
                + F3(0, 0, between(0.05, 0.55)),
              size: juicy ? between(0.0009, 0.0022) : between(0.0010, 0.0030), turn: between(0, 6),
              spin: between(-12, 12), kind: 7, shade: packed,
              life: between(0.6, 1.5)))
        }
      }
      if now.eaten >= 1 && crumbsFor[who] < 1 { onFed?(who, food.spots[bite.spot].kind) }
      crumbsFor[who] = max(crumbsFor[who], now.eaten)
    }
  }
  // --- what the ground is made of: decides what flies up and how it sounds
  lazy var splat: ([UInt8], [UInt8]) = {
    func file(_ name: String) -> [UInt8] {
      [UInt8](try! Data(contentsOf: engine.assets.folder.appendingPathComponent(name)))
    }
    return (file("splat0.bin"), file("splat1.bin"))
  }()

  /// 0 forest floor, 1 sand, 2 stones or wood, 3 water
  func groundKind(_ place: F3, _ standingOn: Float) -> Int {
    if standingOn > engine.assets.land.at(place.x, place.y) + 0.03 { return 2 }
    let column = clamp(Int((place.x + 256) * 4), 0, 2047)
    let row = clamp(Int((place.y + 256) * 4), 0, 2047)
    let pixel = (row * 2048 + column) * 4
    let mix = splat.1
    if mix[pixel] > 90 { return 1 }
    if Int(mix[pixel + 1]) + Int(mix[pixel + 2]) + Int(mix[pixel + 3]) > 120 { return 2 }
    return 0
  }

  // --- water

  /// A crown of drops when a toy drops in, spray off the bow while it wades, a string of drips when it climbs out.
  func splashes(_ seconds: Float) {
    func between(_ low: Float, _ high: Float) -> Float { Float.random(in: low...high) }

    func drop(_ place: F3, _ velocity: F3, _ size: Float, _ floor: Float, _ life: Float = 1.6, ring: Bool = false) {
      if bits.count < 2300 {
        bits.append(
          Mote(
            place: place, velocity: velocity, size: size, turn: 0, spin: 0, kind: 3, shade: between(0, 1), life: life,
            floor: floor, splash: ring))
      }
    }

    func mist(_ place: F3, _ velocity: F3, _ size: Float) {
      if bits.count < 2300 {
        bits.append(
          Mote(
            place: place, velocity: velocity, size: size, turn: between(0, 6), spin: between(-1, 1), kind: 5,
            shade: between(0, 1), life: between(0.35, 0.7),
            floor: place.z - 0.05))
      }
    }

    /// mostly tiny ones, now and then a big one
    func dropSize() -> Float {
      let random = between(0, 1)
      return 0.0013 + 0.0060 * random * random * random * random
    }

    func sheet(_ place: F3, _ velocity: F3, _ size: Float, _ floor: Float) {
      if bits.count < 2300 {
        bits.append(
          Mote(
            place: place, velocity: velocity, size: size, turn: 0, spin: 0, kind: 6, shade: between(0, 1),
            life: between(0.20, 0.34), floor: floor))
      }
    }
    for who in 0..<2 {
      let toy = state[who]
      let middle = toy.center
      let level = waterLevel[who]
      let nowDeep = level < -50 ? 0 : clamp(level - (middle.z - 0.12), 0, 0.24)
      let before = depth[who]
      depth[who] = nowDeep
      splashPause[who] = max(0, splashPause[who] - seconds)
      sloshPause[who] = max(0, sloshPause[who] - seconds)
      if level > -50 && nowDeep > 0.004 {
        let flow = water[who]!.flow
        // how fast it goes through the water, which may be moving too
        let through = F2(toy.velocity.x, toy.velocity.y) - flow
        let speed = simd_length(through)
        let falling = -toy.velocity.z
        let reach = sqrt(max(0.0016, 0.0156 - pow(max(0, 0.12 - nowDeep), 2)))  // how wide the toy is where the water cuts it
        // dropping in: a crown of drops, a thin sheet of water between them, and mist
        if before < 0.02 && falling > 0.40 && splashPause[who] == 0 {
          splashPause[who] = 0.22
          let force = min(3.6, falling)
          let amount = clamp((level - engine.assets.land.at(middle.x, middle.y)) / 0.09 + 0.25, 0.1, 1)
          let count = max(1, Int((50 + force * 130) * amount))
          landed?(who, force * 1.15, 3)
          drops.append(F4(middle.x, middle.y, 0.13, 0.016 * force * amount))
          for number in 0..<count {
            let angle = Float(number) / Float(count) * 6.2832 + between(-0.12, 0.12)
            let outward = F3(cos(angle), sin(angle), 0)
            let vary = between(0.55, 1)
            let lobe = 0.72 + 0.28 * sin(angle * 7 + Float(who) * 2 + middle.x * 9)
            drop(
              F3(middle.x, middle.y, level + 0.004) + outward * (reach + 0.015 + between(0, 0.02)),
              outward * (force * between(0.30, 0.72) * vary * lobe) + F3(toy.velocity.x, toy.velocity.y, 0) * 0.35
                + F3(0, 0, (0.35 + force * (0.45 + 0.85 * pow(between(0, 1), 1.8))) * lobe),
              dropSize() * (1 + 0.35 * amount), level,
              ring: number % 3 == 0)
          }
          for number in 0..<Int(16 + 9 * force) {
            let angle = Float(number) / Float(Int(16 + 9 * force)) * 6.2832 + between(-0.1, 0.1)
            let outward = F3(cos(angle), sin(angle), 0)
            let lobe = 0.72 + 0.28 * sin(angle * 7 + Float(who) * 2 + middle.x * 9)
            sheet(
              F3(middle.x, middle.y, level + 0.010) + outward * (reach + 0.012),
              outward * force * 0.34 * lobe + F3(toy.velocity.x, toy.velocity.y, 0) * 0.35
                + F3(0, 0, (0.30 + force * 0.55) * lobe),
              between(0.012, 0.022) * (0.6 + 0.4 * amount), level)
          }
          for _ in 0..<Int(7 * force * amount) {
            let angle = between(0, 6.2832)
            let outward = F3(cos(angle), sin(angle), 0)
            mist(
              F3(middle.x, middle.y, level + 0.02) + outward * (reach + 0.02),
              outward * force * between(0.2, 0.4) + F3(0, 0, force * between(0.2, 0.45)),
              between(0.030, 0.060))
          }
        }
        // pushing through it
        else if speed > 0.35 {
          let ahead = through / speed
          dropsDue[who] += seconds * min(380, 90 * speed * speed + 60 * speed) * min(1, nowDeep / 0.05)
          dropsDue[who] = min(dropsDue[who], 40)
          while dropsDue[who] > 1 {
            dropsDue[who] -= 1
            let angle = atan2(ahead.y, ahead.x) + between(-1.35, 1.35)
            let outward = F3(cos(angle), sin(angle), 0)
            let number = speed * between(0.25, 0.75)
            drop(
              F3(middle.x, middle.y, level + 0.006) + outward * (reach + 0.012),
              outward * number * 0.75 + F3(flow.x, flow.y, 0) * 0.5 + F3(toy.velocity.x, toy.velocity.y, 0) * 0.35
                + F3(0, 0, number * between(0.8, 2.1) + 0.40), dropSize(), level, ring: between(0, 1) < 0.4)
            if speed > 1.1 && between(0, 1) < 0.10 {
              mist(
                F3(middle.x, middle.y, level + 0.02) + outward * (reach + 0.02),
                outward * number * 0.5 + F3(0, 0, 0.35), between(0.015, 0.035))
            }
          }
          if sloshPause[who] == 0 && speed > 0.55 {
            sloshPause[who] = between(0.20, 0.34)
            sloshing?(who, min(2.6, speed))
          }
        }
      }
      // climbing out: water runs off
      else if before > 0.012 && level > -50 && toy.velocity.z > 0.3 {
        for _ in 0..<16 {
          let angle = between(0, 6.2832)
          let radius = between(0.03, 0.11)
          drop(
            F3(middle.x + cos(angle) * radius, middle.y + sin(angle) * radius, middle.z - between(0.06, 0.12)),
            toy.velocity * between(0.25, 0.75) + F3(cos(angle), sin(angle), 0) * between(0, 0.25), dropSize(), level,
            ring: true)
        }
        if sloshPause[who] == 0 {
          sloshPause[who] = 0.2
          sloshing?(who, 0.6)
        }
      }
      if nowDeep < 0.03 && wetness[who] > 0.2 {
        dropsDue[who] += seconds * 15 * (wetness[who] - 0.2) * (simd_length(toy.velocity) > 0.5 ? 2.2 : 1)
        dropsDue[who] = min(dropsDue[who], 40)
        while dropsDue[who] > 1 {
          dropsDue[who] -= 1
          let angle = between(0, 6.2832)
          let radius = between(0.05, 0.12)
          drop(
            F3(middle.x + cos(angle) * radius, middle.y + sin(angle) * radius, middle.z - between(0.02, 0.10)),
            toy.velocity * 0.7, between(0.0011, 0.0026), level, ring: true)
        }
      }
    }
  }

  // --- everything small that flies: kicked up by landings, falling from the trees, hanging in the light
  func moveBits(_ seconds: Float) {
    func between(_ low: Float, _ high: Float) -> Float { Float.random(in: low...high) }
    for who in 0..<2 {
      let toy = state[who]
      if toy.touching && !wasTouching[who] {
        let speed = -fallSpeed[who]
        let isUp = toy.pose != 0  // on a limb or a trunk
        let floor = isUp ? toy.center.z - 0.10 : toy.ground
        if speed > 0.45 {
          let kind = toy.wet > 0.15 || depth[who] > 0.015 ? 3 : isUp ? 2 : groundKind(toy.center, toy.ground)
          if kind == 3 {
            wasTouching[who] = true
            fallSpeed[who] = 0
            continue
          }
          landed?(who, speed, kind)
          let count = isUp ? 6 : kind == 2 ? 2 : Int(min(26, 5 + speed * 7))
          for _ in 0..<count {
            let angle = between(0, 6.283)
            let radius = between(0.07, 0.15)
            let up = between(0.2, 1)
            let outward = F3(cos(angle), sin(angle), 0)
            let bitKind: Float = kind == 1 ? 2 : between(0, 1) < 0.72 ? 0 : 1
            bits.append(
              Mote(
                place: F3(toy.center.x, toy.center.y, floor + 0.012) + outward * radius,
                velocity: outward * between(0.15, 0.55) * speed * 0.5 + F3(toy.velocity.x, toy.velocity.y, 0) * 0.25
                  + F3(0, 0, up * speed * 0.55),
                size: bitKind == 0
                  ? between(0.006, 0.012)
                  : bitKind == 1
                    ? between(0.004, 0.009) : bitKind == 2 ? between(0.0008, 0.002) : between(0.0015, 0.0045),
                turn: between(0, 6), spin: between(-14, 14), kind: bitKind, shade: between(0, 1),
                life: bitKind == 3 ? 0.7 : between(1.2, 2.6)))
          }
        }
      }
      // claws on bark: crumbs of it rain down
      if toy.pose == 1 && simd_length(toy.velocity) > 0.25 && between(0, 1) < seconds * 14 {
        let alongBark = simd_normalize(F3(-toy.wall.y, toy.wall.x, 0.001))
        bits.append(
          Mote(
            place: toy.center - toy.wall * 0.09 + alongBark * between(-0.09, 0.09) + F3(0, 0, between(-0.09, 0.05)),
            velocity: toy.wall * between(0.1, 0.4) + alongBark * between(-0.15, 0.15), size: between(0.002, 0.006),
            turn: between(0, 6), spin: between(-14, 14), kind: 1, shade: between(0, 1), life: between(1.2, 2.4)))
      }
      wasTouching[who] = toy.touching
      fallSpeed[who] = toy.touching ? 0 : toy.velocity.z
    }
    // needles that let go up in the trees, and dust hanging where the light comes through
    let middle = state[who].center
    let forest = middle.x > 0
    if bits.count < 420 {
      if forest && between(0, 1) < seconds * 5 {
        bits.append(
          Mote(
            place: middle + F3(between(-3, 3), between(-3, 3), between(1.5, 2.6)), velocity: F3(0.1, 0, -0.45),
            size: between(0.006, 0.010), turn: between(0, 6),
            spin: between(-5, 5), kind: 0, shade: between(0, 1), life: 7, sway: 1))
      }
      if between(0, 1) < seconds * 26 {
        bits.append(
          Mote(
            place: middle + F3(between(-2.6, 2.6), between(-2.6, 2.6), between(0, 1.5)),
            velocity: F3(between(-0.02, 0.05), between(-0.03, 0.03), between(-0.02, 0.03)),
            size: between(0.0007, 0.0016), turn: 0, spin: 0, kind: 4, shade: 0, life: between(4, 8), sway: 0.3))
      }
    }
    var index = 0
    while index < bits.count {
      var bit = bits[index]
      bit.age += seconds
      if bit.age > bit.life {
        bits.swapAt(index, bits.count - 1)
        bits.removeLast()
        continue
      }
      if bit.kind != 4 {
        let drag: Float = bit.kind == 3 ? 0.5 : bit.kind == 5 ? 3.4 : bit.kind == 2 ? 1.6 : bit.sway > 0 ? 0 : 3.2
        if bit.sway == 0 {
          bit.velocity.z -= 9.8 * seconds * (bit.kind < 2 ? 0.55 : bit.kind == 5 ? 0.22 : 1)
          bit.velocity *= max(0, 1 - drag * seconds)
        } else {
          bit.velocity.x = 0.12 + 0.25 * sin(time * 1.7 + bit.turn)
          bit.velocity.y = 0.2 * cos(time * 1.3 + bit.turn)
        }
      } else {
        bit.velocity.x += sin(time * 0.7 + bit.place.y * 3) * seconds * 0.02
      }
      bit.place += bit.velocity * seconds
      bit.turn += bit.spin * seconds
      if bit.kind != 4 {
        let ground = engine.assets.land.at(bit.place.x, bit.place.y) + 0.002
        if (bit.kind == 3 || bit.kind == 6) && bit.floor > ground && bit.place.z < bit.floor && bit.velocity.z < 0 {
          if bit.splash && drops.count < 60 {
            drops.append(F4(bit.place.x, bit.place.y, 0.026 + bit.size * 5, min(0.022, 0.004 + bit.size * 1.6)))
          }
          bit.age = bit.life
        } else if bit.place.z < ground {
          bit.place.z = ground
          bit.velocity = F3()
          bit.spin = 0
          if bit.kind == 3 || bit.kind == 6 { bit.age = bit.life }
        }
      }
      bits[index] = bit
      index += 1
    }
    // fade in and out, and hand them to the graphics
    art.bits = bits.map { bit in
      let solidity =
        min(1, bit.age * (bit.kind == 4 ? 1 : bit.kind == 3 || bit.kind == 6 ? 60 : 20))
        * min(1, (bit.life - bit.age) * (bit.kind == 4 ? 1 : 2.5))
      return FlyingBit(
        placeAndSize: F4(
          bit.place,
          bit.kind == 5 ? bit.size * (1 + bit.age * 3) : bit.kind == 6 ? bit.size * (0.7 + bit.age * 2.2) : bit.size),
        look: F4(
          bit.turn, bit.kind, bit.shade,
          bit.kind == 5
            ? solidity * 0.10 * clamp((bit.place.z - bit.floor) / (bit.size * (1 + bit.age * 3)) - 0.4, 0, 1) : solidity
        ), flight: F4(bit.velocity, 0))
    }
  }
}
