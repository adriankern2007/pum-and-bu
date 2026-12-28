// Draws the water: the sea, the creek, rings and wakes round the toys, and spray.
//
// Water is drawn after everything else has been lit. It reads the finished picture behind it (`behind`) to show the
// bottom through the surface, bent and tinted, then adds what it mirrors and the foam on top.

struct WaterVertex {
  float4 position [[position]];
  float3 place;
  float3 screenNow, screenBefore; // for the movement of this spot on the screen
  float inland;                   // metres from the waterline, negative out at sea
  float4 water;                   // fresh, old, speed, thin (see Surf in 05_sea.metal)
  float4 more;                    // fromCrest, drift, crestHeight
  float3 normal;
  float mesh [[flat]]; // 0 the fine sheet over the breakers, 1 the ground's own tiles, 2 out to the horizon
};

struct WaterPixel {
  float4 color [[color(0)]];
  float2 motion [[color(1)]];
};

// where a place lies in the patch of simulated water round the toys (moveWakes, below)
inline float2 wakePlace(constant Frame &frame, float2 point) {
  return (point - frame.misc.zw) / 12.8;
}

// the little waves the toys make: slope and height, and foam
inline float3 wakeSlope(texture2d<float> wakeMap, constant Frame &frame, float2 point, thread float &foam) {
  foam = 0;
  float2 uv = wakePlace(frame, point);
  float2 border = min(uv, 1 - uv);
  float inside = smooth(.0, .06, min(border.x, border.y));
  if (inside <= 0) {
    return 0;
  }
  const float step = 1.5 / 512;
  float4 here = wakeMap.sample(clampLinear, uv, level(0));
  float slopeX = wakeMap.sample(clampLinear, uv + float2(step, 0), level(0)).r -
                 wakeMap.sample(clampLinear, uv - float2(step, 0), level(0)).r;
  float slopeY = wakeMap.sample(clampLinear, uv + float2(0, step), level(0)).r -
                 wakeMap.sample(clampLinear, uv - float2(0, step), level(0)).r;
  foam = here.b * inside;
  return float3(clamp(float2(slopeX, slopeY) / (2 * step * 12.8), -.9, .9), here.r) * inside;
}

// the fine sheet over the breakers
vertex WaterVertex surfVertex(uint corner [[vertex_id]], const device SurfVertex *points [[buffer(0)]],
                              constant Frame &frame [[buffer(4)]]) {
  int column = int(corner) % surfColumns;
  int row = int(corner) / surfColumns;
  SurfVertex point = points[corner];
  float3 left = float3(points[row * surfColumns + max(column - 1, 0)].place);
  float3 right = float3(points[row * surfColumns + min(column + 1, surfColumns - 1)].place);
  int rowBefore = max(row - 1, 0);
  int rowAfter = min(row + 1, surfRows - 1);
  float3 seaward = float3(points[rowBefore * surfColumns + column].place);
  float3 landward = float3(points[rowAfter * surfColumns + column].place);
  float3 normal = cross(right - left, landward - seaward);
  float len = length(normal);
  normal = len > 1e-9 ? normal / len : float3(0, 0, 1);
  WaterVertex out;
  out.place = float3(point.place);
  out.position = frame.viewProj * float4(out.place, 1);
  out.screenNow = (frame.viewProjSteady * float4(out.place, 1)).xyw;
  out.screenBefore = (frame.prevViewProj * float4(out.place - float3(point.water.z * frame.time.z, 0, 0), 1)).xyw;
  out.inland = point.inland;
  out.water = point.water;
  out.more = point.more;
  out.normal = normal;
  out.mesh = 0;
  return out;
}

// the last few metres, where water thins out over the sand and ends in a small round edge
inline float waterSurface(float inland, float y, float edge, float ground, Surf water) {
  float film = edge - inland;
  float height = max(water.height, ground + .003 + .040 * smooth(0., 3., film) * smooth(10., -1., inland));
  return height + .010 * smooth(.0, .10, film) * smooth(.55, .12, film) * smooth(-1., .5, inland);
}

// the open sea and the water's edge, on the same tiles as the ground
vertex WaterVertex seaVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                             constant GroundTile *tiles [[buffer(0)]], constant Frame &frame [[buffer(4)]],
                             constant float *shoreline [[buffer(5)]], texture2d<float> heights [[texture(0)]],
                             texture2d<float> wakeMap [[texture(1)]]) {
  float3 point = tileCorner(corner, tiles[number], frame.eye.xy);
  WaterVertex out;
  float inland = point.x - shoreX(shoreline, point.y);
  float ground = landHeight(heights, point.xy);
  float onMap = step(max(abs(point.x), abs(point.y)), 255.);
  out.inland = inland;
  out.water = 0;
  out.more = float4(9, 0, 0, 0);
  out.normal = float3(0, 0, 1);
  out.mesh = 1;
  float height = 0;
  float speed = 0;
  if (onMap > 0 && inland > -3. && inland < 16.5) {
    float edge = swash(point.y, frame.time.x);
    Surf water = surf(-inland, point.y, frame.time.x);
    height = waterSurface(inland, point.y, edge, ground, water);
    const float step = .10;
    Surf nextX = surf(-inland - step, point.y, frame.time.x), nextY = surf(-inland, point.y + step, frame.time.x);
    float slopeX =
        waterSurface(inland + step, point.y, edge, landHeight(heights, point.xy + float2(step, 0)), nextX) - height;
    float slopeY =
        waterSurface(inland, point.y + step, edge, landHeight(heights, point.xy + float2(0, step)), nextY) - height;
    out.normal = normalize(float3(-slopeX / step, -slopeY / step, 1));
    float2 uv = wakePlace(frame, point.xy);
    if (all(uv > .01) && all(uv < .99)) {
      height = max(height + wakeMap.sample(clampLinear, uv, level(0)).r, ground + .002);
    }
    out.water = float4(water.fresh, water.old, water.speed, water.thin);
    out.more = float4(water.fromCrest, water.drift, water.crestHeight, 0);
    speed = water.speed;
  }
  out.place = float3(point.xy, height);
  out.position = frame.viewProj * float4(out.place, 1);
  out.screenNow = (frame.viewProjSteady * float4(out.place, 1)).xyw;
  out.screenBefore = (frame.prevViewProj * float4(out.place - float3(speed * frame.time.z, 0, 0), 1)).xyw;
  return out;
}

