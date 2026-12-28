// The program starts here. Without options it opens the window and you play. The options below run a tool instead and quit.

import AppKit

if let file = options["place"] {  // works out where the food grows and writes spots.json
  placeFood(Assets(dev, dev.makeCommandQueue()!, assets), file)
  exit(0)
}
if let name = options["test"] {
  switch name {
  case "toys": testWalking()
  case "forage": testForaging()
  case "climb": testClimbing()
  default:
    print("there is no test called", name)
    exit(1)
  }
  exit(0)
}
if let file = options["shot"] {
  drawStills(file)
  exit(0)
}
if let cameras = options["noise"] {
  measureNoise(cameras)
  exit(0)
}
if let script = options["play"] {
  playScript(script)
  exit(0)
}
if let file = options["wav"] {
  recordSound(file)
  exit(0)
}

setbuf(stdout, nil)
let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
