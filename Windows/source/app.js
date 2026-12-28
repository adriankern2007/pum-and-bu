// The window: starts everything, draws a new picture whenever the screen is ready for one, reads keys, mouse and game
// controllers, and shows the few words on screen. (The Mac version of this file is App.swift.)
//
// Settings can be added to the address of the page, for example index.html?go=106,-39,190&prof
//   go=x,y,direction   begin somewhere else        who=1    begin as Pum         mute    no sound
//   size=0…11          fixed sharpness (0 is best)  prof     show how fast it runs, and what takes how long

'use strict';

const byId = (name) => document.getElementById(name);

// ---------------------------------------------------------------- when something goes wrong

/** stops the game and says what happened, in plain words first and with the details for whoever wants to fix it */
function reportProblem(error) {
  console.error(error);
  if (!byId('problem').hidden) {
    return; // the first problem is usually the cause of all the others
  }
  const openedByHand = location.protocol === 'file:' && /could not be read|Worker/.test(error.message);
  byId('problem').hidden = false;
  byId('problem-words').textContent = openedByHand
    ? 'Please start the game with “Play Pum and Bu”, the file next to this one. This page alone isn’t allowed to read '
      + 'the game’s files.'
    : 'Something went wrong. Close the window and start the game again. If that doesn’t help, a newer driver for the '
      + 'graphics card often does.';
  byId('problem-details').textContent = error.stack ?? String(error);
  document.exitPointerLock();
  GameWindow.current?.stop();
}

window.addEventListener('error', (event) => reportProblem(event.error ?? new Error(event.message)));
window.addEventListener('unhandledrejection', (event) => reportProblem(event.reason));

// ---------------------------------------------------------------- how sharp the picture is

/**
 * Keeps the game smooth on fast and slow graphics cards: if the card can't keep up it draws fewer pixels, and if it has
 * time left, more, up to every single pixel of the window. When it draws fewer than the window has, the renderer builds
 * a sharp large picture from several small ones in a row; that is always a little softer than drawing all of them.
 */
class Sharpness {
  // how many million pixels to draw for each picture, from sharp to fast. The first is every pixel of a 4K screen
  static STEPS = [8.3, 6.1, 4.5, 3.3, 2.4, 1.75, 1.25, 0.9, 0.65, 0.46, 0.32, 0.22];
  static BEGIN = 7; // the step to begin with, before anything is known about the card
  static LARGEST = 8.3; // million pixels of the finished picture

  constructor() {
    this.isFixed = options.size !== undefined;
    this.step = this.isFixed ? clamp(Number(options.size), 0, Sharpness.STEPS.length - 1) : Sharpness.BEGIN;
    this.enough = 0; // the step that draws every pixel of this window; anything above it would be wasted
    this.best = 0; // steps above this one have proved too slow
    this.averageGap = 1 / 60; // seconds between two pictures lately
    this.slowFor = 0; // for how many seconds it has been too slow …
    this.roomFor = 0; // … or the card has had time left …
    this.steadyFor = 0; // … or it has just kept up
    this.patience = 6; // after so many steady seconds, try a sharper picture even if the card seems busy
    this.sinceSharper = 1e9; // seconds since it was last made sharper
  }

  /** size of the finished picture, and how much smaller the drawn one is */
  sizeFor(windowWidth, windowHeight) {
    const { STEPS, LARGEST } = Sharpness;
    const pixels = windowWidth * windowHeight / 1e6;
    this.enough = Math.max(0, STEPS.findLastIndex((step) => step >= Math.min(pixels, LARGEST)));
    if (!this.isFixed) {
      this.step = Math.max(this.step, this.enough);
    }
    const drawn = STEPS[this.step];
    // on slow cards the finished picture shrinks as well
    const finished = Math.min(pixels, LARGEST, Math.max(drawn * 3, Math.min(drawn * 5, 3.4)));
    const shrink = Math.sqrt(finished / pixels);
    return {
      width: Math.max(320, Math.trunc(windowWidth * shrink) & ~7),
      height: Math.max(200, Math.trunc(windowHeight * shrink) & ~7),
      quality: clamp(Math.sqrt(drawn / finished), 0.4, 1),
    };
  }

