// Pum and Bu: their skin follows the simulated stuffing, a short velvet pile lies over it in layers, and the stitched
// faces blink, look around, open their mouths and get dizzy. The bits that fly up when they land are at the end.
// Where the toys are and what they do comes from the JavaScript in Assets/toys, by way of ToyArt.swift.

// One corner of a toy's skin, as sewn (mouse.verts, axolotl.verts).
struct SkinPoint {
  packed_float3 place, normal;
  packed_float3 offset; // for yarn: from the middle of the thread
  packed_float2 uv;
  ushort joints[8]; // the eight nearest points of the stuffing, and how strongly each one pulls
  ushort weights[8];
  float cavity, shade; // how deep it lies in a fold; how much light reaches it
  packed_float3 extra; // ears: distance from the rim, 1 on the inner side, which part
  packed_float3 color; // yarn only
  float pad;
};

// The same corner after the toy has moved.
struct MovedSkin {
  packed_float3 place, before;       // now, and one frame ago
  packed_float3 turnX, turnY, turnZ; // how directions on the toy turn into directions in the world
  packed_float3 droop;               // which way the pile leans
};

// As in ToyArt.swift, where every field is explained.
struct ToySettings {
  float4 faceRight, faceUp, faceFront;
  float4 faceBox;  // middle and size of the face
  float4 eyes;     // x and y of both
  float4 mouth;    // x and y, how open, how wide the grin
  float4 eyeState; // how open the eyes are, happy, wide, mode: 0 normal, 1 pressed shut (> <), 2 dizzy
  float4 mood;     // glint, blush, where it looks (x, y)
  float4 coat;     // how wet, length of the pile, 1 for Pum, number of layers
  float4 center;
  float4 friendBalls[9];
  float4 state;  // x: 1 if it was just set down somewhere else
  float4 cheeks; // left, right, muzzle, nose
  float4 tongue;
  float4 stain; // colour of the juice, how much
};

// The bounced light round a toy: x the average, yzw which way more of it comes from.
struct LightAround {
  float4 red, green, blue, sun;
};

// Moves every corner of the skin along with the stuffing.
kernel void bendSkin(uint corner [[thread_position_in_grid]], const device SkinPoint *corners [[buffer(0)]],
                     const device float4 *nodes [[buffer(1)]], device MovedSkin *skin [[buffer(2)]],
                     const device MovedSkin *skinBefore [[buffer(3)]], constant ToySettings &toy [[buffer(5)]],
                     texture2d<float> heights [[texture(0)]]) {
  const device SkinPoint &in = corners[corner];
  float4 rowX = 0;
  float4 rowY = 0;
  float4 rowZ = 0;
  float total = 0;
  for (int number = 0; number < 8; number++) {
    float weight = float(in.weights[number]) / 65535.;
    int node = int(in.joints[number]) * 3;
    rowX += weight * nodes[node];
    rowY += weight * nodes[node + 1];
    rowZ += weight * nodes[node + 2];
    total += weight;
  }
  rowX /= total;
  rowY /= total;
  rowZ /= total;
  float4 rest = float4(float3(in.place), 1);
  float3 bulge = 0;
  float3 slope = 0;

  // cheeks full of food, a busy muzzle, a twitching nose
  if (toy.cheeks.x + toy.cheeks.y + abs(toy.cheeks.z) + abs(toy.cheeks.w) > .004) {
    bool isPum = toy.coat.z > .5;
    float3 fromHead = rest.xyz - (isPum ? float3(0, 0, .062) : float3(-.005, .03, .055));
    float3 outwards = normalize(fromHead);
    float onFace = smooth(.10, .45, dot(outwards, toy.faceFront.xyz));
    if (onFace > 0) {
      float2 onMap =
          float2(dot(rest.xyz, toy.faceRight.xyz) - toy.faceBox.x, dot(rest.xyz, toy.faceUp.xyz) - toy.faceBox.y) * 1e3;
      float2 gradient = 0;
      float amount = 0;
      float2 spots[3] = {toy.mouth.xy + (isPum ? float2(-29., 0.) : float2(-29., 1.)),
                         toy.mouth.xy + (isPum ? float2(29., 0.) : float2(29., 1.)), toy.mouth.xy + float2(0, 1.)};
      float3 pushes = float3(toy.cheeks.x * .026, toy.cheeks.y * .026, toy.cheeks.z * .0075);
      float3 widths = float3(15.5, 15.5, 9.);
      for (int spot = 0; spot < 3; spot++) {
        float2 off = (onMap - spots[spot]) / widths[spot];
        float push = pushes[spot] * exp(-.5 * dot(off, off));
        amount += push;
        gradient -= off / widths[spot] * 1e3 * push;
      }
      if (!isPum) {
        float2 off = (onMap - float2(-2.4, -1.2)) / 7.5;
        float push = .0021 * toy.cheeks.w * exp(-.5 * dot(off, off));
        bulge += toy.faceUp.xyz * push + toy.faceRight.xyz * push * .45;
      }
      bulge += outwards * amount * onFace;
      slope = (toy.faceRight.xyz * gradient.x + toy.faceUp.xyz * gradient.y) * onFace;
    }
  }
  rest.xyz += bulge;

  // where the stuffing takes this corner
  float3 place = float3(dot(rowX, rest), dot(rowY, rest), dot(rowZ, rest));
  float3 axisX = float3(rowX.x, rowY.x, rowZ.x);
  float3 axisY = float3(rowX.y, rowY.y, rowZ.y);
  float3 axisZ = float3(rowX.z, rowY.z, rowZ.z);
  float3x3 turn = float3x3(cross(axisY, axisZ), cross(axisZ, axisX), cross(axisX, axisY));
  float radius = length(float3(in.offset));
  if (radius > 0) {
    place += normalize(turn * (float3(in.offset) / radius)) * radius;
  }

  // never below the ground
  float ground = landHeight(heights, place.xy) + .0006;
  if (place.z < ground && place.z > ground - .06) {
    place.z = ground;
  }
  device MovedSkin &out = skin[corner];
  out.place = place;
  out.before = toy.state.x > 0 ? place : float3(skinBefore[corner].place);

  // directions turn too, and lean with the bulge of a cheek
  float3 normal = radius > 0 ? float3(in.offset) / radius : float3(in.normal);
  float3 tilt = turn * slope;
  tilt -= normalize(turn * normal) * dot(tilt, normalize(turn * normal));
  turn = float3x3(turn[0] - tilt * normal.x, turn[1] - tilt * normal.y, turn[2] - tilt * normal.z);
  out.turnX = turn[0];
  out.turnY = turn[1];
  out.turnZ = turn[2];
  out.droop = axisX * .12 + axisY * .05 - axisZ * .42;
}

