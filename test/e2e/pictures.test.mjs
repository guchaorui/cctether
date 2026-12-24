// End-to-end tests for screenshots: that a picture shows what it says, that a point on it is where
// it seems to be, and that the user's tab looks as before afterwards, whatever happens meanwhile.
//
// While Chrome takes a picture of a part of a page, the tab has another size. The page doesn't
// always notice if it is left at that, so these tests look at what is drawn (drawn()).
// Run: node --test test/e2e/pictures.test.mjs

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchChrome } from './lib/chrome.js';

const EXT = process.env.CCTETHER_EXT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const js = JSON.stringify;

let browser;
let sw; // the extension's service worker
let ui; // a page of the extension, for what the user does
let server;
let port;
let base;

const html = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`;
/** Marks of 20×20 CSS px in an 80 px grid, each in a colour of its own that tells where it is. */
const markColor = (col, row) => [40 + col * 10, 40 + row * 4, 200];
const PAGES = {
  '/marks': html('Marks', `<style>body { margin: 0; background: #fff; height: 3200px; position: relative } i { position: absolute; width: 20px; height: 20px }
      #pane { position: absolute; left: 0; top: 160px; width: 240px; height: 240px; overflow: auto; background: #eee }</style>
    <script>
      let hit = null;
      const mark = (parent, col, row) => {
        const m = document.createElement('i');
        m.style.cssText = 'left:' + col * 80 + 'px;top:' + row * 80 + 'px;background:rgb(' + (40 + col * 10) + ',' + (40 + row * 4) + ',200)';
        m.onclick = (e) => { hit = [col, row, e.offsetX, e.offsetY]; };
        parent.append(m);
      };
      for (let row = 0; row < 40; row++) for (let col = 0; col < 12; col++) mark(document.body, col, row);
      if (location.search.includes('pane')) {
        const p = document.createElement('div'); p.id = 'pane'; document.body.append(p);
        for (let row = 0; row < 12; row++) for (let col = 0; col < 3; col++) mark(p, col, row);
      }
      if (location.search.includes('box')) {
        const b = document.createElement('div'); b.id = 'box'; b.style.cssText = 'position:absolute;left:240px;top:1200px;width:300px;height:200px;outline:0';
        document.body.append(b);
        for (let row = 0; row < 2; row++) for (let col = 0; col < 3; col++) mark(b, col, row);
      }
    </script>`),
  '/blocks': html('Blocks', `<style>body { margin: 0; background: #fff } div { position: absolute; left: 0 }</style>
    <div id="a" style="top: 0; width: 200px; height: 90px; background: #00f"></div>
    <div id="b" style="top: 100px; width: 320px; height: 130px; background: #f00"></div>
    <div id="c" style="top: 240px; width: 100px; height: 100px; background: #0f0"></div>
    <div id="flat" style="top: 400px; width: 760px; height: 10px; background: #0ff"></div>
    <div style="top: 3000px; height: 1px">end</div>`),
};

before(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(PAGES[new URL(req.url, 'http://x').pathname] ?? '');
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  ({ port } = server.address());
  base = `http://127.0.0.1:${port}`;
  browser = await launchChrome({ extensions: [EXT], headless: process.env.CCTETHER_HEADED !== '1' });
  sw = await browser.extensionWorker(EXT_ID);
  const { targetId } = await browser.cdp.send('Target.createTarget', { url: `chrome-extension://${EXT_ID}/options/options.html` });
  ui = await browser.cdp.attach(targetId);
  await until(() => ui.evaluate('typeof chrome.tabs?.ungroup === "function"').catch(() => false), 'the extension page');
  await sw.evaluate(SPY);
  // Chrome's "started debugging" bar comes with the first tab and stays: let it be there from the start.
  await ok('find', { tab: await newTab('/blocks?kept'), selector: '#a' });
});

