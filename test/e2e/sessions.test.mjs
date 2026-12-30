// End-to-end tests for what decides whether and where a call acts: the current tab of each
// Claude Code session, the user's pause and taking a tab out of the group at any moment of a
// running call, calls taking turns on a tab, and the dialogs of a page.
//
// Calls go through onCall, the way the connection hands them over (self.cctether, app.js).
// Run: node --test test/e2e/sessions.test.mjs

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchChrome } from './lib/chrome.js';
import { standIn } from '../../server/test/standin.js';
import { encodePairingCode } from '../../server/src/pairing.js';

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
const LOGGER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'ext-logger');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const js = JSON.stringify;

let browser;
let sw; // the extension's service worker
let ui; // a page of the extension, for what the user does: pausing, moving tabs
let server;
let base;

const PAGES = {
  '/form': `<!doctype html><title>Form</title><body style="margin:20px">
    <p><input id="a" placeholder="A"> <input id="b" placeholder="B"> <button id="go" onclick="clicks++">Go</button></p>
    <div style="height:3000px"></div>
    <script>let clicks = 0; const log = []; addEventListener('focusin', (e) => log.push(e.target.id));</script>`,
  // Asks before it is left once something was typed.
  '/drag': `<!doctype html><title>Drag</title><body style="margin:20px"><script>
      window.log = []; for (const t of ['mousedown', 'dragstart', 'dragleave', 'drop', 'dragend', 'mouseup']) addEventListener(t, (e) => log.push(t + ' ' + e.target.id));
      // ?slow: takes its time when a drag begins (?slow=80: ms); ?alert: opens a dialog on the way; ?asks: "Leave site?".
      const q = new URLSearchParams(location.search); const till = (t) => { while (performance.now() < t); }; let over = 0; let said = 0;
      if (q.has('slow')) for (const t of ['dragstart', 'dragover']) addEventListener(t, () => { if (t === 'dragstart') over = 0; if (over++ < 2) till(performance.now() + Number(q.get('slow'))); });
      if (q.has('alert')) for (const t of ['mousemove', 'dragover']) addEventListener(t, (e) => { if ((e.buttons || t === 'dragover') && e.clientY > 100 && !said++) alert('Stop'); });
      if (q.has('asks')) addEventListener('beforeunload', (e) => e.preventDefault());
    </script><p id="card" draggable="true">Card</p><p id="plain" style="user-select:none">Plain</p><p id="there" style="margin-top:200px">There</p><button id="b">Button</button>`,
  '/unsaved': `<!doctype html><title>Unsaved</title><input id="a">
    <script>addEventListener('beforeunload', (e) => { if (document.getElementById('a').value) e.preventDefault(); });</script>`,
  '/plain': '<!doctype html><title>Plain</title><p>Nothing here</p>',
  '/hop': '<!doctype html><title>Hop</title><script>location.replace("/plain?private")</script>',
  '/typing': `<!doctype html><title>Typing</title><input id="a" value="old"> <input id="day" type="date" value="2026-01-01">
    <div id="rich" contenteditable>old text</div>`,
  '/mouse': `<!doctype html><title>Mouse</title><body style="margin:20px"><div style="position:relative;width:200px;height:40px"><p id="under" style="margin:0">Text</p><button id="over" style="position:absolute;inset:0">Undo</button></div>
    <div id="box" role="combobox" tabindex="0" aria-haspopup="listbox" aria-controls="list" aria-expanded="false" style="width:200px">Basic</div><div id="list" role="listbox" hidden><div role="option">Basic</div><div role="option">Pro</div></div>
    <div style="height:3000px"></div><button id="end">End</button><script>box.onclick = () => { list.hidden = false; box.ariaExpanded = 'true'; }; list.onclick = (e) => { box.textContent = e.target.textContent; list.hidden = true; box.ariaExpanded = 'false'; };</script>`,
  '/pane': `<!doctype html><title>Pane</title><style>body { margin: 0 } #pane { height: 200px; width: 300px; overflow: auto } #pane p { height: 1500px; margin: 0; background: linear-gradient(#f00, #00f) }</style>
    <h1 id="there">Pane</h1><div id="pane"><p>long</p></div>`,
  '/side': `<!doctype html><title>Side</title><style>body { margin: 0; height: 3000px } #side { position: fixed; left: 0; top: 0; width: 200px; height: 200px; overflow: auto } #side p { height: 900px }</style>
    <div id="side"><p>long</p></div>`,
  '/loading': '<!doctype html><title>Loading</title><p>Never done</p><img src="/never">',
  '/doc.pdf': '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
    + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF',
};

