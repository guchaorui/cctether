// End-to-end tests for the popup and the settings page: updates that arrive while the user is
// clicking, typing or selecting, the states they show, their size and colours.
//
// The extension is the real one with no service to connect to; tests write the status, activity
// and pairing the pages render straight into chrome.storage.
// Run: node --test test/e2e/ui.test.mjs

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchChrome } from './lib/chrome.js';
import { openTab } from '../../scripts/lib/page.mjs';
import { encodePairingCode } from '../../server/src/pairing.js';

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const POPUP = `chrome-extension://${EXT_ID}/popup/popup.html`;
const OPTIONS = `chrome-extension://${EXT_ID}/options/options.html`;
const js = JSON.stringify;

const KEY = Buffer.alloc(32, 7);
const NOBODY = 'ws://127.0.0.1:9/cctether'; // nothing listens on the discard port
const PAIRING = { url: NOBODY, key: KEY.toString('base64url'), fingerprint: '3f9a1c7e', pairedAt: Date.now() };
const CONNECTED = { conn: 'connected', server: 'browser.example.com', since: Date.now(), error: null, retryAt: null, serverVersion: '1', sharedTabs: 1, attachedTabs: 0 };
const REJECTED = { ...CONNECTED, conn: 'disconnected', error: { code: 'server_auth_failed', detail: 'some detail' }, retryAt: Date.now() + 9e5 };
const entry = (i) => ({ t: Date.now() - i * 60e3, tool: ['click', 'read_page', 'screenshot'][Math.abs(i) % 3], tab: { id: 1, title: 'A page', host: 'example.com' }, ok: true });
const ACTIVITY = Array.from({ length: 8 }, (_, i) => entry(i));

let browser;
let sw; // the extension's service worker
let page; // the tab the popup and the settings page are opened in
let server;
let site; // a normal web page: { url, tab: its id }
let dir;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cctether-ui-'));
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>${req.url === '/other' ? 'Another page' : 'A page'}</title><p>Hello</p>`);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  browser = await launchChrome({
    extensions: [EXT], headless: process.env.CCTETHER_HEADED !== '1',
    args: ['--window-size=1400,1000', '--screen-info={1600x1200}'], // room for a popup of any size
  });
  sw = await browser.extensionWorker(EXT_ID);
  const url = `http://127.0.0.1:${server.address().port}/`;
  await openTab(browser, url);
  site = { url, tab: await tabOf(url) };
  page = await openTab(browser);
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await page.session.send('Emulation.setEmulatedMedia', { features: [] });
  await page.viewport(800, 900, 1);
});

// ---- helpers -----------------------------------------------------------------------------------

