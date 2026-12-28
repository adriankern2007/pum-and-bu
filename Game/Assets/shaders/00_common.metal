// Shared by all shaders: the data of the current frame, random numbers and noise, the shape of the land, wind, shadows,
// bounced light, sky and mist.
//
// All .metal files are joined in the order of their names and compiled together when the game starts.
// Words that come up often:
//   smooth(a, b, x)   0 below a, 1 above b, a soft S-curve in between (also works backwards, with a above b)
//   uv                a place in a picture, 0 to 1 from the top left corner
//   N, V, L           directions: away from the surface, to the camera, to the sun

#include <metal_stdlib>
using namespace metal;

// Everything about the current picture. The same layout as `Frame` in Kit.swift, where every field is explained.
struct Frame {
  float4x4 viewProj, viewProjSteady, prevViewProj, invViewProj, view;
  float4x4 shadowMatrix[4];
  float4 eye;
  float4 sunDir, sunColor;
  float4 time;       // now, last frame, length of this frame, frame number
  float4 resolution; // width, height, 1 / width, 1 / height
  float4 jitter;
  float4 focus;
  float4 shadowRadius;             // half the width of each shadow map, in metres
  float4 pushArea, pushAreaBefore; // square of bent plants: corner x, y, side
  float4 lightGridOrigin;          // corner x, y, z, size of a cell
  float4 lightGridSize;            // cells along x, y, z
  float4 misc;                     // compass direction of the sun, brightness of the sky, corner of the ripple patch
  float4 lens;                     // near plane, zoom, half width and height of the picture at 1 m
  float4 fogStrength;
  float4 toyPlace[2], toyVelocity[2]; // w of the velocity: height of the water there
  float4 spare;
};

// One thing standing in the world, as in instances.bin.
struct PlacedObject {
  packed_float3 place;
  float scale;
  short4 rotation; // quaternion times 32767
  ushort kind, flags;
  float random;
};

// One corner of a model's triangles.
struct Corner {
  packed_float3 place;
  short2 normal; // which way the surface faces, packed (see unpackDirection)
  packed_float2 uv;
  uchar4 info; // shade in creases, how much it sways, a number of its own, spare
};

// Ways of reading a picture: does it repeat or stop at the edge, and does it use the smaller copies ("mips") far away?
constexpr sampler clampLinear(filter::linear, address::clamp_to_edge);
constexpr sampler clampMips(filter::linear, mip_filter::linear, address::clamp_to_edge);
constexpr sampler repeatSharp(filter::linear, mip_filter::linear, address::repeat, max_anisotropy(8));
constexpr sampler repeatLinear(filter::linear, mip_filter::linear, address::repeat);
constexpr sampler nearestPixel(filter::nearest, address::clamp_to_edge);
constexpr sampler skySampler(filter::linear, mip_filter::linear, s_address::repeat, t_address::clamp_to_edge);

constant float PI = 3.14159265;

inline float smooth(float start, float end, float x) {
  float amount = saturate((x - start) / (end - start));
  return amount * amount * (3 - 2 * amount);
}

// --- random numbers and noise
// Turns a whole number into another one that looks unrelated.
inline uint scramble(uint x) {
  x ^= x >> 16;
  x *= 0x7feb352dU;
  x ^= x >> 15;
  x *= 0x846ca68bU;
  x ^= x >> 16;
  return x;
}

// a random number from 0 to 1 that belongs to a whole number
inline float random(uint x) {
  return float(scramble(x) >> 8) / 16777216.;
}

// … or to a place on a grid
inline float randomAt2(int2 cell) {
  return random(uint(cell.x) * 73856093u ^ uint(cell.y) * 19349663u);
}

inline float randomAt3(int3 cell) {
  return random(uint(cell.x) * 73856093u ^ uint(cell.y) * 19349663u ^ uint(cell.z) * 83492791u);
}

inline float2 randomPairAt(int2 cell) {
  uint number = scramble(uint(cell.x) * 73856093u ^ uint(cell.y) * 19349663u);
  return float2(float(number >> 8) / 16777216., random(number + 17u));
}

