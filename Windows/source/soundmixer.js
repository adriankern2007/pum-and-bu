// Makes the samples of every sound, 48000 times a second, on the browser's sound thread (an "audio worklet").
// sound.js decides what there is to hear and sends it here: short sounds ("voices"), and the levels of the sounds that
// never stop. (On the Mac this is `render` in Sound.swift.)

'use strict';

const VOICE_COUNT = 56; // short sounds at the same time
const VOICE_SIZE = 40; // numbers that describe one

/** What the numbers of a voice mean. */
const SLOT = {
  on: 0, // 0: this voice is free
  kind: 1, // 0 a tone, 1 noise
  clock: 2, // seconds since it started (negative: starts later)
  attack: 3, // seconds to swell …
  decay: 4, // … and to fade
  volume: 5,
  left: 6,
  right: 7,
  echo: 8, // how much of it goes into the echo
  points: 9, // up to 6 points of a gliding pitch
  times: 10,
  pitches: 16,
  phase: 22,
  overtonePhase: 23,
  low: 24, // memory of the noise filter
  band: 25,
  cutoff: 26, // filter: pitch, how narrow, keep only a band
  sharpness: 27,
  isBand: 28,
  overtone: 29,
  tremor: 30, // a trembling volume
  tremorDepth: 31,
  smoothed: 32,
  isSine: 34, // a pure tone; otherwise a triangle, which is reedier
};

/** The sounds that never stop. "Pan" is left (-1) to right (1). */
const CHANNEL = {
  crash: 0, wash: 1, rumble: 2, surfTone: 3, wind: 4, hiss: 5, creek: 6, creekPan: 7, rustle: 8, rustlePan: 9, surfPan: 10,
  master: 11,
};
const CHANNEL_COUNT = 12;

const FULL_TURN = 6.2832;

class Mixer {
  constructor(rate) {
    this.rate = rate; // samples per second
    this.voices = new Float32Array(VOICE_COUNT * VOICE_SIZE);
    this.want = new Float32Array(CHANNEL_COUNT); // levels to reach; `now` follows them smoothly
    this.want[CHANNEL.master] = 1;
    this.now = new Float32Array(CHANNEL_COUNT);
    this.randomState = 0x9E3779B9;
    this.memory = new Float32Array(64); // what the filters of the steady sounds remember
    // the echo: twelve loops that feed the sound back, of odd lengths that share no rhythm, or the echo would ring
    this.loops = [1687, 1933, 2137, 2381, 2621, 2879, 3121, 3389, 347, 113, 367, 131].map(
      (length) => new Float32Array(Math.trunc(length * rate / 48000)));
    this.loopAt = new Int32Array(12);
    this.loopSmooth = new Float32Array(12);
    // the filter amounts that belong to some fixed pitches
    this.amounts = {};
    for (const pitch of [45, 130, 300, 500, 900, 2200, 5200, 8000]) {
      this.amounts[pitch] = this.amountFor(pitch);
    }
  }

  amountFor(pitch) {
    return 1 - Math.exp(-FULL_TURN * pitch / this.rate);
  }

  /** 0 to 1, much faster than Math.random */
  random() {
    let state = this.randomState;
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    this.randomState = state;
    return (state >>> 8) / 16777216;
  }

  /** takes over a new short sound, if a voice is free */
  add(voice) {
    for (let start = 0; start < this.voices.length; start += VOICE_SIZE) {
      if (this.voices[start + SLOT.on] === 0) {
        this.voices.set(voice, start);
        return;
      }
    }
  }

  /** a filter that lets low sounds through; `slot` says where it keeps its memory */
  lowPass(slot, sound, amount) {
    const { memory } = this;
    memory[slot] += (sound - memory[slot]) * amount;
    return memory[slot];
  }

  /** the creek: many small resonances, always changing */
  creekSound(noise, step) {
    const { memory, amounts } = this;
    const trickle = this.lowPass(16, noise - this.lowPass(17, noise, amounts[500]), amounts[2200]);
    memory[40] -= step;
    if (memory[40] < 0) {
      memory[40] = 0.02 + 0.09 * this.random();
      memory[41] = this.random();
    }
    memory[42] -= step;
    if (memory[42] < 0) {
      memory[42] = 0.015 + 0.06 * this.random();
      memory[43] = this.random();
    }
    memory[20] += (memory[41] - memory[20]) * step * 38;
    memory[21] += (memory[43] - memory[21]) * step * 55;
    const sum = this.resonance(22, 620 * (0.55 + 1.3 * memory[20]), trickle, step) * 0.7
      + this.resonance(24, 1050 * (0.55 + 1.3 * memory[21]), trickle, step) * 0.5
      + this.resonance(26, 1720 * (0.55 + 1.3 * memory[20]), trickle, step) * 0.5;
    return (sum * 0.75 + trickle * 0.45) * this.now[CHANNEL.creek];
  }

