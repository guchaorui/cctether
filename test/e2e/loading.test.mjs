// End-to-end tests for how a page loads and what a call says of it: every way a navigation can
// end, wait_for while the page still loads, and evaluate, which belongs to the page that is there
// when the call comes. The server delays, drips, redirects, refuses and never answers as asked.
//
// Run: node --test test/e2e/loading.test.mjs

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchChrome } from './lib/chrome.js';

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const js = JSON.stringify;

let browser;
let sw; // the extension's service worker
let ui; // a page of the extension, for what the user does
let server;
let base;
let port;
let closed; // a port nothing listens on
let ahead = 0; // pages asked for before they are needed

// ---- the server ----------------------------------------------------------------------------------

const html = (title, body) => `<!doctype html><title>${title}</title>${body}`;
const PDF = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
  + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';

const STORE = 'https://chromewebstore.google.com/';

const PAGES = {
  '/plain': html('Plain', '<p>plain page</p>'),
  '/other': html('Other', '<p>other page</p>'),
  // Something on them never comes, so they never finish loading.
  '/hang': html('Hang', '<p>hang text</p><img src="/never">'),
  '/hanglate': html('Hang late', '<p>hang text</p><img src="/never"><script>setTimeout(() => document.body.append("late text"), 700)</script>'),
  // Shows the text at once, then builds itself anew without it.
  '/flash': html('Flash', '<p id="p">early text</p><img src="/never"><script>setTimeout(() => p.remove(), 450)</script>'),
  '/meta': html('Meta', '<meta http-equiv="refresh" content="0;url=/plain?meta"><p>meta page</p>'),
  '/metalate': html('Meta late', '<meta http-equiv="refresh" content="0;url=/late?ms=400"><p>meta page</p>'),
  '/js': html('Js', '<script>location.replace("/plain?js")</script><p>js page</p>'),
  '/jsslow': html('Js slow', '<script>location.replace("/late?ms=700")</script><p>js page</p>'),
  '/jsload': html('Js load', '<script>onload = () => location.replace("/plain?jsload")</script><p>js page</p>'),
  // Asks for a page, gets an answer without one, and stays.
  '/asks204': html('Stays', '<p>kept page</p><script>setTimeout(() => { location = "/204"; }, 50)</script><img src="/slow?ms=1200">'),
  '/alert': html('Alert', '<p>before</p><script>alert("hello there")</script><p>after</p>'),
  '/unsaved': html('Unsaved', '<input id="a"><script>addEventListener("beforeunload", (e) => { if (a.value) e.preventDefault(); })</script>'),
  // Pages with a router change their own address as soon as they are ready.
  '/router': html('Router', '<script>history.replaceState(0, "", "/router?ready")</script><p>router text</p><img src="/never">'),
  '/app': html('App', `<p id="view">first view</p>
    <a id="same" href="/app/two" onclick="event.preventDefault(); history.pushState(0, '', '/app/two')">Two</a>
    <a id="titled" href="/app/three" onclick="event.preventDefault(); history.pushState(0, '', '/app/three'); document.title = 'Three'">Three</a>
    <a id="hash" href="#view">View</a> <a id="route" href="#/inbox">Inbox</a>`),
  '/embed': html('Embed', '<p>a page with a PDF in it</p><embed src="/doc.pdf" type="application/pdf" width="300" height="200">'),
  // A PDF frame comes while something is being waited for.
  '/latepdf': html('Late PDF', `<p>before</p><script>
    setTimeout(() => { const f = document.createElement('iframe'); f.src = '/doc.pdf'; document.body.append(f); }, 600);
    setTimeout(() => document.body.append('text after the frame'), 2000);</script>`),
  '/words': html('Words', `<p id="nbsp">Total:&nbsp;25&nbsp;€</p><p id="lines">one<br>two</p><p id="gone">going&nbsp;away</p>
    <svg width="200" height="50"><g id="g"><text id="t" x="5" y="20">Drawn <tspan>words</tspan></text></g><text id="h" y="40" visibility="hidden">Hidden words</text></svg>`),
  // An animation, then the result. In a tab in the background, Chrome draws about one such frame a second.
  '/frames': html('Frames', `<p id="p">waits</p><script>let n = 0; const f = () => {
    p.style.opacity = 0.5 + (++n % 2) / 4;
    if (n === 25) document.body.append('painted text'); else requestAnimationFrame(f); }; requestAnimationFrame(f);</script>`),
  // Chrome loads the next page in advance, and shows it at once when the link is clicked.
  '/ahead': html('Ahead', `<p><a href="/plain?ahead">on</a></p>
    <script type="speculationrules">{ "prerender": [{ "source": "list", "urls": ["/plain?ahead"], "eagerness": "immediate" }] }</script>`),
  '/links': html('Links', ['/plain', '/204', '/doc.pdf', '/alert', '/404', '/meta', '/jsload', '/embed', '/store', '/program']
    .map((p) => `<p><a href="${p}">to ${p}</a></p>`).join('') + '<p><a href="/nowhere">to nowhere</a></p>'),
};