async function until(fn, what, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const tabOf = (url) => sw.evaluate(`chrome.tabs.query({}).then((t) => t.find((x) => x.url.startsWith(${js(url)}))?.id)`);
const write = (values) => sw.evaluate(`chrome.storage.session.set(${js(values)})`);

/** What the pages render. */
async function setState({ status = CONNECTED, activity = ACTIVITY, pairing = PAIRING, settings = {} } = {}) {
  await sw.evaluate(`(async () => {
    await chrome.storage.local.${pairing ? `set(${js({ pairing })})` : "remove('pairing')"};
    await chrome.storage.local.set(${js({ settings: { lang: 'en', paused: false, pausedReason: null, ...settings } })});
    await chrome.storage.session.set(${js({ status, activity })});
  })()`);
}

/** Open the popup (for the normal web page, or the given tab) or the settings page. */
async function open(url, { tab = site.tab } = {}) {
  await page.goto('about:blank'); // (going to another #hash alone would not load the page again)
  await page.goto(url === POPUP ? `${POPUP}?tabId=${tab}` : url);
  await until(() => page.evaluate(url === POPUP
    ? `!!document.querySelector('.status-title')`
    : `!!document.getElementById('version').textContent`), 'the page to render');
}

/** Keep the messages the page sends in self.sent instead of sending those of this type. */
const catchMessages = (...types) => page.evaluate(`{
  self.sent = [];
  const real = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = (m) => {
    if (!${js(types)}.includes(m.type)) return real.call(chrome.runtime, m);
    sent.push(m);
    return Promise.resolve({ ok: true });
  };
}`);
const sent = () => page.evaluate('sent.splice(0)');

const middle = (selector) => page.evaluate(`(() => {
  const r = document.querySelector(${js(selector)}).getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
const mouse = (type, at, clickCount = 1) => page.session.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount });

const updates = (n, ms) => sw.evaluate(`(async () => {
  const { activity } = await chrome.storage.session.get('activity');
  for (let i = 1; i <= ${n}; i++) {
    activity.unshift({ ...activity[0], t: Date.now() + i, tool: i % 2 ? 'click' : 'scroll' });
    await chrome.storage.session.set({ activity: activity.slice(0, 50) });
    await new Promise((r) => { setTimeout(r, ${ms}); });
  }
})()`);

// ---- updates while the user does something -------------------------------------------------------

const PAUSE = { [POPUP]: '.status-head .btn-ghost', [OPTIONS]: '.conn-head .btn' };

test('a click on Pause counts, however many updates arrive while the button is down', async () => {
  for (const url of [POPUP, OPTIONS]) {
    await setState();
    await open(url);
    await catchMessages('setPaused');
    for (let i = 0; i < 5; i++) {
      const at = await middle(PAUSE[url]);
      await mouse('mousePressed', at);
      await updates(6, 10);
      await mouse('mouseReleased', at);
      await sleep(30);
      assert.deepEqual(await sent(), [{ type: 'setPaused', paused: true }], `${url}, click ${i + 1}`);
    }
  }
});

test('a button that an update would move from under the pointer still gets its click', async () => {
  await setState();
  await open(POPUP);
  await catchMessages('shareTab');
  const at = await middle('.tab-card .btn');
  await mouse('mousePressed', at);
  await write({ status: { ...CONNECTED, attachedTabs: 1 } }); // the note about Chrome's bar comes above it
  await sleep(150);
  await mouse('mouseReleased', at);
  await until(() => page.evaluate(`!!document.querySelector('.status-note')`), 'the note');
  assert.deepEqual((await sent()).map((m) => m.type), ['shareTab']);
  assert.ok((await middle('.tab-card .btn')).y > at.y + 20, 'the note moves the button');
});

test('Pause counts also when the connection drops while it is pressed, with the mouse or the space bar, however long', async () => {
  for (const url of [POPUP, OPTIONS]) {
    for (const how of ['mouse', 'space bar']) {
      await setState();
      await open(url);
      await page.session.send('Page.bringToFront');
      await catchMessages('setPaused');
      const at = await middle(PAUSE[url]);
      const space = (type) => page.session.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, ...(type === 'keyDown' && { text: ' ' }) });
      if (how === 'mouse') await mouse('mousePressed', at);
      else {
        await page.evaluate(`document.querySelector(${js(PAUSE[url])}).focus()`);
        await space('keyDown');
      }
      await write({ status: REJECTED }); // there is no Pause on an error
      await sleep(1500);
      if (how === 'mouse') await mouse('mouseReleased', at);
      else await space('keyUp');
      assert.deepEqual(await until(async () => { const s = await sent(); return s.length && s; }, `${url}, ${how}: the message`), [{ type: 'setPaused', paused: true }]);
      await until(() => page.evaluate(`document.querySelector('.status-title, .conn-title').textContent.startsWith('This server')`), 'the update');
    }
  }
});

test('an update is shown although the release of the button is never reported', async () => {
  for (const sign of ['the mouse moves with no button down', 'none']) {
    await setState();
    await open(POPUP);
    const at = await middle('.section-head');
    await mouse('mousePressed', at);
    await write({ status: { ...CONNECTED, attachedTabs: 1 } });
    if (sign !== 'none') await page.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x + 5, y: at.y, button: 'none', buttons: 0 });
    await until(() => page.evaluate(`!!document.querySelector('.status-note')`), `the note (${sign})`, sign === 'none' ? 8000 : 2000);
  }
});

test('Pause counts also when it is pressed right after another click, on a computer too busy to have drawn an update in between', async () => {
  for (const url of [POPUP, OPTIONS]) {
    await setState();
    await open(url);
    await catchMessages('setPaused');
    const [beside, at] = [{ x: 5, y: 5 }, await middle(PAUSE[url])];
    await mouse('mousePressed', beside);
    await write({ status: REJECTED }); // there is no Pause on an error
    await sleep(150);
    // The release and the next press arrive together: the page is busy already when they are sent.
    await page.evaluate('setTimeout(() => { const end = performance.now() + 1500; while (performance.now() < end); }), 1');
    await sleep(100);
    await Promise.all([mouse('mouseReleased', beside), mouse('mousePressed', at)]);
    await sleep(150);
    await mouse('mouseReleased', at);
    assert.deepEqual(await until(async () => { const s = await sent(); return s.length && s; }, `${url}: the message`), [{ type: 'setPaused', paused: true }]);
    await until(() => page.evaluate(`document.querySelector('.status-title, .conn-title').textContent.startsWith('This server')`), 'the update');
  }
});

test('a pause that the service worker did not confirm is sent again', async () => {
  for (const url of [POPUP, OPTIONS]) {
    await setState();
    await open(url);
    await page.evaluate(`{
      const real = chrome.runtime.sendMessage;
      let lost = false;
      chrome.runtime.sendMessage = (m) => {
        if (m.type !== 'setPaused' || lost) return real.call(chrome.runtime, m);
        lost = true;
        return Promise.reject(new Error('The message port closed before a response was received.'));
      };
    }`);
    await page.evaluate(`document.querySelector(${js(PAUSE[url])}).click()`);
    await until(() => page.evaluate(`document.querySelector('.status-title, .conn-title').textContent === 'Paused'`), 'the pause');
    assert.equal((await sw.evaluate(`chrome.storage.local.get('settings')`)).settings.paused, true);
    await page.evaluate(`chrome.runtime.sendMessage({ type: 'setPaused', paused: false })`);
  }
});

test('updates leave the focus, the selection and what is being typed alone', async () => {
  for (const url of [POPUP, OPTIONS]) {
    await setState();
    await open(url);
    await page.evaluate(`document.querySelector(${js(PAUSE[url])}).focus()`);
    await updates(5, 10);
    await write({ status: { ...CONNECTED, attachedTabs: 1, sharedTabs: 3 } });
    if (url === POPUP) await until(() => page.evaluate(`document.body.innerText.includes('3 tabs shared')`), 'the update');
    else await sleep(100);
    assert.equal(await page.evaluate(`document.activeElement === document.querySelector(${js(PAUSE[url])})`), true, `${url}: the focus is lost`);
  }

  // Selected text in the settings page: the fingerprint, a command in a help text.
  await page.evaluate(`document.querySelector('.faq details:last-child').open = true`);
  for (const selector of ['.fingerprint', '.faq details:last-child code', '#version']) {
    const selection = 'getSelection().toString()';
    const text = await page.evaluate(`getSelection().selectAllChildren(document.querySelector(${js(selector)})), ${selection}`);
    assert.ok(text);
    await updates(5, 10);
    await sleep(100);
    assert.equal(await page.evaluate(selection), text, selector);
  }

  // Text in the activity list, while new rows come in above it.
  await setState();
  await open(POPUP);
  await page.evaluate(`getSelection().selectAllChildren(document.querySelector('.log-row:nth-child(2) .log-where')), self.row = document.querySelector('.log-row:nth-child(2)')`);
  await updates(3, 10);
  await until(() => page.evaluate(`document.querySelector('.log-row:nth-child(5)') === row`), 'the row to move down');
  assert.equal(await page.evaluate('getSelection().toString()'), 'example.com');

  // A code half typed.
  await setState({ pairing: null, status: { ...CONNECTED, conn: 'unpaired' } });
  await open(OPTIONS);
  await page.evaluate(`document.getElementById('code').focus()`);
  await page.session.send('Input.insertText', { text: 'cctether1:abc' });
  await page.evaluate(`document.getElementById('code').setSelectionRange(3, 6), self.message = document.querySelector('#validation span')`);
  await updates(5, 10);
  await sleep(100);
  assert.deepEqual(await page.evaluate(`(() => { const c = document.getElementById('code');
    return [document.activeElement === c, c.value, c.selectionStart, c.selectionEnd, message.isConnected]; })()`), [true, 'cctether1:abc', 3, 6, true]);
});

test('after any update the page is what it would be if built anew', async () => {
  await setState();
  await open(OPTIONS);
  const wrong = await page.evaluate(`(async () => {
    const { h, setChildren } = await import('../shared/ui.js');
    let seed = 7;
    const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
    const clicks = [];
    // A tree as data, so that it can be built twice.
    const tree = (depth) => Array.from({ length: rnd(5) }, () => {
      const kind = rnd(5);
      if (kind === 0) return 'text ' + rnd(4);
      if (kind === 1) return { button: rnd(4) };
      return { tag: ['p', 'div', 'span'][rnd(3)], cls: 'c' + rnd(3), title: rnd(2) ? 't' + rnd(3) : null, inner: depth ? tree(depth - 1) : [] };
    });
    const build = (nodes) => nodes.map((n) => typeof n === 'string' ? n
      : 'button' in n ? h('button', { onclick: () => clicks.push(n.button) }, 'b' + n.button)
        : h(n.tag, { class: n.cls, title: n.title }, build(n.inner)));
    const live = document.createElement('div');
    for (let i = 0; i < 600; i++) {
      const next = tree(3);
      setChildren(live, build(next));
      const fresh = document.createElement('div');
      fresh.append(...build(next));
      if (!live.isEqualNode(fresh)) return 'round ' + i + ': ' + live.innerHTML + ' instead of ' + fresh.innerHTML;
      for (const b of live.querySelectorAll('button')) {
        b.click();
        if ('b' + clicks.pop() !== b.textContent) return 'round ' + i + ': a button does what another one did';
      }
    }
    return null;
  })()`);
  assert.equal(wrong, null);
});

// ---- the language ------------------------------------------------------------------------------

test('a language chosen at the same moment as a pause is kept, and so is the pause', async () => {
  await setState();
  await open(OPTIONS);
  // Slow writes in the worker: the two changes overlap for certain.
  await sw.evaluate(`{ const area = chrome.storage.local; self.realSet = area.set;
    area.set = async (v) => { await new Promise((r) => { setTimeout(r, 100); }); return realSet.call(area, v); }; }`);
  try {
    await page.evaluate(`document.querySelector(${js(PAUSE[OPTIONS])}).click(), document.querySelector('[data-lang="zh"]').click()`);
    await until(() => page.evaluate(`document.documentElement.lang === 'zh-CN'`), 'the page in Chinese');
    await sleep(300);
  } finally {
    await sw.evaluate('chrome.storage.local.set = realSet, true');
  }
  const { settings } = await sw.evaluate(`chrome.storage.local.get('settings')`);
  assert.deepEqual(settings, { lang: 'zh', paused: true, pausedReason: 'user' });
  assert.equal(await page.evaluate(`document.querySelector('[data-lang="zh"]').getAttribute('aria-checked')`), 'true');
  assert.equal(await page.evaluate(`document.querySelector('.conn-title').textContent`), '已暂停');

  // The arrow keys choose too.
  await page.evaluate(`document.querySelector('[data-lang="zh"]').focus()`);
  await page.session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await until(() => page.evaluate(`document.documentElement.lang === 'en' && document.activeElement.dataset.lang === 'en'`), 'the page in English');

  assert.deepEqual(await page.evaluate(`chrome.runtime.sendMessage({ type: 'setLang', lang: 'xx' })`), { ok: false, error: 'bad_lang' });
  assert.equal((await sw.evaluate(`chrome.storage.local.get('settings')`)).settings.lang, 'en');
  await page.evaluate(`chrome.runtime.sendMessage({ type: 'setPaused', paused: false })`);
});

// ---- pairing -----------------------------------------------------------------------------------

test('"Paired with" is shown once the connection is up, not above an error', async () => {
  await setState();
  await open(`${OPTIONS}#pair`);
  assert.equal(await page.evaluate(`document.getElementById('pair-title').textContent`), 'Pair again');
  await page.evaluate(`{ const c = document.getElementById('code'); c.value = ${js(encodePairingCode(NOBODY, KEY))};
    c.dispatchEvent(new Event('input')); document.getElementById('pair-submit').click(); }`);
  const title = `document.querySelector('.conn-title')?.textContent`;
  const line = `document.querySelector('.flash')?.innerText ?? null`;
  await until(() => page.evaluate(`${title} === 'Can’t reach the server'`), 'the error');
  assert.equal(await page.evaluate(line), null);
  await write({ status: CONNECTED });
  await until(() => page.evaluate(`${title} === 'Connected'`), 'connected');
  assert.match(await page.evaluate(line), /^Paired with 127\.0\.0\.1:9\.$/);
  await write({ status: REJECTED });
  await until(() => page.evaluate(`${title}?.startsWith('This server')`), 'the other error');
  assert.equal(await page.evaluate(line), null);
  await page.evaluate(`chrome.runtime.sendMessage({ type: 'unpair' })`); // no more tries to connect
});

