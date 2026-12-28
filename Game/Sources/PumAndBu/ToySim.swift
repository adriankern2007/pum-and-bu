// Runs Pum and Bu's bodies and moods. The simulation itself is JavaScript (Assets/toys: plush.js, brain.js, trees.js,
// climb.js and play.js);
// this file feeds it the ground, the water and your commands, and reads back where every bit of the toys is.

import Foundation
import JavaScriptCore
import simd

/// How one toy is doing after a step of the simulation.
struct ToyState {
  // what it is up to
  var mode = 0  // 0 as usual, 1 sniffing, 2 having a meal
  var stage = 0  // which part of that (for a meal: 0 going there … 7 and up done; see play.js)
  var stageT: Float = 0  // seconds in this stage
  var sinceBite: Float = 9  // seconds since it pulled the food off
  var done = false
  // the meal
  var hold = 0  // the food is: 0 still growing, 1 in its teeth but rooted, 2 its own
  var eaten: Float = 0  // how much is gone, 0 to 1
  var cheek = F2(), muzzle: Float = 0, nose: Float = 0, tongue = F2()  // how far they are pushed out
  var stain: Float = 0  // juice round the mouth
  var tremble: Float = 0
  // where it is
  var center = F3()  // of its body
  var velocity = F3()
  var up = F3(0, 0, 1)  // where its head points: z near 1 is upright, near 0 lying on its side
  var facing = F3(0, 1, 0)
  var ground: Float = 0  // height of what is under it
  var touching = false  // on the ground
  var air: Float = 0  // seconds in the air
  var wet: Float = 0  // how much of it is in the water
  var hit: Float = 0  // how hard it just landed
  var asleep = false
  var down = false  // toppled over, waiting for the space bar
  // in the trees and in the air
  var pose = 0  // 0 on the ground, 1 climbing, 2 sitting on a limb, 3 gliding, 4 swinging onto a limb
  var wall = F3(1, 0, 0)  // climbing: away from what it holds on to
  var tip = 0  // what the space bar would do now: 1 climb, 2 onto the limb, 3 jump off, 4 glide
  var altitude: Float = 0  // of its middle above the land
  // its shape
  var face = [Float](repeating: 0, count: 10)  // eyes, mouth and blush, see ToyArt.set
  var balls: [F4] = []  // nine balls that roughly fill it: centre and radius
  var nodes: [Float] = []  // 12 numbers for each of the points its skin hangs on: how that point moved and turned
}

/// A sound a toy wants to make.
struct Say {
  var who = 0
  var kind = 0  // see Sound.say
  var at: Float = 0  // seconds from now
  var volume: Float = 0
  var values: [Float] = []  // pitch and so on, different for each kind
}

/// "Go and eat this."
struct Order {
  var spot = F3()  // where the mouth has to go
  var style: Float = 0  // how it is eaten, see Forage.styles
  var love: Float = 0  // 1 = a favourite
  var stain: Float = 0  // how much juice it leaves round the mouth
  var stand: Float = -99  // from which side (an angle), or -99 for wherever it stands
}

/// What the toys are told each frame.
struct Control {
  var active = 0  // which toy you play: 0 Bu, 1 Pum
  var stick = F2()  // which way to go, along the ground
  var rawStick = F2()  // the same as you hold it: right, up
  var held = false  // the space bar is down
  var run = false, jump = false, play = false, sniff = false
  var quick = false  // it just smelled something: sniff only briefly next time
  var lead: F3? = nil  // where the scent comes from
  var eat: [Order?] = [nil, nil]
}

/// Runs the toys' stuffing and moods (the JavaScript in Assets/toys) on a thread of its own, one frame ahead of the picture.
final class ToySim {
  static let patchSize = 40, cell = Solids.cell  // each toy gets a patch of ground of 40 x 40 heights, 1.6 m wide
  let solids: Solids, waves: Waves, creek: Creek
  private(set) var state = [ToyState(), ToyState()]
  private(set) var says: [Say] = []  // sounds asked for in the last step
  private(set) var info: [[String: Any]] = []  // mouse.json and axolotl.json
  private(set) var ms = 0.0, lastMs = 0.0  // how long a step takes: on average, and the last one

  // The thread waits for `go`, does `job`, and signals `done`.
  private let go = DispatchSemaphore(value: 0), done = DispatchSemaphore(value: 0)
  private var busy = false
  private var job: (() -> Void)?

  // Memory that Swift and JavaScript both see, so that nothing has to be copied across.
  private var js: JSContext!
  private let groundBu: UnsafeMutablePointer<Float>, groundPum: UnsafeMutablePointer<Float>  // the patches under them
  private let input: UnsafeMutablePointer<Double>  // commands, see `step`
  private let outBu: UnsafeMutablePointer<Float>, outPum: UnsafeMutablePointer<Float>  // results, see `read`
  private let sounds: UnsafeMutablePointer<Float>
  private var nodeCounts = [0, 0]
  private var frameFunction: JSValue!, putFunction: JSValue!