// three big flat pieces from the edge of the map to the horizon
vertex WaterVertex horizonVertex(uint corner [[vertex_id]], constant Frame &frame [[buffer(4)]]) {
  const float2 corners[6] = {float2(-1, -1), float2(1, -1), float2(1, 1), float2(-1, -1), float2(1, 1), float2(-1, 1)};
  uint piece = corner / 6;
  float2 across = (corners[corner % 6] * .5 + .5);
  float2 low, high;
  float mapEdge = 409.6;
  float horizonEdge = 9000;
  if (piece == 0) {
    low = float2(-horizonEdge, -horizonEdge);
    high = float2(-mapEdge, horizonEdge);
  } else if (piece == 1) {
    low = float2(-mapEdge, mapEdge);
    high = float2(-60, horizonEdge);
  } else {
    low = float2(-mapEdge, -horizonEdge);
    high = float2(-120, -mapEdge);
  }
  WaterVertex out;
  out.place = float3(mix(low, high, across), 0);
  out.position = frame.viewProj * float4(out.place, 1);
  out.screenNow = (frame.viewProjSteady * float4(out.place, 1)).xyw;
  out.screenBefore = (frame.prevViewProj * float4(out.place, 1)).xyw;
  out.inland = -400;
  out.water = 0;
  out.more = 0;
  out.normal = float3(0, 0, 1);
  out.mesh = 2;
  return out;
}

// what the surface mirrors: things in the picture, else the sky or the trees, and the sun
inline float3 waterReflection(float3 place, float3 normal, float3 toEye, float roughness, float sunHere,
                              constant Frame &frame, texture2d<float> skyMap, BouncedLight grid,
                              depth2d<float> depthMap, texture2d<float> lastPicture, float2 pixel, float openSky,
                              float blur = 0) {
  float facingEye = max(dot(normal, toEye), .03);
  float3 mirrored = reflect(-toEye, normal);
  mirrored.z = abs(mirrored.z) + .01;
  mirrored = normalize(mirrored);
  float hit = 0;
  float3 seen = traceReflection(place, mirrored, max(roughness * .3, blur), -1., depthMap, lastPicture, frame, hit);
  float3 light = skyColor(skyMap, frame, mirrored, 1. + roughness * 7.) * openSky +
                 bouncedLightFrom(grid, frame, place + float3(0, 0, .5), mirrored) * (1 - openSky);
  light = mix(light, seen, hit);
  float mirror = .02 + .98 * pow(1 - facingEye, 5.) * (1 - roughness * .6);
  float3 halfway = normalize(frame.sunDir.xyz + toEye);
  float alignment = max(dot(normal, halfway), 0.);
  float facingSun = max(dot(normal, frame.sunDir.xyz), 0.);
  float3 sunSpot = frame.sunColor.rgb * sunHere * facingSun *
                   min(highlightShape(alignment, max(roughness * roughness, .0016)) *
                           highlightShadowing(facingEye, max(facingSun, .02), max(roughness * roughness, .0016)),
                       60.) *
                   (.02 + .98 * pow(1 - max(dot(toEye, halfway), 0.), 5.));
  return light * mirror + sunSpot;
}

// foam: how much there is (0 to 1) decides how far the web closes over
inline float foamWeb(texture2d<float> foamMap, float2 point, float amount, float pixelSize, thread float &relief) {
  float2 uvLarge = point / 3.2;
  float2 uvSmall = (float2x2(.8, .6, -.6, .8) * point) / 1.35 + .31;
  float4 large = foamMap.sample(repeatSharp, uvLarge);
  float4 small = foamMap.sample(repeatSharp, uvSmall);
  float height = large.r * .60 + small.g * .27 + small.b * .13 + (large.a - .5) * .35;
  relief = height;
  float softness = .05 + pixelSize * 1.5;
  float threshold = mix(1., .04, pow(saturate(amount), .80));
  return smooth(threshold - softness, threshold + softness + .24, height) * smooth(.0, .10, amount);
}