afterEach(async () => {
  await sw.evaluate('Object.assign(self.spy, { busy: 0, deaf: false, calls: [], pictures: [] }), true');
  await shorterWaits(null);
  await setPaused(false);
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

// ---- helpers -----------------------------------------------------------------------------------

async function until(fn, what, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A call as the connection hands it over. */
async function call(tool, args = {}) {
  const r = await sw.evaluate(`self.cctether.onCall(${js(tool)}, ${js(args)}, { session: 'session-pictures' })`);
  if (!r.ok) return { ok: false, code: r.error.code, text: r.error.message };
  const { content } = r.data;
  return { ok: true, code: null, text: content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), image: content.find((c) => c.type === 'image') };
}
async function ok(tool, args) {
  const r = await call(tool, args);
  assert.ok(r.ok, `${tool} ${js(args)} failed: ${r.code}: ${r.text}`);
  return r;
}
async function fails(tool, args, code) {
  const r = await call(tool, args);
  assert.ok(!r.ok, `${tool} ${js(args)} should fail, but: ${r.text}`);
  assert.equal(r.code, code, r.text);
  return r.text;
}

const setPaused = (paused) => ui.evaluate(`chrome.runtime.sendMessage({ type: 'setPaused', paused: ${paused} })`);
const leaveGroup = (tab) => ui.evaluate(`chrome.tabs.ungroup(${tab}).then(() => true)`);
const share = (tab) => ui.evaluate(`(async () => {
  const { windowId } = await chrome.tabs.get(${tab});
  const [g] = await chrome.tabGroups.query({ title: 'cctether', windowId });
  if (g) await chrome.tabs.group({ tabIds: [${tab}], groupId: g.id });
  else await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: [${tab}] }), { title: 'cctether' });
})()`);
/** A shared tab. */
async function newTab(path, { active = true } = {}) {
  const id = await ui.evaluate(`chrome.tabs.create({ url: ${js(base + path)}, active: ${active} }).then((t) => t.id)`);
  await until(() => ui.evaluate(`chrome.tabs.get(${id}).then((t) => t.status === 'complete' && !t.pendingUrl)`), `tab ${id} to load`);
  await share(id);
  return id;
}
const closeTabs = (...tabs) => ui.evaluate(`Promise.allSettled(${js(tabs)}.map((id) => chrome.tabs.remove(id))).then(() => true)`);
const isActive = (tab) => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.active)`);
/** Whether cctether is attached to a tab (not the test, see pageOf). */
const attached = (tab) => spy(`attached.has(${tab})`);
/** The test's own connection to a page, beside cctether's. */
async function pageOf(tab) {
  const { url, active } = await ui.evaluate(`chrome.tabs.get(${tab})`);
  const { targetInfos } = await browser.cdp.send('Target.getTargets');
  const page = await browser.cdp.attach(targetInfos.find((t) => t.type === 'page' && t.url === url).targetId);
  // Without this Chrome draws nothing in the background, and drawn() would wait for ever.
  if (!active) await page.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 400, maxHeight: 400 });
  return page;
}

/**
 * In the worker: notes every picture cctether asks Chrome for, and can make one take long: `busy`
 * keeps the page busy for so many ms, so that the next picture is not done before that. deaf: Chrome
 * doesn't answer until the tab is in front.
 */
const SPY = `(() => {
  const t = self.spy = { busy: 0, deaf: false, calls: [], pictures: [], attached: new Set() };
  const { attach, detach } = chrome.debugger;
  chrome.debugger.attach = (target, ...a) => attach.call(chrome.debugger, target, ...a).then(() => { t.attached.add(target.tabId); });
  chrome.debugger.detach = (target) => detach.call(chrome.debugger, target).then(() => { t.attached.delete(target.tabId); });
  const real = chrome.debugger.sendCommand;
  const update = chrome.tabs.update;
  chrome.tabs.update = (...a) => { t.calls.push('tabs.update'); return update.apply(chrome.tabs, a); };
  chrome.debugger.sendCommand = (target, method, ...a) => {
    t.calls.push(method);
    if (method !== 'Page.captureScreenshot') return real.call(chrome.debugger, target, method, ...a);
    const p = { at: Date.now(), clip: a[0].clip, over: false };
    t.pictures.push(p);
    const { busy } = t;
    t.busy = 0;
    if (busy) real.call(chrome.debugger, target, 'Runtime.evaluate', { expression: '{ const e = performance.now() + ' + busy + '; while (performance.now() < e); }' }).catch(() => {});
    const inFront = async () => { while (t.deaf && !(await chrome.tabs.get(target.tabId)).active) await new Promise((r) => { setTimeout(r, 20); }); };
    const send = () => real.call(chrome.debugger, target, method, ...a);
    return (t.deaf ? inFront().then(send) : send()).finally(() => { p.over = true; });
  };
  return true;
})()`;
const spy = (what) => sw.evaluate(`self.spy.${what}`);
/** Wait until Chrome is in the middle of a picture. */
const inPicture = () => until(() => spy('pictures.some((p) => !p.over)'), 'a picture to be under way');

/** Change the time limits in the worker: ms → ms (a function of nothing else), or null for the real ones. */
const shorterWaits = (change) => sw.evaluate(`(() => {
  self.realTimeout ??= self.setTimeout;
  const change = ${change};
  self.setTimeout = change ? (fn, ms, ...a) => self.realTimeout(fn, change(ms), ...a) : self.realTimeout;
  return true;
})()`);

function pngSize(b64) {
  const b = Buffer.from(b64, 'base64');
  assert.equal(b.toString('ascii', 1, 4), 'PNG');
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

/** RGB of image pixels, decoded by Chrome in the extension's page. */
const pixels = (data, points) => ui.evaluate(`(async () => {
  const im = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
  const c = new OffscreenCanvas(im.width, im.height);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(im, 0, 0);
  return ${js(points)}.map(([x, y]) => Array.from(g.getImageData(x, y, 1, 1).data).slice(0, 3));
})()`);
const like = (a, b, d = 6) => a.every((v, i) => Math.abs(v - b[i]) <= d);

/** What Chrome draws of the tab (a picture of no part of it, which changes no size): its size, and some of its pixels. */
async function drawn(page, points = []) {
  const { data } = await Promise.race([page.send('Page.captureScreenshot', { format: 'png' }), sleep(10_000, {})]);
  if (!data) return { size: 'nothing', px: [] };
  return { size: pngSize(data).join('×'), px: await pixels(data, points) };
}
const ownSize = (tab) => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.width + '×' + t.height)`);
/** The tab must look as the user had it: the whole of it filled, and the page at its place and scale. */
async function looksRight(tab, page, what) {
  let seen;
  const right = async () => {
    const { size, px } = await drawn(page, [[195, 85], [205, 85], [315, 225], [325, 225]]);
    seen = `${size}, the tab is ${await ownSize(tab)}; ${js(px)}`;
    return size === await ownSize(tab) && [[0, 0, 255], [255, 255, 255], [255, 0, 0], [255, 255, 255]].every((c, i) => px[i] && like(px[i], c));
  };
  await until(right, 'the tab', 1500).catch(() => assert.fail(`${what}: ${seen}`));
}