before(async () => {
  server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (/^\/(terminal|code-editor)\.html$/.test(pathname)) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(await readFile(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pages', pathname.slice(1))));
      return;
    }
    if (pathname === '/never') return; // a page that never arrives
    if (pathname === '/nothing') { res.statusCode = 204; res.end(); return; } // no page: the tab keeps the one it has
    res.setHeader('content-type', pathname.endsWith('.pdf') ? 'application/pdf' : 'text/html; charset=utf-8');
    res.end(PAGES[pathname] ?? '');
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome({ extensions: [EXT, LOGGER], headless: process.env.CCTETHER_HEADED !== '1' });
  sw = await browser.extensionWorker(EXT_ID);
  const { targetId } = await browser.cdp.send('Target.createTarget', { url: `chrome-extension://${EXT_ID}/options/options.html` });
  ui = await browser.cdp.attach(targetId);
  await until(() => ui.evaluate('typeof chrome.tabs?.ungroup === "function"').catch(() => false), 'the extension page');
  await sw.evaluate(TRACE);
});

// Nothing is left for the next test, also if one failed half way.
afterEach(async () => {
  await sw.evaluate('self.trace && (self.trace.holdAt = 0, self.trace.release?.()), true');
  await tabsLetGo();
  await shorterWaits(null);
  await setPaused(false);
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

async function until(fn, what, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** A call as the connection hands it over. session: the client session's id, if the service says. */
async function call(tool, args = {}, session = null) {
  const r = await sw.evaluate(`self.cctether.onCall(${js(tool)}, ${js(args)}, { session: ${js(session)} })`);
  if (!r.ok) return { ok: false, code: r.error.code, text: r.error.message };
  return { ok: true, code: null, text: r.data.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') };
}
async function ok(tool, args, session) {
  const r = await call(tool, args, session);
  assert.ok(r.ok, `${tool} ${js(args)} failed: ${r.code}: ${r.text}`);
  return r.text;
}
async function fails(tool, args, session, code) {
  const r = await call(tool, args, session);
  assert.ok(!r.ok, `${tool} ${js(args)} should fail, but: ${r.text}`);
  assert.equal(r.code, code, r.text);
  return r.text;
}

/** What the user does in the popup. Resolves with the reply. */
const setPaused = (paused) => ui.evaluate(`chrome.runtime.sendMessage({ type: 'setPaused', paused: ${paused} })`);
const leaveGroup = (tab) => ui.evaluate(`chrome.tabs.ungroup(${tab})`);
/** Put a tab into the cctether group of its window. */
const share = (tab) => ui.evaluate(`(async () => {
  const { windowId } = await chrome.tabs.get(${tab});
  const [g] = await chrome.tabGroups.query({ title: 'cctether', windowId });
  if (g) await chrome.tabs.group({ tabIds: [${tab}], groupId: g.id });
  else await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: [${tab}] }), { title: 'cctether' });
})()`);
/** Take a tab out of its group and put it straight back, faster than cctether can look. Another tab must be in it. */
const outAndBack = (tab) => ui.evaluate(`(async () => {
  const { groupId } = await chrome.tabs.get(${tab});
  await Promise.all([chrome.tabs.ungroup(${tab}), chrome.tabs.group({ tabIds: [${tab}], groupId })]);
})()`);
/** A shared tab that no call has touched. active: in front (Chrome handles input in others slowly). */
async function newTab(path = '/plain', { active = false } = {}) {
  const url = path.startsWith('/') ? base + path : path;
  const id = await ui.evaluate(`chrome.tabs.create({ url: ${js(url)}, active: ${active} }).then((t) => t.id)`);
  await loaded(id);
  await share(id);
  return id;
}
const loaded = (tab) => until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.status === 'complete' && !t.pendingUrl)`), `tab ${tab} to load`);
/** Load a page as the user would. */
async function load(tab, url) {
  await ui.evaluate(`chrome.tabs.update(${tab}, { url: ${js(url)} })`);
  await loaded(tab);
}
const tabUrl = (tab) => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.pendingUrl || t.url, () => null)`);
const attached = (tab) => ui.evaluate(`chrome.debugger.getTargets().then((ts) => ts.some((t) => t.tabId === ${tab} && t.attached))`);
/** The test's own connection to a page, beside cctether's: what the page does and what the user does in it. */
async function pageOf(tab) {
  const url = await tabUrl(tab);
  const { targetInfos } = await browser.cdp.send('Target.getTargets');
  return browser.cdp.attach(targetInfos.find((t) => t.type === 'page' && t.url === url).targetId);
}
async function inPage(tab, expression) {
  const page = await pageOf(tab);
  try { return await page.evaluate(expression); } finally { await page.detach(); }
}
/** Hold the answer to the nth chrome.* call from now on that matches `what` (TRACE); then held(), letGo(). */
const hold = (what, n = 1) => sw.evaluate(`Object.assign(self.trace, { calls: [], holdAt: ${n}, skip: /^(?!${what})/, reached: null, release: null, mark: null, atOnce: false }), true`);
const held = () => until(() => sw.evaluate('self.trace.release !== null'), 'the call to be held');
const letGo = () => sw.evaluate('self.trace.release(), true');
/** What was asked of the debugger, once cctether has cancelled a drag and let go of the tab again (the mouse is free a moment before that). */
const untilLetGo = async () => {
  let calls;
  await until(async () => {
    calls = (await sw.evaluate('self.trace.calls')).filter((c) => /^debugger/.test(c));
    return /dragCancel/.test(calls.at(-2)) && calls.at(-1) === 'debugger.detach';
  }, 'the debugger to be detached');
  return calls;
};
/** The same for the next call of a function of the page library: held before it goes out. */
const holdLib = (tab, fn) => sw.evaluate(`(() => {
  const s = self.cctether.existingSession(${tab});
  const { lib } = s;
  self.trace.release = null;
  s.lib = async function (name, ...a) {
    if (name === ${js(fn)}) { s.lib = lib; await new Promise((r) => { self.trace.release = r; }); }
    return lib.call(s, name, ...a);
  };
  return true;
})()`);

/** Change the time limits in the worker: ms → ms (a function of nothing else), or null for the real ones. */
const shorterWaits = (change) => sw.evaluate(`(() => {
  self.realTimeout ??= self.setTimeout;
  const change = ${change};
  self.setTimeout = change ? (fn, ms, ...a) => self.realTimeout(fn, change(ms), ...a) : self.realTimeout;
  return true;
})()`);

// ---- whose tab ------------------------------------------------------------------------------------

/** The page a call without `tab` lands on, by the last part of its address. */
const where = async (session, args = {}) => (await ok('read_page', args, session)).match(/^URL: .*\?(.*)$/m)[1];
const S = (n) => `session-number-${n}`;
/** Bring a tab to the front, as the user would. */
const show = (tab) => ui.evaluate(`chrome.tabs.update(${tab}, { active: true }).then(() => true)`);
const closeTabs = (...tabs) => ui.evaluate(`Promise.allSettled(${js(tabs)}.map((id) => chrome.tabs.remove(id))).then(() => true)`);

test('each session has a current tab of its own', async () => {
  const [a, b] = [await newTab('/form?a'), await newTab('/form?b')];
  assert.equal(await where(S(1), { tab: a }), 'a');
  assert.equal(await where(S(2), { tab: b }), 'b');
  // Without `tab`: the session's own, whatever the other one did last, also to act on it.
  assert.equal(await where(S(1)), 'a');
  await ok('evaluate', { expression: 'document.title = "by one"' }, S(1));
  await ok('evaluate', { expression: 'document.title = "by two"' }, S(2));
  assert.deepEqual([await inPage(a, 'document.title'), await inPage(b, 'document.title')], ['by one', 'by two']);
  // list_tabs shows the asking session's own.
  const marks = (text) => text.split('\n').filter((l) => /\(current\b/.test(l)).map((l) => Number(l.match(/^- tab (\d+)/)[1]));
  assert.deepEqual(marks(await ok('list_tabs', {}, S(1))), [a]);
  const two = await ok('list_tabs', {}, S(2));
  assert.deepEqual(marks(two), [b]);
  assert.match(two, /^Shared tabs \(2\); "current" is the tab used when you don't pass `tab`:/);
  // Both may use one on purpose, by naming it.
  assert.equal(await where(S('2b'), { tab: a }), 'a');
  assert.equal(await where(S('2b')), 'a');
  // Opening one chooses it.
  const opened = await ok('open_tab', { url: `${base}/plain?mine` }, S(2.5));
  assert.match(opened, /It is now the current tab\.$/);
  assert.equal(await where(S(2.5)), 'mine');
  assert.equal(await where(S(1)), 'a');

  // Which session used the browser last is kept too: at most 100 are, and after a restart of the
  // worker it must still be the right one that is forgotten.
  const lastKept = () => until(() => sw.evaluate(`chrome.storage.session.get('currentTabs').then((s) => s.currentTabs.at(-1)[0])`), 'the record');
  assert.equal(await lastKept(), S(1));
  assert.equal(await where(S(2)), 'b');
  assert.equal(await lastKept(), S(2));

  // Chrome can give a tab another id: it is still the same tab. Also for a call that is just finding
  // it under the old one.
  await sw.evaluate(`chrome.tabs.onReplaced.dispatch(${b}, ${a}), true`);
  assert.equal(await where(S(1)), 'b');
  await hold('tabGroups\\.get');
  const finding = call('read_page', { tab: a }, S('replaced'));
  await held();
  await sw.evaluate(`chrome.tabs.onReplaced.dispatch(${b}, ${a}), true`);
  await letGo();
  await finding;
  assert.equal(await where(S('replaced')), 'b');
});

test('a session without a current tab may look at the one the user sees, but must say which one to act on', async () => {
  const [a, b] = [await newTab('/form?a'), await newTab('/form?b')];
  const acting = [
    ['click', { selector: '#go' }], ['hover', { selector: '#go' }], ['type', { text: 'x' }], ['press_key', { key: 'Enter' }], ['scroll', { direction: 'down' }],
    ['select_option', { selector: '#go', value: 'x' }], ['drag', { from: { x: 1, y: 1 }, to: { x: 9, y: 9 } }],
    ['navigate', { action: 'reload' }], ['evaluate', { expression: 'clicks = 100' }], ['handle_dialog', { accept: true }],
    ['resize_viewport', { width: 400 }], ['set_color_scheme', { scheme: 'dark' }], ['mute_tab', {}],
    ['console_messages', { clear: true }], ['network_requests', { clear: true }],
  ];
  await show(b);
  for (const [tool, args] of acting) {
    assert.match(await fails(tool, args, S(3), 'no_tab'), /^Not done: cctether doesn't know which tab you mean\. Call list_tabs, then pass `tab`\.$/, tool);
  }
  assert.deepEqual([await attached(a), await attached(b), await inPage(b, 'clicks')], [false, false, 0], 'no tab was touched');
  assert.match(await ok('list_tabs', {}, S(3)), /^Shared tabs \(2\); you have no current tab yet, so pass `tab`:/);
  // Looking: the tab in front, which then is the session's.
  assert.equal(await where(S(3)), 'b');
  await show(a);
  assert.equal(await where(S(3)), 'b');
  await ok('evaluate', { expression: 'clicks = 5' }, S(3));
  assert.equal(await inPage(b, 'clicks'), 5);
  for (const [tool, args] of [['find', { selector: '#go' }], ['wait_for', { text: 'Go' }], ['console_messages', {}], ['network_requests', {}], ['screenshot', {}]]) {
    await ok(tool, args, `${S(3)}-${tool.replace('_', '-')}`);
  }
  // None in front and several shared: it has to say, too. Only one shared: that one.
  await ui.evaluate('chrome.tabs.getCurrent().then((t) => chrome.tabs.update(t.id, { active: true })).then(() => true)');
  assert.match(await fails('read_page', {}, S(4), 'no_tab'), /^2 tabs are shared and none of them is the current tab\. Call list_tabs and pass `tab`\.$/);
  await leaveGroup(b);
  assert.equal(await where(S(4)), 'a');
  await closeTabs(a, b);
  assert.match(await fails('read_page', {}, S(5), 'no_tab'), /^No tab is shared with cctether yet\. Open a page with open_tab/);
});

test("a session whose tab is gone is told so, and never lands on another one", async () => {
  const [a, b, c] = [await newTab('/form?a'), await newTab('/form?b'), await newTab('/form?c')];
  for (const [n, tab] of [[1, a], [2, b], [3, c]]) await where(S(n), { tab });
  await show(c);
  // Closed by another session: refused, looking or not, again and again.
  await ok('close_tab', { tab: a }, S(2));
  for (const [tool, args] of [['read_page', {}], ['click', { selector: '#go' }], ['mute_tab', {}], ['read_page', {}]]) {
    assert.match(await fails(tool, args, S(1), 'no_tab'), new RegExp(`^Not done: your current tab \\(tab ${a}\\) was closed\\. Call list_tabs, then pass \`tab\`\\.$`));
  }
  assert.match(await ok('list_tabs', {}, S(1)), new RegExp(`^Shared tabs \\(2\\); your current tab \\(tab ${a}\\) was closed, so pass \`tab\`:`));
  assert.equal(await where(S(2)), 'b', 'the one that closed it keeps its own');
  assert.equal(await inPage(c, 'clicks'), 0);
  // Naming a tab ends it. (The closed one no longer counts as one it uses.)
  assert.equal(await where(S(1), { tab: c }), 'c');
  assert.equal(await where(S(1)), 'c');

  // Taken out of the group: the same, until the user puts it back.
  await leaveGroup(b);
  const text = await fails('evaluate', { expression: '1' }, S(2), 'not_shared');
  assert.match(text, new RegExp(`^Not done: your current tab \\(tab ${b}\\) is no longer shared with cctether \\(it left the "cctether" tab group\\)\\. Call list_tabs, then pass \`tab\`\\.$`));
  assert.match(await ok('list_tabs', {}, S(2)), /^Shared tabs \(1\); your current tab \(tab \d+\) is no longer shared/);
  await share(b);
  assert.equal(await where(S(2)), 'b');

  // Closing its own current tab is no surprise: the session simply has none then.
  await ok('close_tab', { tab: b }, S(2));
  assert.match(await ok('list_tabs', {}, S(2)), /you have no current tab yet/);
  assert.equal(await where(S(3)), 'c');
});

test('calls without a session id (an older service) go where they always went', async () => {
  const [a, b] = [await newTab('/form?a'), await newTab('/form?b')];
  await show(b);
  // Acting without ever having named a tab, and after the last one was closed: the tab in front.
  await ok('evaluate', { expression: 'clicks = 1' });
  assert.equal(await inPage(b, 'clicks'), 1);
  assert.equal(await where(null, { tab: a }), 'a');
  assert.equal(await where(null), 'a');
  assert.match(await ok('list_tabs', {}), new RegExp(`- tab ${a}: .*\\(current\\)`));
  await closeTabs(a);
  await ok('evaluate', { expression: 'clicks = 2' });
  assert.equal(await inPage(b, 'clicks'), 2);
});

test('of calls that overlap, the one that started last says which tab is the current one', async () => {
  const [a, b] = [await newTab('/form?a'), await newTab('/form?b')];
  // An older call that is slow to find its tab.
  await hold('tabGroups\\.get');
  const older = call('read_page', { tab: a }, S(6));
  await held();
  assert.equal(await where(S(6), { tab: b }), 'b');
  await letGo();
  assert.match((await older).text, /\?a\n/, 'it read the tab it was meant for');
  // (Which tab is the current one shows once the session uses no other: `alone`.)
  const alone = async (session, other) => {
    await leaveGroup(other);
    try { return await where(session); } finally { await share(other); }
  };
  assert.equal(await alone(S(6), a), 'b');
  // Opening a tab takes a moment; meanwhile the next call names another one.
  await hold('tabs\\.create');
  const opening = call('open_tab', { url: `${base}/plain?late` }, S(6));
  await held();
  assert.equal(await where(S(6), { tab: a }), 'a');
  await letGo();
  const { text } = await opening;
  const opened = Number(text.match(/^Opened tab (\d+)/)[1]);
  assert.match(text, new RegExp(`This session uses more than one tab: pass \`tab\`: ${opened} in every call for this one\\.$`));
  await closeTabs(opened);
  assert.equal(await alone(S(6), b), 'a');
  // The session closes the tab itself while an older call that names it is still looking for it.
  assert.equal(await where(S(6), { tab: b }), 'b');
  await hold('tabGroups\\.get');
  const slow = call('read_page', { tab: b }, S(6));
  await held();
  await ok('close_tab', { tab: b }, S(6));
  await letGo();
  assert.equal((await slow).code, 'no_tab');
  assert.match(await ok('list_tabs', {}, S(6)), /you have no current tab yet/, 'it closed that tab, so it is not told that it is gone');
});

test('a session that has used more than one tab must say which one it means, also to look', async () => {
  const [a, b, c] = [await newTab('/form?a'), await newTab('/form?b'), await newTab('/form?c')];
  await show(c);
  const refused = async (tool, args, session, ...tabs) => {
    const ids = tabs.toSorted((x, y) => x - y).map((t) => `tab ${t}`).join(', ');
    assert.equal(await fails(tool, args, session, 'no_tab'), `Not done: this session uses more than one tab (${ids}), so cctether can't tell which one you mean. From now on, pass \`tab\` in every call (list_tabs shows what is in each).`);
  };
  // What happened: one agent opens a tab and goes on without naming it; another one of the same session names its own.
  const opened = await ok('open_tab', { url: `${base}/form?mine` }, S('several'));
  assert.match(opened, /It is now the current tab\.$/);
  const mine = Number(opened.match(/^Opened tab (\d+)/)[1]);
  assert.equal(await where(S('several')), 'mine');
  await ok('evaluate', { expression: 'clicks = 1' }, S('several'));
  assert.equal(await where(S('several'), { tab: b }), 'b');
  for (const [tool, args] of [['evaluate', { expression: 'clicks = 100' }], ['read_page', {}], ['screenshot', {}], ['click', { selector: '#go' }], ['mute_tab', {}], ['read_page', {}]]) {
    await refused(tool, args, S('several'), mine, b);
  }
  // Naming one works, and doesn't end it: the next one that doesn't may be the other agent's.
  await ok('click', { tab: mine, selector: '#go' }, S('several'));
  await refused('click', { selector: '#go' }, S('several'), mine, b);
  assert.deepEqual([await inPage(mine, 'clicks'), await inPage(b, 'clicks'), await inPage(c, 'clicks')], [2, 0, 0]);
  const list = await ok('list_tabs', {}, S('several'));
  assert.match(list, /^Shared tabs \(4\); you have used more than one, so pass `tab` in every call:/);
  assert.doesNotMatch(list, /\(current\b/);
  assert.match(await ok('open_tab', {}, S('several')), /^Opened tab (\d+) .* This session uses more than one tab: pass `tab`: \1 in every call for this one\.$/);

  // What doesn't count: a mute, a tab that can't be used, closing one. What does: a call that failed on the page.
  await where(S('one'), { tab: a });
  await ok('mute_tab', { tab: b }, S('one'));
  await leaveGroup(c);
  await fails('read_page', { tab: c }, S('one'), 'not_shared');
  await fails('read_page', { tab: 1 }, S('one'), 'no_tab');
  await share(c);
  await ok('close_tab', { tab: mine }, S('one'));
  assert.equal(await where(S('one')), 'a');
  await fails('click', { tab: b, selector: '#nowhere' }, S('one'), 'no_element');
  await refused('read_page', {}, S('one'), a, b);
  // So does one that cctether chose for it: the tab in front.
  await show(c);
  assert.equal(await where(S('front')), 'c');
  await where(S('front'), { tab: a });
  await refused('read_page', {}, S('front'), a, c);

  // Only tabs that are still shared count.
  await leaveGroup(c);
  assert.equal(await where(S('front')), 'a');
  await share(c);
  await refused('read_page', {}, S('front'), a, c);

  // It closes the current one itself: not to the tab in front, as long as it has used another one.
  await show(b);
  await ok('close_tab', { tab: a }, S('front'));
  assert.equal(await fails('read_page', {}, S('front'), 'no_tab'), `Not done: this session has no current tab, but uses another one (tab ${c}), so cctether can't tell which one you mean. From now on, pass \`tab\` in every call (list_tabs shows what is in each).`);
  await show(c); // the one it uses is also the one in front
  assert.equal(await where(S('front')), 'c');
  await show(b);
  assert.deepEqual([await inPage(b, 'clicks'), await inPage(c, 'clicks')], [0, 0]);
});

test('Chrome gives a tab another id: it still counts as used', async () => {
  const [a, b, c] = [await newTab('/form?a'), await newTab('/form?b'), await newTab('/form?c')];
  // The old id is no shared tab any more; what was b is c now.
  const replace = () => sw.evaluate(`chrome.tabs.onReplaced.dispatch(${c}, ${b}), true`);
  const both = new RegExp(`uses more than one tab \\(tab ${a}, tab ${c}\\)`);
  for (const tab of [b, a]) await where(S('used'), { tab });
  for (const tab of [b, a]) await where(S('during'), { tab });
  await where(S('naming'), { tab: a });
  // While a call that names it is still looking for it, and while one without a tab is finding out.
  await hold('tabs\\.get');
  const naming = call('read_page', { tab: b }, S('naming'));
  await held();
  const nameIt = await sw.evaluate('self.held = self.trace.release, true');
  assert.ok(nameIt);
  await hold('tabs\\.get');
  const during = call('read_page', {}, S('during'));
  await held();
  await leaveGroup(b);
  await replace();
  assert.match(await fails('read_page', {}, S('naming'), 'no_tab'), both);
  await letGo();
  assert.match((await during).text, both);
  await sw.evaluate('self.held(), true');
  await naming;
  assert.match(await fails('read_page', {}, S('used'), 'no_tab'), both);
  // Twice: once before the look at the tabs, once after.
  const [d, e] = [await newTab('/form?d'), await newTab('/form?e')];
  for (const tab of [d, a]) await where(S('twice'), { tab });
  await leaveGroup(d);
  await hold('tabs\\.query');
  const twice = call('read_page', {}, S('twice'));
  await held();
  await sw.evaluate(`chrome.tabs.onReplaced.dispatch(${e}, ${d}), chrome.tabs.onReplaced.dispatch(${e + 1000}, ${e}), true`);
  await letGo();
  assert.match((await twice).text, new RegExp(`uses more than one tab \\(tab ${a}, tab ${e}\\)`));
  // A session with one tab, which a call names at that moment: it is not another one for that.
  const [f, g] = [await newTab('/form?f'), await newTab('/form?g')];
  await where(S('single'), { tab: f });
  await hold('tabs\\.get');
  const itself = call('read_page', { tab: f }, S('single'));
  await held();
  await sw.evaluate(`chrome.tabs.onReplaced.dispatch(${g}, ${f}), true`);
  assert.equal(await where(S('single')), 'g');
  assert.match(await ok('list_tabs', {}, S('single')), new RegExp(`- tab ${g}: .*\\(current\\b`));
  await letGo();
  await itself;
});

test('a call without a tab that comes while another one is choosing a tab', async () => {
  const [a, b] = [await newTab('/form?a'), await newTab('/form?b')];
  await where(S('choosing'), { tab: a });
  // It has named the other tab, and cctether is still looking at it.
  await hold('tabGroups\\.get');
  const naming = call('read_page', { tab: b }, S('choosing'));
  await held();
  assert.match(await fails('evaluate', { expression: 'clicks = 100' }, S('choosing'), 'no_tab'), new RegExp(`uses more than one tab \\(tab ${a}, tab ${b}\\)`));
  assert.equal(await where(S('another')).catch((e) => /2 tabs are shared/.test(e.message)), true, 'not a matter of other sessions');
  await letGo();
  assert.ok((await naming).ok);
  // The other way round, it means the only tab there was when it came.
  await where(S('earlier'), { tab: a });
  await hold('tabs\\.get');
  const unnamed = call('read_page', {}, S('earlier'));
  await held();
  assert.equal(await where(S('earlier'), { tab: b }), 'b');
  await letGo();
  assert.match((await unnamed).text, /\?a\n/);
  // Both mean the same tab, the one in front: nothing to refuse.
  await show(a);
  await hold('tabs\\.get');
  const same = call('read_page', { tab: a }, S('same'));
  await held();
  assert.equal(await where(S('same')), 'a');
  await letGo();
  assert.ok((await same).ok);
  // It names one that is not shared: afterwards all is as before.
  await where(S('failing'), { tab: a });
  await leaveGroup(b);
  await fails('read_page', { tab: b }, S('failing'), 'not_shared');
  await share(b);
  assert.equal(await where(S('failing')), 'a');
  // It is opening one, for a session with a tab and for one without.
  for (const [session, says] of [[S('failing'), new RegExp(`\\(tab ${a}, one that is just being opened\\)`)], [S('new'), /has no current tab, but uses another one \(one that is just being opened\)/]]) {
    await hold('tabs\\.create');
    const opening = call('open_tab', { url: `${base}/plain?new` }, session);
    await held();
    assert.match(await fails('read_page', {}, session, 'no_tab'), says);
    await letGo();
    assert.ok((await opening).ok);
  }
  assert.equal(await where(S('new')), 'new');
  // For a local file Chrome is asked first whether cctether may.
  await where(S('file'), { tab: a });
  await sw.evaluate('(self.mayRead = chrome.extension.isAllowedFileSchemeAccess, chrome.extension.isAllowedFileSchemeAccess = () => new Promise((r) => { self.answerMay = r; }), true)');
  try {
    const file = call('open_tab', { url: 'file:///nowhere.html' }, S('file'));
    await until(() => sw.evaluate('typeof self.answerMay === "function"'), 'Chrome to be asked');
    assert.match(await fails('read_page', {}, S('file'), 'no_tab'), /one that is just being opened/);
    await sw.evaluate('self.answerMay(false), true');
    assert.equal((await file).code, 'restricted_url');
  } finally {
    await sw.evaluate('chrome.extension.isAllowedFileSchemeAccess = self.mayRead, true');
  }
  assert.equal(await where(S('file')), 'a');
  // One that could not be opened leaves nothing behind.
  await where(S('unopened'), { tab: a });
  await hold('tabs\\.create');
  const opening = call('open_tab', {}, S('unopened'));
  await held();
  await setPaused(true);
  await letGo();
  assert.equal((await opening).code, 'paused');
  await setPaused(false);
  assert.equal(await where(S('unopened')), 'a');
  assert.deepEqual([await inPage(a, 'clicks'), await inPage(b, 'clicks')], [0, 0]);
});

test('over the real connection, a call says which session it comes from', async () => {
  const service = await standIn();
  try {
    const [a, b] = [await newTab('/form?a'), await newTab('/form?b')];
    const paired = await ui.evaluate(`chrome.runtime.sendMessage({ type: 'pair', code: ${js(encodePairingCode(service.url, service.key))} })`);
    assert.equal(paired.ok, true);
    const link = await service.connected;
    link.send({ t: 'welcome', server: '0.11.0' });
    let id = 0;
    const answer = async (tool, args, session) => {
      link.send({ t: 'call', id: ++id, tool, args, ...(session && { session }) });
      const r = await link.next((m) => m.t === 'result' && m.id === id);
      return r.ok ? r.data.content[0].text : r.error.message;
    };
    const [one, two] = ['5b0e6ad2-31c4-4a5e-9f0e-6d1f0c6f7a01', '5b0e6ad2-31c4-4a5e-9f0e-6d1f0c6f7a02'];
    await answer('read_page', { tab: a }, one);
    await answer('read_page', { tab: b }, two);
    assert.match(await answer('read_page', {}, one), /\?a\n/);
    assert.match(await answer('read_page', {}, two), /\?b\n/);
    assert.match(await answer('press_key', { key: 'x' }, '5b0e6ad2-31c4-4a5e-9f0e-6d1f0c6f7a03'), /^Not done: cctether doesn't know which tab you mean\./);
  } finally {
    // Half a minute after the connection has ended, cctether lets go of every tab: in the middle of
    // a later test, which calls without one. Here it does so at once.
    await shorterWaits('(ms) => (ms === 30_000 ? 0 : ms)');
    await ui.evaluate("chrome.runtime.sendMessage({ type: 'unpair' })");
    service.close();
  }
});

// ---- stopped at every moment ---------------------------------------------------------------------

/**
 * In the worker: records every chrome.* call that a tool can make, and can hold back the answer
 * to the nth one (not counting those that match `skip`), which stops the tool at that moment.
 * (With `skip` for tabs.remove also nothing after that: cctether may still look at the closed tab.)
 * `mark`: how many there were when the click on "pause" had arrived (this listener comes after
 * cctether's own); atOnce: what is held goes on in that same moment.
 */
const TRACE = `(() => {
  const t = self.trace = { calls: [], holdAt: 0 };
  const wrap = (path, names) => {
    const api = path.split('.').reduce((o, k) => o[k], chrome);
    for (const name of names) {
      const real = api[name];
      api[name] = function (...args) {
        if (/countSharedTabs/.test(new Error().stack)) return real.apply(this, args); // the number on the popup
        const what = path + '.' + name + (name === 'sendCommand' ? ' ' + args[1] + (args[2]?.type ? ' ' + args[2].type : '') : '');
        t.calls.push(what);
        const answer = real.apply(this, args);
        const over = t.skip?.test('tabs.remove') && t.calls.includes('tabs.remove');
        if (!t.holdAt || over || t.skip?.test(what) || --t.holdAt) return answer;
        t.reached = what;
        return answer.finally(() => new Promise((r) => { t.release = r; }));
      };
    }
  };
  wrap('tabs', ['get', 'query', 'create', 'update', 'remove', 'group', 'ungroup', 'reload', 'goBack', 'goForward', 'getZoom']);
  wrap('tabGroups', ['get', 'query', 'update']);
  wrap('windows', ['get', 'getLastFocused', 'create', 'update']);
  wrap('debugger', ['attach', 'detach', 'sendCommand']);
  wrap('management', ['getAll']);
  chrome.runtime.onMessage.addListener((m) => {
    if (m.type !== 'setPaused' || !m.paused) return;
    t.mark = t.calls.length;
    if (t.atOnce) t.release?.();
  });
  return true;
})()`;
const READS = /^(tabs\.(get|query|getZoom)|tabGroups\.(get|query)|windows\.(get|getLastFocused)|debugger\.detach)$/;

/**
 * Run a call again and again, each time holding it one chrome.* call later. At that moment the
 * user pauses ('pause': the call goes on in the same moment), pauses and resumes at once ('blink':
 * it goes on after both), or takes the tab out of the group ('leave'), or does that and puts it
 * straight back ('back'). From then on nothing may be sent or changed any more, and the answer must
 * be right: why it was stopped, or, if it had done its work, what it did.
 * acts: the chrome.* calls that do something to the page or the browser; allowed: further ones
 * that may still come afterwards; skip: moments not to try; looks: the tool has no effect that it
 * would have to admit; undone: a result that says that nothing was done. Returns the moments tried.
 */
async function stopEverywhere(tool, how, { args, acts, allowed = /^$/, skip = /^$/, looks = false, undone = /^$/, check = null }) {
  const moments = [];
  for (let n = 1; ; n++) {
    assert.ok(n < 100, 'the call never ends');
    const a = typeof args === 'function' ? await args() : args;
    await sw.evaluate(`Object.assign(self.trace, { calls: [], holdAt: ${n}, skip: ${skip}, reached: null, release: null, mark: null, atOnce: ${how === 'pause'} }), true`);
    const running = call(tool, a, 'session-stopped');
    let done = false;
    running.then(() => { done = true; });
    const reached = await until(async () => done || sw.evaluate('self.trace.release && self.trace.reached'), 'the moment', 20_000);
    if (reached === true) { // it ended before its nth call: every moment was tried
      const r = await running;
      await sw.evaluate('self.trace.holdAt = 0, true');
      assert.ok(r.ok, r.text);
      await check?.(r);
      return moments;
    }
    moments.push(reached);
    let user;
    if (how === 'leave' || how === 'back') {
      user = how === 'leave' ? leaveGroup(a.tab) : outAndBack(a.tab);
      await user;
      await sleep(20); // for the events to arrive in the worker
      await sw.evaluate('self.trace.mark = self.trace.calls.length, true');
    } else {
      user = setPaused(true);
      await until(() => sw.evaluate('self.trace.mark !== null'), 'the pause');
      if (how === 'blink') {
        user = Promise.all([user, setPaused(false)]);
        await Promise.race([user, sleep(30)]); // (with an attach held, the pause isn't over yet)
      }
    }
    await sw.evaluate('self.trace.release(), true');
    const r = await running;
    await user;
    await sleep(10); // for anything left running that the call didn't wait for
    const { calls, mark } = await sw.evaluate('({ calls: self.trace.calls, mark: self.trace.mark })');
    const where = `${tool}, held at ${n}: ${reached}`;
    assert.deepEqual(calls.slice(mark).filter((c) => !READS.test(c) && !allowed.test(c)), [], `${where}: sent afterwards`);
    const acted = calls.slice(0, mark).some((c) => acts.test(c));
    if (r.ok) assert.equal(acted, !undone.test(r.text), `${where}: says: ${r.text}`);
    else {
      if (how === 'leave' || how === 'back') {
        assert.equal(r.code, 'not_shared', `${where}: ${r.text}`);
        assert.match(r.text, how === 'back' ? /It is shared again now\./ : /[Aa]sk the user to share it|left the cctether group/, where);
      } else {
        assert.equal(r.code, 'paused', `${where}: ${r.text}`);
        // (Not kept waiting by what is held, a call can end between the pause and the resuming.)
        assert.match(r.text, how === 'blink' ? /The user has resumed it since\.$|ask the user to resume it/ : /ask the user to resume it/, where);
      }
      if (acted && !looks) assert.match(r.text, /may already have taken effect|did not load|but then|had been sent as key presses|is (most likely )?gone[.:]|The drag stopped after/, `${where}: admits it may have worked`);
    }
    await check?.(r);
    if (how === 'pause') assert.deepEqual(await setPaused(false), { ok: true });
    if (how === 'leave' || how === 'back') assert.equal(await attached(a.tab), false, `${where}: lets go of the tab`);
    if (how === 'leave') await share(a.tab);
  }
}

test('a click stopped at any moment: nothing more reaches the page, also when the user resumes at once', async () => {
  const tab = await newTab('/form', { active: true });
  const opts = { args: { tab, selector: '#go' }, acts: /Input\.dispatchMouseEvent mouse(Pressed|Released)/ };
  const moments = await stopEverywhere('click', 'blink', opts);
  for (const m of [/^debugger\.attach$/, /Runtime\.enable/, /callFunctionOn/, /mousePressed/, /mouseReleased/]) assert.ok(moments.some((x) => m.test(x)), `${m} in ${moments.join(', ')}`);
  await stopEverywhere('click', 'pause', { ...opts, skip: /^(?!debugger.*(IsolatedWorld|callFunctionOn|Input))/ });
  // (Attaching is all it may still do: it finds out then, and lets go again.)
  await stopEverywhere('click', 'leave', { ...opts, skip: /\.enable|getFrameTree|Emulation/, allowed: /^debugger\.attach$/ });
  await newTab(); // keeps the group
  await stopEverywhere('click', 'back', { ...opts, skip: /\.enable|getFrameTree|Emulation/, allowed: /^debugger\.attach$|\.enable$|getFrameTree|setFocusEmulation/ });
});

test('the other tools for the mouse stopped at any moment, and a click with the mouse on another control already', async () => {
  const tab = await newTab('/mouse'); // in the background: with a screencast
  await newTab(); // keeps the group
  // (Attaching: tried with the click above. Stopping the screencast: the call has ended by then.)
  const skip = /^(?!debugger.*(callFunctionOn|Input|startScreencast))/;
  const acts = /Input\.dispatchMouseEvent mouse(Pressed|Released|Wheel)/;
  const reset = (a) => async () => { await inPage(tab, "scrollTo(0, 0); list.hidden = true; box.textContent = 'Basic'; box.ariaExpanded = 'false'; 1"); return { tab, ...a }; };
  for (const how of ['pause', 'back']) {
    // The mouse leaves first, to see whether that control is still there then.
    const click = await stopEverywhere('click', how, { skip, acts, args: reset({ selector: '#under' }) });
    assert.ok(click.filter((m) => /mouseMoved/.test(m)).length >= 2, click.join(', '));
    for (const m of [/startScreencast/, /mousePressed/, /mouseReleased/]) assert.ok(click.some((x) => m.test(x)), `${m} in ${click.join(', ')}`);
    assert.ok((await stopEverywhere('scroll', how, { skip, acts, args: reset({ amount: 300 }) })).some((m) => /mouseWheel/.test(m)));
    await stopEverywhere('scroll', how, { skip, acts: /callFunctionOn/, looks: true, args: reset({ selector: '#end' }) });
    await stopEverywhere('hover', how, { skip, acts: /mouseMoved/, looks: true, args: reset({ selector: '#box' }) });
    const select = await stopEverywhere('select_option', how, { skip, acts, args: reset({ selector: '#box', value: 'Pro' }) });
    assert.equal(select.filter((m) => /mousePressed/.test(m)).length, 2, select.join(', '));
  }
});

test('taking a tab out of the group stops what runs on it, also if it is back at once; moving the group does not', async () => {
  const [tab, other] = [await newTab('/form'), await newTab('/form?other')];
  const waiting = async (tool, args, command) => {
    await sw.evaluate('self.trace.calls = [], true');
    const running = call(tool, { tab, ...args }, S(7));
    await until(() => sw.evaluate(`self.trace.calls.some((c) => ${command}.test(c))`), `${tool} to wait`);
    await sleep(100);
    return { running };
  };
  /** The tab is out and back at once while that waits. (A slow computer may answer before it is back: then once more.) */
  const interrupted = async (start, ...what) => {
    for (let i = 1; ; i++) {
      await load(tab, start);
      const { running } = await waiting(...what);
      await outAndBack(tab);
      const r = await running;
      assert.equal(r.code, 'not_shared', r.text);
      if (i === 3 || !/ask the user to share it\.$/.test(r.text)) return r;
    }
  };
  // While it waits for the page, and while a page loads without the debugger.
  let running;
  let r = await interrupted(`${base}/form`, 'wait_for', { text: 'never there', timeout_ms: 20_000 }, /callFunctionOn/);
  assert.match(r.text, /^The user took tab \d+ out of the cctether group while this call was running, which stopped it\. It is shared again now\.$/);
  r = await interrupted('chrome://version/', 'navigate', { url: `${base}/never` }, /^tabs\.update$/);
  assert.match(r.text, /What was running may already have taken effect\. It is shared again now\.$/);
  // Taken out, and it stays out. Also through a group of the user's own, which is no way back.
  const { groupId: ours } = await ui.evaluate(`chrome.tabs.get(${tab})`);
  for (const [what, back] of [['leaves', null], ['goes by another group', ours]]) {
    await load(tab, 'chrome://version/');
    ({ running } = await waiting('navigate', { url: `${base}/never` }, /^tabs\.update$/));
    const t0 = Date.now();
    if (back === null) await leaveGroup(tab);
    else {
      await ui.evaluate(`(async () => {
        await chrome.tabs.group({ tabIds: [${tab}], groupId: self.theirs });
        await chrome.tabs.group({ tabIds: [${tab}], groupId: ${back} });
      })()`);
    }
    r = await running;
    assert.equal(r.code, 'not_shared', `${what}: ${r.text}`);
    assert.ok(Date.now() - t0 < 5000, `${what}: it took ${Date.now() - t0} ms to notice`);
    assert.match(r.text, back === null ? /To use the tab again, ask the user to share it\.$/ : /(It is shared again now|To use the tab again, ask the user to share it)\.$/); // (as it is at that moment)
    if (back !== null) break;
    await share(tab);
    // (Known to the worker: the events of these come before the next ones.)
    await ui.evaluate(`(async () => {
      const t = await chrome.tabs.create({ url: 'about:blank', active: false });
      self.theirs = await chrome.tabs.group({ tabIds: [t.id] });
      await chrome.tabs.group({ tabIds: [${tab}], groupId: self.theirs });
      await chrome.tabs.group({ tabIds: [${tab}], groupId: ${ours} });
    })()`);
  }

  // Gone before the call has begun to wait: right when the browser was told to load the page.
  await load(tab, 'chrome://version/');
  await hold('tabs\\.update');
  running = call('navigate', { tab, url: `${base}/never` }, S(7));
  await held();
  await leaveGroup(tab);
  await sleep(50);
  const t1 = Date.now();
  await letGo();
  assert.equal((await running).code, 'not_shared');
  assert.ok(Date.now() - t1 < 5000, `it took ${Date.now() - t1} ms to notice`);
  await share(tab);

  // A look that began when the tab was out, and comes back late, says nothing about the session
  // that a call has begun since the tab is shared again.
  await load(tab, `${base}/form`);
  await ok('find', { tab, selector: '#go' }, S(7));
  await hold('tabs\\.get');
  await leaveGroup(tab);
  await held();
  await share(tab);
  await until(() => sw.evaluate(`!self.cctether.existingSession(${tab})`), 'the first session to end');
  await ok('find', { tab, selector: '#go' }, S(7));
  await letGo();
  await sleep(50);
  assert.ok(await sw.evaluate(`!!self.cctether.existingSession(${tab})`), 'the new session goes on');

  // The user moves the whole group to another window: Chrome takes every tab out and puts it back,
  // but nobody took anything away.
  await load(tab, `${base}/form`);
  ({ running } = await waiting('wait_for', { text: 'here it is', timeout_ms: 20_000 }, /callFunctionOn/));
  const { groupId, windowId } = await ui.evaluate(`chrome.tabs.get(${tab})`);
  const moved = await ui.evaluate(`(async () => {
    const w = await chrome.windows.create({ url: 'about:blank' });
    self.regrouped = 0;
    chrome.tabs.onUpdated.addListener((id, info) => { if (id === ${tab} && 'groupId' in info) self.regrouped++; });
    await chrome.tabGroups.move(${groupId}, { windowId: w.id, index: -1 });
    return w.id;
  })()`);
  assert.notEqual(moved, windowId);
  await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.windowId === ${moved} && t.groupId !== -1)`), 'the group to arrive');
  assert.equal(await ui.evaluate('self.regrouped'), 2, 'out of the group and in again');
  await sleep(100);
  await inPage(tab, "document.body.append('here it is'), 1");
  r = await running;
  assert.ok(r.ok, r.text);
  assert.ok((await call('find', { tab: other, selector: '#go' }, S(7))).ok);
});

test('typing stopped at any moment, into each thing that takes it in its own way', async () => {
  const skip = /^(?!debugger.*(callFunctionOn|Input|Screencast))/; // attaching: tried with the click above
  const keys = /Input\.(dispatchKeyEvent|insertText)/;
  let tab;
  /** The same page anew for every try (loading it takes longer than putting it back). */
  const args = (reset, a) => async () => { await inPage(tab, `${reset}; document.activeElement.blur(); 1`); return { tab, ...a }; };

  tab = await newTab('/typing', { active: true });
  const field = await stopEverywhere('type', 'blink', { skip, acts: keys, args: args('a.value = "old"', { selector: '#a', text: 'new', clear: true, submit: true }) });
  assert.equal(field.filter((m) => /rawKeyDown|keyDown/.test(m)).length, 2, 'Backspace and Enter');
  assert.ok(field.includes('debugger.sendCommand Input.insertText'));
  await stopEverywhere('type', 'leave', { skip, acts: keys, args: args('a.value = "old"', { selector: '#a', text: 'new', clear: true }) });
  await stopEverywhere('type', 'pause', { skip, acts: keys, args: args('rich.textContent = "old text"', { selector: '#rich', text: 'new', clear: true }) });
  await stopEverywhere('type', 'blink', { skip, acts: /callFunctionOn/, args: args('day.value = "2026-01-01"', { selector: '#day', text: '2026-02-02', clear: true }) });

  // A code editor in a tab in the background, reached by a click: cleared by keys, filled by a paste.
  // (What it would only draw with the next frame is put there at once: frames are rare in the background.)
  tab = await newTab('/code-editor.html?ec');
  const code = await stopEverywhere('type', 'blink', { skip, acts: /Input|callFunctionOn/, args: args('doc = "old"; document.querySelector(".view-lines").innerHTML = "<div class=view-line>old</div>"', { selector: '#ed', text: 'a {\n  b\n}', clear: true }) });
  for (const m of [/mousePressed/, /startScreencast/, /rawKeyDown/]) assert.ok(code.some((x) => m.test(x)), `${m} in ${code.join(', ')}`);

  // A terminal: what it says was sent is what arrived, also when it stopped in the middle.
  tab = await newTab('/terminal.html', { active: true });
  const text = 'ls\nabc';
  await stopEverywhere('type', 'blink', {
    skip, acts: /Input\.dispatchKeyEvent/, args: args('got = ""', { selector: '#t', text }),
    check: async (r) => {
      const said = r.ok ? text.length : Number(r.text.match(/(\d) of 6 characters had been sent as key presses/)?.[1] ?? 0);
      assert.equal((await inPage(tab, 'got')).length, said, r.text);
    },
  });
  await stopEverywhere('press_key', 'blink', { skip, acts: /Input\.dispatchKeyEvent/, args: args('got = ""; ta.focus()', { key: 'x', repeat: 2 }) });
});

test('a call that changes the tab without the debugger, stopped at any moment', async () => {
  // Loading a page from one that extensions can't control.
  const restricted = `chrome-extension://${EXT_ID}/icons/icon-16.png`;
  const from = await newTab(restricted);
  const args = async () => {
    if ((await tabUrl(from)) !== restricted) await load(from, restricted);
    return { tab: from, url: `${base}/plain?from-restricted` };
  };
  const acts = /^tabs\.update$/;
  assert.ok((await stopEverywhere('navigate', 'blink', { args, acts })).includes('tabs.update'));
  assert.ok((await stopEverywhere('navigate', 'leave', { args, acts })).includes('tabs.update'));
  const keeper = await newTab(); // of the group
  assert.ok((await stopEverywhere('navigate', 'back', { args, acts })).includes('tabs.update'));
  await closeTabs(keeper);

  // Opening one: it stays as it is at that moment, and the answer says what it shows and whether it
  // is in the group. First with a group there already, then with none, which is made first.
  const skip = /sendCommand/; // attaching: tried with the click above
  const known = new Set(await ui.evaluate('chrome.tabs.query({}).then((ts) => ts.map((t) => t.id))'));
  const added = () => ui.evaluate(`(async () => {
    const shared = (await chrome.tabGroups.query({ title: 'cctether' })).map((g) => g.id);
    return (await chrome.tabs.query({})).filter((t) => !${js([...known])}.includes(t.id))
      .map((t) => ({ id: t.id, url: t.pendingUrl || t.url, shared: shared.includes(t.groupId) }));
  })()`);
  for (const group of [true, false]) {
    if (!group) await leaveGroup(from);
    const opened = await stopEverywhere('open_tab', 'blink', {
      args: { url: `${base}/plain?opened`, active: true }, acts, skip,
      check: async (r) => {
        const left = await added();
        if (/^Not done|^The user paused/.test(r.text)) assert.deepEqual(left, [], r.text);
        else {
          assert.equal(left.length, 1, r.text);
          assert.match(r.text, new RegExp(`Opened tab ${left[0].id}\\b`));
          assert.equal(left[0].url, /loaded nothing in it/.test(r.text) ? 'about:blank' : `${base}/plain?opened`, r.text);
          assert.equal(left[0].shared, !/not shared with cctether/.test(r.text), r.text);
        }
        await closeTabs(...left.map((t) => t.id));
      },
    });
    for (const m of ['tabs.create', 'tabs.group', 'windows.update', 'tabs.update', 'debugger.attach']) assert.ok(opened.includes(m), `${m} in ${opened.join(', ')}`);
    assert.equal(opened.includes('tabGroups.update'), !group);
  }
  await share(from);

  // Muting and closing.
  let tab = from;
  const fresh = async () => {
    await closeTabs(tab);
    tab = await newTab();
    return { tab };
  };
  await newTab(); // keeps the group
  for (const how of ['pause', 'back']) {
    assert.ok((await stopEverywhere('mute_tab', how, { args: fresh, acts })).includes('tabs.update'), how);
  }
  const closing = { args: fresh, acts: /^tabs\.remove$/, allowed: /^debugger\.attach$|sendCommand (?!Input)/ };
  assert.ok((await stopEverywhere('close_tab', 'blink', { ...closing, skip })).includes('tabs.remove'));
  // (Once the tab is closed, nobody can take it any more.)
  assert.ok((await stopEverywhere('close_tab', 'back', { ...closing, skip: /sendCommand|^tabs\.remove$/ })).includes('debugger.attach'));
  // A new tab that the user takes and puts back while cctether attaches to it: nothing is loaded in it.
  await hold('debugger\\.attach');
  const opening = call('open_tab', { url: `${base}/plain?taken` }, S(7));
  await held();
  const { id } = (await ui.evaluate('chrome.tabs.query({})')).findLast((t) => (t.pendingUrl || t.url) === 'about:blank');
  await outAndBack(id);
  await sleep(20);
  await letGo();
  const r = await opening;
  assert.equal(r.code, 'not_shared', r.text);
  assert.match(r.text, new RegExp(`^Opened tab ${id} but did not load .*/plain\\?taken: it left the cctether group\\. cctether loaded nothing in it\\.$`));
  assert.equal(await tabUrl(id), 'about:blank');
});

test('a screenshot that would bring the tab to the front, stopped at any moment', async (t) => {
  // As if Chrome painted nothing for a tab in the background: the picture comes once it is in front.
  await sw.evaluate(`self.realSend = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = (t, method, ...a) => (method === 'Page.captureScreenshot' && !self.trace.calls.includes('tabs.update')
      ? (async () => {
        const { calls } = self.trace; // (of this call: one that was stopped must not go on in the next)
        const picture = self.realSend(t, method, ...a); // (noted when it is asked for, not once it comes)
        picture.catch(() => {});
        self.waiting = true;
        while (!calls.includes('tabs.update') && chrome.debugger.sendCommand !== self.realSend) await new Promise((r) => { setTimeout(r, 10); });
        return picture;
      })() : self.realSend(t, method, ...a)); true`);
  t.after(() => sw.evaluate('chrome.debugger.sendCommand = self.realSend, true')); // or the tests after it fail too
  const tab = await newTab('/form');
  // While it is still waiting for the first image.
  await shorterWaits((ms) => (ms === 8000 ? 300 : ms));
  await sw.evaluate('self.trace.calls = [], true');
  const running = call('screenshot', { tab }, S(15));
  await until(() => sw.evaluate('self.waiting'), 'the first image to be asked for');
  await setPaused(true);
  assert.equal((await running).code, 'paused');
  assert.ok(!(await sw.evaluate('self.trace.calls')).includes('tabs.update'), 'not brought to the front');
  await setPaused(false);
  // And afterwards.
  await shorterWaits((ms) => (ms === 8000 ? 50 : ms));
  const other = await newTab('/form?other');
  const args = async () => { // in the background each time
    await ui.evaluate(`chrome.tabs.update(${other}, { active: true }).then(() => 1)`);
    return { tab };
  };
  const moments = await stopEverywhere('screenshot', 'blink', { args, acts: /^tabs\.update$/, skip: /^debugger/, looks: true });
  assert.ok(moments.includes('tabs.update'), moments.join(', '));
});

test('while it is being checked whether a tab is still shared, nothing is sent to it; the check of one tab does not wait for another', async () => {
  const [a, b] = [await newTab('/form?a'), await newTab('/form?b', { active: true })];
  await ok('find', { tab: a, selector: '#go' }, S(15));
  await hold('.*mouseMoved');
  const click = call('click', { tab: b, selector: '#go' }, S(15));
  await held();
  // The user renames the group. Looking the two tabs up takes long.
  await sw.evaluate(`(() => {
    const real = chrome.tabs.get;
    self.gates = {};
    chrome.tabs.get = async (id) => {
      const t = await real(id);
      if (!self.gates[id]) await new Promise((r) => { self.gates[id] = r; });
      return t;
    };
    self.realGet = real;
  })()`);
  await ui.evaluate(`chrome.tabs.get(${a}).then((t) => chrome.tabGroups.update(t.groupId, { title: 'mine' }))`);
  await until(() => sw.evaluate(`!!self.gates[${a}] && !!self.gates[${b}]`), 'both checks to be under way');
  await letGo();
  await sleep(100);
  assert.deepEqual((await sw.evaluate('self.trace.calls')).filter((c) => /mousePressed/.test(c)), []);
  await sw.evaluate(`self.gates[${b}](), true`);
  const r = await click;
  assert.equal(r.code, 'not_shared', r.text);
  assert.equal(await inPage(b, 'clicks'), 0);
  assert.deepEqual([await attached(a), await attached(b)], [true, false]);
  await sw.evaluate(`self.gates[${a}](), chrome.tabs.get = self.realGet, true`);
  await until(async () => !(await attached(a)), 'cctether to let go of the other tab');
});

test('an old call does nothing in the session of a new one, and a pause also stops waits at once', async () => {
  const tab = await newTab('/form', { active: true });
  // Held right after Chrome was told to press the button; paused, resumed, and used by another call.
  await hold('.*mousePressed');
  const old = call('click', { tab, selector: '#go' }, 'session-old-one');
  await held();
  await Promise.all([setPaused(true), setPaused(false)]);
  assert.match(await ok('evaluate', { tab, expression: '6 * 7' }, 'session-new-one'), /42/);
  await sw.evaluate('self.trace.calls = [], self.trace.release(), true');
  const r = await old;
  assert.equal(r.code, 'paused', r.text);
  assert.match(r.text, /^The user paused cctether while this call was running, which stopped it\. What was running may already have taken effect\. The user has resumed it since\.$/);
  assert.deepEqual((await sw.evaluate('self.trace.calls')).filter((c) => /sendCommand/.test(c)), [], 'the old call sends nothing in the new session');
  assert.ok(await attached(tab), 'and leaves that session alone');

  // What waits ends with the pause, or when the tab is taken away, not at its own time limit.
  const waits = [
    ['wait_for', { tab, text: 'never there', timeout_ms: 20_000 }, 'Runtime.callFunctionOn'],
    ['evaluate', { tab, expression: 'new Promise(() => {})', timeout_ms: 20_000 }, 'Runtime.evaluate'],
    ['navigate', { tab, url: `${base}/never` }, 'Page.navigate'],
    ['navigate', { tab, url: `${base}/loading` }, 'Page.navigate'],
  ];
  for (const [tool, args, command] of waits) {
    for (const how of ['pause', 'leave']) {
      await sw.evaluate('self.trace.calls = [], true');
      const running = call(tool, args, 'session-new-one');
      await until(() => sw.evaluate(`self.trace.calls.includes('debugger.sendCommand ${command}')`), command);
      await sleep(50); // now it only waits
      const t0 = Date.now();
      await (how === 'pause' ? setPaused(true) : leaveGroup(tab));
      const { code, text } = await running;
      assert.ok(Date.now() - t0 < 5000, `${tool}, ${how}: ended after ${Date.now() - t0} ms`); // (else it takes 10 s at least)
      assert.equal(code, how === 'pause' ? 'paused' : 'not_shared', text);
      assert.match(text, how === 'pause' ? /^The user paused cctether while this call was running/ : new RegExp(`^The user took tab ${tab} out of the cctether group`));
      assert.equal(/may already have taken effect/.test(text), tool !== 'wait_for', `only looking has no effect: ${text}`);
      await (how === 'pause' ? setPaused(false) : share(tab));
      if (tool === 'navigate') await load(tab, `${base}/form`);
    }
  }
  // A click that is done, and waits for the page it led to: what it did, and why it knows no more.
  await inPage(tab, `go.onclick = () => { location = '/loading'; }, 1`);
  const click = call('click', { tab, selector: '#go' }, 'session-new-one');
  await until(async () => /loading/.test(await tabUrl(tab)), 'the click to lead somewhere');
  await sleep(100);
  const t1 = Date.now();
  await setPaused(true);
  assert.match((await click).text, /^Clicked button "Go" at \(\d+, \d+\)\. What the page did next is not known: cctether no longer has the tab \(the user paused cctether\)\.$/);
  assert.ok(Date.now() - t1 < 5000);
  await setPaused(false);
  // The lists of tabs and extensions: what Chrome only told after the pause is not handed over.
  for (const [tool, what] of [['list_tabs', 'tabs\\.query'], ['list_extensions', 'management\\.getAll']]) {
    await hold(what);
    const listing = call(tool, {}, 'session-new-one');
    await held();
    await setPaused(true);
    await setPaused(false);
    await letGo();
    const { code, text } = await listing;
    assert.equal(code, 'paused', text);
    assert.doesNotMatch(text, /127\.0\.0\.1|installed/);
  }
  // Opening a tab, too: it waits without the debugger's help.
  const opening = call('open_tab', { url: `${base}/never` }, 'session-new-one');
  await until(() => ui.evaluate(`chrome.tabs.query({}).then((ts) => ts.some((t) => t.pendingUrl === ${js(`${base}/never`)}))`), 'the page to be asked for');
  const t0 = Date.now();
  await setPaused(true);
  const o = await opening;
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(o.code, 'paused');
  assert.match(o.text, /^Opened tab \d+ and began to load .*\/never in it, but then the user paused cctether\./);
  await setPaused(false);
  // Taken out of the group and put back (before cctether has looked).
  const again = call('open_tab', { url: `${base}/never` }, 'session-new-one');
  const opened = await until(() => ui.evaluate(`chrome.tabs.query({}).then((ts) => ts.find((t) => t.pendingUrl === ${js(`${base}/never`)} && t.id !== ${Number(o.text.match(/\d+/)[0])})?.id)`), 'the page to be asked for');
  await sw.evaluate(`self.realGet = chrome.tabs.get;
    self.back = new Promise((r) => { self.isBack = r; });
    chrome.tabs.get = async (id) => { if (!self.cctether.existingSession(id)) await self.back; return self.realGet(id); }; true`);
  await leaveGroup(opened);
  await share(opened);
  await sw.evaluate('self.isBack(), chrome.tabs.get = self.realGet, true');
  const taken = await again;
  assert.equal(taken.code, 'not_shared', taken.text);
  assert.match(taken.text, /^Opened tab \d+ and began to load \S+\/never in it, but then the user took it out of the cctether group\. It is shared again now\.$/);
});

// ---- dialogs -------------------------------------------------------------------------------------

test('closing a tab with unsaved input: the page asks, and only an answer to that closes it', async () => {
  const tab = await newTab('/unsaved?draft');
  await ok('type', { tab, selector: '#a', text: 'draft' }, S(7));
  const page = await pageOf(tab);
  await page.send('Page.enable');
  const there = () => ui.evaluate(`chrome.tabs.get(${tab}).then(() => true, () => false)`);
  const ask = async () => {
    const t0 = Date.now();
    const text = await fails('close_tab', { tab }, S(7), 'dialog_open');
    assert.ok(Date.now() - t0 < 1000, `answered after ${Date.now() - t0} ms`);
    assert.match(text, new RegExp(`^Tab ${tab} is not closed yet: the page asks "Leave site\\?".* accept: true closes the tab, and what was entered is lost; accept: false keeps the tab open\\.`));
  };
  await ask();
  // Closing it once more would close it without an answer.
  assert.match(await fails('close_tab', { tab }, S(7), 'dialog_open'), /^A "Leave site\?" \(beforeunload\) dialog is open in tab/);
  assert.match(await fails('close_tab', { tab }, S(8), 'dialog_open'), /dialog is open in tab/);
  assert.ok(await there());
  // "Cancel": it stays, with what was entered, and is still the session's tab.
  assert.match(await ok('handle_dialog', { accept: false }, S(7)), /^Dismissed the beforeunload dialog\.$/);
  assert.match(await ok('evaluate', { expression: 'a.value' }, S(7)), /"draft"/);
  // The user cancels it in Chrome: then the next close asks again.
  await ask();
  await page.send('Page.handleJavaScriptDialog', { accept: false });
  await until(() => sw.evaluate(`!self.cctether.existingSession(${tab}).dialog`), 'the dialog to go');
  await ask();
  // "Leave": the tab is gone, and the session that closed it has no current tab.
  assert.equal(await ok('handle_dialog', { tab, accept: true }, S(8)), 'Accepted the beforeunload dialog. The tab was closed.');
  assert.equal(await there(), false);
  assert.match(await ok('list_tabs', {}, S(7)), /^No tabs are shared/);
  const other = await newTab('/form?other');
  assert.match(await ok('list_tabs', {}, S(7)), /you have no current tab yet/);
  assert.match(await ok('list_tabs', {}, S(8)), new RegExp(`your current tab \\(tab ${tab}\\) was closed`));

  // Called off; the user closes the tab later: the session is told so.
  const later = await newTab('/unsaved?later');
  await ok('type', { tab: later, selector: '#a', text: 'draft' }, S(7));
  await fails('close_tab', { tab: later }, S(7), 'dialog_open');
  await ok('handle_dialog', { accept: false }, S(7));
  await ok('evaluate', { expression: 'a.value = ""' }, S(7));
  await closeTabs(later);
  assert.match(await fails('find', { selector: 'p' }, S(7), 'no_tab'), new RegExp(`^Not done: your current tab \\(tab ${later}\\) was closed\\.`));
});

/** As if the user held a tab with the mouse: Chrome refuses `name` the first `times` times, and says so in self.refused. */
const holdTabs = (name, times) => sw.evaluate(`(() => {
  const [area, method] = ${js(name)}.split('.');
  const usual = chrome[area][method];
  self.refused = 0;
  self.letGoOfTabs = () => { chrome[area][method] = usual; };
  chrome[area][method] = (...a) => (self.refused < ${times} ? (self.refused++, Promise.reject(new Error('Tabs cannot be edited right now (user may be dragging a tab).'))) : usual.apply(chrome[area], a));
  return true;
})()`);
const tabsLetGo = () => sw.evaluate('self.letGoOfTabs?.(), self.letGoOfTabs = null, self.refused');

test('open_tab and close_tab wait while the user holds a tab with the mouse', async () => {
  // Without a group (each opens the first tab), and with one.
  for (const [name, first] of [['tabs.create', true], ['tabs.group', true], ['tabGroups.update', true], ['tabs.create', false], ['tabs.group', false]]) {
    if (!first) await newTab('/plain?there');
    await holdTabs(name, 3);
    const text = await ok('open_tab', { url: `${base}/form?opened` }, S(7));
    assert.equal(await tabsLetGo(), 3, name);
    const tab = Number(/^Opened tab (\d+)/.exec(text)[1]);
    assert.deepEqual(await ui.evaluate(`chrome.tabs.get(${tab}).then((t) => chrome.tabGroups.get(t.groupId)).then((g) => g.title)`), 'cctether', name);
    assert.equal(await ui.evaluate('chrome.tabs.query({}).then((ts) => ts.filter((t) => /blank/.test(t.pendingUrl || t.url)).length)'), 0, name);
    await holdTabs('tabs.remove', 3);
    await ok('close_tab', { tab }, S(7));
    assert.equal(await tabsLetGo(), 3);
    assert.equal(await tabUrl(tab), null);
    await closeTabs(...await ui.evaluate(`chrome.tabs.query({}).then((ts) => ts.filter((t) => t.url.includes('?there')).map((t) => t.id))`));
  }
});

test('close_tab after such a wait: the page still asks, once, and a second close does not skip that', async () => {
  const tab = await newTab('/unsaved?held');
  await ok('type', { tab, selector: '#a', text: 'draft' }, S(7));
  const page = await pageOf(tab);
  await page.send('Page.enable');
  await holdTabs('tabs.remove', 5);
  const closing = fails('close_tab', { tab }, S(7), 'dialog_open');
  await until(() => sw.evaluate('self.refused > 1'), 'Chrome to refuse');
  assert.match(await fails('close_tab', { tab }, S(8), 'busy'), /another close_tab for tab \d+ is still under way/);
  assert.match(await closing, /the page asks "Leave site\?"/);
  assert.equal(await tabsLetGo(), 5);
  assert.match(await fails('close_tab', { tab }, S(8), 'dialog_open'), /^A "Leave site\?"/);
  // The user cancels it: the next one asks again, and does not wait for this one.
  await page.send('Page.handleJavaScriptDialog', { accept: false });
  await until(() => sw.evaluate(`!self.cctether.existingSession(${tab}).dialog`), 'the dialog to go');
  await fails('close_tab', { tab }, S(7), 'dialog_open');
  assert.equal(await ok('handle_dialog', { tab, accept: true }, S(7)), 'Accepted the beforeunload dialog. The tab was closed.');
  await page.detach().catch(() => {});
});

test('closing a tab cctether is not attached to: it attaches first, and never closes over a question', async () => {
  // Typed in by the user.
  const tab = await newTab('/unsaved?by-hand');
  const page = await pageOf(tab);
  await page.evaluate('a.focus()');
  await page.send('Input.insertText', { text: 'by hand' });
  assert.equal(await attached(tab), true, 'by the test');
  await page.detach();
  assert.equal(await attached(tab), false);
  await fails('close_tab', { tab }, S(7), 'dialog_open');
  await ok('handle_dialog', { tab, accept: false }, S(7));

  // It can't attach: it closes the tab anyway, but can't see why that takes so long. Whatever the
  // page may be asking then isn't skipped by closing it once more.
  await setPaused(true); // lets go of the tab
  await setPaused(false);
  const user = await pageOf(tab);
  await user.send('Page.enable');
  await shorterWaits((ms) => ([1000, 2000, 3000].includes(ms) ? 300 : ms));
  await sw.evaluate(`self.realAttach = chrome.debugger.attach;
    chrome.debugger.attach = async () => { throw new Error('Cannot attach to this target.'); }; true`);
  const text = await fails('close_tab', { tab }, S(7), 'timeout');
  assert.match(text, new RegExp(`^Asked Chrome to close tab ${tab}, but it is still open after 3 s\\. The page may be asking the user whether to leave`));
  assert.match(await fails('close_tab', { tab }, S(7), 'busy'), new RegExp(`^Not done: Chrome was asked to close tab ${tab} before, and it is still open`));
  await sw.evaluate('chrome.debugger.attach = self.realAttach, true');
  const again = await call('close_tab', { tab }, S(7)); // whether Chrome tells of the dialog now or not
  await shorterWaits(null);
  assert.ok(!again.ok && ['busy', 'dialog_open'].includes(again.code), again.text);
  assert.equal(await tabUrl(tab), `${base}/unsaved?by-hand`);
  // The user answers "Cancel". Once the page works again, it isn't asking any more.
  await user.send('Page.handleJavaScriptDialog', { accept: false });
  await fails('close_tab', { tab }, S(7), 'dialog_open');
  assert.match(await ok('handle_dialog', { tab, accept: true }, S(7)), /The tab was closed\.$/);
});

test('close_tab, paused on its way to the tab, does nothing in the session of a newer call', async () => {
  const tab = await newTab('/unsaved?borrowed');
  await ok('type', { tab, selector: '#a', text: 'draft' }, S(7));
  const page = await pageOf(tab);
  await page.send('Page.enable');
  await fails('close_tab', { tab }, S(7), 'dialog_open');
  // The question is answered where cctether doesn't see it.
  await setPaused(true);
  await page.send('Page.handleJavaScriptDialog', { accept: false });
  await setPaused(false);
  await hold('tabs\\.get');
  const closing = call('close_tab', { tab }, S(7));
  await held();
  await setPaused(true);
  await setPaused(false);
  await ok('find', { tab, selector: '#a' }, S(8));
  await sw.evaluate('self.trace.calls = [], true');
  await letGo();
  assert.equal((await closing).code, 'paused');
  assert.deepEqual((await sw.evaluate('self.trace.calls')).filter((c) => /Runtime\.evaluate|tabs\.remove/.test(c)), []);
  await page.detach();
});

test('a tab is not closed unless the next instance of the worker would know of it', async () => {
  const tab = await newTab('/unsaved?no-storage');
  await sw.evaluate(`self.realSet = chrome.storage.session.set;
    chrome.storage.session.set = (o, ...a) => ('closingTabs' in o && o.closingTabs.length ? Promise.reject(new Error('Out of space.')) : self.realSet.call(chrome.storage.session, o, ...a)); true`);
  assert.match(await fails('close_tab', { tab }, S(7), 'internal'), /^Not done: Chrome's storage failed \(Out of space\.\), and without it a second close could skip a question of the page/);
  assert.equal(await tabUrl(tab), `${base}/unsaved?no-storage`);
  await sw.evaluate('chrome.storage.session.set = self.realSet, true');
  await ok('close_tab', { tab }, S(7));
  assert.equal(await tabUrl(tab), null);
});

test('handle_dialog answers the dialog it read, and no other', async () => {
  const tab = await newTab('/form?dialogs');
  const page = await pageOf(tab);
  await page.send('Page.enable');
  const open = () => sw.evaluate(`self.cctether.existingSession(${tab})?.dialog?.message ?? null`);
  await ok('evaluate', { tab, expression: 'setTimeout(() => { window.one = confirm("one"); window.two = confirm("two"); }), 1' }, S(9));
  await until(async () => (await open()) === 'one', 'the first dialog');

  // While the call is on its way, the user answers it in Chrome, and the page asks the next thing.
  const session = `self.cctether.existingSession(${tab})`;
  const answer = async (args) => {
    // Between reading the dialog and answering it, the call waits for a check of the tab's group.
    const watched = await sw.evaluate(`${session}.scopeCheck = new Promise((r) => { self.checked = r; }).then(() => { ${session}.scopeCheck = null; }), ${session}.listeners.size`);
    const answering = call('handle_dialog', { tab, ...args }, S(9));
    await until(() => sw.evaluate(`${session}.listeners.size > ${watched}`), 'the dialog to be read');
    return { answering };
  };
  const goOn = () => sw.evaluate('self.checked(), true');
  let { answering } = await answer({ accept: true });
  await page.send('Page.handleJavaScriptDialog', { accept: false });
  await until(async () => (await open()) === 'two', 'the second dialog');
  await goOn();
  let r = await answering;
  assert.equal(r.code, 'dialog_open', r.text);
  assert.match(r.text, new RegExp(`^Not done: the confirm dialog "one" was closed meanwhile, and a JavaScript confirm dialog saying "two" is open in tab ${tab} now\\.`));
  assert.equal(await open(), 'two', 'the second one is still open');
  // Answered by the user, and no other one: nothing to answer.
  ({ answering } = await answer({ accept: true }));
  await page.send('Page.handleJavaScriptDialog', { accept: false });
  await until(async () => (await open()) === null, 'the second dialog to go');
  await goOn();
  r = await answering;
  assert.equal(r.code, 'not_found', r.text);
  assert.match(r.text, /^Not done: the confirm dialog "two" in tab \d+ was closed before cctether could answer it\.$/);
  assert.deepEqual(await page.evaluate('[one, two]'), [false, false]);

  // One dialog right after the other: the answer to the first leaves the second known.
  await ok('evaluate', { tab, expression: 'setTimeout(() => { window.one = confirm("one"); window.two = confirm("two"); }), 1' }, S(9));
  await until(async () => (await open()) === 'one', 'the first dialog');
  await hold('.*handleJavaScriptDialog'); // the next one opens before Chrome's answer is there
  const first = call('handle_dialog', { tab, accept: true }, S(9));
  await held();
  await until(async () => (await open()) === 'two', 'the second dialog');
  await letGo();
  assert.match((await first).text, /^Accepted the confirm dialog "one"\. A JavaScript confirm dialog saying "two" is open in tab/);
  assert.match(await fails('find', { tab, selector: 'p' }, S(9), 'dialog_open'), /saying "two"/);
  assert.equal(await ok('handle_dialog', { tab, accept: true }, S(9)), 'Accepted the confirm dialog "two".');
  assert.deepEqual(await page.evaluate('[one, two]'), [true, true]);

  // None that cctether knows of: nothing is sent, and it says what else there may be.
  await sw.evaluate('self.trace.calls = [], true');
  assert.match(await fails('handle_dialog', { tab, accept: true }, S(9), 'not_found'), /^No JavaScript dialog is open in tab \d+ that cctether knows of\..* the user can close it in Chrome\.$/);
  assert.ok(!(await sw.evaluate('self.trace.calls')).some((c) => /handleJavaScriptDialog/.test(c)));
});

test('cctether stays attached while a dialog waits for an answer', async () => {
  await sw.evaluate(`self.realTimeout = self.setTimeout;
    self.setTimeout = (fn, ms, ...a) => { if (ms === 300_000) self.idle = fn; return self.realTimeout(fn, ms, ...a); }; true`);
  const tab = await newTab('/form?idle');
  await ok('evaluate', { tab, expression: 'setTimeout(() => confirm("Sure?")), 1' }, S(9));
  await until(() => sw.evaluate(`!!self.cctether.existingSession(${tab}).dialog`), 'the dialog');
  await sw.evaluate('self.idle(), true'); // 5 minutes without a call
  assert.equal(await attached(tab), true);
  assert.match(await ok('handle_dialog', { accept: true }, S(9)), /^Accepted the confirm dialog "Sure\?"/);
  await sw.evaluate('self.idle(), true');
  await until(async () => !(await attached(tab)), 'cctether to let go');
  await sw.evaluate('self.setTimeout = self.realTimeout, true');
});

// ---- taking turns -------------------------------------------------------------------------------

test('input on one tab: one call after the other, in time or not at all', async () => {
  const tab = await newTab('/form?turns', { active: true });
  const sent = () => sw.evaluate('self.trace.calls.filter((c) => /sendCommand/.test(c)).length');
  // Two callers type into two fields. The first is held right after it has put the focus in its own.
  await hold('.*(callFunctionOn|insertText)', 2);
  const one = call('type', { tab, selector: '#a', text: 'first' }, S(10));
  await held();
  const n = await sent();
  const two = call('type', { tab, selector: '#b', text: 'second' }, S(11));
  const waits = (calls) => until(() => sw.evaluate(`self.cctether.existingSession(${tab}).busy === ${calls}`), 'the call to queue');
  await waits(2);
  // One that would get its turn too late gives up, without having done anything.
  const late = await sw.evaluate(`self.cctether.runTool('type', { tab: ${tab}, selector: '#a', text: 'late' }, { startedAt: Date.now() - 27_700 })
    .then(() => null, (e) => ({ code: e.code, message: e.message }))`);
  assert.equal(late?.code, 'busy', js(late));
  assert.match(late.message, new RegExp(`^Not done: earlier clicks, typing, scrolling or long screenshots on tab ${tab} took so long that this call's turn did not come in time\\. Try again\\.$`));
  const tooLate = await sw.evaluate(`self.cctether.runTool('evaluate', { tab: ${tab}, expression: 'clicks = 100', timeout_ms: 1000 }, { startedAt: Date.now() - 4_100 })
    .then(() => null, (e) => ({ code: e.code, message: e.message }))`);
  assert.deepEqual(tooLate, { code: 'timeout', message: 'Not done: the time for this call ran out before cctether got to it. Try again.' });
  // Looking doesn't wait; nor does answering a dialog (below).
  assert.match(await ok('find', { tab, selector: '#go' }, S(11)), /button/i);
  await sleep(50);
  assert.equal(await sent() - n, 1, 'only find sent anything');
  await letGo();
  assert.ok((await one).ok);
  assert.ok((await two).ok);
  assert.deepEqual(await inPage(tab, '[a.value, b.value]'), ['first', 'second']);

  // A dialog opens while calls wait: one that waits for its turn is told so (its caller may be the
  // one to answer it), which can be done at once; the one whose turn it is goes on.
  await hold('tabs\\.get', 2); // 1: whose tab, 2: its address before the click
  const click = call('click', { tab, selector: '#go' }, S(10));
  await held();
  const waiting = call('press_key', { tab, key: 'x' }, S(11));
  await waits(2);
  await inPage(tab, 'setTimeout(() => alert("Hello")), 1');
  await until(() => sw.evaluate(`!!self.cctether.existingSession(${tab}).dialog`), 'the dialog');
  const told = await waiting;
  assert.equal(told.code, 'dialog_open', told.text);
  assert.match(await ok('handle_dialog', { tab, accept: true }, S(11)), /^Accepted the alert dialog "Hello"/);
  await letGo();
  assert.match((await click).text, /^Clicked button "Go"/);
});

test('a dialog in the middle of a click or a key press: the rest of it comes when the dialog is closed, before anything else', async () => {
  const tab = await newTab('/form?middle', { active: true });
  const page = await pageOf(tab);
  await page.send('Page.enable'); // (not possible any more once a dialog is open)
  await page.evaluate(`window.seen = [];
    for (const type of ['mousedown', 'mouseup', 'click', 'keydown', 'keyup']) {
      addEventListener(type, (e) => { seen.push(type + (e.key ? ' ' + e.key : ' ' + e.target.id)); });
    }
    go.onmousedown = () => { if (!window.asked) { window.asked = true; confirm('Now?'); } };
    document.onkeydown = (e) => { if (e.key === 'k' && !window.asked) { window.asked = true; confirm('Key?'); } }; 1`);
  const seen = () => page.evaluate('seen.splice(0).join(", ")');
  // The call is told of the dialog at once, and so is one that waits for its turn.
  await hold('.*mousePressed');
  const click = call('click', { tab, selector: '#go' }, S(10));
  const waiting = call('press_key', { tab, key: 'x' }, S(11));
  let r = await click;
  assert.ok(r.ok, r.text);
  assert.match(r.text, /^Clicked button "Go" at .* It opened a JavaScript confirm dialog saying "Now\?"/);
  r = await waiting;
  assert.equal(r.code, 'dialog_open', r.text);
  // While the page is still busy with the press, two more calls come: they wait for the rest.
  await ok('handle_dialog', { tab, accept: true }, S(10));
  await held();
  const next = [call('click', { tab, selector: '#b' }, S(10)), call('press_key', { tab, key: 'y' }, S(11))];
  await until(() => sw.evaluate(`self.cctether.existingSession(${tab}).busy === 2`), 'both calls to come');
  await sleep(200);
  assert.equal(await seen(), 'mousedown go');
  await letGo();
  for (const c of next) assert.ok((await c).ok, (await c).text);
  assert.equal(await seen(), 'mouseup go, click go, mousedown b, mouseup b, click b, keydown y, keyup y');
  // Also when it takes longer to answer the dialog than a command may take.
  await page.evaluate('asked = false, 1');
  await shorterWaits('(ms) => (ms === 10_000 ? 1500 : ms)');
  assert.match(await ok('click', { tab, selector: '#go' }, S(10)), /"Now\?"/);
  await sleep(2000);
  await sw.evaluate('self.trace.calls = [], true');
  await ok('handle_dialog', { tab, accept: true }, S(10));
  await shorterWaits(null);
  await ok('press_key', { tab, key: 'z' }, S(10));
  assert.equal((await sw.evaluate('self.trace.calls')).filter((c) => /Runtime\.evaluate/.test(c)).length, 1, 'the page is asked once');
  assert.equal(await seen(), 'mousedown go, mouseup go, click go, keydown z, keyup z');
  // A key press with others held: all of them are let go of.
  await page.evaluate('asked = false, 1');
  assert.match(await ok('press_key', { tab, key: 'Control+Shift+K' }, S(10)), /Pressed Control\+Shift\+K\./);
  assert.equal(await seen(), 'keydown Control, keydown Shift, keydown K, keyup K, keyup Shift, keyup Control');
  assert.match(await ok('press_key', { tab, key: 'Control+k' }, S(10)), /It opened a JavaScript confirm dialog saying "Key\?"/);
  await ok('handle_dialog', { tab, accept: false }, S(10));
  await ok('press_key', { tab, key: 'z' }, S(10));
  assert.equal(await seen(), 'keydown Control, keydown k, keyup k, keyup Control, keydown z, keyup z');

  // The page opens the next dialog as soon as one is closed, and Chrome tells of it late. While one
  // is open, Chrome drops input and answers as if it had been sent.
  await page.evaluate("go.onmousedown = () => { if (!asked) { asked = true; confirm('One?'); confirm('Two?'); } }, asked = false, 1");
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    const { send, handleEvent } = s;
    let n = 0;
    s.send = function (m, p, o) {
      if (p?.type !== 'mousePressed') return send.call(s, m, p, o);
      s.send = send;
      send.call(s, m, p, o).catch(() => {});
      return new Promise((r) => { self.answered = r; });
    };
    s.handleEvent = function (m, p) {
      if (m === 'Page.javascriptDialogOpening' && ++n === 2) { delete s.handleEvent; setTimeout(() => s.handleEvent(m, p), 500); } else handleEvent.call(s, m, p);
    };
    return true;
  })()`);
  assert.match(await ok('click', { tab, selector: '#go' }, S(10)), /"One\?"/);
  await ok('handle_dialog', { tab, accept: true }, S(10));
  await sleep(100);
  await sw.evaluate('self.answered({}), true');
  await until(() => sw.evaluate(`/Two/.test(self.cctether.existingSession(${tab}).dialog?.message)`), 'the second dialog');
  // However many wait for the page to come out of its dialogs, it is asked once.
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); self.trace.calls = []; self.passed = Promise.all(Array.from({ length: 50 }, () => s.pastDialogs())); return true; })()`);
  await ok('handle_dialog', { tab, accept: true }, S(10));
  await sw.evaluate('self.passed.then(() => true)');
  assert.equal((await sw.evaluate('self.trace.calls')).filter((c) => /Runtime\.evaluate/.test(c)).length, 1);
  await ok('press_key', { tab, key: 'z' }, S(10));
  assert.equal(await seen(), 'mousedown go, mouseup go, click go, keydown z, keyup z');
  await page.evaluate("go.onmousedown = () => { if (!window.asked) { window.asked = true; confirm('Now?'); } }, 1");

  // Nothing more is pressed once a dialog has opened, only what is down is let go of, and the answer
  // says what was not done.
  await page.evaluate("document.onkeydown = (e) => { if (e.key === 'Control') confirm('Key?'); }, 1");
  r = await call('press_key', { tab, key: 'Control+k' }, S(10));
  assert.match(r.text, /^Did not press all of Control\+k: a dialog opened before all of its keys were down, and the rest was not sent\. It opened a JavaScript confirm dialog/);
  await ok('handle_dialog', { tab, accept: true }, S(10));
  // Also if it opens while it is being checked, between two keys, whether the tab is still shared.
  await page.evaluate("document.onkeydown = (e) => { if (e.key === 'Shift') setTimeout(() => confirm('Later?'), 100); }, 1");
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    s.on((m) => { if (m === 'Page.javascriptDialogOpening') self.checked(); });
    const { send } = s;
    s.send = function (m, p, o) {
      if (p?.key === 'Shift') {
        s.send = send;
        s.scopeCheck = new Promise((r) => { self.checked = r; }).then(() => { s.scopeCheck = null; });
        return chrome.debugger.sendCommand(s.target, m, p); // (this one still goes out)
      }
      return send.call(s, m, p, o);
    };
    return true;
  })()`);
  r = await call('press_key', { tab, key: 'Control+Shift+k' }, S(10));
  assert.match(r.text, /^Did not press all of Control\+Shift\+k: a dialog opened before all of its keys were down, and the rest was not sent\. .* saying "Later\?"/);
  await ok('handle_dialog', { tab, accept: true }, S(10));
  await page.evaluate('document.onkeydown = null, asked = false, 1');
  r = await call('click', { tab, selector: '#go', click_count: 3 }, S(10));
  assert.match(r.text, /^Began to triple-click button "Go" at \(\d+, \d+\)\. A dialog came before all 3 clicks were made, and the rest was not sent\. It opened a JavaScript confirm dialog saying "Now\?"/);
  await ok('handle_dialog', { tab, accept: true }, S(10));
  await page.evaluate("b.onmouseover = () => confirm('Over?'), 1");
  r = await call('click', { tab, selector: '#b' }, S(10));
  assert.match(r.text, /^Moved the mouse onto textbox "B", but did not click\. It opened a JavaScript confirm dialog saying "Over\?"/);
  await ok('handle_dialog', { tab, accept: true }, S(10));
  await ok('press_key', { tab, key: 'z' }, S(10));
  assert.equal(await seen(), 'keydown Control, keyup Control, keydown Control, keydown Shift, keyup Shift, keyup Control, mousedown go, mouseup go, click go, keydown z, keyup z');

  // The rest opens the next dialog, while a drag waits for it: that is told so and holds up nobody.
  await page.evaluate("b.onmouseover = null, asked = false, go.onmouseup = () => confirm('And now?'), 1");
  await hold('.*mousePressed');
  assert.match(await ok('click', { tab, selector: '#go' }, S(10)), /"Now\?"/);
  await ok('handle_dialog', { tab, accept: true }, S(10));
  await held();
  const drag = call('drag', { tab, from: { x: 5, y: 200 }, to: { x: 50, y: 200 } }, S(11));
  await until(() => sw.evaluate(`self.cctether.existingSession(${tab}).busy === 1`), 'the drag to come');
  await letGo();
  r = await Promise.race([drag, sleep(4000)]);
  assert.equal(r?.code, 'dialog_open', r?.text ?? 'the drag still waits');
  assert.match(await ok('handle_dialog', { tab, accept: true }, S(10)), /"And now\?"/);
  await ok('press_key', { tab, key: 'z' }, S(10));
  assert.equal(await seen(), 'mousedown go, mouseup go, click go, keydown z, keyup z');

  // The user takes the tab and puts it back before the dialog is answered: the rest never comes.
  await newTab(); // keeps the group
  await page.evaluate('asked = false, go.onmouseup = null, 1');
  assert.match(await ok('click', { tab, selector: '#go' }, S(10)), /"Now\?"/);
  await outAndBack(tab);
  await until(async () => !(await attached(tab)) || !(await sw.evaluate(`!!self.cctether.existingSession(${tab})`)), 'cctether to let go of the tab');
  await sw.evaluate('self.trace.calls = [], true');
  await page.send('Page.handleJavaScriptDialog', { accept: true });
  await sleep(300);
  assert.deepEqual((await sw.evaluate('self.trace.calls')).filter((c) => /Input\./.test(c)), []);
  await page.detach();
});

test('input is not begun once the time for the call is over', async () => {
  const tab = await newTab('/form?late', { active: true });
  await ok('find', { tab, selector: '#go' }, S(10));
  // Called with half a second left, and held longer than that right before it would act.
  for (const [tool, args, before, n] of [ // the last thing each does before that
    ['click', { selector: '#go' }, 'tabs\\.get', 2], ['hover', { selector: '#go' }, '.*callFunctionOn', 1], ['scroll', { direction: 'down' }, '.*callFunctionOn', 2],
    ['press_key', { key: 'x' }, 'tabs\\.get', 2], ['type', { selector: '#a', text: 'x' }, '.*callFunctionOn', 3],
  ]) {
    await hold(before, n);
    const running = sw.evaluate(`self.cctether.runTool(${js(tool)}, ${js({ tab, ...args })}, { startedAt: Date.now() - 27_500 })
      .then((r) => ({ text: r.content[0].text }), (e) => ({ code: e.code, text: e.message }))`);
    await held();
    await sleep(600);
    await sw.evaluate('self.trace.calls = [], true');
    await letGo();
    const r = await running;
    assert.equal(r.code, 'timeout', `${tool}: ${r.text}`);
    assert.match(r.text, /^(Not done: the time for this call ran out before cctether got to it|Nothing was typed: the time for this call ran out)/, tool);
    assert.deepEqual((await sw.evaluate('self.trace.calls')).filter((c) => /Input\./.test(c)), [], tool);
  }
  // Nor if that time goes by while it is being checked whether the tab is still shared.
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    s.input = function (_deadline, ...args) {
      delete s.input;
      s.scopeCheck = new Promise((r) => { setTimeout(r, 700); }).then(() => { s.scopeCheck = null; });
      return s.input(Date.now() + 300, ...args);
    };
    self.trace.calls = [];
    return true;
  })()`);
  assert.match(await fails('press_key', { tab, key: 'x' }, S(10), 'timeout'), /^Not done: the time for this call ran out before cctether got to it/);
  assert.deepEqual((await sw.evaluate('self.trace.calls')).filter((c) => /Input\./.test(c)), []);
  // Nor is the next key pressed if that check comes, and lasts, in the middle of it.
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    s.input = function (_deadline, ...args) {
      delete s.input;
      const { send } = s;
      s.send = async function (...a) {
        delete s.send;
        const answer = await send.apply(s, a);
        s.scopeCheck = new Promise((r) => { setTimeout(r, 700); }).then(() => { s.scopeCheck = null; });
        return answer;
      };
      return s.input(Date.now() + 400, ...args);
    };
    self.trace.calls = [];
    return true;
  })()`);
  assert.match(await fails('press_key', { tab, key: 'Control+k' }, S(10), 'timeout'), /^The time for this call ran out before all of it was sent/);
  assert.equal((await sw.evaluate('self.trace.calls')).filter((c) => /Input\./.test(c)).length, 2, 'Control is pressed and let go of, k is not pressed');
});

// ---- what a call may say ------------------------------------------------------------------------

test('no title or address of a tab the user has taken back', async () => {
  const tab = await newTab('/form?shared');
  const running = call('evaluate', { tab, expression: 'new Promise(() => {})' }, S(12));
  await until(() => sw.evaluate(`self.cctether.existingSession(${tab})?.busy === 1`), 'the call to run');
  await hold('debugger\\.detach'); // the call is told only when the user is somewhere else already
  await leaveGroup(tab);
  await load(tab, `${base}/plain?private`);
  await held();
  await letGo();
  const r = await running;
  assert.equal(r.code, 'not_shared', r.text);
  assert.doesNotMatch(r.text, /private|Plain/);
  const { activity } = await sw.evaluate("chrome.storage.session.get('activity')");
  assert.deepEqual([activity[0].tool, activity[0].tab], ['evaluate', { id: tab, title: '', host: '' }]);
});

test('of a new tab that is not shared, only the address the page itself asked for is told', async () => {
  const tab = await newTab('/form?opens', { active: true });
  await inPage(tab, "go.onclick = () => { window.open('/hop', '', 'width=300,height=300'); }, 1"); // a window of its own: in no group
  const text = await ok('click', { tab, selector: '#go' }, S(12));
  const id = Number(text.match(/It opened a new tab (\d+)/)[1]);
  assert.match(await tabUrl(id), /private/, 'it has gone on from there');
  assert.match(text, new RegExp(` It opened a new tab ${id} \\(${base}/hop\\); that tab is not shared with cctether, so to use it, open its URL with open_tab\\.$`));
});

test('stopped right after the page has answered: what it showed is not handed over any more', async () => {
  const tab = await newTab('/form?stopped', { active: true });
  await ok('find', { tab, selector: '#go' }, S(12));
  const stopped = async (how, tool, args) => {
    const running = call(tool, { tab, ...args }, S(12));
    await held();
    await (how === 'leave' ? leaveGroup(tab) : setPaused(true));
    if (how === 'moment') await setPaused(false);
    await letGo(); // (cctether may still be looking whether the tab is shared)
    const r = await running;
    assert.equal(r.code, how === 'leave' ? 'not_shared' : 'paused', `${how}, ${tool}: ${r.text}`);
    await (how === 'leave' ? share(tab) : setPaused(false));
    await ok('find', { tab, selector: '#go' }, S(12));
    return r.text;
  };
  for (const how of ['pause', 'leave', 'moment']) {
    // The picture has been taken, and what was drawn there is noted.
    await holdLib(tab, 'pictureTaken');
    await stopped(how, 'screenshot', {});
    // Everything is there, but for the tab's title.
    for (const [tool, args] of [['read_page', { mode: 'html' }], ['evaluate', { expression: 'document.title' }], ['console_messages', { clear: true }], ['evaluate', { expression: 'throw new Error("of the page")' }]]) {
      await sw.evaluate('self.trace.calls = [], 1');
      await call(tool, { tab, ...args }, S(12));
      await hold('tabs.get', await sw.evaluate("self.trace.calls.filter((c) => c === 'tabs.get').length"));
      assert.doesNotMatch(await stopped(how, tool, args), /of the page/);
    }
  }
});

test('stopped while it is found out why a call failed: the answer says nothing of the page', async () => {
  const tab = await newTab('/form?why', { active: true });
  const tabGets = () => sw.evaluate("self.trace.calls.filter((c) => c === 'tabs.get').length");
  // The page crashes in the middle of typing.
  await ok('type', { tab, selector: '#a', text: 'precious' }, S(12));
  await holdLib(tab, 'checkReady');
  let running = call('type', { tab, selector: '#a', text: 'new', clear: true }, S(12));
  await held();
  (await pageOf(tab)).send('Page.crash').catch(() => {});
  await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.status === 'unloaded')`), 'the page to crash');
  await sw.evaluate('self.goOn = self.trace.release, 1');
  await hold('tabs.get');
  await sw.evaluate('self.goOn(), 1');
  await held();
  await setPaused(true);
  await letGo();
  let r = await running;
  assert.equal(r.code, 'paused', r.text);
  assert.match(r.text, /What the field held before is gone/);
  assert.doesNotMatch(r.text, /textbox|"A/);
  await setPaused(false);
  await ok('navigate', { tab, action: 'reload' }, S(12));

  // The page doesn't answer, and the tab is on its way to another one.
  assert.match(await ok('navigate', { url: `${base}/never`, timeout_ms: 300 }, S(12)), /^Still loading/);
  await shorterWaits((ms) => (ms === 10_000 || ms === 5000 ? 200 : ms));
  await sw.evaluate('self.trace.calls = [], 1');
  assert.match(await fails('find', { selector: '#go' }, S(12), 'timeout'), /\/never/);
  await hold('tabs.get', await tabGets());
  running = call('find', { selector: '#go' }, S(12));
  await held();
  await setPaused(true);
  await letGo();
  r = await running;
  assert.equal(r.code, 'paused', r.text);
  assert.doesNotMatch(r.text, /never/);
  await setPaused(false);
  await shorterWaits(null);

  // A page that cctether can't even attach to.
  const other = await newTab('/form?other'); // (the group stays when the tab leaves it)
  await load(tab, 'chrome://version/');
  await sw.evaluate('self.trace.calls = [], 1');
  assert.match(await fails('find', { tab, selector: '#go' }, S(12), 'restricted_url'), /chrome:\/\/version/);
  const last = await tabGets();
  for (const how of ['pause', 'leave']) {
    for (const nth of [last, last - 1]) {
      await hold('tabs.get', nth);
      running = call('find', { tab, selector: '#go' }, S(12));
      await held();
      await (how === 'pause' ? setPaused(true) : leaveGroup(tab));
      await sleep(50);
      await letGo();
      r = await running;
      assert.equal(r.code, how === 'pause' ? 'paused' : 'not_shared', `${how}, ${nth} of ${last}: ${r.text}`);
      assert.doesNotMatch(r.text, /version/);
      await (how === 'pause' ? setPaused(false) : share(tab));
    }
  }
  // Groups that change all the time: it is not looked at for ever, and then nothing is told either.
  await sw.evaluate(`(() => { const { get } = chrome.tabs; self.getAgain = () => { chrome.tabs.get = get; };
    chrome.tabs.get = async (id) => { const t = await get.call(chrome.tabs, id); if (id === ${tab}) { const g = await chrome.tabs.group({ tabIds: [${other}] }); await chrome.tabs.group({ tabIds: [${other}], groupId: t.groupId }); await new Promise((r) => setTimeout(r, 30)); } return t; };
    return 1; })()`);
  const t0 = Date.now();
  r = await call('find', { tab, selector: '#go' }, S(12));
  const took = Date.now() - t0;
  assert.ok(took < 5000, `${took} ms: ${r.text}`);
  assert.doesNotMatch(r.text, /version/);
  // What was done by then is not said to be free to do again.
  await sw.evaluate(`(() => { const { get } = chrome.tabs; const { attach } = chrome.debugger; self.getAgain(); const real = chrome.tabs.get;
    chrome.debugger.attach = async () => { chrome.tabs.get = get; throw new Error('Another debugger is already attached to the tab.'); };
    self.getAgain = () => { chrome.tabs.get = real; chrome.debugger.attach = attach; }; return 1; })()`);
  r = await call('navigate', { tab, url: `${base}/form?after`, wait_for: { text: 'Go' } }, S(12));
  await sw.evaluate('self.getAgain(), 1');
  assert.equal(r.code, 'busy', r.text);
  assert.match(r.text, /What was running may already have taken effect/);
  assert.doesNotMatch(r.text, /form|Try again in a moment/);
  await ok('close_tab', { tab: other }, S(12));
  await ok('close_tab', { tab }, S(12));
});

