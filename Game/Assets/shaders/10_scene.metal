// Draws everything that stands still or sways: plants, trunks, rocks, logs and the ground.
//
// These shaders don't work out any light. For each pixel they write down what is there (colour, direction, roughness,
// how it moved) into the three pictures of `Surface`; lightScene in 20_compute.metal lights all of it in one go.

// What is known about each pixel before it is lit.
struct Surface {
  float4 albedo [[color(0)]]; // colour of the thing itself, w: shade in its creases
  float4 normals
      [[color(1)]];           // direction it faces (packed), roughness, what it is: 0 solid, 1 plant, 2 wet sand, 3 toy
  float2 motion [[color(2)]]; // how far it moved on the screen since the last frame, in pixels
};

// What goes from the corners of a plant or rock to its pixels.
struct PlantVertex {
  float4 position [[position]];
  float3 place; // in the world
  float3 normal;
  float2 uv;
  float4 info;                    // shade in creases, how much it sways, a number of its own, part of the plant
  float3 screenNow, screenBefore; // where this spot is on the screen, and was one frame ago
  float fade [[flat]];            // for the change between two versions, see leafSwapped
  float random [[flat]];
  float3 local; // on the model itself
  uint flags [[flat]];
};

// movement on the screen in pixels
inline float2 motion(float3 placeNow, float3 placeBefore, constant Frame &frame) {
  float2 now = placeNow.xy / placeNow.z;
  float2 before = placeBefore.xy / placeBefore.z;
  return (before - now) * float2(.5, -.5) * frame.resolution.xy;
}

// What is the same for a whole draw call.
struct DrawSettings {
  uint material; // 0-2 bark, 3 fir, 4 fern, 5 salal, 6 berry bush, 7 huckleberry, 8 sorrel, 9 moss, 10 grass,
                 // 11 scanned things, 12 cliff, 13 bare roots (`mats` in meshes.json)
  uint flags;    // 1 sways, 2 is a tree
  float2 pad;
};

// how far the toys have pushed the plants at this place (bendPlants in 20_compute.metal keeps count)
inline float3 pushOf(texture2d<float> pushMap, float4 area, float3 place, float looseness) {
  float2 uv = (place.xy - area.xy) / area.z;
  if (any(uv < .01) || any(uv > .99)) {
    return 0;
  }
  float2 edge = min(uv, 1 - uv);
  float4 push = pushMap.sample(clampLinear, uv, level(0));
  return float3(push.xy, -length(push.xy) * .45) * looseness * smooth(.01, .06, min(edge.x, edge.y));
}

// from the model to its place in the world
inline float3 placed(thread float3 &normal, const device PlacedObject &object, float3 point) {
  float4 turn = float4(object.rotation) / 32767.;
  normal = rotate(turn, normal);
  return rotate(turn, point * object.scale) + float3(object.place);
}

// Stumps, roots and beds of stones follow the soil under them, so no edge ever stands off the ground; what rises above
// it stays stiff.
inline float3 followGround(float3 place, const device PlacedObject &object, float3 local, float2 range,
                           texture2d<float> heights) {
  if (!(object.flags & 16) || local.z >= range.x) {
    return place;
  }
  float3 up = rotate(float4(object.rotation) / 32767., float3(0, 0, 1));
  float2 offset = place.xy - object.place[0] * float2(1, 0) - object.place[1] * float2(0, 1);
  place.z += (landHeight(heights, place.xy) - (object.place[2] - dot(offset, up.xy) / max(up.z, .2))) *
             smooth(range.x, range.y, local.z);
  return place;
}

// How far a ball of a toy pushes a frond away from itself.
inline float3 pushedBy(float3 fromRoot, float len, float3 root, float3 toy) {
  float3 along = fromRoot / len;
  float3 toyFromRoot = toy - root;
  float far = distance(fromRoot, toyFromRoot);
  if (far > .85) {
    return 0;
  }
  float closest = clamp(dot(toyFromRoot, along), 0., len);
  float3 away = along * closest - toyFromRoot;
  float dist = length(away);
  const float reach = .27;
  if (dist > reach) {
    return 0;
  }
  float strength = 1 - dist / reach;
  strength = strength * strength * (3 - 2 * strength);
  float3 push = away * (.95 * strength) + float3(0, 0, .15 * strength * clamp((away.z + .05) / .08, -1., 1.));
  return push * min(len / max(closest, .14), 1.5) * smooth(.85, .30, far);
}

// Where a leaf goes when wind and toys move it. Each frond or twig turns about the root of its plant and keeps its
// length, so a plant can be parted, pressed or lifted but never swell. The shadows use this same function.
inline float3 sway(float3 start, const device PlacedObject &object, float3 local, float4 info, uint flags, float time,
                   texture2d<float> pushMap, float4 area, constant Frame &frame, float ago, thread float3 &normal) {
  float3 root = float3(object.place);
  float3 place = start;
  float phase = fract(info.z + object.random);
  float above = max(start.z - root.z, 0.);

  // trees lean more the higher up, and their twigs flutter
  if (flags & 2) {
    float up = above / 40.;
    place += wind(root, time, 1, .3, up * up * 1.1);
    place += wind(place, time, info.y, phase, .10);
    return place;
  }
  place += wind(place, time, info.y, phase, object.scale * .144);

  // far from the toys there is only wind
  float2 fromMiddle = abs(place.xy - area.xy - area.z * .5);
  if (max(fromMiddle.x, fromMiddle.y) > area.z * .49) {
    return place;
  }
  float3 fromRoot = place - root;
  float len = length(fromRoot);
  if (len < .004) {
    return place;
  }
  float3 push = pushOf(pushMap, area, place, info.y * (.35 + .65 * saturate(above * 4.)) * smooth(1.1, .35, above));
  float loose = saturate(info.y * 3.);
  for (int toy = 0; toy < 2; toy++) {
    if (frame.toyPlace[toy].w > 0) {
      push += pushedBy(fromRoot, len, root, frame.toyPlace[toy].xyz - frame.toyVelocity[toy].xyz * ago) * loose;
    }
  }

  // turn it round the root, keeping its length
  float3 moved = fromRoot + push;
  moved.z = max(moved.z, min(fromRoot.z, .12 * len));
  moved *= len / max(length(moved), 1e-4);
  float3 before = fromRoot / len;
  float3 after = moved / len;
  float3 axis = cross(before, after);
  float cosine = 1 + dot(before, after);
  if (cosine > .05) {
    float4 turn = normalize(float4(axis, cosine));
    normal = rotate(turn, normal);
  }
  return root + moved;
}