fragment WaterPixel seaFragment(WaterVertex in [[stage_in]], constant Frame &frame [[buffer(4)]],
                                constant float *shoreline [[buffer(5)]], depth2d<float> depthMap [[texture(0)]],
                                texture2d<float> behind [[texture(1)]], texture2d<float> rippleMap [[texture(2)]],
                                texture2d<float> skyMap [[texture(3)]], texture3d<float> red [[texture(4)]],
                                texture3d<float> green [[texture(5)]], texture3d<float> blue [[texture(6)]],
                                texture3d<float> sunMap [[texture(7)]], texture3d<float> mistVolume [[texture(8)]],
                                texture2d<float> lastPicture [[texture(9)]],
                                depth2d_array<float> shadowMaps [[texture(10)]],
                                texture2d<float> heights [[texture(11)]], texture2d<float> foamMap [[texture(12)]],
                                texture2d<float> wakeMap [[texture(13)]]) {
  float2 point = in.place.xy;
  float inland = in.inland;
  float time = frame.time.x;
  bool outside = max(abs(point.x), abs(point.y)) > 255.5;
  float dist = length(frame.eye.xyz - in.place);

  // the fine sheet covers this part already
  if (in.mesh == 1) {
    if (!outside && inland < -1.4 && inland > -124.) {
      discard_fragment();
    }
    if (inland > 16) {
      discard_fragment();
    }
  }

  // how far up the sand the water has run, and whether it is still rising
  float edge = 9;
  float rise = 0;
  if (inland > -3. && !outside) {
    edge = swash(point.y, time);
    rise = smooth(-.05, .25, swash(point.y, time + .25) - edge);
  }
  float film = edge - inland;
  if (inland > -.5 && film < 0) {
    discard_fragment();
  }
  float fresh = saturate(in.water.x);
  float old = saturate(in.water.y);
  float thin = saturate(in.water.w);
  float shallow = smooth(-9., -1., inland);
  float pixelSize = dist * frame.lens.w * frame.resolution.w * 2.;

  // small ripples, choppier where waves have just broken
  float2 drifting = point - float2(in.more.y, 0);
  float mip = log2(max(dist * .02, 1.));
  float2 ripples =
      rippleMap.sample(repeatLinear, point / 7., level(mip)).xy * .75 +
      rippleMap.sample(repeatLinear, point / 23. + time * float2(.004, .002), level(max(mip - 2, 0.))).xy * .60 +
      rippleMap.sample(repeatLinear, drifting / 1.9 + time * float2(.05, .02), level(mip + 2)).xy * .55 *
          smooth(26., 3., dist) +
      rippleMap.sample(repeatLinear, drifting.yx / .83 - time * float2(.03, .06), level(mip + 3)).xy * .40 *
          smooth(9., 1.5, dist);
  ripples *= mix(1.05, .40, shallow) * mix(1., .45, smooth(0., 1.5, inland)) * mix(.35, 1., smooth(.15, 2., film));
  float wakeFoam;
  float3 wakeWaves = wakeSlope(wakeMap, frame, point, wakeFoam);
  float flatness = 1 / (1 + dist * .006);
  float3 toEye = normalize(frame.eye.xyz - in.place);
  float3 smoothNormal = normalize(in.normal);
  if (smoothNormal.z < 0 && dot(smoothNormal, toEye) < 0) {
    smoothNormal = -smoothNormal;
  }
  float3 normal = normalize(smoothNormal + float3(-(ripples * flatness + wakeWaves.xy * .9), 0));
  if (dot(normal, toEye) < .02) {
    normal = normalize(normal + toEye * (.04 - dot(normal, toEye)));
  }
  float2 uv = in.position.xy * frame.resolution.zw;
  float waterDist = 1 / in.position.w;
  float roughness = .07 + .16 * (1 - flatness) + .12 * fresh;
  BouncedLight grid = {red, green, blue, sunMap};
  float unused;
  float sunHere = sunReaching(shadowMaps, frame, in.place + float3(0, 0, .05), float3(0, 0, 1), float2(3.),
                              dist < 9 ? 16 : 7, unused);

  // look through the surface: what is seen shifts with the slope of the ripples
  float bedDist = distanceOf(depthMap.sample(nearestPixel, uv), frame);
  float depthHere = max(bedDist - waterDist, 0.);
  float2 bent = normal.xy * saturate(depthHere * .6) * .06 * frame.lens.y / max(waterDist, .6);
  float2 uvBent = clamp(uv + bent * float2(1, -1), .002, .998);
  float bedBent = distanceOf(depthMap.sample(nearestPixel, uvBent), frame);
  if (bedBent < waterDist) {
    uvBent = uv;
    bedBent = bedDist;
  }
  float path = max(bedBent - waterDist, 0.);
  float3 bed = behind.sample(clampLinear, uvBent).rgb;
  float3 skyLight =
      bouncedLightOn(grid, frame, float3(min(point.x, 40.), point.y, max(in.place.z, 0.) + 1), float3(0, 0, 1));
  float3 sunLight = frame.sunColor.rgb * sunHere;
  float againstSun = dot(-toEye, frame.sunDir.xyz);

  // what the water itself looks like: clear grey-green outside, milky with air and sand where it has broken
  float air = saturate(old * .75 + fresh * .8);
  float3 dimming = mix(float3(1.5, .72, .80), float3(4.6, 4.0, 3.9), air * smooth(-.4, -3., inland));
  float3 ownColor = mix(float3(.020, .046, .044), float3(.175, .215, .190), air * .62);
  float3 body = ownColor * (skyLight * .9 + sunLight * (frame.sunDir.z * .7 + .10)) / PI * 1.35;
  float backlight = pow(saturate(againstSun), 2.2);
  body += float3(.060, .150, .110) * sunLight * thin * (.10 + .9 * backlight) * .42 * (1 - .5 * fresh);

  // the longer the way through the water, the less of the bottom shows. Bright lines dance on it
  float3 clear = exp(-dimming * path);
  {
    float shimmer = smooth(.02, .25, path) * smooth(1.6, .3, path);
    if (shimmer > 0 && sunHere > 0) {
      float pattern = foamMap.sample(repeatSharp, point / 1.9 + ripples * .10 + time * float2(.021, .013)).r *
                      foamMap.sample(repeatSharp, point.yx / 1.6 - time * float2(.017, .024)).r;
      bed *= 1 + shimmer * sunHere * (pattern * 2.2 - .35);
    }
  }
  float3 color = bed * clear + body * (1 - clear);
  float mirror = .02 + .98 * pow(1 - max(dot(normal, toEye), 0.), 5.);
  color = color * (1 - mirror) + waterReflection(in.place, normal, toEye, roughness, sunHere, frame, skyMap, grid,
                                                 depthMap, lastPicture, in.position.xy, 1);

  // foam: lace riding the water, thick rolls on the breakers, a bright lip where the sheet runs up, rings round rocks
  // and toys
  float lace;
  float rolls = 0;
  float patches = .35 + 1.15 * smooth(.2, .8, foamMap.sample(repeatSharp, drifting / 17.).a);
  float amount = old * patches * mix(1., .72, smooth(-8., -1., inland));
  amount = max(amount, smooth(4.5, 0., film) * smooth(-2.5, .5, inland) * (.22 + .35 * rise));
  amount = max(amount, wakeFoam);
  if (!outside && inland < -4.) {
    amount = max(amount, .75 * smooth(.55, .0, depthHere + .25 * sin(time * 1.1 + point.y * .8)));
  }
  amount += .10 * smooth(-60., -14., inland) * smooth(-2., -8., inland);
  float2 swirl = float2(noise2(drifting * .7 + time * .05), noise2(drifting * .7 + 9. - time * .04)) * .55;
  float foam = foamWeb(foamMap, drifting + swirl, min(amount * .92, .80), pixelSize, lace);
  foam *= smooth(0., .05 + pixelSize, film);
  float lip = smooth(0., .03 + pixelSize, film) *
              smooth(.30, .05, film + .16 * (foamMap.sample(repeatSharp, point / 1.1).a - .5)) *
              smooth(-1.2, .2, inland) * (.35 + .65 * rise);
  float2 rolling = float2(point.y, in.more.x * .85 - time * .35);
  if (fresh > .01) {
    float roll = foamWeb(foamMap, rolling * 1.15, saturate(fresh * 1.3), pixelSize, rolls);
    foam = max(foam, mix(roll, 1., smooth(.55, 1., fresh)));
  }
  foam = max(foam, lip);
  if (foam > .004) {
    // foam has a relief of its own, which catches the sun
    float step = .010 + pixelSize;
    float closeUp = smooth(7., 1., dist);
    float2 laceAt = drifting + swirl;
    float slopeX, slopeY;
#define foamRelief(OFFSET)                                                                                             \
  mix(foamMap.sample(repeatSharp, (laceAt + OFFSET) / 3.2).r * .55 +                                                   \
          foamMap.sample(repeatSharp, (laceAt + OFFSET) / 1.1 + .2).g * .30 +                                          \
          foamMap.sample(repeatSharp, (laceAt + OFFSET) / .9).b * .22 * closeUp,                                       \
      foamMap.sample(repeatSharp, (rolling + OFFSET.yx) / 2.6).a * 1.0 +                                               \
          foamMap.sample(repeatSharp, (rolling + OFFSET.yx) / .9 + .4).a * .50 +                                       \
          foamMap.sample(repeatSharp, (rolling + OFFSET.yx) / 1.3 + .4).r * .22,                                       \
      fresh)
    float reliefHere = foamRelief(float2(0));
    slopeX = foamRelief(float2(step, 0)) - reliefHere;
    slopeY = foamRelief(float2(0, step)) - reliefHere;
    float2 slope = clamp(float2(slopeX, slopeY) / step * mix(.020, .105, fresh), -1.1, 1.1);
    float3 foamNormal = normalize(smoothNormal + float3(-slope - ripples * .35, 0));
    float facingSun = dot(foamNormal, frame.sunDir.xyz);
    float hollows =
        mix(.50 + .62 * saturate(reliefHere * 1.25),
            (.30 + .95 * saturate(reliefHere * .80)) * mix(.62, 1.05, smooth(.0, .9, in.place.z / max(in.more.z, .05))),
            fresh) *
        (1 - .22 * closeUp * (1 - foamMap.sample(repeatSharp, laceAt / .62).b));
    float3 foamColor = float3(.80, .81, .80) / PI *
                       (sunLight * (max(facingSun, 0.) * .80 + .12 + .34 * backlight * fresh * hollows) +
                        skyLight * (.50 + .50 * foamNormal.z) * 1.02) *
                       saturate(hollows);
    color = mix(color, foamColor, saturate(foam) * mix(.84, .97, fresh));
  }
  if (inland > -.5) {
    color = mix(behind.sample(clampLinear, uv).rgb, color, max(smooth(0., .10, film), foam));
  }
  color = throughMist(mistVolume, skyMap, frame, uv, in.place, color);
  WaterPixel out;
  out.color = float4(min(color, float3(60.)), .5);
  out.motion = motion(
      in.screenNow, mix((frame.prevViewProj * float4(in.place, 1)).xyw, in.screenBefore, saturate(foam * 1.5)), frame);
  return out;
}

