// The calculations around the drawing: what is in view, how plants are pushed aside, footprints, ripples, shade in
// creases, light under the trees, mist, lighting the picture, and blending each frame into the ones before.

// The three structs below have the same layout as those in Engine.swift.
struct KindInfo {
  float4 ball;      // middle and radius of a ball round this kind of thing
  float4 distances; // where the three simpler versions take over, and where it disappears
  uint4 list;       // start of its part of the list, room in it, number of versions, 1 for trees
};

struct CullSettings {
  float4 planes[5]; // the sides of what the camera sees
  float4 eye;
  float4 settings; // how many versions simpler, farthest distance, zoom
  uint4 numbers;   // unused, 1 for the small stuff round you, 1 to blend between versions
};

// Decides for one thing whether it can be seen at all, and in which version: near ones with all their leaves, far
// ones
// simpler. It then goes on the list of what to draw.
kernel void cullObjects(uint number [[thread_position_in_grid]], const device PlacedObject *objects [[buffer(0)]],
                        constant KindInfo *kinds [[buffer(1)]], device atomic_uint *counts [[buffer(2)]],
                        device uint2 *visible [[buffer(3)]], constant CullSettings &cull [[buffer(4)]]) {
  PlacedObject object = objects[number];
  if (object.scale <= 0) {
    return;
  }
  constant KindInfo &kind = kinds[object.kind];
  float3 place = float3(object.place);
  float scale = object.scale;
  float dist = distance(place, cull.eye.xyz) * cull.settings.z;
  float4 distances = kind.distances * (.35 + .65 * scale);
  float reach = min(distances.w, cull.settings.y);
  if (dist > reach + kind.ball.w * scale) {
    return;
  }
  float3 middle = place + rotate(float4(object.rotation) / 32767., kind.ball.xyz * scale);
  float radius = kind.ball.w * scale * 1.06 + .12;
  for (int side = 0; side < 5; side++) {
    if (dot(cull.planes[side], float4(middle, 1)) < -radius) {
      return;
    }
  }
  uint simplest = kind.list.z - 1;
  uint shift = uint(cull.settings.x);
  uint level =
      min(simplest, (dist > distances.x ? 1u : 0u) + (dist > distances.y ? 1u : 0u) + (dist > distances.z ? 1u : 0u));
  uint version = min(level + shift, simplest);
  uint entry = number | (cull.numbers.y << 31);
  auto add = [&](uint which, float fade) {
    uint slot = atomic_fetch_add_explicit(&counts[object.kind * 4 + which], 1, memory_order_relaxed);
    if (slot < kind.list.y) {
      visible[kind.list.x + which * kind.list.y + slot] = uint2(entry, as_type<uint>(fade));
    }
  };
  if (!cull.numbers.z) {
    add(version, 1);
    return;
  }

  // close to a change both versions are drawn, each with a part of its leaves
  bool isLast = level == simplest;
  float limit = isLast ? reach : min(distances[level], reach);
  float blend = (limit - dist) / (limit * .13);
  if (blend >= 1) {
    add(version, 1);
    return;
  }
  blend = saturate(blend);
  if (isLast || limit == reach) {
    add(version, max(blend, .002));
    return;
  }
  uint nextVersion = min(level + 1 + shift, simplest);
  if (nextVersion == version) {
    add(version, 1);
    return;
  }
  add(version, max(blend, .002));
  add(nextVersion, -max(blend, .002));
}

// What the graphics card reads to draw something without the processor telling it how many.
struct DrawArguments {
  uint indexCount, instanceCount, indexStart;
  int baseVertex;
  uint baseInstance;
};

// copies the counts into the draw calls and sets them back to 0
kernel void writeArguments(uint number [[thread_position_in_grid]], device atomic_uint *counts [[buffer(0)]],
                           device DrawArguments *calls [[buffer(1)]], constant KindInfo *kinds [[buffer(2)]]) {
  uint count = min(atomic_load_explicit(&counts[number], memory_order_relaxed), kinds[number / 4].list.y);
  for (uint part = 0; part < 3; part++) {
    calls[number * 3 + part].instanceCount = count;
  }
  atomic_store_explicit(&counts[number], 0, memory_order_relaxed);
}

// --- small things right around you: moss sprigs, sorrel, grass, twigs. They are not stored anywhere: every cell of a
// grid always gets the same plant, from random numbers that belong to the cell
struct ClutterSettings {
  float4 eye;
  uint4 kinds; // numbers of the first moss sprig, sorrel, grass, blade
  uint4 twig;
  uint4 spare;
};

