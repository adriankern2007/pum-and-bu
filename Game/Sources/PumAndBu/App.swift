// The window: draws the game 60 times a second, reads keys, mouse and game controllers, and shows the few words on screen.

import AppKit
import GameController
import Metal
import QuartzCore
import simd

/// The window: draws the game, listens to keys, mouse and game controllers, and shows the few words on screen.
final class GameView: NSView {
  let engine: Engine, game: Game, sound: Sound?
  let picture = CAMetalLayer()  // the renderer draws into this
  var link: CADisplayLink?  // calls `tick` whenever the screen is ready for a new picture

  // --- keys and mouse
  var keys = Set<UInt16>()  // held down right now
  var modifiers: NSEvent.ModifierFlags = []
  var tapped = Game.Input()  // pressed since the last frame
  var look = F2(), zoom: Float = 0
  var caught = false  // the mouse belongs to the game; Esc gives it back
  var padHeld: [Int: Bool] = [:]  // buttons of the game controller

  // --- words on the screen
  var help = CATextLayer(), message = CATextLayer(), pauseText = CATextLayer(), hintText = CATextLayer()
  var helpSeen = false
  var hintShown = ""  // "E  eat", "Space  climb" and so on
  var nextReminder = 0.0  // not before this time say "Space to get up" again
  static let smells = [
    "chanterelles", "a big bolete", "shrimp russulas", "salmonberries", "huckleberries", "strawberries", "sea lettuce",
    "sea beans",
  ]

  // --- keeping it smooth
  let sizes: [Float] = [0.85, 0.75, 0.65, 0.55, 0.46]  // of the window's own pixels, from sharp to fast
  var sizeStep = 0  // which of them is in use
  var slowFor: Float = 0, fastFor: Float = 0  // for how many seconds it has been too slow, or needlessly fast
  var autoSize = true

  // --- measurements for `--report`
  var last = 0.0, frames = 0, gaps: [Double] = [], mainMs = 0.0, slowFrames: [String] = []

  init(_ engine: Engine, _ game: Game, _ sound_: Sound?) {
    self.engine = engine
    self.game = game
    sound = sound_
    super.init(frame: .zero)
    wantsLayer = true
    layer = CALayer()
    layer!.backgroundColor = NSColor.black.cgColor
    picture.device = engine.device
    picture.pixelFormat = .bgra8Unorm
    picture.framebufferOnly = true
    picture.colorspace = CGColorSpace(name: CGColorSpace.sRGB)
    picture.maximumDrawableCount = 3
    picture.contentsGravity = .resize
    picture.isOpaque = true
    layer!.addSublayer(picture)
    sizeStep = clamp(Int(number("size", 1)), 0, sizes.count - 1)
    autoSize = options["size"] == nil
    for textLayer in [help, message, pauseText, hintText] {
      textLayer.alignmentMode = .center
      textLayer.isWrapped = true
      textLayer.opacity = 0
      textLayer.shadowOpacity = 0.75
      textLayer.shadowRadius = 5
      textLayer.shadowOffset = .zero
      textLayer.foregroundColor = NSColor.white.cgColor
      layer!.addSublayer(textLayer)
    }
    write(
      help,
      "W A S D  move      Shift  run      Space  jump, climb, or get up      Space held in the air  glide\nR  sniff for food      E  eat, or play      Tab  swap Pum and Bu      Mouse  look",
      17, .medium)
    write(pauseText, "Click to play", 26, .semibold)
    game.onSwap = { [weak self] who in self?.showName(who) }
    game.onSmell = { [weak self] kind, distance in self?.show("Mmm… " + GameView.smells[kind], 24, .semibold) }
    game.onFed = { [weak self] who, kind in
      if let view = self, who == view.game.who { view.show(view.game.food.kinds[kind].name, 26, .semibold) }
    }
  }