// smooth random hills: a random value at every whole position, blended in between
inline float noise2(float2 p) {
  float2 whole = floor(p);
  float2 part = p - whole;
  part = part * part * (3 - 2 * part);
  int2 cell = int2(whole);
  return mix(mix(randomAt2(cell), randomAt2(cell + int2(1, 0)), part.x),
             mix(randomAt2(cell + int2(0, 1)), randomAt2(cell + 1), part.x), part.y);
}

inline float noise3(float3 p) {
  float3 whole = floor(p);
  float3 part = p - whole;
  part = part * part * (3 - 2 * part);
  int3 cell = int3(whole);
  return mix(mix(mix(randomAt3(cell), randomAt3(cell + int3(1, 0, 0)), part.x),
                 mix(randomAt3(cell + int3(0, 1, 0)), randomAt3(cell + int3(1, 1, 0)), part.x), part.y),
             mix(mix(randomAt3(cell + int3(0, 0, 1)), randomAt3(cell + int3(1, 0, 1)), part.x),
                 mix(randomAt3(cell + int3(0, 1, 1)), randomAt3(cell + 1), part.x), part.y),
             part.z);
}

// several sizes of noise on top of each other, like clouds
inline float layeredNoise(float2 p) {
  return .53 * noise2(p) + .27 * noise2(p * 2.03 + 5.1) + .13 * noise2(p * 4.1 + 9.7) + .07 * noise2(p * 8.3 + 3.3);
}

// a fine, even pattern of numbers from 0 to 1 that changes every frame and averages out quickly over time
inline float dither(float2 pixel, float number) {
  pixel += 5.588238 * fmod(number, 64.);
  return fract(52.9829189 * fract(dot(pixel, float2(.06711056, .00583715))));
}

// a direction in two numbers, and back
inline float2 packDirection(float3 direction) {
  direction /= abs(direction.x) + abs(direction.y) + abs(direction.z);
  return direction.z >= 0 ? direction.xy : (1 - abs(direction.yx)) * select(float2(-1), float2(1), direction.xy >= 0);
}

inline float3 unpackDirection(float2 packed) {
  float3 direction = float3(packed, 1 - abs(packed.x) - abs(packed.y));
  float fold = max(-direction.z, 0.);
  direction.xy += select(float2(fold), float2(-fold), direction.xy >= 0);
  return normalize(direction);
}

// turns a vector by a quaternion
inline float3 rotate(float4 rotation, float3 vector) {
  return vector + 2 * cross(rotation.xyz, cross(rotation.xyz, vector) + rotation.w * vector);
}

inline float brightness(float3 color) {
  return dot(color, float3(.2126, .7152, .0722));
}

// from a pixel and its depth back to the place in the world
inline float3 placeOf(constant Frame &frame, float2 uv, float depth) {
  float4 point = frame.invViewProj * float4(uv.x * 2 - 1, 1 - uv.y * 2, depth, 1);
  return point.xyz / point.w;
}

// metres from the camera (along the view) that belong to a depth value. Depth is stored upside down: 1 near, 0
// endless
inline float distanceOf(float depth, constant Frame &frame) {
  return frame.lens.x / max(depth, 1e-7);
}

// --- height of the land, smooth between samples (a cubic B-spline over 16 of them)
inline float landHeight(texture2d<float> heights, float2 p) {
  float2 grid = (p + 256.) * 4. - .5;
  float2 cell = floor(grid);
  float2 part = grid - cell;
  float2 weight0 = (1 - part) * (1 - part) * (1 - part) / 6;
  float2 weight1 = (4 - 6 * part * part + 3 * part * part * part) / 6;
  float2 weight3 = part * part * part / 6;
  float2 weight2 = 1 - weight0 - weight1 - weight3;
  float2 near = weight0 + weight1;
  float2 far = weight2 + weight3;
  float2 firstPair = (cell - .5 + weight1 / near + 0.) / 2048.;
  float2 secondPair = (cell + 1.5 + weight3 / far + 0.) / 2048.;

  // the sampler blends two neighbours by itself, so four reads are enough for all 16 samples
  return near.y * (near.x * heights.sample(clampLinear, float2(firstPair.x, firstPair.y), level(0)).r +
                   far.x * heights.sample(clampLinear, float2(secondPair.x, firstPair.y), level(0)).r) +
         far.y * (near.x * heights.sample(clampLinear, float2(firstPair.x, secondPair.y), level(0)).r +
                  far.x * heights.sample(clampLinear, float2(secondPair.x, secondPair.y), level(0)).r);
}