kernel void scatterClutter(uint number [[thread_position_in_grid]], device PlacedObject *out [[buffer(0)]],
                           constant ClutterSettings &settings [[buffer(1)]], constant float *shoreline [[buffer(2)]],
                           texture2d<float> heights [[texture(0)]], texture2d<float> mix0 [[texture(1)]],
                           texture2d<float> mix1 [[texture(2)]]) {
  const int cells = 170;
  const float cellSize = .205;
  uint layer = number / (cells * cells);
  int2 cell = int2(number % cells, (number / cells) % cells) - cells / 2 + int2(floor(settings.eye.xy / cellSize));
  out[number].scale = 0;
  uint seed = scramble(uint(cell.x) * 73856093u ^ uint(cell.y) * 19349663u ^ (layer * 7919u));
  float random1 = random(seed + 1);
  float random2 = random(seed + 2);
  float chance = random(seed + 3);
  float pick = random(seed + 4);
  float variety = random(seed + 5);
  float2 point = (float2(cell) + float2(random1, random2)) * cellSize;
  float dist = distance(point, settings.eye.xy);
  if (dist > 17 || any(abs(point) > 250)) {
    return;
  }
  float2 uv = (point + 256.) / 512.;
  float4 first = mix0.sample(clampLinear, uv, level(0));
  float4 second = mix1.sample(clampLinear, uv, level(0));
  uint kind = 999;
  float scale = 1;
  float sink = 0;
  float patches = noise2(point * .45 + 3.);
  float smallPatches = noise2(point * 1.3);
  float height = landHeight(heights, point);
  if (layer == 0) {
    float moss = first.y * (.45 + 1.1 * noise2(point * 3.7));

    // where moss grows, sprigs stand up from it; else a few blades of grass
    if (dist < 9 && moss > .30 && chance < smooth(.25, .62, moss)) {
      kind = settings.kinds.x + min(uint(pick * 3), 2u);
      scale = .8 + .55 * variety;
      sink = .004;
    } else if (dist < 13 && first.x > .4 && chance < .10) {
      kind = settings.kinds.w + uint(pick * 2);
      scale = .7 + .6 * variety;
    }
  } else {
    float forestFloor = (first.x + first.y) * (1 - first.z);

    // sorrel in the forest, twigs, grass beside the path and in the dunes, driftwood splinters on the beach
    if (forestFloor > .45 && chance < smooth(.50, .74, patches) * .62) {
      kind = settings.kinds.y + min(uint(pick * 3), 2u);
      scale = .75 + .6 * variety;
      sink = .006;
    } else if (forestFloor > .4 && chance > .945) {
      kind = settings.twig.x + min(uint(pick * 3), 2u);
      scale = .35 + .55 * variety;
    } else if (first.z > .12 && first.z < .75 && chance < .25 * smallPatches) {
      kind = settings.kinds.w + uint(pick * 2);
      scale = .8 + .7 * variety;
    } else {
      float inland = point.x - shoreX(shoreline, point.y);
      if (second.x + second.y > .5 && inland > 43 && inland < 62 &&
          chance < .75 * smooth(.45, .7, patches) * smooth(43., 46., inland)) {
        kind = settings.kinds.z + min(uint(pick * 3), 2u);
        scale = 1.1 + .9 * variety;
        sink = .01;
      } else if (first.w + second.z > .4 && height > 3. && chance < .18) {
        kind = settings.kinds.z + uint(pick * 2);
        scale = .6 + .5 * variety;
      } else if (second.x > .5 && inland > 8 && inland < 43 && chance > .994) {
        kind = settings.twig.x + min(uint(pick * 3), 2u);
        scale = .4 + .8 * variety;
      }
    }
  }
  if (kind == 999) {
    return;
  }

  // stand it on the slope, turned any way
  float reach = .09;
  float3 up = normalize(
      float3(landHeight(heights, point - float2(reach, 0)) - landHeight(heights, point + float2(reach, 0)),
             landHeight(heights, point - float2(0, reach)) - landHeight(heights, point + float2(0, reach)), 2 * reach));
  float yaw = chance * 97.;
  yaw = fract(yaw) * 6.2832;
  float4 tilt = float4(-up.y, up.x, 0, 1 + up.z);
  tilt /= length(tilt);
  float2 turn = float2(sin(yaw * .5), cos(yaw * .5));
  float4 rotation =
      float4(tilt.x * turn.y + tilt.y * turn.x, tilt.y * turn.y - tilt.x * turn.x, tilt.w * turn.x, tilt.w * turn.y);
  PlacedObject object;
  object.place = float3(point, height - sink);
  object.scale = scale;
  object.rotation = short4(rotation * 32767);
  object.kind = kind;
  object.flags = 0;
  object.random = variety;
  out[number] = object;
}

// ---- plants pushed aside by the toys, springing back with a wobble; and prints left in the sand
struct Ball {
  float4 placeAndRadius, velocity;
};

kernel void bendPlants(uint2 at [[thread_position_in_grid]], texture2d<float, access::read> before [[texture(0)]],
                       texture2d<float, access::write> after [[texture(1)]], texture2d<float> heights [[texture(2)]],
                       constant Frame &frame [[buffer(0)]], constant Ball *balls [[buffer(1)]],
                       constant uint &count [[buffer(2)]]) {
  float cellSize = frame.pushArea.z / 256;
  float2 point = frame.pushArea.xy + (float2(at) + .5) * cellSize;

  // the square follows you, so the same place was in another cell one frame ago
  int2 old = int2(at) + int2(round((frame.pushArea.xy - frame.pushAreaBefore.xy) / cellSize));
  float4 state = 0;
  if (all(old >= 0) && all(old < 256)) {
    state = before.read(uint2(old));
  }

  // where the toys want the leaves to be
  float2 wanted = 0;
  float pressure = 0;
  float ground = landHeight(heights, point);
  for (int toy = 0; toy < 2; toy++) {
    if (frame.toyPlace[toy].w <= 0 || frame.toyPlace[toy].z - .10 > ground + .75) {
      continue;
    }
    const float reach = .36;
    float2 away = point - frame.toyPlace[toy].xy;
    float dist = length(away) / reach;
    if (dist >= 1) {
      continue;
    }
    float strength = (1 - dist * dist);
    strength *= strength;
    pressure = max(pressure, strength);
    wanted += away * strength * .8 + frame.toyVelocity[toy].xy * .060 * strength;
  }
  float step = min(frame.time.z, .033);
  wanted = clamp(wanted, -.20, .20);

  // a spring pulls them there and back again, stiff while they are pushed, wobbly when let go
  for (int part = 0; part < 3; part++) {
    float time = step / 3;
    float stiffness = mix(170., 900., saturate(pressure * 4.));
    float damping = mix(3.4, 38., saturate(pressure * 4.));
    state.zw += ((wanted - state.xy) * stiffness - state.zw * damping) * time;
    state.xy += state.zw * time;
  }
  state.xy = clamp(state.xy, -.25, .25);
  after.write(state, at);
}