// --- the creek: clear, quick, wrinkled water over stones
// One point of its surface: 9 across, every few centimetres along. As in Solids.swift.
struct CreekPoint {
  packed_float2 place;
  float height, side, along, fall; // metres from the middle and from the source, how steeply it falls
  packed_float2 direction;
};

struct CreekVertex {
  float4 position [[position]];
  float3 place;
  float3 screenNow, screenBefore;
  float4 stream; // side, along, fall, 0 in the middle to 1 at the bank
  float2 direction;
};

vertex CreekVertex creekVertex(uint corner [[vertex_id]], const device CreekPoint *points [[buffer(0)]],
                               constant Frame &frame [[buffer(4)]]) {
  CreekPoint point = points[corner];
  CreekVertex out;
  float wrinkle = noise2(float2(point.along * 2.3 - frame.time.x * 1.1, point.side * 2.)) * .5 +
                  noise2(float2(point.along * 5. - frame.time.x * 2., point.side * 5.)) * .3 - .4;
  out.place = float3(float2(point.place), point.height + wrinkle * .030);
  out.position = frame.viewProj * float4(out.place, 1);
  out.screenNow = (frame.viewProjSteady * float4(out.place, 1)).xyw;
  out.screenBefore = (frame.prevViewProj * float4(out.place, 1)).xyw;
  out.stream = float4(point.side, point.along, point.fall, abs(float(corner % 9) - 4) / 4);
  out.direction = float2(point.direction);
  return out;
}

