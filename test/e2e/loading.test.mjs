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
let inAdvance = 0; // how often a page was asked for to be rendered in advance
let twice = 0; // how often /twice was asked for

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
    <a id="hash" href="#view">View</a> <a id="route" href="#/inbox">Inbox</a>
    <a href="/204" onclick="history.pushState(0, '', '/app/both')">Both</a>`),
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
  '/links': html('Links', ['/plain', '/204', '/doc.pdf', '/alert', '/404', '/meta', '/jsload', '/embed', '/store', '/program']
    .map((p) => `<p><a href="${p}">to ${p}</a></p>`).join('') + '<p><a href="/nowhere">to nowhere</a></p>'),
};

before(async () => {
  server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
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
      case '/topdf': res.writeHead(302, { location: '/doc.pdf' }).end(); return;
      // The answer to its form has the same address, and so has the page /toself leads to.
      case '/self':
        if (req.method === 'GET') send(html('Form', '<form method="post"><button>Send</button></form>'));
        else setTimeout(() => send(html('Thanks', '<p>it was sent</p>')), 900);
        return;
      case '/toself': setTimeout(() => res.writeHead(302, { location: '/self' }).end(), ms); return;
      // Not there yet the first time, and loads itself again.
      case '/twice':
        twice++;
        if (twice === 1) send(html('Gone', '<meta http-equiv="refresh" content="0"><p>not here yet</p>'), 404);
        else setTimeout(() => send(html('Ready', `<p>now it is</p>${searchParams.has('hang') ? '<img src="/never">' : ''}`)), 400);
        return;
      case '/404': send(html('Gone', '<p>not here</p>'), 404); return;
      case '/gonelate': send(html('Gone', '<meta http-equiv="refresh" content="0;url=/late?ms=6000"><p>not here any more</p>'), 404); return;
      case '/gone': send(html('Gone', '<meta http-equiv="refresh" content="0;url=/plain?quick"><p>not here any more</p>'), 404); return;
      case '/500': send(html('Broken', '<p>broken</p>'), 500); return;
      case '/500empty': res.writeHead(500).end(); return;
      case '/late': setTimeout(() => send(html('Late', '<p>late page</p>')), ms); return;
      case '/advance': send(html('Advance', '<script type="speculationrules">{"prerender":[{"source":"list","urls":["/ready"],"eagerness":"immediate"}]}</script><a href="/ready">To it</a>')); return;
      case '/ready':
        if (/prerender/.test(req.headers['sec-purpose'] ?? '')) inAdvance++;
        send(html('Ready', '<p>it was ready</p><a href="/late?ms=200">Further</a>'));
        return;
      // Each sends the browser to the next one, without end.
      case '/round': send(html(`Round ${searchParams.get('n')}`, `<meta http-equiv="refresh" content="0;url=/round?n=${Number(searchParams.get('n')) + 1}"><p>round</p>`)); return;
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
/** Chrome lets go of the tab, as it does for a PDF, for one. */
const letsGo = (tab) => sw.evaluate(`chrome.debugger.detach({ tabId: ${tab} }).then(() => chrome.debugger.onDetach.dispatch({ tabId: ${tab} }, 'target_closed')).then(() => true)`);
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
  // Chrome doesn't let an extension do this; what is said to do instead works.
  const data = 'data:text/html,<title>D</title>d';
  assert.equal(await to(data), 'bad_args: Chrome does not let cctether open data: URLs. To show HTML of your own, open about:blank and write it there with evaluate: document.write("...").');
  assert.match(await fails('open_tab', { url: data }, 'bad_args'), /^Chrome does not let cctether open data: URLs/);
  const own = Number((await ok('open_tab', { url: 'about:blank' })).match(/^Opened tab (\d+)/)[1]);
  await ok('evaluate', { tab: own, expression: 'document.write("<title>Own</title><p>my own page</p>")' });
  assert.match(await ok('read_page', { tab: own }), /Title: Own\n[^]*my own page/);
  assert.equal(await to('/500empty'), 'not_found: Could not load /500empty: net::ERR_HTTP_RESPONSE_CODE_FAILURE (HTTP 500). '
    + `Check the address, and whether the site is reachable from the user's browser. ${LOCAL}`);
  assert.equal(await to(`http://localhost:${closed}/`), `not_found: Could not load http://localhost:${closed}/: net::ERR_CONNECTION_REFUSED. `
    + "Check the address, and whether the site is reachable from the user's browser. localhost is the computer the browser runs on, which may not be the one you run on.");
  assert.match(await to('http://nowhere.invalid/'), /^not_found: Could not load http:\/\/nowhere\.invalid\/: net::\S+\. Check the address, and whether the site is reachable from the user's browser\.$/);
  // A dialog freezes the page, so its load can't end.
  assert.equal(await to('/alert'), 'Opened /alert (HTTP 200): "Alert". While it was loading, a JavaScript alert dialog saying "hello there" opened. '
    + 'The page is frozen until it is closed: call handle_dialog first (accept: true or false).');
});

test('going to a place in the same page is never taken for a page that did not come', async () => {
  const tab = await newTab('/plain?start');
  const to = async (args) => (await ok('navigate', { tab, ...args })).replaceAll(base, '');
  // Chrome says of the tab that it is loading then too, for some milliseconds: whether cctether looks
  // just at that moment is a matter of luck (it did about one time in three).
  for (let i = 0; i < 12; i++) {
    await to({ url: `${base}/plain?${i}` });
    for (const [args, at] of [[{ url: `${base}/plain?${i}#part` }, '#part'], [{ action: 'back' }, ''], [{ action: 'forward' }, '#part']]) {
      assert.equal(await to(args), `Went to /plain?${i}${at} within the same page (no new page was loaded): "Plain"`, js(args));
    }
  }
});

