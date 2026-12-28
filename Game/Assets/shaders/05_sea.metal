// The sea: where every wave is at any moment, how it rises, breaks and runs up the sand, and the foam pattern.
// Nothing here is remembered from frame to frame: every wave has a number, and everything about it follows from that
// number and the time. Solids.swift does the same sums, so that the toys float on the water you see.

// Each wave is its own thing: it is born far out, slows and steepens as the water shallows, throws its lip, falls into
// a tumbling wall of white water, and ends as a sheet sliding up the sand.
constant float wavePeriod = 7.8; // seconds between two waves
constant float waveSpeed = 3.7;  // how fast they cross the shallows

// Everything about one wave at one place along the coast.
struct Swell {
  float arrives;    // when it reaches the shore
  float size;       // 0.5 is small, 1.2 is big
  float crest;      // how far out its crest is now, in metres
  float height;     // how high it stands now
  float pastBreak;  // metres since it broke
  float sinceBreak; // seconds since then
  float breaksAt;   // how far out it breaks
  float fallTime;   // seconds the lip needs to fall
};

// The water at one spot, all waves together.
struct Surf {
  float shift; // how far the surface leans over towards the beach
  float height;
  float fresh;     // white water just now
  float old;       // foam left behind
  float thin;      // so thin that the sun shines through
  float fromCrest; // metres from the crest of the nearest breaking wave
  float speed;
  float drift; // how far the water has been carried towards the beach
  float crestHeight;
};

// seconds a wave needs from this distance out to the waterline, and the other way round
inline float travelTime(float dist) {
  return waveSpeed * (sqrt(max(dist + 4., 0.)) - 2.);
}

inline float distanceAfter(float seconds) {
  float root = seconds / waveSpeed + 2.;
  return seconds > 0 ? root * root - 4. : seconds * 1.08;
}

// when wave number `wave` reaches the shore at `y`: not quite regular, and not straight
inline float arrival(float wave, float y) {
  return wavePeriod * (wave + .30 * (random(uint(int(wave) + 777)) - .5) +
                       (noise2(float2(y * .021 + wave * 5.1, wave * 1.7)) - .5) * .34 +
                       (noise2(float2(y * .09 + wave * 2.3, wave * 4.1)) - .5) * .06);
}

inline float waveSize(float wave, float y) {
  return (.50 + .65 * random(uint(int(wave) + 5000))) * (.62 + .76 * noise2(float2(y * .05 + wave * 7.3, wave * 3.1)));
}

inline Swell swell(float wave, float y, float time) {
  Swell it;
  it.arrives = arrival(wave, y);
  it.size = waveSize(wave, y);
  it.crest = distanceAfter(it.arrives - time);
  float fullHeight = .95 * it.size;
  it.breaksAt = fullHeight / .024 + (noise2(float2(y * .9, wave * 5.7)) - .5) * 1.3 +
                (noise2(float2(y * 3.1, wave * 2.9)) - .5) * .5;
  it.pastBreak = it.breaksAt - it.crest;
  it.sinceBreak = it.pastBreak * waveSpeed / (2 * sqrt(it.breaksAt + 4));
  it.fallTime = .42 * sqrt(fullHeight);

  // it stands up as the water gets shallower, then falls apart
  float rising = mix(.30, 1., smooth(it.breaksAt * 3.2, it.breaksAt * 1.02, it.crest));
  float spent = .10 + .50 * saturate(it.crest / it.breaksAt);
  it.height = fullHeight * mix(rising, spent, smooth(it.fallTime * .7, it.fallTime + 1.1, it.sinceBreak)) *
              smooth(-2.5, .8, it.crest);
  return it;
}

// the scalloped edge of the water running up the sand
inline float lobes(float y, float wave, float width) {
  float edge = -9;
  float middle = floor(y / width);
  for (int neighbour = -1; neighbour <= 1; neighbour++) {
    float lobe = middle + float(neighbour);
    float shift = random(uint(int(lobe) * 131 + int(wave) * 977 + 40000));
    float len = random(uint(int(lobe) * 57 + int(wave) * 313 + 90000));
    float across = (y / width - lobe - .2 - .6 * shift) * 1.25;
    edge = max(edge, len - across * across);
  }
  return edge;
}