fragment WaterPixel creekFragment(CreekVertex in [[stage_in]], constant Frame &frame [[buffer(4)]],
                                  depth2d<float> depthMap [[texture(0)]], texture2d<float> behind [[texture(1)]],
                                  texture2d<float> rippleMap [[texture(2)]], texture2d<float> skyMap [[texture(3)]],
                                  texture3d<float> red [[texture(4)]], texture3d<float> green [[texture(5)]],
                                  texture3d<float> blue [[texture(6)]], texture3d<float> sunMap [[texture(7)]],
                                  texture3d<float> mistVolume [[texture(8)]],
                                  texture2d<float> lastPicture [[texture(9)]],
                                  depth2d_array<float> shadowMaps [[texture(10)]],
                                  texture2d<float> heights [[texture(11)]], texture2d<float> foamMap [[texture(12)]],
                                  texture2d<float> wakeMap [[texture(13)]]) {
  float2 uv = in.position.xy * frame.resolution.zw;
  float2 point = in.place.xy;
  float waterDist = 1 / in.position.w;
  float dist = length(frame.eye.xyz - in.place);
  float time = frame.time.x;
  float bedDist = distanceOf(depthMap.sample(nearestPixel, uv), frame);
  float thickness = bedDist - waterDist;
  float deep = max(in.place.z - landHeight(heights, point), 0.);
  float2 flow = normalize(in.direction);
  float2 across = float2(-flow.y, flow.x);
  float2 onStream = float2(in.stream.y, in.stream.x);
  float speed = .45 + min(1.2, in.stream.z * 4.);
  float fast = smooth(.0, .16, in.stream.z);

  // two copies of the ripples carried along in turn, and wrinkles that stand still over the shallow stones
  float phase0 = fract(time * .45);
  float phase1 = fract(time * .45 + .5);
  float share = abs(phase0 * 2 - 1);
  float2 uv0 = onStream * float2(.62, 1.);
  float2 carried = float2(speed / .45, 0);
  float2 ripples0 = rippleMap.sample(repeatLinear, (uv0 - carried * phase0) / 1.25).xy +
                    rippleMap.sample(repeatLinear, (uv0 - carried * phase0) / .41 + .3).xy * .75;
  float2 ripples1 = rippleMap.sample(repeatLinear, (uv0 - carried * phase1) / 1.25 + .37).xy +
                    rippleMap.sample(repeatLinear, (uv0 - carried * phase1) / .41 + .6).xy * .75;
  float2 ripples = mix(ripples0, ripples1, share) * (.55 + .9 * fast);
  float shallow = smooth(.13, .02, deep);
  ripples += float2(rippleMap
                            .sample(repeatLinear, onStream * float2(.9, .42) / .52 +
                                                      .02 * sin(time * float2(2.3, 3.1) + onStream * 3.))
                            .x *
                        2.3,
                    0) *
             (shallow * .8 + fast * .7);
  float wakeFoam;
  float3 wakeWaves = wakeSlope(wakeMap, frame, point, wakeFoam);
  float2 slope = flow * ripples.x + across * ripples.y;
  float3 normal = normalize(float3(-slope * .50 / (1 + dist * .03) - wakeWaves.xy * 1.1, 1));
  float3 toEye = normalize(frame.eye.xyz - in.place);
  if (dot(normal, toEye) < .02) {
    normal = normalize(normal + toEye * (.04 - dot(normal, toEye)));
  }
  BouncedLight grid = {red, green, blue, sunMap};
  float unused;
  float sunHere = sunReaching(shadowMaps, frame, in.place + float3(0, 0, .03), float3(0, 0, 1), float2(3.),
                              dist < 9 ? 16 : 7, unused);

  // the bottom, bent by the ripples, brown with depth, with bright lines dancing on it
  float2 uvBent = clamp(
      uv + normal.xy * float2(1, -1) * saturate(thickness * 3.) * .045 * frame.lens.y / max(waterDist, .5), .002, .998);
  float bedBent = distanceOf(depthMap.sample(nearestPixel, uvBent), frame);
  if (bedBent < waterDist) {
    uvBent = uv;
    bedBent = bedDist;
  }
  float path = max(bedBent - waterDist, 0.);
  float3 bed = behind.sample(clampLinear, uvBent).rgb;
  float3 clear = exp(-float3(.95, 1.15, 2.6) * path * 1.2);
  float3 around = bouncedLightOn(grid, frame, in.place + float3(0, 0, .5), float3(0, 0, 1));
  float3 sunLight = frame.sunColor.rgb * sunHere;
  {
    float2 shimmerAt = point + normal.xy * .10;
    float pattern = foamMap.sample(repeatSharp, shimmerAt / .9 + flow * time * .05).r *
                    foamMap.sample(repeatSharp, shimmerAt.yx / .75 - across * time * .04).r;
    bed *= 1 + smooth(.01, .10, path) * (.25 + .75 * sunHere) * (pattern * 2.4 - .40);
  }
  float3 color = bed * clear * .92 + float3(.020, .019, .009) * (around + sunLight * frame.sunDir.z) / PI * (1 - clear);

  // the sky reaches the water only through holes in the canopy
  float3 mirrored = reflect(-toEye, normal);
  float openSky = saturate(
      brightness(bouncedLightFrom(grid, frame, in.place + float3(0, 0, .6), reflect(-toEye, float3(0, 0, 1)))) /
      max(brightness(skyColor(skyMap, frame, float3(0, 0, 1), 6.)), .05));
  float2 holesAt = (point * .35 + mirrored.xy / max(mirrored.z, .18) * 3.1);
  float hole = smooth(.40, .66, layeredNoise(holesAt * .55) + .42 * (openSky - .45));
  openSky = mix(openSky * .10, min(openSky * 1.1, 1.), hole) * smooth(.03, .35, mirrored.z + .25 * hole);
  color = color * (1 - (.02 + .98 * pow(1 - max(dot(normal, toEye), 0.), 5.))) +
          waterReflection(in.place, normal, toEye, .06, sunHere, frame, skyMap, grid, depthMap, lastPicture,
                          in.position.xy, openSky, .30);

  // white water below drops, bubbles strung out behind stones, and whatever the toys stir up
  float2 foamAt0 = (uv0 - carried * phase0) * float2(.8, 1.);
  float2 foamAt1 = (uv0 - carried * phase1) * float2(.8, 1.) + .4;
  float amount = smooth(.10, .42, in.stream.z) * (.45 + .75 * noise2(onStream * float2(.9, 1.7))) +
                 smooth(.10, .0, thickness) * smooth(.06, .0, deep) * .18 *
                     smooth(.35, .7, noise2(onStream * float2(.8, 2.) - float2(time * .2, 0))) +
                 .10 * smooth(.55, .85, noise2(onStream * float2(.25, 1.3) - float2(time * .16, 3.)));
  amount = max(amount, wakeFoam);
  float relief0;
  float relief1;
  float pixelSize = dist * frame.lens.w * frame.resolution.w * 2.;
  float foam = mix(foamWeb(foamMap, foamAt0 * 2.2, amount, pixelSize * 2., relief0),
                   foamWeb(foamMap, foamAt1 * 2.2, amount, pixelSize * 2., relief1), share);
  float relief = mix(relief0, relief1, share);
  color =
      mix(color,
          float3(.78) / PI * (around * 1.05 + sunLight * (.30 + .25 * normal.x * frame.sunDir.x)) * (.62 + .5 * relief),
          saturate(foam) * .88);
  float edge = smooth(.0, .03, thickness) * smooth(1., .82, in.stream.w + .12 * (noise2(point * 3.) - .5));
  color = mix(behind.sample(clampLinear, uv).rgb, color, edge);
  color = mix(color, throughMist(mistVolume, skyMap, frame, uv, in.place, color), edge);
  WaterPixel out;
  out.color = float4(min(color, float3(60.)), .5);
  float3 placeBefore = in.place - float3(flow * speed * .55 * frame.time.z, 0);
  out.motion =
      motion(in.screenNow,
             mix(in.screenBefore, (frame.prevViewProj * float4(placeBefore, 1)).xyw, saturate(foam * 1.4)), frame);
  return out;
}