test('a page that was just coming when the next navigation began is not taken for what was asked for', async () => {
  const tab = await newTab('/plain?start');
  await ok('find', { tab, selector: 'p' });
  const refused = `http://localhost:${closed}/`;
  const session = `self.cctether.existingSession(${tab})`;
  for (let i = 0; i < 5; i++) {
    // Chrome answers once the loading has failed. Its own page about that is only coming then.
    const text = await sw.evaluate(`${session}.send('Page.navigate', { url: ${js(refused)} })
      .then(() => self.cctether.onCall('navigate', { tab: ${tab}, url: ${js(`${base}/late?ms=300`)} }, {})).then((r) => (r.ok ? r.data.content[0].text : r.error.message))`);
    assert.equal(text.replaceAll(base, ''), 'Loaded /late?ms=300 (HTTP 200): "Late"');
  }
  // So the answer to a navigation that failed comes when that page is there.
  await call('navigate', { tab, url: refused });
  const { entries, currentIndex } = await sw.evaluate(`${session}.send('Page.getNavigationHistory')`);
  assert.equal(entries[currentIndex].url, refused);

  // Also if all of that page comes before Chrome says that the next navigation has begun (the new
  // one's events are held back here until then), and the next page takes long.
  const text = await sw.evaluate(`(async () => {
    const s = ${session};
    const { handleEvent } = s;
    const older = s.begun; // (something of the page before that can still come: it is no reason to hold back)
    let last = null; // of the navigation before
    const late = [];
    s.handleEvent = function (m, p) {
      if (m === 'Page.frameStartedNavigating' && !last) last = p.loaderId;
      const of = p.loaderId ?? p.frame?.loaderId ?? last;
      if (last && ((of !== last && of !== older) || (late.length && m !== 'Page.frameNavigated' && m !== 'Page.loadEventFired'))) { late.push([m, p]); return; }
      handleEvent.call(s, m, p);
      if (m === 'Page.loadEventFired') {
        delete s.handleEvent;
        setTimeout(() => { for (const e of late) s.handleEvent(...e); }, 100);
      }
    };
    await s.send('Page.navigate', { url: ${js(refused)} });
    const r = await self.cctether.onCall('navigate', { tab: ${tab}, url: ${js(`${base}/late?ms=1500`)} }, {});
    return r.ok ? r.data.content[0].text : r.error.message;
  })()`);
  assert.equal(text.replaceAll(base, ''), 'Loaded /late?ms=1500 (HTTP 200): "Late"');

  // What is known to have failed is said, also when that page doesn't come in time.
  await sw.evaluate(`(() => { const s = ${session}; const { handleEvent } = s;
    s.handleEvent = function (m, p) { if (m === 'Page.frameNavigated') { delete s.handleEvent; setTimeout(() => s.handleEvent(m, p), 900); } else handleEvent.call(s, m, p); }; return true; })()`);
  const known = await call('navigate', { tab, url: refused, timeout_ms: 400 });
  assert.match(known.text, /^Could not load \S+: net::ERR_CONNECTION_REFUSED\./);
  assert.ok(known.ms < 850, `after ${known.ms} ms`);
});

test('Chrome lets go of the tab while a click waits for the next page: taking the tab away still ends the wait', async () => {
  for (const what of ['out', 'out and back', 'closed']) {
    const tab = await newTab('/links');
    await newTab('/plain'); // keeps the group
    await read(tab, "document.body.insertAdjacentHTML('beforeend', '<a id=\"never\" href=\"/never\">Never</a>'), 1");
    const click = call('click', { tab, selector: '#never' });
    await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => /never$/.test(t.pendingUrl ?? ''))`), 'the page to be asked for');
    await letsGo(tab);
    await sleep(300);
    const t0 = Date.now();
    await ui.evaluate(what === 'closed' ? `chrome.tabs.remove(${tab})` : `(async () => {
      const { groupId } = await chrome.tabs.get(${tab});
      await Promise.all([chrome.tabs.ungroup(${tab}), ${what === 'out and back'} && chrome.tabs.group({ tabIds: [${tab}], groupId })]);
    })()`);
    const { text } = await click;
    assert.ok(Date.now() - t0 < 3000, `noticed after ${Date.now() - t0} ms`);
    assert.equal(text.replace(/^Clicked link "Never" at \(\d+, \d+\)\. /, ''), {
      out: 'What the page did next is not known: cctether no longer has the tab (it left the cctether group).',
      'out and back': 'What the page did next is not known: cctether no longer has the tab (the user took it out of the cctether group).',
      closed: 'The tab was closed.',
    }[what]);
  }
});

test('Chrome lets go of the tab, and the user takes it away while a click looks for the tabs it opened', async () => {
  const tab = await newTab('/plain');
  await newTab('/plain'); // keeps the group
  await read(tab, "document.body.innerHTML = '<button onclick=\"window.clicked = 1\">Open</button>', 1");
  await ok('find', { tab, text: 'Open' });
  const click = call('click', { tab, text: 'Open' });
  await until(() => read(tab, 'window.clicked'), 'the click');
  await sw.evaluate(`self.cctether.existingSession(${tab}).handleEvent('Page.windowOpen', { url: 'http://x/' }), true`); // (it never comes)
  await letsGo(tab);
  await sleep(300);
  await ui.evaluate(`chrome.tabs.ungroup(${tab})`);
  assert.match((await click).text, /^Clicked button "Open" at \(\d+, \d+\)\. What the page did next is not known: cctether no longer has the tab \(it left the cctether group\)\.$/);
});

test('Chrome lets go of the tab before the debugger has told of the next page: the tab itself tells', async () => {
  const tab = await newTab('/plain');
  await ok('find', { tab, selector: 'p' });
  const pending = () => until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => /late/.test(t.pendingUrl ?? ''))`), 'the page to be asked for');
  const nav = call('navigate', { tab, url: `${base}/late?ms=900` });
  await pending();
  await letsGo(tab);
  assert.equal((await nav).text, 'Loaded /late?ms=900: "Late"');
  await read(tab, "document.body.innerHTML = '<a href=\"/late?ms=901\">Go</a>', 1");
  const click = call('click', { tab, text: 'Go' });
  await pending();
  await letsGo(tab);
  assert.match((await click).text, /^Clicked link "Go" at \(\d+, \d+\)\. The page navigated to \/late\?ms=901: "Late"\.$/);
});