// how much of the sky the friend takes away: each toy is nine balls here
inline float friendShade(float4 ball, float3 place, float3 normal) {
  float3 toBall = ball.xyz - place;
  float dist = max(length(toBall), 1e-4);
  float ratio = max(dist / ball.w, 1.);
  float facing = dot(normal, toBall) / dist;
  float cover = saturate(.5 * (facing * ratio + 1.) / (ratio * ratio));
  return 1. - .62 * cover * sqrt(cover);
}

// sun and shade at every point of the skin, and the bounced light around each toy
kernel void lightSkin(uint corner [[thread_position_in_grid]], const device SkinPoint *corners [[buffer(0)]],
                      const device MovedSkin *skin [[buffer(1)]], device half4 *light [[buffer(2)]],
                      device LightAround *lightAround [[buffer(3)]], constant Frame &frame [[buffer(4)]],
                      constant ToySettings &toy [[buffer(5)]], texture2d<float> heights [[texture(0)]],
                      depth2d_array<float> shadowMaps [[texture(1)]], texture3d<float> red [[texture(2)]],
                      texture3d<float> green [[texture(3)]], texture3d<float> blue [[texture(4)]]) {
  float3 place = float3(skin[corner].place);
  float3 normal = float3(corners[corner].normal);
  float radius = length(float3(corners[corner].offset));
  if (radius > 0) {
    normal = float3(corners[corner].offset) / radius;
  }
  float3 direction =
      normalize(float3x3(float3(skin[corner].turnX), float3(skin[corner].turnY), float3(skin[corner].turnZ)) * normal);
  float facingSun = dot(direction, frame.sunDir.xyz);
  float unused;

  // All corners test the same spots, in every frame. With a random pattern for each corner, as pixels have, neighbours
  // would disagree wherever sun and leaf shadows mix, and the fur would look like static on a television. It takes many
  // spots, because with a fixed pattern a few would draw faint streaks. That is cheap: it is done once for each corner.
  float sunHere = 0;
  if (facingSun > -.35) {
    sunHere = sunThroughShadows(shadowMaps, frame, place + direction * .0035, direction, float2(1, 0), .5,
                                48, 256, unused);
  }
  float open = 1;
  for (int ball = 0; ball < 9; ball++) {
    open *= friendShade(toy.friendBalls[ball], place, direction);
  }
  float above = place.z - landHeight(heights, place.xy);

  // sun and shade change softly over a few frames, so that a leaf stirring overhead does not make the fur flash
  half4 before = light[corner];
  light[corner] = half4(toy.state.x > 0 ? half(sunHere) : mix(before.x, half(sunHere), .22h), half(open), half(above),
                        half(facingSun));

  // once for the whole toy
  if (corner == 0) {
    float3 cell = (toy.center.xyz + float3(0, 0, .22) - frame.lightGridOrigin.xyz) /
                  (frame.lightGridOrigin.w * frame.lightGridSize.xyz);
    cell = clamp(cell, .004, .996);
    lightAround->red = red.sample(clampLinear, cell);
    lightAround->green = green.sample(clampLinear, cell);
    lightAround->blue = blue.sample(clampLinear, cell);
    lightAround->sun = float4(0);
  }
}

struct ToyVertex {
  float4 position [[position, invariant]];
  float3 place, rest, normal; // rest and normal: on the toy as sewn
  float2 uv;
  float height; // how far up in the pile, 0 to 1
  float cavity, shade;
  float3 extra, color;
  float4 light; // sun, shade by the friend, height above the ground, facing the sun
  float3 turnX, turnY, turnZ;
  float3 screenNow, screenBefore;
};