vertex PlantVertex plantVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                               const device Corner *corners [[buffer(0)]], const device uint2 *visible [[buffer(1)]],
                               const device PlacedObject *fixedObjects [[buffer(2)]],
                               const device PlacedObject *smallObjects [[buffer(3)]],
                               constant Frame &frame [[buffer(4)]], constant DrawSettings &draw [[buffer(5)]],
                               texture2d<float> pushMap [[texture(0)]], texture2d<float> pushMapBefore [[texture(1)]],
                               texture2d<float> heights [[texture(2)]]) {
  uint2 entry = visible[number];

  // the top bit says which list: things of the map, or the small stuff scattered round you
  const device PlacedObject &object = (entry.x >> 31) ? smallObjects[entry.x & 0x7fffffff] : fixedObjects[entry.x];
  Corner in = corners[corner];
  PlantVertex out;
  out.normal = unpackDirection(float2(in.normal) / 32767.);
  float3 local = float3(in.place);
  float3 place = draw.material < 3 || draw.material > 10
                     ? followGround(placed(out.normal, object, local), object, local,
                                    draw.material < 3 ? float2(1.7, .15) : float2(.55, .20), heights)
                     : placed(out.normal, object, local);
  float3 placeBefore = place;
  out.info = float4(in.info) / 255.;
  out.uv = float2(in.uv);
  out.local = local;
  out.random = object.random;
  out.flags = object.flags;
  out.fade = as_type<float>(entry.y);

  // the same for the last frame, so that the movement of every leaf is known
  if (draw.flags & 1) {
    float3 unusedNormal = out.normal;
    placeBefore = sway(place, object, local, out.info, draw.flags, frame.time.y, pushMapBefore, frame.pushAreaBefore,
                       frame, frame.time.z, unusedNormal);
    place =
        sway(place, object, local, out.info, draw.flags, frame.time.x, pushMap, frame.pushArea, frame, 0, out.normal);
  }
  out.place = place;
  out.position = frame.viewProj * float4(place, 1);
  float4 now = frame.viewProjSteady * float4(place, 1);
  float4 before = frame.prevViewProj * float4(placeBefore, 1);
  out.screenNow = now.xyw;
  out.screenBefore = before.xyw;
  return out;
}

struct ShadowVertex {
  float4 position [[position]];
  float2 uv;
  float fade [[flat]];
};

// the same plants, drawn into the shadow maps
vertex ShadowVertex plantShadowVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                                      const device Corner *corners [[buffer(0)]],
                                      const device uint2 *visible [[buffer(1)]],
                                      const device PlacedObject *fixedObjects [[buffer(2)]],
                                      const device PlacedObject *smallObjects [[buffer(3)]],
                                      constant Frame &frame [[buffer(4)]], constant DrawSettings &draw [[buffer(5)]],
                                      constant uint &map [[buffer(6)]], texture2d<float> pushMap [[texture(0)]],
                                      texture2d<float> heights [[texture(2)]]) {
  uint2 entry = visible[number];
  const device PlacedObject &object = (entry.x >> 31) ? smallObjects[entry.x & 0x7fffffff] : fixedObjects[entry.x];
  Corner in = corners[corner];

  // some of the twigs let the sun through, or it would be night under the trees
  if ((draw.flags & 2) && draw.material >= 3 && random(uint(object.random * 1048576.) + 11u) < .42) {
    ShadowVertex out;
    out.position = float4(0, 0, -1, 0);
    out.uv = 0;
    out.fade = 1;
    return out;
  }
  float3 unusedNormal = 0;
  float3 local = float3(in.place);
  if (draw.material < 3 && map > 0) {
    local.xy *= .8;
  }
  float3 place = draw.material > 2 && draw.material < 11
                     ? placed(unusedNormal, object, local)
                     : followGround(placed(unusedNormal, object, local), object, local,
                                    draw.material < 3 ? float2(1.7, .15) : float2(.55, .20), heights);
  float4 info = float4(in.info) / 255.;
  if (draw.flags & 1) {
    place = sway(place, object, local, info, draw.flags, frame.time.x, pushMap, frame.pushArea, frame, 0, unusedNormal);
  }
  ShadowVertex out;
  out.position = frame.shadowMatrix[map] * float4(place, 1);
  out.position.z = max(out.position.z, .0001);
  out.uv = float2(in.uv);
  out.fade = as_type<float>(entry.y);
  return out;
}

fragment void plantShadowFragment(ShadowVertex in [[stage_in]], texture2d<float> colorMap [[texture(0)]]) {
  if (colorMap.sample(repeatLinear, in.uv, bias(-.7)).a < .42) {
    discard_fragment();
  }
}

// between two levels of detail whole leaves swap over, one at a time, so nothing dissolves into dots
inline bool leafSwapped(float fade, float leaf) {
  return fade > 0 ? leaf > fade : leaf <= -fade - 1e-4;
}

