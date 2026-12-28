// Command line options, and a few things every tool needs.

import Foundation
import ImageIO
import Metal
import UniformTypeIdentifiers
import simd

/// What was typed after the program's name: "--w 800 --mute" becomes ["w": "800", "mute": "1"].
let options: [String: String] = {
  var found: [String: String] = [:]
  let arguments = CommandLine.arguments
  var at = 1
  while at < arguments.count {
    if arguments[at].hasPrefix("--") {
      let name = String(arguments[at].dropFirst(2))
      if at + 1 < arguments.count && !arguments[at + 1].hasPrefix("--") {
        found[name] = arguments[at + 1]
        at += 2
      } else {
        found[name] = "1"
        at += 1
      }
    } else {
      at += 1
    }
  }
  return found
}()

/// an option that is a number, or `otherwise` if it isn't there
func number(_ name: String, _ otherwise: Float) -> Float { options[name].flatMap(Float.init) ?? otherwise }

/// writes a picture to a .png or .jpg file
func savePNG(_ texture: MTLTexture, _ path: String) {
  let width = texture.width
  let height = texture.height
  var pixels = [UInt8](repeating: 0, count: width * height * 4)
  texture.getBytes(&pixels, bytesPerRow: width * 4, from: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0)
  for at in 0..<(width * height) {
    pixels.swapAt(at * 4, at * 4 + 2)
    pixels[at * 4 + 3] = 255
  }
  let context = CGContext(
    data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  let type = path.hasSuffix("png") ? UTType.png : UTType.jpeg
  let file = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, type.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(
    file, context.makeImage()!, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
  CGImageDestinationFinalize(file)
}

/// The folder with models, pictures, shaders and the toys' code: inside the app, unless --assets names another one.
let assets =
  options["assets"].map { URL(fileURLWithPath: $0) } ?? Bundle.main.resourceURL!.appendingPathComponent("Assets")
let dev = MTLCreateSystemDefaultDevice()!

/// --go x,y,direction: start somewhere else
func startElsewhere(_ game: Game) {
  guard let text = options["go"] else { return }
  let numbers = text.split(separator: ",").map { Float($0)! }
  game.go(F2(numbers[0], numbers[1]), F2(cos(numbers[2] * .pi / 180), sin(numbers[2] * .pi / 180)))
}

/// An empty picture to draw into when there is no window.
func canvas(_ width: Int, _ height: Int) -> MTLTexture {
  let description = MTLTextureDescriptor.texture2DDescriptor(
    pixelFormat: .bgra8Unorm, width: width, height: height, mipmapped: false)
  description.usage = [.renderTarget, .shaderRead]
  description.storageMode = .shared
  return dev.makeTexture(descriptor: description)!
}

/// With --prof: how long each stage of a frame took.
func printStageTimes(_ engine: Engine, _ count: Int) {
  if engine.timedFrames == 0 { return }
  print(
    engine.stageTimes.sorted { $0.value > $1.value }.prefix(count).map {
      String(format: "%@ %.2f", $0.key, $0.value / Double(engine.timedFrames))
    }.joined(separator: "  "))
  engine.stageTimes = [:]
  engine.timedFrames = 0
}
