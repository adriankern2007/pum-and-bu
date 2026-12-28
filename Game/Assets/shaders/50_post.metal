// The lens: glow, exposure, soft background, film colours. Runs on the finished picture at full size.

struct ScreenVertex {
  float4 position [[position]];
  float2 uv;
};

// one big triangle that covers the whole picture
vertex ScreenVertex screenVertex(uint corner [[vertex_id]]) {
  float2 point = float2((corner << 1) & 2, corner & 2);
  ScreenVertex out;
  out.position = float4(point * float2(2, -2) + float2(-1, 1), 0, 1);
  out.uv = point;
  return out;
}

// undoes `squeezed` in 20_compute.metal
inline float3 unsqueezed(float3 color) {
  color = max(color, 0.);
  return color / max(1 - max(color.r, max(color.g, color.b)), .012);
}

// half the size, for the glow. The first time it also turns the squeezed colours back into light
kernel void shrink(uint2 at [[thread_position_in_grid]], texture2d<float> source [[texture(0)]],
                   texture2d<float, access::write> out [[texture(1)]], constant float4 &settings [[buffer(0)]],
                   device const float *exposure [[buffer(1)]]) {
  float2 size = float2(out.get_width(), out.get_height());
  float2 uv = (float2(at) + .5) / size;
  float2 pixel = 1 / float2(source.get_width(), source.get_height());
  if (any(float2(at) >= size)) {
    return;
  }
  float3 sum = 0;
  float weights = 0;
  const float2 offsets[5] = {float2(0), float2(-1, -1), float2(1, -1), float2(-1, 1), float2(1, 1)};
  for (int number = 0; number < 5; number++) {
    float3 color = source.sample(clampLinear, uv + offsets[number] * pixel).rgb;
    if (settings.x > 0) {
      color = min(unsqueezed(color) / (exposure[0] > 0 ? exposure[0] : 1), float3(80.));
    }
    float weight = (number ? 1. : 2.) / (settings.x > 0 ? 1 + brightness(color) * settings.y : 1.);
    sum += color * weight;
    weights += weight;
  }
  out.write(float4(max(sum / weights, 0.), 1), at);
}

// from the smallest picture back up, each time blurred and mixed with the next larger one
kernel void spreadGlow(uint2 at [[thread_position_in_grid]], texture2d<float> smaller [[texture(0)]],
                       texture2d<float> larger [[texture(1)]], texture2d<float, access::write> out [[texture(2)]]) {
  float2 size = float2(out.get_width(), out.get_height());
  float2 uv = (float2(at) + .5) / size;
  float2 pixel = 1 / float2(smaller.get_width(), smaller.get_height());
  if (any(float2(at) >= size)) {
    return;
  }
  float3 sum = 0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      sum += smaller.sample(clampLinear, uv + float2(x, y) * pixel).rgb * (x ? 1. : 2.) * (y ? 1. : 2.);
    }
  }
  out.write(float4(mix(larger.sample(clampLinear, uv).rgb, sum / 16, .62), 1), at);
}

// how bright the middle of the picture is, and which exposure makes up for it. Follows slowly, like an eye
kernel void measureBrightness(texture2d<float> source [[texture(0)]], device float *exposure [[buffer(0)]],
                              constant float4 &settings [[buffer(1)]], uint2 at [[thread_position_in_grid]]) {
  float sum = 0;
  float weights = 0;
  int width = source.get_width();
  int height = source.get_height();
  for (int y = 0; y < height; y++) {
    for (int x = 0; x < width; x++) {
      float2 fromMiddle = (float2(x, y) + .5) / float2(width, height) - .5;
      float weight = exp(-dot(fromMiddle, fromMiddle) * 5.);
      sum += log(max(brightness(source.read(uint2(x, y)).rgb), 1e-4)) * weight;
      weights += weight;
    }
  }
  float average = exp(sum / weights);
  float goal = settings.z * pow(.17 / average, .62);
  goal = clamp(goal, settings.x, settings.y);
  exposure[1] = average;
  exposure[0] = exposure[0] <= 0 || settings.w >= 1 ? goal : mix(exposure[0], goal, settings.w);
}

struct LensSettings {
  float4 resolution;
  float4 look;       // exposure correction, sharpening
  float4 sharpRange; // nearer than x and farther than y things get soft; z: how much
};