/** Type into the code box (in place of what is there). */
const enter = (code) => page.evaluate(`{ const c = document.getElementById('code'); c.value = ${js(code)}; c.dispatchEvent(new Event('input')); }`);

test('"Paired with" names the server in full, in the language of the page, and only while it is that one', async () => {
  // (The name of a computer with a port reads like an address of its own: "localhost:" as in "https:".)
  await setState({ pairing: null, status: { ...CONNECTED, conn: 'unpaired', server: null } });
  await open(OPTIONS);
  await enter(encodePairingCode('ws://localhost:9/cctether', KEY));
  await page.evaluate(`document.getElementById('pair-submit').click()`);
  const line = `document.querySelector('.flash')?.innerText ?? null`;
  await until(() => page.evaluate(`document.querySelector('.conn-title')?.textContent === 'Can’t reach the server'`), 'the error');
  await write({ status: { ...CONNECTED, server: 'localhost:9' } });
  assert.equal(await until(() => page.evaluate(line), 'the line'), 'Paired with localhost:9.');
  await page.evaluate(`document.querySelector('[data-lang="zh"]').click()`);
  await until(() => page.evaluate(`document.documentElement.lang === 'zh-CN'`), 'the page in Chinese');
  assert.equal(await page.evaluate(line), '已和 localhost:9 配对。');
  // Another settings page has paired with another server.
  await setState({ pairing: { ...PAIRING, url: 'wss://other.example.com/cctether' }, status: { ...CONNECTED, server: 'other.example.com' } });
  await until(() => page.evaluate(`document.querySelector('.conn-server')?.textContent === 'other.example.com'`), 'the other server');
  assert.equal(await page.evaluate(line), null);
  await page.evaluate(`chrome.runtime.sendMessage({ type: 'unpair' })`);
});