  /**
   * Called for every picture. graphicsMs: until the graphics card had finished it; gap: seconds since the one before;
   * normalGap: what it would be if everything kept up with the screen.
   */
  watch(graphicsMs, gap, normalGap) {
    this.averageGap = mix(this.averageGap, gap, 0.05);
    if (this.isFixed) {
      return;
    }
    const allowedMs = normalGap * 1000;
    // if the graphics card is done quickly, something else holds things up, and fewer pixels wouldn't help
    const isOnTime = this.averageGap < normalGap * 1.05;
    const isTooSlow = !isOnTime && graphicsMs > allowedMs * 0.9;
    const count = (seconds, isSo) => (isSo ? seconds + gap : Math.max(0, seconds - gap * 2));
    this.slowFor = this.slowFor < 0 ? this.slowFor + gap : count(this.slowFor, isTooSlow);
    this.roomFor = count(this.roomFor, isOnTime && graphicsMs < allowedMs * 0.68);
    this.steadyFor = count(this.steadyFor, isOnTime);
    this.sinceSharper += gap;

    if (this.slowFor > 0.9 && this.step < Sharpness.STEPS.length - 1) {
      this.makeFaster();
    } else if (this.step > Math.max(this.best, this.enough)) {
      // Some computers report every picture late, so the card seems busier than it is. The only way to find out
      // is to try: if that turns out too slow, it goes back and doesn't try again.
      if (this.roomFor > 1.5 || this.steadyFor > this.patience) {
        this.makeSharper(graphicsMs, allowedMs);
      }
    } else if (this.roomFor > 8 && graphicsMs < allowedMs * 0.45) {
      this.best = 0; // what was too much a while ago may be fine by now
    }
  }

  makeFaster() {
    if (this.sinceSharper < 15) {
      this.best = this.step + 1; // that was too much: don't try it again
    }
    this.step += 1;
    this.patience = 60;
    this.startCounting();
  }

  /** straight to the sharpest step that should still be fast enough, or at least one step up */
  makeSharper(graphicsMs, allowedMs) {
    const { STEPS } = Sharpness;
    const expectedMs = (step) => graphicsMs * STEPS[step] / STEPS[this.step];
    let step = Math.max(this.best, this.enough);
    while (step < this.step - 1 && expectedMs(step) > allowedMs * 0.7) {
      step += 1;
    }
    this.step = step;
    this.sinceSharper = 0;
    this.patience = Math.min(this.patience, 3);
    this.startCounting();
  }

  /** after a change the measurements need a moment to settle */
  startCounting() {
    this.slowFor = -1.5;
    this.roomFor = 0;
    this.steadyFor = 0;
  }
}

// ---------------------------------------------------------------- keys, mouse and controllers

/** Everything you press, move and scroll. `read` hands it to the game once per picture. */
class Controls {
  constructor(canvas) {
    this.canvas = canvas;
    this.held = new Set(); // keys that are down right now, by their place on the keyboard
    this.tapped = new Input(); // pressed since the last picture
    this.look = [0, 0];
    this.zoom = 0;
    this.padHeld = {}; // buttons of the game controller
    this.isCaught = false; // the mouse belongs to the game; Esc gives it back
    this.onCatch = () => {}; // (caught or not)
    this.onAnyPress = () => {};
    this.onMute = () => {};
    this.onFullScreen = () => {};
    this.onSpeed = () => {};

    window.addEventListener('keydown', (event) => this.keyDown(event));
    window.addEventListener('keyup', (event) => this.held.delete(event.code));
    window.addEventListener('blur', () => this.letGo());
    window.addEventListener('contextmenu', (event) => event.preventDefault());
    window.addEventListener('wheel', (event) => {
      event.preventDefault(); // or the page would grow and shrink
      this.zoom += clamp(event.deltaY, -300, 300) * 0.0012;
    }, { passive: false });
    canvas.addEventListener('mousedown', () => {
      this.onAnyPress();
      this.catchMouse();
    });
    document.addEventListener('mousemove', (event) => {
      if (this.isCaught) {
        this.look[0] += event.movementX * 0.0030;
        this.look[1] += event.movementY * 0.0030;
      }
    });
    document.addEventListener('pointerlockchange', () => {
      this.isCaught = document.pointerLockElement === canvas;
      this.look = [0, 0];
      if (!this.isCaught) {
        this.held.clear();
      }
      this.onCatch(this.isCaught);
    });
  }