  init(_ solids: Solids, _ folder: URL) {
    self.solids = solids
    waves = Waves(land: solids.assets.land)
    creek = Creek(solids.assets)
    let patchValues = 3 * ToySim.patchSize * ToySim.patchSize  // land, undersides, tops

    func memory(_ count: Int) -> UnsafeMutablePointer<Float> {
      let pointer = UnsafeMutablePointer<Float>.allocate(capacity: count)
      pointer.initialize(repeating: 0, count: count)
      return pointer
    }
    groundBu = memory(patchValues)
    groundPum = memory(patchValues)
    outBu = memory(12000)
    outPum = memory(12000)
    sounds = memory(1200)
    input = .allocate(capacity: 64)
    input.initialize(repeating: 0, count: 64)
    let thread = Thread { [unowned self] in
      self.boot(folder)
      self.done.signal()
      while true {
        self.go.wait()
        autoreleasepool { self.job?() }
        self.done.signal()
      }
    }
    thread.stackSize = 32 << 20
    thread.qualityOfService = .userInteractive
    thread.name = "toys"
    thread.start()
    done.wait()
  }

  /// the same memory as a JavaScript array
  private func share(_ pointer: UnsafeMutableRawPointer, _ bytes: Int, _ type: JSTypedArrayType) -> JSValue {
    var error: JSValueRef?
    let array = JSObjectMakeTypedArrayWithBytesNoCopy(js.jsGlobalContextRef, type, pointer, bytes, nil, nil, &error)!
    return JSValue(jsValueRef: array, in: js)
  }

  /// start JavaScript, load the simulation and hand it the shared memory
  private func boot(_ folder: URL) {
    js = JSContext()
    js.exceptionHandler = { _, error in
      print("toys:", error?.toString() ?? "?", error?.objectForKeyedSubscript("stack")?.toString() ?? "")
      if options["shot"] != nil || options["test"] != nil { exit(4) }
    }
    for file in ["plush.js", "brain.js", "trees.js", "climb.js", "play.js"] {
      js.evaluateScript(
        try! String(contentsOf: folder.appendingPathComponent(file), encoding: .utf8),
        withSourceURL: folder.appendingPathComponent(file))
    }

    func text(_ file: String) -> String {
      let text = try! String(contentsOf: folder.appendingPathComponent(file), encoding: .utf8)
      info.append(try! JSONSerialization.jsonObject(with: text.data(using: .utf8)!) as! [String: Any])
      return text
    }
    let patchBytes = 12 * ToySim.patchSize * ToySim.patchSize
    js.objectForKeyedSubscript("start").call(withArguments: [
      text("mouse.json"), text("axolotl.json"), ToySim.patchSize, ToySim.cell,
      share(groundBu, patchBytes, kJSTypedArrayTypeFloat32Array),
      share(groundPum, patchBytes, kJSTypedArrayTypeFloat32Array), share(input, 512, kJSTypedArrayTypeFloat64Array),
      share(outBu, 48000, kJSTypedArrayTypeFloat32Array), share(outPum, 48000, kJSTypedArrayTypeFloat32Array),
      share(sounds, 4800, kJSTypedArrayTypeFloat32Array),
      try! String(contentsOf: folder.deletingLastPathComponent().appendingPathComponent("climb.json"), encoding: .utf8),
    ])
    nodeCounts = (js.objectForKeyedSubscript("counts").call(withArguments: []).toArray() as! [NSNumber]).map {
      $0.intValue
    }
    frameFunction = js.objectForKeyedSubscript("frame")
    putFunction = js.objectForKeyedSubscript("put")
  }

  /// hand the next frame to the toys' thread
  func kick(_ control: Control, _ eye: F3, _ time: Float, _ seconds: Float) {
    wait()
    busy = true
    job = { [self] in
      let start = CFAbsoluteTimeGetCurrent()
      step(control, eye, time, seconds)
      lastMs = (CFAbsoluteTimeGetCurrent() - start) * 1000
      ms = ms * 0.95 + (CFAbsoluteTimeGetCurrent() - start) * 50
    }
    go.signal()
  }

  func wait() {
    if busy {
      done.wait()
      busy = false
    }
  }

  /// set a toy down somewhere
  func put(_ who: Int, _ x: Float, _ y: Float, yaw: Float) {
    wait()
    busy = true
    job = { [self] in
      place(who, x, y, yaw)
      read(who)
    }
    go.signal()
    wait()
  }

  /// how often a toy had to be put back because its body had come apart (should stay 0)
  var mended: Int {
    wait()
    var times = 0
    busy = true
    job = { [self] in times = Int(js.objectForKeyedSubscript("mended").call(withArguments: []).toInt32()) }
    go.signal()
    wait()
    return times
  }

  /// push a toy over, for tests
  func knock(_ who: Int, _ angle: Float) {
    wait()
    busy = true
    job = { [self] in _ = js.objectForKeyedSubscript("knock").call(withArguments: [who, angle]) }
    go.signal()
    wait()
  }

  private func place(_ who: Int, _ x: Float, _ y: Float, _ yaw: Float) {
    let z = solids.top(x, y)
    solids.ready(F3(x, y, z))
    patch(who, F3(x, y, z))
    putFunction.call(withArguments: [who, x, y, z + 0.02, yaw])
    state[who].center = F3(x, y, z + 0.08)
  }