test('a double click: the page says nothing between the two, so the second is not made', async () => {
  const tab = await newTab('/form?twice', { active: true });
  await ok('find', { tab, selector: '#go' }, S(12));
  await hold('debugger.sendCommand Runtime.evaluate');
  await shorterWaits((ms) => (ms > 5000 && ms <= 10_000 ? 2000 : ms));
  const r = await call('click', { tab, selector: '#go', click_count: 2 }, S(12));
  assert.equal(r.code, 'timeout', r.text);
  assert.match(r.text, /did not answer within .*\. 1 of 2 clicks was sent, the rest was not\. What was sent may still take effect/);
  const pressed = await sw.evaluate("self.trace.calls.filter((c) => / (mousePressed|mouseReleased)$/.test(c)).map((c) => c.split(' ').at(-1))");
  assert.deepEqual(pressed, ['mousePressed', 'mouseReleased']);
});

test('a double click: another page is there after the first, though Chrome has told only that the old one\'s scripts are gone', async () => {
  const tab = await newTab('/form?gone', { active: true });
  await ok('find', { tab, selector: '#go' }, S(12));
  await hold('debugger.sendCommand Input.dispatchMouseEvent mouseReleased');
  const running = call('click', { tab, selector: '#go', click_count: 2 }, S(12));
  await held();
  await sw.evaluate(`self.cctether.existingSession(${tab}).handleEvent('Runtime.executionContextsCleared', {}), 1`);
  await letGo();
  assert.match((await running).text, /^Began to double-click .*\. The page was on its way to another address before all 2 clicks were made, and the rest was not sent\./);
  const pressed = await sw.evaluate("self.trace.calls.filter((c) => / (mousePressed|mouseReleased)$/.test(c)).map((c) => c.split(' ').at(-1))");
  assert.deepEqual(pressed, ['mousePressed', 'mouseReleased']);
  await ok('close_tab', { tab }, S(12));
});