// Prints: a picture of the ground round you that keeps how deep it was pressed, and slowly fills in again.
kernel void pressFootprints(uint2 at [[thread_position_in_grid]],
                            texture2d<float, access::read_write> footprints [[texture(0)]],
                            texture2d<float> heights [[texture(1)]], texture2d<float> mix1 [[texture(2)]],
                            texture2d<float> mix0 [[texture(3)]], constant Frame &frame [[buffer(0)]],
                            constant Ball *balls [[buffer(1)]], constant uint &count [[buffer(2)]],
                            constant float4 &before [[buffer(3)]]) {
  float2 cell = (float2(at) + .5) * .02;
  float2 point = cell + 20.48 * round((frame.focus.xy - cell) / 20.48);
  float depth = footprints.read(at).r;

  // this cell showed another place before: start afresh
  if (any(abs(point - before.xy) > 10.24)) {
    depth = 0;
  }
  depth *= 1 - frame.time.z * .006;
  float2 uv = (point + 256.) / 512.;
  bool nearby = false;
  for (uint ball = 0; ball < count; ball++) {
    if (distance(point, balls[ball].placeAndRadius.xy) < balls[ball].placeAndRadius.w * 1.1) {
      nearby = true;
    }
  }
  if (nearby) {
    float ground = landHeight(heights, point);
    float softness =
        .25 + .75 * saturate(mix1.sample(clampLinear, uv, level(0)).x + mix0.sample(clampLinear, uv, level(0)).w +
                             .5 * mix1.sample(clampLinear, uv, level(0)).y);
    float mark = 0;
    for (uint ball = 0; ball < count; ball++) {
      float2 away = point - balls[ball].placeAndRadius.xy;
      float radius = balls[ball].placeAndRadius.w;
      float squared = dot(away, away);
      if (squared >= radius * radius) {
        continue;
      }
      float underside = balls[ball].placeAndRadius.z - sqrt(radius * radius - squared);
      mark = max(mark, saturate((ground + .012 - underside) / .03));
    }
    depth = max(depth, mark * .012 * softness);
  }
  footprints.write(float4(depth), at);
}

// ---- ripples on the water, a repeating patch summed from many small waves
kernel void makeRipples(uint2 at [[thread_position_in_grid]], texture2d<float, access::write> out [[texture(0)]],
                        constant Frame &frame [[buffer(0)]]) {
  float2 uv = (float2(at) + .5) / 256 * 2 * PI;
  float height = 0;
  float2 slope = 0;
  for (int wave = 0; wave < 44; wave++) {
    float angle = (random(wave * 3 + 1) - .5) * 2.6 + .35;
    float size = 2. + pow(float(wave) / 44., 1.5) * 46.;
    float2 direction = round(float2(cos(angle), sin(angle)) * size);
    float len = max(length(direction), 1.);
    float speed = sqrt(9.81 * len * 2 * PI / 7.) * (1 + len * len * .0004);
    float strength = .55 / pow(len, 1.18) * (.5 + random(wave * 3 + 2));
    float phase = dot(direction, uv) + speed * frame.time.x + random(wave * 3 + 3) * 6.283;
    height += strength * sin(phase);
    slope += direction * strength * cos(phase);
  }
  out.write(float4(slope * .055, height, 1), at);
}

// --- shade in creases (ambient occlusion): how much of the sky each spot can see past what stands near it.
// Looks along two lines through the pixel for the highest things on either side. Half the size of the picture.
kernel void shadeCreases(uint2 at [[thread_position_in_grid]], depth2d<float> depthMap [[texture(0)]],
                         texture2d<float> normalMap [[texture(1)]], texture2d<float, access::write> out [[texture(2)]],
                         constant Frame &frame [[buffer(0)]]) {
  uint2 pixel = at * 2;
  float depth = depthMap.read(pixel);
  if (depth <= 0) {
    out.write(float4(1), at);
    return;
  }
  float2 pixelSize = frame.resolution.zw;
  float2 uv = (float2(pixel) + .5) * pixelSize;
  float3 place = placeOf(frame, uv, depth);
  float3 normal = unpackDirection(normalMap.read(pixel).xy * 2 - 1);
  float3 toEye = normalize(frame.eye.xyz - place);
  float dist = distanceOf(depth, frame);
  float reach = clamp(dist * .32, .10, 1.1);
  float pixels = min(reach / dist * frame.lens.y * .5 * frame.resolution.y, 110.);
  float turn = dither(float2(at), frame.time.w);
  float start = fract(turn * 7.31 + .37 * fmod(frame.time.w, 8.));
  float visible = 0;
  for (int line = 0; line < 2; line++) {
    float angle = (float(line) + turn) * PI / 2;
    float2 direction = float2(cos(angle), sin(angle));
    float3 tangent = normalize(placeOf(frame, uv + direction * pixelSize * 4, depth) - place);
    float3 axis = normalize(cross(tangent, toEye));
    float3 side = cross(toEye, axis);
    float3 flatNormal = normal - axis * dot(normal, axis);
    float len = length(flatNormal) + 1e-5;
    float tilt = atan2(dot(flatNormal, side), dot(flatNormal, toEye));
    float horizons[2] = {-1, -1};
    for (int end = 0; end < 2; end++) {
      for (int step = 0; step < 5; step++) {
        float along = (float(step) + start) / 5;
        float2 there = uv + direction * (end ? 1. : -1.) * (1.5 + pixels * along * along) * pixelSize;
        if (any(there < 0) || any(there > 1)) {
          continue;
        }
        float depthThere = depthMap.sample(nearestPixel, there);
        if (depthThere <= 0) {
          continue;
        }
        float3 toThere = placeOf(frame, there, depthThere) - place;
        float away = length(toThere);
        float height = dot(toThere / away, toEye);
        horizons[end] = max(horizons[end], mix(-1., height, saturate(1.35 - away / reach * 1.35)));
      }
    }
    float low = -acos(clamp(horizons[0], -1., 1.));
    float high = acos(clamp(horizons[1], -1., 1.));
    low = tilt + max(low - tilt, -PI / 2);
    high = tilt + min(high - tilt, PI / 2);
    float cosine = cos(tilt);
    float sine = sin(tilt);
    visible +=
        len * .25 * (-cos(2 * low - tilt) + cosine + 2 * low * sine - cos(2 * high - tilt) + cosine + 2 * high * sine);
  }
  out.write(float4(saturate(visible * .5)), at);
}

// reads the small shade picture at full size, without letting it leak over the edges of things
inline float creaseShade(texture2d<float> shadeMap, depth2d<float> depthMap, uint2 at, float dist,
                         constant Frame &frame) {
  float sum = 0;
  float weights = 0;
  int2 cell = int2(at / 2);
  int2 last = int2(shadeMap.get_width() - 1, shadeMap.get_height() - 1);
  for (int y = -1; y <= 2; y++) {
    for (int x = -1; x <= 2; x++) {
      int2 near = clamp(cell + int2(x, y) - int2(1 - (at.x & 1), 1 - (at.y & 1)), int2(0), last);
      float there = distanceOf(depthMap.read(uint2(near) * 2), frame);
      float weight = exp(-abs(there - dist) / (dist * .03 + .004)) + 1e-4;
      sum += shadeMap.read(uint2(near)).r * weight;
      weights += weight;
    }
  }
  return sum / weights;
}