test('the code box is red only with a wrong code in it, and a code that was not taken can be sent again', async () => {
  await setState({ pairing: null, status: { ...CONNECTED, conn: 'unpaired', server: null } });
  await open(OPTIONS);
  const box = () => page.evaluate(`[document.getElementById('code').matches('[aria-invalid="true"]'), document.getElementById('validation').innerText, document.getElementById('pair-submit').disabled]`);
  await enter('nonsense');
  assert.deepEqual((await box()).map(Boolean), [true, true, true]);
  await enter('');
  assert.deepEqual(await box(), [false, '', true]);

  await enter(encodePairingCode(NOBODY, KEY));
  await page.evaluate(`self.realSend = chrome.runtime.sendMessage, chrome.runtime.sendMessage = () => Promise.reject(new Error('gone')), document.getElementById('pair-submit').click()`);
  await until(async () => (await box())[1].startsWith('Pairing didn’t work'), 'the message');
  assert.deepEqual(await box(), [false, 'Pairing didn’t work. Please try again.', false]);
  await page.evaluate(`chrome.runtime.sendMessage = realSend, document.getElementById('pair-submit').click()`);
  await until(() => page.evaluate(`document.getElementById('pair-form').hidden`), 'the pairing');
  await page.evaluate(`chrome.runtime.sendMessage({ type: 'unpair' })`);
});

