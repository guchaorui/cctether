// End-to-end tests for screenshots: that a picture shows what it says, that a point on it is where
// it seems to be, and that the user's tab looks as before afterwards, whatever happens meanwhile.
//
// While Chrome takes a picture of a part of a page, the tab has another size. The page doesn't
// always notice if it is left at that, so these tests look at what is drawn (drawn()).
// Run: node --test test/e2e/pictures.test.mjs

import { test, before, after, beforeEach, afterEach } from 'node:test';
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
let kept; // a tab that stays open
let withBar; // the height of the tab in front, with Chrome's "started debugging" bar above it

const html = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`;
/** Marks of 20×20 CSS px in an 80 px grid, each in a colour of its own that tells where it is. */
const markColor = (col, row) => [40 + col * 10, 40 + row * 4, 200];
const PAGES = {
  // Boxes that are shown bigger or smaller than they are laid out. Red: what can be seen; blue: what is beside the box.
  '/scaled': html('Scaled', `<style>body { margin: 0; height: 2000px; background: #00f } .box { width: 200px; height: 100px; background: #0f0 } .box > div { background: #f00 }</style>
    <div style="position: absolute; top: 0; left: 0; transform: scale(1.5); transform-origin: 0 0"><div class="box" style="overflow: auto; scrollbar-width: none"><div id="big" style="width: 180px; height: 90px"></div><p style="height: 900px"></p></div></div>
    <div style="position: absolute; top: 200px; left: 0; transform: scale(.5); transform-origin: 0 0"><div class="box" style="overflow: hidden"><div id="small" style="height: 300px"></div></div></div>
    <div style="position: absolute; top: 300px; left: 0; zoom: 1.5"><div class="box" style="overflow: hidden"><div id="zoomed" style="width: 180px; height: 90px"></div></div></div>
    <div style="position: absolute; top: 500px; left: 0; zoom: .5"><div class="box" style="overflow: hidden"><div id="unzoomed" style="height: 300px"></div></div></div>`),
  '/marks': html('Marks', `<style>body { margin: 0; background: #fff; height: 3200px; position: relative } i { position: absolute; width: 20px; height: 20px }
      #pane { position: absolute; left: 0; top: 160px; width: 240px; height: 240px; overflow: auto; background: #eee }</style><body>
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
  '/inner-bars': html('Inner bars', `<style>body { margin: 0; height: 2400px; position: relative } .b { overflow: auto; width: 200px; height: 150px; background: #eee } .b p { margin: 0; height: 900px }</style>
    <aside class="b" id="fixed" style="position: fixed; left: 0; top: 0"><p>1</p></aside>
    <div class="b" id="abs" style="position: absolute; left: 220px; top: 0; border: 3px solid #000"><p>2</p></div>
    <div class="b" id="both" style="position: absolute; left: 0; top: 200px"><p style="width: 900px">3</p></div>
    <div class="b" id="below" style="position: absolute; left: 220px; top: 200px"><p style="width: 900px; height: 20px">4</p></div>
    <div class="b" id="rtl" style="position: absolute; left: 440px; top: 0; direction: rtl"><p>5</p></div>
    <iframe id="frame" style="position: absolute; left: 440px; top: 200px; width: 200px; height: 150px" srcdoc="<body style='margin:0'><p style='height:900px'>6</p>"></iframe>`),
  '/blocks': html('Blocks', `<style>body { margin: 0; background: #fff } div { position: absolute; left: 0 }</style>
    <div id="a" style="top: 0; width: 200px; height: 90px; background: #00f"></div>
    <div id="b" style="top: 100px; width: 320px; height: 130px; background: #f00"></div>
    <div id="c" style="top: 240px; width: 100px; height: 100px; background: #0f0"></div>
    <div id="flat" style="top: 400px; width: 760px; height: 10px; background: #0ff"></div>
    <div style="top: 3000px; height: 1px">end</div>`),
  // Notes how narrow its rows get, and has places of scrolling to lose.
  '/long': html('Long', `<style>body { margin: 0; font: 14px sans-serif } #pane { height: 100px; overflow: auto } #pane p { height: 900px; width: 3000px }</style>
    <input id="i"><div id="pane"><p>pane</p></div><ol>${'<li>A row with enough words in it to be extremely tall in a page one px wide</li>'.repeat(600)}</ol>
    <script>const own = new CSSStyleSheet(); own.replaceSync('li { color: #123 }'); document.adoptedStyleSheets = [own]; let least = Infinity;
      new ResizeObserver((es) => { least = Math.min(least, es[0].contentRect.width); }).observe(document.querySelector('li'));</script>`),
  '/columns': html('Columns', `<style>body { margin: 0 } #sheet { width: 400px; height: 145px; overflow: auto; scrollbar-width: none } #sheet div { width: 800px; height: 55px }
    #sheet b { position: sticky; left: 0; display: block; width: 80px; height: 55px; background: inherit }</style>
    <div id="sheet">${[...Array(6).keys()].map((i) => `<div style="background: rgb(${20 * i}, ${250 - 20 * i}, 100)"><b></b></div>`).join('')}</div>`),
  '/low': html('Low', `<style>html, body { margin: 0; height: 100%; overflow: hidden } #sheet { position: fixed; top: calc(100vh - 98px); width: 400px; height: 145px; overflow: auto; scrollbar-width: none }
    #sheet div { height: 55px }</style><div id="sheet">${[...Array(6).keys()].map((i) => `<div style="background: rgb(${20 * i}, ${250 - 20 * i}, 100)"></div>`).join('')}</div>`),
  // A page that scrolls in a box, as many do, with things in that box, and one around it, that stay in place meanwhile.
  '/app': html('App', `<style>html, body { margin: 0; height: 100%; overflow: hidden } #root { height: 100%; overflow-y: auto; scrollbar-width: none }
      #back { position: fixed; inset: 0; background: #eeeeff; z-index: -1 } #nav { position: fixed; top: 0; left: 0; right: 0; height: 40px; background: #0000ff; z-index: 5 }
      section { position: relative; height: 500px; padding-left: 300px } section p { margin: 0; height: 490px; background: #ffffff; border-bottom: 10px solid #000 }
      h2 { position: sticky; top: 60px; float: left; margin: 100px 0 0 -300px; width: 200px; height: 40px; background: #00aa00 }
      #cookie { position: fixed; left: 400px; bottom: 20px; width: 200px; height: 50px; background: #ff0000; z-index: 6 }
      #chat { position: fixed; right: 20px; bottom: 100px; width: 0; height: 0; z-index: 6 } #chat button { position: absolute; right: 0; bottom: 0; width: 40px; height: 40px; border: 0; background: #ff00ff }
      #toasts { position: fixed; inset: 0; z-index: 9; pointer-events: none } #up { position: fixed; left: 220px; bottom: 100px; width: 30px; height: 30px; background: #ffff00; display: none }
      #ribbon { position: absolute; left: 0; right: 0; top: 45%; height: 50px; background: #00ffff; z-index: 7 }</style>
    <div id="root"><div id="back"></div><div id="nav"></div>${'<section><h2></h2><p></p></section>'.repeat(6)}<div id="cookie">We use cookies</div><div id="chat"><button></button></div><div id="toasts"></div><div id="up"></div></div>
    <div id="ribbon">around it</div>
    <script>let seen = 0; root.addEventListener('scroll', () => { up.style.display = root.scrollTop > 100 ? 'block' : 'none'; });
      const watch = () => new MutationObserver((l) => { seen += l.filter((m) => m.target !== up).length; }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });</script>`),
  // Things that stay in the window while the page scrolls, and things that don't.
  '/bars': html('Bars', `<style>body { margin: 0; height: 4000px } #back { position: fixed; inset: 0; background: #eef } button { position: absolute; left: 20px; width: 200px; height: 30px }
      #top, #bottom { position: fixed; left: 0; right: 0; height: 40px; background: #d33; z-index: 5 } #top { top: 0 } #bottom { bottom: 0 }
      #toasts { position: fixed; inset: 0; pointer-events: none; z-index: 6 } #help { position: absolute; right: 20px; bottom: 60px; width: 10px; height: 10px; background: #0a0; pointer-events: auto }
      table { position: absolute; left: 260px; top: 600px; width: 240px; border-spacing: 0 } th { position: sticky; top: 40px; height: 40px; padding: 0; background: #fc6 } td { height: 40px; padding: 0 }
      #column { position: absolute; left: 540px; top: 600px; width: 120px; height: 2000px; background: #ddd } #menu { position: sticky; top: 60px; height: 100px; background: #a6f }</style>
    <div id="back"></div><div id="top"></div><div id="bottom"></div><div id="toasts"><div id="help"></div></div>
    <div id="chat" style="position: fixed; right: 100px; bottom: 100px; z-index: 6"><button id="ask" style="left: auto; right: 0; bottom: 0; width: 40px; height: 40px"></button></div>
    <div style="position: absolute; left: 700px; top: 1700px; width: 40px; height: 900px"><div style="position: sticky; top: 60px; height: 0"><button id="flag" style="left: 0; top: 0; width: 40px; height: 40px"></button></div></div>
    <div id="column"><div id="menu"></div></div><button id="dot" style="left: 700px; top: 205px; width: 8px; height: 8px; padding: 0; border: 0"></button>
    <script>
      let hit = null;
      addEventListener('click', (e) => { hit = e.target.id || e.target.localName; });
      for (let y = 10; y < 4000; y += 50) document.write('<button id="b' + y + '" style="top:' + y + 'px">at ' + y + '</button>');
      document.write('<table><thead><tr><th id="head">Head</th></tr></thead><tbody>');
      for (let i = 1; i < 50; i++) document.write('<tr><td id="r' + i + '">Row ' + i + '</td></tr>');
      document.write('</tbody></table>');
    </script>`),
  // Green at 768 px and more, red below; blue in quirks mode, whose <html> is narrower than the window.
  '/breakpoint': html('Breakpoint', `<style>body { margin: 0; height: 3000px; background: #f00 } @media (width >= 48rem) { body { background: #0f0 } }</style>`),
  '/quirks': '<title>Quirks</title><style>html { width: 400px; overflow: hidden } body { margin: 0; height: 300px; overflow: auto } div { height: 3000px; background: #00f }</style><div id="box"></div>',
  '/many': html('Many', `<style>.head { position: sticky; top: 0; height: 20px; background: #eee } i { display: inline-block; width: 40px; height: 12px; border: 1px solid }</style><body>
    <script>document.body.innerHTML = Array.from({ length: 1500 }, (_, i) => '<section><div class="head">' + i + '</div>' + '<i></i>'.repeat(40) + '</section>').join('');</script>`),
  '/boxes': html('Boxes', `<style>body { margin: 0; height: 2000px } .box { position: absolute; width: 300px; height: 200px } .box > div { background: linear-gradient(#fff, #00f) }</style>
    <div class="box" id="tall" style="top: 0; left: 0; overflow: auto"><div id="long" style="height: 900px"></div></div>
    <div class="box" id="flat" style="top: 0; left: 320px; overflow: auto"><div id="wide" style="width: 900px; height: 100px"></div></div>
    <div class="box" id="shut" style="top: 220px; left: 0; overflow: hidden"><div id="hidden" style="height: 900px"></div></div>
    <div class="box" id="fits" style="top: 220px; left: 320px; overflow: auto"><div id="part" style="height: 150px"></div><div style="height: 700px"></div></div>
    <div class="box" id="list" style="top: 0; left: 640px; width: 100px; height: 100px; overflow: auto"><div style="height: 400px"></div><div id="last" style="height: 50px; background: #f00"></div></div>
    <div style="margin: 760px 0 0; width: 200px; height: 100px; overflow: auto"><div style="height: 300px; background: #0ff"></div><div id="escapes" style="position: absolute; top: 760px; left: 100px; width: 180px; height: 150px; background: #f0f"></div></div>
    <div class="box" id="slides" style="top: 760px; left: 320px; width: 200px; height: 100px; overflow: hidden"><div id="next" style="position: absolute; left: 260px; top: 0; width: 100px; height: 100px; background: #000"></div></div>
    <iframe id="frame" style="position: absolute; top: 440px; left: 0; width: 400px; height: 300px" srcdoc="<body style='margin: 0'><div id='inbox' style='height: 200px; overflow: auto'><div id='inner' style='height: 900px; background: #0f0'>x</div></div>"></iframe>`),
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
  kept = await newTab('/blocks?kept');
  const without = await shownHeight();
  await ok('find', { tab: kept, selector: '#a' });
  await until(async () => (await shownHeight()) < without, "Chrome's bar");
  await sizeKept();
  withBar = await shownHeight();
});

