// Makes pictures and sound without opening a window.

import Foundation
import Metal
import simd

/// --shot file%.jpg --cam "x,y,height,yaw,pitch[,fov];...": still pictures from fixed places. "%" becomes a number.
func drawStills(_ out: String) {
  let engine = Engine(dev, assets)
  let picture = canvas(Int(number("w", 1920)), Int(number("h", 1200)))
  engine.quality = number("q", 0.5)
  // so many frames each, until the picture has settled
  let frames = Int(number("n", 40))
  engine.exposureBias = number("ev", 1)
  engine.depthOfField = number("dof", 0)
  for (place, text) in (options["cam"] ?? "80,-6,0.5,200,0").split(separator: ";").enumerated() {
    let values = text.split(separator: ",").map { Float($0)! }
    var shot = Shot()
    let yaw = values[3] * .pi / 180
    let pitch = values[4] * .pi / 180
    let height =
      values.count > 6
      ? values[2] : max(engine.assets.land.at(values[0], values[1]), values[0] < -40 ? 0 : -99) + values[2]
    shot.camera.eye = F3(values[0], values[1], height)
    shot.camera.target = shot.camera.eye + F3(cos(yaw) * cos(pitch), sin(yaw) * cos(pitch), sin(pitch))
    shot.camera.fov = values.count > 5 ? values[5] : 52
    shot.focus = shot.camera.eye + (shot.camera.target - shot.camera.eye) * 1.1
    engine.frame = 0
    for frame in 0..<frames {
      shot.time = number("t", 20) + Float(frame) / 60
      if let ball = options["ball"] {
        let place = ball.split(separator: ",").map { Float($0)! }
        shot.focus = F3(place[0], place[1], engine.assets.land.at(place[0], place[1]))
        let roll = Float(frame) / Float(frames) * 0.5 - 0.25
        shot.balls = [
          Ball(placeAndRadius: F4(place[0] + roll, place[1], shot.focus.z + 0.12, 0.13), velocity: F4(1, 0, 0, 0))
        ]
        shot.toyCenters[0] = F4(shot.balls[0].placeAndRadius.xyz, 0.001)
        shot.toyVelocities[0] = F4(1, 0, 0, 0)
      }
      shot.cut = frame == 0
      engine.render(shot, picture)
    }
    engine.lastCommands!.waitUntilCompleted()
    let path = out.replacingOccurrences(of: "%", with: "\(place)")
    savePNG(picture, path)
    let light = engine.exposure.contents().bindMemory(to: Float.self, capacity: 2)
    print(path, String(format: "gpu %.1f ms, exposure %.2f, brightness %.3f", engine.gpuMs, light[0], light[1]))
    printStageTimes(engine, 18)
  }
}

