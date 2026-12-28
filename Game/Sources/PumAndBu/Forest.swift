// The trunks of the trees, all the way up: the camera must stay out of them. (What the toys feel when they climb is the
// same data, read by Assets/toys/trees.js.)

import Foundation
import simd

/// Every tree of the forest as a stack of circles.
final class Forest {
  /// one kind of trunk, for a tree of size 1
  private struct Trunk {
    var heights: [Float]  // of its rings
    var middles: [F2]
    var radius: [Float]  // the thickest direction of each ring
  }

  private struct Tree {
    var trunk: Int
    var foot: F3
    var size: Float
    var upright: simd_quatf  // takes a point of the world, seen from the foot, into the model
  }

  private static let square: Float = 4  // trees are looked up by squares of 4 m
  private var trunks: [Trunk] = []
  private var trees: [Tree] = []
  private var treesIn: [Int: [Int]] = [:]  // square -> trees that stand there

  private static func key(_ column: Int, _ row: Int) -> Int { (column + 512) * 1024 + row + 512 }

  /// folder: the one with climb.json
  init(_ folder: URL) {
    let data = try! Data(contentsOf: folder.appendingPathComponent("climb.json"))
    let world = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    for trunk in world["trunks"] as! [[String: Any]] {
      let rings = trunk["radius"] as! [[NSNumber]]
      trunks.append(
        Trunk(
          heights: (trunk["heights"] as! [NSNumber]).map(\.floatValue),
          middles: (trunk["middle"] as! [[NSNumber]]).map { F2($0[0].floatValue, $0[1].floatValue) },
          radius: rings.map { ring in ring.map(\.floatValue).max()! }))
    }
    for numbers in world["trees"] as! [[NSNumber]] {
      let n = numbers.map(\.floatValue)
      let turn = simd_quatf(ix: n[5], iy: n[6], iz: n[7], r: n[8])
      let key = Forest.key(Int((n[1] / Forest.square).rounded(.down)), Int((n[2] / Forest.square).rounded(.down)))
      treesIn[key, default: []].append(trees.count)
      trees.append(Tree(trunk: Int(n[0]), foot: F3(n[1], n[2], n[3]), size: n[4], upright: turn.inverse))
    }
  }

  /// is this point in a trunk, or closer to one than `margin`?
  func blocks(_ point: F3, _ margin: Float) -> Bool {
    let column = Int((point.x / Forest.square).rounded(.down))
    let row = Int((point.y / Forest.square).rounded(.down))
    for x in (column - 1)...(column + 1) {
      for y in (row - 1)...(row + 1) {
        for number in treesIn[Forest.key(x, y)] ?? [] {
          let tree = trees[number]
          let trunk = trunks[tree.trunk]
          let local = tree.upright.act(point - tree.foot) / tree.size
          guard local.z > 0.6, local.z < trunk.heights.last! else { continue }  // the foot is in `Solids`
          let ring = trunk.heights.firstIndex { $0 >= local.z }!
          let share = ring == 0 ? 0 : (local.z - trunk.heights[ring - 1]) / (trunk.heights[ring] - trunk.heights[ring - 1])
          let below = max(0, ring - 1)
          let middle = trunk.middles[below] + (trunk.middles[ring] - trunk.middles[below]) * share
          let radius = trunk.radius[below] + (trunk.radius[ring] - trunk.radius[below]) * share
          if simd_distance(F2(local.x, local.y), middle) < radius + margin / tree.size { return true }
        }
      }
    }
    return false
  }
}