beforeEach(async () => {
  // Chrome's "started debugging" bar takes room from the page, and is there while cctether is attached
  // to any tab: to this one from the start, as a test before may have made it let go (a pause).
  await ok('find', { tab: kept, selector: '#a' });
  await until(async () => (await shownHeight()) === withBar, "Chrome's bar");
});

afterEach(async () => {
  await sw.evaluate('Object.assign(self.spy, { busy: 0, next: "", lost: 0, deaf: false, calls: [], pictures: [] }), true');
  await shorterWaits(null);
  await setPaused(false);
  // What a failed test has left open would be taken for the next one's (pageOf goes by address).
  await ui.evaluate(`chrome.tabs.query({ url: 'http://*/*' }).then((ts) => Promise.allSettled(ts.filter((t) => !t.url.endsWith('?kept')).map((t) => chrome.tabs.remove(t.id)))).then(() => 1)`);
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
  if (active) await sizeKept(); // (the bar slides into each new tab, on a Mac step by step)
  return id;
}
/** Wait until the tab in front keeps its size. */
async function sizeKept() {
  let last;
  await until(async () => { const h = last; last = await shownHeight(); await sleep(150); return h === last; }, 'the tab to keep its size');
}
const closeTabs = (...tabs) => ui.evaluate(`Promise.allSettled(${js(tabs)}.map((id) => chrome.tabs.remove(id))).then(() => true)`);
const shownHeight = () => ui.evaluate('chrome.tabs.query({ active: true }).then(([t]) => t.height)');
const isActive = (tab) => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.active)`);
/** Whether cctether is attached to a tab (not the test, see pageOf). */
const attached = (tab) => spy(`attached.has(${tab})`);
/** The test's own connection to a page, beside cctether's. */
async function pageOf(tab, { still = false } = {}) {
  const { url, active } = await ui.evaluate(`chrome.tabs.get(${tab})`);
  const { targetInfos } = await browser.cdp.send('Target.getTargets');
  const page = await browser.cdp.attach(targetInfos.find((t) => t.type === 'page' && t.url === url).targetId);
  // Without this Chrome draws nothing in the background, and drawn() would wait for ever. (still: no drawn())
  if (!active && !still) await page.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 400, maxHeight: 400 });
  return page;
}

/**
 * In the worker: notes every picture cctether asks Chrome for, and can make one take long: `busy`
 * keeps the page busy for so many ms, so that the next picture is not done before that (a list: the next
 * ones), and `next` is what the page does then. deaf: Chrome doesn't answer until the tab is in front.
 * lost: so many pictures are never answered.
 */
const SPY = `(() => {
  const t = self.spy = { busy: 0, next: '', lost: 0, deaf: false, calls: [], pictures: [], attached: new Set() };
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
    if (t.lost > 0) { t.lost--; return new Promise(() => {}); }
    const { next } = t;
    const [busy = 0, ...later] = [t.busy].flat();
    Object.assign(t, { busy: later, next: '' });
    if (busy) real.call(chrome.debugger, target, 'Runtime.evaluate', { expression: '{ setTimeout(() => { ' + next + ' }, 0); const e = performance.now() + ' + busy + '; while (performance.now() < e); }' }).catch(() => {});
    const inFront = async () => { while (t.deaf && !(await chrome.tabs.get(target.tabId)).active) await new Promise((r) => { setTimeout(r, 20); }); };
    const send = () => real.call(chrome.debugger, target, method, ...a);
    return (t.deaf ? inFront().then(send) : send()).finally(() => { p.over = true; p.end = Date.now(); });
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
/** A full-page picture of /blocks: each block once, at its place. (Disturbed, Chrome fills it with copies of what is in the window.) */
async function showsAllBlocks(image, what) {
  const [w, h] = pngSize(image.data);
  const k = h / 3001;
  const px = await pixels(image.data, [[20, 45], [20, 165], [20, 290], ...Array.from({ length: 24 }, (_, i) => [20, 500 + i * 100])].map(([x, y]) => [Math.round(x * k), Math.round(y * k)]));
  const want = [[0, 0, 255], [255, 0, 0], [0, 255, 0], ...Array(24).fill([255, 255, 255])];
  assert.ok(want.every((c, i) => like(px[i], c)), `${what}: ${w}×${h} ${js(px)}`);
}
const shotNumber = (text) => Number(/This is screenshot (\d+)/.exec(text)[1]);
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
      await ok('screenshot', { tab }); // (the first one after such an end makes sure of the size)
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
  // (The next call has to begin after the extension has heard that the tab is back: else it is one the user stopped, too.)
  await sw.evaluate(`self.isBack = new Promise((done) => {
    chrome.tabs.onUpdated.addListener(function on(id, info) {
      if (id !== ${tab} || !(info.groupId > -1)) return;
      chrome.tabs.onUpdated.removeListener(on);
      done(true);
    });
  }), true`);
  await leaveGroup(tab);
  await share(tab);
  assert.equal((await running).code, 'not_shared');
  await sw.evaluate('self.isBack');
  await ok('screenshot', { tab, selector: '#b' });
  await looksRight(tab, page, 'used again at once');
  assert.ok(await attached(tab));
  await closeTabs(tab);
});

test('a picture that Chrome does not get done: the debugger lets go all the same, and the tab is put right with the next picture', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  // One that takes 3 s is waited for.
  await ok('screenshot', { tab });
  await spy('busy = 3000');
  const late = call('screenshot', { tab, selector: '#a' });
  await inPicture();
  await setPaused(true);
  assert.equal((await late).code, 'paused');
  await until(async () => !(await attached(tab)), 'the debugger to let go');
  await looksRight(tab, page, 'after 3 s');
  await setPaused(false);
  // It would wait 10 s: here 2.
  await shorterWaits((ms) => (ms === 10_000 ? 2000 : ms));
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

test('the debugger let go by Chrome in the middle of a picture: the next one puts the tab right, also if other calls come before it', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  // As when the user closes Chrome's bar: Chrome cuts off the command, then says it has detached.
  const cutOff = `chrome.debugger.detach({ tabId: ${tab} }).then(() => { chrome.debugger.onDetach.dispatch({ tabId: ${tab} }, 'target_closed'); return 1; })`;
  for (const between of [false, true]) {
    await ok('find', { tab, selector: '#a' });
    await spy('busy = 700');
    const running = call('screenshot', { tab, selector: '#a' });
    await inPicture();
    await sw.evaluate(cutOff);
    assert.equal((await running).code, 'no_tab');
    await until(() => Promise.race([page.evaluate('true'), sleep(50)]), 'the page to answer');
    assert.notEqual((await drawn(page)).size, await ownSize(tab), 'this test is about a tab at a wrong size');
    if (between) {
      await ok('find', { tab, selector: '#a' });
      await sw.evaluate(cutOff);
    }
    const { image } = await ok('screenshot', { tab, format: 'png' });
    assert.equal(pngSize(image.data).join('×'), await ownSize(tab));
    await looksRight(tab, page, `${between}`);
  }
  await closeTabs(tab);
});