  keyDown(event) {
    if (event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    const isGameKey = /^(Key[A-Z]|Arrow|Space|Tab|Shift)/.test(event.code);
    if (isGameKey) {
      event.preventDefault();
    }
    this.onAnyPress();
    if (event.repeat) {
      return;
    }
    this.held.add(event.code);
    if (event.code === 'Space') {
      this.tapped.jump = true;
    } else if (event.code === 'Tab' || event.code === 'KeyQ') {
      this.tapped.swap = true;
    } else if (event.code === 'KeyE') {
      this.tapped.play = true; // eat, or play
    } else if (event.code === 'KeyR') {
      this.tapped.sniff = true;
    } else if (event.code === 'KeyF') {
      this.onFullScreen();
    } else if (event.code === 'KeyM') {
      this.onMute();
    } else if (event.code === 'KeyP') {
      this.onSpeed();
    }
  }

  /** holds the pointer while you play. The browser gives it back on Esc, and when another window comes forward */
  catchMouse() {
    if (!this.isCaught) {
      // it refuses for a second after Esc; then a second click does it
      this.canvas.requestPointerLock()?.catch?.(() => {});
    }
  }

  letGo() {
    this.held.clear();
    document.exitPointerLock();
  }

  /** everything since the last picture */
  read(seconds) {
    const input = this.tapped;
    this.tapped = new Input();
    const isDown = (...codes) => (codes.some((code) => this.held.has(code)) ? 1 : 0);
    const stick = [
      isDown('KeyD', 'ArrowRight') - isDown('KeyA', 'ArrowLeft'), isDown('KeyW', 'ArrowUp') - isDown('KeyS', 'ArrowDown')];
    const length = Math.max(1, Math.hypot(...stick));
    input.stick = [stick[0] / length, stick[1] / length];
    input.run = isDown('ShiftLeft', 'ShiftRight') > 0;
    input.held = isDown('Space') > 0;
    input.look = this.look;
    input.zoom = this.zoom;
    this.look = [0, 0];
    this.zoom = 0;
    const pad = navigator.getGamepads?.().find((one) => one?.connected && one.mapping === 'standard');
    if (pad) {
      this.readPad(pad, input, seconds);
    }
    return input;
  }

  /** a game controller, with the names of an Xbox controller */
  readPad({ axes, buttons }, input, seconds) {
    /** ignores tiny movements: sticks never rest exactly in the middle */
    const withoutDrift = (x, y) => {
      const length = Math.hypot(x, y);
      const strength = length < 0.14 ? 0 : Math.min(1, (length - 0.14) / 0.8) / length;
      return [x * strength, y * strength];
    };
    const [walkX, walkY] = withoutDrift(axes[0], -axes[1]);
    const [lookX, lookY] = withoutDrift(axes[2], axes[3]);
    if (walkX !== 0 || walkY !== 0) {
      input.stick = [walkX, walkY];
    }
    const pace = Math.hypot(lookX, lookY) * seconds * 2.6;
    input.look = [input.look[0] + lookX * pace, input.look[1] + lookY * pace];
    const [A, B, X, Y, LEFT_SHOULDER, LEFT_TRIGGER, RIGHT_TRIGGER, UP, DOWN] = [0, 1, 2, 3, 4, 6, 7, 12, 13];
    const isPressed = (number) => buttons[number]?.pressed || buttons[number]?.value > 0.3;
    const justPressed = (number) => {
      const before = this.padHeld[number];
      this.padHeld[number] = isPressed(number);
      return isPressed(number) && !before;
    };
    input.run ||= isPressed(RIGHT_TRIGGER) || isPressed(B);
    input.jump ||= justPressed(A);
    input.held ||= isPressed(A);
    input.swap ||= justPressed(Y);
    input.play ||= justPressed(X);
    const shoulder = justPressed(LEFT_SHOULDER);
    const trigger = justPressed(LEFT_TRIGGER);
    input.sniff ||= shoulder || trigger;
    input.zoom += ((isPressed(DOWN) ? 1 : 0) - (isPressed(UP) ? 1 : 0)) * seconds;
  }
}

// ---------------------------------------------------------------- the window

class GameWindow {
  static current = null;
  static SMELLS = [
    'chanterelles', 'a big bolete', 'shrimp russulas', 'salmonberries', 'huckleberries', 'strawberries', 'sea lettuce',
    'sea beans'];

  constructor() {
    this.canvas = byId('picture');
    this.sharpness = new Sharpness();
    this.last = 0; // when the last picture was begun
    this.lastCall = 0; // when the browser last offered to draw one
    this.refreshGap = 1 / 60; // seconds between two pictures of the screen
    this.skipped = 0;
    this.isBusy = false; // still at work on the last picture
    this.isStopped = false;
    this.atWork = 0; // pictures the graphics card hasn't finished yet
    this.graphicsMs = 12; // how long it takes for one
    this.pictures = 0; // drawn so far
    this.showsSpeed = options.prof !== undefined; // P switches it on and off
    this.helpSeen = false;
    this.nextReminder = 0; // not before this time say "Space to get up" again
  }