test('Chrome lets go of the tab before the debugger has told of the next page, which has the same address', async () => {
  const tab = await newTab('/self');
  await ok('find', { tab, selector: 'button' });
  const asked = (path) => until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.pendingUrl === ${js(base + path)})`), 'the page to be asked for');
  const click = call('click', { tab, text: 'Send' });
  await asked('/self');
  await letsGo(tab);
  assert.match((await click).text, /^Clicked button "Send" at \(\d+, \d+\)\. The page navigated to \/self: "Thanks"\.$/);
  await ok('find', { tab, text: 'it was sent' });
  const nav = call('navigate', { tab, url: `${base}/toself?ms=900`, wait_for: { selector: 'button' } });
  await asked('/toself?ms=900');
  await letsGo(tab);
  assert.match((await nav).text, /^Loaded \/self: "Form" (Found an element matching "button"|An element matching "button" was already there)/);
});

test('time is up while a page that has loaded waits for the next one, or once Chrome has let go of the tab', async () => {
  const tab = await newTab('/plain');
  const between = 'Still loading after 1500 ms: /gonelate (HTTP 404) "Gone" came, but now the tab goes on to /late?ms=6000, '
    + 'and there is no answer yet from there. Use wait_for to wait for something that only the next page has.';
  assert.equal(await ok('navigate', { tab, url: `${base}/gonelate`, timeout_ms: 1500 }), between);
  // (What it waits for is there, but on the page that is being left.)
  assert.equal(await ok('navigate', { tab, url: `${base}/gonelate`, wait_for: { text: 'here' }, timeout_ms: 1500 }), `${between} There was no time left to wait for the text "here": use wait_for.`);
  // The debugger tells of the first page, but nothing of the next one: Chrome does.
  await ok('navigate', { tab, url: `${base}/plain` });
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    const { handleEvent } = s;
    let loaded = false;
    s.handleEvent = (m, p) => { if (!loaded) handleEvent.call(s, m, p); loaded ||= m === 'Page.loadEventFired'; };
    return true;
  })()`);
  assert.equal(await ok('navigate', { tab, url: `${base}/gonelate`, timeout_ms: 3000 }), between.replace('1500', '3000'));
  await sw.evaluate(`delete self.cctether.existingSession(${tab}).handleEvent`);
  // Chrome lets go of the tab: before the first page, and between the two.
  for (const [path, text] of [
    ['/late?ms=5000', 'Still loading after 2000 ms: there is no answer yet from /late?ms=5000, so the tab still shows the page from before. Use wait_for to wait for something that only the new page has.'],
    ['/gonelate', between.replace('1500', '2000')],
  ]) {
    await ok('navigate', { tab, url: `${base}/plain` });
    const nav = call('navigate', { tab, url: base + path, timeout_ms: 2000 });
    await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => /late\\?/.test(t.pendingUrl ?? ''))`), 'the page to be asked for');
    await letsGo(tab);
    assert.equal((await nav).text, text);
  }
});

test('a page that loads itself again: the status of the first one is not told as that of the second', async () => {
  const tab = await newTab('/plain');
  await ok('find', { tab, text: 'plain page' });
  twice = 0;
  assert.equal(await ok('navigate', { tab, url: `${base}/twice` }), 'Loaded /twice (HTTP 200): "Ready"');
  // The debugger tells of the first one only (or also that Chrome begins with the second), and that
  // late: Chrome is on its way to the second by then. That it came is the word of the tab alone, as
  // the address is the same.
  const deaf = async (args, also = '') => {
    await ok('navigate', { tab, url: `${base}/plain` });
    twice = 0;
    await sw.evaluate(`(() => {
      const s = self.cctether.existingSession(${tab});
      const { handleEvent } = s;
      let loaded = false;
      s.handleEvent = async (m, p) => {
        if (m === 'Page.frameScheduledNavigation' || (loaded && m !== ${js(also)})) return;
        if (m === 'Page.loadEventFired') {
          loaded = true;
          while (!(await chrome.tabs.get(${tab})).pendingUrl) await new Promise((r) => { setTimeout(r, 5); });
        }
        handleEvent.call(s, m, p);
      };
      return true;
    })()`);
    const r = await call('navigate', { tab, ...args });
    await sw.evaluate(`delete self.cctether.existingSession(${tab}).handleEvent`);
    assert.ok(r.ms < 5000, `${r.ms} ms: ${r.text}`);
    assert.equal(twice, 2);
    return r.text;
  };
  assert.equal(await deaf({ url: `${base}/twice` }), 'Loaded /twice: "Ready"');
  assert.equal(await deaf({ url: `${base}/twice` }, 'Page.frameStartedNavigating'), 'Loaded /twice: "Ready"');
  // It is there, but it never finishes loading.
  for (const [timeout_ms, also] of [[1200], [3000], [3000, 'Page.frameStartedNavigating']]) {
    assert.equal(await deaf({ url: `${base}/twice?hang`, timeout_ms }, also), `Still loading after ${timeout_ms} ms: /twice?hang "Ready". The page may be usable already; use wait_for or read_page.`);
  }
});

test('the watch on a tab: whatever the debugger leaves out, the tab tells, and nothing is counted twice', async () => {
  const tab = await newTab('/plain');
  await ok('find', { tab, text: 'plain page' });
  // Chrome and the debugger as they tell of things in this order, some ms apart. (The real ones are kept out.)
  const run = (steps) => sw.evaluate(`(async () => {
    const s = self.cctether.existingSession(${tab});
    const real = { handle: s.handleEvent, get: chrome.tabs.get };
    const heard = [];
    const on = s.on.bind(s);
    s.on = (f) => { heard.push(f); return () => { heard.length = 0; }; };
    const w = s.navWatch();
    delete s.on;
    const main = s.mainFrameId;
    let at = { status: 'complete', url: 'http://x/a' };
    chrome.tabs.get = async (id) => (id === ${tab} ? { ...(await real.get.call(chrome.tabs, id)), pendingUrl: undefined, ...at } : real.get.call(chrome.tabs, id));
    const tell = (m, p) => heard.forEach((f) => f(m, p));
    const does = {
      goes: () => { at = { ...at, status: 'loading', pendingUrl: 'http://x/b' }; },
      comes: () => { at = { status: 'loading', url: 'http://x/b' }; chrome.tabs.onUpdated.dispatch(${tab}, { status: 'loading' }, {}); },
      loads: () => { at = { ...at, status: 'complete' }; },
      expect: (to) => w.expect(undefined, to),
      begins: (id) => tell('Page.frameStartedNavigating', { frameId: main, loaderId: id, navigationType: 'differentDocument' }),
      answers: (id) => tell('Network.responseReceived', { type: 'Document', frameId: main, loaderId: id, response: { status: 201 } }),
      commits: (id) => tell('Page.frameNavigated', { type: 'Navigation', frame: { id: main, loaderId: id, url: 'http://x/b', mimeType: 'text/html' } }),
      fires: () => tell('Page.loadEventFired', {}),
      fails: (id) => tell('Network.loadingFailed', { requestId: id, errorText: 'net::ERR_ABORTED' }),
      pushes: () => { chrome.tabs.onUpdated.dispatch(${tab}, { status: 'loading', url: 'x' }, {}); tell('Page.navigatedWithinDocument', { frameId: main, url: 'http://x/a#1' }); },
    };
    try {
      for (const [ms, what, id] of ${js(steps)}) {
        does[what](id);
        await new Promise((r) => { setTimeout(r, ms); });
      }
      const { commits, status, loaded, pending, stopped } = w.st;
      return { commits, status, loaded, pending, stopped };
    } finally {
      w.stop();
      chrome.tabs.get = real.get;
    }
  })()`);
  const is = async (what, steps, expected) => assert.deepEqual(await run(steps), { status: null, loaded: true, pending: false, stopped: false, ...expected }, what);
  const slow = 1300; // (asked twice, half a second apart)
  await is('all of it told', [[5, 'goes'], [5, 'begins', 'B'], [5, 'answers', 'B'], [5, 'comes'], [5, 'commits', 'B'], [5, 'loads'], [5, 'fires']], { commits: 1, status: 201 });
  await is('only the tab tells', [[5, 'goes'], [5, 'expect'], [5, 'comes'], [slow, 'loads']], { commits: 1 });
  await is('the debugger begins, and says no more', [[5, 'begins', 'B'], [5, 'goes'], [5, 'answers', 'B'], [5, 'comes'], [slow, 'loads']], { commits: 1 });
  await is('it says that only once the page has come', [[5, 'goes'], [5, 'expect'], [5, 'comes'], [5, 'begins', 'B'], [slow, 'loads']], { commits: 1 });
  await is('the tab told of it, and the debugger does after all', [[5, 'begins', 'B'], [5, 'answers', 'B'], [5, 'comes'], [slow, 'loads'], [5, 'commits', 'B'], [5, 'fires']], { commits: 1, status: 201 });
  await is('the same, and it had not loaded', [[5, 'begins', 'B'], [5, 'answers', 'B'], [slow, 'comes'], [5, 'commits', 'B']], { commits: 1, status: 201, loaded: false });
  await is('one that only the tab told of asks for another, which never comes', [[5, 'goes'], [5, 'expect'], [slow, 'comes'], [5, 'begins', 'C'], [slow, 'fails', 'C'], [600, 'loads']], { commits: 1 });
  await is('nothing came', [[5, 'begins', 'B'], [5, 'goes'], [5, 'loads'], [600, 'fails', 'B']], { commits: 0, loaded: false, stopped: true });
  await is('nothing came, but the page changed its address', [[5, 'goes'], [5, 'expect', 'http://x/b'], [5, 'pushes'], [slow, 'loads']], { commits: 0, loaded: false, stopped: true });
  await is('the same, the other way round', [[5, 'goes'], [5, 'pushes'], [5, 'expect', 'http://x/b'], [slow, 'loads']], { commits: 0, loaded: false, stopped: true });
  await is('only another place in the page', [[5, 'goes'], [5, 'expect', 'http://x/a#1'], [5, 'pushes'], [slow, 'loads']], { commits: 0, loaded: false });
  await is('the same, the other way round', [[5, 'goes'], [5, 'pushes'], [5, 'expect', 'http://x/a#1'], [slow, 'loads']], { commits: 0, loaded: false });
});

test('a page that changes its own address and asks for one that never comes', async () => {
  const tab = await newTab('/app');
  assert.match(await ok('click', { tab, text: 'Both' }), /^Clicked link "Both" at \(\d+, \d+\)\. The page changed its URL to \/app\/both: "App"\. Its title is still the one from before/);
  assert.match(await ok('navigate', { tab, url: `${base}/404` }), /\(HTTP 404\)/);
  // (The status stays the one of the page that is there.)
  await read(tab, `document.body.innerHTML = '<a href="/204" onclick="history.replaceState(0, 0, location.href)">Again</a>', 1`);
  assert.match(await ok('click', { tab, text: 'Again' }), /^Clicked link "Again" at \(\d+, \d+\)\.( No new page came: the server may have sent a download or an empty response\.)?$/);
});

test('a click whose navigation only Chrome knows of at first: it is waited for, and called one', async () => {
  const tab = await newTab('/plain', { active: true });
  await ok('evaluate', { tab, expression: "document.body.innerHTML = '<a href=\"/late?ms=700\">Go</a>', 1" });
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    const { handleEvent } = s;
    s.handleEvent = (m, p) => { setTimeout(() => handleEvent.call(s, m, p), 900); };
    return true;
  })()`);
  assert.match(await ok('click', { tab, text: 'Go' }), /^Clicked link "Go" at \(\d+, \d+\)\. The page navigated to \/late\?ms=700 \(HTTP 200\): "Late"\.$/);
});