test('a dialog in the middle of a picture ends the call; the next picture waits until that one is over', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  await sw.evaluate('Object.assign(self.spy, { busy: 200, next: "alert(1)" }), true');
  await fails('screenshot', { tab, selector: '#a' }, 'dialog_open');
  assert.equal(await spy('pictures[0].over'), false, 'still in the middle');
  await ok('handle_dialog', { tab, accept: true });
  const { image } = await ok('screenshot', { tab, selector: '#b', format: 'png' });
  assert.ok((await pixels(image.data, [[2, 2], [637, 257]])).every((p) => like(p, [255, 0, 0])));
  const [one, two] = await spy('pictures');
  assert.ok(one.end <= two.at, js([one, two]));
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

test('no size is set while Chrome is still at a picture that nobody waits for any more', async () => {
  const tab = await newTab('/blocks');
  // The page goes away in the middle of a picture. The one that then gives the tab its size back takes long.
  await spy('busy = [1500, 5000]');
  const running = call('screenshot', { tab, selector: '#b' });
  await inPicture();
  await ui.evaluate(`chrome.tabs.update(${tab}, { url: 'http://localhost:${port}/blocks' }).then(() => 1)`);
  assert.equal((await running).code, 'navigated');
  await ok('resize_viewport', { tab, width: 440, height: 600 });
  const [, slow] = await spy('pictures');
  assert.ok(slow.over, js(slow));
  const page = await pageOf(tab);
  assert.equal(await page.evaluate('innerWidth + "×" + innerHeight'), '440×600');
  assert.equal((await drawn(page)).size, '440×600');
  await ok('resize_viewport', { tab, reset: true });
  await looksRight(tab, page, 'after the reset');
  // Nor does one that Chrome never answers stand in the way for ever.
  await sw.evaluate('Object.assign(self.spy, { busy: [1500], lost: 0, pictures: [] }), true');
  const again = call('screenshot', { tab, selector: '#b' });
  await inPicture();
  await spy('lost = 1');
  await ui.evaluate(`chrome.tabs.update(${tab}, { url: '${base}/blocks?again' }).then(() => 1)`);
  assert.equal((await again).code, 'navigated');
  await until(() => sw.evaluate(`!self.cctether.existingSession(${tab}).lanes.size`), 'the tab to be free');
  await shorterWaits((ms) => ms / 10); // (it would take the whole time of a call, and 30 s)
  await sw.evaluate(`self.cctether.existingSession(${tab}).pictureAt -= 40_000`);
  assert.match(await fails('screenshot', { tab }, 'timeout'), /^Not done: Chrome was still busy with an earlier picture of the tab\. Try again\.$/);
  await shorterWaits(null);
  const { image } = await ok('screenshot', { tab, format: 'png' });
  assert.equal(pngSize(image.data).join('×'), await ownSize(tab));
  await looksRight(tab, await pageOf(tab), 'after one without an answer');
  await closeTabs(tab);
});

test('a picture whose page goes before its turn has come is never begun', async () => {
  const tab = await newTab('/blocks');
  await ok('screenshot', { tab });
  // One that nobody waits for any more, and Chrome is still at it.
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); let over;
    s.picture = new Promise((r) => { over = r; }).then(() => { s.picture = null; }); s.pictureAt = Date.now(); self.pictureOver = over; return true; })()`);
  await sw.evaluate('Object.assign(self.spy, { calls: [], pictures: [] }), true');
  const running = call('screenshot', { tab, selector: '#b' });
  await sleep(500);
  await ui.evaluate(`chrome.tabs.update(${tab}, { url: '${base}/blocks?next' }).then(() => 1)`);
  assert.equal((await running).code, 'navigated');
  await until(() => sw.evaluate(`!self.cctether.existingSession(${tab}).lanes.size`), 'the tab to be free');
  await sw.evaluate('self.pictureOver(), true');
  await sleep(500);
  assert.deepEqual((await spy('calls')).filter((c) => /captureScreenshot|DeviceMetrics/.test(c)), []);
  await looksRight(tab, await pageOf(tab), 'the next page');
  await closeTabs(tab);
});

test('a size that Chrome refused to put right is put right with the next picture', async () => {
  const tab = await newTab('/blocks');
  await ok('screenshot', { tab });
  // (The picture that does it has a quality of 1.)
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); s.unsettled = true; const real = chrome.debugger.sendCommand; self.refusals = 0;
    chrome.debugger.sendCommand = (t, m, p) => (m === 'Page.captureScreenshot' && p.quality === 1 && self.refusals < 5 ? (self.refusals++, Promise.reject(new Error('{"code":-32000,"message":"Unable to capture screenshot"}'))) : real.call(chrome.debugger, t, m, p));
    return true; })()`);
  await ok('screenshot', { tab });
  assert.equal(await sw.evaluate('self.refusals'), 5);
  assert.equal(await sw.evaluate(`self.cctether.existingSession(${tab}).unsettled`), true);
  await ok('screenshot', { tab });
  assert.equal(await sw.evaluate(`self.cctether.existingSession(${tab}).unsettled`), false);
  await looksRight(tab, await pageOf(tab), 'after the second');
  await closeTabs(tab);
});