test('paused while a picture of more than the window is taken: the boxes of the page have their scrollbars again all the same', async () => {
  const tab = await newTab('/side', { active: true });
  const bars = () => inPage(tab, 'JSON.stringify([side.offsetWidth - side.clientWidth, document.adoptedStyleSheets.length])');
  const before = await bars();
  const width = (b) => JSON.parse(b)[0];
  for (const back of ['by the next call', 'with another picture', 'by the page itself']) {
    await ok('find', { tab, selector: '#side' }, S(12));
    if (back === 'by the page itself') { // (it waits for 30 s)
      await sw.evaluate(`(async () => { const s = self.cctether.existingSession(${tab}); await s.send('Runtime.evaluate', { contextId: s.worldCtx,
        expression: 'const wait = setTimeout; globalThis.setTimeout = (f, ms, ...a) => wait(f, ms === 30000 ? 9000 : ms, ...a); 1' }); })()`);
    }
    await hold('debugger.sendCommand Page.captureScreenshot');
    const running = call('screenshot', { tab, full_page: true }, S(12));
    await held();
    while (!/,1]$/.test(await bars())) { // (a first one can come before, to try whether the tab's size stays)
      await sw.evaluate('self.goOn = self.trace.release, 1');
      await hold('debugger.sendCommand Page.captureScreenshot');
      await sw.evaluate('self.goOn(), 1');
      await held();
    }
    await setPaused(true);
    await letGo();
    assert.equal((await running).code, 'paused');
    const since = await bars();
    if (width(before)) assert.equal(width(since), 0, `${back}: nothing to put back`); // (a Mac's take up no room)
    await setPaused(false);
    if (back === 'by the next call') await ok('find', { tab, selector: '#side' }, S(12));
    else if (back === 'with another picture') await ok('screenshot', { tab, full_page: true }, S(12));
    await until(async () => await bars() === before, `${back}: ${await bars()}, not ${before}`, 12_000);
  }
});