inline float leafNumber(float plantNumber, float random) {
  return fract(plantNumber * 91.7 + random * 37.3);
}

// solid things dissolve pixel by pixel instead
inline bool fadedOut(float fade, float2 pixel, float frameNumber) {
  float threshold = dither(pixel, frameNumber);
  return fade > 0 ? threshold > fade : threshold <= -fade - 1e-4;
}

// turns the normal by what the relief picture says, without needing prepared tangents
inline float3 bumped(float3 normal, float3 place, float2 uv, float2 slope, float strength) {
  float3 placeX = dfdx(place);
  float3 placeY = dfdy(place);
  float2 uvX = dfdx(uv);
  float2 uvY = dfdy(uv);
  float3 sideX = cross(placeY, normal);
  float3 sideY = cross(normal, placeX);
  float3 tangent = sideX * uvX.x + sideY * uvY.x;
  float3 bitangent = sideX * uvX.y + sideY * uvY.y;
  float scale = 1 / sqrt(max(max(dot(tangent, tangent), dot(bitangent, bitangent)), 1e-20));
  float height = sqrt(max(1 - dot(slope, slope), .04));
  return normalize(tangent * (scale * slope.x * strength) - bitangent * (scale * slope.y * strength) + normal * height);
}

inline float2 bumpPicture(texture2d<float> bumpMap, float2 uv) {
  return bumpMap.sample(repeatSharp, uv).ra * 2 - 1;
}

// moss laid over bark, logs and stones: sampled from three sides so it never stretches
struct MossLayer {
  float3 color;
  float3 normal;
  float height;
};

inline MossLayer fromThreeSides(texture2d<float> colorMap, texture2d<float> bumpMap, float3 place, float3 normal,
                                float size) {
  float3 weights = pow(abs(normal), 4.);
  weights /= weights.x + weights.y + weights.z;
  float2 uvX = float2(place.y, -place.z) / size;
  float2 uvY = float2(place.x, -place.z) / size;
  float2 uvZ = float2(place.x, -place.y) / size;
  float4 texel = colorMap.sample(repeatSharp, uvX) * weights.x + colorMap.sample(repeatSharp, uvY) * weights.y +
                 colorMap.sample(repeatSharp, uvZ) * weights.z;
  float2 bumpX = bumpPicture(bumpMap, uvX);
  float2 bumpY = bumpPicture(bumpMap, uvY);
  float2 bumpZ = bumpPicture(bumpMap, uvZ);
  MossLayer out;
  out.color = texel.rgb;
  out.height = texel.a;
  out.normal = normalize(normal + float3(0, bumpX.x, bumpX.y) * weights.x + float3(bumpY.x, 0, bumpY.y) * weights.y +
                         float3(bumpZ.x, bumpZ.y, 0) * weights.z);
  return out;
}

// group: 0 solid, 1 plant, 2 wet sand, 3 toy. extra: how much light shines through a leaf, or how wet the sand is
inline float4 packSurface(float3 normal, float roughness, float group, float extra) {
  return float4(packDirection(normal) * .5 + .5, roughness, (group + clamp(extra, 0., .96)) * .25);
}

inline float3 mossColor(float3 place, float3 color) {
  float patches = noise2(place.xy * .7 + place.z * .5);
  float fine = noise3(place * 5.);
  return color * mix(float3(1.02, 1.08, 1.35), float3(1.45, 1.36, 1.10), patches) * (.66 + .6 * fine);
}

// leaves between you and your toy melt away, so it never gets lost in the ferns
inline bool inTheWay(float3 place, float leaf, constant Frame &frame) {
  if (frame.toyPlace[0].w <= 0) {
    return false;
  }
  float3 eye = frame.eye.xyz;
  float3 toToy = frame.toyPlace[0].xyz - eye;
  float len = length(toToy);
  float along = dot(place - eye, toToy) / (len * len);
  float dist = length(place - eye);
  if (dist < .30 && leaf > smooth(.12, .30, dist)) {
    return true;
  }
  if (along <= 0 || along > 1. - .10 / len) {
    return false;
  }
  float radius = mix(.34, .17, along) * frame.toyPlace[0].w;
  return leaf > smooth(radius * .55, radius, length(place - eye - toToy * along));
}