// --- rings and wakes: a small patch of real water round the toys. They push it aside, and it slops back.
// Each cell keeps how high the water stands above its usual level, how fast it rises, and how much foam is on it.
struct Drop {
  float4 splash; // where a drop fell in (x, y), its radius, its strength
};

kernel void moveWakes(uint2 at [[thread_position_in_grid]], texture2d<float> before [[texture(0)]],
                      texture2d<float, access::write> after [[texture(1)]], texture2d<float> heights [[texture(2)]],
                      texture2d<float> creekMap [[texture(3)]], constant Frame &frame [[buffer(0)]],
                      constant Drop *drops [[buffer(1)]], constant int4 &settings [[buffer(2)]],
                      constant float4 &timing [[buffer(3)]], constant float *shoreline [[buffer(5)]]) {
  const int cells = 512;
  const float cellSize = .025;
  int2 old = int2(at) + settings.xy;
  float2 point = frame.misc.zw + (float2(at) + .5) * cellSize;
  if (any(old < 1) || any(old >= cells - 1)) {
    after.write(float4(0), at);
    return;
  }
  float seconds = timing.x;

  // how deep the water is here, and where it flows
  float4 creek = creekMap.sample(clampLinear, (point + 256.) / 512., level(0));
  float ground = landHeight(heights, point);
  float inland = point.x - shoreX(shoreline, point.y);
  float depth;
  float2 flow = 0;
  if (creek.w > .5) {
    depth = creek.x / creek.w - ground;
    flow = creek.yz / creek.w;
  } else if (inland < 14.) {
    depth = inland < -.5 ? -.03 * inland + .02 : .05 * smooth(0., .6, swash(point.y, frame.time.x) - inland) - .004;
  } else {
    depth = -1;
  }
  float4 state = before.read(uint2(old));
  float2 cameFrom = (float2(old) + .5 - flow * seconds * .8 / cellSize) / float(cells);
  if (any(flow != 0)) {
    state.xy = before.sample(clampLinear, cameFrom, level(0)).xy;
  }

  // dry land
  if (depth <= .003) {
    after.write(float4(0, 0, state.z * .98, 0), at);
    return;
  }

  // the neighbours pull the water up or down: that is all it takes to make waves
  float left = before.read(uint2(old - int2(1, 0))).r;
  float right = before.read(uint2(old + int2(1, 0))).r;
  float below = before.read(uint2(old - int2(0, 1))).r;
  float above = before.read(uint2(old + int2(0, 1))).r;
  float stiffness = min(9.8 * clamp(depth, .02, .16), 1.6);
  state.y += (left + right + above + below - 4 * state.x) * stiffness / (cellSize * cellSize) * seconds;
  state.y *= exp(-seconds * 1.5);
  state.x += state.y * seconds;
  state.x = mix(state.x, (left + right + above + below) * .25, .03);
  state.x *= exp(-seconds * .35);

  // toys push up as much water as the space they newly take, and drops make small rings
  if (settings.z == 0) {
    for (int toy = 0; toy < 2; toy++) {
      float surface = frame.toyVelocity[toy].w;
      if (surface < -50) {
        continue;
      }
      const float radius = .145;
      float2 away = point - frame.toyPlace[toy].xy;
      float3 velocity = frame.toyVelocity[toy].xyz;
      float sunkBefore = 0;
      float sunkNow = 0;
      float squared = dot(away, away);
      if (squared < radius * radius) {
        sunkNow = clamp(surface - (frame.toyPlace[toy].z + .02 - sqrt(radius * radius - squared)), 0., .16);
      }
      float2 awayBefore = away + velocity.xy * frame.time.z;
      float squaredBefore = dot(awayBefore, awayBefore);
      if (squaredBefore < radius * radius) {
        sunkBefore = clamp(
            surface - (frame.toyPlace[toy].z - velocity.z * frame.time.z + .02 - sqrt(radius * radius - squaredBefore)),
            0., .16);
      }
      state.x += clamp(sunkBefore - sunkNow, -.03, .03) * .34;
      float speed = length(velocity) * smooth(.0, .03, sunkNow);
      float ring = smooth(radius * 1.35, radius * .95, sqrt(squared)) * smooth(surface - .16, surface - .02, surface) *
                   step(frame.toyPlace[toy].z - .13, surface);
      state.z = max(state.z, ring * smooth(.5, 2.4, length(velocity)) *
                                 (.16 + .30 * random(uint(at.x * 7919u + at.y * 104729u + uint(frame.time.w) * 31u))));
    }
    for (int drop = 0; drop < settings.w; drop++) {
      float2 away = point - drops[drop].splash.xy;
      float squared = dot(away, away) / (drops[drop].splash.z * drops[drop].splash.z);
      if (squared < 6) {
        state.x -= drops[drop].splash.w * (1 - squared) * exp(-squared);
      }
    }
  }

  // where it is rough, foam forms, drifts along and fades
  state.z += saturate(abs(state.y) * .9 - .55) * seconds * 3.;
  state.z = min(state.z, .62) * exp(-seconds / 1.5);
  if (any(flow != 0)) {
    float2 foamFrom = (float2(old) + .5 - flow * seconds / cellSize) / float(cells);
    state.z = mix(state.z, before.sample(clampLinear, foamFrom, level(0)).z, .9);
  }

  // the waves die out towards the edge of the patch, and can't get higher than the water is deep
  float2 border = min(float2(at), float2(cells - 1) - float2(at));
  state.xy *= mix(.93, 1., smooth(0., 24., min(border.x, border.y)));
  {
    float limit = min(.032, .003 + depth * .35);
    state.x = clamp(state.x, -limit, limit);
    state.y = clamp(state.y, -limit * 30., limit * 30.);
  }
  after.write(state, at);
}