// Body, ears and yarn. With isVelvet the skin is drawn again, once for each layer of the pile, a little further
// out.
vertex ToyVertex toyVertex(uint corner [[vertex_id]], uint layerNumber [[instance_id]],
                           const device SkinPoint *corners [[buffer(0)]], const device MovedSkin *skin [[buffer(1)]],
                           const device half4 *light [[buffer(2)]], constant uint &isVelvet [[buffer(3)]],
                           constant Frame &frame [[buffer(4)]], constant ToySettings &toy [[buffer(5)]]) {
  const device SkinPoint &in = corners[corner];
  const device MovedSkin &moved = skin[corner];
  ToyVertex out;
  float3 place = float3(moved.place);
  out.turnX = float3(moved.turnX);
  out.turnY = float3(moved.turnY);
  out.turnZ = float3(moved.turnZ);
  float radius = length(float3(in.offset));
  out.normal = radius > 0 ? float3(in.offset) / radius : float3(in.normal);
  out.height = 0;
  if (isVelvet) {
    out.height = (float(layerNumber) + 1) / toy.coat.w;
    float3 lean = normalize(float3x3(out.turnX, out.turnY, out.turnZ) * out.normal) + float3(moved.droop) * out.height;
    place += lean * toy.coat.y * out.height * (1 - .35 * toy.coat.x);
  }
  out.place = place;
  out.rest = float3(in.place);
  out.uv = float2(in.uv);
  out.cavity = in.cavity;
  out.shade = in.shade;
  out.extra = float3(in.extra);
  out.color = float3(in.color);
  out.light = float4(light[corner]);
  out.position = frame.viewProj * float4(place, 1);
  out.screenNow = (frame.viewProjSteady * float4(place, 1)).xyw;
  out.screenBefore = (frame.prevViewProj * float4(float3(moved.before) + place - float3(moved.place), 1)).xyw;
  return out;
}

vertex float4 toyShadowVertex(uint corner [[vertex_id]], const device MovedSkin *skin [[buffer(0)]],
                              constant Frame &frame [[buffer(4)]], constant uint &map [[buffer(6)]]) {
  return frame.shadowMatrix[map] * float4(float3(skin[corner].place), 1);
}

// for the shared pictures: only where the toy is and how it moves; its light is worked out in toyFragment
fragment Surface toyBodyFragment(ToyVertex in [[stage_in]], constant Frame &frame [[buffer(4)]]) {
  float3 normal = normalize(float3x3(in.turnX, in.turnY, in.turnZ) * in.normal);
  if (dot(normal, frame.eye.xyz - in.place) < 0) {
    normal = -normal;
  }
  Surface out;
  out.albedo = float4(.4, .3, .3, 1);
  out.normals = packSurface(normal, .95, 3, 0);
  out.motion = motion(in.screenNow, in.screenBefore, frame);
  return out;
}

// from a point to the nearest spot of a straight line
inline float distanceToLine(float2 point, float2 from, float2 to) {
  float2 line = to - from;
  return length(point - from - line * clamp(dot(point - from, line) / dot(line, line), 0., 1.));
}

// bounced light on a surface facing N
inline float3 lightFrom(constant LightAround &light, float3 normal) {
  float4 side = float4(1, normal);
  float3 sum = float3(dot(light.red, side), dot(light.green, side), dot(light.blue, side));
  return max(sum, float3(light.red.x, light.green.x, light.blue.x) * .12) / PI;
}