fragment Surface plantFragment(PlantVertex in [[stage_in]], bool front [[front_facing]],
                               constant Frame &frame [[buffer(4)]], constant DrawSettings &draw [[buffer(5)]],
                               texture2d<float> colorMap [[texture(0)]], texture2d<float> bumpMap [[texture(1)]],
                               texture2d<float> roughMap [[texture(2)]]) {
  float4 texel = colorMap.sample(repeatSharp, in.uv, bias(-.5));
  float leaf = leafNumber(in.info.z, in.random);
  if (texel.a < .5 || leafSwapped(in.fade, leaf) ||
      inTheWay(in.place, .15 + .6 * leaf + .25 * noise2(in.uv * 37.), frame)) {
    discard_fragment();
  }
  float3 normal = normalize(in.normal);
  if (!front) {
    normal = -normal;
  }
  float3 toEye = normalize(frame.eye.xyz - in.place);

  // each plant gets its own shades, a little different from one to the next
  uint material = draw.material;
  float3 color = texel.rgb;
  float2 roughAndShade = roughMap.sample(repeatSharp, in.uv).rg;
  float roughness = roughAndShade.x;
  float shade = roughAndShade.y;
  float glow = .5;
  float bumps = .8;
  float patches = noise2(in.place.xy * .35);
  float random = in.random;
  if (material == 3) { // fir and hemlock, brighter at the tips
    color = mix(color * float3(.92, 1.05, .95), color * float3(.80, 1.02, 1.12), random) * (.95 + .5 * patches);
    glow = .42;
    roughness = max(roughness, .55);
    color = mix(color, color * float3(1.35, 1.30, .75), smooth(.75, 1., in.info.w * in.info.x) * .45);
  } else if (material == 4) { // ferns, brown at the foot
    color = in.info.w < .6
                ? mix(float3(.17, .085, .03), color, .25) * (.7 + .6 * brightness(color) * 6.)
                : mix(color * float3(1.25, 1.42, 1.05), color * float3(1.6, 1.52, .85), random * random * .7);
    color *= .85 + .4 * patches;
    glow = .62;
    roughness = .50;
  } else if (material == 5) { // salal: leathery, with a few red leaves
    float gray = brightness(color);
    color = mix(float3(gray) * float3(.60, .96, .26), color * float3(.75, 1., .5), .35) * (.85 + .5 * random);
    if (in.info.w < .3) {
      color = mix(float3(.16, .085, .045), float3(.13, .14, .05), random);
    }
    color = mix(color, float3(.30, .05, .03) * gray * 4., smooth(.965, 1., fract(in.info.z * 7.31)) * .6);
    glow = .40;
    roughness = .34;
    bumps = 1.;
  } else if (material == 6) { // berry bushes
    color *= mix(float3(.72, .88, .62), float3(1., .98, .6), random * .5 + .3 * patches);
    glow = .65;
    roughness = .5;
  } else if (material == 7) { // huckleberry
    float gray = brightness(color);
    if (in.info.w < .3) {
      color = float3(.12, .10, .04);
    } else {
      color = mix(float3(gray) * float3(.72, 1.10, .30), float3(gray) * float3(.95, .55, .25),
                  smooth(.86, 1., fract(in.info.z * 5.7)) * .6);
    }
    glow = .55;
    roughness = .42;
  } else if (material == 8) { // sorrel
    color *= float3(.86, 1., .72) * (.8 + .5 * patches);
    glow = .62;
    roughness = .5;
  } else if (material == 9) { // sprigs of moss
    color = mossColor(in.place, color * 1.25);
    color = mix(color, float3(brightness(color)), .0);
    glow = .35;
    roughness = .9;
    bumps = 0;
    normal = normalize(mix(normal, float3(0, 0, 1), .72));
  } else if (material == 10) { // grass
    color *= mix(float3(.75, .9, .55), float3(1.25, 1.05, .6), random);
    glow = .6;
    roughness = .55;
  }
  float dist = length(frame.eye.xyz - in.place);
  float2 slope = bumpPicture(bumpMap, in.uv);
  normal = bumped(normal, in.place, in.uv, slope, bumps * saturate(1.6 - dist * .05));

  // a leaf seen from the edge must not face away
  if (dot(normal, toEye) < 0) {
    normal = normalize(normal - toEye * dot(normal, toEye) * 1.02);
  }
  Surface out;
  out.albedo = float4(color, shade * (.25 + .75 * in.info.x));
  out.normals = packSurface(normal, roughness, 1, glow);
  out.motion = motion(in.screenNow, in.screenBefore, frame);
  return out;
}