test('an address of the same page is gone to while a long picture is taken: the page is scrolled back all the same', async () => {
  const tab = await newTab('/pane', { active: true });
  await inPage(tab, 'pane.scrollTop = 333');
  await ok('find', { tab, selector: '#pane' }, S(12));
  await hold('debugger.sendCommand Page.captureScreenshot', 2);
  const running = call('screenshot', { tab, selector: '#pane', full_page: true }, S(12));
  await held();
  assert.notEqual(await inPage(tab, 'pane.scrollTop'), 333);
  await ok('navigate', { tab, url: `${base}/pane#there` }, S(13));
  await letGo();
  const r = await running;
  assert.match(r.text, /stitched from \d+ captures/);
  assert.doesNotMatch(r.text, /not captured/);
  assert.equal(await inPage(tab, 'pane.scrollTop'), 333);
});

test('a list that was cut off says so, and is not given as if that were all', async () => {
  const tab = await newTab('/form?says', { active: true });
  await inPage(tab, 'console.log({ said: "this" }), 1'); // before cctether attaches: what is in it has to be asked for
  /** Stopped with one answer of Chrome's still on its way: what would be asked next is never got. */
  const stopped = async (how, tool, args, command) => {
    await hold(`.*${command}`);
    const running = call(tool, { tab, ...args }, S(12));
    await held();
    await (how === 'pause' ? setPaused(true) : leaveGroup(tab));
    await sleep(20);
    await letGo();
    const r = await running;
    assert.equal(r.code, how === 'pause' ? 'paused' : 'not_shared', `${tool}: ${r.text}`);
    await (how === 'pause' ? setPaused(false) : share(tab));
  };
  for (const how of ['pause', 'leave']) {
    await stopped(how, 'console_messages', {}, 'getProperties');
    // The body that was sent has been read by then, the one that was received has not.
    await ok('find', { tab, selector: '#go' }, S(12));
    await inPage(tab, `fetch('/plain?${how}', { method: 'POST', body: new Blob(['x']) }).then((r) => r.text())`);
    const line = new RegExp(`#(\\d+) POST \\d+ \\S+ \\S*\\?${how}\\b`);
    const list = await until(async () => { const t = await ok('network_requests', { tab }, S(12)); return line.test(t) && t; }, 'the request');
    await stopped(how, 'network_requests', { id: Number(list.match(line)[1]) }, 'getRequestPostData');
    // The last answer is there, and nothing else would be asked for.
    await ok('find', { tab, selector: '#go' }, S(12));
    await inPage(tab, `fetch('/plain?last-${how}').then((r) => r.text())`);
    const last = new RegExp(`#(\\d+) GET \\d+ \\S+ \\S*\\?last-${how}\\b`);
    const list2 = await until(async () => { const t = await ok('network_requests', { tab }, S(12)); return last.test(t) && t; }, 'the request');
    await stopped(how, 'network_requests', { id: Number(list2.match(last)[1]) }, 'getResponseBody');
  }
  // "Cancel" in Chrome's bar: Chrome lets go of the tab first, and that pauses cctether.
  await ok('find', { tab, selector: '#go' }, S(12));
  await inPage(tab, "fetch('/plain?bar').then((r) => r.text())");
  const bar = await until(async () => /#(\d+) GET \d+ \S+ \S*\?bar\b/.exec(await ok('network_requests', { tab }, S(12))), 'the request');
  await hold('.*getResponseBody');
  const running = call('network_requests', { tab, id: Number(bar[1]) }, S(12));
  await held();
  await sw.evaluate(`chrome.debugger.detach({ tabId: ${tab} }).then(() => chrome.debugger.onDetach.dispatch({ tabId: ${tab} }, 'canceled_by_user')).then(() => true)`);
  await letGo();
  const r = await running;
  assert.equal(r.code, 'paused', r.text);
});

test('a shared tab that never got a page has no address, and is no lost tab for that', async () => {
  const tab = await ui.evaluate(`chrome.tabs.create({ url: ${js(`${base}/nothing`)}, active: true }).then((t) => t.id)`);
  await share(tab);
  assert.equal(await ok('press_key', { tab, key: 'Tab' }, S(9)), 'Pressed Tab. Nothing is focused now.');
  assert.equal(await tabUrl(tab), '');
  assert.match(await ok('navigate', { action: 'reload', timeout_ms: 1000 }, S(9)), /^(Loaded|Still loading)/);
  assert.match(await ok('navigate', { url: `${base}/plain` }, S(9)), /^Loaded .*\/plain \(HTTP 200\): "Plain"$/);
});

test('a page that does not answer: try again after looking, look first after acting', async () => {
  const tab = await newTab('/form?busy');
  await ok('find', { tab, selector: '#go' }, S(12));
  const busy = () => inPage(tab, 'setTimeout(() => { const end = Date.now() + 1000; while (Date.now() < end); }, 1); undefined');
  await shorterWaits((ms) => (ms === 10_000 ? 200 : ms));
  await busy();
  assert.match(await fails('find', { selector: '#go' }, S(12), 'timeout'), /^The page did not answer within 10 s \(Runtime\.callFunctionOn\)\. It may be busy or frozen.* try again\. If it stays like that, close the tab and open its address again \(close_tab, open_tab\): a frozen page doesn't reload\.$/);
  await sleep(1000);
  await busy();
  const text = await fails('type', { selector: '#a', text: 'x' }, S(12), 'timeout');
  assert.match(text, /^The page did not answer within 10 s \(Runtime\.callFunctionOn\)\. What was sent may still take effect: look at the page \(screenshot or read_page\) before repeating it\.$/);
  await shorterWaits(null);
});

test('a frozen page does not reload, but the advice works: close its tab, open the address again', async () => {
  // (On an address of its own: Chrome can put many tabs of one site into one process, and all of them freeze.)
  const url = `${base.replace('127.0.0.1', 'localhost')}/form?frozen`;
  const tab = Number((await ok('open_tab', { url }, S(12))).match(/tab (\d+)/)[1]);
  await ok('find', { tab, selector: '#go' }, S(12));
  await inPage(tab, 'setTimeout(() => { const end = Date.now() + 30_000; while (Date.now() < end); }, 1); undefined');
  await shorterWaits((ms) => (ms === 10_000 ? 200 : ms));
  const text = await fails('find', { selector: '#go' }, S(12), 'timeout');
  await shorterWaits(null);
  assert.match(await ok('navigate', { action: 'reload', timeout_ms: 1000 }, S(12)), /^Still loading/);
  assert.match(text, /close the tab and open its address again \(close_tab, open_tab\)/);
  assert.match(await fails('wait_for', { text: 'x', timeout_ms: 500 }, S(12), 'timeout'), /^Waited 500 ms, but the page did not answer.* or close the tab and open its address again \(close_tab, open_tab\)\.$/);
  assert.match(await ok('close_tab', { tab }, S(12)), /^Closed tab/);
  assert.match(await ok('open_tab', { url }, S(12)), /^Opened tab/);
  assert.match(await ok('find', { selector: '#go' }, S(12)), /button/);
});

test('a tab that waits for a page from a server that does not answer: that is said, not that the page is busy', async () => {
  const tab = await newTab('/form?left');
  await ok('find', { tab, selector: '#go' }, S(12));
  const never = `${base}/never`;
  assert.match(await ok('navigate', { url: never, timeout_ms: 300 }, S(12)), /^Still loading after 300 ms: there is no answer yet/);
  await shorterWaits((ms) => (ms === 10_000 || ms === 5000 ? 200 : ms));
  const why = `The page did not answer within \\d+ s \\(\\S+\\)\\. The tab is waiting for another page \\("${never}"\\), and Chrome can hold back everything`;
  assert.match(await fails('find', { selector: '#go' }, S(12), 'timeout'), new RegExp(`^${why}.* until that one has answered\\. Wait for something on the new page \\(wait_for\\), or load another one \\(navigate\\)\\.$`));
  assert.match(await fails('type', { selector: '#a', text: 'x' }, S(12), 'timeout'), new RegExp(`^${why}.* What was sent may still take effect\\. Wait for something`));
  // Also when cctether only attaches to the tab now.
  await setPaused(true);
  await setPaused(false);
  assert.match(await fails('find', { selector: '#go' }, S(12), 'timeout'), new RegExp(`^${why}`));
  await shorterWaits(null);
  assert.match(await fails('evaluate', { expression: '1' }, S(12), 'timeout'), /^Nothing was run: the tab is waiting for another page \("[^"]*\/never"\)/);
  assert.match(await ok('navigate', { url: `${base}/form` }, S(12)), /^Loaded .*\/form \(HTTP 200\)/);
  await ok('find', { selector: '#go' }, S(12));
});

test('navigate right after cctether has come to a tab whose page could not say which frame is its own', async () => {
  const tab = await newTab('/form?busy');
  for (const guess of [true, false]) {
    for (const told of [true, false]) {
      const what = `${guess ? 'the frame can be guessed' : 'nor can that be guessed'}, ${told ? 'the debugger tells of the page' : 'and the debugger tells nothing of the page'}`;
      await setPaused(true);
      await setPaused(false);
      await sw.evaluate(`(() => {
        const send = chrome.debugger.sendCommand;
        chrome.debugger.sendCommand = function (target, method, ...a) {
          return method === 'Page.getFrameTree' ? Promise.reject(new Error('{"code":-32000,"message":"not now"}')) : send.call(chrome.debugger, target, method, ...a);
        };
        self.sendAgain = () => { chrome.debugger.sendCommand = send; };
        return 1;
      })()`);
      await call('console_messages', { tab }, S(12)); // attaches
      await sw.evaluate(`(() => {
        const s = self.cctether.existingSession(${tab});
        if (s.mainFrameId) throw new Error('it is known');
        if (!${guess}) s.likelyFrame = 'another';
        const { handleEvent } = s;
        if (!${told}) s.handleEvent = function (m, p) { if (!/^Page\\.(frameNavigated|domContentEventFired|loadEventFired)$/.test(m)) handleEvent.call(this, m, p); };
        self.sendAgain();
        return 1;
      })()`);
      const t0 = Date.now();
      const r = await ok('navigate', { url: `${base}/form?${guess}-${told}`, timeout_ms: 12_000 }, S(12));
      assert.match(r, guess && told ? /^Loaded \S+\/form\?true-true \(HTTP 200\): "Form"$/ : /^Loaded \S+\/form\?\S+( \(HTTP 200\))?: "Form"$/, what);
      assert.ok(Date.now() - t0 < 4000, `${what}: ${Date.now() - t0} ms`);
      // An answer without a page is still told apart.
      await sw.evaluate(`Object.assign(self.cctether.existingSession(${tab}), { mainFrameId: null, likelyFrame: ${guess ? `self.cctether.existingSession(${tab}).mainFrameId` : "'another'"} }), 1`);
      assert.match(await ok('navigate', { url: `${base}/nothing`, timeout_ms: 12_000 }, S(12)), /^No new page came/, what);
      await sw.evaluate(`Object.assign(self.cctether.existingSession(${tab}), { mainFrameId: null }), 1`);
      const within = async (args, to) => {
        const from = Date.now();
        await sw.evaluate(`Object.assign(self.cctether.existingSession(${tab}), { mainFrameId: null }), 1`);
        assert.match(await ok('navigate', { ...args, timeout_ms: 12_000 }, S(12)), new RegExp(`^Went to \\S+${to} within the same page`), `${what}, ${js(args)}`);
        assert.ok(Date.now() - from < 4000, `${what}, ${js(args)}: ${Date.now() - from} ms`);
      };
      await within({ url: `${base}/form?${guess}-${told}#there` }, '#there');
      await within({ action: 'back' }, `${guess}-${told}`);
      await within({ action: 'forward' }, '#there');
    }
  }
});

test('it is not known which frame is the page\'s, and one inside it goes to the address that the page is on its way to', async () => {
  const tab = await newTab('/form?twins');
  const url = `${base}/form?twins`;
  await ok('navigate', { tab, url: `${url}#there` }, S(12));
  await ok('navigate', { tab, action: 'back' }, S(12));
  await inPage(tab, `new Promise((r) => { const f = self.twin = document.createElement('iframe'); f.onload = () => r(1); f.src = location.href; document.body.append(f); })`);
  assert.equal(await inPage(tab, 'self.twin.contentWindow.location.href'), url);
  for (const [guess, slow] of [['s.mainFrameId', 'Page.navigateToHistoryEntry'], ["'another'", 'Page.navigateToHistoryEntry'], ["'another'", 'Page.getFrameTree']]) {
    // Chrome gets the command only some time later, and the frame inside is there by then. Or it is only told late
    // which frame is the page's.
    await sw.evaluate(`(() => {
      const s = self.cctether.existingSession(${tab});
      Object.assign(s, { likelyFrame: ${guess}, mainFrameId: null });
      const send = chrome.debugger.sendCommand;
      chrome.debugger.sendCommand = async function (target, method, ...a) {
        if (method === '${slow}') { self.asked = true; await new Promise((r) => setTimeout(r, 2500)); }
        return send.call(chrome.debugger, target, method, ...a);
      };
      self.asked = false;
      self.sendAgain = () => { chrome.debugger.sendCommand = send; };
      return 1;
    })()`);
    const running = ok('navigate', { tab, action: 'forward', timeout_ms: 12_000 }, S(12)).then(async (r) => [r, await inPage(tab, 'location.hash')]);
    await until(() => sw.evaluate('self.asked'), 'the command');
    if (slow !== 'Page.getFrameTree') await inPage(tab, "self.twin.contentWindow.history.replaceState(null, '', '#there'), 1");
    const [r, hash] = await running;
    await sw.evaluate('self.sendAgain(), 1');
    assert.match(r, /^Went to \S+#there within the same page/, `${guess}, ${slow}`);
    assert.equal(hash, '#there', `${guess}, ${slow}: the page itself is not there yet`);
    await inPage(tab, "self.twin.contentWindow.history.replaceState(null, '', '#'), 1");
    await ok('navigate', { tab, action: 'back' }, S(12));
  }
  // The time is up before that is known: it is not said to be another page.
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    Object.assign(s, { likelyFrame: 'another', mainFrameId: null });
    const { refreshFrame } = s;
    s.refreshFrame = async function () { await new Promise((r) => setTimeout(r, 2500)); s.refreshFrame = refreshFrame; return refreshFrame.call(s); };
    return 1;
  })()`);
  assert.match(await ok('navigate', { tab, action: 'forward', timeout_ms: 500 }, S(12)), /^Still loading/);
});

test('reload_extension leaves an extension alone that the user has switched off', async () => {
  const id = browser.extensionIdsByPath[LOGGER];
  const enabled = () => sw.evaluate(`chrome.management.get('${id}').then((e) => e.enabled)`);
  await sw.evaluate(`chrome.management.setEnabled('${id}', false)`);
  assert.match(await fails('reload_extension', { id }, S(12), 'bad_args'), /^Not done: "ext-logger" is switched off, and reloading would switch it on\. That is for the user to do, on chrome:\/\/extensions/);
  assert.equal(await enabled(), false);
  await sw.evaluate(`chrome.management.setEnabled('${id}', true)`);
  assert.match(await ok('reload_extension', { id }, S(12)), /^Reloaded "ext-logger"/);
  assert.equal(await enabled(), true);
});

test('a page that makes Chrome let go of the tab (a PDF): the tab itself still tells when it has loaded', async () => {
  const tab = await newTab('/form', { active: true });
  const inTime = async (tool, args, limit) => { // before its own time limit
    const t0 = Date.now();
    const text = await ok(tool, { tab, ...args }, S(12));
    assert.ok(Date.now() - t0 < limit, `${tool} took ${Date.now() - t0} ms`);
    return text;
  };
  assert.match(await inTime('navigate', { url: `${base}/doc.pdf` }, 25_000), /^Loaded http:\S+\/doc\.pdf \(HTTP 200\)/);
  await ok('navigate', { tab, url: `${base}/form` }, S(12));
  await ok('evaluate', { tab, expression: `go.onclick = () => { location = '/doc.pdf?2'; }, 1` }, S(12));
  assert.match(await inTime('click', { selector: '#go' }, 9000), /^Clicked button "Go" .* The page navigated to http:\S+\/doc\.pdf\?2 \(HTTP 200\)/);

  // It did load, also when there is something to wait for: that can't be looked for in a PDF.
  await ok('navigate', { tab, url: `${base}/form` }, S(12));
  assert.match(await ok('navigate', { tab, url: `${base}/doc.pdf?1`, wait_for: { selector: 'body' } }, S(12)),
    /^Loaded http:\S+\/doc\.pdf\?1 \(HTTP 200\): .* It is a PDF, .* So it did not wait for an element matching "body"\.$/);

  // A pause ends that wait too, though the session was over before it. Where the tab is from then
  // on is not said: the user may be going somewhere private in it.
  await ok('navigate', { tab, url: `${base}/form` }, S(12));
  await ok('evaluate', { tab, expression: `go.onclick = () => { location = '/loading'; }, 1` }, S(12));
  const click = call('click', { tab, selector: '#go' }, S(12));
  await until(async () => (await tabUrl(tab)).endsWith('/loading'), 'the click');
  await sw.evaluate(`chrome.debugger.onDetach.dispatch({ tabId: ${tab} }, 'target_closed'), true`);
  await setPaused(true);
  await setPaused(false);
  const t1 = Date.now();
  assert.match((await click).text, /^Clicked button "Go" at \S+ \S+ What the page did next is not known: cctether no longer has the tab \(the user paused cctether\)\.$/);
  assert.ok(Date.now() - t1 < 3000, `at once: ${Date.now() - t1} ms`);
});

// ---- what the tools build on --------------------------------------------------------------------

test('a session tells the documents of its tab apart, and why it ended', async () => {
  const tab = await newTab('/form?one', { active: true });
  const get = (expression) => sw.evaluate(`((s) => ${expression})(self.cctether.existingSession(${tab}))`);
  const ends = async (how) => {
    await ok('find', { tab, selector: 'body' }, S(13));
    await sw.evaluate(`self.last = self.cctether.existingSession(${tab}), self.resting = true, self.last.sleep(60_000).then(() => { self.resting = false; }), true`);
    await how();
    await until(() => sw.evaluate('self.last.closed && !self.resting'), 'the session, and what waits in it, to end');
    return sw.evaluate('self.last.endReason');
  };
  await ok('find', { tab, selector: '#go' }, S(13));
  const inMain = (expression) => sw.evaluate(`(async (s) => (await s.send('Runtime.evaluate', { expression: ${js(expression)}, uniqueContextId: s.mainContext().uniqueId })).result.value)(self.cctether.existingSession(${tab}))`);
  assert.deepEqual([await get('s.docGen'), await get('s.endReason')], [0, null]);
  const first = await get('s.mainContext()');
  assert.equal(await inMain('location.search'), '?one');
  // Frames have contexts of their own; moving inside the page changes nothing.
  await inPage(tab, `const f = document.createElement('iframe'); f.src = '/plain?frame'; new Promise((r) => { f.onload = r; document.body.append(f); }).then(() => { history.pushState(1, '', '#there'); })`);
  assert.deepEqual([await get('s.docGen'), await get('s.mainContext()')], [0, first]);
  assert.equal(await inMain('location.hash'), '#there');
  // Another document, also after a reload.
  await load(tab, `${base}/form?two`);
  const second = await get('s.mainContext()');
  assert.equal(await get('s.docGen'), 1);
  assert.notEqual(second.uniqueId, first.uniqueId);
  assert.equal(await inMain('location.search'), '?two');
  await ok('navigate', { tab, action: 'reload' }, S(13));
  assert.equal(await get('s.docGen'), 2);
  assert.notEqual((await get('s.mainContext()')).uniqueId, second.uniqueId);

  assert.equal(await ends(async () => { await setPaused(true); await setPaused(false); }), 'paused');
  assert.equal(await ends(async () => { await leaveGroup(tab); }), 'left_group');
  await share(tab);
  assert.equal(await ends(() => load(tab, 'chrome://version/')), 'chrome');
  await load(tab, `${base}/form`);
  assert.equal(await ends(() => closeTabs(tab)), 'tab_closed');
});

// ---- the user's settings, and a crash -----------------------------------------------------------

test('a pause is not undone by another change of the settings, nor the other way round', async () => {
  const stored = () => ui.evaluate("chrome.storage.local.get('settings').then((x) => x.settings)");
  const inUse = () => sw.evaluate('self.cctether.getSettings()');
  // A page read the settings, the user paused, then the page wrote them back with another language.
  await setPaused(false);
  const before = await stored();
  assert.equal(before.paused, false);
  await setPaused(true);
  await ui.evaluate(`chrome.storage.local.set({ settings: ${js({ ...before, lang: 'en' })} })`);
  await until(async () => (await stored()).paused === true, 'the pause to be stored again');
  assert.equal((await stored()).lang, 'en');
  assert.deepEqual([(await inUse()).paused, (await inUse()).lang], [true, 'en']);
  assert.match(await fails('list_tabs', {}, null, 'paused'), /^The user has paused cctether/);
  // Clicks one right after the other: the last one counts.
  for (const [clicks, end] of [[[false, true], true], [[true, false], false], [[true, false, true], true], [[false, true, false], false]]) {
    await Promise.all(clicks.map(setPaused));
    assert.deepEqual([(await inUse()).paused, (await stored()).paused, (await stored()).lang], [end, end, 'en'], js(clicks));
  }
  // Also when the first pause is still letting go of a tab.
  const tab = await newTab('/form');
  await ok('find', { tab, selector: '#go' }, S(14));
  await hold('debugger\\.detach');
  const clicks = Promise.all([setPaused(true), setPaused(false)]);
  await held();
  const last = setPaused(true);
  await until(async () => (await stored()).paused === true, 'the pause to be stored');
  await letGo();
  await Promise.all([clicks, last]);
  assert.deepEqual([(await inUse()).paused, (await stored()).paused], [true, true]);
  // And a tab that Chrome never lets go of doesn't keep the user from going on.
  await setPaused(false);
  await ok('find', { tab, selector: '#go' }, S(14));
  await shorterWaits((ms) => (ms === 5000 ? 200 : ms));
  await hold('debugger\\.detach');
  assert.deepEqual(await Promise.all([setPaused(true), setPaused(false)]), [{ ok: true }, { ok: true }]);
  assert.equal((await inUse()).paused, false);
  await ui.evaluate(`chrome.storage.local.set({ settings: ${js(before)} })`);
});

test('"Cancel" on Chrome\'s debugging bar pauses, which stops every call', async () => {
  const [a, b] = [await newTab('/form?a'), await newTab('/form?b')];
  await ok('find', { tab: a, selector: '#go' }, S(14));
  const running = call('evaluate', { tab: b, expression: 'new Promise(() => {})' }, S(14));
  await until(() => sw.evaluate(`self.cctether.existingSession(${b})?.busy === 1`), 'the call to run');
  // Chrome lets go of the tab itself, and says why.
  await sw.evaluate(`chrome.debugger.detach({ tabId: ${a} }).then(() => { chrome.debugger.onDetach.dispatch({ tabId: ${a} }, 'canceled_by_user'); })`);
  assert.equal((await running).code, 'paused');
  await until(async () => !(await attached(b)), 'cctether to let go of the other tab');
  assert.match(await fails('find', { tab: a, selector: '#go' }, S(14), 'paused'), /^The user stopped cctether by clicking "Cancel"/);
  await setPaused(false);
  await ok('find', { tab: a, selector: '#go' }, S(14));
});

/** The user clicks the button on the page /drag with their own mouse. Returns what the page has heard since the last time. */
async function clickByHand(page) {
  const [x, y] = await page.evaluate('(() => { const r = b.getBoundingClientRect(); return [r.x + 5, r.y + 5]; })()');
  for (const [type, button, buttons] of [['mouseMoved', 'none', 0], ['mousePressed', 'left', 1], ['mouseReleased', 'left', 0]]) {
    // (A page that has lost the mouse never answers.)
    await Promise.race([page.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount: 1 }).catch(() => {}), sleep(1000)]);
  }
  return page.evaluate("log.splice(0).filter((e) => !e.startsWith('dragleave'))"); // (on its way there)
}
const HAND = ['mousedown b', 'mouseup b'];

test('a drag that the user stopped half way: their own mouse works in the page at once, and nothing is dropped', async () => {
  for (const how of ['pause', 'leave']) {
    for (const what of ['card', 'plain']) {
      const tab = await newTab(`/drag?${how}-${what}`, { active: true });
      const page = await pageOf(tab);
      const running = call('drag', { tab, from: { selector: `#${what}` }, to: { selector: '#there' }, steps: 100 });
      const begun = what === 'card' ? 'dragstart card' : 'mousedown plain';
      await until(() => page.evaluate(`log.includes('${begun}')`), 'the drag to begin');
      await sw.evaluate('self.trace.calls = [], true');
      await (how === 'pause' ? setPaused(true) : leaveGroup(tab));
      assert.match((await running).text, /[Tt]he mouse button was not released \(no more input was sent to the page\)/);
      // All that the page hears of it is that the drag is over.
      if (what === 'card') await until(() => page.evaluate("log.includes('dragend card')"), 'the end of the drag');
      assert.deepEqual(await clickByHand(page), [...(what === 'card' ? ['mousedown card', 'dragstart card', 'dragend card'] : ['mousedown plain']), ...HAND], `${how}, ${what}`);
      // From another connection than the one that made the drag, once, and that is all.
      assert.deepEqual((await untilLetGo()).slice(-4),
        ['debugger.detach', 'debugger.attach', 'debugger.sendCommand Input.dispatchDragEvent dragCancel', 'debugger.detach']);
      await (how === 'pause' ? setPaused(false) : share(tab));
      const c = await call('click', { tab, selector: '#b' });
      assert.equal(c.code, null, c.text);
      assert.deepEqual(await page.evaluate('log.splice(0)'), ['mousedown b', 'mouseup b']);
      await closeTabs(tab);
    }
  }
});