// The look of the toys, in this order: yarn, plush colours, ears, the face, juice, the pile, and the light on all
// of it.
fragment float4 toyFragment(ToyVertex in [[stage_in]], bool front [[front_facing]], constant Frame &frame [[buffer(4)]],
                            constant ToySettings &toy [[buffer(5)]], constant LightAround &lightAround [[buffer(6)]],
                            constant uint2 &piece [[buffer(7)]], texture2d<float> fibres [[texture(0)]],
                            texture2d<float> normalMap [[texture(1)]], texture2d<float> faceColors [[texture(2)]],
                            texture2d<float> faceRelief [[texture(3)]], texture2d<float> markings [[texture(4)]],
                            texture3d<float> mistVolume [[texture(5)]], texture2d<float> skyMap [[texture(6)]]) {
  bool isPum = toy.coat.z > .5;
  bool isEar = piece.x == 1;
  bool isVelvet = piece.y > 0;
  float wet = toy.coat.x;
  float3 toEye = normalize(frame.eye.xyz - in.place);
  float3x3 turn = float3x3(in.turnX, in.turnY, in.turnZ);
  float2 uv = in.position.xy * frame.resolution.zw;
  float3 toSun = frame.sunDir.xyz;
  float3 sunLight = frame.sunColor.rgb / PI;
  float sunHere = in.light.x;

  // yarn: the mouth line, whiskers, the label
  if (piece.x == 2) {
    float3 normal = normalize(turn * in.normal);
    if (dot(normal, toEye) < 0) {
      normal = -normal;
    }
    float isLabel = in.extra.z > 2.5 ? 1. : 0.;
    float facingSun = dot(normal, toSun);
    float wrap = mix(.30, .12, isLabel);
    float lowShade = mix(mix(.3, 1., smooth(0., .05, in.light.z)), 1., saturate(normal.z * .7 + .75));
    float3 color = in.color * mix(1., .8, wet);
    color = color * .60 *
            (sunLight * max(0., (facingSun + wrap) / (1 + wrap)) * sunHere +
             lightFrom(lightAround, normal) * lowShade * in.light.y * mix(.72, .9, isLabel));
    return float4(throughMist(mistVolume, skyMap, frame, uv, in.place, color), 1);
  }

  // the velvet: each layer keeps only the pixels where a fibre reaches that high
  float4 fibre = fibres.sample(repeatSharp, in.uv * (isEar ? float2(2.2) : float2(26., 17.)));
  float opacity = 1;
  if (isVelvet) {
    if (fibre.r * 1.12 < in.height - .095) {
      discard_fragment();
    }
    if (!isEar && dot(turn * in.normal, toEye) < 0) {
      discard_fragment();
    }
  }

  // plush is never one flat colour
  float patches = noise3(in.rest * 62.);
  float mottled = noise3(in.rest * 190. + 7.);
  float fuzz = noise3(in.rest * float3(900., 900., 420.));
  float height = in.height;
  float stitched = 0;
  float pile = 1;
  float cavity = 1;
  float3 normal = normalize(in.normal);
  if (isEar) {
    normal *= front ? 1. : -1.;
  } else {
    normal = normalize(mix(normal, normalize(normalMap.sample(clampLinear, in.uv).xyz * 2 - 1), isPum ? 1.12 : .74));
  }
  float nap = smooth(.35, .65, noise3(in.rest * float3(48., 48., 70.) + 2. * patches));
  float3 color = isPum ? float3(.90, .282, .262) * (.88 + .10 * patches + .07 * mottled + .07 * nap)
                       : float3(.515, .462, .392) * (.87 + .10 * patches + .09 * mottled + .09 * nap);

  // Pum's frilly gills, Bu's round ears, or the body
  if (isEar && isPum) {
    if (in.extra.z < .5) {
      float inside = smooth(.6, 3.4, in.extra.x + mottled * 1.6 - .8);
      float wear = smooth(.30, .62, patches * .6 + mottled * .5);
      float3 worn = float3(.76, .44, .35) * (.84 + .22 * mottled);
      float3 net = float3(.80, .40, .30) *
                   (.78 + .36 * smooth(-.2, .7, sin(in.rest.z * 4200.) * sin((in.rest.x + in.rest.y) * 3600.)));
      color = mix(mix(color, net, .35 + .6 * inside), mix(color * .96, worn, inside * (.35 + .6 * wear)), in.extra.y);
      pile = mix(.35, .8, in.extra.y);
      cavity = mix(.95, 1.05, in.extra.y);
    } else {
      cavity = 1 - .22 * (1 - smooth(-1., 2.5, in.extra.x));
    }
  } else if (isEar) {
    float pink = in.extra.y * smooth(3.2, 4.6, in.extra.x + mottled * 1.2 - .6);
    color = mix(color, float3(.63, .45, .385) * (.92 + .14 * patches), pink);
    cavity = 1 - .25 * in.extra.y * smooth(1., 4., in.extra.x) * (1 - smooth(4., 7., in.extra.x));
  } else {
    cavity = mix(.74, 1.04, smooth(0., .72, in.cavity));
    // Both have a white tummy. The markings know how many millimetres it is to the tummy's edge (red, more than .5 on
    // the tummy) and to the nearest seam (blue).
    float3 marks = markings.sample(clampLinear, in.uv).rgb;
    float edge = (marks.r - .5) * 16. + (mottled - .5) * .5;
    float stitch = (1 - marks.b) * 5.;
    if (isPum) {
      color = mix(color, float3(.66, .675, .645) * (.92 + .08 * patches + .08 * mottled), smooth(-.4, .4, edge));
      color = mix(color, color * 1.10 + .012, (1 - smooth(1., 3.2, stitch)) * .5);
      cavity *= 1 - .36 * (1 - smooth(.15, 1.2, stitch));
      color = mix(color, float3(.92, .39, .33), .45 * (1 - smooth(-.156, -.128, in.rest.x)));
      color = mix(color, float3(.33, .115, .045) * (.7 + .6 * mottled), smooth(.15, .8, marks.g) * .85);
      pile = 1 - .5 * smooth(.3, .9, marks.g);
    } else {
      // Bu's is older, so it has some grubby patches
      float grubby = smooth(.45, .8, noise3(in.rest * 24. + 3.));
      float3 white = float3(.95, .925, .86) * (.87 + .09 * patches + .07 * mottled + .09 * nap) * (1 - .10 * grubby);
      color = mix(color, white, smooth(-.4, .4, edge));
      color = mix(color, color * 1.06 + .008, (1 - smooth(1., 3.2, stitch)) * .5);
      cavity *= 1 - .36 * (1 - smooth(.15, 1.2, stitch));
    }

    // the face is a picture on the front of the head. Millimetres from its middle:
    float3 fromHead = in.rest - (isPum ? float3(0, 0, .062) : float3(-.005, .03, .055));
    float2 onMap =
        float2(dot(in.rest, toy.faceRight.xyz) - toy.faceBox.x, dot(in.rest, toy.faceUp.xyz) - toy.faceBox.y) * 1e3;
    float2 stepX = dfdx(onMap);
    float2 stepY = dfdy(onMap);
    float pixelSize = fwidth(onMap.x);
    if (dot(fromHead, toy.faceFront.xyz) > .02 && dot(in.normal, toy.faceFront.xyz) > -.12) {
      float2 lookAt = onMap;
      float hidden = 0;
      float drawn = 0;
      float shine = 0;
      int mode = int(toy.eyeState.w + .5);

      // blush on both cheeks, then the eyes: squeezed shut, wide, happy, or swirling
      for (int eye = 0; eye < 2; eye++) {
        float2 middle = eye == 0 ? toy.eyes.xy : toy.eyes.zw;
        float2 fromEye = onMap - middle;
        float side = eye == 0 ? 1. : -1.;
        float2 fromCheek =
            (onMap - middle - (isPum ? float2(side * 9., -10.5) : float2(side * 5., -14.))) / float2(9., 5.6);
        color = mix(color, isPum ? float3(.86, .10, .15) : float3(.78, .27, .23),
                    toy.mood.y * .62 * exp(-dot(fromCheek, fromCheek) * 1.1) * (.8 + .4 * mottled));
        if (dot(fromEye, fromEye) < 150.) {
          fromEye -= toy.mood.zw;
          if (mode == 0) {
            fromEye /= max(toy.eyeState.z, .3);
            float openness = max(toy.eyeState.x, .13);
            fromEye.y = (fromEye.y + toy.eyeState.y * (fromEye.x * fromEye.x * .085 - 2.1)) / openness;
            if (dot(fromEye, fromEye) > 92.) {
              fromEye *= sqrt(92. / dot(fromEye, fromEye)) * 1.02;
            }
            lookAt = middle + fromEye;
            shine = max(shine, toy.mood.x * toy.eyeState.x *
                                   max(1 - smooth(1.35, 1.75, length(fromEye - float2(-2., 2.9))),
                                       1 - smooth(.65, .95, length(fromEye - float2(2.2, -2.4)))));
          } else {
            hidden = 1;
            fromEye.y /= max(toy.eyeState.x, .12);
            fromEye.x *= side;
            if (mode == 1) {
              drawn = max(drawn, 1 - smooth(.95, 1.35,
                                            min(distanceToLine(fromEye, float2(-4.8, 4.6), float2(4.4, 0.)),
                                                distanceToLine(fromEye, float2(-4.8, -4.6), float2(4.4, 0.)))));
            } else {
              float dist = length(fromEye);
              float swirl =
                  abs(fract(dist / 2.9 - atan2(fromEye.y, fromEye.x) / 6.2831853 + frame.time.x * 1.1) - .5) * 2.9;
              drawn = max(drawn, (1 - smooth(.55, .9, swirl)) * (1 - smooth(7.4, 8., dist)));
            }
          }
        }
      }

      // read the stitched face where the eyes have been moved to
      float2 faceSize = toy.faceBox.zw * 1e3;
      float2 faceUV = float2(lookAt.x / faceSize.x + .5, .5 - lookAt.y / faceSize.y);
      if (all(faceUV > 0) && all(faceUV < 1)) {
        float4 stitch = faceColors.sample(
            repeatSharp, faceUV, gradient2d(stepX * float2(1, -1) / faceSize, stepY * float2(1, -1) / faceSize));
        float4 relief = faceRelief.sample(clampMips, faceUV);
        if (hidden > .5) {
          stitch.a = 0;
          relief = float4(relief.r, 0, relief.b, relief.a);
        }
        float2 pixel = float2(1.2 / 2304., 1.2 / 1152.);
        float slopeX = faceRelief.sample(clampMips, faceUV + float2(pixel.x, 0)).r -
                       faceRelief.sample(clampMips, faceUV - float2(pixel.x, 0)).r;
        float slopeY = faceRelief.sample(clampMips, faceUV - float2(0, pixel.y)).r -
                       faceRelief.sample(clampMips, faceUV + float2(0, pixel.y)).r;
        if (hidden > .5) {
          slopeX = slopeY = 0;
        }
        float closeBy = faceRelief.sample(clampMips, faceUV, level(5.5)).b;
        float visible = 1 - smooth(.16, .5, pixelSize);

        // the mouth: how wide it stands open, a tongue
        float2 fromMouth = onMap - toy.mouth.xy - float2(0, .4);
        float openness = toy.mouth.z;
        float grin = toy.mouth.w;
        float mouthHeight = openness * (isPum ? 9.4 : 5.4);
        float mouthWidth = (isPum ? mix(5.6, 11.5, grin) : mix(2.5, 5.6, grin)) * (.4 + .6 * smooth(0., .5, openness));
        float2 inMouth = fromMouth + float2(0, mix(mouthHeight * .62, 0., grin));
        float mouthDist = length(inMouth / float2(mouthWidth, max(mix(mouthHeight * .7, mouthHeight, grin), .01)));
        float isMouth = (1 - smooth(.9, 1.02, mouthDist)) * smooth(.02, .12, openness);
        isMouth *= mix(1., 1 - smooth(-.6, .2, fromMouth.y - fromMouth.x * fromMouth.x * .02), grin);
        float3 mouthColor = mix(float3(.085, .016, .016), float3(.66, .20, .19),
                                1 - smooth(.75, 1.,
                                           length((fromMouth + float2(0, mouthHeight * 1.02)) /
                                                  float2(mouthWidth * .72, max(mouthHeight * .52, .01)))));
        stitch.rgb = mix(stitch.rgb, float3(.93, .90, .84), shine);
        if (drawn > stitch.a || (hidden > .5 && drawn > 0)) {
          stitch = float4(float3(.020, .015, .013) * (1 + .5 * sin(onMap.y * 7.)), max(drawn, stitch.a));
        }
        stitch = float4(mix(stitch.rgb, mouthColor * (1 + .14 * sin(onMap.x * 8.)), isMouth), max(stitch.a, isMouth));
        if (toy.tongue.x > .02) {
          float2 onTongue =
              (onMap - toy.mouth.xy - float2(toy.tongue.y * (isPum ? 6.5 : 4.), -.4 - 2.6 * toy.tongue.x)) /
              float2(isPum ? 4.3 : 3.3, .6 + (isPum ? 4.4 : 3.8) * toy.tongue.x);
          float dist = length(onTongue);
          float isTongue = 1 - smooth(.90, 1.02, dist);
          float3 tongueColor = float3(.90, .33, .34) *
                               (1 - .22 * smooth(.16, .0, abs(onTongue.x)) * smooth(.7, .2, onTongue.y)) *
                               (1 - .30 * smooth(.55, 1., dist));
          stitch = float4(mix(stitch.rgb, tongueColor, isTongue), max(stitch.a, isTongue));
          isMouth = max(isMouth, isTongue);
        }
        stitched = stitch.a;
        pile *= 1 - max(relief.g, max(drawn, isMouth)) * stitch.a;
        normal += toy.faceRight.xyz * cos(onMap.x * 5.6 + faceUV.y * 9. + 5. * noise3(in.rest * 85.)) *
                  (.05 + .55 * smooth(.02, .4, closeBy)) * (.35 + .65 * mottled) * visible * .42 * (1 - stitched);
        normal = normalize(normal - (slopeX * toy.faceRight.xyz + slopeY * toy.faceUp.xyz) * 2.6 /
                                        (1 + min(pixelSize / faceSize.x * 2304., 40.) * .35));
        color = mix(color, stitch.rgb, stitched);
      }
    }
  }

  // juice round its mouth
  if (toy.stain.w > .01 && !isEar && dot(in.normal, toy.faceFront.xyz) > -.1) {
    float2 fromMouth =
        float2(dot(in.rest, toy.faceRight.xyz) - toy.faceBox.x, dot(in.rest, toy.faceUp.xyz) - toy.faceBox.y) * 1e3 -
        toy.mouth.xy;
    float dist = length(fromMouth * float2(.72, 1.) + float2(0, 1.5)) + (mottled - .5) * 8. + (patches - .5) * 7.;
    color = mix(color, color * mix(float3(.55), toy.stain.rgb, .75) * .95,
                saturate(toy.stain.w) * smooth(13., 5., dist) * (1 - .8 * stitched) * .85);
  }
  if (isVelvet) {
    opacity = smooth(height - .10, height + .16, fibre.r * 1.12) * pile;
    if (opacity < .02) {
      discard_fragment();
    }
    color *= mix(.70, 1.24, height) * (.85 + .3 * fibre.g);
    cavity = mix(cavity, 1., .25 * height);
  } else {
    normal = normalize(normal + pile * (float3(fibre.r, fibre.g, fuzz) - .5) * .26);
    color *= mix(1., .80 + .24 * fuzz + .14 * fibre.r, pile);
  }
  color *= mix(isPum ? .54 : .43, 1., stitched * .55);
  color *= mix(isPum ? float3(1., 1.08, 1.16) : float3(1.02, 1., .99), float3(1), stitched * .6);
  color = pow(color, float3(1 + .10 * wet)) * mix(1., .92, wet);

  // light: the sun, softened by the pile, and what comes from all round
  float3 smoothNormal = normalize(turn * in.normal);
  if (isEar && dot(smoothNormal, toEye) < 0) {
    smoothNormal = -smoothNormal;
  }
  normal = normalize(turn * normal);
  float facingSun = dot(normal, toSun);
  float smoothFacing = dot(smoothNormal, toSun);
  float wrap = mix(.06, .24, pile);
  float direct = max(0., (facingSun + wrap) / (1 + wrap));
  direct *= mix(1., direct, .18 * pile);
  sunHere *= smooth(-.35, .05, smoothFacing);
  float facingEye = saturate(dot(normal, toEye));
  float3 bleed = (isPum ? float3(1., .50, .42) : float3(1., .72, .5)) * .10 * pile * smooth(-.45, .1, facingSun) *
                 (1 - smooth(.1, .5, facingSun)) * sunHere;
  float lowShade = mix(mix(.22, 1., smooth(0., .085, in.light.z)), 1., saturate(normal.z * .7 + .75));
  float3 ambient = lightFrom(lightAround, normal) * lowShade * in.light.y *
                   (isEar ? .38 + .62 * in.shade : .12 + .88 * in.shade) * cavity;

  // the eye forgives most of a light's colour on something it knows: pull the light on the plush towards white
  float3 light = sunLight * (direct * sunHere * mix(cavity, 1., .45) + bleed) + ambient;
  const float3 weights = float3(.2126, .7152, .0722);
  light = mix(light, float3(dot(light, weights)), .52);
  ambient = mix(ambient, float3(dot(ambient, weights)), .52);
  float3 result = color * light;

  // fibres catch the light at the edge of the toy
  float rim = pow(1 - facingEye, 2.6) * pile;
  result += color * rim * (ambient * 1.25 + sunLight * sunHere * (.42 + .55 * max(0., facingSun + .35)));
  float3 halfway = normalize(toSun + toEye);
  float gloss = pow(max(dot(normal, halfway), 0.), 26.) * .05 * (1 - pile) * stitched +
                wet * .10 * pow(max(dot(normal, halfway), 0.), 34.);
  result += sunLight * sunHere * gloss * step(0., facingSun) * PI * .6 +
            ambient * ((1 - pile) * stitched * .012 + wet * .05) * pow(1 - facingEye, 2.);
  return float4(min(throughMist(mistVolume, skyMap, frame, uv, in.place, result), float3(60.)),
                isVelvet ? opacity * .92 : 1.);
}