test('a code stays as it is while it is being sent', async () => {
  await setState({ pairing: null, status: { ...CONNECTED, conn: 'unpaired', server: null } });
  await open(OPTIONS);
  await page.session.send('Page.bringToFront');
  const code = encodePairingCode(NOBODY, KEY);
  const box = () => page.evaluate(`[document.getElementById('code').value, document.getElementById('code').matches('[aria-invalid="true"]'), document.getElementById('validation').innerText, document.getElementById('pair-submit').disabled]`);
  /** Select what is in the box and put this in its place, as the user does. */
  const replace = async (text) => {
    await page.evaluate(`document.getElementById('code').focus(), document.getElementById('code').select()`);
    if (text) await page.session.send('Input.insertText', { text });
    else for (const type of ['keyDown', 'keyUp']) await page.session.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  };
  await replace(code);
  assert.deepEqual(await box(), [code, false, 'Looks good. Server: 127.0.0.1:9', false]);
  // The worker is only starting, and then it doesn't answer.
  await page.evaluate(`self.realSend = chrome.runtime.sendMessage, chrome.runtime.sendMessage = () => new Promise((_, no) => { self.fail = () => no(new Error('gone')); }), document.getElementById('pair-submit').click()`);
  for (const text of ['', encodePairingCode('wss://other.example.com/cctether', KEY)]) {
    await replace(text);
    assert.deepEqual(await box(), [code, false, 'Looks good. Server: 127.0.0.1:9', true], js(text));
  }
  await page.evaluate('fail()');
  await until(async () => (await box())[2].startsWith('Pairing didn’t work'), 'the message');
  assert.deepEqual(await box(), [code, false, 'Pairing didn’t work. Please try again.', false]);
  // Now it can be changed again.
  await page.evaluate('chrome.runtime.sendMessage = realSend, true');
  await replace('');
  assert.deepEqual(await box(), ['', false, '', true]);
});

test('unpairing goes straight to the form, and what is pasted there at once stays', async () => {
  await setState();
  await open(OPTIONS);
  await page.evaluate(`{
    self.titles = [];
    new MutationObserver(() => titles.push(document.querySelector('.conn-title')?.textContent)).observe(document.body, { childList: true, subtree: true, characterData: true });
    document.querySelector('.details-actions .btn-danger').click();
  }`);
  // Slow storage, and a tab that is slow to be let go of.
  await sw.evaluate(`{ const area = chrome.storage.local; self.realRemove = area.remove;
    const wait = () => new Promise((r) => { setTimeout(r, 300); });
    area.remove = async (k) => { await wait(); await realRemove.call(area, k); await wait(); }; }`);
  try {
    await page.evaluate(`document.querySelector('#unpair-dialog [value="unpair"]').click()`);
    await until(() => page.evaluate(`!document.getElementById('pair-form').hidden`), 'the form');
    await enter(encodePairingCode(NOBODY, KEY));
    await sleep(600);
  } finally {
    await sw.evaluate('chrome.storage.local.remove = realRemove, true');
  }
  assert.equal(await page.evaluate(`document.getElementById('code').value`), encodePairingCode(NOBODY, KEY));
  assert.ok(!(await page.evaluate('titles')).includes('Connecting…'), 'it says that it is connecting');
});

// ---- the current tab ---------------------------------------------------------------------------

test('the popup follows its tab: a page that is still loading, and the next one', async () => {
  await setState();
  let finish;
  const slow = new Promise((r) => { finish = r; });
  const pages = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/slow') { res.write('<!doctype html>'); await slow; }
    res.end(`<title>${{ '/slow': 'Loaded at last', '/next': 'The next page' }[req.url] ?? 'The third page'}</title>`);
  });
  await new Promise((r) => { pages.listen(0, '127.0.0.1', r); });
  try {
    const base = `http://127.0.0.1:${pages.address().port}`;
    const tab = await openTab(browser);
    const id = await sw.evaluate(`chrome.tabs.query({}).then((t) => Math.max(...t.map((x) => x.id)))`);
    const loading = tab.session.send('Page.navigate', { url: `${base}/slow` });
    await until(() => sw.evaluate(`chrome.tabs.get(${id}).then((t) => (t.pendingUrl || t.url).includes('/slow'))`), 'the tab to load');
    await open(POPUP, { tab: id });
    const title = () => page.evaluate(`document.querySelector('.tab-title').textContent`);
    assert.notEqual(await title(), 'Loaded at last');
    finish();
    await loading;
    await until(async () => await title() === 'Loaded at last', 'its title');
    await tab.goto(`${base}/next`);
    await until(async () => await title() === 'The next page', 'the title of the next page');
    // The answer to the first question comes after those to all the later ones.
    await sw.evaluate(`{ self.realGet = chrome.tabs.get; let n = 0;
      chrome.tabs.get = async (id) => { if (!n++) await new Promise((r) => { setTimeout(r, 1000); }); return realGet.call(chrome.tabs, id); }; }`);
    try {
      await tab.goto(`${base}/third`);
      await until(async () => await title() === 'The third page', 'the title of the third page', 900);
      await sleep(1200);
      assert.equal(await title(), 'The third page');
    } finally {
      await sw.evaluate('chrome.tabs.get = realGet, true');
    }
    await tab.close();
  } finally {
    finish();
    pages.closeAllConnections();
    pages.close();
  }
});