// --- spray thrown off the breakers: nobody keeps count of these drops, each one works out where it must be from the
// wave that threw it
struct SprayVertex {
  float4 position [[position]];
  float2 uv;
  float4 look [[flat]]; // opacity, 1 for a puff of mist or 0 for a drop, a random number, age
  float3 place;
};

vertex SprayVertex sprayVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                               constant Frame &frame [[buffer(4)]], constant float *shoreline [[buffer(5)]]) {
  const float2 corners[6] = {float2(-1, -1), float2(1, -1), float2(1, 1), float2(-1, -1), float2(1, 1), float2(-1, 1)};
  SprayVertex out;
  out.position = float4(0, 0, -1, 1);
  out.uv = 0;
  out.look = 0;
  out.place = 0;

  // every fifth is a puff of mist, the others are drops. Each lives for about a second, then starts again
  bool isMist = number % 5 == 0;
  float life = isMist ? 1.25 : .85;
  float offset = random(number * 3 + 1) * life;
  float turns = (frame.time.x + offset) / life;
  float turn = floor(turns);
  float age = (turns - turn) * life;
  float thrownAt = frame.time.x - age;
  uint seed = number * 7919u + uint(int(turn)) * 104729u;

  // from which wave, and where along it
  float aside = random(seed + 1) * 2 - 1;
  float y = frame.eye.y + aside * (6 + 26 * abs(aside));
  if (abs(y) > 250) {
    return out;
  }
  float wave = floor(thrownAt / wavePeriod) + 1 + float((number / 5) % 4u);
  Swell it = swell(wave, y, thrownAt);
  if (it.crest < 1.5 || it.crest > 90 || it.sinceBreak < -.05) {
    return out;
  }
  float strength = smooth(-.05, .25, it.sinceBreak) * mix(.16, 1., exp(-max(it.sinceBreak - it.fallTime, 0.) * .75)) *
                   smooth(.12, .6, it.height);
  if (random(seed + 2) > strength * 1.1) {
    return out;
  }
  float fullHeight = .95 * it.size;
  float speed = 2 * sqrt(it.crest + 4) / waveSpeed;
  float lipTime = clamp(it.sinceBreak, 0., it.fallTime);

  // where it left the lip, how fast, and where it is by now
  float3 start =
      float3(shoreX(shoreline, y) - it.crest + it.height * (.35 + lipTime * 2.) - random(seed + 8) * .5 * it.height, y,
             max(it.height * (.55 + .5 * random(seed + 3)) - 4.9 * lipTime * lipTime * .7, .05));
  float upwards = (isMist ? .55 : 1.) * (.4 + 2.3 * random(seed + 4) * random(seed + 5)) * sqrt(fullHeight) *
                  (1 + .9 * smooth(it.fallTime * .7, it.fallTime * 1.1, it.sinceBreak) *
                           exp(-max(it.sinceBreak - it.fallTime, 0.) * 2.));
  float3 velocity = float3(speed * (.45 + .75 * random(seed + 6)), (random(seed + 7) - .5) * 1.3, upwards);
  float drag = isMist ? 2.2 : .5;
  float slowed = (1 - exp(-drag * age)) / drag;
  float3 place = start + float3(velocity.xy * slowed + float2(.5, .2) * max(age - slowed, 0.),
                                velocity.z * slowed - (isMist ? 1.1 : 4.9) * age * age);
  if (place.z < 0) {
    return out;
  }
  float3 velocityNow =
      float3(velocity.xy * exp(-drag * age), velocity.z * exp(-drag * age) - (isMist ? 2.2 : 9.8) * age);
  float3 toEye = normalize(frame.eye.xyz - place);
  float dist = length(frame.eye.xyz - place);
  float size = isMist ? (.07 + .20 * random(seed + 9)) * (.6 + 1.6 * age) * sqrt(fullHeight)
                      : (.0025 + .0075 * pow(random(seed + 9), 3.)) + dist * .0011;

  // mist faces you; drops are drawn out along their way
  float3 across, along;
  float2 shape = corners[corner % 6];
  if (isMist) {
    across = normalize(cross(float3(0, 0, 1), toEye));
    along = cross(toEye, across);
  } else {
    float3 flight = velocityNow - toEye * dot(velocityNow, toEye);
    float pace = length(flight);
    along = pace > .01 ? flight / pace : float3(0, 0, 1);
    across = cross(along, toEye);
    shape.y *= 1 + min(pace * .010 / size, 5.);
  }
  out.place = place + (across * shape.x + along * shape.y) * size;
  out.position = frame.viewProj * float4(out.place, 1);
  out.uv = corners[corner % 6];
  float fade = saturate(age * 9) * saturate((life - age) * 3.5);
  out.look = float4(isMist ? .34 * fade : .85 * fade, isMist ? 1 : 0, random(seed + 11), age);
  return out;
}