inline float3 landNormal(texture2d<float> heights, float2 p, float reach) {
  return normalize(float3(landHeight(heights, p - float2(reach, 0)) - landHeight(heights, p + float2(reach, 0)),
                          landHeight(heights, p - float2(0, reach)) - landHeight(heights, p + float2(0, reach)),
                          2 * reach));
}

// --- wind: slow gusts rolling in from the sea, plus leaf flutter. How far a point of a plant is moved
inline float3 wind(float3 p, float time, float looseness, float phase, float tallness) {
  float2 direction = float2(.93, .36);
  float gust = noise2(p.xy * .055 - direction * time * .42) * .75 + noise2(p.xy * .17 - direction * time * .9) * .45;
  float swing = sin(time * 1.15 + p.x * .21 + p.y * .13) * .5 + .5 * sin(time * .71 + p.y * .3);
  float lean = (gust * gust * .9 + .22 * swing * gust) * tallness;
  float flutter = sin(time * (5.2 + 3. * phase) + phase * 40. + p.x * 3.) * .010 * gust +
                  sin(time * (2.1 + phase) + phase * 17.) * .010;
  return float3(direction * (lean * looseness * looseness) + float2(flutter, -flutter * .6) * looseness,
                -abs(flutter) * looseness * .5 - lean * lean * looseness * .10);
}

// --- shadows from the sun
// How much sun reaches a place (0 to 1). The farther the shadow is from what throws it, the softer its edge.
inline float sunThroughShadows(depth2d_array<float> shadowMaps, constant Frame &frame, float3 place, float3 normal,
                               float2 rot, float edgeNoise, int searchTaps, int taps, thread float &fullSun) {
  // use the sharpest map that covers this place
  for (int map = 0; map < 4; map++) {
    float radius = frame.shadowRadius[map];
    float texel = 2 * radius / 2048;
    float3 point = (frame.shadowMatrix[map] * float4(place + normal * (texel * 1.4 + .002), 1)).xyz;
    float2 uv = point.xy * float2(.5, -.5) + .5;
    float edge = max(abs(point.x), abs(point.y));
    if (edge > (map == 3 ? .995 : .93 - .05 * edgeNoise)) {
      continue;
    }
    float depth = point.z - texel * .0022;
    float range = 600.;
    float blockerDepth = 0;
    float blockers = 0;
    float searchRadius = min(.30 / radius * .5, .06);
    searchRadius = max(searchRadius, 2.5 / 2048);

    // first look round for whatever stands between here and the sun, and how far away it is
    for (int number = 0; number < searchTaps; number++) {
      float angle = float(number) * 2.39996;
      float reach = sqrt((float(number) + .5) / float(searchTaps)) * searchRadius;
      float2 offset = float2(cos(angle), sin(angle));
      offset = float2(offset.x * rot.x - offset.y * rot.y, offset.x * rot.y + offset.y * rot.x);
      float mapDepth = shadowMaps.sample(nearestPixel, uv + offset * reach, map);
      if (mapDepth < depth) {
        blockerDepth += mapDepth;
        blockers++;
      }
    }
    if (blockers < .5) {
      fullSun = 1;
      return 1;
    }

    // from that distance follows how blurred the edge is; then test that many spots
    float blur = clamp((depth - blockerDepth / blockers) * range * .0085 / (2 * radius), 1.1 / 2048, .07);
    float lightSum = 0;
    constexpr sampler compared(filter::linear, address::clamp_to_edge, compare_func::less_equal);
    for (int number = 0; number < taps; number++) {
      float angle = float(number) * 2.39996 + 1.;
      float reach = sqrt((float(number) + .5) / float(taps)) * blur;
      float2 offset = float2(cos(angle), sin(angle));
      offset = float2(offset.x * rot.x - offset.y * rot.y, offset.x * rot.y + offset.y * rot.x);
      lightSum += shadowMaps.sample_compare(compared, uv + offset * reach, map, depth);
    }
    fullSun = 0;
    return lightSum / float(taps);
  }
  return 1;
}