// how far up the sand the last sheets of water have run
inline float swash(float y, float time) {
  float edge = -9;
  float newest = floor(time / wavePeriod);
  for (int back = -1; back < 3; back++) {
    float wave = newest - float(back);
    float arrives = arrival(wave, y);
    float phase = (time - arrives) / (wavePeriod * 1.35);
    if (phase < 0 || phase > 1) {
      continue;
    }
    float size = waveSize(wave, y);

    // runs up fast, slows, and slides back more slowly
    float runUp = phase < .34 ? 1 - (1 - phase / .34) * (1 - phase / .34) : 1 - pow((phase - .34) / .66, 1.7);
    float soft = smooth(0., .25, phase);
    edge = max(edge, -1. + (3.6 + 6.4 * size) * runUp +
                         soft * (lobes(y, wave, 2.9) * 1.25 + lobes(y + 7., wave + 3., .93) * .34 - .55));
  }
  return edge;
}

// adds one wave to the water at a spot
inline void addWave(thread Surf &water, Swell wave, float dist, float y, float number, float time) {
  float fromCrest = dist - wave.crest;
  float fullHeight = .95 * wave.size;
  float broken = smooth(wave.fallTime * .6, wave.fallTime + .5, wave.sinceBreak);
  float sinceFront = time + travelTime(max(dist, 0.)) - wave.arrives;
  if (sinceFront > 0) {
    water.old =
        1 - (1 - water.old) * (1 - .94 * smooth(wave.breaksAt + .3, wave.breaksAt - 3., dist) * exp(-sinceFront / 3.6));
  }
  if (fromCrest < -9 || fromCrest > 34 || wave.height < .002) {
    return;
  }

  // the front gets steeper until it breaks; the back is long and gentle
  float frontLength =
      mix(mix(5.5, fullHeight + .25, smooth(-16., 0., wave.pastBreak)), 1.25 * wave.height + .12, broken);
  float backLength = mix(2. + 3. * fullHeight, 3.2 + 1.2 * fullHeight, broken);
  float shape;
  if (fromCrest < 0) {
    float rise = saturate(1 + fromCrest / frontLength);
    shape = rise * rise * (3 - 2 * rise);
  } else {
    float along = fromCrest / backLength;
    shape = exp(-along * along / (along + .30));
  }
  float height = wave.height * shape;
  float shift = 0;
  if (fromCrest < 0) {
    float along = (fromCrest / frontLength + 1.35) / .6;
    height -= .10 * wave.height * exp(-along * along);
  }

  // the face hollows, the lip leans out, is thrown, and falls
  shift -= (fromCrest < 0 ? 4 * shape * (1 - shape) : 0) * .20 * wave.height * smooth(-5., 0., wave.pastBreak) *
           (1 - broken);
  float lip = pow(
      fromCrest < 0 ? smooth(-.5 * frontLength, 0., fromCrest) : smooth(1.1 * fullHeight + .05, 0., fromCrest), 1.6);
  float lipTime = clamp(wave.sinceBreak, -.9, wave.fallTime);
  float landed = exp(-max(wave.sinceBreak - wave.fallTime, 0.) / .16);
  shift +=
      lip * landed *
      (lipTime < 0 ? .22 * fullHeight * smooth(-.9, 0., lipTime) : .22 * fullHeight + lipTime * 2.9 * sqrt(fullHeight));
  if (lipTime > 0) {
    height -= lip * landed * 4.9 * lipTime * lipTime;
  }

  // white water: a rough tumbling front, dying away behind
  float reach = fromCrest < 0 ? smooth(-frontLength * 1.30, -frontLength * .85, fromCrest)
                              : exp(-fromCrest / (.9 + 1.5 * fullHeight));
  float white =
      max(reach * smooth(wave.fallTime * .55, wave.fallTime * 1.05, wave.sinceBreak) * smooth(-2., .3, wave.crest),
          .75 * lip * smooth(-.22, .15, wave.sinceBreak) * smooth(wave.fallTime + .6, wave.fallTime, wave.sinceBreak));
  if (white > .01) {
    float lumps = 1 / (.30 * wave.height + .10);
    float churn = time * 2.1;
    float3 point = float3(y * lumps, fromCrest * lumps + churn * .9, number * 7. + churn * .6);
    float lump = noise3(point) - .42 + .5 * (noise3(point * 2.13 + 3.) - .5) + .25 * (noise3(point * 4.3 + 9.) - .5);
    height +=
        lump * wave.height * .62 * white * (fromCrest < 0 ? smooth(-frontLength, -frontLength * .5, fromCrest) : 1.);
    shift += (noise3(point * .9 + 20.) - .45) * wave.height * .55 * white;
  }
  if (white > water.fresh) {
    water.fresh = white;
    water.fromCrest = fromCrest;
  }
  water.speed = max(water.speed, white * 2 * sqrt(max(wave.crest, 0.) + 4) / waveSpeed);
  water.thin = max(water.thin, smooth(.35, 1., shape) * smooth(-9., -.5, wave.pastBreak) *
                                   smooth(wave.fallTime + .5, wave.fallTime * .8, wave.sinceBreak) *
                                   saturate(wave.height * 2.2));
  water.crestHeight = max(water.crestHeight, height);
  water.height += height;
  water.shift += shift;
}

