// Runs a page in a Chrome or Edge without a window, with the real graphics card, and controls it from here.
//
//   const page = await openPage(address, { width, height });
//   await page.run('1 + 1')            runs JavaScript in the page and gives its value
//   await page.key('KeyW', true)       presses a key (false: lets go)
//   await page.photograph('file.png')  saves what would be on the screen

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

/** the numbers and names that belong to a key: old key code, and the letter it types */
const KEYS = {
  Space: [32, ' '], Tab: [9, 'Tab'], Escape: [27, 'Escape'], ShiftLeft: [16, 'Shift'], ArrowUp: [38, 'ArrowUp'],
};

const pause = (seconds) => new Promise((done) => {
  setTimeout(done, seconds * 1000);
});

export async function openPage(address, { width = 960, height = 600, flags = [] } = {}) {
  const program = BROWSERS.find((file) => existsSync(file));
  const profile = mkdtempSync(path.join(tmpdir(), 'pum-and-bu-test-'));
  const browser = spawn(program, [
    '--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0',
    '--remote-allow-origins=*', `--window-size=${width},${height}`, '--hide-scrollbars', ...flags, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  // it says on which port it can be controlled
  const port = await new Promise((done, failed) => {
    let words = '';
    browser.stderr.on('data', (data) => {
      words += data;
      const found = words.match(/DevTools listening on ws:\/\/[^:]+:(\d+)/);
      if (found) {
        done(found[1]);
      }
    });
    browser.on('exit', () => failed(new Error('The browser quit: ' + words.slice(-300))));
  });
  let tab;
  while (!tab) {
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    tab = tabs.find(({ type }) => type === 'page');
    await pause(0.05);
  }
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((done) => {
    socket.onopen = done;
  });

  const messages = []; // what the page writes to its console
  const answers = new Map();
  let lastNumber = 0;
  const note = (words) => {
    messages.push(words);
    if (messages.length <= 12) {
      console.log('  [page]', words.slice(0, 600));
    }
  };
  socket.onmessage = ({ data }) => {
    const { id, method, params, result } = JSON.parse(data);
    if (id) {
      answers.get(id)?.(result);
      answers.delete(id);
    } else if (method === 'Runtime.consoleAPICalled') {
      note(params.args.map((one) => one.value ?? one.description ?? '').join(' '));
    } else if (method === 'Runtime.exceptionThrown') {
      note('EXCEPTION ' + (params.exceptionDetails.exception?.description ?? params.exceptionDetails.text));
    } else if (method === 'Log.entryAdded') {
      note(`${params.entry.level}: ${params.entry.text}`);
    }
  };
  const send = (method, params = {}) => new Promise((done) => {
    lastNumber += 1;
    answers.set(lastNumber, done);
    socket.send(JSON.stringify({ id: lastNumber, method, params }));
  });
  await Promise.all(['Runtime.enable', 'Log.enable', 'Page.enable'].map((method) => send(method)));
  await send('Page.navigate', { url: address });

  const page = {
    messages,
    send,
    async run(expression) {
      const { result, exceptionDetails } = await send(
        'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (exceptionDetails) {
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      }
      return result.value;
    },
    async until(expression, seconds = 40) {
      for (let waited = 0; waited < seconds; waited += 0.1) {
        const value = await this.run(expression);
        if (value) {
          return value;
        }
        await pause(0.1);
      }
      throw new Error('This took too long: ' + expression);
    },
    key(code, isDown) {
      const [number, key] = KEYS[code] ?? [code.charCodeAt(3), code.slice(3).toLowerCase()];
      return send('Input.dispatchKeyEvent', { type: isDown ? 'rawKeyDown' : 'keyUp', code, key, windowsVirtualKeyCode: number });
    },
    mouse(type, x, y, more = {}) {
      return send('Input.dispatchMouseEvent', { type, x, y, ...more });
    },
    async photograph(file) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
    async close() {
      socket.close();
      const gone = new Promise((done) => {
        browser.on('exit', done);
      });
      browser.kill();
      await gone;
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
  await page.until("location.href !== 'about:blank' && document.readyState === 'complete'");
  // a page that isn't in front couldn't catch the mouse
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Page.bringToFront');
  return page;
}

export { pause };
