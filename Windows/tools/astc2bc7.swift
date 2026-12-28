// Turns the Mac's compressed pictures (ASTC) into the kind that every Windows graphics card understands (BC7).
//
//   astc2bc7 <folder with .tex files> <output folder>
//
// Both kinds store a square of 4 x 4 pixels in 16 bytes, so the .tex files keep their layout and size: a short header
// ("PBTX", number of pictures), then for each picture width, height, number of sizes, 1 for a colour, and the squares of all
// sizes, largest first. The graphics chip does the work: it reads the old picture and packs each square anew.

import Foundation
import Metal

let shaderCode = """
  #include <metal_stdlib>
  using namespace metal;

  // How far each of the 16 steps lies between the two colours of a square, in 64ths (fixed by the BC7 format).
  constant int steps[16] = {0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64};

  struct Ends {
    int4 low, high; // the two colours of a square, 0 to 255
  };

  // The nearest colour that can be stored: 7 bits for each channel, and one lowest bit that all four share.
  int4 storable(float4 color, int sharedBit) {
    return clamp(int4(round((color - sharedBit) / 2)), 0, 127) * 2 + sharedBit;
  }

  // Finds the best step for every pixel; returns the total error.
  int fit(thread const int4 *pixels, Ends ends, thread int *chosen) {
    int4 colors[16];
    for (int i = 0; i < 16; i++) {
      colors[i] = (ends.low * (64 - steps[i]) + ends.high * steps[i] + 32) >> 6;
    }
    int total = 0;
    for (int pixel = 0; pixel < 16; pixel++) {
      int best = 1 << 30;
      for (int i = 0; i < 16; i++) {
        int4 off = pixels[pixel] - colors[i];
        int error = off.x * off.x + off.y * off.y + off.z * off.z + off.w * off.w;
        if (error < best) {
          best = error;
          chosen[pixel] = i;
        }
      }
      total += best;
    }
    return total;
  }

  kernel void pack(uint2 square [[thread_position_in_grid]], texture2d<float> picture [[texture(0)]],
                   device uint4 *output [[buffer(0)]], constant uint2 &size [[buffer(1)]]) {
    int4 pixels[16];
    float4 mean = 0;
    for (uint i = 0; i < 16; i++) {
      pixels[i] = int4(round(picture.read(square * 4 + uint2(i % 4, i / 4)) * 255));
      mean += float4(pixels[i]) / 16;
    }

    // the direction in which the colours of this square differ most
    float4x4 spread = float4x4(0);
    float4 low = 255, high = 0;
    for (int i = 0; i < 16; i++) {
      float4 off = float4(pixels[i]) - mean;
      spread += float4x4(off * off.x, off * off.y, off * off.z, off * off.w);
      low = min(low, float4(pixels[i]));
      high = max(high, float4(pixels[i]));
    }
    float4 axis = high - low;
    for (int round = 0; round < 8; round++) {
      float4 next = spread * axis;
      float length = max(max(abs(next.x), abs(next.y)), max(abs(next.z), abs(next.w)));
      axis = length > 1e-4 ? next / length : axis;
    }
    axis = length(axis) > 1e-4 ? normalize(axis) : float4(.5);
    float nearest = 1e9, farthest = -1e9;
    for (int i = 0; i < 16; i++) {
      float along = dot(float4(pixels[i]) - mean, axis);
      nearest = min(nearest, along);
      farthest = max(farthest, along);
    }
    float4 start = mean + axis * nearest, end = mean + axis * farthest;

    // try the four ways to share the lowest bits, then improve the two colours and try again
    int bestError = 1 << 30;
    Ends best;
    int bestSteps[16];
    for (int round = 0; round < 4; round++) {
      int roundError = 1 << 30;
      int roundSteps[16];
      for (int bits = 0; bits < 4; bits++) {
        Ends ends = {storable(start, bits & 1), storable(end, bits >> 1)};
        int chosen[16];
        int error = fit(pixels, ends, chosen);
        if (error < roundError) {
          roundError = error;
          for (int i = 0; i < 16; i++) { roundSteps[i] = chosen[i]; }
        }
        if (error < bestError) {
          bestError = error;
          best = ends;
          for (int i = 0; i < 16; i++) { bestSteps[i] = chosen[i]; }
        }
      }
      // with the steps fixed, the two colours with the least error follow from a small system of equations
      float aa = 0, ab = 0, bb = 0;
      float4 toStart = 0, toEnd = 0;
      for (int i = 0; i < 16; i++) {
        float b = steps[roundSteps[i]] / 64., a = 1 - b;
        aa += a * a;
        ab += a * b;
        bb += b * b;
        toStart += a * float4(pixels[i]);
        toEnd += b * float4(pixels[i]);
      }
      float area = aa * bb - ab * ab;
      if (abs(area) < 1e-5) { break; }
      start = clamp((toStart * bb - toEnd * ab) / area, 0, 255);
      end = clamp((toEnd * aa - toStart * ab) / area, 0, 255);
    }
    // the first pixel's step is stored with 3 bits only, so it has to be below 8: swap the colours if it isn't
    if (bestSteps[0] > 7) {
      best = {best.high, best.low};
      for (int i = 0; i < 16; i++) { bestSteps[i] = 15 - bestSteps[i]; }
    }

    // write down the 128 bits, lowest first
    uint words[4] = {0, 0, 0, 0};
    uint at = 0;
    auto put = [&](uint value, uint bits) {
      words[at / 32] |= value << (at % 32);
      if (at % 32 + bits > 32) { words[at / 32 + 1] |= value >> (32 - at % 32); }
      at += bits;
    };
    put(64, 7); // "mode 6"
    for (int channel = 0; channel < 4; channel++) {
      put(uint(best.low[channel]) >> 1, 7);
      put(uint(best.high[channel]) >> 1, 7);
    }
    put(uint(best.low.x) & 1, 1);
    put(uint(best.high.x) & 1, 1);
    put(uint(bestSteps[0]), 3);
    for (int i = 1; i < 16; i++) { put(uint(bestSteps[i]), 4); }
    output[square.y * size.x + square.x] = uint4(words[0], words[1], words[2], words[3]);
  }
  """