// bark, scanned rocks and logs
fragment Surface solidFragment(PlantVertex in [[stage_in]], constant Frame &frame [[buffer(4)]],
                               constant DrawSettings &draw [[buffer(5)]], texture2d<float> colorMap [[texture(0)]],
                               texture2d<float> bumpMap [[texture(1)]], texture2d<float> roughMap [[texture(2)]],
                               texture2d<float> mossMap [[texture(3)]], texture2d<float> mossBumps [[texture(4)]],
                               texture2d<float> lichenMap [[texture(5)]], texture2d<float> lichenBumps [[texture(6)]],
                               texture2d<float> heights [[texture(7)]]) {
  if (fadedOut(in.fade, in.position.xy, frame.time.w)) {
    discard_fragment();
  }
  float3 smoothNormal = normalize(in.normal);
  float3 normal = smoothNormal;
  float dist = length(frame.eye.xyz - in.place);
  float3 color;
  float roughness;
  float shade;
  float height = .5;
  float moss = 0;
  float up = smoothNormal.z;
  uint material = draw.material;
  bool log = in.flags & 128;
  if (material == 12) {
    // the sea stacks: two kinds of rock in patches, dark and green where the tide wets them
    MossLayer rock = fromThreeSides(colorMap, bumpMap, in.place, smoothNormal, 2.6),
              paleRock = fromThreeSides(lichenMap, lichenBumps, in.place * float3(1, 1, .55) + 3., smoothNormal, 3.7);
    float patches = smooth(.35, .65, layeredNoise(in.place.xy * .12 + in.place.z * .21));
    color = mix(rock.color * float3(.62, .62, .66), paleRock.color * float3(.85, .88, .92), patches);
    normal = normalize(mix(rock.normal, paleRock.normal, patches));
    roughness = .82;
    shade = in.info.x;
    float tidal = smooth(1.6, .2, in.place.z + 1.2 * (noise3(in.place * .7) - .5));
    color *= mix(1., .38, tidal);
    roughness = mix(roughness, .34, tidal);
    color = mix(color, float3(.055, .075, .022) * (.6 + noise3(in.place * 9.)),
                tidal * smooth(.45, .7, noise3(in.place * 2.1)) * .8);
    color = mix(color, float3(.30, .29, .25) * (.6 + .7 * noise3(in.place * 22.)),
                smooth(.5, .72, noise3(in.place * 1.3 + 9.)) * smooth(.4, 1.6, in.place.z) *
                    smooth(3.4, 1.6, in.place.z) * .35);

    // first the colour of the thing itself, and `moss`: how mossy it may be here
    moss = smooth(.35, .75, up + .35 * (noise3(in.place * .9) - .5)) * smooth(6., 10., in.place.z);
  } else {
    float4 texel = colorMap.sample(repeatSharp, in.uv);
    color = texel.rgb;
    height = texel.a;
    float2 roughAndShade = roughMap.sample(repeatSharp, in.uv).rg;
    roughness = roughAndShade.x;
    shade = roughAndShade.y * in.info.x;
    normal = bumped(smoothNormal, in.place, in.uv, bumpPicture(bumpMap, in.uv), 1.1);
    if (material < 3) { // bark: moss at the foot of the trunk and on its damp side, pale lichen higher up
      // a limb lies on its side, so its moss grows on top instead of at its foot
      bool limb = log;
      float above = limb ? 2.6 : max(in.local.z, 0.);
      float patches = limb ? noise3(in.place * float3(1.9, 1.9, 1.1))
                           : layeredNoise(float2(atan2(in.local.y, in.local.x) * 1.6 + in.random * 30., above * .42));
      float fine = noise3(in.place * 3.1);
      if (material == 1) {
        color = mix(color, brightness(color) * float3(.95, .90, .84), .5) * .72;
      } else {
        color = mix(color, brightness(color) * float3(1., .92, .82), .35) * .80;
      }
      color *= .82 + .36 * noise3(in.place * float3(1.3, 1.3, .5));
      float side = dot(smoothNormal.xy, normalize(float2(-.35, .93)));
      moss = smooth(.46, .78,
                    patches * .62 + .30 * fine + .30 * exp(-above / 1.6) + .15 * side + .22 * (in.random - .5) -
                        above * .005 + (limb ? .34 : .16) * up);
      float lichen = smooth(.60, .72, noise3(in.place * 6.) * .6 + .4 * noise3(in.place * 17.)) *
                     smooth(.3, .7, noise2(in.place.xy * .8 + above * .2 + in.random * 9.));
      color = mix(color, float3(.30, .34, .28) * (.7 + .5 * fine), lichen * .55 * (1 - moss));
    } else if (material == 13) { // bare roots across the path
      float gray = brightness(color);
      float patches = noise3(in.place * 2.3);
      float fine = noise3(in.place * float3(11., 11., 5.));
      color = mix(color, gray * float3(1.03, .88, .72), .6) * .80;

      // where paws and boots pass, the bark is worn smooth and pale
      float worn = in.flags & 32 ? smooth(.25, .85, up) * (.45 + .55 * fine) : 0;
      color = mix(color, gray * float3(1.35, 1.13, .90) + .025, worn * .65);
      normal = normalize(mix(normal, smoothNormal, worn * .45));
      roughness = mix(roughness, .50, worn * .7);
      color *= mix(.50, 1., smooth(-.005, .045, in.local.z));
      moss = in.flags & 32 ? 0 : smooth(.42, .80, up * .45 + patches * .72);
    } else if (in.flags & 64) { // old stumps: moss only on what faces up, the broken wood stays bare
      color *= .88;
      float patches = .62 * noise3(in.place * 2.2) + .38 * noise3(in.place * 7.7);
      moss = smooth(.60, .86, up * .34 + patches * .62) * .8;
    } else if (in.flags & 1) { // logs and stones in the forest: cushions with bare wood between them
      color *= .80;
      float patches = .50 * noise3(in.place * 2.2) + .50 * noise3(in.place * 6.1);
      moss = log ? smooth(.50, .82, up * .42 + patches * .62) * .95 : smooth(.35, .72, up * .62 + patches * .62 - .10);
    } else if (in.flags & 4) { // driftwood, bleached by sun and salt
      float gray = brightness(color);
      float3 bleached = mix(float3(.17, .155, .135), float3(.40, .375, .335), saturate(pow(gray * 3.2, .7))) *
                        (.82 + .35 * noise3(in.place * float3(2., 2., 2.)));
      color = mix(bleached, color * .9, .18 + .25 * smooth(.6, .9, noise3(in.place * .8)));
      roughness = .86;
      float buried = smooth(.35, .0, in.place.z - 1.2);
      color *= mix(1., .6, buried);
    } else if (in.flags & 8) { // rocks on the beach: wet and green low down, barnacles above that
      color = mix(color, brightness(color) * float3(.92, .96, 1.), .55) * .62;
      float tidal = smooth(1.05, .35, in.place.z + .5 * (noise3(in.place * 1.7) - .5));
      color *= mix(1., .45, tidal);
      roughness = mix(roughness, .30, tidal);
      color = mix(color, float3(.06, .085, .02) * (.5 + noise3(in.place * 11.)),
                  tidal * smooth(.4, .65, noise3(in.place * 2.6)) * .75 * saturate(up + .4));
      color = mix(color, float3(.40, .38, .33) * (.5 + .7 * noise3(in.place * 60.)),
                  smooth(.55, .7, noise3(in.place * 3.3 + 4.)) * tidal * .4);
      moss = smooth(.5, .85, up + .3 * (noise3(in.place) - .5)) * smooth(4.5, 7., in.place.z);
    }
  }

  // then the moss, thickest in the hollows of what is under it
  if (moss > .01) {
    MossLayer cushion = fromThreeSides(mossMap, mossBumps, in.place, smoothNormal, .40);
    bool isTrunk = material < 3 && !(in.flags & 12);
    float variation = noise3(in.place * 3.1) * .6 + noise3(in.place * 9.) * .4;
    float cover =
        isTrunk
            ? saturate((moss * 1.30 - (1 - cushion.height) * .75 - height * .40 + .35 * (variation - .5)) * 2.1) * .92
            : saturate((moss * 1.5 - (1 - cushion.height) * .55 - height * .18) * 3.);
    color = mix(color,
                mossColor(in.place, cushion.color) * (isTrunk ? float3(.66, .62, .55) * (.55 + .9 * variation)
                                                      : log   ? float3(.74, .74, .50) * (.45 + 1.0 * variation)
                                                              : float3(.95, .92, .9) * (.65 + .7 * variation)),
                cover);
    if (log) {
      color *= 1. - .45 * cover * (1. - cover) * 4. * .5;
    }
    normal = normalize(mix(normal, normalize(mix(smoothNormal, cushion.normal, .9)), log ? cover * .70 : cover));
    roughness = mix(roughness, .82, cover);
    shade = mix(shade, min(1., .45 + .65 * cushion.height), cover * .8);
  }
  Surface out;
  out.albedo = float4(color, shade);
  out.normals = packSurface(normal, clamp(roughness, .05, 1.), moss > .5 ? 1 : 0, moss > .5 ? .25 : .0);
  out.motion = motion(in.screenNow, in.screenBefore, frame);
  return out;
}

