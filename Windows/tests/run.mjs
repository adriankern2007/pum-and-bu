// Tests the Windows version without opening a window. Needs Node.js 22 or later, and Chrome or Edge.
//
//   node run.mjs "../Pum and Bu" <folder for pictures> [walk] [beach] [meal] [forage] [climb] [sound] [stills] [keys]
//
// Without names it runs everything, two tests at a time. `stills` draws twelve places to compare with the Mac version's
//   PumAndBu --shot "s%.png" --w 960 --h 600 --n 24 --cam "…the same places…"

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openPage, pause } from './browser.mjs';

const [gameFolder, pictureFolder, ...names] = process.argv.slice(2);
mkdirSync(pictureFolder, { recursive: true });

const addressOf = (file, settings = '') => pathToFileURL(path.resolve(gameFolder, file)).href + settings;
const save = (name, letters) => writeFileSync(path.join(pictureFolder, name + '.png'), Buffer.from(letters, 'base64'));

const PLACES = [
  '80,-6,0.5,200,0', '150,-34,0.6,190,-4', '104,-39,0.5,-90,-8', '65.6,17.4,0.7,200,-5', '30,5,0.8,180,-6',
  '-2,12,0.8,170,-4', '-14,8,0.7,185,-3', '-20,-30,0.8,100,-5', '-24,40,0.6,200,-2', '-10,60,1.0,250,-6',
  '40,30,0.5,90,10', '120,-28,0.4,30,-15'];

/** loads the game without its window, runs a test and lists what went wrong on the way */
async function withoutWindow(test, width = 800, height = 500) {
  const page = await openPage(addressOf('index.html', '?tests'), { width, height });
  await page.run(readFileSync(path.join(import.meta.dirname, '../source/soundmixer.js'), 'utf8') + '; 0');
  await page.run(readFileSync(path.join(import.meta.dirname, 'tests.js'), 'utf8') + '; 0');
  const lines = [];
  try {
    lines.push(await page.run(`loadEverything(${width}, ${height})`));
    await test(page, lines);
  } catch (error) {
    lines.push('FAILED ' + String(error.stack).slice(0, 1200));
  }
  const problems = await page.run('[...new Set(problems)].slice(0, 5).join("\\n")');
  lines.push(problems ? 'PROBLEMS ' + problems : 'no problems');
  await page.close();
  return lines;
}

/** plays a script (see playScript in tests.js) and saves its pictures */
const playing = (name, script, details) => () => withoutWindow(async (page, lines) => {
  const results = await page.run(`playScript("${script}", ${JSON.stringify(details)})`);
  results.forEach(({ line, picture }, number) => {
    save(name + number, picture);
    lines.push(`${name}${number} ${line}`);
  });
});

