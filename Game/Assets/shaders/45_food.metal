// Wild food: modelled plants and pieces that are really bitten into, and the scent that leads to them.

// One corner of a model in food.verts.
struct FoodCorner {
  packed_float3 place, normal;
  packed_float2 uv;
  uchar4 color;    // w: shade in creases
  uchar4 material; // which material, roughness, how much light shines through, which berry of a cluster
};

// One plant or piece in the world, as Food.swift hands it over.
struct FoodPiece {
  float4 now[3], before[3]; // where it is, and was one frame ago (rows of a matrix)
  float4 state;             // which kind, how many bites, berries gone, close by
  float4 flesh;             // colour inside, size of a bite
  float4 juice;
  float4 bites[12]; // middle and radius of every bite, on the piece itself
};

// What goes from the corners to the pixels.
struct FoodVertex {
  float4 position [[position]];
  float3 place; // in the world
  float3 local; // on the piece itself
  float3 normal;
  float3 eyeLocal; // your eye, as the piece sees it
  float2 uv;
  float3 color;
  float shade;
  float4 material [[flat]];
  float3 screenNow, screenBefore; // for the movement of this spot on the screen
  uint number [[flat]];
};

inline float3 placeIn(const device float4 *rows, float3 point) {
  float4 point4 = float4(point, 1);
  return float3(dot(rows[0], point4), dot(rows[1], point4), dot(rows[2], point4));
}

vertex FoodVertex foodVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                             const device FoodCorner *corners [[buffer(0)]],
                             const device FoodPiece *pieces [[buffer(1)]], constant Frame &frame [[buffer(4)]]) {
  const device FoodCorner &in = corners[corner];
  const device FoodPiece &piece = pieces[number];
  FoodVertex out;
  float3 point = float3(in.place);
  out.local = point;
  out.place = placeIn(piece.now, point);
  out.number = number;
  float3 axisX = float3(piece.now[0].x, piece.now[1].x, piece.now[2].x);
  float3 axisY = float3(piece.now[0].y, piece.now[1].y, piece.now[2].y);
  float3 axisZ = float3(piece.now[0].z, piece.now[1].z, piece.now[2].z);
  float3x3 normalMatrix = float3x3(cross(axisY, axisZ), cross(axisZ, axisX), cross(axisX, axisY));
  out.normal = normalize(normalMatrix * float3(in.normal));
  float3 origin = float3(piece.now[0].w, piece.now[1].w, piece.now[2].w);
  float3 toEye = frame.eye.xyz - origin;
  float volume = dot(axisX, normalMatrix[0]);
  out.eyeLocal = float3(dot(normalMatrix[0], toEye), dot(normalMatrix[1], toEye), dot(normalMatrix[2], toEye)) /
                 max(abs(volume), 1e-12) * sign(volume);
  out.uv = float2(in.uv);
  float3 color = float3(in.color.xyz) / 255.;

  // stored for the screen (sRGB); light needs it in plain amounts
  out.color = color * (color * (color * .305306011 + .682171111) + .012522878);
  out.shade = in.color.w / 255.;
  out.material = float4(in.material);
  out.position = frame.viewProj * float4(out.place, 1);
  out.screenNow = (frame.viewProjSteady * float4(out.place, 1)).xyw;
  out.screenBefore = (frame.prevViewProj * float4(placeIn(piece.before, point), 1)).xyw;
  return out;
}

struct FoodShadow {
  float4 position [[position]];
};

vertex FoodShadow foodShadowVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                                   const device FoodCorner *corners [[buffer(0)]],
                                   const device FoodPiece *pieces [[buffer(1)]], constant Frame &frame [[buffer(4)]],
                                   constant uint &map [[buffer(6)]]) {
  FoodShadow out;
  out.position = frame.shadowMatrix[map] * float4(placeIn(pieces[number].now, float3(corners[corner].place)), 1);
  out.position.z = max(out.position.z, .0001);
  return out;
}