fragment void depthOnly() {
}

// ---- the ground
// The ground is drawn as a chessboard of square tiles, small ones near you and larger ones far away.
struct GroundTile {
  float2 corner;
  float side;
  float level; // how often it was halved
};

struct LandVertex {
  float4 position [[position]];
  float3 place;
  float3 screenNow, screenBefore;
};

// the eight kinds of ground: forest floor, moss, path, mud, dry sand, damp sand, gravel, rock
constant float layerSize[8] = {1.35, .40, 2.0, 1.7, 1.9, 2.2, 1.5, 2.4}; // metres that one copy of its picture covers
constant float layerDepth[8] = {.020, .022, .016, .012, .006, .012, .045, .06}; // how high its bumps are, in metres

// a corner of a tile. Towards its far side every second corner slides onto its neighbour, so tiles of different
// size
// meet without a gap or a jump
inline float3 tileCorner(uint corner, GroundTile tile, float2 eye) {
  float2 step = float2(corner % 21, corner / 21);
  float spacing = tile.side / 20;
  float2 point = tile.corner + step * spacing;
  float range = 2.6 * tile.side * 2;
  float merge = saturate((distance(point, eye) - .8 * range) / (.2 * range));
  point -= fract(step * .5) * 2 * spacing * merge;
  return float3(point, spacing);
}

// pebbles, needles and moss cushions really stand up from the ground
inline float groundRelief(float2 point, texture2d<float> mix0, texture2d<float> mix1,
                          texture2d_array<float> layerHeights, float lod, texture2d<float> footprints,
                          constant Frame &frame) {
  float2 uv = (point + 256.) / 512.;
  float4 first = mix0.sample(clampLinear, uv, level(0));
  float4 second = mix1.sample(clampLinear, uv, level(0));
  float height = 0;
  for (int kind = 0; kind < 8; kind++) {
    float share = kind < 4 ? first[kind] : second[kind - 4];
    if (share > .03) {
      height += share *
                (layerHeights.sample(repeatLinear, point * float2(1, -1) / layerSize[kind], kind, level(lod)).a - .62) *
                layerDepth[kind];
    }
  }
  return height;
}

// how deep the toys' prints are here
inline float footprint(texture2d<float> footprints, float2 point, constant Frame &frame) {
  float2 fromToy = abs(point - frame.focus.xy);
  float dist = max(fromToy.x, fromToy.y);
  if (dist > 9.6) {
    return 0;
  }
  return footprints.sample(repeatLinear, point / 20.48, level(0)).r * smooth(9.6, 8.5, dist);
}

vertex LandVertex landVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                             constant GroundTile *tiles [[buffer(0)]], constant Frame &frame [[buffer(4)]],
                             texture2d<float> heights [[texture(0)]], texture2d<float> mix0 [[texture(1)]],
                             texture2d<float> mix1 [[texture(2)]], texture2d_array<float> layerHeights [[texture(3)]],
                             texture2d<float> footprints [[texture(4)]]) {
  float3 point = tileCorner(corner, tiles[number], frame.eye.xy);
  LandVertex out;
  float height = landHeight(heights, point.xy);
  float dist = distance(point.xy, frame.eye.xy);
  if (dist < 16) {
    height +=
        (groundRelief(point.xy, mix0, mix1, layerHeights, log2(max(point.z * 1024 / 1.5, 1.)), footprints, frame) -
         footprint(footprints, point.xy, frame)) *
        smooth(16., 9., dist);
  }
  out.place = float3(point.xy, height);
  out.position = frame.viewProj * float4(out.place, 1);
  out.screenNow = (frame.viewProjSteady * float4(out.place, 1)).xyw;
  out.screenBefore = (frame.prevViewProj * float4(out.place, 1)).xyw;
  return out;
}

struct LandShadowVertex {
  float4 position [[position]];
};

vertex LandShadowVertex landShadowVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                                         constant GroundTile *tiles [[buffer(0)]], constant Frame &frame [[buffer(4)]],
                                         constant uint &map [[buffer(6)]], texture2d<float> heights [[texture(0)]]) {
  float3 point = tileCorner(corner, tiles[number], frame.eye.xy);
  float4 out = frame.shadowMatrix[map] * float4(point.xy, landHeight(heights, point.xy) - .012 - .02 * float(map), 1);
  out.z = max(out.z, .0001);
  LandShadowVertex result;
  result.position = out;
  return result;
}

struct GroundLayer {
  float3 color;
  float2 slope;
  float height, roughness, shade;
};