inline float pushForward(float phase) {
  return phase < .12 ? smooth(0., .12, phase) : 1 - pow((phase - .12) / .88, .85);
}

// the water at a spot `dist` metres out: the sum of all waves near it
inline Surf surf(float dist, float y, float time) {
  Surf water = {0, 0, 0, 0, 0, 9, 0, 0, 0};
  float landingTime = time + travelTime(max(dist, 0.));
  float newest = floor(landingTime / wavePeriod);
  float lastFront = -1e6;
  float nextFront = 1e6;
  float lastSize = 0;
  for (int back = -1; back < 3; back++) {
    float number = newest - float(back);
    Swell wave = swell(number, y, time);
    if (wave.arrives <= landingTime) {
      if (wave.arrives > lastFront) {
        lastFront = wave.arrives;
        lastSize = wave.size;
      }
    } else {
      nextFront = min(nextFront, wave.arrives);
    }
    addWave(water, wave, dist, y, number, time);
  }
  {
    Swell wave = swell(newest + 2, y, time);
    if (wave.arrives > landingTime) {
      nextFront = min(nextFront, wave.arrives);
    }
    addWave(water, wave, dist, y, newest + 2, time);
  }
  float interval = max(nextFront - lastFront, 1.);
  float phase = (landingTime - lastFront) / interval;
  float reach = (.7 + 1.1 * lastSize) * smooth(95., 25., dist);
  water.drift = reach * pushForward(phase);
  float speed = (reach * pushForward(phase + .05 / interval) - water.drift) / .05;
  if (dist < 6) {
    water.drift = mix(water.drift, .75 * max(swash(y, time) + 1., 0.), smooth(6., 0., dist));
  }
  water.speed = max(water.speed, 0.) > .05 ? mix(speed, water.speed, saturate(water.fresh * 1.5)) : speed;

  // wind chop on top
  float chop = smooth(3., 40., dist);
  if (chop > 0) {
    float along = -dist;
    float height = 0;
    height += .030 * sin(along * 1.05 + y * .33 - time * 3.3);
    height += .024 * sin(along * 1.62 - y * .71 - time * 4.2 + 1.);
    height += .017 * sin(along * 2.5 + y * 1.3 - time * 5.3 + 4.);
    height += .05 * sin(along * .41 + y * .17 - time * 2.0 + 2.);
    water.height += height * chop * (.5 + noise2(float2(along, y) * .08));
  }
  return water;
}

// ---- the sheet of water the waves are drawn on: its rows ride along with each crest, so every lip gets a fine mesh
struct SurfVertex {
  packed_float3 place;
  float inland; // metres from the waterline, negative out at sea
  float4 water; // fresh, old, speed, thin (see Surf)
  float4 more;  // fromCrest, drift, crestHeight
};

constant int surfColumns = 520; // columns
constant int rowsPerWave = 44;  // rows for each wave
constant int wavesShown = 7;    // waves
constant int surfRows = 309;    // rows in all