before(async () => {
  server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    if (/prerender/.test(req.headers['sec-purpose'])) ahead++;
    const ms = Number(searchParams.get('ms') ?? 0);
    const send = (body, status = 200, type = 'text/html; charset=utf-8') => { res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) }); res.end(body); };
    switch (pathname) {
      case '/never': return;
      case '/204': res.writeHead(204).end(); return;
      case '/nowhere': res.writeHead(302, { location: `http://localhost:${closed}/` }).end(); return;
      case '/store': res.writeHead(302, { location: STORE }).end(); return;
      case '/program': res.writeHead(302, { location: 'cctether-test:x' }).end(); return;
      case '/302': res.writeHead(302, { location: '/plain?302' }).end(); return;
      case '/download': res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="x.bin"' }).end('data'); return;
      case '/doc.pdf': send(PDF, 200, 'application/pdf'); return;
      case '/404': send(html('Gone', '<p>not here</p>'), 404); return;
      case '/500': send(html('Broken', '<p>broken</p>'), 500); return;
      case '/500empty': res.writeHead(500).end(); return;
      case '/late': setTimeout(() => send(html('Late', '<p>late page</p>')), ms); return;
      case '/slow': setTimeout(() => res.writeHead(404).end(), ms); return;
      case '/drip': {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.write(html('Drip', '<p>first text</p>'));
        let n = 0;
        const timer = setInterval(() => {
          res.write(`<p>part ${++n}.</p>`);
          if (n === 20) { clearInterval(timer); res.end('<p>the end</p>'); }
        }, 100);
        return;
      }
      default: send(PAGES[pathname] ?? PAGES['/app']);
    }
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  ({ port } = server.address());
  base = `http://127.0.0.1:${port}`;
  const other = http.createServer();
  await new Promise((r) => { other.listen(0, '127.0.0.1', r); });
  closed = other.address().port;
  await new Promise((r) => { other.close(r); });
  // (Chrome's store, which no extension controls, is never really asked.)
  browser = await launchChrome({ extensions: [EXT], headless: process.env.CCTETHER_HEADED !== '1', args: [`--host-resolver-rules=MAP chromewebstore.google.com 127.0.0.1:${closed}`] });
  sw = await browser.extensionWorker(EXT_ID);
  const { targetId } = await browser.cdp.send('Target.createTarget', { url: `chrome-extension://${EXT_ID}/options/options.html` });
  ui = await browser.cdp.attach(targetId);
  await until(() => ui.evaluate('typeof chrome.tabs?.ungroup === "function"').catch(() => false), 'the extension page');
  await sw.evaluate(HOLD);
});

afterEach(async () => {
  await sw.evaluate('Object.assign(self.hold, { at: 0 }).release?.(), true');
  await ui.evaluate(`(async () => {
    const own = await chrome.tabs.getCurrent();
    const others = (await chrome.tabs.query({})).filter((t) => t.id !== own.id).map((t) => t.id);
    const close = () => Promise.allSettled(others.map((id) => chrome.tabs.remove(id)));
    await Promise.race([close(), new Promise((r) => { setTimeout(r, 2000); })]); // (a page may ask "Leave site?":
    await close(); // closed anyway the second time)
  })()`);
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

/** A call as the connection hands it over: { ok, code, text, ms }, without this server's address. */
async function call(tool, args = {}) {
  const t0 = Date.now();
  const r = await sw.evaluate(`self.cctether.onCall(${js(tool)}, ${js(args)}, {})`);
  const text = r.ok ? r.data.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : r.error.message;
  return { ok: r.ok, code: r.ok ? null : r.error.code, text: text.replaceAll(base, ''), ms: Date.now() - t0, tab: r.data?.tab };
}
async function ok(tool, args) {
  const r = await call(tool, args);
  assert.ok(r.ok, `${tool} ${js(args)} failed: ${r.code}: ${r.text}`);
  return r.text;
}
async function fails(tool, args, code) {
  const r = await call(tool, args);
  assert.ok(!r.ok, `${tool} ${js(args)} should fail, but: ${r.text}`);
  assert.equal(r.code, code, r.text);
  return r.text;
}

/** A shared tab that no call has touched. */
async function newTab(path = '/plain', { active = false } = {}) {
  const id = await ui.evaluate(`chrome.tabs.create({ url: ${js(base + path)}, active: ${active} }).then((t) => t.id)`);
  await loaded(id);
  await ui.evaluate(`(async () => {
    const { windowId } = await chrome.tabs.get(${id});
    const [g] = await chrome.tabGroups.query({ title: 'cctether', windowId });
    if (g) await chrome.tabs.group({ tabIds: [${id}], groupId: g.id });
    else await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: [${id}] }), { title: 'cctether' });
  })()`);
  return id;
}
const loaded = (tab) => until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.status === 'complete' && !t.pendingUrl)`), `tab ${tab} to load`);
const tabUrl = (tab) => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.url)`);
/** Send the tab elsewhere, as the user would. */
const go = (tab, url) => ui.evaluate(`chrome.tabs.update(${tab}, { url: ${js(url.startsWith('/') ? base + url : url)} }).then(() => true)`);
const LOCAL = '127.0.0.1 is the computer the browser runs on, which may not be the one you run on.';
const IS_PDF = "It is a PDF, whose text cctether can't read: take a screenshot to see it, and scroll to see more.";