// --- light under the trees, worked out once for a grid of spots 2 m apart. leaves.bin says how leafy each spot is
struct BakeSettings {
  float4 origin; // w: size of a cell
  float4 size;   // number of cells
  float4 sunDir;
  float4 sunColor;
  uint4 progress; // x: the layer to work out now
};

// how leafy it is here; outside the grid a guess
inline float leafiness(texture3d<float> leaves, constant BakeSettings &bake, float3 point) {
  float3 cell = (point - bake.origin.xyz) / (bake.origin.w * bake.size.xyz);
  if (any(cell < 0) || any(cell > 1)) {
    return cell.z > 1 || cell.z < 0 ? 0 : .045 * smooth(26., 8., point.z) * (point.x > 10 ? 1 : 0);
  }
  return leaves.sample(clampLinear, cell).r * 255 / 400 * .52;
}

// how much sun gets through to each spot: walk towards the sun and add up the leaves on the way
kernel void sunThroughLeaves(uint3 at [[thread_position_in_grid]], texture3d<float> leaves [[texture(0)]],
                             texture2d<float> heights [[texture(1)]],
                             texture3d<float, access::write> out [[texture(2)]],
                             constant BakeSettings &bake [[buffer(0)]]) {
  float3 point = bake.origin.xyz + (float3(at) + .5) * bake.origin.w;
  point.z = max(point.z, heights.sample(clampLinear, (point.xy + 256) / 512).r + .4);
  float leafSum = 0;
  for (int step = 0; step < 90; step++) {
    point += bake.sunDir.xyz * 1.4;
    if (point.z > 78) {
      break;
    }
    leafSum += leafiness(leaves, bake, point) * 1.4;
    if (point.z < heights.sample(clampLinear, (point.xy + 256) / 512).r - .3) {
      leafSum += 2.5;
    }
  }
  out.write(float4(exp(-leafSum * .62)), at);
}

// Light from all round each spot: look in 72 directions, walk through the leaves and collect the light that they
// and the
// ground throw back, and the sky. Run several times, each time with the result of the last, so light bounces on and
// on.
kernel void bounceLight(uint3 at0 [[thread_position_in_grid]], texture3d<float> leaves [[texture(0)]],
                        texture2d<float> heights [[texture(1)]], texture3d<float> sunMap [[texture(2)]],
                        texture2d<float> skyMap [[texture(3)]], texture3d<float> lastRed [[texture(4)]],
                        texture3d<float> lastGreen [[texture(5)]], texture3d<float> lastBlue [[texture(6)]],
                        texture3d<float, access::write> outRed [[texture(7)]],
                        texture3d<float, access::write> outGreen [[texture(8)]],
                        texture3d<float, access::write> outBlue [[texture(9)]],
                        constant BakeSettings &bake [[buffer(0)]], constant Frame &frame [[buffer(1)]]) {
  uint3 at = uint3(at0.xy, at0.z + bake.progress.x);
  float3 spot = bake.origin.xyz + (float3(at) + .5) * bake.origin.w;
  float ground = heights.sample(clampLinear, (spot.xy + 256) / 512).r;
  spot.z = max(spot.z, ground + .35);
  float4 red = 0;
  float4 green = 0;
  float4 blue = 0;
  const int rays = 72;
  float start = random(at.x + at.y * 160 + at.z * 25600);
  float3 extent = bake.origin.w * bake.size.xyz;
  for (int ray = 0; ray < rays; ray++) {
    float up = 1 - 2 * (float(ray) + .5) / rays;
    float angle = float(ray) * 2.39996 + start * 6.283;
    float flat_ = sqrt(1 - up * up);
    float3 direction = float3(flat_ * cos(angle), flat_ * sin(angle), up);
    float3 point = spot;
    float3 light = 0;
    float clear = 1;
    float stride = .7;
    point += direction * stride * start;
    bool hitGround = false;
    for (int step = 0; step < 30; step++) {
      float leafDensity = leafiness(leaves, bake, point);
      float3 cell = clamp((point - bake.origin.xyz) / extent, .003, .997);
      float passes = exp(-leafDensity * stride * 1.05);
      if (leafDensity > .001) {
        float sunHere = sunMap.sample(clampLinear, cell).r;
        float towardsSun = dot(direction, bake.sunDir.xyz);
        float glow = .55 + .75 * pow(max(towardsSun, 0.), 2.);
        float3 around = float3(lastRed.sample(clampLinear, cell).r, lastGreen.sample(clampLinear, cell).r,
                               lastBlue.sample(clampLinear, cell).r);
        light += clear * (1 - passes) * float3(.105, .125, .038) * (bake.sunColor.rgb * sunHere * glow * .5 + around) /
                 PI * 1.25;
      }
      clear *= passes;
      float groundThere = heights.sample(clampLinear, (point.xy + 256) / 512).r;
      if (point.z < groundThere) {
        float sunHere = sunMap.sample(clampLinear, cell).r;
        float3 around = float3(lastRed.sample(clampLinear, cell).r, lastGreen.sample(clampLinear, cell).r,
                               lastBlue.sample(clampLinear, cell).r);
        float3 groundColor = point.x > 0 && groundThere > 4 ? float3(.075, .062, .028)
                             : groundThere < .1             ? float3(.05, .065, .07)
                                                            : float3(.14, .125, .10);
        light += clear * groundColor / PI * (bake.sunColor.rgb * sunHere * bake.sunDir.z + around);
        hitGround = true;
        break;
      }
      if (clear < .02 || point.z > 80) {
        break;
      }
      point += direction * stride;
      stride = min(stride * 1.13, 5.);
    }
    if (!hitGround) {
      light += clear * (direction.z > -.02
                            ? skyColor(skyMap, frame, normalize(float3(direction.xy, max(direction.z, .02))), 6.)
                            : skyColor(skyMap, frame, float3(direction.xy, -direction.z), 6.) * .30);
    }
    red += float4(1, direction * 2) * light.r;
    green += float4(1, direction * 2) * light.g;
    blue += float4(1, direction * 2) * light.b;
  }
  float weight = PI / rays;
  outRed.write(red * weight, at);
  outGreen.write(green * weight, at);
  outBlue.write(blue * weight, at);
}