test('a drag stopped at any moment, also while the page is slow to begin it: only its end is still sent, and the browser lives', { timeout: 120_000 }, async () => {
  // (Until Chrome 160 the whole browser crashes when a drag is cancelled in the wrong moment.)
  await newTab(); // keeps the group
  for (const [how, path] of [['pause', '/drag'], ['blink', '/drag?slow=60'], ['leave', '/drag?slow=60']]) {
    const tab = await newTab(path, { active: true });
    const moments = await stopEverywhere('drag', how, {
      args: async () => { await inPage(tab, 'log.splice(0)'); return { tab, from: { selector: '#card' }, to: { selector: '#there' }, steps: 4 }; },
      acts: /Input\.dispatchMouseEvent mouse(Pressed|Released)/,
      undone: /^Did not drag/,
      // Every command once (attaching: tried with the click above); in the slow pages the mouse alone.
      skip: how === 'pause' ? /\.enable|getFrameTree|Emulation|^tab/ : /^(?!debugger.*Input)/,
      allowed: /^debugger\.(attach|sendCommand Input\.dispatchDragEvent dragCancel)$/,
      check: async (r) => {
        const page = await pageOf(tab); // (not all the time: Chrome would call the tab attached)
        const heard = await clickByHand(page);
        await page.detach();
        assert.deepEqual(heard.slice(-2), HAND, `${how}: ${r.text}\n${heard.join(', ')}`);
        const [began, ended] = ['dragstart card', 'dragend card'].map((e) => heard.filter((h) => h === e).length);
        assert.equal(ended, began, heard.join(', '));
        // (One that was never stopped, or not in time, has nothing to cancel, and keeps the tab.)
        const calls = (await sw.evaluate("self.trace.calls.some((c) => /dragCancel/.test(c))")) ? await untilLetGo() : [];
        assert.ok(calls.filter((c) => /dragCancel/.test(c)).length <= 1, calls.join(', '));
        calls.forEach((c, i) => { if (/dragCancel/.test(c)) assert.deepEqual(calls.slice(i - 2, i).concat(calls[i + 1]), ['debugger.detach', 'debugger.attach', 'debugger.detach'], calls.join(', ')); });
      },
    });
    assert.ok(moments.filter((m) => /mouseMoved/.test(m)).length >= 5, moments.join(', '));
    if (how === 'pause') assert.ok(moments.some((m) => /callFunctionOn/.test(m)), moments.join(', '));
  }
});