test('resize_viewport behind a set_color_scheme that takes long comes back in time, and changes nothing afterwards', async () => {
  const tab = await newTab('/blocks');
  await ok('find', { tab, selector: '#a' });
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); s.emulationQueue = new Promise((r) => { self.go = r; }); return true; })()`);
  const t0 = Date.now();
  const r = await sw.evaluate(`self.cctether.runTool('resize_viewport', ${js({ tab, width: 500, height: 400 })}, { startedAt: Date.now() - 27_000 }).then(() => 'done', (e) => e.code + ': ' + e.message)`);
  assert.match(r, /^timeout: Not done: /);
  assert.ok(Date.now() - t0 < 2500, `${Date.now() - t0} ms, 1000 were left`);
  await sw.evaluate('self.go(), true');
  await sleep(300);
  assert.equal(await sw.evaluate(`self.cctether.existingSession(${tab}).viewport`), null);
  await looksRight(tab, await pageOf(tab), 'afterwards');
  await closeTabs(tab);
});

test('a picture that has gone away with its page, twice in a row, does not keep a pause waiting', async () => {
  const tab = await newTab('/blocks');
  const goTo = (path) => ui.evaluate(`chrome.tabs.update(${tab}, { url: ${js(base)} + '${path}' }).then(() => 1)`);
  await spy('lost = 2');
  const running = call('screenshot', { tab, selector: '#b' });
  await until(() => spy('pictures.length === 1'), 'the picture');
  await goTo('/blocks?one');
  assert.equal((await running).code, 'navigated');
  // The one that puts the size of the tab right, and the page goes again.
  await until(() => spy('pictures.length === 2'), 'the picture that gives the tab its size');
  await goTo('/blocks?two');
  await until(() => sw.evaluate(`!self.cctether.existingSession(${tab}).lanes.size`), 'the tab to be free');
  await sleep(1500);
  const from = Date.now();
  await setPaused(true);
  assert.ok(Date.now() - from < 2000, `${Date.now() - from} ms`);
  assert.equal(await attached(tab), false);
  await setPaused(false);
  const page = await pageOf(tab);
  await ok('screenshot', { tab });
  await looksRight(tab, page, 'afterwards');
  await closeTabs(tab);
});

test('a viewport call on a page that does not answer comes back in time', async () => {
  const tab = await newTab('/blocks');
  await ok('resize_viewport', { tab, width: 440, height: 600 });
  const page = await pageOf(tab);
  for (const args of [{ width: 500, height: 600 }, { reset: true }]) {
    page.evaluate('{ const e = performance.now() + 5000; while (performance.now() < e); }').catch(() => {});
    await sleep(100);
    const t0 = Date.now();
    // (As if it had waited for its turn until 1.5 s before its end.)
    await sw.evaluate(`self.cctether.runTool('resize_viewport', ${js({ tab, ...args })}, { startedAt: Date.now() - 26_500 }).catch(() => {}).then(() => 1)`);
    assert.ok(Date.now() - t0 < 3000, `${js(args)}: ${Date.now() - t0} ms, 1500 were left`);
    await until(() => Promise.race([page.evaluate('true'), sleep(50)]), 'the page to answer');
  }
  await closeTabs(tab);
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
      const running = ok('screenshot', { tab, ...(by === 60 ? { selector } : { full_page: true }), format: 'png' });
      await inPicture();
      await sleep(50);
      await ui.evaluate(`chrome.windows.update(${windowId}, { width: ${width + by}, height: ${height + by} }).then(() => 1)`);
      const { image, text } = await running;
      assert.notEqual(await ownSize(tab), before);
      await looksRight(tab, page, 'after the picture');
      // The picture is one of what was asked for, and its points can be used.
      if (by === 60) assert.ok((await pixels(image.data, [[2, 2], [397, 177]])).every((p) => like(p, [0, 0, 255])));
      else await showsAllBlocks(image, 'resized');
      await ok('click', { tab, x: 5, y: 5, screenshot: shotNumber(text) });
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

test('a full-page picture leaves the page laid out as it was, scrollbars and all', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  const layout = () => page.evaluate('[document.documentElement.clientWidth, innerWidth, innerHeight].join()');
  await page.evaluate("document.querySelector('#flat').remove(); document.body.insertAdjacentHTML('beforeend', '<div id=right style=\"left: auto; right: 0; top: 1000px; width: 30px; height: 700px; background: #f0f\"></div>'); document.body.style.cssText = 'position: relative; height: 3000px'");
  const own = await layout();
  for (const viewport of [null, { width: 500, height: 350 }]) {
    if (viewport) await ok('resize_viewport', { tab, ...viewport });
    const before = await layout();
    for (const args of [{ full_page: true }, { selector: '#right' }]) {
      const { image } = await ok('screenshot', { tab, format: 'png', ...args });
      const [w, h] = pngSize(image.data);
      // As in the window: the element at the right edge is where it was measured.
      const at = args.selector ? [[1, 5], [w - 2, 5]] : [2, 25].map((right) => [w - Math.max(2, Math.round((h * right) / 3001)), Math.round((h * 1100) / 3001)]);
      assert.ok((await pixels(image.data, at)).every((p) => like(p, [255, 0, 255])), js([args, await pixels(image.data, at)]));
      // (With a size set by resize_viewport they are gone until the reset: that size counts, see below.)
      if (!viewport) assert.equal(await layout(), before, js(args));
    }
  }
  await ok('resize_viewport', { tab, reset: true });
  assert.equal(await layout(), own);
  await page.evaluate('scrollTo(0, 0)');
  await looksRight(tab, page, 'afterwards');
  await closeTabs(tab);
});

test('for a picture of more than the window the page is never laid out as narrow as Chrome makes it for a moment, and nothing in it scrolls', async () => {
  // (That takes long, and articles of Wikipedia never came to an end, with ever more memory in use.)
  const tab = await newTab('/long');
  const page = await pageOf(tab);
  const state = () => page.evaluate('[scrollX, scrollY, pane.scrollLeft, pane.scrollTop, document.activeElement.id, document.adoptedStyleSheets.length, document.adoptedStyleSheets[0] === own].join()');
  for (const [what, css] of [['plain', ''], ['max-height', 'body { max-height: 100vh }'], ['hidden across', 'body { overflow-x: hidden }'],
    ['wide', 'ol { width: 4000px }'], ['right to left', 'html { direction: rtl } ol { width: 4000px }'], ['100vw', 'ol { width: 4000px } li { width: 100vw }'],
    ['the body scrolls', 'html { height: 100%; overflow: hidden } body { height: 100%; overflow: auto }']]) {
    await page.evaluate(`{ let st = document.querySelector('#extra'); if (!st) { st = document.createElement('style'); st.id = 'extra'; document.head.append(st); } st.textContent = ${js(css)};
      i.focus({ preventScroll: true }); scrollTo(${what === 'right to left' ? -700 : 700}, 5000); document.body.scrollTop = 5000; pane.scrollTo(300, 200); 1 }`);
    await sleep(200);
    await page.evaluate('least = Infinity, 1');
    const before = await state();
    const place = await page.evaluate('document.body.scrollTop');
    await ok('screenshot', { tab, full_page: true });
    await sleep(100);
    assert.equal(await state(), before, what);
    assert.equal(await page.evaluate('document.body.scrollTop'), place, what);
    if (what === '100vw') continue; // (these rows do get narrow, but the page no taller)
    assert.ok(await page.evaluate('least > 300'), `${what}: a row was ${await page.evaluate('least')} px wide`);
  }
  await ok('screenshot', { tab, selector: 'ol' });
  assert.ok(await page.evaluate('least > 300'), `the list: a row was ${await page.evaluate('least')} px wide`);
  await closeTabs(tab);
});

/** How many separate blocks of a colour there are down a column of the image; tops: where they start. */
const blocksOf = (data, x, color) => ui.evaluate(`(async () => {
  const im = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
  const c = new OffscreenCanvas(im.width, im.height); const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(im, 0, 0);
  const d = g.getImageData(Math.round(${x} * im.width), 0, 1, im.height).data; const tops = [];
  for (let y = 0, was = false; y < im.height; y++) { const is = ${js(color)}.every((v, i) => Math.abs(d[y * 4 + i] - v) < 40); if (is && !was) tops.push(y / im.height); was = is; }
  return tops; })()`);

test('all of what scrolls in a box, in one picture: what stays in place meanwhile is in it once, headings that stick are where they belong', async () => {
  const tab = await newTab('/app');
  const page = await pageOf(tab);
  await ok('resize_viewport', { tab, width: 1000, height: 700 });
  const whole = () => ok('screenshot', { tab, selector: '#root', full_page: true, format: 'png' });
  const state = () => page.evaluate(`[root.scrollTop, document.getAnimations().length, seen, ...['#nav', '#cookie', '#chat', '#ribbon', 'h2'].map((q) => { const c = getComputedStyle(document.querySelector(q)); return c.opacity + c.top; })].join()`);
  await page.evaluate('root.scrollTop = 130, watch(), 1');
  await sleep(100);
  const before = await state();
  const r = await whole();
  assert.equal(await state(), before, 'everything is as it was, and the page has noticed nothing');
  const { data } = r.image;
  const near = (tops, wanted, what) => { assert.equal(tops.length, wanted.length, `${what}: ${tops}`); tops.forEach((t, i) => assert.ok(Math.abs(t * 3000 - wanted[i]) < 6, `${what}: ${t * 3000}, not ${wanted[i]}`)); };
  near(await blocksOf(data, 0.1, [0, 170, 0]), [0, 1, 2, 3, 4, 5].map((i) => i * 500 + 100), 'the headings');
  near(await blocksOf(data, 0.95, [0, 0, 255]), [0], 'the bar at the top');
  near(await blocksOf(data, 0.59, [255, 0, 0]), [2930], 'the cookie bar');
  near(await blocksOf(data, 0.96, [255, 0, 255]), [2860], 'the button of the chat, all of it');
  near(await blocksOf(data, 0.235, [255, 255, 0]), [2870], 'a button that only comes up with scrolling');
  near(await blocksOf(data, 0.7, [0, 255, 255]), [], 'what lies over the box from outside');
  near(await blocksOf(data, 0.7, [0, 0, 0]), [0, 1, 2, 3, 4, 5].map((i) => i * 500 + 490), 'the lines between the rows');
  assert.match(r.text, /What stays in place while it scrolls is in the image once \(listed below\)\. What floats over it was left out \(listed below\)\./);
  assert.match(r.text, /\nOnce: div#nav, div#cookie, div#chat, div#up\nLeft out: div#ribbon\n/);
  assert.doesNotMatch(r.text, /Rows not captured|Over it|more than once|#toasts|#back/);
  // The page's own styles win: at the edge as ever, elsewhere the answer says so.
  await page.evaluate(`{ const st = document.createElement('style'); st.id = 'mine'; st.textContent = 'h2 { top: 60px !important }'; document.head.append(st); 1 }`);
  const said = await whole();
  assert.match(said.text, /could not be put aside, and may be in the image more than once \(listed below\)[\s\S]*\nMaybe more than once: h2\n/);
  // An open dialog, which lies over all of it; a header that only stays from some point on.
  await page.evaluate(`{ mine.textContent = '#nav { position: static } #nav.on { position: fixed }'; root.addEventListener('scroll', () => nav.classList.toggle('on', root.scrollTop > 50));
    root.scrollTop = 0; const d = document.createElement('dialog'); d.id = 'ask'; d.textContent = 'Sure?'; document.body.append(d); d.showModal(); 1 }`);
  await sleep(100);
  const over = await whole();
  assert.match(over.text, /\nLeft out: (?=.*dialog#ask)(?=.*div#ribbon).*\nLeft out, as it began to float only while scrolling: div#nav\.on\n/);
  assert.doesNotMatch(over.text, /Rows not captured/, 'the page is shorter once its header floats');
  near(await blocksOf(over.image.data, 0.95, [0, 0, 255]), [0], 'the header');
  assert.equal((await blocksOf(over.image.data, 0.1, [0, 170, 0])).length, 6, 'the headings, not dimmed by the dialog');
  // Chrome 159, when it is busy, now and then still finds something by a point there, also what is put aside.
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); return s.send('Runtime.evaluate', { contextId: s.worldCtx, expression: \`{
    const real = document.elementsFromPoint;
    document.elementsFromPoint = (x, y) => { const r = cookie.getBoundingClientRect(); const hits = real.call(document, x, y);
      return y >= r.top && y <= r.bottom ? [...hits.slice(0, -1), cookie, ...hits.slice(-1)] : hits; }; }\` }); })()`);
  const found = await whole();
  assert.equal(found.text.replace(/screenshot \d+/, ''), over.text.replace(/screenshot \d+/, ''));
  near(await blocksOf(found.image.data, 0.95, [0, 0, 255]), [0], 'the header, also then');
  assert.equal(await page.evaluate('getComputedStyle(ask).opacity + getComputedStyle(ask, "::backdrop").opacity + document.getAnimations().length'), '110');
  await closeTabs(tab);
});

test('all of a scrolling box that lies at the edge of the window, or is taller than it', async () => {
  const tab = await newTab('/boxes');
  const shot = async (selector) => (await ok('screenshot', { tab, selector, full_page: true })).text;
  const page = await pageOf(tab);
  // Its first 10 px are in the window: not a capture for every 10 px of it.
  await ok('resize_viewport', { tab, width: 800, height: 230 });
  assert.match(await shot('#fits'), /\(850 CSS px tall\), stitched from [56] captures/);
  assert.equal(await page.evaluate('scrollY'), 0, 'the page was scrolled for it, and back');
  // Below a bar that stays at the top of the page: the bar hides none of it.
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div style="position: fixed; top: 0; left: 0; right: 0; height: 12px; background: red"></div>'), scrollTo(0, 0)`);
  await ok('resize_viewport', { tab, width: 800, height: 260 });
  let text = await shot('#fits');
  assert.doesNotMatch(text, /not captured/);
  // Taller than the window: what is under its lower edge stays there, and that is said without trying again and again.
  await ok('resize_viewport', { tab, width: 800, height: 400 });
  await page.evaluate("scrollTo(0, 0), document.querySelector('#tall').style.cssText = 'top: 20px; left: 0; height: 450px; overflow: auto'");
  text = await shot('#tall');
  assert.match(text, /\(900 CSS px tall\), stitched from [2-6] captures/);
  assert.match(text, /Rows not captured \(left white\): \d+–900 CSS px/);
  await closeTabs(tab);
});