/// --noise "x,y,height,yaw,pitch,fov;...": measures flicker. Makes the same camera move several times, changing nothing
/// but the random patterns, and compares the last pictures.
func measureNoise(_ cams: String) {
  let engine = Engine(dev, assets)
  let width = Int(number("w", 1400))
  let height = Int(number("h", 820))
  let picture = canvas(width, height)
  engine.quality = number("q", 0.5)
  engine.depthOfField = number("dof", engine.depthOfField)
  if let text = options["calm"] {
    let values = text.split(separator: ",").map { Float($0)! }
    engine.calm = F4(values[0], values[1], values[2], values[3])
  }
  engine.sharpness = number("sharp", 0.35)
  let frames = Int(number("n", 36))
  let seeds = 5
  let speed = number("dolly", 1.3)
  var all: [Float] = []
  // how far from the still picture, how much of its detail is left
  var marks: [(Float, Float)] = []
  for (place, text) in cams.split(separator: ";").enumerated() {
    let values = text.split(separator: ",").map { Float($0)! }
    let yaw = values[3] * .pi / 180
    let pitch = values[4] * .pi / 180
    let direction = F3(cos(yaw) * cos(pitch), sin(yaw) * cos(pitch), sin(pitch))
    let sideways = F3(cos(yaw + 0.5), sin(yaw + 0.5), 0)
    let end = F3(values[0], values[1], engine.assets.land.at(values[0], values[1]) + values[2])
    var pics: [[Float]] = []
    for seed in 0..<seeds {
      engine.frame = 1 + seed * 13
      for frame in 0..<frames {
        var shot = Shot()
        let back = Float(frames - 1 - frame) / 60
        shot.time = number("t", 20) - (options["still"] != nil ? 0 : back)
        shot.dt = 1.0 / 60
        shot.camera.eye = end - sideways * speed * back
        shot.camera.target = shot.camera.eye + direction
        shot.camera.fov = values[5]
        shot.focus = shot.camera.eye + direction * 1.15
        if options["toy"] != nil { shot.toyCenters[0] = F4(shot.focus, 1) }
        shot.cut = frame == 0
        engine.render(shot, picture)
      }
      engine.lastCommands!.waitUntilCompleted()
      var pixels = [UInt8](repeating: 0, count: width * height * 4)
      picture.getBytes(&pixels, bytesPerRow: width * 4, from: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0)
      pics.append(
        (0..<(width * height)).map {
          0.0722 * Float(pixels[$0 * 4]) + 0.7152 * Float(pixels[$0 * 4 + 1]) + 0.2126 * Float(pixels[$0 * 4 + 2])
        })
      if seed == 0, let file = options["out"] { savePNG(picture, file.replacingOccurrences(of: "%", with: "\(place)")) }
    }
    // the same view held perfectly still until it settles: how far from that is the moving picture, and how much of its fine detail is left?
    for frame in 0..<64 {
      var shot = Shot()
      shot.time = number("t", 20)
      shot.dt = 1.0 / 60
      shot.camera.eye = end
      shot.camera.target = end + direction
      shot.camera.fov = values[5]
      shot.focus = end + direction * 1.15
      if options["toy"] != nil { shot.toyCenters[0] = F4(shot.focus, 1) }
      shot.cut = frame == 0
      engine.render(shot, picture)
    }
    engine.lastCommands!.waitUntilCompleted()
    if let file = options["ref"] { savePNG(picture, file.replacingOccurrences(of: "%", with: "\(place)")) }
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    picture.getBytes(&pixels, bytesPerRow: width * 4, from: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0)
    let still = (0..<(width * height)).map {
      0.0722 * Float(pixels[$0 * 4]) + 0.7152 * Float(pixels[$0 * 4 + 1]) + 0.2126 * Float(pixels[$0 * 4 + 2])
    }

    /// how much fine detail there is: differences between neighbouring pixels
    func edge(_ picture: [Float]) -> Float {
      var sum: Float = 0
      for yaw in stride(from: 0, to: height - 1, by: 1) {
        for x in 0..<(width - 1) {
          let at = yaw * width + x
          sum += abs(picture[at + 1] - picture[at]) + abs(picture[at + width] - picture[at])
        }
      }
      return sum / Float(width * height)
    }
    var off: Float = 0
    for at in 0..<(width * height) { off += abs(pics[0][at] - still[at]) }
    marks.append((off / Float(width * height), edge(pics[0]) / edge(still)))
    var spread = [Float](repeating: 0, count: width * height)
    for at in 0..<(width * height) {
      var mean: Float = 0
      var squares: Float = 0
      for picture in pics { mean += picture[at] }
      mean /= Float(seeds)
      for picture in pics { squares += (picture[at] - mean) * (picture[at] - mean) }
      spread[at] = (squares / Float(seeds - 1)).squareRoot()
    }
    let sorted = spread.sorted()
    all += [spread.reduce(0, +) / Float(width * height), sorted[width * height * 95 / 100]]
    if let file = options["map"] {
      var pixels = [UInt8](repeating: 255, count: width * height * 4)
      for at in 0..<(width * height) {
        let brightness = UInt8(min(255, spread[at] * 12))
        pixels[at * 4] = brightness
        pixels[at * 4 + 1] = brightness
        pixels[at * 4 + 2] = brightness
      }
      picture.replace(
        region: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0, withBytes: pixels, bytesPerRow: width * 4)
      savePNG(picture, file.replacingOccurrences(of: "%", with: "\(place)"))
    }
  }
  print(
    (options["name"] ?? "static") + ":",
    stride(from: 0, to: all.count, by: 2).map {
      String(
        format: "average %.2f, worst %.1f, off %.1f, detail %.2f", all[$0], all[$0 + 1], marks[$0 / 2].0,
        marks[$0 / 2].1)
    }.joined(separator: "   |   "))
}