fragment float4 sprayFragment(SprayVertex in [[stage_in]], constant Frame &frame [[buffer(4)]],
                              texture3d<float> red [[texture(4)]], texture3d<float> green [[texture(5)]],
                              texture3d<float> blue [[texture(6)]], texture3d<float> sunMap [[texture(7)]],
                              texture3d<float> mistVolume [[texture(8)]], texture2d<float> skyMap [[texture(3)]],
                              texture2d<float> foamMap [[texture(12)]]) {
  float squared = dot(in.uv, in.uv);
  if (squared > 1) {
    discard_fragment();
  }
  BouncedLight grid = {red, green, blue, sunMap};
  float3 toEye = normalize(frame.eye.xyz - in.place);
  float3 around =
      bouncedLightOn(grid, frame, float3(min(in.place.x, 40.), in.place.yz + float2(0, 1)), float3(0, 0, 1));
  float againstSun = max(dot(-toEye, frame.sunDir.xyz), 0.);
  float opacity = in.look.x;
  if (in.look.y > .5) {
    float wisps = foamMap.sample(repeatLinear, in.uv * .16 + in.look.z * 7. + in.look.w * .03).a * .6 +
                  foamMap.sample(repeatLinear, in.uv * .05 + in.look.z * 3.).g * .8;
    opacity *= smooth(1., .1, squared + .6 * (.5 - wisps)) * smooth(.18, .75, wisps);
  } else {
    opacity *= smooth(1., .35, squared);
  }
  if (opacity < .004) {
    discard_fragment();
  }
  float3 color = float3(.82) / PI * (around + frame.sunColor.rgb * (.28 + 1.1 * pow(againstSun, 5.)));
  return float4(throughMist(mistVolume, skyMap, frame, in.position.xy * frame.resolution.zw, in.place, color), opacity);
}