  required init?(coder: NSCoder) { nil }
  override var acceptsFirstResponder: Bool { true }
  override var isFlipped: Bool { false }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  func write(_ layer: CATextLayer, _ words: String, _ fitPicture: CGFloat, _ weight: NSFont.Weight) {
    let font = NSFont.systemFont(ofSize: fitPicture, weight: weight)
    let rounded = font.fontDescriptor.withDesign(.rounded) ?? font.fontDescriptor
    let paragraph = NSMutableParagraphStyle()
    paragraph.alignment = .center
    paragraph.lineSpacing = 6
    layer.string = NSAttributedString(
      string: words,
      attributes: [
        .font: NSFont(descriptor: rounded, size: fitPicture) ?? font, .foregroundColor: NSColor.white,
        .paragraphStyle: paragraph,
      ])
  }

  func fade(_ layer: CALayer, _ opacity: Float, _ seconds: Double) {
    CATransaction.begin()
    CATransaction.setAnimationDuration(seconds)
    layer.opacity = opacity
    CATransaction.commit()
  }

  /// the name of the toy you just swapped to
  func showName(_ who: Int) { show(who == 0 ? "Bu" : "Pum", 34, .bold) }

  /// words that come and go in the middle of the picture
  func show(_ words: String, _ fitPicture: CGFloat, _ weight: NSFont.Weight) {
    write(message, words, fitPicture, weight)
    message.removeAllAnimations()
    let animation = CAKeyframeAnimation(keyPath: "opacity")
    animation.values = [0, 1, 1, 0]
    animation.keyTimes = [0, 0.12, 0.65, 1]
    animation.duration = 1.9
    message.add(animation, forKey: "in")
  }

  override func layout() {
    super.layout()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    let scale = window?.backingScaleFactor ?? 2
    picture.frame = bounds
    for layer in [help, message, pauseText, hintText] { layer.contentsScale = scale }
    hintText.frame = CGRect(x: 0, y: bounds.height * 0.20, width: bounds.width, height: 32)
    help.frame = CGRect(x: 0, y: bounds.height * 0.07, width: bounds.width, height: 64)
    message.frame = CGRect(x: 0, y: bounds.height * 0.80, width: bounds.width, height: 48)
    pauseText.frame = CGRect(x: 0, y: bounds.height * 0.5 - 20, width: bounds.width, height: 40)
    CATransaction.commit()
    fitPicture()
  }

  /// how many pixels to draw: the window's size times the current step
  func fitPicture() {
    let scale = Float(window?.backingScaleFactor ?? 2) * sizes[sizeStep]
    let width = max(320, Int(Float(bounds.width) * scale)) & ~7
    let height = max(200, Int(Float(bounds.height) * scale)) & ~7
    if Int(picture.drawableSize.width) != width || Int(picture.drawableSize.height) != height {
      picture.drawableSize = CGSize(width: width, height: height)
    }
  }

