// All sound. Nothing is recorded: surf, wind, creek, birds, footsteps and the toys' voices are calculated while they play.
//
// `update` runs once per picture and decides what there is to hear. `render` runs on the sound thread and makes the samples.

import AVFoundation
import Foundation
import os
import simd

/// Every sound in the game, made from scratch as it plays: surf that breaks when you see it break, wind, the creek,
/// the birds of a coastal rainforest, landings on needles, sand, stone and water, and two small voices.
final class Sound {
  private let engine = AVAudioEngine()
  private var node: AVAudioSourceNode?
  let rate: Float  // samples per second

  // Short sounds: up to 56 at the same time, each described by 40 numbers.
  static let voiceCount = 56, voiceSize = 40

  /// What the numbers of a voice mean.
  enum Slot {
    static let on = 0  // 0: this voice is free
    static let kind = 1  // 0 a tone, 1 noise
    static let clock = 2  // seconds since it started (negative: starts later)
    static let attack = 3, decay = 4  // seconds to swell and to fade
    static let volume = 5, left = 6, right = 7
    static let echo = 8  // how much of it goes into the echo
    static let points = 9, times = 10, pitches = 16  // up to 6 points of a gliding pitch
    static let phase = 22, overtonePhase = 23
    static let low = 24, band = 25  // memory of the noise filter
    static let cutoff = 26, sharpness = 27, isBand = 28  // filter: pitch, how narrow, keep only a band
    static let overtone = 29
    static let tremor = 30, tremorDepth = 31  // a trembling volume
    static let smoothed = 32
    static let isSine = 34  // a pure tone; otherwise a triangle, which is reedier
  }
  private let voices = UnsafeMutablePointer<Float>.allocate(capacity: voiceCount * voiceSize)
  private var queue: [[Float]] = []  // new ones, waiting for the sound thread
  private var lock = os_unfair_lock()

  /// The sounds that never stop. Their levels are set once per picture and followed smoothly. "Pan" is left (-1) to right (1).
  enum Channel: Int {
    case crash, wash, rumble, surfTone, wind, hiss, creek, creekPan, rustle, rustlePan, surfPan, master, count
  }
  let want = UnsafeMutablePointer<Float>.allocate(capacity: Channel.count.rawValue)
  private let now = UnsafeMutablePointer<Float>.allocate(capacity: Channel.count.rawValue)

  private var randomState: UInt32 = 0x9E3779B9
  private var memory = [Float](repeating: 0, count: 64)  // what the filters of the steady sounds remember
  // the echo: twelve loops of different length that feed the sound back
  private var loops: [[Float]]
  private var loopAt = [Int](repeating: 0, count: 12)
  private var loopSmooth = [Float](repeating: 0, count: 12)
  private var muted = false
  private var nextBird: Float = 3, nextGull: Float = 4, clock: Float = 0
  private var plants: [UInt8] = []  // how leafy each square metre is