// --- mist in the air, lit by the sun through gaps in the trees: how thick it is in each cell in front of the camera,
// and how much light it sends this way
kernel void lightMist(uint3 at [[thread_position_in_grid]], texture3d<float, access::write> out [[texture(0)]],
                      texture3d<float> before [[texture(1)]], depth2d_array<float> shadowMaps [[texture(2)]],
                      texture3d<float> red [[texture(3)]], texture3d<float> green [[texture(4)]],
                      texture3d<float> blue [[texture(5)]], texture3d<float> sunMap [[texture(6)]],
                      texture2d<float> heights [[texture(7)]], constant Frame &frame [[buffer(0)]]) {
  float3 size = float3(160, 100, 72);
  float shift = dither(float2(at.xy) + float(at.z) * 3.1, frame.time.w);
  float2 uv = (float2(at.xy) + .5) / size.xy;
  float dist = .3 * pow(170. / .3, (float(at.z) + shift) / size.z);
  float middleDist = .3 * pow(170. / .3, (float(at.z) + .5) / size.z);
  float2 screen = uv * float2(2, -2) + float2(-1, 1);
  float3 forward = -float3(frame.view[0][2], frame.view[1][2], frame.view[2][2]);
  float3 right = float3(frame.view[0][0], frame.view[1][0], frame.view[2][0]);
  float3 up = float3(frame.view[0][1], frame.view[1][1], frame.view[2][1]);
  float3 ray = forward + right * screen.x * frame.lens.z + up * screen.y * frame.lens.w;
  float3 point = frame.eye.xyz + ray * dist;
  float ground = landHeight(heights, point.xy);
  float above = max(point.z - max(ground, 0.), 0.);
  float3 drift = point * .07 - float3(frame.time.x * .045, frame.time.x * .016, 0);
  float wisps = noise3(drift) * .65 + noise3(drift * 2.7 + 3.) * .35;
  float inForest = smooth(-5., 25., point.x);

  // thin everywhere, thicker near the ground, in drifting patches
  float density = .0009 + .0074 * exp(-above * .085) * smooth(.30, .80, wisps) * inForest +
                  .0052 * exp(-above * .5) * smooth(.4, .9, wisps) * inForest +
                  (1 - inForest) * (.0016 * exp(-above * .05) + .0045 * exp(-above * .22) * smooth(.35, .85, wisps));
  BouncedLight grid = {red, green, blue, sunMap};
  float3 view = normalize(ray);
  float towardsSun = dot(view, frame.sunDir.xyz);
  float forwardness = .74;
  float glow = .72 * (1 - forwardness * forwardness) /
                   (4 * PI * pow(1 + forwardness * forwardness - 2 * forwardness * towardsSun, 1.5)) +
               .28 / (4 * PI);
  float sunHere = sunReachingRoughly(shadowMaps, frame, point);
  float3 cell =
      clamp((point - frame.lightGridOrigin.xyz) / (frame.lightGridOrigin.w * frame.lightGridSize.xyz), .003, .997);
  if (distance(point, frame.eye.xyz) > 90) {
    sunHere = min(sunHere,
                  mix(1., sunMap.sample(clampLinear, cell).r * 1.4, smooth(90., 150., distance(point, frame.eye.xyz))));
  }
  float3 around =
      float3(red.sample(clampLinear, cell).r, green.sample(clampLinear, cell).r, blue.sample(clampLinear, cell).r) / PI;
  float3 light = (frame.sunColor.rgb * glow * sunHere * frame.fogStrength.x + around * frame.fogStrength.y) * density;
  float4 result = float4(light, density);
  float3 middle = frame.eye.xyz + ray * middleDist;

  // blend with the last frame, found where this spot was then
  float4 last = frame.prevViewProj * float4(middle, 1);
  if (last.w > .3) {
    float3 there = float3(last.xy / last.w * float2(.5, -.5) + .5, log(last.w / .3) / log(170. / .3));
    if (all(there > 0) && all(there < 1) && frame.time.w > 1) {
      result = mix(result, before.sample(clampLinear, there), .90);
    }
  }
  out.write(result, at);
}

// adds up the cells from the camera outwards: the light on the way, and how much of what is behind still shows
kernel void addUpMist(uint2 at [[thread_position_in_grid]], texture3d<float> cells [[texture(0)]],
                      texture3d<float, access::write> out [[texture(1)]], constant Frame &frame [[buffer(0)]]) {
  float3 light = 0;
  float clear = 1;
  float2 screen = (float2(at) + .5) / float2(160, 100) * float2(2, -2) + float2(-1, 1);
  float stretch = length(float3(screen.x * frame.lens.z, screen.y * frame.lens.w, 1));
  for (uint slice = 0; slice < 72; slice++) {
    float start = .3 * pow(170. / .3, float(slice) / 72);
    float end = .3 * pow(170. / .3, float(slice + 1) / 72);
    if (slice == 0) {
      start = 0;
    }
    float4 cell = cells.read(uint3(at, slice));
    float passes = exp(-cell.a * (end - start) * stretch);
    light += clear * cell.rgb * (1 - passes) / max(cell.a, 1e-6);
    clear *= passes;
    out.write(float4(light, clear), uint3(at, slice));
  }
}

// --- blends each frame into the ones before it and enlarges it: every frame samples slightly different spots, so the
// detail builds up over time. Leaves are finer than pixels and would flicker, so they are allowed to remember longer;
// the toys and moving water answer at once.
// brings very bright light into the range 0 to 1, so single sparks don't flicker; undone in 50_post.metal
inline float3 squeezed(float3 color, float exposure) {
  color *= exposure;
  return color / (1 + max(color.r, max(color.g, color.b)));
}

// brightness and two tints: in these, colours are easier to compare
inline float3 toBrightnessAndTint(float3 color) {
  return float3(dot(color, float3(.25, .5, .25)), dot(color, float3(.5, 0, -.5)), dot(color, float3(-.25, .5, -.25)));
}