inline float3 filmCurve(float3 color) { // a filmic curve that keeps colours from going neon
  const float3x3 toFilm = float3x3(float3(.842479, .0423283, .0423757), float3(.0784336, .878469, .0784336),
                                   float3(.0792237, .0791661, .879142));
  const float3x3 fromFilm = float3x3(float3(1.19688, -.0528969, -.0529716), float3(-.0980209, 1.1519, -.0980435),
                                     float3(-.0990297, -.0989612, 1.15107));

  // into the film's own colours, a curve like that of film, and back
  color = toFilm * max(color, 1e-6);
  color = clamp((log2(color) + 12.47393) / (4.026069 + 12.47393), 0., 1.);
  float3 squared = color * color;
  float3 fourth = squared * squared;
  color = 15.5 * fourth * squared - 40.14 * fourth * color + 31.96 * fourth - 6.868 * squared * color +
          .4298 * squared + .1191 * color - .00232;
  float gray = dot(color, float3(.2126, .7152, .0722));
  color = pow(max(color, 0.), float3(1.14)) * 1.03;
  color = gray + 1.12 * (color - gray);
  color = fromFilm * color;
  return pow(max(color, 0.), 2.2);
}

fragment float4 lensFragment(ScreenVertex in [[stage_in]], texture2d<float> picture [[texture(0)]],
                             texture2d<float> glow [[texture(1)]], depth2d<float> depthMap [[texture(2)]],
                             texture2d<float> halfSize [[texture(3)]], constant LensSettings &settings [[buffer(0)]],
                             device const float *exposure [[buffer(1)]], constant Frame &frame [[buffer(4)]]) {
  float2 uv = in.uv;
  float3 color = picture.sample(clampLinear, uv).rgb;
  float2 pixel = 1 / float2(picture.get_width(), picture.get_height());
  float3 around = (picture.sample(clampLinear, uv + float2(pixel.x, 0)).rgb +
                   picture.sample(clampLinear, uv - float2(pixel.x, 0)).rgb +
                   picture.sample(clampLinear, uv + float2(0, pixel.y)).rgb +
                   picture.sample(clampLinear, uv - float2(0, pixel.y)).rgb) *
                  .25;

  // sharpen a little: strengthen the difference to the neighbouring pixels
  color = unsqueezed(clamp(color + (color - around) * settings.look.y, 0., .985)) / exposure[0];
  float dist = distanceOf(depthMap.sample(nearestPixel, uv), frame);

  // how far out of focus: right in front of the lens, or far behind the toy
  float softness =
      max(saturate((settings.sharpRange.x - dist) / settings.sharpRange.x * 1.3) *
              smooth(.0, .25, settings.sharpRange.x - dist) * 0.45,
          smooth(settings.sharpRange.y, settings.sharpRange.y * 14 + 30, dist) * 0.22 * settings.sharpRange.z);
  if (softness > .02) {
    float3 sum = 0;
    float count = 0;
    float turn = dither(in.position.xy, 0.) * 6.283;
    float aspect = settings.resolution.x / settings.resolution.y;
    for (int number = 0; number < 14; number++) {
      float radius = sqrt((float(number) + .5) / 14) * softness * 0.0052;
      float angle = turn + float(number) * 2.39996;
      sum += halfSize.sample(clampLinear, uv + float2(cos(angle), sin(angle) * aspect) * radius).rgb;
      count++;
    }
    color = mix(color, sum / count, smooth(.02, .30, softness));
  }
  float3 glowColor = glow.sample(clampLinear, uv).rgb;

  // glow, exposure, darker corners
  color = mix(color, glowColor, .055);
  color *= exposure[0] * settings.look.x;
  float2 fromMiddle = (uv - .5) * float2(1.05, .9);
  color *= 1 - .42 * dot(fromMiddle, fromMiddle);
  color *= float3(1.02, 1., .985);

  // film colours, with slightly cooler shadows
  color = filmCurve(color);
  float light = brightness(color);
  color = mix(float3(light), color, 1.05);
  color = mix(color, color * float3(.96, 1.01, 1.05), (1 - smooth(0., .22, light)) * .55);

  // to the brightness steps of a screen, with a trace of grain that hides them
  color = select(1.055 * pow(max(color, 1e-6), float3(1 / 2.4)) - .055, color * 12.92, color < .0031308);
  float grain = random(uint(in.position.x) * 1973u + uint(in.position.y) * 9277u + uint(frame.time.w) * 26699u) - .5;
  color += grain * .004;
  return float4(color, 1);
}