/// --play "seconds,stickX,stickY,flags;...": plays the game with made-up key presses and saves pictures.
/// flags: r run, j jump, h hold the jump key, s swap, e eat or play, n sniff, k knock it over, p take a picture at the end of that part.
/// --around "angle,height,distance" looks at your toy from there instead: angle 0 is in front of its face, 90 on its left.
/// --eye x,y,z,h looks at the nearest food from there instead. --say 1 prints more about what the toys are up to.
func playScript(_ script: String) {
  let engine = Engine(dev, assets)
  engine.quality = number("q", 0.5)
  engine.exposureBias = number("ev", 1)
  let game = Game(engine)
  let picture = canvas(Int(number("w", 1512)), Int(number("h", 982)))
  var saved = 0
  if let distance = options["zoom"].flatMap(Float.init) {
    game.distance = distance
    game.room = distance
  }
  if let pitch = options["pitch"].flatMap(Float.init) { game.pitch = pitch }
  if let turn = options["turn"].flatMap(Float.init) { game.yaw += turn }
  game.who = Int(number("who", 0))
  startElsewhere(game)
  for part in script.split(separator: ";") {
    let fields = part.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
    let frames = Int((Float(fields[0]) ?? 1) * 60)
    let flags = fields.count > 3 ? fields[3] : ""
    for frame in 0..<frames {
      var input = Game.Input()
      input.stick = F2(Float(fields[1]) ?? 0, Float(fields[2]) ?? 0)
      input.run = flags.contains("r")
      input.held = flags.contains("h")
      if frame == 0 && flags.contains("k") { game.sim.knock(game.who, number("tip", 1)) }
      if frame == 0 {
        input.jump = flags.contains("j")
        input.swap = flags.contains("s")
        input.play = flags.contains("e")
        input.sniff = flags.contains("n")
      }
      if fields.count > 4 { input.look.x = (Float(fields[4]) ?? 0) / Float(frames) }
      var shot = game.frame(1.0 / 60, input)
      if let text = options["around"] {
        let numbers = text.split(separator: ",").map { Float($0)! }
        let toy = game.state[game.who]
        let angle = atan2(toy.facing.y, toy.facing.x) + numbers[0] * .pi / 180
        shot.camera.target = toy.center
        shot.camera.eye = toy.center + F3(cos(angle), sin(angle), 0) * numbers[2] + F3(0, 0, numbers[1])
        shot.camera.fov = 40
        shot.focus = toy.center
      }
      if let text = options["eye"] {
        let numbers = text.split(separator: ",").map { Float($0)! }
        let food = game.food.spots.map { $0.place }.min {
          simd_distance($0, shot.toyCenters[0].xyz) < simd_distance($1, shot.toyCenters[0].xyz)
        }!
        shot.camera.target = food + F3(0, 0, numbers[3])
        shot.camera.eye = shot.camera.target + F3(numbers[0], numbers[1], numbers[2])
        shot.camera.fov = 40
        shot.focus = shot.camera.target
      }
      engine.render(shot, picture)
    }
    if flags.contains("p") {
      engine.lastCommands!.waitUntilCompleted()
      let path = (options["out"] ?? "/tmp/play%.jpg").replacingOccurrences(of: "%", with: "\(saved)")
      savePNG(picture, path)
      saved += 1
      let toy = game.state[game.who]
      print(
        path,
        String(
          format:
            "gpu %.1f ms, toys %.1f ms, at (%.1f %.1f %.2f) ground %.2f speed %.2f up %.2f wet %.1f%@, friend %.2f m away",
          engine.gpuMs, game.sim.ms, toy.center.x, toy.center.y, toy.center.z, toy.ground, simd_length(toy.velocity),
          toy.up.z, toy.wet,
          toy.down ? " DOWN" : "", simd_distance(game.state[0].center, game.state[1].center)))
      if options["say"] != nil {
        print(
          String(
            format: "  mode %d stage %d  view w %.2f yaw %.2f side %.0f dist %.2f  face %.2f  eye-to-toy %.2f",
            toy.mode,
            toy.stage, game.view.blend, game.view.yaw, game.view.side, game.view.distance,
            atan2(toy.facing.y, toy.facing.x),
            atan2(toy.center.y - game.lastEye.y, toy.center.x - game.lastEye.x)))
        let friend = game.state[1 - game.who]
        print(
          String(
            format: "  friend mode %d stage %d t %.2f at %.2f %.2f rel %.2f %.2f  my stage t %.2f  spot %d slot %d",
            friend.mode, friend.stage, friend.stageT, friend.center.x, friend.center.y, friend.center.x - toy.center.x,
            friend.center.y - toy.center.y, toy.stageT,
            game.food.bites[1 - game.who].spot, game.food.bites[1 - game.who].slot))
        print(
          "  eye", game.lastEye, "aim", game.aim, "room", game.room, "top at eye",
          game.solids.top(game.lastEye.x, game.lastEye.y), "toy",
          toy.center)
      }
    }
  }
  printStageTimes(engine, 20)
}