test('the popup shows Pause also while the service worker takes its time to answer', async () => {
  await setState();
  await sw.evaluate(`{ self.realGet = chrome.tabs.get;
    chrome.tabs.get = async (id) => { await new Promise((r) => { setTimeout(r, 2500); }); return realGet.call(chrome.tabs, id); }; }`);
  try {
    const t0 = Date.now();
    await open(POPUP);
    assert.ok(Date.now() - t0 < 2300, `after ${Date.now() - t0} ms`);
    assert.equal(await page.evaluate(`!!document.querySelector(${js(PAUSE[POPUP])})`), true);
    const share = `document.querySelector('.tab-card .btn')`;
    assert.equal(await page.evaluate(`${share}.disabled`), true); // whether it is shared isn't known yet
    await until(() => page.evaluate(`!${share}.disabled`), 'the answer');
  } finally {
    await sw.evaluate('chrome.tabs.get = realGet, true');
  }
});

test('a double-click on Share shares the tab, and one on Stop sharing stops it', async () => {
  // Paired for real: sharing makes the worker write its own status.
  await setState();
  await open(OPTIONS);
  await page.evaluate(`chrome.runtime.sendMessage({ type: 'pair', code: ${js(encodePairingCode(NOBODY, KEY))} })`);
  await open(POPUP);
  const shared = () => page.evaluate(`chrome.runtime.sendMessage({ type: 'tabInfo', tabId: ${site.tab} }).then((r) => r.shared)`);
  for (const [label, want] of [['Stop sharing', true], ['Share', false]]) {
    const at = await middle('.tab-card .btn');
    for (const n of [1, 2]) {
      await mouse('mousePressed', at, n);
      await mouse('mouseReleased', at, n);
      // The other button is there before the second click.
      await until(() => page.evaluate(`(() => { const b = document.querySelector('.tab-card .btn'); return b.textContent === ${js(label)} && !b.disabled; })()`), label);
    }
    await sleep(200);
    assert.equal(await shared(), want);
  }
  // Keys have no double-clicks.
  await page.evaluate(`document.querySelector('.tab-card .btn').click()`);
  await until(shared, 'the tab to be shared');
  await page.evaluate(`chrome.runtime.sendMessage({ type: 'unpair' })`);
});

test('Share and "Stop sharing" act on the tab they were drawn for, whichever is in front by then', async () => {
  // (No connection, so that the worker's own status, which sharing makes it write, never changes the page.)
  const status = { ...CONNECTED, conn: 'unpaired', server: null, since: 0 };
  await setState({ status, pairing: { ...PAIRING, pairedAt: Date.now() + 1e9 } });
  await openTab(browser, `${site.url}other`);
  const [a, b] = [site.tab, await tabOf(`${site.url}other`)];
  await sw.evaluate(`chrome.tabs.ungroup([${a}, ${b}])`);
  await open(POPUP);
  // Chrome closes a popup when another tab comes to the front, so here only the answer changes.
  await page.evaluate(`{ const { get } = chrome.tabs; self.front = ${a}; chrome.tabs.get = () => get.call(chrome.tabs, front); }`);
  let n = 0;
  const bring = async (tab) => { await page.evaluate(`self.front = ${tab}`); await write({ status: { ...status, attachedTabs: ++n } }); };
  const card = `document.querySelector('.tab-card')`;
  const button = (tab, label) => until(() => page.evaluate(`${card}?.querySelector('.tab-title').textContent === ${js(tab === a ? 'A page' : 'Another page')} && ${card}.querySelector('.btn:enabled')?.textContent === ${js(label)}`), `${label} for ${tab === a ? 'the first' : 'the other'} tab`);
  const shared = () => sw.evaluate(`Promise.all([${a}, ${b}].map(async (id) => (await chrome.tabs.get(id)).groupId !== -1))`);
  const click = async (meanwhile = () => {}) => {
    const at = await middle('.tab-card .btn');
    await mouse('mousePressed', at);
    await meanwhile();
    await sleep(150);
    await mouse('mouseReleased', at);
  };
  const becomes = async (want, what) => {
    await until(async () => (await shared()).some((s, i) => s !== was[i]), what);
    assert.deepEqual(was = await shared(), want, what);
  };
  let was = await shared();
  assert.deepEqual(was, [false, false]);

  await button(a, 'Share');
  await click(() => bring(b));
  await becomes([true, false], 'shares the tab it was drawn for');
  await button(b, 'Share');
  await bring(a);
  await button(a, 'Stop sharing');
  await click(() => bring(b));
  await becomes([false, false], 'takes back the tab it was drawn for');
  // A button that looks the same is not still about the tab before.
  await button(b, 'Share');
  await bring(a);
  await button(a, 'Share');
  await click();
  await becomes([true, false], 'shares the tab that is there now');
  // The tab is gone, or the popup can't find it.
  await button(a, 'Stop sharing');
  await click(() => bring(-1));
  await becomes([false, false], 'takes back the tab although it is not found');
  await until(() => page.evaluate(`!${card}`), 'the card to go');
  await bring(b);
  await button(b, 'Share');
  await setState();
});