// The same for one pixel of the picture. Every pixel, in every frame, turns the pattern of its test spots a different
// way. That leaves a little noise, which blending the frames together (blendFrames) takes out again.
inline float sunReaching(depth2d_array<float> shadowMaps, constant Frame &frame, float3 place, float3 normal,
                         float2 pixel, int taps, thread float &fullSun) {
  float angle = dither(pixel, frame.time.w) * 6.2832;
  return sunThroughShadows(shadowMaps, frame, place, normal, float2(cos(angle), sin(angle)),
                           dither(pixel + 7, frame.time.w), 10, taps, fullSun);
}

// the quick version: one look, no soft edge
inline float sunReachingRoughly(depth2d_array<float> shadowMaps, constant Frame &frame, float3 place) {
  for (int map = 1; map < 4; map++) {
    float3 point = (frame.shadowMatrix[map] * float4(place, 1)).xyz;
    if (max(abs(point.x), abs(point.y)) > .98) {
      continue;
    }
    return shadowMaps.sample(nearestPixel, point.xy * float2(.5, -.5) + .5, map) < point.z - .0003 ? 0. : 1.;
  }
  return 1;
}

// ---- light bouncing around under the trees, worked out once when the game starts
// For every spot of a coarse 3D grid it is known how much light comes from which side. One texture for red, green and
// blue each: x is the average from all round, yzw which way more of it comes from.
struct BouncedLight {
  texture3d<float> red, green, blue;
  texture3d<float> sun; // how much sun gets through the leaves to this spot
};

// bounced light that falls on a surface facing N
inline float3 bouncedLightOn(BouncedLight grid, constant Frame &frame, float3 place, float3 normal) {
  float3 cell = (place - frame.lightGridOrigin.xyz) / (frame.lightGridOrigin.w * frame.lightGridSize.xyz);
  cell = clamp(cell, .004, .996);
  float4 red = grid.red.sample(clampLinear, cell);
  float4 green = grid.green.sample(clampLinear, cell);
  float4 blue = grid.blue.sample(clampLinear, cell);
  float4 side = float4(1, normal);
  float3 light = float3(dot(red, side), dot(green, side), dot(blue, side));
  return max(light, float3(red.x, green.x, blue.x) * .12);
}

// bounced light that comes from the direction R, for reflections
inline float3 bouncedLightFrom(BouncedLight grid, constant Frame &frame, float3 place, float3 direction) {
  float3 cell = (place - frame.lightGridOrigin.xyz) / (frame.lightGridOrigin.w * frame.lightGridSize.xyz);
  cell = clamp(cell, .004, .996);
  float4 red = grid.red.sample(clampLinear, cell);
  float4 green = grid.green.sample(clampLinear, cell);
  float4 blue = grid.blue.sample(clampLinear, cell);
  float4 side = float4(1 / PI, direction * 1.5 / PI);
  return max(float3(dot(red, side), dot(green, side), dot(blue, side)), float3(red.x, green.x, blue.x) * .05);
}

// ---- the photographed sky, turned so its sun sits over the sea
inline float2 skyPicturePlace(float3 direction, constant Frame &frame) {
  float compass = atan2(direction.y, direction.x);
  return float2(.612 - (compass - frame.misc.x) / (2 * PI), acos(clamp(direction.z, -1., 1.)) / PI * 2);
}