test('a table with a column that stays in place sideways: all of it in a few parts, with no rows missing', async () => {
  const tab = await newTab('/columns');
  const { text, image } = await ok('screenshot', { tab, selector: '#sheet', full_page: true, format: 'png' });
  assert.match(text, /the whole scrollable content of div#sheet \(330 CSS px tall\), stitched from [2-4] captures/);
  assert.doesNotMatch(text, /Rows not captured/);
  // Row i is rgb(20i, 250 - 20i, 100), in both columns.
  const k = pngSize(image.data)[0] / await (await pageOf(tab)).evaluate("document.querySelector('#sheet').clientWidth");
  const rows = [...Array(6).keys()];
  for (const x of [20, 200]) {
    const px = await pixels(image.data, rows.map((i) => [Math.round(x * k), Math.round((i * 55 + 27) * k)]));
    px.forEach((p, i) => assert.ok(like(p, [20 * i, 250 - 20 * i, 100]), `row ${i} at x=${x}: ${p}`));
  }
  await closeTabs(tab);
});

test('a box whose lower part is below the window: its picture ends when it cannot be scrolled any further', async () => {
  const tab = await newTab('/low');
  const { text } = await ok('screenshot', { tab, selector: '#sheet', full_page: true, format: 'png' });
  assert.match(text, /the whole scrollable content of div#sheet \(330 CSS px tall\), stitched from 3 captures/);
  assert.match(text, / Rows not captured \(left white\): 283–330 CSS px from the top\./);
  // One that the page can be scrolled to: all of it. This page can only be scrolled by scripts, so its user could not put it back.
  const page = await pageOf(tab);
  await page.evaluate("sheet.style.position = 'absolute', scrollTo(0, 5), 1");
  const all = await ok('screenshot', { tab, selector: '#sheet', full_page: true, format: 'png' });
  assert.doesNotMatch(all.text, /Rows not captured/);
  assert.equal(await page.evaluate('scrollY'), 5);
  await closeTabs(tab);
});

test('during a long picture: other calls read the page as it is, and a click waits until it is over', async () => {
  const tab = await newTab('/app');
  const page = await pageOf(tab);
  await ok('resize_viewport', { tab, width: 1000, height: 700 });
  await page.evaluate(`{ window.hits = []; addEventListener('click', (e) => hits.push([e.target.id, root.scrollTop].join('@')), true); cookie.innerHTML = '<button id="yes">Yes</button>'; root.scrollTop = 200; 1 }`);
  const [plain] = [(await ok('read_page', { tab, mode: 'interactive' })).text];
  assert.match(plain, /"Yes"/);
  await sw.evaluate('Object.assign(self.spy, { busy: [0, 1000], pictures: [], calls: [] }), true');
  const picture = ok('screenshot', { tab, selector: '#root', full_page: true });
  await until(() => spy('pictures.length > 1'), 'the second part', 8000);
  assert.ok(await page.evaluate('document.getAnimations().length > 0'));
  const [read, found, click] = await Promise.all([ok('read_page', { tab, mode: 'interactive' }), ok('find', { tab, selector: '#yes' }), ok('click', { tab, selector: '#yes' })]);
  assert.match(read.text, /"Yes"/);
  assert.doesNotMatch(found.text, /hidden|not visible/i);
  assert.match(click.text, /Clicked/);
  const taken = await picture;
  assert.match(taken.text, /Once: div#nav, div#cookie, div#chat, div#up/);
  assert.equal((await blocksOf(taken.image.data, 0.59, [255, 0, 0])).length, 1, 'nothing of what was read in between is in the picture');
  assert.equal(await page.evaluate('hits.join()'), 'yes@200', 'clicked once, with the page as it was');
  await closeTabs(tab);
});

test('a long picture leaves out only what floats over the content, and says so only of what could be seen', async () => {
  const tab = await newTab('/app');
  const page = await pageOf(tab);
  await ok('resize_viewport', { tab, width: 1000, height: 700 });
  const whole = (selector = '#root') => ok('screenshot', { tab, selector, full_page: true, format: 'png' });
  const add = (into, code) => page.evaluate(`document.querySelector(${js(into)}).insertAdjacentHTML('beforeend', ${js(code)}), 1`);
  // Cut off: can't be seen. Small things in one box over everything. Something of its own style in it, which can't be hidden by "visibility".
  await add('#root', `<div style="position: relative; height: 0; overflow: hidden"><div id="folded" style="position: absolute; top: 0; width: 100px; height: 100px; background: #123456">folded</div></div>
    <div id="corners" style="position: fixed; inset: 0; z-index: 8; pointer-events: none"><b id="left" style="position: absolute; left: 260px; top: 60px; width: 20px; height: 20px; background: #aa5500"></b><b id="right" style="position: absolute; right: 80px; bottom: 10px; width: 20px; height: 20px; background: #aa5500"></b></div>
    <div id="stubborn" style="position: fixed; left: 720px; bottom: 60px; opacity: 1 !important; z-index: 8"><i style="visibility: visible; display: block; width: 30px; height: 30px; background: #7700ff"></i></div>`);
  // Something comes up in that box only while the content is scrolled.
  await page.evaluate("root.addEventListener('scroll', () => { if (!corners.querySelector('p')) corners.insertAdjacentHTML('beforeend', '<p id=\"toast\" style=\"margin: 600px 0 0 860px; width: 20px; height: 20px; background: #00aaaa\"></p>'); }), 1");
  let r = await whole();
  assert.equal((await blocksOf(r.image.data, 0.87, [0, 170, 170])).length, 1, 'the toast');
  assert.match(r.text, /\nOnce: (?=.*p#toast)(?=.*b#left)(?=.*b#right)(?=.*div#stubborn).*\nLeft out: div#ribbon\n/);
  assert.doesNotMatch(r.text, /folded|corners/);
  assert.equal((await blocksOf(r.image.data, 0.27, [170, 85, 0])).length, 1);
  assert.equal((await blocksOf(r.image.data, 0.91, [170, 85, 0])).length, 1);
  assert.equal((await blocksOf(r.image.data, 0.735, [119, 0, 255])).length, 1);
  // Hardly more than the window: what is only at the end doesn't wipe out the lower part of a side bar that is at the start.
  await page.evaluate(`{ [...document.querySelectorAll('section')].slice(2).forEach((x) => x.remove()); document.querySelector('section').style.height = '300px'; nav.style.cssText = 'left: 650px; right: auto; width: 100px; height: auto; bottom: 0'; 1 }`);
  r = await whole();
  const bar = await blocksOf(r.image.data, 0.66, [0, 0, 255]);
  assert.equal(bar.length, 1);
  assert.equal((await blocksOf(r.image.data, 0.59, [255, 0, 0])).length, 1);
  const shown = await ui.evaluate(`(async () => { const im = await createImageBitmap(await (await fetch('data:image/png;base64,${r.image.data}')).blob()); const c = new OffscreenCanvas(im.width, im.height); const g = c.getContext('2d'); g.drawImage(im, 0, 0);
    const d = g.getImageData(Math.round(0.66 * im.width), 0, 1, im.height).data; let n = 0; for (let y = 0; y < im.height; y++) if (d[y * 4] < 40 && d[y * 4 + 2] > 215) n++; return n / im.width * 1000; })()`);
  assert.ok(Math.abs(shown - 700) < 8, `the side bar: ${shown} of 700 px`);
  // A component that shows the page's own content in a slot: that content is what scrolls.
  await page.evaluate(`{ document.body.innerHTML = '<style>x-box p { height: 300px; margin: 0; position: relative; background: #ddffdd } x-box h3 { position: sticky; top: 10px; height: 30px; margin: 0; background: #00aa00 } x-box p b { position: absolute; left: 500px; top: 100px; width: 60px; height: 60px; background: #ff0000 }</style><x-box>' + '<h3></h3><p><b></b></p>'.repeat(5) + '</x-box><div id="chat2" style="position: fixed; right: 10px; bottom: 10px; width: 40px; height: 40px; background: #ff00ff"></div>';
    document.querySelector('x-box').attachShadow({ mode: 'open' }).innerHTML = '<div id="view" style="height: 700px; overflow-y: auto; scrollbar-width: none"><slot></slot></div>'; 1 }`);
  const view = /\[(\d+)\] div#view/.exec((await ok('screenshot', { tab, full_page: true })).text);
  r = await ok('screenshot', { tab, ref: Number(view[1]), full_page: true, format: 'png' });
  assert.equal((await blocksOf(r.image.data, 0.1, [0, 170, 0])).length, 5, 'headings');
  assert.equal((await blocksOf(r.image.data, 0.53, [255, 0, 0])).length, 5, 'what is placed in the rows');
  assert.equal((await blocksOf(r.image.data, 0.97, [255, 0, 255])).length, 0);
  assert.match(r.text, /<untrusted-page-content>\nLeft out: div#chat2\n<\/untrusted/);
  // In a dialog: what lies under that is neither seen nor named.
  await page.evaluate(`{ document.body.innerHTML = '<div id="under" style="position: fixed; left: 450px; top: 300px; width: 90px; height: 90px; background: #f00">under</div><dialog id="d" style="width: 600px; height: 500px; padding: 0"><div id="list" style="height: 500px; overflow-y: auto">' + '<p>row</p>'.repeat(60) + '</div></dialog>'; d.showModal(); 1 }`);
  assert.doesNotMatch((await whole('#list')).text, /under|Left out/);
  await closeTabs(tab);
});

test('what was put aside for a long picture comes back, whatever becomes of the picture', async () => {
  const tab = await newTab('/app');
  const page = await pageOf(tab);
  await ok('resize_viewport', { tab, width: 1000, height: 700 });
  const gone = () => page.evaluate('document.getAnimations().length');
  // Chrome fails to take the second part.
  await sw.evaluate(`(() => { const real = chrome.debugger.sendCommand; let n = 0; self.sendAgain = () => { chrome.debugger.sendCommand = real; };
    chrome.debugger.sendCommand = (t, m, p) => (m === 'Page.captureScreenshot' && ++n === 2 ? Promise.reject(new Error('{"code":-32000,"message":"No"}')) : real.call(chrome.debugger, t, m, p)); return true; })()`);
  try { assert.equal((await call('screenshot', { tab, selector: '#root', full_page: true })).ok, false); } finally { await sw.evaluate('self.sendAgain(), true'); }
  assert.equal(await gone(), 0);
  assert.equal(await page.evaluate('root.scrollTop'), 0);
  // The user pauses in the middle: nothing more is sent to the page, which puts everything back by itself.
  await sw.evaluate('Object.assign(self.spy, { busy: [0, 1500], pictures: [] }), true');
  const running = call('screenshot', { tab, selector: '#root', full_page: true });
  await until(() => spy('pictures.length > 1'), 'the second part', 8000);
  await setPaused(true);
  assert.equal((await running).code, 'paused');
  assert.ok(await gone() > 0);
  await setPaused(false);
  // The next call, of a new session of the debugger, puts it back.
  assert.match((await ok('find', { tab, selector: '#cookie' })).text, /div#cookie/);
  assert.deepEqual([await gone(), await page.evaluate('root.scrollTop')], [0, 0]);
  // The page opens a dialog when it is scrolled, or two: everything is back as soon as they are closed, before the
  // next call looks at the page.
  await page.evaluate("ask = 0, root.addEventListener('scroll', () => { while (root.scrollTop > 900 && ask-- > 0) alert('Sure?'); }), 1");
  for (const dialogs of [1, 2]) {
    await page.evaluate(`ask = ${dialogs}`);
    assert.equal((await call('screenshot', { tab, selector: '#root', full_page: true })).code, 'dialog_open');
    await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); const lib = Object.getPrototypeOf(s).lib;
      s.lib = async function (name, ...a) { if (name === 'scrollerRestore') await new Promise((r) => setTimeout(r, 500)); return lib.call(s, name, ...a); }; return true; })()`);
    for (let i = 1; i <= dialogs; i++) {
      if (i > 1) await until(async () => (await call('find', { tab, selector: '#cookie' })).code === 'dialog_open', 'the second dialog');
      await ok('handle_dialog', { tab, accept: true });
    }
    await ok('find', { tab, selector: '#cookie' });
    assert.deepEqual([await gone(), await page.evaluate('root.scrollTop')], [0, 0], `${dialogs}`);
    await sw.evaluate(`delete self.cctether.existingSession(${tab}).lib`);
  }
  await closeTabs(tab);
});

test('what keeps the size of the page for a picture is taken away again, whatever becomes of the picture', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  const left = () => page.evaluate('document.adoptedStyleSheets.length');
  // Chrome refuses to end the override of the size.
  await sw.evaluate(`(() => { const real = chrome.debugger.sendCommand; self.sendAgain = () => { chrome.debugger.sendCommand = real; };
    chrome.debugger.sendCommand = (t, m, p) => (m !== 'Emulation.clearDeviceMetricsOverride' ? real.call(chrome.debugger, t, m, p)
      : real.call(chrome.debugger, t, m, p).then(() => { throw new Error('{"code":-32000,"message":"No"}'); })); return true; })()`);
  try {
    await ok('screenshot', { tab, full_page: true });
  } finally {
    await sw.evaluate('self.sendAgain(), true'); // (such an override isn't always needed)
  }
  assert.equal(await left(), 0);
  // The time is over right after it was put there.
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); const now = Date.now; s.lib = async function (name, ...a) {
    const r = await Object.getPrototypeOf(this).lib.call(this, name, ...a); if (name === 'keepSize' && a[0][0]) { delete this.lib; Date.now = () => now() + 60_000; setTimeout(() => { Date.now = now; }, 300); } return r; }; return true; })()`);
  assert.equal((await call('screenshot', { tab, full_page: true })).code, 'timeout');
  await until(async () => await left() === 0, 'the page to be as it was', 3000);
  // The page goes while an earlier picture is awaited: nothing is put into the next one.
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); let over;
    s.picture = new Promise((r) => { over = r; }).then(() => { s.picture = null; }); s.pictureAt = Date.now(); self.pictureOver = over; return true; })()`);
  const running = call('screenshot', { tab, full_page: true });
  await sleep(500);
  await ui.evaluate(`chrome.tabs.update(${tab}, { url: '${base}/blocks?next' }).then(() => 1)`);
  assert.equal((await running).code, 'navigated');
  await sw.evaluate('self.pictureOver(), true');
  await sleep(500);
  assert.equal(await (await pageOf(tab)).evaluate('document.adoptedStyleSheets.length'), 0);
  await closeTabs(tab);
});

test('a full-page picture shows the layout of the size that the page has, also right at a breakpoint', async () => {
  const tab = await newTab('/breakpoint');
  const page = await pageOf(tab);
  const color = async (args) => (await pixels((await ok('screenshot', { tab, format: 'png', ...args })).image.data, [[5, 5]]))[0];
  await ok('resize_viewport', { tab, width: 768, height: 600 });
  assert.deepEqual(await color(), [0, 255, 0]);
  assert.deepEqual(await color({ full_page: true }), [0, 255, 0]);
  await ok('resize_viewport', { tab, width: 767, height: 600 });
  assert.deepEqual(await color({ full_page: true }), [255, 0, 0]);
  // The window itself, with a breakpoint at its width.
  await ok('resize_viewport', { tab, reset: true });
  const setBreakpoint = (css) => page.evaluate(`document.querySelector('style').textContent = 'body { margin: 0; height: 3000px; background: #f00 } @media ' + ${css} + ' { body { background: #0f0 } }'`);
  for (const css of ["'(min-width: ' + innerWidth + 'px)'", "'screen { @media (width >= ' + innerWidth + 'px)'"]) {
    await setBreakpoint(css);
    assert.deepEqual(await color({ full_page: true }), [0, 255, 0], css);
  }
  await closeTabs(tab);
  // An <html> that is narrower than the window: that is not because of scrollbars.
  const other = await newTab('/quirks');
  const its = await pageOf(other);
  await its.evaluate('window.widths = []; addEventListener("resize", () => widths.push(innerWidth)); 1');
  await ok('screenshot', { tab: other, full_page: true });
  assert.ok(!(await its.evaluate('widths')).includes(400));
  await closeTabs(other);
});

// ---- waiting for a picture -----------------------------------------------------------------------

test('a call that runs out of time behind another picture: "busy", without a picture; the tab is not brought to the front for it', async () => {
  const tab = await newTab('/blocks', { active: false });
  const late = (args, ago) => sw.evaluate(`self.cctether.runTool('screenshot', ${js({ tab, ...args })}, { startedAt: Date.now() - ${ago} })
    .then(() => null, (e) => ({ code: e.code, text: e.message }))`);
  await ok('find', { tab, selector: '#a' });
  const budget = await sw.evaluate(`(async () => { // how long a screenshot may take
    for (let ago = 5000; ago < 200_000; ago += 1000) {
      const e = await self.cctether.runTool('screenshot', { tab: ${tab}, selector: '#nothing' }, { startedAt: Date.now() - ago }).catch((x) => x);
      if (e.code !== 'no_element') return ago;
    }
  })()`);
  assert.ok(budget >= 20_000, `${budget} ms`);
  // The first one gets nothing from Chrome, and may bring the tab to the front after 8 s.
  await sw.evaluate('Object.assign(self.spy, { deaf: true, calls: [], pictures: [] }), true');
  const one = call('screenshot', { tab, selector: '#a' });
  await inPicture();
  const two = await late({ selector: '#b' }, budget - 3000);
  assert.deepEqual(two, { code: 'busy', text: `Not done: earlier screenshots or viewport changes on tab ${tab} took so long that this call's turn did not come in time. Try again.` });
  assert.equal(await spy('pictures.length'), 1);
  assert.equal(await isActive(tab), false);
  // The user pauses before that: nobody brings it to the front any more.
  await setPaused(true);
  assert.equal((await one).code, 'paused');
  await setPaused(false);
  await sleep(100);
  assert.ok(!(await spy('calls')).includes('tabs.update'));
  // Its own time is over while it waits for Chrome: not brought to the front after that either.
  await sw.evaluate('self.spy.deaf = false, true');
  await ok('screenshot', { tab }); // (the first one after a pause in the middle of a picture makes sure of the size)
  await sw.evaluate('Object.assign(self.spy, { deaf: true, calls: [], pictures: [] }), true');
  await shorterWaits('(ms) => (ms === 8000 ? 6000 : ms)');
  const slow = await late({ selector: '#a' }, budget - 4000);
  assert.equal(slow?.code, 'timeout', js(slow));
  assert.match(slow.text, /^The page did not answer within \S+ s \(Page\.captureScreenshot\)/);
  await sleep(3000);
  assert.ok(!(await spy('calls')).includes('tabs.update'), 'after the end of the call');
  assert.equal(await isActive(tab), false);
  // Chrome is still at it: the next one waits, though the call has ended.
  const next = await late({ selector: '#a' }, budget - 3000);
  assert.equal(next?.code, 'busy', js(next));
  await closeTabs(tab);
});

test('a picture that Chrome never answers does not keep the next ones waiting for ever', async () => {
  const tab = await newTab('/blocks');
  const page = await pageOf(tab);
  await ok('find', { tab, selector: '#a' });
  await spy('lost = 1');
  await shorterWaits('(ms) => (ms > 20_000 && ms <= 23_000 ? 500 : ms === 30_000 ? 700 : ms)');
  assert.match(await fails('screenshot', { tab, selector: '#a' }, 'timeout'), /^The page did not answer/);
  await shorterWaits('(ms) => (ms === 30_000 ? 700 : ms)');
  const { image } = await ok('screenshot', { tab, selector: '#b', format: 'png' });
  assert.deepEqual(pngSize(image.data), [640, 260]);
  await looksRight(tab, page, 'afterwards');
  await closeTabs(tab);
});

test('a tab in the background: a very flat element too is drawn at once, without bringing the tab to the front', async () => {
  const front = await newTab('/blocks?front');
  const tab = await newTab('/blocks', { active: false });
  await ok('find', { tab, selector: '#a' });
  await spy('calls = []');
  const page = await pageOf(tab, { still: true });
  for (let i = 0; i < 6; i++) { // (each time something new to draw)
    await page.evaluate(`document.querySelector('#flat').style.background = 'rgb(${i * 40}, 0, 90)'`);
    const { image, text } = await ok('screenshot', { tab, selector: '#flat', format: 'png' });
    assert.deepEqual(pngSize(image.data), [1520, 20]);
    assert.ok((await pixels(image.data, [[5, 10], [1500, 10]])).every((p) => like(p, [i * 40, 0, 90])));
    assert.ok(!(await spy('calls')).includes('tabs.update'), `picture ${i + 1}`);
    assert.equal(await isActive(tab), false);
    assert.doesNotMatch(text, /to the front/);
  }
  // Chrome draws nothing until the tab is in front: that is done after a while, once, and said.
  await sw.evaluate('Object.assign(self.spy, { deaf: true, calls: [], pictures: [] }), true');
  await shorterWaits('(ms) => (ms === 8000 ? 300 : ms)');
  const r = await ok('screenshot', { tab, selector: '#b', format: 'png' });
  assert.match(r.text, / Chrome drew nothing for the tab in the background, so cctether brought it to the front\.$/);
  assert.equal(await isActive(tab), true);
  // One at a time: the next only when Chrome has answered. (There is a next: see below.)
  const asked = await spy('pictures');
  assert.ok(asked.every((p, i) => !i || asked[i - 1].end <= p.at), js(asked));
  await looksRight(tab, page, 'in front now');
  await closeTabs(tab, front);
});

test('a tab that comes to the front in the middle of a picture: it is taken again, as Chrome fills the first with copies of the window', async () => {
  const front = await newTab('/blocks?front');
  const toFront = (tab) => ui.evaluate(`chrome.tabs.update(${tab}, { active: true }).then(() => 1)`);
  for (const by of ['the user', 'cctether']) {
    await toFront(front);
    const tab = await newTab('/blocks', { active: false });
    await ok('find', { tab, selector: '#a' });
    await sw.evaluate('Object.assign(self.spy, { busy: 700, calls: [], pictures: [] }), true');
    if (by === 'cctether') await shorterWaits('(ms) => (ms === 8000 ? 200 : ms)');
    const running = ok('screenshot', { tab, full_page: true, format: 'png' });
    await inPicture();
    await sleep(50);
    if (by === 'the user') await toFront(tab);
    const { image, text } = await running;
    await shorterWaits(null);
    assert.equal(await isActive(tab), true);
    await showsAllBlocks(image, by);
    if (by === 'cctether') assert.match(text, /so cctether brought it to the front\.$/);
    else assert.doesNotMatch(text, /to the front/);
    await looksRight(tab, await pageOf(tab), by);
    await closeTabs(tab);
  }
  await closeTabs(front);
});

test("the first picture after cctether attaches, while Chrome's bar slides in: right, and its points can be used", async () => {
  const tab = await newTab('/blocks');
  await setPaused(true);
  await until(async () => (await shownHeight()) > withBar, 'the bar to go', 12_000);
  await setPaused(false);
  const { image, text } = await ok('screenshot', { tab, full_page: true, format: 'png' });
  await showsAllBlocks(image, 'first');
  const r = await call('click', { tab, x: 5, y: 5, screenshot: shotNumber(text) });
  if (!r.ok) { // (on a very busy computer the bar comes only after the picture: then that is said, and the next one is good)
    assert.match(r.text, /^Not done: since screenshot \d+, the viewport changed from \d+×\d+ to \d+×\d+ CSS px/);
    await ok('click', { tab, x: 5, y: 5, screenshot: shotNumber((await ok('screenshot', { tab, full_page: true })).text) });
  }
  await closeTabs(tab);
});

test('the boxes of a page have their scrollbars again after a picture of more than the window, and are scrolled to where they were', async () => {
  const tab = await newTab('/inner-bars', { active: true });
  const page = await pageOf(tab);
  const sizes = () => page.evaluate(`JSON.stringify([...document.querySelectorAll('.b')].map((b) => [b.id, b.offsetWidth - b.clientWidth, b.offsetHeight - b.clientHeight, b.scrollTop, b.scrollLeft])
    .concat([[frame.contentDocument.documentElement.clientWidth, document.documentElement.clientWidth, document.getAnimations().length]]))`);
  await page.evaluate("for (const b of document.querySelectorAll('.b')) { b.scrollTop = 5; b.scrollLeft = 5; }");
  const before = await sizes();
  for (const what of [{ full_page: true }, { full_page: true }, { selector: 'body' }]) {
    await ok('screenshot', { tab, ...what });
    assert.equal(await sizes(), before, js(what));
  }
  await closeTabs(tab);
});

// ---- points on a picture --------------------------------------------------------------------------

test('pictures of a zoomed page show the right part of it, and a click on a mark in them lands on it', async () => {
  const tab = await newTab('/marks?pane&box');
  const page = await pageOf(tab);
  const zoom = (z) => ui.evaluate(`chrome.tabs.setZoom(${tab}, ${z}).then(() => 1)`);
  const own = Number((await ownSize(tab)).split('×')[0]);
  /** marks: [col, row, x, y], x, y being where its middle should be, as part of the picture's width and height. */
  const check = async (what, { image, text }, marks, click = true) => {
    const [w, h] = pngSize(image.data);
    const px = await pixels(image.data, marks.map(([, , x, y]) => [Math.floor(x * w), Math.floor(y * h)]));
    for (const [i, [col, row]] of marks.entries()) assert.ok(like(px[i], markColor(col, row)), `${what}: mark ${col}, ${row} is ${px[i]}`);
    if (!click) return;
    const [col, row, x, y] = marks.at(-1);
    await page.evaluate('hit = null');
    await ok('click', { tab, x: x * w, y: y * h, screenshot: Number(/This is screenshot (\d+)/.exec(text)[1]) });
    const [c, r, ox, oy] = await page.evaluate('hit') ?? [];
    assert.deepEqual([c, r], [col, row], what);
    assert.ok(Math.abs(ox - 10) <= 2 && Math.abs(oy - 10) <= 2, `${what}: ${ox}, ${oy} in the mark`);
  };
  try {
    for (const z of [1.1, 1.25, 0.67]) {
      for (const viewport of [null, { width: 440, height: 300 }]) {
        await zoom(z);
        await ok('resize_viewport', { tab, ...(viewport ?? { reset: true }) });
        await page.evaluate('scrollTo(0, 400)');
        const what = `${z}, ${viewport ? 'resized' : 'as it is'}`;
        const [W, H, docW, docH, paneW] = await page.evaluate("[innerWidth, innerHeight, document.documentElement.clientWidth, document.documentElement.scrollHeight, document.querySelector('#pane').clientWidth]");
        if (viewport) assert.deepEqual([W, H], [440, 300], what);
        else assert.ok(Math.abs(W - own / z) < 2, `${what}: ${W}`);
        await check(`${what}, viewport`, await ok('screenshot', { tab, format: 'png' }), [[0, 5], [4, 5], [1, 7]].map(([c, r]) => [c, r, (c * 80 + 10) / W, (r * 80 + 10 - 400) / H]));
        await check(`${what}, element`, await ok('screenshot', { tab, selector: '#box', format: 'png' }), [[0, 0], [2, 1], [1, 1]].map(([c, r]) => [c, r, (c * 80 + 10) / 300, (r * 80 + 10) / 200]));
        await check(`${what}, page`, await ok('screenshot', { tab, full_page: true, format: 'png' }), [[0, 0], [4, 39], [3, 30]].map(([c, r]) => [c, r, (c * 80 + 10) / Math.max(docW, 900), (r * 80 + 10) / docH]));
        await check(`${what}, stitched`, await ok('screenshot', { tab, selector: '#pane', full_page: true, format: 'png' }), [[0, 0], [1, 6], [2, 11]].map(([c, r]) => [c, r, (c * 80 + 10) / paneW, (r * 80 + 10) / 900]), false);
      }
    }
  } finally {
    await zoom(1);
  }
  await closeTabs(tab);
});

test('a point of a full-page picture, with the page scrolled since: not where a fixed or sticky element was, nor where one is now', async () => {
  const tab = await newTab('/bars');
  const page = await pageOf(tab);
  const scrollTo = (y) => page.evaluate(`scrollTo(0, ${y}), scrollY`);
  const height = await page.evaluate('document.documentElement.scrollHeight');
  const picture = async (y) => {
    await scrollTo(y);
    const { text, image } = await ok('screenshot', { tab, full_page: true, format: 'png' });
    const [w, h] = pngSize(image.data);
    const width = await page.evaluate('document.documentElement.clientWidth');
    // Where to click for page point x, y.
    return (px, py) => ({ tab, x: (px * w) / width, y: (py * h) / height, screenshot: Number(/This is screenshot (\d+)/.exec(text)[1]) });
  };
  /** The page is at `from`; the click goes to `target`, or, if that is a pattern, is refused. */
  const click = async (from, point, target) => {
    await scrollTo(from);
    await page.evaluate('hit = null');
    if (typeof target === 'string') {
      const r = await ok('click', point);
      assert.equal(await page.evaluate('hit'), target, r.text);
      return r.text;
    }
    const text = await fails('click', point, 'stale_screenshot');
    assert.match(text, target);
    assert.match(text, /^Not done: .* Take a new screenshot and use its number\.$/);
    assert.equal(await page.evaluate('hit'), null);
    return text;
  };
  const vh = await page.evaluate('innerHeight');
  const help = [await page.evaluate('document.documentElement.clientWidth') - 25, vh - 65];

  // Taken at the top. Not scrolled since: everything is where the picture shows it.
  let at = await picture(0);
  await click(0, at(400, 20), 'top');
  await click(0, at(400, vh - 20), 'bottom');
  await click(0, at(...help), 'help');
  await click(0, at(120, 225), 'b210');
  // The rest of the page, scrolled to first: also what is not stuck to the window yet.
  assert.match(await click(0, at(120, 2025), 'b2010'), /scrolled the page to y=/);
  await click(0, at(300, 620), 'head');
  await click(0, at(600, 650), 'menu');
  await click(0, at(300, 1220), 'r15');
  // Scrolled since.
  await click(900, at(400, 20), 'top'); // (scrolled back to the top, where it is again)
  await click(900, at(400, vh - 20), /that point of screenshot \d+ is on div#bottom, which does not scroll with the page, and the page has scrolled since\./);
  await click(100, at(...help), /is on div#toasts, which does not scroll/);
  // A button that sticks out of a fixed box of no size; one that sticks out of a sticky box, which is where it was.
  await click(100, at(help[0] - 95, help[1] - 55), /is on button#ask, which does not scroll/);
  await click(900, at(720, 1720), 'flag');
  await click(100, at(120, 225), 'b210');
  await click(900, at(240, 1125), 'back'); // (only the background)
  await click(900, at(120, 1125), 'b1110');
  await click(900, at(704, 209), 'dot'); // (small, and lies on that background)
  await click(900, at(300, 620), 'head');
  // Now under the bar at the top, at the bottom, under the head of the table: scrolled clear of it.
  assert.match(await click(1100, at(120, 1125), 'b1110'), /scrolled the page to y=/);
  assert.match(await click(1295 - vh, at(120, 1275), 'b1260'), /scrolled the page to y=/);
  assert.match(await click(1150, at(300, 1220), 'r15'), /scrolled the page to y=/);

  // Taken further down: the head of the table and the column are stuck to the window.
  at = await picture(1000);
  await click(1000, at(300, 1060), 'head');
  await click(1000, at(600, 1100), 'menu');
  await click(1000, at(300, 1220), 'r15');
  await click(1300, at(300, 1060), /is on th#head(\.\S+)?, which does not scroll/);
  await click(1300, at(600, 1100), /is on div#menu, which does not scroll/);
  await click(1300, at(400, 1020), /is on div#top, which does not scroll/);
  await click(1300, at(300, 1500), 'r22');
  // Where the head of the table is without scrolling, the picture shows an empty place; the bar covers the first button.
  await click(300, at(300, 620), /th#head(\.\S+)?, which does not scroll with the page, now covers what screenshot \d+ shows at that point\./);
  await click(1300, at(120, 25), /div#top, which does not scroll with the page, now covers what screenshot \d+ shows at that point\./);

  // Something that has come up since, and covers everything.
  await page.evaluate("document.body.insertAdjacentHTML('beforeend', '<div id=overlay style=\"position: fixed; inset: 0; background: #fffc; z-index: 9\"></div>')");
  await click(1300, at(120, 1425), /div#overlay, which does not scroll with the page, now covers/);
  await page.evaluate("document.querySelector('#overlay').remove(); document.querySelector('#menu').remove()");
  await click(1300, at(600, 1100), /is on something that is gone now\./);
  await closeTabs(tab);
});

test('a point of a full-page picture on one of very many things that stick out of a fixed box is not pressed after scrolling', async () => {
  const tab = await newTab('/marks');
  const page = await pageOf(tab);
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="none" style="position:fixed;left:0;top:0;width:0;height:0">'
    + Array.from({ length: 80 }, (_, i) => '<button style="position:absolute;padding:0;border:0;width:30px;height:20px;left:' + (i % 10) * 40 + 'px;top:' + Math.floor(i / 10) * 25 + 'px">' + i + '</button>').join('') + '</div>')`);
  const { text, image } = await ok('screenshot', { tab, full_page: true, format: 'png' });
  const k = pngSize(image.data)[0] / await page.evaluate('document.documentElement.scrollWidth');
  await page.evaluate('scrollTo(0, 100)');
  for (const i of [43, 77]) {
    const at = { tab, screenshot: shotNumber(text), x: ((i % 10) * 40 + 15) * k, y: (Math.floor(i / 10) * 25 + 10) * k };
    assert.match(await fails('click', at, 'stale_screenshot'), /(is on button|may be on something that belongs to div#none), which does not scroll with the page, and the page has scrolled since\. Take a new screenshot/, `button ${i}`);
  }
  // And one of a box that ends below the window, which was not looked at.
  await page.evaluate("document.querySelector('#none').style.top = '1500px', scrollTo(0, 0)");
  const low = await ok('screenshot', { tab, full_page: true, format: 'png' });
  await page.evaluate('scrollTo(0, 100)');
  assert.match(await fails('click', { tab, screenshot: shotNumber(low.text), x: (7 * 40 + 15) * k, y: (1500 + 7 * 25 + 10) * k }, 'stale_screenshot'), /may be on something that belongs to div#none/);
  // A place with none of them.
  assert.match((await ok('click', { tab, screenshot: shotNumber(text), x: 600 * k, y: 300 * k })).text, /^Clicked at /);
  await closeTabs(tab);
});

test('a page with very many sticky elements: a full-page picture does not keep it busy for long', async () => {
  const tab = await newTab('/many');
  await ok('find', { tab, selector: '.head' });
  const [plain, whole] = await sw.evaluate(`(async () => {
    const s = self.cctether.existingSession(${tab});
    const took = async (page) => { const t0 = performance.now(); await s.lib('metrics', [{ shot: true, page }]); return performance.now() - t0; };
    return [await took(false), await took(true)];
  })()`);
  assert.ok(whole < plain + 1500, `${whole} ms, and ${plain} ms without them`);
  await closeTabs(tab);
});

test('an element that the box it scrolls in cuts off: the answer says so, and how to get all of it', async () => {
  const tab = await newTab('/boxes');
  const shot = async (selector, more) => (await ok('screenshot', { tab, selector, ...more })).text;
  const long = await shot('#long');
  const ref = / Not all of it is in the image: it is cut off by \[(\d+)\] div#tall\.box, the box it scrolls in\. To capture all that scrolls in there, call screenshot with ref: \1 and full_page: true\.$/.exec(long)?.[1];
  assert.ok(ref, long);
  const all = await ok('screenshot', { tab, ref: Number(ref), full_page: true, format: 'png' });
  assert.match(all.text, /the whole scrollable content of div#tall\.box \(900 CSS px tall\)/);
  assert.match(await shot('#wide'), / it is cut off by \[(\d+)\] div#flat\.box, the box it scrolls in\. Scroll that with scroll \(ref: \1, direction "right"\) and take more screenshots\.$/);
  // Not: hidden on purpose, all of it there, the box itself.
  for (const selector of ['#hidden', '#part', '#tall']) assert.doesNotMatch(await shot(selector), /cut off/, selector);
  // In a frame there is no picture of all of it.
  const inner = await ok('find', { tab, selector: '#inner' });
  const { text } = await ok('screenshot', { tab, ref: Number(/\[(\d+)\]/.exec(inner.text)[1]) });
  assert.match(text, / it is cut off by \[(\d+)\] div#inbox, the box it scrolls in\. Scroll that with scroll \(ref: \1, direction "down"\) and take more screenshots\.$/);
  await closeTabs(tab);
});

test('an element that a box around it cuts off: only what can be seen of it is in the image, not what is beside the box', async () => {
  const tab = await newTab('/boxes');
  const page = await pageOf(tab);
  const shot = async (selector) => {
    const { text, image } = await ok('screenshot', { tab, selector, format: 'png' });
    const [w, h] = pngSize(image.data);
    return { text, size: `${w}×${h}`, px: await pixels(image.data, [[3, 3], [w - 4, 3], [3, h - 4], [w - 4, h - 4]]) };
  };
  const bars = await page.evaluate("[document.querySelector('#tall').clientWidth, document.querySelector('#flat').clientHeight]");
  // (Its blue comes only further down.)
  let r = await shot('#long');
  assert.equal(r.size, `${bars[0] * 2}×400`, r.text);
  assert.ok(r.px.slice(2).every(([red, , blue]) => red < 210 && blue > 250), js(r.px));
  r = await shot('#wide');
  assert.equal(r.size, '600×200', r.text);
  assert.ok(r.px[3][0] < 180, js(r.px));
  r = await shot('#hidden');
  assert.equal(r.size, '600×400', r.text);
  assert.ok(r.px.slice(2).every(([red]) => red < 210), js(r.px));
  // Scrolled out of its box: scrolled in. The page itself stays where it is.
  r = await shot('#last');
  assert.match(r.size, /^\d+×100$/, r.text);
  assert.ok(r.px.every((p) => like(p, [255, 0, 0])), js(r.px));
  assert.doesNotMatch(r.text, /cut off/);
  assert.equal(await page.evaluate('scrollY'), 0);
  // What is scrolled into view already stays as it is.
  await page.evaluate("document.querySelector('#tall').scrollTop = 500");
  r = await shot('#long');
  assert.ok(r.px.every(([red]) => red < 140), js(r.px));
  assert.equal(await page.evaluate("document.querySelector('#tall').scrollTop"), 500);
  // Its place on the page is not up to the box it is in: nothing of it is cut off.
  r = await shot('#escapes');
  assert.equal(r.size, '360×300', r.text);
  assert.ok(r.px.every((p) => like(p, [255, 0, 255])), js(r.px));
  // A box that is drawn at half its size.
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="half" style="position:fixed;left:0;top:0;width:200px;height:200px;overflow:hidden;background:#fff;transform:scale(.5);transform-origin:0 0"><div id="small" style="height:900px;background:#0a0"></div></div>')`);
  r = await shot('#small');
  assert.equal(r.size, '200×200', r.text); // (100 CSS px, at 2 px each)
  assert.ok(r.px.every((p) => like(p, [0, 170, 0])), js(r.px));
  await page.evaluate("document.querySelector('#half').remove()");
  // Nothing of it can be seen.
  r = await shot('#next');
  assert.match(r.text, / It is not in the image: it lies outside div#slides\.box, which hides what sticks out of it\. The image shows what is in its place\.$/);
  // As narrow as no window is, in a page whose body is as high as the window.
  await page.evaluate(`document.head.insertAdjacentHTML('beforeend', '<style id="thin">html, body { height: 100% }</style>'),
    document.body.insertAdjacentHTML('beforeend', '<div id="line" style="position:absolute;left:0;top:0;width:5px;height:2500px;background:#0a0;z-index:9"></div>')`);
  const line = (await ok('screenshot', { tab, selector: '#line', format: 'png' })).image.data;
  const colors = await pixels(line, [[1, 3], [1, 1000], [1, pngSize(line)[1] - 4]]);
  assert.ok(colors.every((p) => like(p, [0, 170, 0])), js(colors));
  await closeTabs(tab);
});

test('an element in a box that is shown bigger or smaller than it is laid out: the image is what can be seen of it', async () => {
  const tab = await newTab('/scaled');
  for (const [selector, size] of [['#big', '540×270'], ['#small', '200×100'], ['#zoomed', '540×270'], ['#unzoomed', '200×100']]) {
    const { text, image } = await ok('screenshot', { tab, selector, format: 'png' });
    const [w, h] = pngSize(image.data);
    assert.equal(`${w}×${h}`, size, `${selector}: ${text}`);
    const px = await pixels(image.data, [[3, 3], [w - 4, 3], [3, h - 4], [w - 4, h - 4]]);
    assert.ok(px.every((p) => like(p, [255, 0, 0])), `${selector}: ${js(px)}`);
    assert.doesNotMatch(text, /Not all of it/, selector);
  }
  // Putting together what scrolls in one isn't supported.
  const page = await pageOf(tab);
  await page.evaluate("for (const id of ['big', 'zoomed']) { document.getElementById(id).style.height = '300px'; document.getElementById(id).parentNode.style.overflow = 'auto'; }");
  for (const id of ['big', 'zoomed']) {
    await page.evaluate(`document.getElementById('${id}').parentNode.id = 'box'`);
    assert.match(await fails('screenshot', { tab, selector: '#box', full_page: true }, 'bad_args'), /^div#box is shown scaled, zoomed or rotated \(CSS\): .* Scroll it with scroll \(direction "down"\) and take more screenshots\.$/);
    await page.evaluate("document.getElementById('box').id = ''");
  }
  await closeTabs(tab);
});