// ---- the user's tab keeps its size ---------------------------------------------------------------

test('pictures of one tab asked for at the same time: each shows what it says, and the tab keeps its size', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  const shots = [['#a', [0, 0, 255]], ['#b', [255, 0, 0]], ['#c', [0, 255, 0]]];
  for (let i = 0; i < 3; i++) {
    const got = await Promise.all([...shots.map(([selector]) => ok('screenshot', { tab, selector, format: 'png' })), ok('screenshot', { tab, format: 'png' })]);
    for (const [k, [selector, color]] of shots.entries()) {
      const [w, h] = pngSize(got[k].image.data);
      const px = await pixels(got[k].image.data, [[2, 2], [w - 3, h - 3]]);
      assert.ok(px.every((p) => like(p, color)), `${selector}: ${js(px)}`);
      assert.match(got[k].text, new RegExp(`element div${selector}, `));
    }
    assert.equal(pngSize(got[3].image.data).join('×'), await ownSize(tab));
    await looksRight(tab, page, `round ${i}`);
  }
  await closeTabs(tab);
});

test('a viewport set or reset while a picture is taken comes after it', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  // No override, then one set in the middle; that one, then undone in the middle.
  await spy('busy = 400');
  let shot = ok('screenshot', { tab, selector: '#a', format: 'png' });
  await inPicture();
  const [set] = await Promise.all([ok('resize_viewport', { tab, width: 440, height: 600 }), shot]);
  assert.match(set.text, /viewport is now 440×600 CSS px/);
  assert.equal(await page.evaluate('innerWidth + "×" + innerHeight'), '440×600');
  await spy('busy = 400');
  shot = ok('screenshot', { tab, format: 'png' });
  await inPicture();
  const [reset] = await Promise.all([ok('resize_viewport', { tab, reset: true }), shot]);
  assert.match(reset.text, /is back at its real viewport/);
  assert.deepEqual(pngSize((await shot).image.data), [440, 600]);
  await looksRight(tab, page, 'after the reset');
  await closeTabs(tab);
});