// --- bits kicked up by landings: needles, scraps of leaf, sand, drops, and dust hanging in the light
struct FlyingBit {
  float4 placeAndSize;
  float4
      look; // turn; kind: 0 needle, 1 leaf, 2 sand, 3 drop, 4 dust, 5 mist, 6 sheet of water, 7 crumb; shade; opacity
  float4 flight; // speed
};

struct BitVertex {
  float4 position [[position]];
  float2 uv; // -1 to 1 across
  float4 look [[flat]];
  float3 light, place;
  float3 right [[flat]], up [[flat]];
};

vertex BitVertex bitVertex(uint corner [[vertex_id]], uint number [[instance_id]],
                           constant FlyingBit *bits [[buffer(0)]], constant LightAround &lightAround [[buffer(1)]],
                           constant Frame &frame [[buffer(4)]], depth2d_array<float> shadowMaps [[texture(0)]]) {
  const float2 corners[6] = {float2(-1, -1), float2(1, -1), float2(1, 1), float2(-1, -1), float2(1, 1), float2(-1, 1)};
  FlyingBit bit = bits[number];
  float2 uv = corners[corner % 6];
  BitVertex out;
  out.uv = uv;
  out.look = bit.look;
  float kind = bit.look.y;
  float3 right;
  float3 up;
  float3 toEye = normalize(frame.eye.xyz - bit.placeAndSize.xyz);

  // needles, leaves and crumbs tumble; everything else faces you
  if (kind < 1.5 || kind > 6.5) {
    float turn = bit.look.x;
    float tumble = bit.look.x * 1.7 + float(number);
    right = normalize(float3(cos(turn) * cos(tumble * .6), sin(turn) * cos(tumble * .6), sin(tumble * .6)));
    up = normalize(cross(right, float3(sin(tumble), cos(tumble * 1.3), .6)));
  } else {
    right = normalize(cross(float3(0, 0, 1), toEye));
    up = cross(toEye, right);
  }
  float2 shape = kind < .5 ? float2(1., .075) : kind < 1.5 || kind > 6.5 ? float2(1., .62) : float2(1.);
  float size = bit.placeAndSize.w;

  // drops and sheets of water are drawn out along their way
  if (kind > 2.5 && kind < 3.5) {
    float3 across = bit.flight.xyz - toEye * dot(bit.flight.xyz, toEye);
    float speed = length(across);
    if (speed > .05) {
      up = across / speed;
      right = cross(up, toEye);
    }
    size = max(size, length(frame.eye.xyz - bit.placeAndSize.xyz) * .0014);
    out.look.w *= clamp(bit.placeAndSize.w / size, .4, 1.);
    shape.y = 1 + min(speed * .0085 / size, 2.2);
  }
  if (kind > 5.5 && kind < 6.5) {
    float3 across = bit.flight.xyz - toEye * dot(bit.flight.xyz, toEye);
    float speed = length(across);
    if (speed > .05) {
      up = across / speed;
      right = cross(up, toEye);
    }
    shape.y = 1.8 + min(speed * .9, 2.2);
  }
  out.right = right;
  out.up = up;
  out.place = bit.placeAndSize.xyz + (right * uv.x * shape.x + up * uv.y * shape.y) * size;
  out.position = frame.viewProj * float4(out.place, 1);
  float sunHere = sunReachingRoughly(shadowMaps, frame, bit.placeAndSize.xyz);
  float3 skyLight = float3(lightAround.red.x, lightAround.green.x, lightAround.blue.x) / PI;
  out.light =
      skyLight * 1.2 + frame.sunColor.rgb / PI * sunHere *
                           (kind > 3.5 && kind < 4.5 ? .5 + 3. * pow(max(dot(-toEye, frame.sunDir.xyz), 0.), 8.) : .55);
  return out;
}