kernel void shapeWaves(uint2 at [[thread_position_in_grid]], device SurfVertex *out [[buffer(1)]],
                       constant Frame &frame [[buffer(0)]], constant float *shoreline [[buffer(5)]],
                       texture2d<float> heights [[texture(0)]], texture2d<float> wakeMap [[texture(1)]]) {
  float across = float(at.x) / float(surfColumns - 1) * 2 - 1;
  float y = clamp(frame.eye.y + 7.68 * sinh(across * 4.2), -255.9, 255.9);
  float time = frame.time.x;
  int wave = min(int(at.y) / rowsPerWave, wavesShown - 1);
  float within = (float(int(at.y) - wave * rowsPerWave)) / float(rowsPerWave);
  float number = floor(time / wavePeriod) - 1 + float(wave);

  // each wave gets the water from halfway to the wave before it up to halfway to the one behind
  float arrival0 = arrival(number - 1, y);
  float arrival1 = arrival(number, y);
  float arrival2 = arrival(number + 1, y);
  float nearEnd = distanceAfter(.5 * (arrival0 + arrival1) - time);
  float farEnd = distanceAfter(.5 * (arrival1 + arrival2) - time);
  Swell it = swell(number, y, time);
  float fullHeight = .95 * it.size;
  float frontLength = 1.35 * mix(mix(5.5, fullHeight + .25, smooth(-16., 0., it.pastBreak)), 1.25 * it.height + .12,
                                 smooth(it.fallTime * .6, it.fallTime + .5, it.sinceBreak));
  float frontStart = max(it.crest - frontLength, nearEnd);
  float backEnd = min(it.crest + 1.3 + fullHeight, farEnd);
  float dist;

  // most rows go where the wave is steep
  if (within < .16) {
    dist = mix(nearEnd, frontStart, within / .16);
  } else if (within < .50) {
    dist = mix(frontStart, it.crest, (within - .16) / .34);
  } else if (within < .72) {
    dist = mix(it.crest, backEnd, (within - .5) / .22);
  } else {
    dist = mix(backEnd, farEnd, (within - .72) / .28);
  }
  dist = clamp(dist, 1., 128.);
  Surf water = surf(dist, y, time);
  float x = shoreX(shoreline, y) - dist;
  float z = max(water.height, -.03 * dist + .006);
  float2 inPatch = (float2(x + water.shift, y) - frame.misc.zw) / 12.8;
  if (all(inPatch > .01) && all(inPatch < .99)) {
    z += wakeMap.sample(clampLinear, inPatch, level(0)).r;
  }
  SurfVertex point;
  point.place = float3(x + water.shift, y, z);
  point.inland = -dist;
  point.water = float4(water.fresh, water.old, water.speed, water.thin);
  point.more = float4(water.fromCrest, water.drift, water.crestHeight, 0);
  out[at.y * surfColumns + at.x] = point;
}

// ---- foam, drawn once as a repeating patch: a web of thick and thin threads round open holes, at three sizes
inline float3 foamThreads(float2 place, int count, uint seed) {
  float2 grid = place * float(count);
  int2 cell = int2(floor(grid));
  float2 part = grid - floor(grid);
  float nearest = 9;
  float second = 9;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      int2 neighbour = cell + int2(x, y);
      int2 wrapped = ((neighbour % count) + count) % count;
      uint number = scramble(uint(wrapped.x) * 73856093u ^ uint(wrapped.y) * 19349663u ^ seed);
      float2 toCenter = float2(x, y) + float2(float(number >> 8) / 16777216., random(number + 17u)) - part;
      float dist = length(toCenter) - .42 * random(number + 31u);
      if (dist < nearest) {
        second = nearest;
        nearest = dist;
      } else if (dist < second) {
        second = dist;
      }
    }
  }
  return float3(nearest, second, second - nearest);
}

// noise that fits together at its edges
inline float tiledNoise(float2 place, int count, uint seed) {
  float2 grid = place * float(count);
  float2 whole = floor(grid);
  float2 part = grid - whole;
  part = part * part * (3 - 2 * part);
  int2 cell = int2(whole);
#define cornerValue(stepX, stepY)                                                                                      \
  random(uint((((cell.x + stepX) % count) + count) % count) * 73856093u ^                                              \
         uint((((cell.y + stepY) % count) + count) % count) * 19349663u ^ seed)
  return mix(mix(cornerValue(0, 0), cornerValue(1, 0), part.x), mix(cornerValue(0, 1), cornerValue(1, 1), part.x),
             part.y);
}

kernel void makeFoam(uint2 at [[thread_position_in_grid]], texture2d<float, access::write> out [[texture(0)]]) {
  float2 place = (float2(at) + .5) / 1024;
  float2 warp = float2(tiledNoise(place, 9, 1), tiledNoise(place, 9, 2)) - .5;
  float2 fineWarp = float2(tiledNoise(place, 31, 3), tiledNoise(place, 31, 4)) - .5;
  float patches = .5 * tiledNoise(place, 6, 5) + .3 * tiledNoise(place, 14, 6) + .2 * tiledNoise(place, 34, 7);
  float fine = .6 * tiledNoise(place, 70, 8) + .4 * tiledNoise(place, 170, 9);
  float big = foamThreads(place + warp * .085 + fineWarp * .018, 8, 11).z;
  float medium = foamThreads(place + warp * .05 + fineWarp * .022, 25, 12).z;
  float small = foamThreads(place + fineWarp * .012, 84, 13).z;
  float bigThreads = 1 - smooth(0., .62 + .35 * (patches - .5), big);
  float mediumThreads = 1 - smooth(0., .75, medium);
  float smallThreads = 1 - smooth(0., .8, small);
  out.write(float4(saturate(bigThreads * .80 + .28 * (patches - .35) + .10 * mediumThreads),
                   saturate(mediumThreads * .85 + .2 * (fine - .4)), smallThreads,
                   saturate(.65 * patches + .35 * fine)),
            at);
}