inline float3 skyColor(texture2d<float> skyMap, constant Frame &frame, float3 direction, float blur) {
  float3 upwards = float3(direction.xy, abs(direction.z) + .002);
  upwards = normalize(upwards);
  float3 color = skyMap.sample(skySampler, skyPicturePlace(upwards, frame), level(blur)).rgb;
  float towardsSun = max(dot(direction, frame.sunDir.xyz), 0.);
  color = min(color, float3(24.));

  // a glow round the sun, brighter towards its middle
  color +=
      frame.sunColor.rgb * (.010 * pow(towardsSun, 12.) + .05 * pow(towardsSun, 180.) + .35 * pow(towardsSun, 2600.));
  return color * frame.misc.y;
}

// --- how surfaces shine
// How tightly a highlight is gathered: small and bright on smooth things, wide and dim on rough ones.
inline float highlightShape(float alignment, float roughness) {
  float squared = roughness * roughness;
  float spread = alignment * alignment * (squared - 1) + 1;
  return squared / (PI * spread * spread);
}

// how much of a rough surface hides behind its own bumps
inline float highlightShadowing(float towardsEye, float towardsSun, float roughness) {
  float bias = roughness * .5 + .0001;
  return .25 / ((towardsEye * (1 - bias) + bias) * (towardsSun * (1 - bias) + bias));
}

// everything mirrors more when seen at a flat angle
inline float3 mirrorAt(float3 headOn, float alignment) {
  float flat_ = 1 - alignment;
  float squared = flat_ * flat_;
  return headOn + (1 - headOn) * squared * squared * flat_;
}

// the same for light from all round, on rough surfaces
inline float3 mirrorOfRough(float3 headOn, float roughness, float towardsEye) {
  const float4 fit0 = float4(-1, -.0275, -.572, .022);
  const float4 fit1 = float4(1, .0425, 1.04, -.04);
  float4 fit = roughness * fit0 + fit1;
  float bend = min(fit.x * fit.x, exp2(-9.28 * towardsEye)) * fit.x + fit.y;
  float2 scaleAndAdd = float2(-1.04, 1.04) * bend + fit.zw;
  return headOn * scaleAndAdd.x + scaleAndAdd.y;
}

// --- mist: worked out in a 3D picture that follows the camera, with slices that get thicker with distance
inline float mistSlice(float dist) {
  return log(max(dist, .3) / .3) / log(170. / .3);
}

inline float4 mistAt(texture3d<float> mistVolume, constant Frame &frame, float2 uv, float dist) {
  return mistVolume.sample(clampLinear, float3(uv, mistSlice(dist)));
}

// the pale sky just above the sea, into which far things fade
inline float3 horizonColor(texture2d<float> skyMap, constant Frame &frame, float3 direction) {
  return skyColor(skyMap, frame, normalize(float3(direction.xy, .03)), 5.) * .86;
}

// a colour as it looks from here, through the mist in between
inline float3 throughMist(texture3d<float> mistVolume, texture2d<float> skyMap, constant Frame &frame, float2 uv,
                          float3 place, float3 color) {
  float3 toPlace = place - frame.eye.xyz;
  float ahead = dot(toPlace, float3(frame.view[0][2], frame.view[1][2], frame.view[2][2])) * -1;
  float dist = length(toPlace);
  float4 mist = mistAt(mistVolume, frame, uv, min(ahead, 168.));
  float beyond = max(0., ahead - 168.);
  if (beyond > 0) {
    float3 direction = toPlace / dist;
    float clear = exp(-beyond * .0009);
    color = mix(horizonColor(skyMap, frame, direction), color, clear);
  }
  return color * mist.a + mist.rgb;
}

// ---- where the sand meets the sea
// the x of the waterline at this place along the coast (a smooth curve through the points)
inline float shoreX(constant float *shoreline, float y) {
  float position = clamp((y + 256.) / 4. - .03, 0., 126.99);
  int index = int(position);
  float before = shoreline[max(index - 1, 0)];
  float from = shoreline[index];
  float to = shoreline[index + 1];
  float after = shoreline[min(index + 2, 127)];
  float part = position - index;
  return from + .5 * part *
                    (to - before +
                     part * (2 * before - 5 * from + 4 * to - after + part * (3 * (from - to) + after - before)));
}