test('nothing goes on looking at a tab after the call is over', async () => {
  const tab = await newTab('/plain');
  await ok('find', { tab, selector: 'p' });
  await go(tab, '/never');
  const looked = await sw.evaluate(`(async () => {
    const w = self.cctether.existingSession(${tab}).navWatch({ own: true });
    w.stop();
    const { get } = chrome.tabs;
    let n = 0;
    chrome.tabs.get = (...args) => { if (/debugger\\.js/.test(new Error().stack)) n++; return get.apply(chrome.tabs, args); };
    w.calledOff(); // Chrome's answer to the command came only now
    await new Promise((r) => { setTimeout(r, 1300); });
    chrome.tabs.get = get;
    return n;
  })()`);
  assert.equal(looked, 0);
});

test('the page before stops loading just as the next navigation has begun: the next page is still waited for', async () => {
  const tab = await newTab('/plain');
  await ok('find', { tab, selector: 'p' });
  // Chrome's processes tell of the one and of the other, so these can come in this order.
  const stopsLate = () => sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    const { handleEvent } = s;
    s.handleEvent = function (m, p) {
      handleEvent.call(s, m, p);
      if (m !== 'Page.frameStartedLoading') return;
      delete s.handleEvent;
      s.handleEvent('Page.frameStoppedLoading', { frameId: s.mainFrameId });
    };
    return true;
  })()`);
  await stopsLate();
  assert.equal(await ok('navigate', { tab, url: `${base}/late?ms=1300` }), 'Loaded /late?ms=1300 (HTTP 200): "Late"');
  await read(tab, "document.body.innerHTML = '<a href=\"/late?ms=1301\">Go</a>', 1");
  await stopsLate();
  assert.match(await ok('click', { tab, text: 'Go' }), /The page navigated to \/late\?ms=1301 \(HTTP 200\): "Late"\.$/);
});

test('a page that Chrome had ready in advance', async (t) => {
  const tab = await newTab('/plain', { active: true }); // (Chrome does this only for the tab in front)
  await ok('find', { tab, selector: 'p' });
  await letsGo(tab); // (with the debugger there Chrome loads the page anew)
  await go(tab, '/advance');
  if (!await until(() => inAdvance > 0, '', 5000).catch(() => false)) { t.skip('Chrome did not ask for the page in advance'); return; }
  await sleep(500);
  const r = await call('click', { tab, text: 'To it' });
  if (!await read(tab, 'performance.getEntriesByType("navigation")[0].activationStart > 0')) { t.skip('Chrome did not use it'); return; }
  assert.match(r.text, /^Clicked link "To it" at \(\d+, \d+\)\. The page navigated to \/ready: "Ready"\.$/);
  assert.ok(r.ms < 5000, `${r.ms} ms`);
  assert.match(await ok('console_messages', { tab }), /--- navigated to \/ready ---/);
  for (const world of ['page', 'isolated']) assert.match(await ok('evaluate', { tab, world, expression: 'location.pathname' }), /"\/ready"/);
  // What this page does is followed like any other's.
  assert.match(await ok('click', { tab, text: 'Further' }), /The page navigated to \/late\?ms=200 \(HTTP 200\): "Late"\.$/);
  assert.match(await ok('navigate', { tab, action: 'back' }), /^Loaded \/ready /);
  assert.match(await ok('navigate', { tab, action: 'back' }), /^Loaded \/advance /);
  // With the debugger there, the page loads anew, from what Chrome had fetched before it was asked for.
  const n = inAdvance;
  await ok('navigate', { tab, url: `${base}/advance?2` });
  await until(() => inAdvance > n, 'the page to be asked for in advance');
  await sleep(500);
  assert.match(await ok('click', { tab, text: 'To it' }), /The page navigated to \/ready \(HTTP 200\): "Ready"\.$/);
  const requests = await ok('network_requests', { tab, pattern: '/ready' });
  assert.match(requests, /GET 200 document \/ready \([^)]* 0 ms, cache\)/, requests);
});

test('a page that goes on to the next one without end: that is said, in time', async () => {
  const tab = await newTab('/plain', { active: true });
  await ok('find', { tab, selector: 'p' });
  const r = await call('navigate', { tab, url: `${base}/round?n=1` });
  // The address, the title and the status are those of one page. (As long as Chrome has no title, it gives the address.)
  assert.match(r.text, /^(Loaded|Opened) \/round\?n=(\d+)( \(HTTP 200\))?: "(Round |\S+\?n=)\2"/);
  assert.ok(r.ms < 8000, `navigate: ${r.ms} ms`);
  await ok('close_tab', { tab }); // (it would go on)
  const opened = await call('open_tab', { url: `${base}/round?n=1` });
  assert.match(opened.text, /: "(?:Round |\S+\?n=)(\d+)" \/round\?n=\1\. It is still loading after \d+ s; /);
  assert.ok(opened.ms < 8000, `open_tab: ${opened.ms} ms`);
  await ok('close_tab', { tab: Number(/^Opened tab (\d+) /.exec(opened.text)[1]) });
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

test('a page that sends the browser on, when Chrome is there before the debugger tells: address, title and status of one page', async () => {
  await newTab(); // (so that the group stays when the other tab leaves it)
  const tab = await newTab('/plain', { active: true });
  await ok('read_page', { tab });
  // Once a page has loaded, the tab is looked at only when the next one is there, and the debugger's
  // further news come a while after that.
  await sw.evaluate(`{
    self.after = 100;
    const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const session = self.sessions = Object.getPrototypeOf(self.cctether.existingSession(${tab}));
    self.realEvent = session.handleEvent;
    self.realTab = chrome.tabs.get;
    let gate = Promise.resolve();
    const waiting = [];
    session.handleEvent = function (method, params) {
      gate = gate.then(() => self.realEvent.call(this, method, params));
      if (method !== 'Page.loadEventFired') return;
      const looked = new Promise((r) => { waiting.push(r); });
      gate = gate.then(() => Promise.race([looked, wait(2000)])).then(() => wait(self.after));
    };
    chrome.tabs.get = async (id) => {
      for (let i = 0; ; i++) {
        const t = await self.realTab(id);
        if ((!t.pendingUrl && !/gone/.test(t.url)) || i === 200) {
          for (const looked of waiting.splice(0)) looked();
          return t;
        }
        await wait(5);
      }
    };
  } true`);
  try {
    assert.equal(await ok('navigate', { tab, url: `${base}/gone` }), 'Loaded /plain?quick (HTTP 200): "Plain"');
    await ok('evaluate', { tab, expression: "document.body.innerHTML = '<a href=\"/gone\">Go</a>'; 1" });
    assert.match(await ok('click', { tab, text: 'Go' }), /The page navigated to \/plain\?quick \(HTTP 200\): "Plain"\.$/);
    // If they take too long, only what Chrome itself knows is said.
    await ok('evaluate', { tab, expression: "document.body.innerHTML = '<a href=\"/gone\">Go</a>'; 1" });
    await sw.evaluate('self.after = 1800, true');
    assert.match(await ok('click', { tab, text: 'Go' }), /The page navigated to \/plain\?quick: "Plain"\.$/);
    await sleep(1000);
    assert.equal(await ok('navigate', { tab, url: `${base}/gone` }), 'Loaded /plain?quick: "Plain"');
    await sleep(1000);
    // While the two are compared, the user pauses and resumes, or takes the tab out and puts it back.
    for (const [what, code] of [['pause', 'paused'], ['take', 'not_shared']]) {
      await ok('navigate', { tab, url: `${base}/other` });
      const nav = call('navigate', { tab, url: `${base}/gone` });
      await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => /quick/.test(t.url) && t.status === 'complete')`), 'the page it ends at');
      await ui.evaluate(what === 'pause' ? `(async () => { for (const paused of [true, false]) await chrome.runtime.sendMessage({ type: 'setPaused', paused }); })()`
        : `chrome.tabs.get(${tab}).then(({ groupId }) => Promise.all([chrome.tabs.ungroup(${tab}), chrome.tabs.group({ tabIds: [${tab}], groupId })])).then(() => true)`);
      const r = await nav;
      assert.equal(r.code, code, r.text);
      assert.ok(!/Plain/.test(r.text), r.text);
      await sleep(2000);
    }
  } finally {
    await sw.evaluate('self.sessions.handleEvent = self.realEvent, chrome.tabs.get = self.realTab, true');
  }
});