let device = MTLCreateSystemDefaultDevice()!
let queue = device.makeCommandQueue()!
let library = try! device.makeLibrary(source: shaderCode, options: nil)
let pack = try! device.makeComputePipelineState(function: library.makeFunction(name: "pack")!)

/// packs one size of one picture anew
func convert(_ squares: Data, side: Int) -> Data {
  let description = MTLTextureDescriptor.texture2DDescriptor(
    pixelFormat: .astc_4x4_ldr, width: side, height: side, mipmapped: false)
  let picture = device.makeTexture(descriptor: description)!
  let count = side / 4
  squares.withUnsafeBytes {
    picture.replace(
      region: MTLRegionMake2D(0, 0, side, side), mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: count * 16)
  }
  let output = device.makeBuffer(length: count * count * 16, options: .storageModeShared)!
  var size = SIMD2<UInt32>(UInt32(count), UInt32(count))
  let commands = queue.makeCommandBuffer()!
  let encoder = commands.makeComputeCommandEncoder()!
  encoder.setComputePipelineState(pack)
  encoder.setTexture(picture, index: 0)
  encoder.setBuffer(output, offset: 0, index: 0)
  encoder.setBytes(&size, length: 8, index: 1)
  encoder.dispatchThreads(MTLSizeMake(count, count, 1), threadsPerThreadgroup: MTLSizeMake(8, 8, 1))
  encoder.endEncoding()
  commands.commit()
  commands.waitUntilCompleted()
  return Data(bytes: output.contents(), count: output.length)
}

let from = URL(fileURLWithPath: CommandLine.arguments[1])
let to = URL(fileURLWithPath: CommandLine.arguments[2])
try! FileManager.default.createDirectory(at: to, withIntermediateDirectories: true)
let files = try! FileManager.default.contentsOfDirectory(at: from, includingPropertiesForKeys: nil)
  .filter { $0.pathExtension == "tex" }.sorted { $0.path < $1.path }
for file in files {
  let data = try! Data(contentsOf: file)
  func number(_ at: Int) -> Int { Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: at, as: UInt32.self) }) }
  var result = data.prefix(8)
  var at = 8
  for _ in 0..<number(4) {
    let width = number(at)
    let sizes = number(at + 8)
    result += data[at..<(at + 16)]
    at += 16
    for size in 0..<sizes {
      let side = max(4, width >> size)
      let bytes = side / 4 * (side / 4) * 16
      result += convert(data.subdata(in: at..<(at + bytes)), side: side)
      at += bytes
    }
  }
  try! result.write(to: to.appendingPathComponent(file.lastPathComponent))
}
print(files.count, "picture files converted")