fragment Surface foodFragment(FoodVertex in [[stage_in]], bool front [[front_facing]],
                              constant Frame &frame [[buffer(4)]], const device FoodPiece *pieces [[buffer(1)]]) {
  const device FoodPiece &piece = pieces[in.number];
  uint material = uint(in.material.x + .5);
  float berry = in.material.w;

  // berries of a cluster disappear one after the other
  if (berry > .5 && berry <= piece.state.z + .5) {
    discard_fragment();
  }
  float3 toEye = normalize(frame.eye.xyz - in.place);
  float3 normal = normalize(in.normal);
  float3 local = in.local;
  float3 color = in.color;
  float roughness = in.material.y / 255.;
  float glow = in.material.z / 255.;
  float shade = in.shade;
  int biteCount = int(piece.state.y);
  bool isThin = material == 2 || material == 4;
  float ragged = (noise3(local * 520.) - .5) * .0030 + (noise3(local * 1300.) - .5) * .0012;
  float edge = 9;

  // cut away everything inside a bite, with a slightly ragged edge
  for (int bite = 0; bite < biteCount; bite++) {
    float depth = distance(local, piece.bites[bite].xyz) - piece.bites[bite].w - ragged;
    if (depth < 0) {
      discard_fragment();
    }
    edge = min(edge, depth);
  }
  float closeUp = smooth(3.5, 1.2, length(frame.eye.xyz - in.place));

  // looking in through a bite: the cut face is where your line of sight leaves the last bite
  if (biteCount > 0 && !front && !isThin && material != 3) {
    float3 ray = local - in.eyeLocal;
    float far = length(ray);
    ray /= far;
    float cutAt = -1;
    float3 cutNormal = -ray;
    for (int bite = 0; bite < biteCount; bite++) {
      float3 fromBite = in.eyeLocal - piece.bites[bite].xyz;
      float radius = piece.bites[bite].w;
      float along = dot(fromBite, ray);
      float inside = along * along - dot(fromBite, fromBite) + radius * radius;
      if (inside <= 0) {
        continue;
      }
      float exit = -along + sqrt(inside);
      if (exit > far) {
        continue;
      }
      float3 point = in.eyeLocal + ray * exit;
      bool insideOther = false;
      for (int other = 0; other < biteCount; other++) {
        if (other != bite && distance(point, piece.bites[other].xyz) < piece.bites[other].w - .0002) {
          insideOther = true;
        }
      }
      if (!insideOther && exit > cutAt) {
        cutAt = exit;
        cutNormal = normalize(piece.bites[bite].xyz - point);
      }
    }
    float3 point = cutAt > 0 ? in.eyeLocal + ray * cutAt : local;
    float grain = noise3(point * 700.);
    float fibres = noise3(point * float3(1700., 1700., 500.));
    color = pow(piece.flesh.rgb, float3(2.2)) * (.80 + .28 * grain + .16 * fibres);
    roughness = .62;
    glow = .40;
    if (material == 6) {
      float fromMiddle = length(point.xy);
      color = mix(pow(float3(1., .86, .80), float3(2.2)), color, smooth(.002, .0075, fromMiddle));
      color *= .9 + .3 * smooth(.4, .7, noise3(float3(atan2(point.y, point.x) * 7., point.z * 120., 1.)));
      roughness = .24;
      glow = .6;
    } else if (material == 5 || material == 1) {
      roughness = .22;
      glow = .7;
    }
    float3 axisX = float3(piece.now[0].x, piece.now[1].x, piece.now[2].x);
    float3 axisY = float3(piece.now[0].y, piece.now[1].y, piece.now[2].y);
    float3 axisZ = float3(piece.now[0].z, piece.now[1].z, piece.now[2].z);
    cutNormal += (float3(noise3(point * 900.), noise3(point * 900. + 7.), noise3(point * 900. + 13.)) - .5) * .8;
    normal = normalize(axisX * cutNormal.x + axisY * cutNormal.y + axisZ * cutNormal.z);
    if (dot(normal, toEye) < .05) {
      normal = normalize(normal + toEye * (.1 - dot(normal, toEye)));
    }
    shade = .85;
    Surface surface;
    surface.albedo = float4(color * .82, shade);
    surface.normals = packSurface(normal, roughness, 1, glow);
    surface.motion = motion(in.screenNow, in.screenBefore, frame);
    return surface;
  }
  if (!front) {
    normal = -normal;
  }
  float2 uv = in.uv;
  if (material == 0) { // mushroom
    float fibres = noise3(local * float3(900., 900., 300.));
    float grain = noise3(local * 2300.);
    color *= .88 + .16 * fibres + .12 * grain;
    normal = normalize(normal + (float3(fibres, grain, noise3(local * 1700. + 5.)) - .5) * .16 * closeUp);
    roughness = clamp(roughness + .18 * (fibres - .5), .2, .9);
  } else if (material == 2) { // leaves, with veins
    float fromRib = abs(uv.y);
    float slant = uv.x * 8.5 - fromRib * 2.3;
    float stripe = abs(fract(slant) - .5) * 2.;
    float vein = smooth(.80, .98, stripe) * smooth(1., .7, fromRib) + smooth(.09, .0, fromRib);
    color *= .80 + .34 * noise3(local * 420.);
    color = mix(color, color * float3(1.35, 1.28, 1.2) + .012, vein * .55 * closeUp);
    color *= front ? 1. : float3(1.12, 1.10, 1.25);
    float3 across = normalize(cross(normal, float3(.3, .8, .5)));
    normal = normalize(normal + across * (stripe - .5) * .22 * closeUp * smooth(1., .6, fromRib));
    roughness = front ? roughness : .7;
  } else if (material == 3) { // stalks
    color *= .75 + .45 * noise3(local * float3(1200., 1200., 260.));
  } else if (material == 4) { // sea lettuce
    float blotches = noise3(local * 260.);
    float grain = noise3(local * 900.);
    color *= .72 + .40 * blotches + .18 * grain;
    normal = normalize(normal + (float3(grain, noise3(local * 900. + 3.), blotches) - .5) * .30 * closeUp);
  } else if (material == 5) { // sea beans
    float grain = noise3(local * 1500.);
    color *= .84 + .30 * grain;
  } else if (material == 1) { // berries: deep in the middle, glowing at the edge
    float rim = 1 - abs(dot(normal, toEye));
    color *= mix(.62, 1.15, smooth(.15, .95, rim));
  } else if (material == 6) { // strawberries: little seeds, each in its own dimple
    float row = uv.y * 13. + .2;
    float rowNumber = floor(row);
    float rowWidth = sin(PI * pow(clamp(uv.y, .02, .98), .6));
    float perRow = max(3., floor(21. * rowWidth));
    float position = fract(uv.x) * perRow + .5 * fmod(rowNumber, 2.);
    float chance = randomAt2(int2(int(rowNumber), int(floor(position))));
    float2 fromSeed = float2((fract(position) - .5 + .16 * (chance - .5)) * rowWidth * 2. * 1.2, (fract(row) - .5));
    float dist = length(fromSeed * float2(2.4, 1.25));
    float seed = smooth(.30, .20, dist);
    float dimple = smooth(.72, .25, dist);
    color *= .84 + .26 * noise3(local * 600.);
    color = mix(color, color * .55, dimple * .8 * closeUp);
    color =
        mix(color, float3(.72, .40, .07) * (.7 + .5 * chance), seed * mix(.5, 1., closeUp) * smooth(.03, .09, uv.y));
    float3 across = normalize(cross(normal, float3(0, 0, 1)));
    float3 down = cross(across, normal);
    normal = normalize(normal + (across * fromSeed.x * 1.3 - down * fromSeed.y * 1.3) * (dimple - seed) * closeUp);
    roughness = mix(roughness, .42, seed);
  } else if (material == 7) { // earth and moss at the foot
    float grain = noise3(local * 1300.);
    color *= .70 + .55 * grain;
  }
  if (edge < .0022 && material != 3) {
    color = mix(pow(piece.flesh.rgb, float3(2.2)), color, smooth(.0, .0022, edge) * .7);
  }
  if (isThin && dot(normal, toEye) < 0) {
    normal = normalize(normal - toEye * dot(normal, toEye) * 1.02);
  }
  Surface surface;
  surface.albedo = float4(color * .82, shade);
  surface.normals = packSurface(normal, clamp(roughness, .08, 1.), material == 7 ? 0 : 1, material == 7 ? 0. : glow);
  surface.motion = motion(in.screenNow, in.screenBefore, frame);
  return surface;
}