  /** loads everything, showing how far it is */
  async start() {
    GameWindow.current = this;
    const graphics = await Graphics.start();
    this.graphics = graphics;
    graphics.device.onuncapturederror = ({ error }) => reportProblem(new Error(error.message));
    graphics.device.lost.then(({ message }) => reportProblem(new Error('The graphics card stopped working. ' + message)));
    const format = navigator.gpu.getPreferredCanvasFormat();
    this.surface = this.canvas.getContext('webgpu');
    this.surface.configure({ device: graphics.device, format, alphaMode: 'opaque' });
    graphics.shaders = await loadJSON('Assets/shaders.json');
    const assets = await Assets.load(graphics, 'Assets', (done) => this.showProgress(done * 0.8));
    this.engine = new Engine(graphics, assets, format);
    const drawing = this.engine.prepare('Assets');
    this.game = await Game.load(this.engine, assets);
    // the graphics driver translates the shaders. The first time that can take a while; after that it remembers them
    const counting = setInterval(() => this.showProgress(0.8 + 0.2 * graphics.compiled / graphics.asked), 100);
    await drawing;
    await graphics.ready();
    clearInterval(counting);
    this.showProgress(1);
    if (options.mute === undefined) {
      // a computer without a sound card can still play
      this.sound = await Sound.start().catch((error) => console.warn('no sound:', error));
    }
    if (options.who === '1') {
      this.game.who = 1;
    }
    if (options.go) {
      const [x, y, direction] = options.go.split(',').map(Number);
      this.game.go([x, y], direction * DEGREES);
    } else {
      this.game.start(0);
    }
    this.connect();
    this.fitPicture();
    byId('loading').classList.add('gone');
    this.setVisible('help', true);
    this.setVisible('pause', true);
    requestAnimationFrame((now) => this.tick(now));
  }

  /** ties keys, texts and events of the game together */
  connect() {
    const { game } = this;
    this.controls = new Controls(this.canvas);
    this.controls.onCatch = (caught) => this.setVisible('pause', !caught);
    this.controls.onAnyPress = () => this.sound?.wake();
    this.controls.onMute = () => this.sound?.mute();
    this.controls.onFullScreen = () => {
      const change = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
      change.catch(() => {});
    };
    this.controls.onSpeed = () => {
      this.showsSpeed = !this.showsSpeed;
      byId('speed').textContent = '';
    };
    window.addEventListener('resize', () => this.fitPicture());
    game.onSwap = (who) => this.show(who === 0 ? 'Bu' : 'Pum', 'name');
    game.onSmell = (kind) => this.show('Mmm… ' + GameWindow.SMELLS[kind], 'words');
    game.onFed = (who, kind) => {
      if (who === game.who) {
        this.show(game.food.kinds[kind].name, 'words');
      }
    };
  }

  stop() {
    this.isStopped = true;
    this.sound?.context.close();
  }

  // ---- words on the screen

  showProgress(done) {
    byId('bar').style.width = `${Math.round(done * 100)}%`;
  }

  setVisible(name, visible) {
    byId(name).classList.toggle('visible', visible);
  }

  /** words that come and go over the picture; look: 'name' (large) or 'words' */
  show(words, look) {
    const message = byId('message');
    message.textContent = words;
    message.className = look;
    message.getAnimations().forEach((animation) => animation.cancel());
    message.animate(
      [{ opacity: 0 }, { opacity: 1, offset: 0.12 }, { opacity: 1, offset: 0.65 }, { opacity: 0 }], { duration: 1900 });
  }

  // ---- the picture

  /** how many pixels to draw: depends on the window and on how fast the graphics card is */
  fitPicture() {
    const scaling = window.devicePixelRatio;
    const { width, height, quality } = this.sharpness.sizeFor(
      Math.max(1, this.canvas.clientWidth * scaling), Math.max(1, this.canvas.clientHeight * scaling));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.engine.quality = quality;
  }