test('on a local file the popup names the switch, on other closed pages it does not', async () => {
  const file = join(dir, 'report.html');
  await writeFile(file, '<!doctype html><title>My report</title>');
  await openTab(browser, pathToFileURL(file).href);
  await openTab(browser, 'chrome://version/');
  // An extension loaded for testing has access to files from the start; one from the store has not.
  await sw.evaluate('self.realAccess = chrome.extension.isAllowedFileSchemeAccess, chrome.extension.isAllowedFileSchemeAccess = async () => false, true');
  try {
    await setState();
    const say = () => page.evaluate(`document.querySelector('.tab-msg')?.innerText.replace(/\\u00a0/g, ' ')`);
    await open(POPUP, { tab: await tabOf('file:') });
    assert.match(await say(), /open chrome:\/\/extensions, click “Details” under cctether and turn on “Allow access to file URLs”/);
    assert.equal(await page.evaluate(`document.querySelector('.tab-card .btn').disabled`), true);
    // Which file it is, in place of a site: its name, or its path if the title is the name.
    const which = () => page.evaluate(`document.querySelector('.tab-host').textContent`);
    assert.equal(await which(), 'report.html');
    const plain = join(dir, 'plain.html');
    await writeFile(plain, '<!doctype html>');
    await (await openTab(browser)).goto(pathToFileURL(plain).href);
    await open(POPUP, { tab: await tabOf(pathToFileURL(plain).href) });
    assert.equal(await page.evaluate(`document.querySelector('.tab-title').textContent`), 'plain.html');
    assert.match(await which(), /[/\\]plain\.html$/);
    await open(POPUP, { tab: await tabOf('chrome://version') });
    assert.equal(await say(), 'Chrome doesn’t let extensions use this kind of page.');
  } finally {
    await sw.evaluate('chrome.extension.isAllowedFileSchemeAccess = realAccess, true');
  }
});

// ---- size and colours --------------------------------------------------------------------------

test('the toolbar popup fits at every default zoom: no scroll bar, nothing cut off', async () => {
  await browser.cdp.send('Target.setDiscoverTargets', { discover: true });
  const settings = await openTab(browser, 'chrome://settings/appearance');
  await until(() => settings.evaluate('typeof chrome.settingsPrivate?.setDefaultZoom === "function"'), 'the settings');
  const states = {
    connected: [{ status: { ...CONNECTED, attachedTabs: 1 } }, { 0.8: 8, 1: 7, 1.1: 5, 1.25: 3, 1.5: 1 }],
    paused: [{ settings: { paused: true, pausedReason: 'debugger_canceled' } }, { 0.8: 8, 1: 6, 1.1: 4, 1.25: 2, 1.5: 0 }],
  };
  try {
    for (const zoom of [1, 1.1, 1.25, 1.5, 0.8]) {
      await settings.evaluate(`chrome.settingsPrivate.setDefaultZoom(${zoom})`);
      for (const lang of ['zh', 'en']) {
        for (const [name, [state, rows]] of Object.entries(states)) {
          await setState({ ...state, settings: { ...state.settings, lang } });
          await sw.evaluate(`chrome.windows.getAll().then(async ([w]) => {
            await chrome.tabs.update(${site.tab}, { active: true });
            await chrome.windows.update(w.id, { focused: true });
            await chrome.action.openPopup({ windowId: w.id });
          })`);
          const target = await until(async () => (await browser.cdp.send('Target.getTargets')).targetInfos
            .find((t) => t.type === 'page' && t.url === POPUP), 'the popup');
          const popup = await browser.cdp.attach(target.targetId);
          const measure = () => popup.evaluate(`(() => {
            scrollTo(999, 9999);
            const r = { x: scrollX, y: scrollY, rows: document.querySelectorAll('.log-row').length,
              // The window follows the page a moment later.
              settled: !!document.querySelector('.status-title') && innerWidth === 360
                && Math.abs(innerHeight - document.documentElement.getBoundingClientRect().height) < 1.5 };
            scrollTo(0, 0);
            return r;
          })()`);
          const what = `${name}, ${lang}, ${zoom * 100} %`;
          let m;
          await until(async () => { m = await measure(); return m.settled; }, `the size of the popup (${what})`).catch((e) => assert.fail(`${e.message}: ${js(m)}`));
          await sleep(50);
          m = await measure();
          assert.deepEqual([m.x, m.y], [0, 0], `${what}: it scrolls`);
          assert.ok(m.rows >= rows[zoom], `${what}: ${m.rows} rows of activity`);
          // An update doesn't make the window jump.
          await popup.evaluate(`self.heights = new Set(); addEventListener('resize', () => heights.add(innerHeight))`);
          await updates(3, 20);
          await sleep(50);
          const heights = await popup.evaluate('[...heights.add(innerHeight)]');
          assert.equal(heights.length, 1, `${what}: the height changes: ${heights}`);
          await popup.evaluate('window.close()').catch(() => {});
          await until(async () => !(await browser.cdp.send('Target.getTargets')).targetInfos.some((t) => t.targetId === target.targetId), 'the popup to close');
        }
      }
    }
  } finally {
    await settings.evaluate('chrome.settingsPrivate.setDefaultZoom(1)');
    await settings.close();
  }
});