test('a drag stopped by a dialog, by its time limit or by an error: the mouse is free afterwards, also for the next click', async () => {
  // Whether it is still the same session, with all that it has recorded.
  const mark = (tab) => sw.evaluate(`self.cctether.existingSession(${tab}).marked = true`);
  const marked = (tab) => sw.evaluate(`!!self.cctether.existingSession(${tab})?.marked`);
  const drag = (tab, what, more = {}) => call('drag', { tab, from: { selector: `#${what}` }, to: { selector: '#there' }, ...more });
  for (const what of ['card', 'plain']) {
    const began = what === 'card' ? ['mousedown card', 'dragstart card'] : ['mousedown plain'];
    const over = what === 'card' ? [...began, 'dragend card'] : began;
    for (const by of ['claude', 'user']) {
      const tab = await newTab(`/drag?alert&${what}-${by}`, { active: true });
      const page = await pageOf(tab);
      if (by === 'user') await page.send('Page.enable'); // to answer the dialog
      await ok('find', { tab, selector: '#b' });
      await mark(tab);
      const r = await drag(tab, what);
      assert.match(r.text, /but stopped after \d+ of 10 steps, .*a JavaScript alert dialog saying "Stop" opened\. The mouse button was not released/);
      if (by === 'claude') {
        // A click that comes while the dialog is still being dealt with waits for the end of the drag.
        await hold('.*handleJavaScriptDialog');
        const closing = call('handle_dialog', { tab, accept: true });
        await held();
        await until(() => sw.evaluate(`!self.cctether.existingSession(${tab}).dialog`), 'the dialog to close');
        const looking = what === 'card' && call('wait_for', { tab, selector: '#go', timeout_ms: 20000 });
        if (looking) { // it waits for calls that only look too, but not for ever; and they don't wait
          await until(() => sw.evaluate(`self.cctether.existingSession(${tab}).busy > 1`), 'wait_for to begin');
          await letGo();
          const [late, look] = await Promise.all([call('click', { tab, selector: '#b' }), call('find', { tab, selector: '#b' })]);
          assert.equal(late.code, 'busy', late.text);
          assert.match(late.text, /^Not done: a drag that stopped half way still holds the mouse in tab \d+/);
          assert.ok(look.ok, look.text);
        }
        const click = call('click', { tab, selector: '#b' });
        await sleep(200);
        if (looking) await page.evaluate("document.body.append(Object.assign(document.createElement('i'), { id: 'go', textContent: 'go' }))");
        else await letGo();
        for (const c of [await closing, await looking, await click]) assert.ok(!c || c.ok, c.text);
        assert.deepEqual(await page.evaluate("log.splice(0).filter((e) => !e.startsWith('dragleave'))"), [...over, ...HAND]);
      } else {
        await page.send('Page.handleJavaScriptDialog', { accept: true });
        // Without any further call.
        await until(async () => what !== 'card' || (await page.evaluate("log.includes('dragend card')")), 'the end of the drag');
        assert.deepEqual(await clickByHand(page), [...over, ...HAND]);
      }
      await ok('click', { tab, selector: '#b' });
      assert.deepEqual(await page.evaluate('log.splice(0)'), HAND);
      // The session is only given up if there is no other way.
      assert.equal(await marked(tab), what === 'plain');
      await closeTabs(tab);
    }

    // The time limit of 20 s.
    const tab = await newTab(`/drag?late-${what}`, { active: true });
    const page = await pageOf(tab);
    await ok('find', { tab, selector: '#b' });
    await mark(tab);
    const running = drag(tab, what, { steps: 100 });
    await until(() => page.evaluate(`log.includes('${began.at(-1)}')`), 'the drag to begin');
    await sw.evaluate('(() => { const { now } = Date; Date.now = () => now.call(Date) + 21000; self.rightTime = () => { Date.now = now; }; })()');
    const r = await running;
    await sw.evaluate('self.rightTime()');
    assert.match(r.text, /it took longer than 20 s\. The mouse button was not released/);
    await until(async () => what !== 'card' || (await page.evaluate("log.includes('dragend card')")), 'the end of the drag');
    assert.deepEqual(await clickByHand(page), [...over, ...HAND]);
    assert.equal(await marked(tab), what === 'plain');
    await closeTabs(tab);
  }

  // An error in the middle of a plain drag: the button is let go of, or it is said that this failed.
  for (const fails of ['mouseMoved', 'mouseMoved|mouseReleased']) {
    const tab = await newTab('/drag?error', { active: true });
    await ok('find', { tab, selector: '#b' });
    await sw.evaluate(`(() => {
      const s = self.cctether.existingSession(${tab});
      s.marked = true;
      const { send } = s;
      let n = 0;
      s.send = function (m, p, o) { return /${fails}/.test(p?.type) && ++n > 3 ? Promise.reject(new Error('Something went wrong')) : send.call(this, m, p, o); };
      self.right = () => { delete s.send; };
    })()`);
    const r = await drag(tab, 'plain');
    assert.match(r.text, fails === 'mouseMoved' ? /Something went wrong \(The drag stopped after 2 of 10 steps; the mouse button was released at \(\d+, \d+\)\. Check the page\.\)/
      : /The drag stopped after 2 of 10 steps; releasing the mouse button failed or was not answered: it may still be held\. Check the page\./);
    await sw.evaluate('self.right()');
    await ok('click', { tab, selector: '#b' });
    assert.equal(await marked(tab), true);
    await closeTabs(tab);
  }

  // A page that doesn't answer: what it has begun is cancelled when it comes to itself.
  await shorterWaits('(ms) => (ms === 10000 ? 1000 : ms)');
  const tab = await newTab('/drag?slow=2500', { active: true });
  const page = await pageOf(tab);
  const r = await drag(tab, 'card');
  assert.equal(r.code, 'timeout', r.text);
  assert.match(r.text, /The drag stopped after \d of 10 steps; the mouse button was not released \(a drag and drop that the page has begun is cancelled instead\)\. Check the page\./);
  await shorterWaits(null);
  await until(() => page.evaluate("log.includes('dragend card')"), 'the end of the drag', 10_000);
  assert.deepEqual(await clickByHand(page), ['mousedown card', 'dragstart card', 'dragend card', ...HAND]);
  await ok('click', { tab, selector: '#b' });
  assert.deepEqual(await page.evaluate('log.splice(0)'), HAND);
});

test('a drag stopped by a dialog is ended by whichever call is the last to use the tab, and under none of them', async () => {
  const stopped = async (tab) => {
    const r = await call('drag', { tab, from: { selector: '#card' }, to: { selector: '#there' } });
    assert.match(r.text, /a JavaScript alert dialog saying "Stop" opened/);
  };
  // Answers the dialog; the call that does it doesn't end before it is let go.
  const answered = async (tab) => {
    await hold('.*handleJavaScriptDialog');
    const closing = call('handle_dialog', { tab, accept: true });
    await held();
    await until(() => sw.evaluate(`!self.cctether.existingSession(${tab}).dialog`), 'the dialog to close');
    await sw.evaluate('self.answered = self.trace.release, true'); // another call may be held meanwhile
    return async () => { await sw.evaluate('self.answered(), true'); const r = await closing; assert.ok(r.ok, r.text); };
  };
  const users = (tab) => sw.evaluate(`self.cctether.existingSession(${tab})?.busy ?? null`);

  // The last is a wait_for that had to take hold of the tab again, which it did after the drag.
  const tab = await newTab('/drag?alert&last', { active: true });
  const page = await pageOf(tab);
  await ok('find', { tab, selector: '#b' });
  await shorterWaits('(ms) => (ms === 250 ? 4000 : ms)');
  const waiting = call('wait_for', { tab, text: 'never there', timeout_ms: 8000 });
  await until(async () => (await users(tab)) > 0, 'wait_for to begin');
  await sleep(300);
  await sw.evaluate(`chrome.debugger.detach({ tabId: ${tab} }).then(() => chrome.debugger.onDetach.dispatch({ tabId: ${tab} }, 'target_closed')).then(() => true)`);
  await stopped(tab);
  await shorterWaits(null);
  const done = await answered(tab);
  await until(async () => (await users(tab)) === 2, 'wait_for to come back');
  await done();
  assert.ok(!(await page.evaluate("log.includes('dragend card')")), 'not under wait_for');
  const w = await waiting;
  assert.equal(w.code, 'timeout', w.text);
  await until(() => page.evaluate("log.includes('dragend card')"), 'the end of the drag');
  assert.deepEqual(await clickByHand(page), ['mousedown card', 'dragstart card', 'dragend card', ...HAND]);

  // A close_tab under way keeps its session, which tells it what the page asks.
  const closes = await newTab('/drag?alert&closes', { active: true });
  await stopped(closes);
  const over = await answered(closes);
  await sw.evaluate(`(() => {
    const { remove } = chrome.tabs;
    chrome.tabs.remove = (id) => new Promise((r) => { self.goOn = () => { chrome.tabs.remove = remove; r(remove.call(chrome.tabs, id)); }; });
  })()`);
  const close = call('close_tab', { tab: closes });
  await until(() => sw.evaluate('!!self.goOn'), 'close_tab to ask Chrome');
  await over();
  await sleep(300);
  assert.equal(await users(closes), 1);
  await sw.evaluate('self.goOn()');
  const c = await close;
  assert.ok(c.ok, c.text);
  assert.match(c.text, /^Closed tab/);

  // Also when the other call ends at any moment before Chrome is asked: what the page asks is seen.
  for (let n = 1, on = true; on; n++) {
    const asks = await newTab(`/drag?alert&asks&n=${n}`, { active: true });
    await stopped(asks);
    const over = await answered(asks);
    await hold('(?:tab|debugger.detach)', n);
    const closing = call('close_tab', { tab: asks });
    const asked = () => sw.evaluate("self.trace.calls.includes('tabs.remove')"); // no answer before the page has its own
    await until(async () => (await asked()) || (await sw.evaluate('self.trace.release !== null')), 'the call to be held');
    on = !(await asked());
    await over();
    await sleep(100);
    if (on) await letGo();
    const r = await closing;
    assert.equal(r.code, 'dialog_open', `${n}: ${r.text}`);
    assert.match(r.text, /the page asks "Leave site\?"/);
    await ok('handle_dialog', { tab: asks, accept: true });
    assert.ok(n < 40);
  }
});