// ---- the scent: four thin ribbons that curl along the way there, brighter where a breath of it passes
struct ScentSettings {
  float4 color;   // w: strength
  float4 numbers; // points on the path, its length, seconds since it appeared, time
};

struct ScentVertex {
  float4 position [[position]];
  float2 uv; // metres along the path, -1 to 1 across
  float strength;
  float3 light, place;
};

// a point on the path, `x` from 0 to 1, as a smooth curve through its points
inline float3 pathAt(constant float4 *path, float count, float x, thread float &metres) {
  float position = clamp(x, 0., 1.) * (count - 1.001);
  int index = int(position);
  float part = position - index;
  float4 before = path[max(index - 1, 0)];
  float4 from = path[index];
  float4 to = path[min(index + 1, int(count) - 1)];
  float4 after = path[min(index + 2, int(count) - 1)];
  float4 point =
      from +
      .5 * part *
          (to - before + part * (2 * before - 5 * from + 4 * to - after + part * (3 * (from - to) + after - before)));
  metres = point.w;
  return point.xyz;
}

vertex ScentVertex scentVertex(uint corner [[vertex_id]], uint ribbon [[instance_id]],
                               constant float4 *path [[buffer(0)]], constant LightAround &around [[buffer(1)]],
                               constant ScentSettings &settings [[buffer(2)]], constant Frame &frame [[buffer(4)]]) {
  uint segment = corner / 6;
  uint which = corner % 6;
  float along = which == 1 || which == 2 || which == 4 ? 1. : 0.;
  float side = which == 2 || which == 4 || which == 5 ? 1. : -1.;
  float x = (float(segment) + along) / 159.;
  float count = settings.numbers.x;
  float time = settings.numbers.w;
  float metres;
  float unused;
  float3 point = pathAt(path, count, x, metres);
  float3 next = pathAt(path, count, min(x + .004, 1.), unused);
  float3 previous = pathAt(path, count, max(x - .004, 0.), unused);
  float3 direction = normalize(next - previous + 1e-6);
  float3 right = normalize(cross(direction, float3(0, 0, 1)) + 1e-5);
  float3 up = cross(right, direction);
  float phase = float(ribbon) * 1.5708;
  float len = settings.numbers.y;
  float angle = metres * 2.6 + phase - time * 1.5 + .8 * sin(metres * .9 + phase * 2.);
  float curl =
      (.022 + .045 * smooth(.1, 1.2, metres) * (.6 + .4 * sin(metres * 1.7 + phase))) * smooth(len, len - .5, metres) +
      .012;
  point += right * cos(angle) * curl + up * sin(angle) * curl * .8 + wind(point, time, .5, phase * .16, .05);
  float3 toEye = frame.eye.xyz - point;
  float dist = length(toEye);
  float3 sideways = normalize(cross(direction + (right * -sin(angle) + up * cos(angle) * .8) * curl * 2.6, toEye));
  float width = max((ribbon == 0 ? .026 : .014) * (.55 + .75 * noise2(float2(metres * 2.3 - time * .8, phase * 3.))),
                    dist * .0020);
  point += sideways * side * width;
  ScentVertex out;
  out.uv = float2(metres, side);
  out.place = point;
  out.position = frame.viewProj * float4(point, 1);
  float head = settings.numbers.z * 4.2 - metres;
  float breath = .42 + .58 * pow(.5 + .5 * sin(metres * 2.3 - time * 5.2 + phase * .4), 3.);
  out.strength = settings.color.w * smooth(0., .7, head) * smooth(0., .25, metres) * smooth(len, len - .35, metres) *
                 breath * (ribbon == 0 ? .60 : .95) * smooth(.25, .7, dist);
  float3 skyLight = float3(around.red.x, around.green.x, around.blue.x) / PI;
  out.light = (skyLight * 2.2 + frame.sunColor.rgb * .022) * (1 + 1.1 * breath);
  return out;
}

fragment float4 scentFragment(ScentVertex in [[stage_in]], constant Frame &frame [[buffer(4)]],
                              constant ScentSettings &settings [[buffer(2)]],
                              texture3d<float> mistVolume [[texture(5)]], texture2d<float> skyMap [[texture(6)]]) {
  float soft = 1 - in.uv.y * in.uv.y;
  float wisps = .65 + .7 * noise2(float2(in.uv.x * 7. - settings.numbers.w * 2., in.uv.y * 1.5 + 3.));
  float strength = in.strength * soft * soft * wisps;
  if (strength < .004) {
    discard_fragment();
  }
  float3 color = mix(pow(settings.color.rgb, float3(1.25)), float3(1., .93, .80), .16 + .42 * soft * soft);
  return float4(
      throughMist(mistVolume, skyMap, frame, in.position.xy * frame.resolution.zw, in.place, color * in.light),
      min(strength, .95));
}