  /** The browser calls this each time the screen is ready for a new picture: 60 times a second, on some screens more. */
  tick(now) {
    if (this.isStopped) {
      return;
    }
    requestAnimationFrame((next) => this.tick(next));
    const gap = clamp((now - this.lastCall) / 1000, 1 / 400, 1 / 30);
    this.lastCall = now;
    this.refreshGap = gap < this.refreshGap ? mix(this.refreshGap, gap, 0.2) : mix(this.refreshGap, gap, 0.005);
    // on a screen with 120 or 144 pictures a second, use every second one
    const every = Math.max(1, Math.round(1 / 62 / this.refreshGap));
    this.skipped += 1;
    // never let more than two pictures queue up, or the controls would feel sluggish
    if (this.isBusy || this.atWork >= 2 || this.skipped < every) {
      return;
    }
    this.skipped = 0;
    this.isBusy = true;
    this.makePicture(now / 1000, Math.min(every * this.refreshGap, 1 / 48)).catch(reportProblem).finally(() => {
      this.isBusy = false;
    });
  }

  /** 1. read keys and mouse, 2. let the game go one step on, 3. sound, 4. draw it */
  async makePicture(now, normalGap) {
    const { game, engine, canvas, graphics } = this;
    const seconds = this.last === 0 ? 1 / 60 : now - this.last;
    this.last = now;
    await game.sim.wait(); // the toys' thread has worked on this since the last picture
    const start = performance.now();
    const input = this.controls.read(seconds);
    const shot = game.frame(seconds, input);
    this.sound?.update(game, shot);
    this.updateWords(input, now);
    engine.render(shot, this.surface.getCurrentTexture().createView(), canvas.width, canvas.height);
    this.scriptMs = mix(this.scriptMs ?? 5, performance.now() - start, 0.05);
    this.pictures += 1;
    const sent = performance.now();
    this.atWork += 1;
    graphics.queue.onSubmittedWorkDone().then(() => {
      this.atWork -= 1;
      this.graphicsMs = mix(this.graphicsMs, performance.now() - sent, 0.1);
    });
    if (this.pictures > 120 && document.visibilityState === 'visible' && seconds < 0.5) {
      const { step } = this.sharpness;
      this.sharpness.watch(this.graphicsMs, seconds, normalGap);
      if (step !== this.sharpness.step) {
        this.fitPicture();
      }
    }
    if (this.showsSpeed && this.pictures % 30 === 0) {
      this.showSpeed();
    }
  }

  updateWords(input, now) {
    const { game } = this;
    if (game.moved > 3 && !this.helpSeen) {
      this.helpSeen = true;
      this.setVisible('help', false);
    }
    // it is lying down and you are trying to walk
    if (game.state[game.who].down && Math.hypot(...input.stick) > 0.1 && now > this.nextReminder) {
      this.nextReminder = now + 7;
      this.show('Space  to get up', 'words');
    }
    if (game.hint) {
      byId('hint').textContent = game.hint;
    }
    this.setVisible('hint', game.hint !== '');
  }

  /** P, or ?prof: how fast and how sharp it runs, and on which graphics card. ?prof also lists what takes longest */
  showSpeed() {
    const { sharpness, canvas, engine, graphics } = this;
    const windowSize = [canvas.clientWidth, canvas.clientHeight].map((length) => Math.round(length * devicePixelRatio));
    const share = 100 * engine.width * engine.height / (windowSize[0] * windowSize[1]);
    const times = { graphics: this.graphicsMs, script: this.scriptMs, toys: this.game.sim.ms };
    const { vendor, architecture, description } = graphics.adapter.info ?? {};
    const lines = [
      `${(1 / sharpness.averageGap).toFixed(0)} pictures a second`,
      `window ${windowSize.join(' x ')}, drawn ${engine.width} x ${engine.height}: ${share.toFixed(0)} % of its pixels`,
      Object.entries(times).map(([name, ms]) => `${name} ${ms.toFixed(1)} ms`).join(', '),
      `graphics card: ${[vendor, architecture, description].filter(Boolean).join(' ') || 'unknown'}`];
    const { timer } = this.graphics;
    if (timer) {
      const stages = Object.entries(timer.totals).sort((a, b) => b[1] - a[1]).slice(0, 14);
      lines.push(...stages.map(([name, total]) => `${name} ${(total / Math.max(1, timer.frames)).toFixed(2)} ms`));
    }
    byId('speed').textContent = lines.join('\n');
  }
}

if (options.tests === undefined) { // ?tests: tests/run.mjs starts what it needs by itself
  window.addEventListener('load', () => new GameWindow().start().catch(reportProblem));
}