/** In the worker: holds back the answer to the nth chrome.* call that reads a tab or talks to the debugger. */
const HOLD = `(() => {
  const h = self.hold = { at: 0, release: null };
  for (const [api, names] of [[chrome.tabs, ['get', 'query']], [chrome.debugger, ['attach', 'sendCommand']]]) {
    for (const name of names) {
      const real = api[name];
      api[name] = function (...args) {
        const answer = real.apply(this, args);
        if (/countSharedTabs/.test(new Error().stack)) return answer; // the number on the popup
        if (!h.at || --h.at) return answer;
        h.what = name + (name === 'sendCommand' ? ' ' + args[1] : '');
        return answer.finally(() => new Promise((r) => { h.release = r; }));
      };
    }
  }
  return true;
})()`;

// ---- how a navigation ends -------------------------------------------------------------------------

test('navigate says how it ended', async () => {
  const tab = await newTab('/plain?start');
  const to = async (path, extra) => {
    const r = await call('navigate', { tab, url: path.startsWith('/') ? base + path : path, timeout_ms: 20000, ...extra });
    assert.ok(r.ms < 10000, `${path} at once: ${r.ms} ms`);
    return `${r.code ? `${r.code}: ` : ''}${r.text}`;
  };
  // A page came: this one, or the one it sends the browser on to by itself.
  assert.equal(await to('/plain'), 'Loaded /plain (HTTP 200): "Plain"');
  assert.equal(await to('/302'), 'Loaded /plain?302 (HTTP 200): "Plain"');
  assert.equal(await to('/js'), 'Loaded /plain?js (HTTP 200): "Plain"');
  assert.equal(await to('/jsslow'), 'Loaded /late?ms=700 (HTTP 200): "Late"');
  assert.equal(await to('/meta'), 'Loaded /plain?meta (HTTP 200): "Plain"');
  assert.equal(await to('/jsload'), 'Loaded /plain?jsload (HTTP 200): "Plain"');
  assert.equal(await to('/404'), 'Loaded /404 (HTTP 404): "Gone"');
  assert.equal(await to('/500'), 'Loaded /500 (HTTP 500): "Broken"');
  // The answer to something the page asked for afterwards says nothing about the page.
  assert.equal(await to('/asks204'), 'Loaded /asks204 (HTTP 200): "Stays"');
  // It can be used, but hasn't loaded.
  assert.equal(await to('/router'), 'Opened /router?ready (HTTP 200): "Router". It can be used, but parts of it are still loading.');
  // Chrome lets go of a tab with a PDF.
  assert.match(await to('/doc.pdf'), /^Loaded \/doc\.pdf \(HTTP 200\): "[^"]*"\. It is a PDF, whose text cctether can't read: take a screenshot to see it, and scroll to see more\.$/);
  // No page came: the one before is still there.
  await to('/plain?before');
  for (const path of ['/204', '/download']) {
    assert.equal(await to(path), 'No new page came: the server may have sent a download or an empty response. The tab shows /plain?before.');
  }
  assert.equal(await to('/plain?before#part'), 'Went to /plain?before#part within the same page (no new page was loaded): "Plain"');
  assert.equal(await to('/500empty'), 'not_found: Could not load /500empty: net::ERR_HTTP_RESPONSE_CODE_FAILURE (HTTP 500). '
    + `Check the address, and whether the site is reachable from the user's browser. ${LOCAL}`);
  assert.equal(await to(`http://localhost:${closed}/`), `not_found: Could not load http://localhost:${closed}/: net::ERR_CONNECTION_REFUSED. `
    + "Check the address, and whether the site is reachable from the user's browser. localhost is the computer the browser runs on, which may not be the one you run on.");
  assert.match(await to('http://nowhere.invalid/'), /^not_found: Could not load http:\/\/nowhere\.invalid\/: net::\S+\. Check the address, and whether the site is reachable from the user's browser\.$/);
  // A dialog freezes the page, so its load can't end.
  assert.equal(await to('/alert'), 'Opened /alert (HTTP 200): "Alert". While it was loading, a JavaScript alert dialog saying "hello there" opened. '
    + 'The page is frozen until it is closed: call handle_dialog first (accept: true or false).');
});

test('Chrome lets go of the tab before the page comes: a page of its own, or another program', async () => {
  const other = 'No new page came: the address seems to be one that another program opens (like mailto:), and Chrome may be asking the user about it.';
  const soon = async (tool, args) => {
    const r = await call(tool, args);
    assert.ok(r.ms < 5000, `${tool} ${js(args)}: ${r.ms} ms`);
    return r.text.replace(/^Clicked link "[^"]*" at \(\d+, \d+\)\. /, '');
  };
  // More than once: the tab may or may not have stopped loading by the time it is looked at.
  for (let i = 0; i < 4; i++) {
    const tab = await newTab('/links', { active: true });
    assert.equal(await soon('click', { tab, text: 'to /program' }), other);
    assert.equal(await soon('navigate', { tab, url: 'cctether-test:x' }), `${other} The tab shows /links.`);
    assert.equal(await soon('navigate', { tab, url: `${base}/program`, wait_for: { text: 'x' } }), `${other} The tab shows /links. So it did not wait for the text "x".`);
  }
  assert.ok((await soon('open_tab', { url: `${base}/program` })).includes(`: "about:blank" about:blank. But ${other.replace('No new', 'no')} It is now`));
  const tab = await newTab('/links', { active: true });
  assert.match(await soon('click', { tab, text: 'to /store' }), /^The page navigated to https:\/\/chromewebstore\.google\.com\/: "[^"]*"\.$/);
  assert.match(await soon('navigate', { tab: await newTab(), url: `${base}/store` }), /^Loaded https:\/\/chromewebstore\.google\.com\/: "/);
});

test('navigate: reload, back and forward end in the same ways', async () => {
  const tab = await newTab('/plain?1');
  await ok('navigate', { tab, url: `${base}/other` });
  assert.match(await ok('navigate', { tab, action: 'back' }), /^Loaded \/plain\?1 \((HTTP 200|restored from the back\/forward cache)\): "Plain"$/);
  assert.match(await ok('navigate', { tab, action: 'forward', wait_for: { text: 'other page' } }), /^Loaded \/other \([^)]+\): "Other" The text "other page" was already there/);
  assert.equal(await ok('navigate', { tab, action: 'reload' }), 'Loaded /other (HTTP 200): "Other"');
});

test('navigate: a page that asks before it is left', async () => {
  const tab = await newTab('/unsaved', { active: true });
  await ok('type', { tab, selector: '#a', text: 'x' });
  const r = await call('navigate', { tab, url: `${base}/plain`, timeout_ms: 20000 });
  assert.match(r.text, /^A "Leave site\?" \(beforeunload\) dialog is open in tab .* The navigation waits for it\.$/);
  assert.ok(r.ms < 10000, `${r.ms} ms`);
  assert.match(await ok('handle_dialog', { tab, accept: false }), /^Dismissed the beforeunload dialog\.$/);
  assert.equal(new URL(await tabUrl(tab)).pathname, '/unsaved');
  // Left, but no page comes; and one that comes.
  await call('navigate', { tab, url: `${base}/204` });
  assert.match(await ok('handle_dialog', { tab, accept: true }), /^Accepted the beforeunload dialog\.$/);
  await call('navigate', { tab, url: `${base}/plain` });
  assert.match(await ok('handle_dialog', { tab, accept: true }), /^Accepted the beforeunload dialog\. The page navigated to \/plain \(HTTP 200\): "Plain"\.$/);
});

test('navigate: time is up', async () => {
  const tab = await newTab('/plain?start');
  const to = async (path, extra) => {
    const r = await call('navigate', { tab, url: base + path, timeout_ms: 1500, ...extra });
    assert.ok(r.ms >= 1400 && r.ms < 4000, `${path}: ${r.ms} ms`);
    return r.text;
  };
  // Whether a page is there yet, and which one, makes a difference.
  assert.equal(await to('/never'), 'Still loading after 1500 ms: there is no answer yet from /never, so the tab still shows the page from before. Use wait_for to wait for something that only the new page has.');
  assert.equal(await to('/hang'), 'Still loading after 1500 ms: /hang "Hang". The page may be usable already; use wait_for or read_page.');
  assert.equal(await to('/drip', { wait_for: { text: 'the end' } }), 'Still loading after 1500 ms: /drip "Drip". The page may be usable already; use wait_for or read_page. '
    + 'So far, the text "the end" has not appeared: use wait_for to keep waiting, there is no need to load it again.');
});

test('navigate with wait_for does not need the whole page', async () => {
  const tab = await newTab('/plain?start');
  const to = async (path, wait_for, timeout_ms = 10000) => {
    const r = await call('navigate', { tab, url: base + path, wait_for, timeout_ms });
    return { ...r, text: r.text.replace(/\nContent below[^]*/, '') };
  };
  let r = await to('/hang', { text: 'hang text' });
  assert.match(r.text, /^Opened \/hang \(HTTP 200\): "Hang"\. It can be used, but parts of it are still loading\. Found the text "hang text" after \d\.\d s\.$/);
  assert.ok(r.ms < 7000, `${r.ms} ms`);
  r = await to('/hanglate', { text: 'late text' });
  assert.match(r.text, /^Opened \/hanglate .* Found the text "late text" after \d\.\d s\.$/);
  r = await to('/router', { text: 'router text' });
  assert.match(r.text, /^Opened \/router\?ready .* Found the text "router text" after \d\.\d s\.$/);
  // What was only there for a moment doesn't count.
  r = await to('/flash', { text: 'early text' }, 3000);
  assert.match(r.text, /^Still loading after 3000 ms: \/flash .* So far, the text "early text" has not appeared/);
  // Nor what a page shows that is about to send the browser on.
  for (const [path, last] of [['/js', '/plain?js'], ['/jsload', '/plain?jsload'], ['/meta', '/plain?meta']]) {
    assert.match((await to(path, { text: 'plain page' })).text, new RegExp(`^Loaded ${last.replace('?', '\\?')} \\(HTTP 200\\): "Plain" The text "plain page" was already there`));
    assert.match((await to(path, { text: 'page' })).text, new RegExp(`^Loaded ${last.replace('?', '\\?')} `));
  }
  assert.match((await to('/jsslow', { text: 'js page' }, 4000)).text, /^Loaded \/late\?ms=700 \(HTTP 200\): "Late" But the text "js page" did not appear/);
  // Nothing to wait on.
  r = await to('/204', { text: 'x' });
  assert.match(r.text, /^No new page came: .* So it did not wait for the text "x"\.$/);
  r = await to('/doc.pdf', { text: 'x' });
  assert.match(r.text, /^Loaded \/doc\.pdf .* It is a PDF, .* So it did not wait for the text "x"\.$/);
  await to('/plain');
  r = await to('/alert', { text: 'after' });
  assert.match(r.text, /^Opened \/alert .* While it was loading, a JavaScript alert dialog saying "hello there" opened\./);
  assert.ok(r.ms < 7000, `${r.ms} ms`);
});

test('open_tab says it when the page did not come', async () => {
  const open = async (url) => {
    const r = await call('open_tab', { url: url.startsWith('/') ? base + url : url });
    assert.ok(r.ok, `${url}: ${r.text}`); // the tab is there
    assert.ok(r.ms < 15000, `${url} at once: ${r.ms} ms`);
    return r.text.match(/^Opened tab \d+ [^:]*: "[^"]*" (.*) It is now the current tab\.$/)?.[1] ?? r.text;
  };
  assert.equal(await open('/plain'), '/plain.');
  assert.equal(await open('/js'), '/plain?js.');
  assert.equal(await open('/404'), `/404. But the server answered with HTTP 404. ${LOCAL}`);
  assert.equal(await open('/500empty'), `/500empty. But the page could not be loaded: net::ERR_HTTP_RESPONSE_CODE_FAILURE (HTTP 500). ${LOCAL}`);
  assert.equal(await open(`http://localhost:${closed}/`), `http://localhost:${closed}/. But the page could not be loaded: net::ERR_CONNECTION_REFUSED. `
    + 'localhost is the computer the browser runs on, which may not be the one you run on.');
  assert.match(await open('http://nowhere.invalid/'), /^http:\/\/nowhere\.invalid\/\. But the page could not be loaded: net::[A-Z_]+\.$/);
  assert.equal(await open('/download'), 'about:blank. But no page came: the server may have sent a download or an empty response.');
  assert.equal(await open('/alert'), '/alert. While it was loading, a JavaScript alert dialog saying "hello there" opened. '
    + 'The page is frozen until it is closed: call handle_dialog first (accept: true or false).');
  assert.equal(await open('/doc.pdf'), `/doc.pdf. ${IS_PDF}`);
  assert.equal(await open('/router'), '/router?ready. It can be used, but parts of it are still loading.');
});

test('a click says where the page went, and what came of it', async () => {
  const tab = await newTab('/links', { active: true });
  const click = async (link) => {
    await ok('navigate', { tab, url: `${base}/links` });
    const r = await call('click', { tab, text: `to ${link}` });
    assert.ok(r.ms < 9000, `${link} at once: ${r.ms} ms`);
    return r.text.replace(/^Clicked link "[^"]*" at \(\d+, \d+\)\.? ?/, '');
  };
  assert.equal(await click('/plain'), 'The page navigated to /plain (HTTP 200): "Plain".');
  assert.equal(await click('/404'), 'The page navigated to /404 (HTTP 404): "Gone".');
  assert.equal(await click('/meta'), 'The page navigated to /plain?meta (HTTP 200): "Plain".');
  assert.equal(await click('/jsload'), 'The page navigated to /plain?jsload (HTTP 200): "Plain".');
  assert.equal(await click('/204'), '');
  assert.match(await click('/embed'), /^The page navigated to \/embed \(HTTP 200\): "Embed"\.$/);
  assert.match(await click('/doc.pdf'), /^The page navigated to \/doc\.pdf \(HTTP 200\): "[^"]*"\. It is a PDF, /);
  assert.equal(await click('nowhere'), `The page went to http://localhost:${closed}/, but that could not be loaded: net::ERR_CONNECTION_REFUSED. `
    + 'localhost is the computer the browser runs on, which may not be the one you run on.');
  assert.match(await click('/alert'), /^The page is navigating to \/alert \(still loading\)\. A JavaScript alert dialog saying "hello there" is open/);
});

test('a page that sends the browser on, when Chrome knows it before the debugger tells: the page it ends at', async () => {
  const tab = await newTab('/plain', { active: true });
  await ok('read_page', { tab });
  // Once a page has loaded, the debugger's news come 150 ms late; and the tab is looked at only when
  // Chrome has begun with the next page.
  await sw.evaluate(`{
    const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const session = Object.getPrototypeOf(self.cctether.existingSession(${tab}));
    self.realEvent = session.handleEvent;
    self.realTab = chrome.tabs.get;
    let gate = Promise.resolve();
    session.handleEvent = function (method, params) {
      gate = gate.then(() => self.realEvent.call(this, method, params));
      if (method === 'Page.loadEventFired') gate = gate.then(() => wait(150));
    };
    chrome.tabs.get = async (id) => {
      for (let i = 0; i < 200; i++) {
        const t = await self.realTab(id);
        if (t.pendingUrl || !/metalate/.test(t.url)) return t;
        await wait(5);
      }
      return self.realTab(id);
    };
  } true`);
  try {
    const at = '/late?ms=400 (HTTP 200): "Late"';
    assert.equal(await ok('navigate', { tab, url: `${base}/metalate` }), `Loaded ${at}`);
    assert.match(await ok('open_tab', { url: `${base}/metalate` }), /^Opened tab \d+ in the background .*: "Late" \/late\?ms=400\. It is now the current tab\.$/);
    await ok('evaluate', { tab, expression: "document.body.innerHTML = '<a href=\"/metalate\">Go</a>'; 1" });
    assert.match(await ok('click', { tab, text: 'Go' }), new RegExp(`The page navigated to ${at.replace(/[?()]/g, '\\$&')}\\.$`));
  } finally {
    await sw.evaluate(`Object.getPrototypeOf(self.cctether.existingSession(${tab})).handleEvent = self.realEvent, chrome.tabs.get = self.realTab, true`);
  }
});

test('a page that Chrome had loaded in advance is a new page like any other', async (t) => {
  const tab = await newTab('/ahead', { active: true });
  if (!await until(() => ahead, 'the page to be loaded in advance').catch(() => false)) { t.skip('Chrome loads nothing in advance here'); return; }
  await sleep(500);
  const r = await call('click', { tab, text: 'on' });
  assert.match(r.text, /^Clicked link "on" at \(\d+, \d+\)\. The page navigated to \/plain\?ahead: "Plain"\.$/);
  assert.ok(r.ms < 5000, `${r.ms} ms`);
  assert.equal(await read(tab, 'performance.getEntriesByType("navigation")[0].activationStart > 0'), true, 'it was loaded in advance');
  // Its scripts run there, although it came with a frame of its own.
  assert.match(await ok('evaluate', { tab, expression: 'location.search' }), /"\?ahead"/);
  assert.match(await ok('evaluate', { tab, expression: 'location.search', world: 'isolated' }), /"\?ahead"/);
  assert.equal(await ok('navigate', { tab, url: `${base}/other` }), 'Loaded /other (HTTP 200): "Other"');
});

test('a click that changes the address before the page: the content may still be the old one', async () => {
  const tab = await newTab('/app', { active: true });
  const click = async (selector) => (await ok('click', { tab, selector })).replace(/^Clicked link "[^"]*" at \(\d+, \d+\)\.? ?/, '');
  assert.equal(await click('#same'), 'The page changed its URL to /app/two: "App". '
    + 'Its title is still the one from before, so the content may still be changing: wait_for something new before reading it.');
  assert.equal(await click('#hash'), 'The page changed its URL to /app/two#view: "App".'); // a place in the page
  assert.match(await click('#route'), /^The page changed its URL to \/app\/two#\/inbox: "App"\. Its title is still/); // a page of an app
  assert.equal(await click('#titled'), 'The page changed its URL to /app/three: "Three".');
  // Going back within such an app is the same.
  assert.equal(await ok('navigate', { tab, action: 'back' }), 'Went to /app/two#/inbox within the same page (no new page was loaded): "App". '
    + 'The content may still be changing: wait_for something new before reading it.');
  assert.match(await ok('navigate', { tab, action: 'forward', wait_for: { text: 'first view' } }), /^Went to \/app\/three within the same page \(no new page was loaded\): "[^"]*" The text/);
});

// ---- wait_for ----------------------------------------------------------------------------------------

test('a PDF: read_page, find and wait_for say that its text cannot be read', async () => {
  const tab = await newTab('/doc.pdf');
  assert.match(await ok('read_page', { tab }), /It is a PDF, whose text cctether can't read: take a screenshot to see it, and scroll/);
  assert.match(await ok('read_page', { tab, mode: 'html' }), /It is a PDF, whose text cctether can't read/);
  assert.match(await ok('find', { tab, text: 'x' }), /^Found nothing for .*"x"\. It is a PDF, whose text cctether can't read/);
  const r = await call('wait_for', { tab, text: 'x', timeout_ms: 5000 });
  assert.equal(r.code, 'not_found');
  assert.equal(r.text, `Did not wait: tab ${tab} shows a PDF, whose text cctether can't read. Take a screenshot to see it, and scroll to see more.`);
  assert.ok(r.ms < 4000, `${r.ms} ms`);
});

test('wait_for goes on when Chrome lets go of the tab for a PDF frame', async () => {
  const tab = await newTab('/plain');
  await go(tab, '/latepdf');
  assert.match(await ok('wait_for', { tab, text: 'text after the frame', timeout_ms: 8000 }), /^Found the text "text after the frame" after \d\.\d s\./);
  assert.match(await ok('navigate', { tab, url: `${base}/latepdf?2`, wait_for: { text: 'text after the frame' } }),
    /^Loaded \/latepdf\?2 \(HTTP 200\): "Late PDF" Found the text "text after the frame" after \d\.\d s\./);
  // A second call on the same tab is not disturbed by the first one having attached anew.
  assert.match(await ok('find', { tab, text: 'before' }), /before/);
});

test('wait_for: any white space is like any other, and drawn text counts', async () => {
  const tab = await newTab('/words');
  const there = (args) => ok('wait_for', { tab, timeout_ms: 1500, ...args });
  assert.match(await there({ text: 'Total: 25 €' }), /^The text "Total: 25 €" was already there/);
  assert.match(await there({ text: 'one two' }), /was already there/);
  assert.match(await there({ selector: '#nbsp', text: 'Total: 25 €' }), /was already there/);
  assert.match(await there({ selector: '#t', text: 'Drawn words' }), /^An element matching "#t" with text "Drawn words" was already there/);
  assert.match(await there({ selector: 'svg', text: 'Drawn words' }), /was already there/);
  assert.match(await fails('wait_for', { tab, selector: '#h', text: 'Hidden words', timeout_ms: 400 }, 'timeout'), /did not appear/);
  // Gone means all of it.
  assert.match(await fails('wait_for', { tab, text: 'going away', gone: true, timeout_ms: 400 }, 'timeout'), /^Waited 400 ms, but the text "going away" is still there\.$/);
  await ok('evaluate', { tab, expression: 'gone.remove()' });
  await there({ text: 'going away', gone: true });
});

test('wait_for does not wait longer for an animation because the tab is in the background', async () => {
  await newTab('/plain', { active: true });
  const tab = await newTab('/plain');
  await go(tab, '/frames');
  await until(async () => (await tabUrl(tab)).endsWith('/frames'), 'the page');
  assert.match(await ok('wait_for', { tab, text: 'painted text', timeout_ms: 6000 }), /painted text/);
  assert.match(await ok('navigate', { tab, url: `${base}/frames?2`, wait_for: { text: 'painted text' }, timeout_ms: 8000 }), /^Loaded .* (Found the text|The text) "painted text"/);
});

test('wait_for says when it could not look', async () => {
  const tab = await newTab('/plain');
  await ok('find', { tab, text: 'plain page' });
  const { targetInfos } = await browser.cdp.send('Target.getTargets');
  const page = await browser.cdp.attach(targetInfos.find((t) => t.type === 'page' && t.url.endsWith('/plain')).targetId);
  await page.evaluate('setTimeout(() => { const end = Date.now() + 2500; while (Date.now() < end); }, 1); undefined');
  const r = await call('wait_for', { tab, text: 'plain page', timeout_ms: 1000 });
  assert.equal(r.code, 'timeout', r.text);
  assert.match(r.text, /^Waited 1000 ms, but the page did not answer, so cctether could not look for the text "plain page"\. It may be busy or frozen/);
  assert.ok(r.ms < 2400, `${r.ms} ms`);
  await page.detach();
});

// ---- evaluate ----------------------------------------------------------------------------------------

/** Leaves a mark that outlives the page (window.name), with the document it ran in. */
const MARK = "name += performance.timeOrigin + ' '; 'marked'";

/**
 * Holds one evaluate at every chrome.* call it makes, takes the tab to a new document at that
 * moment, and lets it go on. Whatever the moment: it ran once in the document it was meant for, or
 * nowhere, and the answer says which.
 */
async function atEveryStep({ attached, world, move }) {
  let steps = 0;
  let refused = 0;
  for (let at = 1; ; at++) {
    const tab = await newTab('/plain?old');
    if (attached) await ok('find', { tab, text: 'plain page' });
    const inPage = (expression) => read(tab, expression);
    const first = await inPage('performance.timeOrigin');
    await sw.evaluate(`Object.assign(self.hold, { at: ${at}, release: null, what: null }), true`);
    let done = false;
    const running = call('evaluate', { tab, expression: MARK, world }).finally(() => { done = true; });
    const held = await until(async () => done || (await sw.evaluate('self.hold.release !== null')), 'the call to be held');
    const what = await sw.evaluate('self.hold.what');
    if (!what) { // it made fewer calls than that
      assert.equal((await running).ok, true, `${held}`);
      await sw.evaluate('self.hold.at = 0, true');
      return { steps, refused };
    }
    await move(tab);
    await until(async () => (await inPage('performance.timeOrigin').catch(() => first)) !== first, 'the new page');
    await sw.evaluate('self.hold.release(), true');
    const r = await running;
    const ran = (await inPage('name')).trim().split(' ').filter(Boolean).map(Number);
    const at$ = `held at call ${at} (${what}), answered: ${r.text}`;
    assert.ok(ran.length <= 1 && ran.every((t) => t === first), `ran in ${js(ran)}, meant for ${first}; ${at$}`);
    if (!ran.length) {
      assert.equal(r.code, 'navigated', at$);
      assert.match(r.text, /^Nothing was run: the tab went to another page/, at$);
      refused++;
    } else if (!r.ok) {
      assert.match(r.text, /^The page navigated or reloaded while the expression was running/, at$);
    }
    await ui.evaluate(`chrome.tabs.remove(${tab})`);
    steps++;
  }
}
/** Read something in a page over the test's own connection, beside cctether's. */
async function read(tab, expression) {
  const target = await ui.evaluate(`chrome.debugger.getTargets().then((ts) => ts.find((t) => t.tabId === ${tab})?.id)`);
  const page = await browser.cdp.attach(target);
  try { return await page.evaluate(expression); } finally { await page.detach().catch(() => {}); }
}

for (const [name, attached, world, move] of [
  ['the page reloads', true, 'page', (tab) => ui.evaluate(`chrome.tabs.reload(${tab}).then(() => true)`)],
  ['the tab goes to another site', true, 'isolated', (tab) => go(tab, `http://localhost:${port}/plain`)],
  ['the page reloads before cctether is attached', false, 'page', (tab) => ui.evaluate(`chrome.tabs.reload(${tab}).then(() => true)`)],
]) {
  test(`evaluate runs in the page it was meant for or not at all: ${name}`, async () => {
    const { steps, refused } = await atEveryStep({ attached, world, move });
    assert.ok(steps >= 2 && refused >= 1, `${steps} steps, ${refused} refused`);
  });
}

test('evaluate after cctether attached to a page that was too busy to say anything', async () => {
  const tab = await newTab('/plain');
  await sw.evaluate(`{
    const real = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = function (target, method, ...rest) {
      if (method !== 'Page.getFrameTree') return real.call(this, target, method, ...rest);
      chrome.debugger.sendCommand = real;
      return Promise.reject(new Error('no answer'));
    };
  } true`);
  assert.match(await ok('evaluate', { tab, expression: 'document.title' }), /"Plain"/);
});

test('evaluate in a tab that Chrome has put to sleep: its page has to come back first', async () => {
  await newTab('/other', { active: true });
  const tab = await ui.evaluate(`chrome.tabs.discard(${await newTab('/plain')}).then((t) => t.id)`);
  assert.match(await fails('evaluate', { tab, expression: MARK }, 'navigated'), /^Nothing was run: Chrome had put the tab to sleep to save memory, and it is loading its page again now\. Wait for something on the page \(wait_for\)/);
  await ok('wait_for', { tab, text: 'plain page' });
  assert.equal(await read(tab, 'name'), '');
  assert.match(await ok('evaluate', { tab, expression: MARK }), /"marked"/);
});

test('evaluate while the tab waits for another page', async () => {
  const tab = await newTab('/plain?old');
  await ok('find', { tab, text: 'plain page' });
  const first = await read(tab, 'performance.timeOrigin');
  // To another site: Chrome holds commands back until it has decided on the process.
  await go(tab, `http://localhost:${port}/late?ms=1500`);
  await sleep(100);
  const r = await call('evaluate', { tab, expression: MARK });
  await loaded(tab);
  assert.equal(await read(tab, 'name'), '', 'not in the new page');
  assert.ok(r.ok || r.code === 'navigated', r.text);
  assert.ok(await read(tab, 'performance.timeOrigin') !== first);
  // Not in time: why, and that it is of no use to give it more.
  await go(tab, `${base}/late?ms=2500`);
  await sleep(100);
  const text = await fails('evaluate', { tab, expression: MARK, timeout_ms: 600 }, 'timeout');
  assert.equal(text, 'The expression did not finish within 600 ms. The tab is waiting for another page ("/late?ms=2500"), so it may not have begun; it will not run in that one. Use wait_for to wait for the new page first.');
  await until(async () => (await tabUrl(tab)).endsWith('ms=2500'), 'the new page');
  await loaded(tab);
  assert.equal(await read(tab, 'name'), '', 'not in the new page');
});

test('evaluate writes out what it returns', async () => {
  const tab = await newTab('/plain');
  assert.match(await fails('evaluate', { tab, expression: 'throw { code: 7, why: "x" }' }, 'js_error'), /Uncaught \{code: 7, why: "x"\}/);
  assert.match(await fails('evaluate', { tab, expression: 'Promise.reject({ code: 8 })' }, 'js_error'), /\{code: 8\}/);
  const value = async (expression) => {
    const text = await ok('evaluate', { tab, expression });
    return { json: text.match(/<untrusted-page-content>\n([^]*)\n<\/untrusted-page-content>/)[1], note: text.split('</untrusted-page-content>')[1] };
  };
  const is = async (expression, json) => assert.equal((await value(expression)).json, json, expression);
  // The same object twice is no circle.
  await is('const o = { a: 1 }; ({ x: o, y: o, z: [o, o] })', '{"x":{"a":1},"y":{"a":1},"z":[{"a":1},{"a":1}]}');
  await is('const c = { n: 1 }; c.self = c; c.in = { c }; c', '{"n":1,"self":"[Circular]","in":{"c":"[Circular]"}}');
  await is('new Map([[1, 2]])', '{"[Map]":[[1,2]]}');
  await is('new Uint8Array([1, 2, 3])', '[1,2,3]');
  await is('new BigInt64Array(2)', '["0n","0n"]');
  await is('[undefined, null, , 1]', '[null,null,null,1]');
  // What is left out is counted.
  assert.match((await value('new Set(Array.from({ length: 700 }, (_, i) => i))')).json, /,499,"… 200 more"\]\}$/);
  assert.match((await value('new Map(Array.from({ length: 503 }, (_, i) => [i, 0]))')).json, /,\[499,0\],"… 3 more"\]\}$/);
  assert.match((await value('new Uint8Array(1003)')).json, /,0,"… 3 more"\]$/);
  assert.match((await value('Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`k${i}`, i]))')).json, /"k499":499,"…":"100 more keys"\}$/);
  // Huge values are not walked to the end: 90 MB of text, and one object 30 to the power of 12 times.
  const t0 = Date.now();
  assert.match((await value('Array.from({ length: 900 }, () => "y".repeat(100000))')).note, /^\nTruncated: showing 20000 of more than \d+ characters\./);
  await value('let t = [{ a: 1 }]; for (let i = 0; i < 12; i++) { const u = t; t = Array.from({ length: 30 }, () => u); } t');
  assert.ok(Date.now() - t0 < 4000, `${Date.now() - t0} ms`);
  await value('let steps = 0; class S extends Set { *[Symbol.iterator]() { for (const x of this.values()) { steps++; yield x; } } } new S(Array.from({ length: 2000 }, (_, i) => i))');
  await is('steps', '501');
});