/// --wav file.wav: walks about for a while and writes down what it sounds like, without playing it.
/// --supper 1 has a meal instead.
func recordSound(_ path: String) {
  let engine = Engine(dev, assets)
  let game = Game(engine)
  let sound = Sound(live: false)
  startElsewhere(game)
  let seconds = Int(number("sec", 20))
  var left = [Float](repeating: 0, count: 800)
  var right = left
  var samples: [Int16] = []
  var peak: Float = 0
  var sum: Float = 0
  var broken = 0
  var busy = 0.0
  for frame in 0..<(seconds * 60) {
    var input = Game.Input()
    input.stick = (frame / 60) % 6 < 4 ? F2(0, 1) : F2()
    input.run = (frame / 240) % 2 == 1
    input.jump = frame % 300 == 299
    if options["supper"] != nil {
      input = Game.Input()
      input.sniff = frame == 60
      input.play = frame == 300
    }
    if options["who"] != nil && frame == 0 { game.who = Int(number("who", 0)) }
    let shot = game.frame(1.0 / 60, input)
    sound.lastShot = shot
    sound.update(game, shot)
    let start = CFAbsoluteTimeGetCurrent()
    sound.render(800, &left, &right)
    busy += CFAbsoluteTimeGetCurrent() - start
    for at in 0..<800 {
      let leftSample = left[at]
      let rightSample = right[at]
      if !leftSample.isFinite || !rightSample.isFinite {
        broken += 1
        continue
      }
      peak = max(peak, abs(leftSample), abs(rightSample))
      sum += leftSample * leftSample + rightSample * rightSample
      samples.append(Int16(clamp(leftSample, -1, 1) * 32767))
      samples.append(Int16(clamp(rightSample, -1, 1) * 32767))
    }
  }
  var file = Data()

  func write4(_ value: Int) {
    var little = UInt32(value)
    file.append(Data(bytes: &little, count: 4))
  }

  func write2(_ value: Int) {
    var little = UInt16(value)
    file.append(Data(bytes: &little, count: 2))
  }
  let byteCount = samples.count * 2
  file.append("RIFF".data(using: .ascii)!)
  write4(36 + byteCount)
  file.append("WAVEfmt ".data(using: .ascii)!)
  write4(16)
  write2(1)
  write2(2)
  write4(48000)
  write4(192000)
  write2(4)
  write2(16)
  file.append("data".data(using: .ascii)!)
  write4(byteCount)
  samples.withUnsafeBytes { file.append(contentsOf: $0) }
  try! file.write(to: URL(fileURLWithPath: path))
  print(
    String(
      format: "%d s of sound: loudest %.2f, average %.3f, broken samples %d, uses %.1f%% of one core", seconds, peak,
      (sum / Float(samples.count)).squareRoot(), broken, busy / Double(seconds) * 100))
}