// One kind of ground at a point: two copies of its picture, one turned, mixed so that no repetition shows.
inline GroundLayer groundLayer(int kind, float2 point, texture2d_array<float> colors, texture2d_array<float> bumps,
                               texture2d_array<float> roughness, float mixing) {
  GroundLayer out;
  float2 uv = point * float2(1, -1) / layerSize[kind];
  const float2x2 turn = float2x2(float2(.7986, .6018), float2(-.6018, .7986));
  float2 uvTurned = (turn * point) * float2(1, -1) / (layerSize[kind] * 1.17) + .37;
  float4 first = colors.sample(repeatSharp, uv, kind);
  float4 second = colors.sample(repeatSharp, uvTurned, kind);
  float share = saturate((mixing - .5) * 5. + .5 + (second.a - first.a) * .8);
  float4 texel = mix(first, second, share);
  float2 slopeA = bumps.sample(repeatSharp, uv, kind).ra * 2 - 1;
  float2 slopeB = bumps.sample(repeatSharp, uvTurned, kind).ra * 2 - 1;
  slopeB = float2(turn[0].x * slopeB.x + turn[0].y * slopeB.y, turn[1].x * slopeB.x + turn[1].y * slopeB.y);
  out.color = texel.rgb;
  out.height = texel.a;
  out.slope = mix(slopeA, slopeB, share);
  float2 roughAndShade =
      mix(roughness.sample(repeatSharp, uv, kind).rg, roughness.sample(repeatSharp, uvTurned, kind).rg, share);
  out.roughness = roughAndShade.x;
  out.shade = roughAndShade.y;
  return out;
}