inline float3 toRGB(float3 color) {
  float base = color.x - color.z;
  return float3(base + color.y, color.x + color.z, base - color.y);
}

// reads a picture between its pixels without making it soft
inline float4 sampleSharp(texture2d<float> picture, float2 uv, float2 size) {
  float2 pixel = uv * size;
  float2 middle = floor(pixel - .5) + .5;
  float2 part = pixel - middle;
  float2 weight0 = part * (-.5 + part * (1 - .5 * part));
  float2 weight1 = 1 + part * part * (-2.5 + 1.5 * part);
  float2 weight2 = part * (.5 + part * (2 - 1.5 * part));
  float2 weight3 = part * part * (-.5 + .5 * part);
  float2 inner = weight1 + weight2;
  float2 offset = weight2 / inner;
  float2 before = (middle - 1) / size;
  float2 between = (middle + offset) / size;
  float2 after = (middle + 2) / size;
  float4 sum = picture.sample(clampLinear, float2(between.x, before.y)) * inner.x * weight0.y +
               picture.sample(clampLinear, float2(before.x, between.y)) * weight0.x * inner.y +
               picture.sample(clampLinear, between) * inner.x * inner.y +
               picture.sample(clampLinear, float2(after.x, between.y)) * weight3.x * inner.y +
               picture.sample(clampLinear, float2(between.x, after.y)) * inner.x * weight3.y;
  return sum /
         (inner.x * weight0.y + weight0.x * inner.y + inner.x * inner.y + weight3.x * inner.y + inner.x * weight3.y);
}

kernel void blendFrames(uint2 at [[thread_position_in_grid]], texture2d<float> picture [[texture(0)]],
                        texture2d<float> normalMap [[texture(1)]], texture2d<float> motionMap [[texture(2)]],
                        depth2d<float> depthMap [[texture(3)]], texture2d<float> history [[texture(4)]],
                        texture2d<float, access::write> out [[texture(5)]], depth2d<float> depthBefore [[texture(6)]],
                        constant Frame &frame [[buffer(0)]], device const float *exposure [[buffer(1)]],
                        constant float4 &settings [[buffer(2)]]) {
  float2 outSize = float2(out.get_width(), out.get_height());
  float2 inSize = frame.resolution.xy;
  float2 uv = (float2(at) + .5) / outSize;
  float2 pixel = uv * inSize;
  int2 cell = int2(floor(pixel));
  int2 last = int2(inSize) - 1;
  float light = exposure[0] > 0 ? exposure[0] : 1;

  // the nine pixels round this one: their average and how much they differ
  float3 around[9];
  float3 mean = 0;
  float3 squares = 0;
  float nearest = -1;
  int2 nearestAt = cell;
  for (int i = 0; i < 9; i++) {
    int2 near_ = clamp(cell + int2(i % 3 - 1, i / 3 - 1), int2(0), last);
    around[i] = toBrightnessAndTint(squeezed(picture.read(uint2(near_)).rgb, light));
    mean += around[i];
    squares += around[i] * around[i];
    float depth = depthMap.read(uint2(near_));
    if (depth > nearest) {
      nearest = depth;
      nearestAt = near_;
    }
  }
  mean /= 9;
  float3 spread = sqrt(max(squares / 9 - mean * mean, 0.));

  // leaves, toys and moving water are treated differently
  int group = int(normalMap.read(uint2(clamp(cell, int2(0), last))).w * 4 + .0001);
  float quick = 1 - picture.read(uint2(clamp(cell, int2(0), last))).a;
  if (nearest <= 0) {
    group = 0;
  }
  bool isLeaf = group == 1 && quick < .1;
  bool isToy = group == 3 && nearest > 0;

  // this frame's colour at exactly this spot. The camera is shifted a little every frame, so take that back
  float3 now = 0;
  float weights = 0;
  float closest = 9;
  float sharpness = quick > .1 ? 3.6 : settings.w;
  for (int i = 0; i < 9; i++) {
    float2 offset = float2(cell + int2(i % 3 - 1, i / 3 - 1)) + .5 - frame.jitter.xy - pixel;
    float squared = dot(offset, offset);
    float weight = exp(-squared * sharpness);
    closest = min(closest, squared);
    float3 color = clamp(around[i], mean - spread * 1.6, mean + spread * 1.6);
    now += color * weight;
    weights += weight;
  }
  now /= max(weights, 1e-5);

  // where was this spot one frame ago?
  float2 move;
  if (nearest > 0) {
    move = motionMap.read(uint2(isLeaf ? clamp(cell, int2(0), last) : nearestAt)).xy;
  } else {
    float3 place = placeOf(frame, uv, 1e-4);
    float4 before = frame.prevViewProj * float4(place, 1);
    float4 now_ = frame.viewProjSteady * float4(place, 1);
    move = (before.xy / before.w - now_.xy / now_.w) * float2(.5, -.5) * inSize;
  }
  float2 uvBefore = uv + move / inSize;
  float certainty = exp(-closest * 2.2);
  float count = 1;
  float3 result = now;

  // blend with what was seen there
  if (settings.z > 0 && all(uvBefore > 0) && all(uvBefore < 1)) {
    float4 old = sampleSharp(history, uvBefore, outSize);
    float age = history.sample(nearestPixel, uvBefore).a;
    bool wasToy = age > 200;
    if (wasToy) {
      age -= 256;
    }

    // was something else in front here a moment ago? then what is remembered belongs to it
    float moving = smooth(.4, 2.5, length(move));
    float uncovered = 0;
    if (moving > 0 && nearest > 0) {
      int2 here = clamp(cell, int2(0), last);
      float depth = depthMap.read(uint2(here));
      if (depth > 0) {
        float3 place = placeOf(frame, (float2(here) + .5) * frame.resolution.zw, depth);
        float distBefore = (frame.prevViewProj * float4(place, 1)).w;
        float mismatch = 9;
        int2 there = int2(floor(pixel + move));
        for (int i = 0; i < 9; i++) {
          float depthThere = depthBefore.read(uint2(clamp(there + int2(i % 3 - 1, i / 3 - 1), int2(0), last)));
          if (depthThere > 0) {
            mismatch = min(mismatch, abs(distanceOf(depthThere, frame) - distBefore) / distBefore);
          }
        }
        uncovered = moving * smooth(.012, .05, mismatch);
      }
    }
    float3 remembered = toBrightnessAndTint(max(old.rgb, 0.));
    float still = smooth(.5, .02, length(move));
    float tolerance = isToy ? 1. : quick > .1 ? 1.5 : isLeaf ? settings.x * (1 + .6 * still) : 1.35 * (1 + .8 * still);
    tolerance = mix(tolerance, 1., moving * .6);
    tolerance = mix(tolerance, .55, uncovered);
    age = mix(age, min(age, 1.), uncovered);
    if (wasToy != isToy) {
      tolerance = .6;
      age = min(age, 2.);
    }

    // what is remembered must lie within the colours round here, else it is out of date
    float3 difference = remembered - mean;
    float3 limits = spread * tolerance + .002;
    float excess = max(abs(difference.x) / limits.x, max(abs(difference.y) / limits.y, abs(difference.z) / limits.z));
    if (excess > 1) {
      remembered = mean + difference / excess;
    }
    age = max(age, 1.);
    if (excess > 1 && !isLeaf) {
      age = min(age, mix(age, 6., saturate((excess - 1) * .5)));
    }

    // how many frames it may remember
    float longest = isToy ? 7.
                    : quick > .1
                        ? 11.
                        : mix(isLeaf ? settings.y : 14., isLeaf ? settings.z : 9., smooth(.3, 3., length(move)));
    longest = mix(longest, min(longest, 4.), smooth(14., 45., length(move)));
    count = min(age + certainty, longest);
    result = mix(remembered, now, min(certainty / count + .004, 1.));
  }
  out.write(float4(max(toRGB(result), 0.), count + (isToy ? 256. : 0.)), at);
}