  func begin() {
    link = displayLink(target: self, selector: #selector(tick(_:)))
    link!.preferredFrameRateRange = CAFrameRateRange(minimum: 50, maximum: 60, preferred: 60)
    link!.add(to: .main, forMode: .common)
    fade(help, 1, 1.2)
  }
  // --- keys and mouse

  override func keyDown(with event: NSEvent) {
    if event.modifierFlags.contains(.command) {
      super.keyDown(with: event)
      return
    }
    if event.isARepeat { return }
    keys.insert(event.keyCode)
    // these numbers are places on the keyboard, whatever letter is printed there
    switch event.keyCode {
    case 49: tapped.jump = true  // space
    case 48, 12: tapped.swap = true  // tab, Q
    case 14: tapped.play = true  // E: eat, or play
    case 15: tapped.sniff = true  // R
    case 53: catchMouse(false)  // esc
    case 3: window?.toggleFullScreen(nil)  // F
    case 46: sound?.mute()  // M
    default: break
    }
  }

  override func keyUp(with event: NSEvent) { keys.remove(event.keyCode) }
  override func flagsChanged(with event: NSEvent) { modifiers = event.modifierFlags }
  override func mouseDown(with event: NSEvent) { if !caught { catchMouse(true) } }
  func mouseTurned(_ event: NSEvent) { if caught { look += F2(Float(event.deltaX), Float(event.deltaY)) * 0.0030 } }
  override func mouseMoved(with event: NSEvent) { mouseTurned(event) }
  override func mouseDragged(with event: NSEvent) { mouseTurned(event) }
  override func rightMouseDragged(with event: NSEvent) { mouseTurned(event) }

  override func scrollWheel(with event: NSEvent) {
    zoom += Float(-event.scrollingDeltaY) * (event.hasPreciseScrollingDeltas ? 0.004 : 0.06)
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    for area in trackingAreas { removeTrackingArea(area) }
    addTrackingArea(
      NSTrackingArea(rect: bounds, options: [.mouseMoved, .activeInKeyWindow, .inVisibleRect], owner: self))
  }

  /// hold the pointer while playing, and always give it back on Esc or when another window comes forward
  func catchMouse(_ on: Bool) {
    if on == caught { return }
    caught = on
    CGAssociateMouseAndMouseCursorPosition(on ? 0 : 1)
    if on {
      NSCursor.hide()
    } else {
      NSCursor.unhide()
      keys.removeAll()
    }
    look = F2()
    fade(pauseText, on ? 0 : 1, 0.25)
  }
  // --- sixty times a second

  /// everything pressed, moved and scrolled since the last frame
  func readInput(_ dt: Float) -> Game.Input {
    var input = tapped
    tapped = Game.Input()
    func isDown(_ codes: UInt16...) -> Float { codes.contains { keys.contains($0) } ? 1 : 0 }
    // W A S D and the arrow keys
    input.stick = F2(isDown(2, 124) - isDown(0, 123), isDown(13, 126) - isDown(1, 125))
    let length = simd_length(input.stick)
    if length > 1 { input.stick /= length }
    input.run = modifiers.contains(.shift)
    input.held = keys.contains(49)
    input.look = look
    input.zoom = zoom
    look = F2()
    zoom = 0
    if let pad = GCController.current?.extendedGamepad {
      /// ignores tiny movements: sticks never rest exactly in the middle
      func withoutDrift(_ x: Float, _ y: Float) -> F2 {
        let stick = F2(x, y)
        let length = simd_length(stick)
        return length < 0.14 ? F2() : stick / length * min(1, (length - 0.14) / 0.8)
      }
      let leftStick = withoutDrift(pad.leftThumbstick.xAxis.value, pad.leftThumbstick.yAxis.value)
      let rightStick = withoutDrift(pad.rightThumbstick.xAxis.value, pad.rightThumbstick.yAxis.value)
      if simd_length(leftStick) > 0 { input.stick = leftStick }
      input.look += F2(rightStick.x, -rightStick.y) * simd_length(rightStick) * dt * 2.6
      if pad.rightTrigger.value > 0.3 || pad.buttonB.isPressed { input.run = true }

      func justPressed(_ button: GCControllerButtonInput, _ number: Int) -> Bool {
        let pressed = button.isPressed
        defer { padHeld[number] = pressed }
        return pressed && !(padHeld[number] ?? false)
      }
      if justPressed(pad.buttonA, 0) { input.jump = true }
      if pad.buttonA.isPressed { input.held = true }
      if justPressed(pad.buttonY, 1) { input.swap = true }
      if justPressed(pad.buttonX, 2) { input.play = true }
      if justPressed(pad.leftTrigger, 3) || justPressed(pad.leftShoulder, 4) { input.sniff = true }
      input.zoom += (pad.dpad.down.value - pad.dpad.up.value) * dt
    }
    return input
  }

  @objc func tick(_ link: CADisplayLink) {
    let now = link.targetTimestamp
    let dt = last == 0 ? 1 / 60 : now - last
    last = now
    frames += 1
    if frames > 60 {
      gaps.append(dt)
      if gaps.count > 6000 { gaps.removeFirst(3000) }
    }
    let start = CFAbsoluteTimeGetCurrent()
    // 1. read keys and mouse, 2. let the game go one step on, 3. sound, 4. draw it
    let input = readInput(Float(dt))
    if game.moved > 3 && !helpSeen {
      helpSeen = true
      fade(help, 0, 2)
    }
    // it is lying down and you are trying to walk
    if game.state[game.who].down && simd_length(input.stick) > 0.1 && now > nextReminder {
      nextReminder = now + 7
      show("Space  to get up", 22, .semibold)
    }
    let shot = game.frame(Float(dt), input)
    if game.hint != hintShown {
      hintShown = game.hint
      if !hintShown.isEmpty { write(hintText, hintShown, 20, .semibold) }
      fade(hintText, hintShown.isEmpty ? 0 : 1, hintShown.isEmpty ? 0.12 : 0.2)
    }
    let played = CFAbsoluteTimeGetCurrent()
    if let sound {
      sound.lastShot = shot
      sound.update(game, shot)
    }
    let heard = CFAbsoluteTimeGetCurrent()
    guard let drawable = picture.nextDrawable() else { return }
    let gotDrawable = CFAbsoluteTimeGetCurrent()
    engine.render(shot, drawable.texture) { $0.present(drawable) }
    let drawn = CFAbsoluteTimeGetCurrent()
    if options["report"] != nil && frames > 60 && (dt > 0.03 || drawn - start > 0.02) {
      slowFrames.append(
        String(
          format:
            "frame %d at %.0f,%.0f gap %.0f: gpu %.1f  toys+game %.1f sound %.1f window %.1f draw %.1f (ground made %d, toy step %.1f)",
          frames, game.lastEye.x, game.lastEye.y, dt * 1000, engine.gpuLast, (played - start) * 1000,
          (heard - played) * 1000, (gotDrawable - heard) * 1000,
          (drawn - gotDrawable) * 1000, game.solids.made, game.sim.lastMs))
    }
    mainMs = mainMs * 0.95 + (CFAbsoluteTimeGetCurrent() - start) * 50
    // keep it smooth: if the graphics chip can't hold 60, draw a little smaller; if it is idling, a little larger
    if autoSize && frames > 120 {
      let graphicsMs = Float(engine.gpuMs)
      slowFor = graphicsMs > 19 || dt > 0.021 ? slowFor + Float(dt) : max(0, slowFor - Float(dt) * 2)
      fastFor = graphicsMs < 11 ? fastFor + Float(dt) : 0
      if slowFor > 0.9 && sizeStep < sizes.count - 1 {
        sizeStep += 1
        slowFor = -1.5
        fitPicture()
      } else if fastFor > 6 && sizeStep > 0 {
        sizeStep -= 1
        fastFor = 0
        slowFor = -1.5
        fitPicture()
      }
    }
  }
}

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate {
  var window: NSWindow!, view: GameView!, sound: Sound?

  func applicationDidFinishLaunching(_ count: Notification) {
    // the menu
    let menuBar = NSMenu()
    let appItem = NSMenuItem()
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Quit Pum and Bu", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu
    menuBar.addItem(appItem)
    NSApp.mainMenu = menuBar

    // the window
    let screen = NSScreen.main!.visibleFrame
    let width = min(screen.width * 0.92, 1512)
    let height = min(screen.height * 0.92, width * 0.65)
    window = NSWindow(
      contentRect: NSRect(x: screen.midX - width / 2, y: screen.midY - height / 2, width: width, height: height),
      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Pum and Bu"
    window.backgroundColor = .black
    window.collectionBehavior = [.fullScreenPrimary]
    window.delegate = self
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 640, height: 420)

    // the game
    let engine = Engine(dev, assets)
    engine.quality = number("q", 0.5)
    let game = Game(engine)
    if let text = options["go"] {
      let place = text.split(separator: ",").map { Float($0)! }
      game.go(F2(place[0], place[1]), F2(cos(place[2] * .pi / 180), sin(place[2] * .pi / 180)))
    }
    sound = options["mute"] == nil ? Sound() : nil
    view = GameView(engine, game, sound)
    window.contentView = view
    window.acceptsMouseMovedEvents = true
    window.makeFirstResponder(view)
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if options["full"] != nil { window.toggleFullScreen(nil) }
    view.begin()
    if options["report"] == nil { view.catchMouse(true) }
    if options["keys"] != nil { tryKeys() }

    // --report 30: plays by itself for 30 seconds and says how smoothly it ran
    if let duration = options["report"].flatMap(Double.init) {
      let view = view!
      var seconds = 0.0
      view.autoSize = options["auto"] != nil
      Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { _ in
        seconds += 1 / 60
        view.keys = Int(seconds / 4) % 3 == 2 ? [13, 2] : [13]
        view.modifiers = Int(seconds / 6) % 2 == 1 ? .shift : []
        if Int(seconds * 60) % 200 == 0 { view.tapped.jump = true }
        if Int(seconds * 60) % 500 == 0 { view.tapped.swap = true }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + duration) {
        let gaps = view.gaps.sorted()
        let count = gaps.count
        print(
          String(
            format:
              "%d frames, average %.1f a second, middle gap %.1f ms, 99th %.1f, worst %.1f; graphics %.1f ms, main %.1f ms, toys %.1f ms; drawn at %d x %d, window %@",
            count, Double(count) / gaps.reduce(0, +), gaps[count / 2] * 1000, gaps[count * 99 / 100] * 1000,
            gaps[count - 1] * 1000, engine.gpuMs, view.mainMs,
            game.sim.ms, Int(view.picture.drawableSize.width), Int(view.picture.drawableSize.height),
            "\(view.bounds.size)"))
        print(
          (view.slowFrames.prefix(4) + ["… \(view.slowFrames.count) slow frames in all"] + view.slowFrames.suffix(7))
            .joined(separator: "\n"))
        exit(0)
      }
    }
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { true }
  func applicationWillTerminate(_ n: Notification) { view?.catchMouse(false) }

  /// another window comes forward: let go of everything
  func windowDidResignKey(_ n: Notification) {
    view?.catchMouse(false)
    view?.keys = []
    view?.modifiers = []
  }

  // --keys: presses real keys through the window and says what each one did
  func tryKeys() {
    let view = view!
    let game = view.game

    func key(_ code: UInt16, _ down: Bool, _ modifiers: NSEvent.ModifierFlags = []) {
      window.sendEvent(
        NSEvent.keyEvent(
          with: down ? .keyDown : .keyUp, location: .zero, modifierFlags: modifiers,
          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
          characters: "",
          charactersIgnoringModifiers: "", isARepeat: false, keyCode: code)!)
    }

    func place() -> F3 { game.state[game.who].center }

    func ahead(_ from: F3) -> String {
      let moved = place() - from
      let forward = F2(cos(game.yaw), sin(game.yaw))
      let right = F2(forward.y, -forward.x)
      return String(
        format: "ahead %.2f, right %.2f", simd_dot(F2(moved.x, moved.y), forward), simd_dot(F2(moved.x, moved.y), right)
      )
    }
    print("window", window.windowNumber)
    var away = 0
    Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { [self] _ in
      if !view.caught || !window.isKeyWindow { away += 1 }
    }

    func note() -> String {
      defer { away = 0 }
      return (game.state[game.who].down ? "  (lying down)" : "")
        + (away > 2 ? String(format: "  (paused for %.1f s: another window was in front)", Double(away) * 0.02) : "")
    }
    var due = 1.5
    var steps: [(Double, () -> Void)] = []
    var clockStart = 0.0
    var late = 0.0

    /// do this, then wait so many seconds before the next step
    func then(_ wait: Double, _ action: @escaping () -> Void) {
      steps.append((due, action))
      due += wait
    }
    // one steady clock runs the steps strictly in order: timers set far ahead may fire late and in bunches
    let clock = DispatchSource.makeTimerSource(flags: .strict, queue: .main)
    clock.schedule(deadline: .now(), repeating: 0.005, leeway: .nanoseconds(0))
    clock.setEventHandler {
      let now = CACurrentMediaTime()
      if clockStart == 0 { clockStart = now }
      if let next = steps.first, now - clockStart - late >= next.0 {
        late = max(late, now - clockStart - next.0)
        steps.removeFirst()
        next.1()
      }
      if steps.isEmpty { clock.cancel() }
    }
    DispatchQueue.main.async { clock.resume() }
    var from = F3()
    var yawBefore: Float = 0
    var highest: Float = 0
    var eatenBefore = 0
    for (code, name) in [(13, "W"), (1, "S"), (0, "A"), (2, "D"), (126, "up arrow")] as [(UInt16, String)] {
      then(1.6) {
        from = place()
        key(code, true)
      }
      then(0.7) {
        key(code, false)
        print("\(name):", ahead(from) + note())
      }
    }
    then(0.05) {
      from = place()
      highest = 0
      key(49, true)
      key(49, false)
    }
    for _ in 0..<12 { then(0.06) { highest = max(highest, place().z - from.z) } }
    then(1) { print(String(format: "Space: rose %.2f m", highest) + note()) }

    func how() -> String {
      let toy = game.state[game.who]
      return String(format: "%@, tilt %.2f", toy.down ? "lying down" : "up", toy.up.z)
    }
    then(3) { game.sim.knock(game.who, 1) }
    then(0) {
      print("Knocked over, 3 s later:", how())
      key(13, true)
    }
    then(1.2) {}
    then(0) {
      key(13, false)
      print(
        "Tried to walk for 1.2 s:", how(), "- on screen:",
        (view.message.string as? NSAttributedString)?.string ?? "nothing")
    }
    then(0.05) {
      key(49, true)
      key(49, false)
    }
    then(1.2) {}
    then(0.5) { print("Space:", how()) }
    then(1.2) {
      print("Tab: was", game.who == 0 ? "Bu" : "Pum", terminator: "")
      key(48, true)
      key(48, false)
    }
    then(0.3) { print(", now", game.who == 0 ? "Bu" : "Pum") }
    then(0.4) {
      yawBefore = game.yaw
      view.catchMouse(true)
      let event = CGEvent(
        mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: .zero, mouseButton: .left)!
      event.setIntegerValueField(.mouseEventDeltaX, value: 200)
      view.mouseMoved(with: NSEvent(cgEvent: event)!)
    }
    then(0.2) { print(String(format: "Mouse 200 to the right: turned %.0f degrees", (game.yaw - yawBefore) * 57.3)) }
    // R smells out the nearest food; then the toy is set down next to it and E eats it
    then(0.5) {
      print("R:", terminator: " ")
      key(15, true)
      key(15, false)
    }
    then(3.2) {}
    then(0.1) {
      guard let scent = game.food.scent else {
        print("no scent")
        return
      }
      let food = game.food.spots[scent.spot]
      let beside = scent.path[max(0, scent.path.count - 40)]
      let side = simd_normalize(F2(beside.x - food.place.x, beside.y - food.place.y) + F2(1e-4, 0))
      print("smells", game.food.kinds[food.kind].name, String(format: "%.1f m away", scent.length))
      game.sim.put(game.who, food.place.x + side.x * 0.3, food.place.y + side.y * 0.3, yaw: atan2(-side.y, -side.x))
      eatenBefore = game.food.eaten.reduce(0, +)
    }
    then(1) {}
    then(0.1) {
      print("Next to it, on screen:", (view.message.string as? NSAttributedString)?.string ?? "nothing")
      key(14, true)
      key(14, false)
    }
    then(0.6) {}
    then(16) { print("E:", game.state[game.who].mode == 2 ? "eating" : "nothing happened") }
    then(0.1) { print("16 s later: eaten", game.food.eaten.reduce(0, +) - eatenBefore) }
    then(0.5) {
      key(13, true)
      self.windowDidResignKey(Notification(name: NSWindow.didResignKeyNotification))
      print("Switching apps with W held: keys still down", view.keys.count, ", mouse caught", view.caught)
    }
    then(0) { exit(0) }
  }
}