fragment Surface landFragment(LandVertex in [[stage_in]], constant Frame &frame [[buffer(4)]],
                              constant float *shoreline [[buffer(5)]], texture2d<float> heights [[texture(0)]],
                              texture2d<float> mix0 [[texture(1)]], texture2d<float> mix1 [[texture(2)]],
                              texture2d_array<float> colors [[texture(3)]], texture2d_array<float> bumps [[texture(4)]],
                              texture2d_array<float> roughness [[texture(5)]],
                              texture2d<float> footprints [[texture(6)]]) {
  float2 point = in.place.xy;
  float dist = length(frame.eye.xyz - in.place);

  // which kinds of ground meet here, with a wobbly border
  float2 wobbly = point + (float2(noise2(point * 2.3), noise2(point * 2.3 + 9.)) - .5) * .34 +
                  (float2(noise2(point * 9.), noise2(point * 9. + 5.)) - .5) * .10;
  float2 uv = (wobbly + 256.) / 512.;
  float4 first = mix0.sample(clampLinear, uv);
  float4 second = mix1.sample(clampLinear, uv);
  float weights[8] = {first.x, first.y, first.z, first.w, second.x, second.y, second.z, second.w};
  float patches = noise2(point * .83);
  float wide = noise2(point * .21 + 4.);
  float fine = noise2(point * 3.7);
  weights[1] *= .45 + 1.1 * fine;
  weights[0] *= 1.25 - .5 * fine;

  // keep the three strongest
  int kinds[3] = {0, 0, 0};
  float shares[3] = {0, 0, 0};
  for (int kind = 0; kind < 8; kind++) {
    float share = weights[kind];
    if (share > shares[0]) {
      shares[2] = shares[1];
      kinds[2] = kinds[1];
      shares[1] = shares[0];
      kinds[1] = kinds[0];
      shares[0] = share;
      kinds[0] = kind;
    } else if (share > shares[1]) {
      shares[2] = shares[1];
      kinds[2] = kinds[1];
      shares[1] = share;
      kinds[1] = kind;
    } else if (share > shares[2]) {
      shares[2] = share;
      kinds[2] = kind;
    }
  }
  float3 smoothNormal = landNormal(heights, point, max(.12, dist * .01));

  // steep banks get their picture from the side, or it would be stretched
  float steep = smooth(.74, .56, smoothNormal.z);
  GroundLayer layers[3];
  float heights3[3];
  float highest = 0;
  for (int slot = 0; slot < 3; slot++) {
    if (shares[slot] < .02 && slot > 0) {
      heights3[slot] = -9;
      continue;
    }
    layers[slot] = groundLayer(kinds[slot], point, colors, bumps, roughness,
                               noise2(point / layerSize[kinds[slot]] * .9 + float(kinds[slot]) * 7.));
    if (steep > 0) {
      float3 facing = abs(smoothNormal);
      float side = smooth(.42, .58, facing.x / (facing.x + facing.y + 1e-4));
      GroundLayer alongX = {0, 0, 0, 0, 0}, alongY = alongX;
      if (side < 1) {
        alongX = groundLayer(kinds[slot], float2(point.x, in.place.z), colors, bumps, roughness, .5);
      }
      if (side > 0) {
        alongY = groundLayer(kinds[slot], float2(point.y + 31., in.place.z), colors, bumps, roughness, .5);
      }
      layers[slot].color = mix(layers[slot].color, mix(alongX.color, alongY.color, side), steep);
      layers[slot].height = mix(layers[slot].height, mix(alongX.height, alongY.height, side), steep);
      layers[slot].roughness = mix(layers[slot].roughness, mix(alongX.roughness, alongY.roughness, side), steep);
      layers[slot].shade = mix(layers[slot].shade, mix(alongX.shade, alongY.shade, side), steep);
      layers[slot].slope = mix(layers[slot].slope, float2(alongX.slope.x * (1 - side), alongY.slope.x * side), steep);
    }
    int kind = kinds[slot];
    if (kind == 0) {
      layers[slot].color = mix(layers[slot].color, layers[slot].color * float3(.70, .66, .62), patches * .8) * .62;
    } else if (kind == 1) {
      layers[slot].color = mossColor(in.place, layers[slot].color);
      layers[slot].roughness = .85;
      layers[slot].shade *= .55 + .6 * layers[slot].height;
    } else if (kind == 2) {
      layers[slot].color =
          mix(layers[slot].color * float3(.62, .55, .48), layers[slot].color * float3(.80, .62, .46), patches) * .75;
    } else if (kind == 3) {
      layers[slot].color *= .75;
      layers[slot].roughness = mix(.25, .7, layers[slot].height);
    } else if (kind == 4) {
      layers[slot].color = mix(layers[slot].color, brightness(layers[slot].color) * float3(1.06, 1., .90), .65) * 1.12;
    } else if (kind == 5) {
      layers[slot].color = mix(layers[slot].color, brightness(layers[slot].color) * float3(1., .99, .95), .6) * 1.05;
    } else if (kind == 6) {
      layers[slot].color = mix(layers[slot].color, brightness(layers[slot].color) * float3(1., 1.02, 1.03), .5) * .55;
    } else {
      layers[slot].color *= float3(.72, .70, .68);
    }
    heights3[slot] = layers[slot].height * .42 + shares[slot];
    highest = max(highest, heights3[slot]);
  }

  // where kinds meet, what stands higher wins: moss between pebbles, needles in the hollows
  float3 color = 0;
  float2 slope = 0;
  float rough = 0;
  float shade = 0;
  float total = 0;
  float height = 0;
  float mossy = 0;
  float sandy = 0;
  for (int slot = 0; slot < 3; slot++) {
    if (heights3[slot] < -1) {
      continue;
    }
    float share = max(0., heights3[slot] - highest + .16);
    total += share;
    color += layers[slot].color * share;
    slope += layers[slot].slope * share * (kinds[slot] == 4 ? 1.5 : kinds[slot] == 1 ? .9 : 1.15);
    rough += layers[slot].roughness * share;
    shade += layers[slot].shade * share;
    height += layers[slot].height * share;
    if (kinds[slot] == 1) {
      mossy += share;
    }
    if (kinds[slot] == 4 || kinds[slot] == 5) {
      sandy += share;
    }
  }
  color /= total;
  slope /= total;
  rough /= total;
  shade /= total;
  height /= total;
  mossy /= total;
  sandy /= total;
  color *= .80 + .42 * wide;

  // prints of paws
  float pixelSize = .022;
  float closeUp = smooth(12., 5., dist);
  if (closeUp > 0) {
    float depth = footprint(footprints, point, frame);
    float2 slopes = float2(footprint(footprints, point + float2(pixelSize, 0), frame) -
                               footprint(footprints, point - float2(pixelSize, 0), frame),
                           footprint(footprints, point + float2(0, pixelSize), frame) -
                               footprint(footprints, point - float2(0, pixelSize), frame)) /
                    (2 * pixelSize);
    slope += clamp(slopes, -1.2, 1.2) * closeUp * .8;
    color *= 1 - min(depth * 7., .22) * closeUp;
  }

  // glittering grains of sand
  if (sandy > .1 && dist < 5) {
    float grain = noise2(point * 900.);
    float grain2 = noise2(point * 430. + 3.);
    slope += (float2(grain, grain2) - .5) * .5 * sandy * smooth(5., 1., dist);
    color *= 1 + (grain - .5) * .35 * sandy * smooth(4., 1., dist);
  }
  float3 normal = normalize(smoothNormal + float3(slope, 0));

  // the wet sand of the beach: dark, and a mirror where a wave has just run over it
  float group = mossy > .5 ? 1 : 0;
  float extra = mossy > .5 ? .3 : 0;
  float inland = point.x - shoreX(shoreline, point.y);
  float aboveWater = in.place.z - .42 - .35 * (noise2(point * .13) - .5) - .14 * (noise2(point * .7) - .5);
  float wet = smooth(.42, -.04, aboveWater) * (1 - smooth(35., 45., inland));
  if (wet > 0) {
    float justWashed = 0;
    if (inland < 16) {
      for (int ago = 0; ago < 4; ago++) {
        justWashed = max(justWashed, smooth(-.4, .5, swash(point.y, frame.time.x - float(ago) * 1.1) - inland) *
                                         (1 - .27 * float(ago)));
      }
    }
    float smooth_ = smooth(.62, .38, layeredNoise(point * .34 + 2.) + .10 * noise2(point * 2.2) + .06 * (height - .5));
    float pool = smooth(.52, .40, layeredNoise(point * float2(.23, .11) + 7.) + .05 * (height - .5)) *
                 smooth(.62, .1, in.place.z) * smooth(-.05, .12, in.place.z);
    float film = max(justWashed * .92, pool) * smooth(-.9, .1, inland);
    smooth_ *= smooth(-1.4, 0., inland);
    color *= mix(1., .44, wet);
    color = mix(color, color * float3(.92, .98, 1.04), wet);
    rough = mix(rough, mix(.46, .27, smooth_), wet);
    rough = mix(rough, .035, film);
    normal = normalize(mix(normal, normalize(mix(smoothNormal, float3(0, 0, 1), pool) + float3(slope * .05, 0)),
                           max(film, wet * .45 * smooth_)));
    group = 2;
    extra = film * .95;
    shade = mix(shade, 1., film);
    if (inland < -.2) {
      rough = mix(rough, .97, smooth(-.2, -1.1, inland));
    }
  }

  // wet banks of the creek
  float2 creek = mix1.sample(clampLinear, (point + 256.) / 512.).zz;
  if (creek.x > .02 && group < 2) {
    float soaked = smooth(.05, .6, creek.x);
    rough = mix(rough, .28, soaked);
    color *= 1 - .35 * soaked;
  }
  Surface out;
  out.albedo = float4(color, saturate(shade));
  out.normals = packSurface(normal, clamp(rough, .03, 1.), group, extra);
  out.motion = motion(in.screenNow, in.screenBefore, frame);
  return out;
}