  resonance(slot, pitch, trickle, step) {
    const { memory } = this;
    const tuning = 2 * Math.sin(Math.PI * Math.min(0.24, pitch * step));
    memory[slot] += tuning * memory[slot + 1];
    const high = trickle * 0.5 - memory[slot] - 0.30 * memory[slot + 1];
    memory[slot + 1] += tuning * high;
    return memory[slot + 1];
  }

  /** the pitch of a gliding tone at this time */
  pitchAt(start, time) {
    const { voices } = this;
    const points = voices[start + SLOT.points];
    const times = start + SLOT.times;
    const pitches = start + SLOT.pitches;
    if (time < voices[times]) {
      return voices[pitches];
    }
    for (let point = 1; point < points; point++) {
      if (time < voices[times + point]) {
        const before = voices[times + point - 1];
        const part = (time - before) / Math.max(1e-4, voices[times + point] - before);
        return voices[pitches + point - 1] * (voices[pitches + point] / voices[pitches + point - 1]) ** part;
      }
    }
    return voices[pitches + points - 1];
  }

  /** the next sample of one voice, before it is spread over left, right and echo */
  voiceSample(start, step) {
    const { voices } = this;
    voices[start + SLOT.clock] += step;
    const time = voices[start + SLOT.clock];
    if (time < 0) {
      return 0;
    }
    const attack = voices[start + SLOT.attack];
    const decay = voices[start + SLOT.decay];
    if (time > attack + decay) {
      voices[start + SLOT.on] = 0;
      return 0;
    }
    let loudness = time < attack ? time / attack : Math.exp(-5.521461 * (time - attack) / decay); // down to 0.4 %
    loudness *= voices[start + SLOT.volume];
    if (voices[start + SLOT.tremorDepth] > 0) {
      const wave = 0.5 + 0.5 * Math.sin(FULL_TURN * voices[start + SLOT.tremor] * time);
      loudness *= 1 - voices[start + SLOT.tremorDepth] * wave;
    }
    if (voices[start + SLOT.kind] === 0) {
      return this.tone(start, time, step) * loudness;
    }
    // filtered noise
    const tuning = 2 * Math.sin(Math.PI * Math.min(0.24, voices[start + SLOT.cutoff] * step));
    voices[start + SLOT.low] += tuning * voices[start + SLOT.band];
    const high = this.random() * 2 - 1 - voices[start + SLOT.low]
      - voices[start + SLOT.band] / Math.max(0.4, voices[start + SLOT.sharpness]);
    voices[start + SLOT.band] += tuning * high;
    return voices[start + (voices[start + SLOT.isBand] > 0 ? SLOT.band : SLOT.low)] * loudness;
  }

  tone(start, time, step) {
    const { voices } = this;
    const pitch = this.pitchAt(start, time);
    voices[start + SLOT.phase] += pitch * step;
    voices[start + SLOT.phase] -= Math.floor(voices[start + SLOT.phase]);
    voices[start + SLOT.overtonePhase] += pitch * 2.01 * step;
    voices[start + SLOT.overtonePhase] -= Math.floor(voices[start + SLOT.overtonePhase]);
    const part = voices[start + SLOT.phase];
    const basic = voices[start + SLOT.isSine] > 0 ? Math.sin(FULL_TURN * part) : 4 * Math.abs(part - 0.5) - 1;
    const sound = basic + voices[start + SLOT.overtone] * Math.sin(FULL_TURN * voices[start + SLOT.overtonePhase]);
    voices[start + SLOT.smoothed] += (sound - voices[start + SLOT.smoothed])
      * (1 - Math.exp(-FULL_TURN * voices[start + SLOT.cutoff] * step));
    return voices[start + SLOT.smoothed];
  }

  /** moves on by one place in a loop of the echo */
  advance(loop) {
    this.loopAt[loop] = this.loopAt[loop] + 1 === this.loops[loop].length ? 0 : this.loopAt[loop] + 1;
  }

  /** blurs the echo, so that no single repeats can be heard */
  smear(loop, sound) {
    const line = this.loops[loop];
    const at = this.loopAt[loop];
    const delayed = line[at];
    const fedBack = sound + delayed * 0.5;
    line[at] = fedBack;
    this.advance(loop);
    return delayed - fedBack * 0.5;
  }