  /// copy the ground round a toy into the shared memory
  private func patch(_ who: Int, _ place: F3) {
    let corner = solids.patch(place.x, place.y, ToySim.patchSize, who == 0 ? groundBu : groundPum)
    let at = 10 + who * 8
    input[at] = Double(corner.0)
    input[at + 1] = Double(corner.1)
  }

  /// One frame of the simulation. What the numbers in `input` mean is written down in play.js as well.
  private func step(_ control: Control, _ eye: F3, _ time: Float, _ seconds: Float) {
    input[0] = Double(seconds)
    input[1] = Double(control.active)
    input[2] = Double(control.stick.x)
    input[3] = Double(control.stick.y)
    input[4] = control.run ? 1 : 0
    input[5] = control.jump ? 1 : 0
    input[6] = control.play ? 1 : 0
    input[7] = Double(eye.x)
    input[8] = Double(eye.y)
    input[9] = Double(eye.z)
    input[30] = control.sniff ? 1 : 0
    input[34] = control.lead == nil ? 0 : 1
    input[35] = control.quick ? 1 : 0
    input[36] = Double(control.rawStick.x)
    input[37] = Double(control.rawStick.y)
    input[38] = control.held ? 1 : 0
    if let lead = control.lead {
      input[31] = Double(lead.x)
      input[32] = Double(lead.y)
      input[33] = Double(lead.z)
    }
    for who in 0..<2 {
      let at = 40 + who * 8
      input[at] = 0
      if let order = control.eat[who] {
        input[at] = 1
        input[at + 1] = Double(order.spot.x)
        input[at + 2] = Double(order.spot.y)
        input[at + 3] = Double(order.spot.z)
        input[at + 4] = Double(order.style)
        input[at + 5] = Double(order.love)
        input[at + 6] = Double(order.stain)
        input[at + 7] = Double(order.stand)
      }
    }
    for who in 0..<2 {
      let place = state[who].center
      solids.ready(place + state[who].velocity * 0.6)
      patch(who, place)
      let at = 10 + who * 8
      if let water = waves.at(place, time, creek) {
        input[at + 3] = Double(water.z)
        input[at + 4] = Double(water.flow.x)
        input[at + 5] = Double(water.flow.y)
      } else {
        input[at + 3] = -99
      }
    }
    // the simulation says LOST when a toy fell out of the world, and where to put it back
    js.globalObject.setValue(JSValue(nullIn: js), forProperty: "LOST")
    frameFunction.call(withArguments: [])
    let lost = js.objectForKeyedSubscript("LOST")!
    if !lost.isNull, let numbers = lost.toArray() as? [NSNumber] {
      place(
        numbers[0].intValue, numbers[1].floatValue, numbers[2].floatValue,
        atan2(
          state[control.active].center.y - numbers[2].floatValue, state[control.active].center.x - numbers[1].floatValue
        ))
    }
    read(0)
    read(1)
    says = (0..<Int(sounds[0])).map {
      let at = 1 + $0 * 24
      return Say(
        who: Int(sounds[at]), kind: Int(sounds[at + 1]), at: sounds[at + 2], volume: sounds[at + 3],
        values: (0..<Int(min(19, sounds[at + 4]))).map { sounds[at + 5 + $0] })
    }
  }

  /// unpack the results of a step
  private func read(_ who: Int) {
    let out = who == 0 ? outBu : outPum
    var toy = ToyState()
    toy.center = F3(out[0], out[1], out[2])
    if toy.center == F3() { toy.center = state[who].center }
    toy.touching = out[3] > 0
    toy.velocity = F3(out[4], out[5], out[6])
    toy.air = out[7]
    toy.up = F3(out[8], out[9], out[10])
    toy.wet = out[11]
    toy.facing = F3(out[12], out[13], out[14])
    toy.ground = out[15]
    toy.face = (0..<10).map { out[16 + $0] }
    toy.asleep = out[26] > 0
    toy.hit = out[27]
    toy.down = out[28] > 0
    toy.mode = Int(out[68])
    toy.stage = Int(out[69])
    toy.stageT = out[70]
    toy.eaten = out[71]
    toy.cheek = F2(out[72], out[73])
    toy.muzzle = out[74]
    toy.nose = out[75]
    toy.tongue = F2(out[76], out[77])
    toy.stain = out[78]
    toy.hold = Int(out[79])
    toy.sinceBite = out[29]
    toy.tremble = out[30]
    toy.done = out[31] > 0
    toy.pose = Int(out[9000])
    toy.wall = F3(out[9001], out[9002], out[9003])
    toy.tip = Int(out[9004])
    toy.altitude = out[9005]
    for ball in 0..<9 {
      toy.balls.append(F4(out[32 + ball * 4], out[33 + ball * 4], out[34 + ball * 4], out[35 + ball * 4]))
    }
    toy.nodes = Array(UnsafeBufferPointer(start: out + 80, count: nodeCounts[who] * 12))
    state[who] = toy
  }

}