test('letting go of a tab in the middle of a picture: the call ends at once, the debugger lets go when the picture is over', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  const WAYS = {
    pause: [() => setPaused(true), 'paused', () => setPaused(false)],
    'taken out of the group': [() => leaveGroup(tab), 'not_shared', () => share(tab)],
    // (Also what happens half a minute after the connection has ended.)
    'pairing removed': [() => ui.evaluate("chrome.runtime.sendMessage({ type: 'unpair' })"), 'no_tab', () => {}],
  };
  for (const [name, [act, code, undo]] of Object.entries(WAYS)) {
    for (const shot of [{ selector: '#a' }, {}]) {
      await ok('find', { tab, selector: '#a' });
      await sw.evaluate('Object.assign(self.spy, { busy: 1200, calls: [], pictures: [] }), true');
      const running = call('screenshot', { tab, ...shot });
      await inPicture();
      await sleep(50);
      const done = act();
      const r = await running;
      assert.equal(await spy('pictures[0].over'), false, 'still in the middle');
      assert.equal(r.code, code, `${name}: ${r.text}`);
      await done;
      await until(async () => !(await attached(tab)), 'the debugger to let go', 2000);
      assert.deepEqual((await spy('calls')).filter((c, i, all) => i > all.indexOf('Page.captureScreenshot')), [], `${name}: sent afterwards`);
      await looksRight(tab, page, name);
      await undo();
      // Another call right away waits until the tab is free again.
      await ok('find', { tab, selector: '#a' });
    }
  }
  // Used again while the debugger is only about to let go.
  await spy('busy = 700');
  const running = call('screenshot', { tab, selector: '#a' });
  await inPicture();
  await leaveGroup(tab);
  await share(tab);
  assert.equal((await running).code, 'not_shared');
  await ok('screenshot', { tab, selector: '#b' });
  await looksRight(tab, page, 'used again at once');
  assert.ok(await attached(tab));
  await closeTabs(tab);
});

test('a picture that Chrome does not get done: the debugger lets go after 2 s, and the tab is put right with the next picture', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  for (const next of [['screenshot', { selector: '#b' }], ['resize_viewport', { reset: true }]]) {
    await spy('busy = 6000');
    const running = call('screenshot', { tab, selector: '#a' });
    await inPicture();
    const t0 = Date.now();
    await setPaused(true);
    assert.ok(Date.now() - t0 > 1500, `let go after ${Date.now() - t0} ms`);
    assert.equal((await running).code, 'paused');
    assert.equal(await attached(tab), false);
    assert.equal(await spy('pictures.at(-1).over'), true, 'cut off'); // by the detach
    await setPaused(false);
    await until(() => Promise.race([page.evaluate('true'), sleep(50)]), 'the page to answer');
    assert.notEqual((await drawn(page)).size, await ownSize(tab), 'this test is about a tab at a wrong size');
    await ok(next[0], { tab, ...next[1] });
    await looksRight(tab, page, next[0]);
  }
  await closeTabs(tab);
});

test('a dialog in the middle of a picture ends the call; the next picture waits until that one is over', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  await page.evaluate('addEventListener("resize", () => setTimeout(() => alert("wait"), 0), { once: true }), 1');
  await spy('busy = 200');
  // A viewport other than the picture's: the page notices.
  const text = await fails('screenshot', { tab, selector: '#a' }, 'dialog_open').catch((e) => e.message);
  if (/should fail/.test(text)) return closeTabs(tab); // (the picture was done before the page noticed)
  await ok('handle_dialog', { tab, accept: true });
  await ok('screenshot', { tab, selector: '#b' });
  const pictures = await spy('pictures');
  assert.ok(pictures.length >= 2);
  await looksRight(tab, page, 'after the dialog');
  await closeTabs(tab);
});