  /** fills both lists with the next samples */
  render(outLeft, outRight) {
    const { now, want, voices, amounts, loops, loopAt, loopSmooth } = this;
    const step = 1 / this.rate;
    const glide = 1 - Math.exp(-step * 7);
    const surfAmount = this.amountFor(Math.min(9000, Math.max(200, want[CHANNEL.surfTone])));
    for (let sample = 0; sample < outLeft.length; sample++) {
      for (let channel = 0; channel < CHANNEL_COUNT; channel++) {
        now[channel] += (want[channel] - now[channel]) * glide;
      }
      const noise1 = this.random() * 2 - 1;
      const noise2 = this.random() * 2 - 1;
      const noise3 = this.random() * 2 - 1;

      // surf: a deep roar under a hiss that swells as each wave falls
      const crash = now[CHANNEL.crash];
      const deep = this.lowPass(1, this.lowPass(0, noise1, amounts[130]), amounts[130]) * 5;
      const boom = this.lowPass(2, noise1, amounts[45]) * 6;
      const roar = deep * crash * 1.5 + (deep * 0.7 + boom * 0.4) * now[CHANNEL.rumble];
      const hiss = this.lowPass(3, noise2 - this.lowPass(4, noise2, amounts[500]), surfAmount) * crash * 0.60
        + this.lowPass(5, noise3 - this.lowPass(6, noise3, amounts[2200]), surfAmount) * now[CHANNEL.wash];
      const surfPan = now[CHANNEL.surfPan];
      const surfLeft = (roar + hiss) * (1 - 0.45 * Math.max(0, surfPan));
      const surfRight = (roar + hiss * 0.9 + this.lowPass(7, noise1, amounts[900]) * crash * 0.3)
        * (1 + 0.45 * Math.min(0, surfPan));

      // wind, and needles hissing in it
      const windLeft = this.lowPass(9, this.lowPass(8, noise2, amounts[300]), amounts[300]) * 3.4;
      const windRight = this.lowPass(11, this.lowPass(10, noise3, amounts[300]), amounts[300]) * 3.4;
      const needlesLeft = this.lowPass(12, noise1 - this.lowPass(13, noise1, amounts[5200]), amounts[8000]);
      const needlesRight = this.lowPass(14, noise2 - this.lowPass(15, noise2, amounts[5200]), amounts[8000]);
      const forestLeft = windLeft * now[CHANNEL.wind] + needlesLeft * now[CHANNEL.hiss];
      const forestRight = windRight * now[CHANNEL.wind] + needlesRight * now[CHANNEL.hiss];

      const creek = now[CHANNEL.creek] > 0.002 ? this.creekSound(noise3, step) : 0;
      const creekPan = now[CHANNEL.creekPan];

      // leaves brushing past
      const rustle = this.lowPass(30, noise2 - this.lowPass(31, noise2, amounts[2200]), amounts[8000])
        * now[CHANNEL.rustle] * (0.55 + 0.9 * Math.abs(this.lowPass(32, noise3, amounts[130]) * 4));
      const rustlePan = now[CHANNEL.rustlePan];

      let left = surfLeft + forestLeft + creek * (1 - Math.max(0, creekPan)) + rustle * (1 - Math.max(0, rustlePan));
      let right = surfRight + forestRight + creek * (1 + Math.min(0, creekPan)) + rustle * (1 + Math.min(0, rustlePan));
      let echo = creek * 0.08;
      for (let start = 0; start < voices.length; start += VOICE_SIZE) {
        if (voices[start + SLOT.on] !== 0) {
          const sound = this.voiceSample(start, step);
          left += sound * voices[start + SLOT.left];
          right += sound * voices[start + SLOT.right];
          echo += sound * voices[start + SLOT.echo];
        }
      }

      // trees all round give everything a long, soft tail
      let echoLeft = 0;
      let echoRight = 0;
      for (let loop = 0; loop < 8; loop++) {
        const line = loops[loop];
        const at = loopAt[loop];
        const delayed = line[at];
        loopSmooth[loop] += (delayed - loopSmooth[loop]) * 0.42;
        line[at] = echo * 0.22 + loopSmooth[loop] * 0.80;
        this.advance(loop);
        if (loop % 2 === 0) {
          echoLeft += delayed;
        } else {
          echoRight += delayed;
        }
      }
      left += this.smear(9, this.smear(8, echoLeft)) * 0.8;
      right += this.smear(11, this.smear(10, echoRight)) * 0.8;

      const master = now[CHANNEL.master] * 0.85;
      left *= master;
      right *= master;
      outLeft[sample] = left / (1 + Math.abs(left) * 0.35);
      outRight[sample] = right / (1 + Math.abs(right) * 0.35);
    }
  }
}

// only on the sound thread; tests use the class above directly
if (typeof registerProcessor === 'function') {
  registerProcessor('mixer', class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.mixer = new Mixer(sampleRate);
      this.port.onmessage = ({ data }) => {
        this.mixer.want.set(data.want);
        data.voices.forEach((voice) => this.mixer.add(voice));
      };
    }

    process(inputs, [[left, right]]) {
      this.mixer.render(left, right ?? left);
      return true;
    }
  });
}