fragment float4 bitFragment(BitVertex in [[stage_in]], constant Frame &frame [[buffer(4)]],
                            texture3d<float> mistVolume [[texture(5)]], texture2d<float> skyMap [[texture(6)]],
                            texture2d<float> lastPicture [[texture(9)]]) {
  float kind = in.look.y;
  float fromMiddle = length(in.uv);
  float opacity = 1;
  float3 color;
  if (kind < .5) { // a needle
    color = mix(float3(.17, .085, .035), float3(.10, .13, .04), step(.8, in.look.z)) * (.7 + .6 * in.look.z);
    opacity = smooth(1., .7, abs(in.uv.x));
  } else if (kind < 1.5) { // a scrap of leaf
    opacity = smooth(1., .9, fromMiddle + .25 * sin(in.uv.x * 9. + in.look.z * 20.) * .4);
    color = mix(float3(.20, .10, .04), float3(.15, .20, .05), in.look.z) * (1 - .3 * step(abs(in.uv.y), .08));
  } else if (kind < 2.5) { // sand
    opacity = smooth(1., .5, fromMiddle);
    color = float3(.34, .28, .20) * (.7 + .5 * in.look.z);
  } else if (
      kind <
      3.5) { // a bead of water: a tiny lens that shows the scene behind it upside down, with a dark rim and a spark of sun
    float3 toEye = normalize(frame.eye.xyz - in.place);
    float3 bulge = in.right * in.uv.x + in.up * in.uv.y;
    float3 normal = normalize(bulge + toEye * sqrt(max(1 - fromMiddle * fromMiddle, .02)));
    float2 uv = in.position.xy * frame.resolution.zw;
    float4 onScreen = frame.viewProj * float4(in.place + bulge * .05 * length(frame.eye.xyz - in.place), 1);
    float2 shift = onScreen.xy / onScreen.w * float2(.5, -.5) + .5 - uv;
    float mirror = .03 + .97 * pow(1 - max(dot(normal, toEye), 0.), 4.);
    color = min(lastPicture.sample(clampMips, clamp(uv - shift * 4.2, .004, .996), level(2.2)).rgb, float3(9.)) *
                mix(1.12, .62, smooth(.55, .95, fromMiddle)) +
            in.light * mirror * .8;
    color += in.light * (5. * pow(max(dot(normal, normalize(frame.sunDir.xyz + toEye)), 0.), 70.) +
                         2.6 * pow(max(dot(-normal, normalize(frame.sunDir.xyz - toEye * .6)), 0.), 26.));
    opacity = smooth(1., .72, fromMiddle) * .94;
    return float4(color, opacity * in.look.w);
  } else if (kind > 6.5) { // a crumb, the colour of what is being eaten
    float noise = noise2(in.uv * 2. + in.look.x);
    opacity = smooth(1., .85, fromMiddle + .5 * (noise - .5));
    uint packedColor = uint(in.look.z + .5);
    color = pow(float3(packedColor & 31u, (packedColor >> 5) & 31u, (packedColor >> 10) & 31u) / 31., float3(2.2)) *
            (.75 + .4 * noise);
  } else if (kind > 5.5) { // a torn piece of the sheet of water that rises round a toy
    float rags = noise2(float2(in.uv.x * 2.6, in.uv.y * 1.5) + in.look.z * 90.) * .6 +
                 noise2(float2(in.uv.x * 7., in.uv.y * 3.) + in.look.z * 50.) * .4;
    float inside = 1 - in.uv.x * in.uv.x - .75 * in.uv.y * in.uv.y;
    opacity = smooth(.0, .30, inside - (1 - rags) * .85);
    float3 toEye = normalize(frame.eye.xyz - in.place);
    float3 bulge = in.right * (in.uv.x * .8 + (rags - .5) * 2.2) + in.up * (.3 + (rags - .5));
    float3 normal = normalize(bulge + toEye * .7);
    float2 uv = in.position.xy * frame.resolution.zw;
    float4 onScreen = frame.viewProj * float4(in.place + bulge * .05 * length(frame.eye.xyz - in.place), 1);
    float rim = smooth(.42, .05, inside - (1 - rags) * .85);
    color =
        min(lastPicture
                .sample(clampMips, clamp(uv + (uv - onScreen.xy / onScreen.w * float2(.5, -.5) - .5) * .9, .004, .996),
                        level(1.2))
                .rgb,
            float3(9.)) *
            .96 +
        in.light * (.10 + .55 * rim) +
        in.light * pow(max(dot(normal, normalize(frame.sunDir.xyz + toEye)), 0.), 30.) * 3.;
    return float4(color, opacity * in.look.w * mix(.55, .85, rim));
  } else if (kind > 4.5) { // mist
    float wisps = noise2(in.uv * 2.2 + in.look.z * 40.) * .6 + noise2(in.uv * 5. + in.look.z * 70.) * .4;
    opacity = smooth(1., .05, fromMiddle * fromMiddle + .7 * (.5 - wisps));
    color = float3(.80);
  } else {
    opacity = smooth(1., .0, fromMiddle) * .55;
    color = float3(.8, .75, .6);
  }
  if (opacity * in.look.w < .02) {
    discard_fragment();
  }
  return float4(
      throughMist(mistVolume, skyMap, frame, in.position.xy * frame.resolution.zw, in.place, color * in.light),
      opacity * in.look.w);
}