/** presses real keys in the real page and says what each one did */
async function testKeys() {
  const page = await openPage(addressOf('index.html', '?mute&size=10'), { width: 1200, height: 750 });
  const lines = [];
  const game = (expression) => page.run(`(({ game, controls }) => ${expression})(GameWindow.current)`);
  const press = async (code, seconds = 0.05) => {
    await page.key(code, true);
    await pause(seconds);
    await page.key(code, false);
  };
  const place = () => game('game.state[game.who].center');
  const onScreen = () => page.run(
    "['help', 'hint', 'pause'].filter((name) => byId(name).classList.contains('visible')).join(' ') + ' | '"
    + "+ byId('hint').textContent + ' | ' + byId('message').textContent");
  try {
    await page.until("GameWindow.current?.pictures > 60 || !byId('problem').hidden");
    lines.push('started, on screen: ' + await onScreen());
    await page.photograph(path.join(pictureFolder, 'window0.png'));
    await page.mouse('mousePressed', 600, 400, { button: 'left', clickCount: 1 });
    await page.mouse('mouseReleased', 600, 400, { button: 'left', clickCount: 1 });
    await pause(0.5);
    lines.push(`click: mouse caught ${await game('controls.isCaught')}, on screen: ${await onScreen()}`);
    for (const code of ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp']) {
      const [x, y] = await place();
      await press(code, 1.2);
      const [newX, newY] = await place();
      const yaw = await game('game.yaw');
      const [ahead, aside] = [[Math.cos(yaw), Math.sin(yaw)], [Math.sin(yaw), -Math.cos(yaw)]].map(
        ([dirX, dirY]) => ((newX - x) * dirX + (newY - y) * dirY).toFixed(2));
      lines.push(`${code}: ahead ${ahead}, right ${aside}`);
      await pause(0.4);
    }
    const [, , before] = await place();
    let highest = 0;
    await press('Space');
    for (let i = 0; i < 12; i++) {
      await pause(0.05);
      highest = Math.max(highest, (await place())[2] - before);
    }
    lines.push(`Space: rose ${highest.toFixed(2)} m`);
    await pause(1);
    await game('game.sim.knock(game.who, 1)');
    await pause(2.5);
    const lying = await game('game.state[game.who].down');
    await press('KeyW', 0.8);
    const reminder = await onScreen();
    await press('Space');
    await pause(1.5);
    lines.push(`knocked over: lying ${lying}, on screen: ${reminder}; after Space lying ${await game('game.state[game.who].down')}`);
    const who = await game('game.who');
    await press('Tab');
    await pause(0.3);
    lines.push(`Tab: was ${who}, now ${await game('game.who')}, on screen: ${await onScreen()}`);
    const yaw = await game('game.yaw');
    for (let x = 610; x <= 800; x += 10) {
      await page.mouse('mouseMoved', x, 400);
    }
    await pause(0.2);
    lines.push(`mouse 200 to the right: turned ${((await game('game.yaw') - yaw) * 57.3).toFixed(0)} degrees`);
    await press('KeyR');
    await page.until('GameWindow.current.game.food.scent', 8);
    lines.push(`R: on screen: ${await onScreen()}`);
    // set it down next to the food it smells, and eat
    await game(`{ const spot = game.food.spots[game.food.scent.spot].place;
      const [x, y] = game.food.scent.path.at(-40);
      const [dx, dy] = normalize([x - spot[0], y - spot[1], 0]);
      game.sim.put(game.who, spot[0] + dx * 0.3, spot[1] + dy * 0.3, Math.atan2(-dy, -dx)); }`);
    await pause(1.2);
    lines.push(`next to it: on screen: ${await onScreen()}`);
    await press('KeyE');
    await pause(4);
    await page.photograph(path.join(pictureFolder, 'window1.png'));
    await page.until('GameWindow.current.game.food.eaten.some((n) => n > 0)', 14);
    lines.push(`E: eaten ${await game('game.food.eaten')}`);
    // to a tree: up it, onto the limb, and off again with Space held down
    const pose = () => game("['on the ground', 'climbing', 'sitting', 'gliding', 'swinging'][game.state[game.who].pose]");
    await game('game.go([28.03, -54.56], 216 * DEGREES)');
    await pause(0.8);
    await page.key('KeyW', true);
    await page.until("GameWindow.current.game.state[GameWindow.current.game.who].tip === 1", 5);
    await pause(0.3);
    lines.push(`at a trunk: on screen: ${await onScreen()}`);
    await page.photograph(path.join(pictureFolder, 'window2.png'));
    await press('Space');
    await pause(0.6);
    lines.push(`Space: ${await pose()}`);
    await page.until('GameWindow.current.game.state[GameWindow.current.game.who].pose === 2', 12);
    await page.key('KeyW', false);
    await pause(1);
    lines.push(`at the limb: ${await pose()}, on screen: ${await onScreen()}`);
    await page.photograph(path.join(pictureFolder, 'window3.png'));
    // away from the camera, which looks at the limb from the side: so past the trunk, not into it
    await page.key('KeyW', true);
    await page.key('Space', true);
    await pause(1.1);
    lines.push(`Space held: ${await pose()}`);
    await page.key('Space', false);
    await page.key('KeyW', false);
    await pause(0.3);
    lines.push(`let go: ${await pose()}`);
    await page.key('KeyW', true);
    await page.run("window.dispatchEvent(new Event('blur'))");
    await pause(0.3);
    lines.push(`another window comes forward: keys down ${await game('controls.held.size')}, mouse caught `
      + `${await game('controls.isCaught')}, on screen: ${await onScreen()}`);
    await page.run('GameWindow.current.fitPicture()');
    lines.push(await page.run(
      '`${GameWindow.current.pictures} pictures, graphics ${GameWindow.current.graphicsMs.toFixed(1)} ms, script '
      + '${GameWindow.current.scriptMs.toFixed(1)} ms, last at ${byId("picture").width} x ${byId("picture").height}`'));
  } catch (error) {
    lines.push('FAILED ' + String(error.stack).slice(0, 1200));
  }
  lines.push(await page.run("byId('problem').hidden ? 'no problems' : 'PROBLEM ' + byId('problem').innerText"));
  await page.close();
  return lines;
}

const TESTS = {
  walk: playing('walk', '1,0,0,p;1.5,0,1,p;1,1,0,rp;0.7,0,0,jp;1,0,0,sp;4,0,0,np;3,0,1,p;2,0,0,ep', { go: [106, -39.3, 190] }),
  beach: playing('beach', '1,0,0,p;2,0,1,p;1,0,0,kp;1,0,0,jp;3,0,1,rp', { go: [-6, 11, 180], who: 1 }),
  meal: playing('meal', '0.5,0,0;0.5,0,0,n;2.4,0,0,p;0.8,0,0;1.6,0,0,ep;1.2,0,0,p;1.4,0,0,p;1.6,0,0,p;3,0,0,p',
    { go: [42.5, -21.2, 180] }),
  forage: () => withoutWindow(async (page, lines) => {
    lines.push(await page.run('testForaging({ seconds: 60, seed: 23, mess: true })'));
  }),
  climb: () => withoutWindow(async (page, lines) => {
    const [tidy, messy] = [{ seconds: 70, seed: 5 }, { seconds: 40, seed: 6, mess: true }];
    lines.push(await page.run(`testClimbing(${JSON.stringify(tidy)})`));
    lines.push(await page.run(`testClimbing(${JSON.stringify(messy)})`));
  }),
  tree: playing('tree', '0.6,0,0;0.7,0,1;0.8,0,1,jh;0.6,0,1,p;2,0,0,p;3,0,1;3,0,0,p;0.5,1,0,jh;0.6,1,0,hp;0.4,0,1,hp',
    { go: [28.03, -54.56, 216] }),
  sound: () => withoutWindow(async (page, lines) => {
    lines.push(await page.run('listen("4,0,1;2,0,0;4,0,1,r;2,0,0,j", { go: [-6, 11, 180] })'));
    lines.push(await page.run('listen("1,0,0;4,0,0,n;7,0,0,e", { go: [104, -39, 190] })'));
  }),
  stills: () => withoutWindow(async (page, lines) => {
    for (const [number, place] of PLACES.entries()) {
      save('s' + number, await page.run(`still("${place}", 24)`));
    }
    lines.push(`${PLACES.length} pictures`);
  }, 960, 600),
  keys: testKeys,
};

const waiting = names.length > 0 ? names : Object.keys(TESTS);
async function worker() {
  while (waiting.length > 0) {
    const name = waiting.shift();
    const lines = await TESTS[name]();
    console.log([`== ${name}`, ...lines].join('\n'));
  }
}
await Promise.all([worker(), worker()]);
process.exit(0);