// --- lighting the picture
// Reflections of what is in the picture: walk along the mirrored ray until it goes behind something. `hit` says how
// sure it is. grain below 0: for water, with smaller steps.
inline float3 traceReflection(float3 place, float3 direction, float roughness, float grain, depth2d<float> depthMap,
                              texture2d<float> lastPicture, constant Frame &frame, thread float &hit) {
  hit = 0;
  float dist = grain < 0 ? .025 : .02 + .02 * grain;
  float eyeDist = distance(place, frame.eye.xyz);
  dist *= max(eyeDist, .4);
  float growth = grain < 0 ? 1.17 : 1.28;
  float distBefore = 0;
  int steps = grain < 0 ? 42 : 26;
  for (int step = 0; step < steps; step++) {
    float3 point = place + direction * dist;
    float4 onScreen = frame.viewProjSteady * float4(point, 1);
    if (onScreen.w < .05) {
      break;
    }
    float2 uv = onScreen.xy / onScreen.w * float2(.5, -.5) + .5;
    if (any(uv < 0) || any(uv > 1)) {
      break;
    }
    float depth = depthMap.sample(nearestPixel, uv);
    float there = depth > 0 ? distanceOf(depth, frame) : 1e6;
    float behind = onScreen.w - there;
    if (behind > 0) {
      if (behind < dist * .34 + .05) {
        // halve the last step a few times to find the exact spot, then take its colour from the last frame
        float low = distBefore;
        float high = dist;
        for (int halving = 0; halving < 5; halving++) {
          float middle = (low + high) * .5;
          float4 trial = frame.viewProjSteady * float4(place + direction * middle, 1);
          float depthThere = depthMap.sample(nearestPixel, trial.xy / trial.w * float2(.5, -.5) + .5);
          if (trial.w > (depthThere > 0 ? distanceOf(depthThere, frame) : 1e6)) {
            high = middle;
          } else {
            low = middle;
          }
        }
        point = place + direction * high;
        onScreen = frame.viewProjSteady * float4(point, 1);
        uv = onScreen.xy / onScreen.w * float2(.5, -.5) + .5;
        float4 before = frame.prevViewProj * float4(point, 1);
        float2 uvBefore = before.xy / before.w * float2(.5, -.5) + .5;
        if (any(uvBefore < 0) || any(uvBefore > 1)) {
          break;
        }
        float2 border = min(uv, 1 - uv);
        hit = smooth(0., .08, min(border.x, border.y));
        return min(lastPicture.sample(clampMips, uvBefore, level(roughness * 6)).rgb, float3(12.));
      }
    }
    distBefore = dist;
    dist = dist * growth + .004;
  }
  return 0;
}