  init(live: Bool = true) {
    let deviceRate = live ? Float(engine.outputNode.outputFormat(forBus: 0).sampleRate) : 48000
    rate = deviceRate > 8000 ? deviceRate : 48000
    voices.initialize(repeating: 0, count: Sound.voiceCount * Sound.voiceSize)
    want.initialize(repeating: 0, count: Channel.count.rawValue)
    now.initialize(repeating: 0, count: Channel.count.rawValue)
    want[Channel.master.rawValue] = 1
    let stretch = rate / 48000
    // odd lengths that share no rhythm, or the echo would ring
    loops = [1687, 1933, 2137, 2381, 2621, 2879, 3121, 3389, 347, 113, 367, 131].map {
      [Float](repeating: 0, count: Int(Float($0) * stretch))
    }
    if live {
      let format = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 2)!
      let source = AVAudioSourceNode(format: format) { [unowned self] _, _, count, list in
        let buffers = UnsafeMutableAudioBufferListPointer(list)
        self.render(
          Int(count), buffers[0].mData!.assumingMemoryBound(to: Float.self),
          buffers[1].mData!.assumingMemoryBound(to: Float.self))
        return noErr
      }
      node = source
      engine.attach(source)
      engine.connect(source, to: engine.mainMixerNode, format: format)
      do { try engine.start() } catch { print("no sound:", error.localizedDescription) }
      NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) {
        [weak self] _ in try? self?.engine.start()
      }
    }
  }

  func mute() { muted.toggle() }

  /// 0 to 1, much faster than the system's random numbers
  private func random() -> Float {
    randomState ^= randomState << 13
    randomState ^= randomState >> 17
    randomState ^= randomState << 5
    return Float(randomState >> 8) / 16777216
  }

  // --- short sounds

  /// One short sound: a gliding tone (whistles, squeaks) or a puff of filtered noise. See `Slot`.
  struct Note {
    var kind: Float = 0
    var at: Float = 0  // seconds from now
    var attack: Float = 0.018, decay: Float = 0.2, volume: Float = 0.1, pan: Float = 0, echo: Float = 0.2
    var path: [(Float, Float)] = []  // (seconds, pitch) of a gliding tone
    var cutoff: Float = 3800, sharpness: Float = 0.7, band: Float = 0
    var overtone: Float = 0.25, tremor: Float = 0, tremorDepth: Float = 0, sine: Float = 0
  }

  func add(_ note: Note) {
    var voice = [Float](repeating: 0, count: Sound.voiceSize)
    let pan = clamp(note.pan, -1, 1)
    voice[Slot.on] = 1
    voice[Slot.kind] = note.kind
    voice[Slot.clock] = -note.at
    voice[Slot.attack] = note.attack
    voice[Slot.decay] = max(0.01, note.decay)
    voice[Slot.volume] = note.volume
    voice[Slot.left] = cos((pan + 1) * .pi / 4) * 1.2
    voice[Slot.right] = sin((pan + 1) * .pi / 4) * 1.2
    voice[Slot.echo] = note.echo
    let points = min(6, note.path.count)
    voice[Slot.points] = Float(points)
    for i in 0..<points {
      voice[Slot.times + i] = note.path[i].0
      voice[Slot.pitches + i] = note.path[i].1
    }
    voice[Slot.cutoff] = note.cutoff
    voice[Slot.sharpness] = note.sharpness
    voice[Slot.isBand] = note.band
    voice[Slot.overtone] = note.overtone
    voice[Slot.tremor] = note.tremor
    voice[Slot.tremorDepth] = note.tremorDepth
    voice[Slot.isSine] = note.sine
    os_unfair_lock_lock(&lock)
    if queue.count < 64 { queue.append(voice) }
    os_unfair_lock_unlock(&lock)
  }

  /// how loud something is from here, and from which side it comes
  private func place(_ position: F3, _ shot: Shot) -> (gain: Float, pan: Float) {
    let offset = position - shot.camera.eye
    let distance = simd_length(offset)
    let forward = simd_normalize(shot.camera.target - shot.camera.eye)
    let right = simd_normalize(simd_cross(forward, F3(0, 0, 1)))
    return (1 / max(0.7, distance), simd_dot(offset, right) / max(0.4, distance) * 0.8)
  }

  /// a toy's little noises, as the simulation asked for them
  func say(_ wish: Say, _ position: F3, _ shot: Shot) {
    let (gain, pan) = place(position, shot)
    let volume = wish.volume * gain * 0.95
    switch wish.kind {
    case 0:  // a squeak along a line of pitches
      var path: [(Float, Float)] = []
      for at in stride(from: 0, to: wish.values.count - 1, by: 2) {
        path.append((wish.values[at], wish.values[at + 1]))
      }
      if path.isEmpty { return }
      add(Note(at: wish.at, attack: 0.018, decay: path.last!.0, volume: volume, pan: pan, echo: 0.22, path: path))
    case 1:  // a puff
      if wish.values.count > 3 {
        add(
          Note(
            kind: 1, at: wish.at, attack: 0.004, decay: wish.values[1], volume: volume * 1.3, pan: pan, echo: 0.12,
            cutoff: wish.values[0], sharpness: wish.values[2],
            band: wish.values[3]))
      }
    case 2:  // a soft thump
      add(
        Note(
          at: 0, attack: 0.004, decay: 0.15, volume: volume * 0.50, pan: pan, echo: 0.06, path: [(0, 120), (0.12, 52)],
          cutoff: 900, overtone: 0,
          sine: 1))
      add(
        Note(
          kind: 1, attack: 0.004, decay: 0.10, volume: min(0.4, 0.09 * (wish.values.first ?? 1)) * gain, pan: pan,
          echo: 0.08, cutoff: 420))
    case 4:  // sniff
      let pitch = wish.values.first ?? 1
      let length = wish.values.count > 1 ? wish.values[1] : 1
      add(
        Note(
          kind: 1, at: wish.at, attack: 0.035, decay: 0.055 * length, volume: volume * 1.5, pan: pan, echo: 0.10,
          cutoff: 2500 * pitch * (0.9 + 0.2 * random()), sharpness: 1.3, band: 1))
      add(
        Note(
          kind: 1, at: wish.at + 0.01, attack: 0.03, decay: 0.05, volume: volume * 0.6, pan: pan, echo: 0.08,
          cutoff: 5200 * pitch, sharpness: 0.9, band: 1)
      )
      add(
        Note(
          at: wish.at, attack: 0.03, decay: 0.07, volume: volume * 0.13, pan: pan, echo: 0.15,
          path: [(0, 900 * pitch), (0.07, 1350 * pitch)]))
    case 5:  // pop!
      let pitch = wish.values.first ?? 1
      add(
        Note(
          at: wish.at, attack: 0.002, decay: 0.055, volume: volume * 0.9, pan: pan, echo: 0.22,
          path: [(0, 300 * pitch), (0.045, 1050 * pitch)],
          cutoff: 6000, overtone: 0, sine: 1))
      add(
        Note(
          kind: 1, at: wish.at, attack: 0.001, decay: 0.018, volume: volume * 0.7, pan: pan, echo: 0.1, cutoff: 1800,
          sharpness: 1.0, band: 1))
    case 6:  // munch, crunchier for some foods
      let style = Int(wish.values.first ?? 0)
      let hard: Float = style == 4 ? 1 : style == 0 ? 0.45 : 0.15
      for _ in 0..<(style == 4 ? 6 : 4) {
        add(
          Note(
            kind: 1, at: wish.at + random() * 0.045, attack: 0.0015, decay: 0.010 + random() * 0.018,
            volume: volume * (0.35 + 0.7 * random()) * (0.5 + hard), pan: pan, echo: 0.05,
            cutoff: 1300 + hard * 2400 + random() * 1500,
            sharpness: 1.6, band: 1))
      }
      add(
        Note(
          kind: 1, at: wish.at, attack: 0.006, decay: 0.05, volume: volume * 0.85, pan: pan, echo: 0.05, cutoff: 620,
          sharpness: 0.9, band: 1))
    case 7:  // sluuurp
      let duration = wish.values.first ?? 1
      let pitch = wish.values.count > 1 ? wish.values[1] : 1
      for step in 0..<10 {
        let progress = Float(step) / 9
        add(
          Note(
            kind: 1, at: wish.at + progress * duration * 0.92, attack: 0.035, decay: 0.11,
            volume: volume * (0.45 + 0.55 * progress), pan: pan, echo: 0.08,
            cutoff: (650 + 2300 * progress * progress) * pitch, sharpness: 3.2, band: 1))
        add(
          Note(
            at: wish.at + progress * duration * 0.92 + random() * 0.03, attack: 0.004, decay: 0.045,
            volume: volume * 0.16, pan: pan, echo: 0.12,
            path: [(0, (330 + 500 * progress) * pitch), (0.04, (620 + 900 * progress) * pitch)], cutoff: 5000,
            overtone: 0, sine: 1))
      }
    default:  // gulp
      let pitch = wish.values.first ?? 1
      add(
        Note(
          at: wish.at, attack: 0.006, decay: 0.10, volume: volume, pan: pan, echo: 0.2,
          path: [(0, 260 * pitch), (0.085, 820 * pitch)], cutoff: 6000,
          overtone: 0, sine: 1))
    }
  }

  /// touching down: needles crunch, sand hushes, stone and wood knock, water plops
  func land(_ who: Int, _ hit: Float, _ kind: Int, _ position: F3, _ shot: Shot) {
    let (gain, pan) = place(position, shot)
    let strength = min(1, hit / 3) * gain

    func puff(
      _ at: Float, _ decay: Float, _ volume: Float, _ cutoff: Float, _ sharpness: Float = 0.8, _ band: Float = 1
    ) {
      add(
        Note(
          kind: 1, at: at, attack: 0.003, decay: decay, volume: volume, pan: pan, echo: 0.10, cutoff: cutoff,
          sharpness: sharpness, band: band))
    }
    switch kind {
    case 0:  // needles
      for number in 0..<4 {
        puff(
          Float(number) * 0.016 + random() * 0.012, 0.03 + random() * 0.05, strength * (0.16 + 0.14 * random()),
          1800 + random() * 3200)
      }
    case 1:  // sand
      puff(0, 0.13, strength * 0.42, 1300, 0.5)
      puff(0.02, 0.20, strength * 0.16, 4200, 0.5)
    case 2:  // stone and wood
      puff(0, 0.05, strength * 0.38, 700, 1.6)
      puff(0.004, 0.025, strength * 0.18, 2600)
    default:  // water, with drops falling back and bubbles
      puff(0, 0.10, strength * 0.55, 520, 0.7, 0)
      puff(0.012, 0.30, strength * 0.42, 1100, 0.6)
      puff(0.05, 0.42, strength * 0.16, 3600, 0.5)
      for _ in 0..<9 {
        puff(
          0.16 + random() * 0.45, 0.012 + random() * 0.015, strength * (0.05 + 0.10 * random()), 2200 + random() * 3600,
          2.2)
      }
      for number in 0..<7 {
        let pitch = 380 + random() * 900
        add(
          Note(
            at: 0.03 + Float(number) * 0.045 + random() * 0.03, attack: 0.004, decay: 0.07, volume: strength * 0.10,
            pan: pan + random() * 0.3 - 0.15,
            echo: 0.2, path: [(0, pitch), (0.06, pitch * 1.9)], cutoff: 6000, overtone: 0, sine: 1))
      }
    }
  }

  /// wading: water shoved aside, with a few bubbles in it
  func slosh(_ who: Int, _ speed: Float, _ position: F3, _ shot: Shot) {
    let (gain, pan) = place(position, shot)
    let strength = min(1, speed / 2.4) * gain
    add(
      Note(
        kind: 1, attack: 0.03 + random() * 0.03, decay: 0.16 + random() * 0.14, volume: strength * 0.26, pan: pan,
        echo: 0.10, cutoff: 620 + random() * 700,
        sharpness: 0.8, band: 1))
    add(
      Note(
        kind: 1, at: 0.03, attack: 0.02, decay: 0.14 + random() * 0.12, volume: strength * 0.08, pan: pan, echo: 0.10,
        cutoff: 2600 + random() * 1800,
        sharpness: 0.6, band: 1))
    for _ in 0..<2 {
      let pitch = 320 + random() * 700
      add(
        Note(
          at: 0.03 + random() * 0.12, attack: 0.004, decay: 0.05 + random() * 0.04, volume: strength * 0.06, pan: pan,
          echo: 0.18,
          path: [(0, pitch), (0.06, pitch * (1.4 + 0.6 * random()))], cutoff: 6000, overtone: 0, sine: 1))
    }
  }
  // --- the forest and the shore

  /// Called once per picture: how loud is the surf, the wind, the creek from here? Is it time for a bird?
  func update(_ game: Game, _ shot: Shot) {
    if plants.isEmpty { listen(game) }
    let time = shot.time
    let eye = shot.camera.eye
    clock += shot.dt
    func set(_ channel: Channel, _ level: Float) { want[channel.rawValue] = level }
    // the surf: loud when a wave breaks at your height of the coast
    let toShore = max(0, eye.x - game.engine.assets.land.shoreX(eye.y))
    let waves = game.sim.waves
    let near = 1 / (1 + pow(toShore / 26, 1.25))
    let breaking = waves.crash(eye.y, time)
    let breakingFarther = waves.crash(eye.y + 26, time)
    let edge = waves.swash(eye.y, time)
    let edgeSoon = waves.swash(eye.y, time + 0.3)
    let forward = simd_normalize(shot.camera.target - eye)
    let right = F2(forward.y, -forward.x)
    set(.surfPan, clamp(-right.x, -1, 1) * 0.75)
    set(.crash, min(1.3, breaking * 0.85 + breakingFarther * 0.45) * near * 0.50)
    set(.wash, clamp(abs(edgeSoon - edge) * 0.8, 0, 1.2) * near * near * 0.30 + near * 0.02)
    set(.rumble, 0.030 + near * 0.16)
    set(.surfTone, 300 + 5200 * near)
    // the wind comes in gusts
    let gust = Waves.noise(eye.x * 0.055 - time * 0.39, eye.y * 0.055 - time * 0.15)
    let wood = smooth(0, 25, eye.x)
    let rushing = game.soar * clamp(simd_length(game.state[game.who].velocity) / 5, 0, 1)  // past its ears as it glides
    set(.wind, 0.028 + 0.075 * gust * gust + 0.13 * rushing)
    set(.hiss, (0.006 + 0.030 * gust * gust) * wood)
    // the creek: how far is the nearest bit of it, and on which side
    var creekDistance: Float = 1e9
    var creekPoint = F3()
    let creekPoints = game.sim.creek.points
    for row in stride(from: 4, to: creekPoints.count, by: 45) {
      let point = creekPoints[row]
      let squared = (point.x - eye.x) * (point.x - eye.x) + (point.y - eye.y) * (point.y - eye.y)
      if squared < creekDistance {
        creekDistance = squared
        creekPoint = F3(point.x, point.y, point.z)
      }
    }
    creekDistance = creekDistance.squareRoot()
    set(.creek, 0.20 / (1 + pow(creekDistance / 3.2, 1.7)))
    set(.creekPan, place(creekPoint, shot).pan)
    let creekLevel = want[Channel.creek.rawValue]
    // now and then a single bubble
    if creekLevel > 0.02 && random() < shot.dt * 22 {
      let pitch = 420 + 1300 * random() * random()
      add(
        Note(
          at: random() * 0.016, attack: 0.003, decay: 0.03 + 0.06 * random(),
          volume: creekLevel * (0.05 + 0.28 * random() * random()),
          pan: place(creekPoint, shot).pan + random() * 0.8 - 0.4, echo: 0.15,
          path: [(0, pitch), (0.05, pitch * (1.2 + 0.7 * random()))], cutoff: 6000,
          overtone: 0, sine: 1))
    }
    // leaves brushing past
    var rustle: Float = 0
    var rustlePan: Float = 0
    for who in 0..<2 {
      let toy = game.state[who]
      let speed = min(2.4, simd_length(toy.velocity))
      let x = clamp(Int(toy.center.x + 256), 0, 511)
      let y = clamp(Int(toy.center.y + 256), 0, 511)
      let loudness =
        Float(plants[y * 512 + x]) / 255 * speed * place(toy.center, shot).gain
        * (toy.center.z - toy.ground < 0.7 ? 1 : 0)
      rustle += loudness
      rustlePan += loudness * place(toy.center, shot).pan
    }
    set(.rustle, min(0.20, rustle * 0.085))
    set(.rustlePan, rustle > 0.001 ? rustlePan / rustle : 0)
    // birds: varied thrush, Pacific wren and Swainson's thrush in the woods, gulls over the sand
    if clock > nextBird && wood > 0.3 {
      nextBird = clock + 2.5 + random() * 7
      let pan = random() * 1.8 - 0.9
      let loudness = 0.35 + 0.65 * random()
      let pick = random()
      if pick < 0.42 {  // varied thrush: one long, buzzing, lonely note
        let pitch: Float = [2650, 3100, 3520, 4150][Int(random() * 3.99)]
        add(
          Note(
            attack: 0.25, decay: 1.7, volume: 0.034 * loudness, pan: pan, echo: 0.9,
            path: [(0, pitch), (1.9, pitch * 0.998)], cutoff: 9000,
            overtone: 0.05, tremor: 74, tremorDepth: 0.45, sine: 1))
      } else if pick < 0.68 {  // Pacific wren: a very long, very fast jumble
        var at: Float = 0
        for _ in 0..<Int(26 + random() * 26) {
          let a = 3800 + random() * 3400
          add(
            Note(
              at: at, attack: 0.004, decay: 0.045, volume: 0.026 * loudness, pan: pan, echo: 0.7,
              path: [(0, a), (0.04, a * (0.7 + 0.6 * random()))], cutoff: 12000, overtone: 0, sine: 1))
          at += 0.052 + random() * 0.025
        }
      } else {  // Swainson's thrush: a flute that spirals upwards
        var at: Float = 0
        var pitch: Float = 1500
        for _ in 0..<7 {
          add(
            Note(
              at: at, attack: 0.02, decay: 0.17, volume: 0.032 * loudness, pan: pan, echo: 0.95,
              path: [(0, pitch), (0.05, pitch * 1.42), (0.10, pitch * 1.18), (0.17, pitch * 1.62)], cutoff: 9000,
              overtone: 0.08, sine: 1))
          at += 0.16
          pitch *= 1.13
        }
      }
    }
    if clock > nextGull {
      nextGull = clock + 5 + random() * 11
      let gain = 1 / (1 + pow(toShore / 45, 1.6))
      if gain > 0.12 {
        let pan = random() * 1.8 - 0.9
        let pitch = 900 + random() * 350
        let calls = 1 + Int(random() * 4.5)
        for call in 0..<calls {
          let start = Float(call) * 0.42
          add(
            Note(
              at: start, attack: 0.03, decay: 0.34, volume: 0.030 * gain, pan: pan, echo: 0.6,
              path: [(0, pitch), (0.07, pitch * 1.75), (0.20, pitch * 1.55), (0.34, pitch * 1.05)], cutoff: 4200,
              overtone: 0.6, tremor: 38,
              tremorDepth: 0.25))
        }
      }
    }
    for eye in game.sim.says.prefix(12) { say(eye, game.state[clamp(eye.who, 0, 1)].center, shot) }
  }

  /// Prepares the map of rustling leaves, and lets the game tell about landings and wading.
  private func listen(_ game: Game) {
    plants = [UInt8](repeating: 0, count: 512 * 512)
    var leafiness = [Float](repeating: 0, count: 512 * 512)
    let leavesOfKind = game.engine.assets.kinds.map { kind -> Float in
      kind.name.hasPrefix("fern")
        ? 0.55
        : kind.name.hasPrefix("salal") || kind.name.hasPrefix("berry") || kind.name.hasPrefix("huckle")
          ? 0.5 : kind.name.hasPrefix("deerfern") ? 0.35 : kind.name.hasPrefix("young") ? 0.3 : 0
    }
    let objects = game.engine.assets.objects.contents().bindMemory(
      to: PlacedObject.self, capacity: game.engine.assets.count)
    for i in 0..<game.engine.assets.count {
      let object = objects[i]
      let leaves = leavesOfKind[Int(object.kind)]
      if leaves > 0 {
        let x = Int(object.x + 256)
        let y = Int(object.y + 256)
        if x > 0 && y > 0 && x < 511 && y < 511 {
          leafiness[y * 512 + x] += leaves * object.scale
          for (stepX, stepY) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
            leafiness[(y + stepY) * 512 + x + stepX] += leaves * object.scale * 0.3
          }
        }
      }
    }
    for i in 0..<leafiness.count { plants[i] = UInt8(min(1, leafiness[i]) * 255) }
    game.sloshing = { [weak self, weak game] who, speed in
      guard let self, let game, let shot = self.lastShot else { return }
      self.slosh(who, speed, game.state[who].center, shot)
    }
    game.landed = { [weak self, weak game] who, hardness, kind in
      guard let self, let game, let shot = self.lastShot else { return }
      self.land(who, hardness, kind, game.state[who].center, shot)
    }
  }
  var lastShot: Shot?
  // --- the mixing itself, on the sound thread

  func render(_ count: Int, _ outLeft: UnsafeMutablePointer<Float>, _ outRight: UnsafeMutablePointer<Float>) {
    // take over new short sounds; if the game is adding one at this very moment, next time
    if os_unfair_lock_trylock(&lock) {
      for voice in queue {
        var free = -1
        for number in 0..<Sound.voiceCount where voices[number * Sound.voiceSize + Slot.on] == 0 {
          free = number
          break
        }
        if free >= 0 { for slot in 0..<Sound.voiceSize { voices[free * Sound.voiceSize + slot] = voice[slot] } }
      }
      queue.removeAll(keepingCapacity: true)
      os_unfair_lock_unlock(&lock)
    }
    let dt = 1 / rate
    let glide = 1 - exp(-dt * 7)

    memory.withUnsafeMutableBufferPointer { memory in
      loops.withUnsafeMutableBufferPointer { loops in

        /// a filter that lets low sounds through; `slot` says where it keeps its memory
        func lowPass(_ slot: Int, _ x: Float, _ amount: Float) -> Float {
          memory[slot] += (x - memory[slot]) * amount
          return memory[slot]
        }

        func level(_ channel: Channel) -> Float { now[channel.rawValue] }

        /// the filter amount that belongs to a pitch
        func amount(_ pitch: Float) -> Float { 1 - exp(-6.2832 * pitch * dt) }
        let at45 = amount(45)
        let at130 = amount(130)
        let at500 = amount(500)
        let at900 = amount(900)
        let at2200 = amount(2200)
        let at5200 = amount(5200)
        let at300 = amount(300)
        let at8000 = amount(8000)
        let surfAmount = amount(clamp(want[Channel.surfTone.rawValue], 200, 9000))
        // from here on: once for every sample, 48000 times a second
        for sample in 0..<count {
          for channel in 0..<Channel.count.rawValue { now[channel] += (want[channel] - now[channel]) * glide }
          let noise1 = random() * 2 - 1
          let noise2 = random() * 2 - 1
          let noise3 = random() * 2 - 1
          // surf: a deep roar under a hiss that swells as each wave falls
          let deep = lowPass(1, lowPass(0, noise1, at130), at130) * 5
          let boom = lowPass(2, noise1, at45) * 6
          let roar = deep * level(.crash) * 1.5 + (deep * 0.7 + boom * 0.4) * level(.rumble)
          let hiss =
            lowPass(3, (noise2 - lowPass(4, noise2, at500)), surfAmount) * level(.crash) * 0.60 + lowPass(
              5, noise3 - lowPass(6, noise3, at2200), surfAmount) * level(.wash)
          let surfPan = level(.surfPan)
          let surfLeft = (roar + hiss) * (1 - 0.45 * max(0, surfPan))
          let surfRight =
            (roar + hiss * 0.9 + lowPass(7, noise1, at900) * level(.crash) * 0.3) * (1 + 0.45 * min(0, surfPan))
          // wind, and needles hissing in it
          let windLeft = lowPass(9, lowPass(8, noise2, at300), at300) * 3.4
          let windRight = lowPass(11, lowPass(10, noise3, at300), at300) * 3.4
          let needlesLeft = lowPass(12, noise1 - lowPass(13, noise1, at5200), at8000)
          let needlesRight = lowPass(14, noise2 - lowPass(15, noise2, at5200), at8000)
          let forestLeft = windLeft * level(.wind) + needlesLeft * level(.hiss)
          let forestRight = windRight * level(.wind) + needlesRight * level(.hiss)
          // the creek: many small resonances, always changing
          var creek: Float = 0
          if level(.creek) > 0.002 {
            let trickle = lowPass(16, noise3 - lowPass(17, noise3, at500), at2200)
            memory[40] -= dt
            if memory[40] < 0 {
              memory[40] = 0.02 + 0.09 * random()
              memory[41] = random()
            }
            memory[42] -= dt
            if memory[42] < 0 {
              memory[42] = 0.015 + 0.06 * random()
              memory[43] = random()
            }
            memory[20] += (memory[41] - memory[20]) * dt * 38
            memory[21] += (memory[43] - memory[21]) * dt * 55
            for (number, base) in [(0, Float(620)), (1, 1050), (2, 1720)] {
              let pitch = base * (0.55 + 1.3 * (number == 1 ? memory[21] : memory[20]))
              let tuning = 2 * sin(.pi * min(0.24, pitch * dt))
              let slot = 22 + number * 2
              memory[slot] += tuning * memory[slot + 1]
              let high = trickle * 0.5 - memory[slot] - 0.30 * memory[slot + 1]
              memory[slot + 1] += tuning * high
              creek += memory[slot + 1] * (number == 0 ? 0.7 : 0.5)
            }
            creek = (creek * 0.75 + trickle * 0.45) * level(.creek)
          }
          let creekPan = level(.creekPan)
          let rustle =
            lowPass(30, (noise2 - lowPass(31, noise2, at2200)), at8000) * level(.rustle)
            * (0.55 + 0.9 * abs(lowPass(32, noise3, at130) * 4))
          let rustlePan = level(.rustlePan)
          var left = surfLeft + forestLeft + creek * (1 - max(0, creekPan)) + rustle * (1 - max(0, rustlePan))
          var right = surfRight + forestRight + creek * (1 + min(0, creekPan)) + rustle * (1 + min(0, rustlePan))
          var echo: Float = creek * 0.08
          for number in 0..<Sound.voiceCount {
            let voice = voices + number * Sound.voiceSize
            if voice[Slot.on] == 0 { continue }
            voice[Slot.clock] += dt
            let time = voice[Slot.clock]
            if time < 0 { continue }
            let attack = voice[Slot.attack]
            let decay = voice[Slot.decay]
            if time > attack + decay {
              voice[Slot.on] = 0
              continue
            }
            var loudness = time < attack ? time / attack : exp(log(0.004 as Float) * (time - attack) / decay)
            loudness *= voice[Slot.volume]
            if voice[Slot.tremorDepth] > 0 {
              loudness *= 1 - voice[Slot.tremorDepth] * (0.5 + 0.5 * sin(6.2832 * voice[Slot.tremor] * time))
            }
            var sample: Float
            if voice[Slot.kind] == 0 {
              let points = Int(voice[Slot.points])
              var pitch = voice[Slot.pitches + points - 1]
              if time < voice[Slot.times] {
                pitch = voice[Slot.pitches]
              } else {
                for point in 1..<max(2, points) where point < points && time < voice[Slot.times + point] {
                  let part =
                    (time - voice[Slot.times + point - 1])
                    / max(1e-4, voice[Slot.times + point] - voice[Slot.times + point - 1])
                  pitch =
                    voice[Slot.pitches + point - 1]
                    * pow(voice[Slot.pitches + point] / voice[Slot.pitches + point - 1], part)
                  break
                }
              }
              voice[Slot.phase] += pitch * dt
              voice[Slot.phase] -= voice[Slot.phase].rounded(.down)
              voice[Slot.overtonePhase] += pitch * 2.01 * dt
              voice[Slot.overtonePhase] -= voice[Slot.overtonePhase].rounded(.down)
              let part = voice[Slot.phase]
              sample =
                (voice[Slot.isSine] > 0 ? sin(6.2832 * part) : 4 * abs(part - 0.5) - 1) + voice[Slot.overtone]
                * sin(6.2832 * voice[Slot.overtonePhase])
              voice[Slot.smoothed] += (sample - voice[Slot.smoothed]) * (1 - exp(-6.2832 * voice[Slot.cutoff] * dt))
              sample = voice[Slot.smoothed]
            } else {
              let tuning = 2 * sin(.pi * min(0.24, voice[Slot.cutoff] * dt))
              voice[Slot.low] += tuning * voice[Slot.band]
              let high = (random() * 2 - 1) - voice[Slot.low] - voice[Slot.band] / max(0.4, voice[Slot.sharpness])
              voice[Slot.band] += tuning * high
              sample = voice[Slot.isBand] > 0 ? voice[Slot.band] : voice[Slot.low]
            }
            sample *= loudness
            left += sample * voice[Slot.left]
            right += sample * voice[Slot.right]
            echo += sample * voice[Slot.echo]
          }
          // trees all round give everything a long, soft tail
          var echoLeft: Float = 0
          var echoRight: Float = 0
          for loop in 0..<8 {
            let length = loops[loop].count
            let delayed = loops[loop][loopAt[loop]]
            loopSmooth[loop] += (delayed - loopSmooth[loop]) * 0.42
            loops[loop][loopAt[loop]] = echo * 0.22 + loopSmooth[loop] * 0.80
            loopAt[loop] = loopAt[loop] + 1 == length ? 0 : loopAt[loop] + 1
            if loop & 1 == 0 { echoLeft += delayed } else { echoRight += delayed }
          }

          /// blurs the echo, so that no single repeats can be heard
          func smear(_ loop: Int, _ sound: Float) -> Float {
            let length = loops[loop].count
            let delayed = loops[loop][loopAt[loop]]
            let fedBack = sound + delayed * 0.5
            loops[loop][loopAt[loop]] = fedBack
            loopAt[loop] = loopAt[loop] + 1 == length ? 0 : loopAt[loop] + 1
            return delayed - fedBack * 0.5
          }
          left += smear(9, smear(8, echoLeft)) * 0.8
          right += smear(11, smear(10, echoRight)) * 0.8
          let master = level(.master) * 0.85
          left *= master
          right *= master
          outLeft[sample] = left / (1 + abs(left) * 0.35)
          outRight[sample] = right / (1 + abs(right) * 0.35)
        }
      }
    }
    want[Channel.master.rawValue] = muted ? 0 : 1
  }
}
