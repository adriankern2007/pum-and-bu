// Small tools the whole game shares: short names for vectors, easing, the data block every shader reads,
// the shape of the ground, and repeatable random numbers.

import Foundation
import Metal
import simd

// Short names for the vector types used everywhere. The world is in metres; z points up, the sea lies towards -x.
typealias F2 = SIMD2<Float>
typealias F3 = SIMD3<Float>
typealias F4 = SIMD4<Float>
typealias M4 = float4x4

// --- numbers
func clamp<T: Comparable>(_ value: T, _ low: T, _ high: T) -> T { min(max(value, low), high) }

/// the value `amount` (0 to 1) of the way from one number to the other
func mix(_ from: Float, _ to: Float, _ amount: Float) -> Float { from + (to - from) * amount }

/// 0 before `start`, 1 after `end`, and a soft S-curve in between
func smooth(_ start: Float, _ end: Float, _ x: Float) -> Float {
  let amount = clamp((x - start) / (end - start), 0, 1)
  return amount * amount * (3 - 2 * amount)
}

/// how far to move towards a goal in this step, so that the motion looks the same at any frame rate
func ease(_ rate: Float, _ seconds: Float) -> Float { 1 - exp(-rate * seconds) }

/// an angle brought into the range from -180 to 180 degrees
func wrap(_ angle: Float) -> Float { atan2(sin(angle), cos(angle)) }
extension F4 { var xyz: F3 { F3(x, y, z) } }

/// Everything about the current picture that the shaders need to know. The memory layout must stay the same as
/// `Frame` in `00_common.metal`: same fields, same order.
struct Frame {
  // matrices that take a place in the world to a place on the screen
  var viewProj = M4(1)  // with this frame's tiny sideways shift (see `jitter`)
  var viewProjSteady = M4(1)  // without the shift
  var prevViewProj = M4(1)  // the steady one of the frame before, to find where things were
  var invViewProj = M4(1)  // back from the screen into the world
  var view = M4(1)  // world to camera, without perspective
  // the same for the four shadow maps, from the sharp one round the toy to the one that covers the far hills
  var shadowMatrix0 = M4(1)
  var shadowMatrix1 = M4(1)
  var shadowMatrix2 = M4(1)
  var shadowMatrix3 = M4(1)

  var eye = F4()  // where the camera is
  var sunDir = F4()  // the direction towards the sun
  var sunColor = F4()
  var time = F4()  // now, last frame, length of this frame (seconds), frame number
  var resolution = F4()  // width, height, 1 / width, 1 / height of the picture being drawn
  var jitter = F4()  // this frame's shift, in pixels: every frame samples slightly different spots
  var focus = F4()  // the toy you play
  var shadowRadius = F4()  // half the width of each shadow map, in metres
  var pushArea = F4()  // the square of bent plants round the toy: corner x, corner y, side
  var pushAreaBefore = F4()  // the same, one frame ago
  var lightGridOrigin = F4()  // the grid of bounced light: corner x, y, z, size of a cell
  var lightGridSize = F4()  // number of cells along x, y, z
  var misc = F4()  // compass direction of the sun, brightness of the sky, corner x and y of the ripple patch
  var lens = F4()  // near plane, zoom, half the picture's width and height at a distance of 1 m
  var fogStrength = F4()  // how strongly sunlight and shade light the mist
  var toyPlace0 = F4()  // the toy you play
  var toyPlace1 = F4()  // its friend
  var toyVelocity0 = F4()  // xyz: velocity, w: height of the water where it is (-99 = dry)
  var toyVelocity1 = F4()
  var spare = F4()
}

/// One thing standing in the world (a fern, a trunk, a stone). 32 bytes, read straight from instances.bin.
struct PlacedObject {
  var x: Float, y: Float, z: Float
  var scale: Float
  var rotation: SIMD4<Int16>  // a quaternion, times 32767
  var kind: UInt16  // which entry of meshes.json
  var flags: UInt16  // 16 follows the ground under it, 64 mossy stump, 128 mossy log (see settle.py)
  var random: Float  // a number of its own, 0 to 1, for small differences in colour and sway
}

/// A round piece of a toy, as the plants and the sand feel it.
struct Ball {
  var placeAndRadius: F4
  var velocity: F4
}

/// The shape of the bare ground, for walking on.
final class GroundShape {
  // a grid of 2048 x 2048 heights, 25 cm apart, with the middle of the world at its centre
  let samples = 2048
  let heights: [Float]
  // where the waterline lies (its x), every 4 m along the coast
  let shore: [Float]

  init(_ folder: URL, _ shore: [Float]) {
    let data = try! Data(contentsOf: folder.appendingPathComponent("height.bin"))
    heights = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    self.shore = shore
  }

  /// Height at a place. Blends the 16 samples around it along a smooth curve (a cubic B-spline), exactly as the shaders do,
  /// so that the toys stand on the ground you see.
  func at(_ x: Float, _ y: Float) -> Float {
    let gridX = clamp((x + 256) * 4 - 0.5, 1, Float(samples - 3))
    let gridY = clamp((y + 256) * 4 - 0.5, 1, Float(samples - 3))
    let column = Int(gridX)
    let row = Int(gridY)
    let fracX = gridX - Float(column)
    let fracY = gridY - Float(row)

    /// how much each of the four neighbours counts, for a point `frac` of the way between the middle two
    func weights(_ frac: Float) -> (Float, Float, Float, Float) {
      let rest = 1 - frac
      return (
        rest * rest * rest / 6, (4 - 6 * frac * frac + 3 * frac * frac * frac) / 6,
        (4 - 6 * rest * rest + 3 * rest * rest * rest) / 6, frac * frac * frac / 6
      )
    }
    let weightX = weights(fracX)
    let weightY = weights(fracY)
    var sum: Float = 0
    for (step, weight) in [weightY.0, weightY.1, weightY.2, weightY.3].enumerated() {
      let index = (row + step - 1) * samples + column
      sum +=
        weight
        * (weightX.0 * heights[index - 1] + weightX.1 * heights[index] + weightX.2 * heights[index + 1] + weightX.3
          * heights[index + 2])
    }
    return sum
  }

  /// the x of the waterline at this place along the coast
  func shoreX(_ y: Float) -> Float {
    let position = clamp((y + 256) / 4 - 0.03, 0, 126.99)
    let index = Int(position)
    return mix(shore[index], shore[index + 1], position - Float(index))
  }
}

/// Random numbers that come out the same every time, for tests.
struct SplitMix {
  var state: UInt64
  init(_ seed: UInt64) { self.state = seed }

  mutating func next() -> UInt64 {
    state &+= 0x9E3779B97F4A7C15
    var mixed = state
    mixed = (mixed ^ (mixed >> 30)) &* 0xBF58476D1CE4E5B9
    mixed = (mixed ^ (mixed >> 27)) &* 0x94D049BB133111EB
    return mixed ^ (mixed >> 31)
  }
}