test('the address, the title and the status of a page belong together, whichever is told first', async () => {
  const updated = []; // who listens to what Chrome tells of tabs
  const inert = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : k === 'onUpdated' ? { addListener: (f) => updated.push(f) } : inert), apply: () => inert });
  globalThis.chrome = inert; // the extension's modules use it when they are loaded
  const { arrivedSummary } = await import(join(EXT, 'background', 'tools', 'browser.js'));
  const tabAt = (url, more) => ({ id: 1, groupId: 7, url: `http://x/${url}`, title: url.toUpperCase(), status: 'complete', ...more });
  const page = (url, status, more) => ({
    commits: 1, committed: true, loaded: true, interactive: true, requested: true, pending: false, sameDoc: false, stopped: false,
    url: url && `http://x/${url}`, status, mime: 'text/html', error: null, bfcache: false, windowOpens: [], told: more?.commits ?? 1, ...more,
  });
  /** tabs(n, w): what Chrome says of the tab when it is asked for the nth time; news: [[ms, state]], what the debugger tells later. */
  const run = async (tabs, first, news = [], closed = false, warnedOf = () => null) => {
    const w = { st: first };
    let n = 0;
    let expected = false; // the watch was told that a further page is on its way
    w.expect = (from) => {
      expected = true;
      w.st = { ...w.st, pending: true, expected, pendingFrom: from, told: w.st.told + 1 };
    };
    globalThis.chrome = {
      tabs: { get: async () => { const t = tabs(++n, w); await sleep(2); return t; } },
      tabGroups: { get: async () => ({ title: 'cctether' }) },
    };
    const timers = news.map(([ms, st]) => setTimeout(() => { w.st = st; }, ms));
    const t0 = Date.now();
    const { t, st, to } = await arrivedSummary({ closed, warnedOf, tabId: 1 }, w, 1);
    timers.forEach(clearTimeout);
    return { ...(st.error && { error: st.error }), at: t.url.slice(9), title: t.title, status: st.status, loaded: st.loaded, pending: st.pending, to: to.slice(9), expected, asked: n, ms: Date.now() - t0 };
  };
  const check = async (what, got, { ms: [min, max], ...expected }) => {
    const { ms, asked, ...r } = await got;
    assert.deepEqual(r, { loaded: true, pending: false, to: expected.at, expected: false, ...expected }, what);
    assert.ok(ms >= min && ms <= max, `${what}: ${ms} ms, asked ${asked} times`);
  };
  try {
    const a = page('a', 404);
    const b = page('b', 200, { commits: 2 });
    await check('both agree', run(() => tabAt('a'), a), { at: 'a', title: 'A', status: 404, ms: [0, 900] });
    await check('the debugger tells later', run(() => tabAt('b'), a, [[150, b]]), { at: 'b', title: 'B', status: 200, ms: [140, 900] });
    await check('it never tells', run(() => tabAt('b'), a), { at: 'b', title: 'B', status: null, ms: [990, 2500] });
    await check('and the page is still loading', run(() => tabAt('b', { status: 'loading' }), a), { at: 'b', title: 'B', status: null, loaded: false, ms: [990, 2500] });
    await check('Chrome tells later', run((n) => tabAt(n < 4 ? 'a' : 'b'), b), { at: 'b', title: 'B', status: 200, ms: [60, 900] });
    // The next page comes while the tab is being asked for.
    await check('in between', run((n, w) => { if (n > 1) return tabAt('b'); w.st = b; return tabAt('a'); }, a), { at: 'b', title: 'B', status: 200, ms: [0, 900] });
    await check('the same address in between', run((n, w) => { if (n > 1) return tabAt('a', { title: 'New' }); w.st = page('a', 200, { commits: 2 }); return tabAt('a'); }, a),
      { at: 'a', title: 'New', status: 200, ms: [0, 900] });
    await check('it has just loaded, and has a title only now', run((n, w) => { if (n > 1) return tabAt('b'); w.st = { ...b, told: 3 }; return tabAt('b', { title: 'x/b' }); }, { ...b, loaded: false }),
      { at: 'b', title: 'B', status: 200, ms: [0, 900] });
    // One after the other, without end: a page that was there before the tab was asked, and until it answered, is told of.
    const n0 = (w) => Number(w.st.url.slice(10));
    await check('pages of different addresses', run((n, w) => { const i = n0(w); w.st = page(`p${i + 1}`, 201 + i, { commits: i + 1 }); return tabAt(`p${i}`); }, page('p1', 201)), { at: 'p4', title: 'P4', status: 204, ms: [60, 900] });
    // At the same address it can't be known which one the title is of.
    await check('pages of the same address', run((n, w) => { w.st = page('a', 200 + n, { commits: n + 1 }); return tabAt('a', { title: 'one of them' }); }, a), { at: 'a', title: 'one of them', status: null, ms: [990, 2500] });
    // The next one is asked for: that is told, with the page that is still there.
    const goesOn = () => tabAt('a', { pendingUrl: 'http://x/b', status: 'loading' });
    const asked = page('a', 404, { pending: true });
    await check('on its way', run(goesOn, asked), { at: 'a', title: 'A', status: 404, pending: true, to: 'b', ms: [0, 100] });
    await check('on its way, only Chrome knows', run(goesOn, a), { at: 'a', title: 'A', status: 404, pending: true, to: 'b', expected: true, ms: [0, 100] });
    await check('there by the time Chrome has answered', run((n, w) => { if (n > 1) return tabAt('b'); w.st = b; return goesOn(); }, a), { at: 'b', title: 'B', status: 200, ms: [0, 900] });
    // The session ended because Chrome shows a warning there; or did, and the tab is elsewhere by now.
    const warned = (url) => (url === 'http://x/b' ? 'net::ERR_CERT_X' : null);
    await check('a warning', run(() => tabAt('b'), a, [], true, warned), { at: 'b', title: 'B', status: null, error: 'net::ERR_CERT_X', ms: [0, 900] });
    await check('a warning, and gone on', run(() => tabAt('c'), a, [], true, warned), { at: 'c', title: 'C', status: null, ms: [0, 900] });
    // An address that led nowhere can stay: nothing is on its way then.
    await check('led nowhere', run(() => tabAt('a', { pendingUrl: 'http://x/b' }), a), { at: 'a', title: 'A', status: 404, ms: [0, 900] });
    // Chrome has let go of the tab: nobody will tell more.
    await check('let go of', run(() => tabAt('b'), page('a', 404, { pending: true }), [], true), { at: 'b', title: 'B', status: null, ms: [0, 900] });
    await check('let go of between two', run(goesOn, a, [], true), { at: 'a', title: 'A', status: 404, pending: true, to: 'b', ms: [0, 900] });
    // The next one can have the same address: Chrome tells whether one has come.
    const more = { pending: true, pendingFrom: 0 };
    const comes = () => { updated.forEach((f) => f(1, { status: 'loading' })); return tabAt('a', { title: 'New' }); };
    await check('let go of, and nothing came', run(() => tabAt('a'), page('a', 404, more), [], true), { at: 'a', title: 'A', status: 404, ms: [0, 900] });
    await check('let go of, and another came', run(comes, page('a', 404, more), [], true), { at: 'a', title: 'New', status: null, ms: [0, 900] });
    // (The debugger has told that it was asked for, so it will tell more.)
    await check('the debugger tells the rest', run(() => tabAt('a'), page('a', 404, more)), { at: 'a', title: 'A', status: 404, pending: true, ms: [0, 100] });
    const known = page('a', 404, { ...more, expected: true, pendingFrom: 1 });
    await check('that only Chrome knew of, there now', run((n) => (n === 1 ? comes() : tabAt('a', { title: 'New' })), known), { at: 'a', title: 'New', status: null, ms: [990, 2500] });
    // It is there, but the debugger has only told that it was asked for.
    await check('there before that is told', run(() => tabAt('b'), asked, [[150, b]]), { at: 'b', title: 'B', status: 200, ms: [140, 900] });
    await check('there, never told', run(() => tabAt('b', { status: 'loading' }), asked), { at: 'b', title: 'B', status: null, loaded: false, ms: [990, 2500] });
    // Nothing has come yet.
    const none = page(null, null, { commits: 0, committed: false, loaded: false, requested: false });
    await check('nothing yet', run(goesOn, { ...none, pending: true }), { at: 'a', title: 'A', status: null, loaded: false, pending: true, to: 'b', ms: [0, 100] });
    await check('nothing yet, only Chrome knows', run(goesOn, none), { at: 'a', title: 'A', status: null, loaded: false, pending: true, to: 'b', expected: true, ms: [0, 100] });
  } finally {
    delete globalThis.chrome;
  }
});