// Turns the pictures of `Surface` into light, pixel by pixel.
kernel void lightScene(uint2 at [[thread_position_in_grid]], depth2d<float> depthMap [[texture(0)]],
                       texture2d<float> albedoMap [[texture(1)]], texture2d<float> normalMap [[texture(2)]],
                       texture2d<float> shadeMap [[texture(3)]], depth2d_array<float> shadowMaps [[texture(4)]],
                       texture3d<float> red [[texture(5)]], texture3d<float> green [[texture(6)]],
                       texture3d<float> blue [[texture(7)]], texture3d<float> sunMap [[texture(8)]],
                       texture2d<float> skyMap [[texture(9)]], texture3d<float> mistVolume [[texture(10)]],
                       texture2d<float> lastPicture [[texture(11)]],
                       texture2d<float, access::write> out [[texture(12)]], constant Frame &frame [[buffer(0)]]) {
  if (any(at >= uint2(frame.resolution.xy))) {
    return;
  }
  float depth = depthMap.read(at);
  float2 uv = (float2(at) + .5) * frame.resolution.zw;
  float3 place = placeOf(frame, uv, max(depth, 1e-6));
  float3 toEye = normalize(frame.eye.xyz - place);

  // nothing here: the sky, paler near the horizon
  if (depth <= 0) {
    float3 sky = skyColor(skyMap, frame, -toEye, 0);
    float up = max(-toEye.z, 0.);
    sky = mix(horizonColor(skyMap, frame, -toEye), sky, smooth(.0, .10, up));
    float4 mist_ = mistAt(mistVolume, frame, uv, 168.);
    out.write(float4(sky * mist_.a + mist_.rgb, 1), at);
    return;
  }
  float4 albedo = albedoMap.read(at);
  float4 packed = normalMap.read(at);
  float3 normal = unpackDirection(packed.xy * 2 - 1);
  float roughness = max(packed.z, .03);
  float group4 = packed.w * 4;
  int group = int(min(floor(group4 + .0001), 3.));
  float extra = (group4 - float(group));
  float3 color = albedo.rgb;

  // the toys are drawn and lit by their own shaders later
  if (group == 3) {
    out.write(float4(0, 0, 0, 1), at);
    return;
  }
  float dist = distanceOf(depth, frame);
  float creases = creaseShade(shadeMap, depthMap, at, dist, frame);
  float shade = min(creases, albedo.a);

  // sunlight, with shadows from the shadow maps
  float3 toSun = frame.sunDir.xyz;
  float facingSun = dot(normal, toSun);
  float facingEye = max(dot(normal, toEye), .02);
  BouncedLight grid = {red, green, blue, sunMap};
  float unused;
  float sunHere = 1;
  bool needsSun = facingSun > 0 || group == 1;
  if (needsSun) {
    sunHere = sunReaching(shadowMaps, frame, place, group == 1 && facingSun < 0 ? -normal * .3 : normal, float2(at), 13,
                          unused);
    if (sunHere > .01 && dist < 14) {
      // Shadows of tiny things that the shadow maps miss: walk a few centimetres towards the sun. How much the
      // depth of this
      // very surface changes from one pixel to the next must not count as something in the way; seen flat on, that
      // is a lot.
      int2 cell = int2(at);
      int2 last = int2(frame.resolution.xy) - 1;
      auto depthStep = [&](int2 offset) {
        float there = depthMap.read(uint2(clamp(cell + offset, int2(0), last)));
        return there > 0 ? abs(distanceOf(there, frame) - dist) : 1e3;
      };
      float slope =
          min(depthStep(int2(1, 0)), depthStep(int2(-1, 0))) + min(depthStep(int2(0, 1)), depthStep(int2(0, -1)));
      float thickness = .0012 * dist + min(slope, 1.) * .9;
      float start = dither(float2(at) + 11, frame.time.w);
      float len = .012 + dist * .022;
      for (int step = 0; step < 8; step++) {
        float along = (float(step) + start) / 8 * len + .0015 * dist;
        float3 point = place + normal * .0008 * dist + toSun * along;
        float4 onScreen = frame.viewProjSteady * float4(point, 1);
        float2 there = onScreen.xy / onScreen.w * float2(.5, -.5) + .5;
        float depthThere = depthMap.sample(nearestPixel, there);
        if (depthThere <= 0) {
          continue;
        }
        float behind = onScreen.w - distanceOf(depthThere, frame);
        if (behind > thickness && behind < len * .55) {
          sunHere *= group == 1 ? .45 : .22;
          break;
        }
      }
    }
  }

  // light from all round; where creases are, brighter surfaces stay a little brighter
  float3 around = bouncedLightOn(grid, frame, place + normal * .4 + float3(0, 0, .15), normal);

  // light thrown up from the ground: less colourful, or the undersides of grey logs turn red
  around =
      mix(around, brightness(around) * float3(1.03, 1., .95), .55 * smooth(.1, -.7, normal.z) * (group == 1 ? 0. : 1.));
  float3 shadeColor =
      max(float3(shade),
          ((shade * (2.0404 * color - .3324) - 4.7951 * color + .6417) * shade + 2.7552 * color + .6903) * shade);
  around *= shadeColor;
  float3 sunLight = frame.sunColor.rgb;
  float3 light = color / PI * (sunLight * max(facingSun, 0.) * sunHere * (group == 1 ? .85 : 1.) + around);

  // leaves glow when the sun is behind them
  if (group == 1) {
    float3 glowColor = pow(max(color, 1e-4), float3(.72, .62, .95)) * float3(.95, 1.05, .55);
    float behind = max(-facingSun * .75 + .25, 0.);
    float through = pow(max(dot(-toEye, toSun), 0.), 6.);
    light += glowColor / PI * extra * sunLight * sunHere * (behind + .9 * through * (.35 + .65 * behind));
    float3 aroundBehind = bouncedLightOn(grid, frame, place - normal * .4 + float3(0, 0, .15), -normal) * shade;
    light += glowColor / PI * extra * aroundBehind * .62;
  }
  float3 headOn = float3(group == 1 ? .032 : .04);
  float3 halfway = normalize(toSun + toEye);
  float spread = roughness * roughness;
  if (group == 1) {
    spread = max(spread, .09);
  }

  // the bright spot where a surface mirrors the sun
  if (facingSun > 0 && sunHere > 0) {
    float alignment = max(dot(normal, halfway), 0.);
    light += sunLight * sunHere * facingSun *
             min(highlightShape(alignment, spread) * highlightShadowing(facingEye, facingSun, spread), 40.) *
             mirrorAt(headOn, max(dot(toEye, halfway), 0.));
  }

  // and what it mirrors of everything else
  float3 mirrored = reflect(-toEye, normal);
  mirrored.z = max(mirrored.z, -.05);
  mirrored = normalize(mirrored);
  float3 mirrorLight = bouncedLightFrom(grid, frame, place + normal * .5, mirrored);
  float mirrorShade = saturate(pow(facingEye + shade, exp2(-16 * roughness - 1)) - 1 + shade);
  if (roughness < .42) {
    float hit = 0;
    float start = dither(float2(at) + 5, frame.time.w);
    float3 seen =
        traceReflection(place + normal * .002 * dist, mirrored, roughness, start, depthMap, lastPicture, frame, hit);
    float3 bounced = bouncedLightFrom(grid, frame, place + normal * .6, mirrored);
    float3 sky = skyColor(skyMap, frame, mirrored, roughness * 7. + .5);
    float openSky =
        saturate(brightness(bounced) /
                 max(brightness(skyColor(skyMap, frame, normalize(mirrored + float3(0, 0, .25)), 6.)), .05));
    openSky = mix(smooth(.25, .95, openSky), 1., smooth(2., -8., place.x));
    mirrorLight = mix(sky * openSky + bounced * (1 - openSky), seen, hit);
  }
  light += mirrorLight * mirrorOfRough(headOn, roughness, facingEye) * mirrorShade;
  light = throughMist(mistVolume, skyMap, frame, uv, place, light);
  out.write(float4(min(light, float3(60.)), 1), at);
}