test('a page that goes away in the middle of a picture: said soon, and the next page is drawn as it should be', async () => {
  for (const viewport of [null, { width: 500, height: 350 }]) {
    const tab = await newTab('/blocks');
    if (viewport) await ok('resize_viewport', { tab, ...viewport });
    // (Chrome gives no answer then: the next page is in another process.)
    await spy('busy = 1500');
    const t0 = Date.now();
    const running = call('screenshot', { tab, selector: '#b' });
    await inPicture();
    await ui.evaluate(`chrome.tabs.update(${tab}, { url: 'http://localhost:${port}/blocks' }).then(() => 1)`);
    const r = await running;
    assert.ok(Date.now() - t0 < 7000, `after ${Date.now() - t0} ms`); // (not only after 8 s, with the tab brought to the front)
    assert.equal(r.code, 'navigated', r.text);
    assert.match(r.text, /^The page navigated or reloaded while its picture was being taken, so there is none\. Take the screenshot again\.$/);
    // What cctether sees next, and what the user sees.
    const shot = await ok('screenshot', { tab, format: 'png' });
    const page = await pageOf(tab);
    if (viewport) {
      assert.deepEqual(pngSize(shot.image.data), [500, 350]);
      const { px } = await drawn(page, [[195, 85], [205, 85], [315, 225], [325, 225]]);
      assert.ok([[0, 0, 255], [255, 255, 255], [255, 0, 0], [255, 255, 255]].every((c, i) => like(px[i], c)), js(px));
      await ok('resize_viewport', { tab, reset: true });
    }
    await looksRight(tab, page, 'the new page');
    await closeTabs(tab);
  }
});

test('the window resized in the middle of a picture', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  const { windowId } = await ui.evaluate(`chrome.tabs.get(${tab})`);
  const { width, height } = await ui.evaluate(`chrome.windows.get(${windowId})`);
  try {
    for (const [selector, by] of [['#a', 60], ['#b', 20]]) {
      await ok('find', { tab, selector });
      const before = await ownSize(tab);
      await spy('busy = 400');
      const running = ok('screenshot', { tab, selector });
      await inPicture();
      await sleep(50);
      await ui.evaluate(`chrome.windows.update(${windowId}, { width: ${width + by}, height: ${height + by} }).then(() => 1)`);
      await running;
      assert.notEqual(await ownSize(tab), before);
      await looksRight(tab, page, 'after the picture');
    }
  } finally {
    await ui.evaluate(`chrome.windows.update(${windowId}, { width: ${width}, height: ${height} }).then(() => 1)`);
  }
  await closeTabs(tab);
});

test('resize_viewport reset: true gives a tab its size back that something else has left at a wrong one', async () => {
  // Past cctether's queue: two pictures at once (the page doesn't notice), and an override that ends in the middle of one.
  const WAYS = {
    'two pictures': (tab) => `const send = (width) => chrome.debugger.sendCommand({ tabId: ${tab} }, 'Page.captureScreenshot',
      { clip: { x: 0, y: 0, width, height: 90, scale: 1 }, captureBeyondViewport: true }); Promise.all([send(200), send(320)]).then(() => 1)`,
    'an override': (tab) => `const send = (method, params) => chrome.debugger.sendCommand({ tabId: ${tab} }, method, params);
      send('Emulation.setDeviceMetricsOverride', { width: 440, height: 300, deviceScaleFactor: 0, mobile: false })
        .then(() => Promise.all([send('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 200, height: 90, scale: 1 } }), send('Emulation.clearDeviceMetricsOverride')]))
        .then(() => send('Emulation.clearDeviceMetricsOverride')).then(() => 1)`,
  };
  for (const [name, way] of Object.entries(WAYS)) for (const active of [true, false]) {
    const tab = await newTab('/blocks', { active });
    const page = await pageOf(tab);
    await ok('find', { tab, selector: '#a' });
    let tries = 0;
    do {
      assert.ok(++tries < 10, `${name}: this test is about a tab at a wrong size`);
      await sw.evaluate(`{ ${way(tab)} }`);
    } while ((await drawn(page)).size === await ownSize(tab));
    await page.evaluate('window.sizes = []; addEventListener("resize", () => sizes.push([innerWidth, innerHeight])); 1');
    const r = await ok('resize_viewport', { tab, reset: true });
    assert.match(r.text, /has no viewport override from cctether; its viewport is \d+×\d+ CSS px\.$/);
    await looksRight(tab, page, `${name}, ${active ? 'in front' : 'in the background'}`);
    // The page hardly notices: a layout for a few px would confuse it. (One in the background may
    // first hear of the size from before.)
    const [w, h] = (await ownSize(tab)).split('×').map(Number);
    const sizes = await page.evaluate('sizes');
    assert.ok(sizes.slice(sizes.findIndex(([a, b]) => a === w && b === h)).every(([a, b]) => a === w && b >= h - 1), js(sizes));
    await closeTabs(tab);
  }
});