test('small grey text, command pills and the chosen language stand out, in light and dark', async () => {
  // Contrast (WCAG 2) of what is drawn: colours laid over each other as the page lays them.
  const LOOK = `(() => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const mix = (colours) => { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1, 1);
      for (const c of colours) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const light = (c) => { const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const behind = (el) => { const all = []; for (; el; el = el.parentElement) all.unshift(getComputedStyle(el).backgroundColor); return all; };
    const ratio = (a, b) => { const [x, y] = [light(mix(a)), light(mix(b))]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const faint = [];
    for (const el of document.querySelectorAll('body *')) {
      if (!el.checkVisibility() || el.closest(':disabled') || ![...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) continue;
      const bg = behind(el);
      const r = ratio([...bg, getComputedStyle(el).color], bg);
      if (r < 4.5) faint.push(r.toFixed(2) + ' ' + (el.className || el.id || el.localName) + ' "' + el.textContent.trim().slice(0, 30) + '"');
    }
    // The colour of a site's letter comes from its name: any of them.
    const avatar = document.querySelector('.avatar:not(.is-generic)');
    for (let hue = 0; avatar && hue < 360; hue++) {
      avatar.style.setProperty('--h', String(hue));
      const r = ratio([...behind(avatar), getComputedStyle(avatar).color], behind(avatar));
      if (r < 4.5) faint.push(r.toFixed(2) + ' avatar with hue ' + hue);
    }
    const pill = document.querySelector('.status-body code, .conn-body code');
    const chosen = document.querySelector('.segmented [aria-checked="true"]');
    return { faint, avatar: !!avatar, pill: pill && ratio(behind(pill), behind(pill.parentElement)),
      raised: chosen && light(mix(behind(chosen))) - light(mix(behind(chosen.parentElement))) };
  })()`;
  for (const dark of [false, true]) {
    await page.scheme(dark);
    for (const [url, state] of [
      [POPUP, { activity: [entry(0), { ...entry(1), ok: false, error: 'x' }] }], [POPUP, { activity: [], status: { ...CONNECTED, sharedTabs: 0 } }],
      [POPUP, { status: REJECTED }], [OPTIONS, { status: REJECTED }],
    ]) {
      await setState(state);
      await open(url);
      const look = await page.evaluate(LOOK);
      const what = `${url === POPUP ? 'popup' : 'settings'}, ${state.status?.conn ?? 'connected'}, ${dark ? 'dark' : 'light'}`;
      assert.deepEqual(look.faint, [], what);
      if (url === POPUP) assert.ok(look.avatar, `${what}: a site with a letter`);
      if (state.status === REJECTED) assert.ok(look.pill > 1.08, `${what}: a command on the red card, ${look.pill}`);
      if (url === OPTIONS) assert.ok(look.raised > 0, `${what}: the chosen language is darker than what is around it`);
    }
  }
});

// ---- a browser that has just started -------------------------------------------------------------

test('before the service worker has run, a paired user never reads "Not set up yet"', async () => {
  await page.goto(OPTIONS);
  const { identifier } = await page.session.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    self.titles = [];
    new MutationObserver(() => {
      const t = document.querySelector('.status-title, .conn-title')?.textContent;
      if (t && t !== titles.at(-1)) titles.push(t);
    }).observe(document, { childList: true, subtree: true, characterData: true });` });
  const fresh = async () => { // no status yet
    await setState();
    await sw.evaluate('chrome.storage.session.clear()');
  };
  const counted = { ...CONNECTED, conn: 'unpaired', server: null, since: null }; // it counts the shared tabs before it connects
  try {
    // The popup's question about the tab is what starts the worker, and only then is there a status.
    await sw.evaluate(`{ const { tabs, storage } = chrome; self.realGet = tabs.get;
      let started = false;
      tabs.get = async (id) => {
        if (!started) {
          started = true;
          await storage.session.set(${js({ status: counted })});
          await storage.session.set(${js({ status: CONNECTED })});
        }
        return realGet.call(tabs, id);
      }; }`);
    await fresh();
    await page.goto(`${POPUP}?tabId=${site.tab}`);
    await until(() => page.evaluate('titles.length > 0'), 'the popup');
    await sleep(200);
    assert.deepEqual(await page.evaluate('titles'), ['Connected']);

    // The settings page asks nothing: the worker starts when it does.
    await fresh();
    await page.goto(OPTIONS);
    await until(() => page.evaluate('titles.length > 0'), 'the settings page');
    await write({ status: counted });
    await sleep(100);
    await write({ status: CONNECTED });
    await until(() => page.evaluate(`titles.at(-1) === 'Connected'`), 'the settings page to follow');
    assert.deepEqual(await page.evaluate('titles'), ['Connecting…', 'Connected']);
  } finally {
    await sw.evaluate('chrome.tabs.get = realGet, true');
    await page.session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
});