test('a drag stopped by a dialog is also ended when that closes just as another call comes or goes', async () => {
  const stopped = async (q) => {
    const tab = await newTab(`/drag?alert&${q}`, { active: true });
    const page = await pageOf(tab);
    await page.send('Page.enable'); // to answer the dialog
    assert.match((await call('drag', { tab, from: { selector: '#card' }, to: { selector: '#there' } })).text, /a JavaScript alert dialog saying "Stop" opened/);
    return { tab, page };
  };
  const over = ['mousedown card', 'dragstart card', 'dragend card'];

  // The click has been given the session, and then cctether hears that the dialog has closed.
  const { tab, page } = await stopped('comes');
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    s.handleEvent = (m, p) => { if (m === 'Page.javascriptDialogClosed') self.closed = true; else Object.getPrototypeOf(s).handleEvent.call(s, m, p); };
  })()`);
  await page.send('Page.handleJavaScriptDialog', { accept: true });
  await until(() => sw.evaluate('!!self.closed'), 'the dialog to close');
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    s.touch = () => { delete s.touch; delete s.handleEvent; s.touch(); queueMicrotask(() => s.handleEvent('Page.javascriptDialogClosed', {})); };
  })()`);
  const r = await call('click', { tab, selector: '#b' });
  assert.ok(r.ok, r.text);
  assert.deepEqual(await page.evaluate("log.splice(0).filter((e) => !e.startsWith('dragleave'))"), [...over, ...HAND]);

  // The last call goes in the moment in which another look has found it still there.
  const other = await stopped('goes');
  await sw.evaluate(`self.cctether.existingSession(${other.tab}).enter()`);
  await other.page.send('Page.handleJavaScriptDialog', { accept: true });
  await until(() => sw.evaluate(`self.cctether.existingSession(${other.tab}).dragAt?.asked && !self.cctether.existingSession(${other.tab}).freeing`), 'the first look');
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${other.tab}); s.freeMouse(); s.leave(); })()`);
  await until(() => other.page.evaluate("log.includes('dragend card')"), 'the end of the drag');
  assert.deepEqual(await clickByHand(other.page), [...over, ...HAND]);
});

test('paused while a dialog holds up a drag: the user has their mouse back once they close it', async () => {
  await newTab(); // keeps the group
  for (const late of [false, true]) {
    const tab = await newTab(`/drag?alert${late ? '&slow=400' : ''}`, { active: true });
    const page = await pageOf(tab);
    await page.send('Page.enable'); // to answer the dialog
    let opened = false;
    await sw.evaluate('self.trace.calls = [], 1');
    const off = browser.cdp.onEvent((m) => { if (m.sessionId === page.sessionId && m.method === 'Page.javascriptDialogOpening') opened = true; });
    const running = call('drag', { tab, from: { selector: '#card' }, to: { selector: '#there' }, steps: late ? 4 : 10 });
    if (late) { // it opens after the pause
      const moves = () => sw.evaluate("self.trace.calls.filter((c) => /mouseMoved/.test(c)).length");
      await until(async () => (await moves()) === 3, 'the move that opens it');
      assert.equal(opened, false);
    } else await running;
    await setPaused(true);
    await running;
    await until(() => opened, 'the dialog to open');
    off();
    await page.send('Page.handleJavaScriptDialog', { accept: true });
    await until(() => page.evaluate("log.includes('dragend card')"), 'the end of the drag');
    assert.deepEqual(await clickByHand(page), ['mousedown card', 'dragstart card', 'dragend card', ...HAND], `late: ${late}`);
    await setPaused(false);
    const r = await call('click', { tab, selector: '#b' });
    assert.ok(r.ok, r.text);
    assert.deepEqual(await page.evaluate('log.splice(0)'), HAND);
  }
});

test('"Cancel" in Chrome\'s debugging bar during a drag: nothing is attached again, and the next call ends the drag', async () => {
  const other = await newTab();
  await ok('find', { tab: other, text: 'x' });
  const tab = await newTab('/drag?bar', { active: true });
  const page = await pageOf(tab);
  const running = call('drag', { tab, from: { selector: '#card' }, to: { selector: '#there' }, steps: 100 });
  await until(() => page.evaluate("log.includes('dragstart card')"), 'the drag to begin');
  await sleep(1000); // (what an earlier test cancelled)
  await sw.evaluate('self.trace.calls = [], 1');
  await sw.evaluate(`chrome.debugger.detach({ tabId: ${other} }).then(() => { chrome.debugger.onDetach.dispatch({ tabId: ${other} }, 'canceled_by_user'); })`);
  assert.match((await running).text, /[Tt]he mouse button was not released \(no more input was sent to the page\)/);
  await sleep(500);
  const calls = await sw.evaluate('self.trace.calls');
  assert.ok(calls.includes('debugger.detach') && !calls.some((c) => /attach$|dragCancel/.test(c) && c !== 'debugger.detach'), calls.join(', '));
  await setPaused(false);
  const r = await call('click', { tab, selector: '#b' });
  assert.ok(r.ok, r.text);
  assert.deepEqual(await page.evaluate("log.splice(0).filter((e) => !e.startsWith('dragleave'))"), ['mousedown card', 'dragstart card', 'dragend card', ...HAND]);
});

test('a page that crashes in the middle of a drag takes the drag with it', async () => {
  for (const by of ['claude', 'user']) {
    const tab = await newTab(`/drag?crash-${by}`, { active: true });
    await ok('evaluate', { tab, expression: 'console.log("before the end")' });
    const running = call('drag', { tab, from: { selector: '#card' }, to: { selector: '#there' }, steps: 100 });
    const page = await pageOf(tab);
    await until(() => page.evaluate("log.includes('dragstart card')"), 'the drag to begin');
    await sw.evaluate('self.trace.calls = [], 1');
    page.send('Page.crash').catch(() => {});
    const r = await running;
    assert.match(r.text, /The drag stopped after \d+ of 100 steps; the mouse button was not released/);
    const from = Date.now();
    assert.match((await call('click', { tab, selector: '#b' })).text, /^The page in tab \d+ has crashed/);
    assert.match((await call('read_page', { tab })).text, /^The page in tab \d+ has crashed/);
    assert.match(await ok('console_messages', { tab }), /before the end/);
    assert.ok(Date.now() - from < 2000, `${Date.now() - from} ms`);
    if (by === 'claude') assert.match(await ok('navigate', { tab, action: 'reload' }), /^Loaded /);
    else {
      await ui.evaluate(`chrome.tabs.reload(${tab}).then(() => true)`);
      await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.status === 'complete')`), 'the page to load again');
    }
    assert.deepEqual(await clickByHand(await pageOf(tab)), HAND);
    assert.match(await ok('click', { tab, selector: '#b' }), /^Clicked button/);
    // There was nothing to cancel. (But the debugging session of that drag takes no more mouse events: it is not kept for the next page.)
    const calls = await sw.evaluate('self.trace.calls');
    assert.ok(!calls.some((c) => /dragCancel/.test(c)), calls.join(', '));
  }
});

test('a call that comes while the drag of a tab taken away is still being ended waits for that', async () => {
  const tab = await newTab('/drag?waits', { active: true });
  const page = await pageOf(tab);
  const running = call('drag', { tab, from: { selector: '#card' }, to: { selector: '#there' }, steps: 100 });
  await until(() => page.evaluate("log.includes('dragstart card')"), 'the drag to begin');
  await hold('.*dragCancel');
  const pausing = setPaused(true);
  await held();
  const resuming = setPaused(false);
  await running;
  await sleep(100);
  await letGo();
  await Promise.all([pausing, resuming]);
  const [a, b] = await Promise.all([call('click', { tab, selector: '#b' }), call('find', { tab, selector: '#b' })]);
  for (const r of [a, b]) assert.ok(r.ok, r.text);
  assert.deepEqual(await page.evaluate("log.splice(0).filter((e) => !e.startsWith('dragleave'))"), ['mousedown card', 'dragstart card', 'dragend card', ...HAND]);

  // The same for a tab taken out and put straight back, without waiting for anything.
  await newTab(); // keeps the group
  const again = call('drag', { tab, from: { selector: '#card' }, to: { selector: '#there' }, steps: 100 });
  await until(() => page.evaluate("log.includes('dragstart card')"), 'the drag to begin');
  await hold('.*dragCancel');
  await outAndBack(tab);
  await held();
  const click = call('click', { tab, selector: '#b' });
  await sleep(100);
  assert.ok(!(await page.evaluate("log.includes('mousedown b')")), 'it waits');
  await letGo();
  assert.match((await again).text, /The drag stopped after \d+ of 100 steps|but stopped after \d+ of 100 steps/);
  const c = await click;
  assert.ok(c.ok, c.text);
  assert.deepEqual(await page.evaluate("log.splice(0).filter((e) => !e.startsWith('dragleave'))"), ['mousedown card', 'dragstart card', 'dragend card', ...HAND]);
});

test('a drag that is stopped right before the button is let go counts as stopped; one whose page has gone does not', async () => {
  const tab = await newTab('/drag?release', { active: true });
  const page = await pageOf(tab);
  const events = () => page.evaluate("log.splice(0).filter((e) => !e.startsWith('dragleave'))"); // (on its way there)
  await call('find', { tab, selector: '#card' });
  // The release waits for a check of the tab's sharing, and the user pauses then.
  await sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    const send = s.send;
    s.send = function (m, p, o) {
      if (m === 'Input.dispatchMouseEvent' && p.type === 'mouseReleased') { delete s.send; s.scopeCheck = new Promise((r) => { self.letGo = () => { s.scopeCheck = null; r(); }; }); self.atRelease = true; }
      return send.call(this, m, p, o);
    };
  })()`);
  const running = call('drag', { tab, from: { selector: '#card' }, to: { selector: '#there' } });
  await until(() => sw.evaluate('self.atRelease === true'), 'the release');
  await setPaused(true);
  await sw.evaluate('self.letGo(); delete self.atRelease; delete self.letGo;');
  await running;
  await until(() => page.evaluate("log.includes('dragend card')"), 'the end of the drag');
  assert.deepEqual(await events(), ['mousedown card', 'dragstart card', 'dragend card']);
  await setPaused(false);
  assert.equal((await call('click', { tab, selector: '#b' })).code, null);
  assert.deepEqual(await events(), ['mousedown b', 'mouseup b']);
  // (Should the answer to the release be what the pause cut off, one cancel too many goes out: nothing comes of it.)
  await sw.evaluate(`chrome.debugger.sendCommand({ tabId: ${tab} }, 'Input.dispatchDragEvent', { type: 'dragCancel', x: 60, y: 30, data: { items: [], dragOperationsMask: 1 } }).then(() => 1)`);
  assert.deepEqual(await events(), []);

  // The page goes away in the middle of the drag.
  const second = call('drag', { tab, from: { selector: '#plain' }, to: { selector: '#there' }, steps: 100 });
  await until(() => page.evaluate("log.includes('mousedown plain')"), 'the drag to begin');
  await page.evaluate("location.href = '/drag?next'").catch(() => {});
  await second;
  await setPaused(true);
  await setPaused(false);
  await sw.evaluate('self.trace.calls = [], true');
  assert.equal((await call('click', { tab, selector: '#b' })).code, null);
  const sent = await sw.evaluate('self.trace.calls');
  assert.ok(sent.includes('debugger.attach'), 'a new session');
  assert.ok(!sent.some((c) => /dispatchDragEvent/.test(c)), sent.join(', '));
});

test('a page that has crashed: every call says so at once, and loading it again brings it back', async () => {
  const tab = await newTab('/form?crashes', { active: true });
  const crashed = `The page in tab ${tab} has crashed, so there is nothing to look at or act on. Load it again with navigate (action: "reload").`;
  await ok('evaluate', { tab, expression: 'console.log("before the end")' }, S(17));
  const running = call('evaluate', { expression: 'new Promise(() => {})', timeout_ms: 20_000 }, S(17));
  await until(() => sw.evaluate(`self.cctether.existingSession(${tab})?.busy === 1`), 'the call to run');
  const kill = async () => { const page = await pageOf(tab); page.send('Page.crash').catch(() => {}); await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.status === 'unloaded')`), 'the page to crash'); };
  await kill();
  assert.equal((await running).text, `${crashed} What was running may already have taken effect.`);
  const from = Date.now();
  for (const [tool, args] of [['read_page', {}], ['click', { selector: '#go' }], ['press_key', { key: 'Tab' }], ['screenshot', {}], ['evaluate', { expression: '1' }], ['wait_for', { text: 'Go' }]]) {
    assert.equal(await fails(tool, args, S(17), 'no_tab'), crashed, tool);
  }
  assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms`);
  assert.match(await ok('console_messages', {}, S(17)), /before the end/);
  assert.match(await ok('navigate', { action: 'reload' }, S(17)), /^Loaded .*\/form\?crashes \(HTTP 200\): "Form"$/);
  assert.match(await ok('click', { selector: '#go' }, S(17)), /^Clicked button "Go"/);

  // It crashed while cctether was not there. That shows only after a while, but then it is known.
  // The debugger that had been attached to the page without a process hears nothing of the next one: it is not kept.
  const hears = async (word) => {
    await ok('evaluate', { expression: `console.log(${js(word)})` }, S(17));
    assert.match(await ok('console_messages', {}, S(17)), new RegExp(word));
  };
  for (const [tool, args] of [['evaluate', { expression: '1' }], ['find', { selector: '#go' }], ['wait_for', { text: 'never there', timeout_ms: 20_000 }], ['console_messages', {}], ['network_requests', {}]]) {
    await ok('navigate', { action: 'reload', timeout_ms: 10_000 }, S(17));
    await setPaused(true);
    await setPaused(false);
    await kill();
    await shorterWaits((ms) => (ms === 5000 ? 300 : ms));
    const t0 = Date.now();
    if (args.expression || args.selector || args.text) assert.equal(await fails(tool, args, S(17), 'no_tab'), crashed, tool);
    else await ok(tool, args, S(17)); // (what has been recorded can still be read)
    assert.ok(Date.now() - t0 < 6000, `${tool}: ${Date.now() - t0} ms`);
    await shorterWaits(null);
    await ui.evaluate(`chrome.tabs.reload(${tab})`);
    await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.status === 'complete')`), 'the user to have loaded it again');
    await hears(`after ${tool}`);
  }
  await kill();
  assert.equal(await fails('find', { selector: '#go' }, S(17), 'no_tab'), crashed);
  assert.match(await ok('navigate', { action: 'reload', timeout_ms: 10_000 }, S(17)), /^Loaded .*\/form\?crashes/);
  await ok('find', { selector: '#go' }, S(17));
  await hears('loaded by cctether');
});

test('a page that crashes while something is waited for: said at once', async () => {
  const tab = await newTab('/form?waits', { active: true });
  const running = call('wait_for', { tab, text: 'never there', timeout_ms: 20_000 }, S(17));
  await until(() => sw.evaluate(`self.cctether.existingSession(${tab})?.busy > 0`), 'the call to run');
  await sleep(300);
  const from = Date.now();
  (await pageOf(tab)).send('Page.crash').catch(() => {});
  const r = await running;
  assert.equal(r.code, 'no_tab', r.text);
  assert.match(r.text, new RegExp(`^The page in tab ${tab} has crashed`));
  assert.ok(Date.now() - from < 3000, `${Date.now() - from} ms`);
});

test('a page that crashes while it loads: said at once; and a slow address is not called a crash because of the page before', async () => {
  const tab = await newTab('/plain?before', { active: true });
  const crashed = new RegExp(`The page in tab ${tab} has crashed`);
  const kill = async (path) => {
    await until(() => ui.evaluate(`chrome.tabs.get(${tab}).then((t) => t.url.endsWith(${js(path)}))`), 'the page to come');
    (await pageOf(tab)).send('Page.crash').catch(() => {});
  };
  for (const args of [{}, { wait_for: { text: 'not there' } }]) {
    const path = `/loading?${args.wait_for ? 'waits' : 'plain'}`;
    const running = call('navigate', { tab, url: base + path, timeout_ms: 20_000, ...args }, S(18));
    await kill(path);
    const from = Date.now();
    assert.match((await running).text, crashed);
    assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms`);
    // The page that is there has crashed, the one that is asked for only takes long.
    const slow = await ok('navigate', { url: `${base}/never`, timeout_ms: 1000 }, S(18));
    assert.match(slow, /^Still loading after 1000 ms: there is no answer yet/);
    await ok('navigate', { url: `${base}/plain?${path.slice(9)}` }, S(18));
  }
  const opening = call('open_tab', { url: `${base}/loading?opened`, active: true }, S(18));
  let id;
  await until(async () => { id = await ui.evaluate("chrome.tabs.query({}).then((all) => all.find((t) => t.url.endsWith('/loading?opened'))?.id)"); return id; }, 'the new tab');
  (await pageOf(id)).send('Page.crash').catch(() => {});
  assert.match((await opening).text, /But the page crashed while it was loading\. Load it again with navigate \(action: "reload"\)\./);
  await ui.evaluate(`chrome.tabs.remove(${id}).then(() => 1)`);
});

/** The worker crashes; what the user clicks next is what starts the new one. (It has no TRACE.) */
async function crash(clicks) {
  const helper = await browser.cdp.attach((await browser.cdp.send('Target.createTarget', { url: 'about:blank' })).targetId);
  await helper.send('ServiceWorker.enable');
  await sw.evaluate('self.beforeCrash = true');
  await helper.send('ServiceWorker.stopAllWorkers');
  await clicks();
  sw = await until(async () => {
    const w = await browser.extensionWorker(EXT_ID, 2000).catch(() => null);
    return w && (await w.evaluate('self.beforeCrash === undefined').catch(() => false)) && w;
  }, 'the new worker', 15_000);
  await helper.detach();
}

test('the worker crashes while a page asks "Leave site?": closing the tab again does not skip the question', async () => {
  const kept = () => sw.evaluate("chrome.storage.session.get('closingTabs').then((s) => s.closingTabs)");
  const asked = async (path) => {
    const id = await newTab(path);
    await ok('type', { tab: id, selector: '#a', text: 'draft' }, S(16));
    const p = await pageOf(id);
    await p.send('Page.enable');
    await fails('close_tab', { tab: id }, S(16), 'dialog_open');
    return [id, p];
  };
  const [tab, page] = await asked('/unsaved?crash');
  const [gone, goner] = await asked('/unsaved?goes');
  await crash(() => ui.evaluate("chrome.runtime.sendMessage({ type: 'tabInfo' })"));
  assert.match(await fails('close_tab', { tab }, S(16), 'busy'), new RegExp(`^Not done: Chrome was asked to close tab ${tab} before, and it is still open: the page may be asking the user whether to leave\\.`));
  // The user lets the other one go: nothing is kept of it.
  assert.deepEqual(await kept(), [tab, gone]);
  await goner.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
  await until(async () => (await kept()).length === 1, 'the closed tab to be forgotten');
  await page.send('Page.handleJavaScriptDialog', { accept: false }); // the user stays
  assert.equal(await page.evaluate('a.value'), 'draft');
  assert.match(await fails('close_tab', { tab }, S(16), 'dialog_open'), /the page asks "Leave site\?"/);
  assert.match(await ok('handle_dialog', { tab, accept: true }, S(16)), /The tab was closed\.$/);
  await until(async () => (await kept()).length === 0, 'the closed tab to be forgotten');
});

test('the worker crashes: its tabs are let go of, and sessions keep their current tab', async () => {
  const [a, b] = [await newTab('/form?a'), await newTab('/form?b')];
  // At most 100 sessions: the one whose last call is longest ago is forgotten.
  await sw.evaluate(`(async () => {
    const use = (n, args) => self.cctether.onCall('find', { selector: '#go', ...args }, { session: 'crash-session-' + n });
    for (let n = 1; n <= 100; n++) await use(n, { tab: n % 2 ? ${a} : ${b} });
    await use(1, {});
    await use(101, { tab: ${b} });
  })()`);
  const kept = async (n) => where(`crash-session-${n}`);
  await show(await ui.evaluate('chrome.tabs.getCurrent().then((t) => t.id)'));
  assert.match(await fails('read_page', {}, 'crash-session-2', 'no_tab'), /^2 tabs are shared and none of them is the current tab/);
  assert.deepEqual([await kept(1), await kept(3), await kept(4), await kept(101)], ['a', 'a', 'b', 'b']);
  // Used both; used both and closed the one it used last.
  const c = await newTab('/form?c');
  for (const [session, tabs] of [['crash-both', [a, b]], ['crash-closed', [a, b, c]]]) for (const tab of tabs) await where(session, { tab });
  await ok('close_tab', { tab: c }, 'crash-closed');
  const several = async () => {
    await show(a);
    for (const session of ['crash-both', 'crash-closed']) {
      assert.match(await fails('read_page', {}, session, 'no_tab'), new RegExp(`uses more than one tab \\(tab ${a}, tab ${b}\\)`), session);
    }
  };
  await several();

  assert.deepEqual([await attached(a), await attached(b)], [true, true]);
  await crash(async () => {
    await setPaused(true); // it counts at once
    assert.deepEqual([await attached(a), await attached(b)], [false, false]);
  });
  assert.equal(await sw.evaluate('self.cctether.getSettings().paused'), true);
  await fails('read_page', {}, 'crash-session-1', 'paused');
  // Two clicks before it has even read the settings: the last one counts.
  await crash(() => Promise.all([setPaused(false), setPaused(true)]));
  assert.equal(await sw.evaluate('self.cctether.getSettings().paused'), true);
  await crash(() => Promise.all([setPaused(true), setPaused(false)]));
  assert.equal(await sw.evaluate('self.cctether.getSettings().paused'), false);
  assert.deepEqual([await kept(1), await kept(3), await kept(4), await kept(101)], ['a', 'a', 'b', 'b']);
  await several();
});