test('a page that sends the browser on, when Chrome knows it before the debugger tells: the page it ends at', async () => {
  const tab = await newTab('/plain', { active: true });
  await ok('read_page', { tab });
  // Once a page has loaded, the debugger's news come 150 ms late; and the tab is looked at only when
  // Chrome has begun with the next page.
  await sw.evaluate(`{
    const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const session = self.sessions = Object.getPrototypeOf(self.cctether.existingSession(${tab}));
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
    await sw.evaluate('self.sessions.handleEvent = self.realEvent, chrome.tabs.get = self.realTab, true');
  }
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

test('a full_page screenshot of a PDF says that it shows only the part in view', async () => {
  const tab = await newTab('/doc.pdf');
  assert.match(await ok('screenshot', { tab, full_page: true }), /, full page, .* It is a PDF: the image shows only the part that is in view\. Scroll to see more\.$/);
  assert.doesNotMatch(await ok('screenshot', { tab }), /PDF/);
});

test('a PDF that is loaded again, or gone back to, has loaded', async () => {
  // (Chrome lets go of the tab each time. The address is the one from before.)
  const tab = await newTab('/plain');
  const loadedIt = /^Loaded \/doc\.pdf( \(HTTP 200\))?: "[^"]*"/;
  for (let i = 0; i < 2; i++) {
    assert.match(await ok('navigate', { tab, url: `${base}/doc.pdf` }), loadedIt);
    assert.match(await ok('navigate', { tab, action: 'reload' }), loadedIt);
    assert.match(await ok('navigate', { tab, url: `${base}/topdf` }), loadedIt);
  }
  await ok('navigate', { tab, url: `${base}/plain` });
  assert.match(await ok('navigate', { tab, action: 'back' }), loadedIt);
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

for (const says of [true, false]) {
  test(`evaluate after such a page went on to one Chrome had ready in advance, of which the debugger tells little; ${says ? 'the tab tells' : 'nor does the tab'}`, async (t) => {
    const tab = await newTab('/plain', { active: true });
    const n = inAdvance;
    await go(tab, `/advance?${says}`);
    if (!await until(() => inAdvance > n, '', 5000).catch(() => false)) { t.skip('Chrome did not ask for the page in advance'); return; }
    await sleep(500);
    await sw.evaluate(`{
      const real = chrome.debugger.sendCommand;
      let asked = 0;
      self.go = null;
      chrome.debugger.sendCommand = async function (target, method, ...rest) {
        if (method !== 'Page.getFrameTree') return real.call(this, target, method, ...rest);
        if (++asked === 1) throw new Error('no answer');
        chrome.debugger.sendCommand = real;
        await new Promise((r) => { self.go = r; });
        const answer = await real.call(this, target, method, ...rest);
        if (!${says}) {
          const { get } = chrome.tabs;
          chrome.tabs.get = async () => { chrome.tabs.get = get; throw new Error('not now'); };
        }
        return answer;
      };
    } true`);
    const running = call('evaluate', { tab, expression: MARK });
    await until(() => sw.evaluate('!!self.go'), 'evaluate to look for the frame');
    await read(tab, 'document.querySelector("a").click()').catch(() => {});
    await until(async () => (await tabUrl(tab)).endsWith('/ready'), 'the next page');
    await sw.evaluate('self.go(), true');
    const r = await running;
    assert.equal(r.code, 'navigated', r.text);
    assert.match(r.text, /^Nothing was run: the tab went to another page \(or reloaded\) before the script could start.* The tab is now at \/ready "Ready"\./);
    assert.equal(await read(tab, 'name'), '');
  });
}

test('evaluate that can only begin when its time is over does not begin', async () => {
  const tab = await newTab('/plain');
  // Its time is 3.1 s. Looking for the frame takes longer: once while cctether attaches, and once more.
  await sw.evaluate(`{
    const real = chrome.debugger.sendCommand;
    const waits = [2400, 900];
    chrome.debugger.sendCommand = async function (target, method, ...rest) {
      if (method !== 'Page.getFrameTree') return real.call(this, target, method, ...rest);
      const ms = waits.shift();
      if (!waits.length) chrome.debugger.sendCommand = real;
      await new Promise((r) => { setTimeout(r, ms); });
      if (waits.length) throw new Error('no answer');
      return real.call(this, target, method, ...rest);
    };
  } true`);
  assert.equal(await fails('evaluate', { tab, expression: MARK, timeout_ms: 100 }, 'timeout'), 'Not done: the time for this call ran out before cctether got to it. Try again.');
  assert.equal(await read(tab, 'name'), '');
});

test('evaluate whose time is over just as the user takes the tab away: where it goes is not told', async () => {
  await newTab('/other'); // (stays in the group)
  const tab = await newTab('/plain');
  await ok('find', { tab, text: 'plain page' });
  await go(tab, '/late?ms=3000&private');
  await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => /private/.test(t.pendingUrl ?? ''))`), 'the page to be asked for');
  await sw.evaluate(`{
    const { sendCommand } = chrome.debugger;
    const { get } = chrome.tabs;
    let sent = false;
    chrome.debugger.sendCommand = function (target, method, ...rest) {
      sent ||= method === 'Runtime.evaluate' && target.tabId === ${tab};
      return sendCommand.call(this, target, method, ...rest);
    };
    chrome.tabs.get = async function (id) {
      if (sent && id === ${tab}) {
        Object.assign(chrome.tabs, { get });
        chrome.debugger.sendCommand = sendCommand;
        await chrome.tabs.ungroup(id);
      }
      return get.call(this, id);
    };
  } true`);
  const r = await call('evaluate', { tab, expression: 'new Promise(() => {})', timeout_ms: 500 });
  assert.equal(r.code, 'not_shared', r.text);
  assert.doesNotMatch(r.text, /late|private/);
  assert.match(r.text, /^The user took tab \d+ out of the cctether group while this call was running, which stopped it\. What was running may already have taken effect\./);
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
