// End-to-end tests for typing: `type` into everything that can have the focus (fields, dates,
// editable areas, code editors, terminals, and what isn't for text at all), `clear`, press_key,
// and what select_option says when the page opens a dialog.
//
// The code editor and the terminal are small pages that take input the way the real ones do
// (fixtures/pages/code-editor.html, terminal.html).
// Run: node --test test/e2e/keyboard.test.mjs

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchChrome } from './lib/chrome.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = join(HERE, '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const js = JSON.stringify;

let browser;
let sw;
let server;
let base;

const page = (title, body) => `<!doctype html><title>${title}</title><body style="margin:20px;font:14px sans-serif">${body}`;
const PAGES = {
  '/locked': page('Locked', `
    <label>Day <input id="ro" readonly value="2026-12-24"></label> <textarea id="rot" aria-label="Terms" readonly>terms</textarea>
    <label>Seen <input id="rod" type="date" readonly value="2026-12-24"></label>
    <label>Colour <input id="col" type="color" value="#336699"></label> <label>Volume <input id="vol" type="range" value="80"></label>
    <label>News <input id="cb" type="checkbox" value="yes"></label> <button id="btn" value="v1" onclick="log.push('pressed')">Go</button>
    <label id="for">Letter <input id="cb2" type="checkbox" value="yes"></label> <label id="for2" for="btn"><span id="word">Go on</span></label>
    <label id="lab">Inner <input id="inner" readonly value="keep"></label> <input id="until" aria-label="Until" readonly onfocus="setTimeout(() => { this.readOnly = false; })">
    <input id="turns" aria-label="Turns" onfocus="setTimeout(() => { this.type = 'date'; })"> <div id="late" contenteditable aria-label="Late" onkeydown="if (event.key === 'a') this.contentEditable = false">old</div>
    <script>const log = []; for (const t of ['focusin', 'input', 'change', 'click']) addEventListener(t, (e) => log.push(t + ':' + e.target.id));
      const values = () => [...document.querySelectorAll('input,textarea,button')].map((e) => e.value).join('|');</script>`),
  '/dates': page('Dates', `
    ${['date', 'time', 'datetime-local', 'month', 'week'].map((t) => `<input id="${t}" type="${t}" aria-label="${t}">`).join(' ')}
    <input id="asks" type="date" aria-label="Asks" onchange="confirm('Move it?')">
    <script>const log = []; for (const t of ['input', 'change']) addEventListener(t, (e) => log.push(t + ':' + e.target.id + '=' + e.target.value));
      // As React does: it notices only what doesn't go through the element's own setter.
      const own = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); const el = document.getElementById('date'); let hooked = 0;
      Object.defineProperty(el, 'value', { get() { return own.get.call(this); }, set(v) { hooked++; own.set.call(this, v); } });</script>`),
  // Editable areas of all sorts. A placeholder that is part of the area, as in Slate and CodeMirror 6.
  '/rich': page('Rich', `
    <div id="plain" contenteditable aria-label="Plain"><p>Hello <b>world</b></p><p>two</p></div>
    <div id="hint" contenteditable aria-label="Hint"><p>old text</p></div>
    <div id="stubborn" contenteditable aria-label="Stubborn">stays</div>
    <div id="takes" contenteditable aria-label="Takes">cell text</div>
    <div id="moves" contenteditable aria-label="Moves">first</div>
    <div id="box" style="height:100px;overflow:auto;position:relative"><div style="height:9000px;position:absolute;width:1px"></div><iframe id="frame" srcdoc="<div contenteditable aria-label=Framed>old</div>"></iframe></div>
    <div id="nobox" contenteditable aria-label="No box"><span style="display:contents">stays too</span></div>
    <div id="fixed" contenteditable aria-label="Fixed"><img alt="" width="20" height="20" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>
    <div id="pic" contenteditable aria-label="Pic"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>
    <script>
      const node = hint.firstChild;
      const placeholder = Object.assign(document.createElement('span'), { contentEditable: 'false', textContent: 'Write a comment', style: 'position:absolute;opacity:.4' });
      hint.addEventListener('input', () => { if (hint.textContent.replace('Write a comment', '')) placeholder.remove(); else hint.prepend(placeholder); });
      for (const el of [nobox, fixed]) el.addEventListener('beforeinput', (e) => { if (e.inputType.startsWith('delete')) e.preventDefault(); });
      stubborn.addEventListener('beforeinput', (e) => { if (e.inputType.startsWith('delete')) e.preventDefault(); });
      let cells = 9; // what the page behind "Takes" does with the keys
      takes.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'a') { e.preventDefault(); takes.dataset.all = 1; } if (e.key === 'Backspace') { e.preventDefault(); cells = takes.dataset.all ? 0 : cells - 1; } });
      moves.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'a') getSelection().selectAllChildren(plain); if ((e.ctrlKey || e.metaKey) && e.key === 'a') e.preventDefault(); });
    </script>`),
  '/numbers': page('Numbers', `<input id="n" type="number" aria-label="N"> <input id="tags" aria-label="Tags" value="half">
    <script>let gone = 0; tags.addEventListener('selectionchange', () => { if (tags.selectionEnd > tags.selectionStart) tags.value = ''; }); tags.addEventListener('keydown', (e) => { if (e.key === 'Backspace' && !tags.value) gone++; });</script>`),
  '/framed': page('Framed', `<iframe id="f" title="Mail" src="/mail" style="width:400px;height:120px"></iframe>`),
  '/mail': '<!doctype html><title>Mail</title><body contenteditable>Dear all</body>',
  // Two that keep their EditContext up to date: a text drawn on a canvas, and a sheet, where select-all is about the cells.
  '/context-kept': page('Kept', `
    <canvas id="note" tabindex="0" role="textbox" aria-label="Note" width="90" height="60"></canvas> <canvas id="cells" tabindex="0" role="textbox" aria-label="Cells" width="90" height="60"></canvas>
    <script>
    const sheet = { cells: ['Ford', 'Volvo'], all: false };
    const note = document.getElementById('note'); const cells = document.getElementById('cells');
    for (const [el, text] of [[note, 'old note'], [cells, 'Ford']]) { el.editContext = new EditContext({ text, selectionStart: text.length, selectionEnd: text.length }); }
    note.addEventListener('keydown', (e) => { const c = note.editContext; if ((e.ctrlKey || e.metaKey) && e.key === 'a') c.updateSelection(0, c.text.length); if (e.key === 'Backspace') { c.updateText(c.selectionStart, c.selectionEnd, ''); c.updateSelection(c.selectionStart, c.selectionStart); } });
    cells.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'a') sheet.all = true; if (e.key === 'Backspace') { sheet.cells = sheet.cells.map((c, i) => (sheet.all || !i ? '' : c)); cells.editContext.updateText(0, 9, ''); } });</script>`),
  // What has the focus but is no text field: keys do things to the cells and rows.
  '/cells': page('Cells', `
    <table id="grid" role="grid" tabindex="0" aria-label="Sheet"><tr><td>Ford</td><td>Volvo</td></tr><tr><td>10</td><td>11</td></tr></table>
    <ul id="list" role="listbox" tabindex="0" aria-label="Files"><li>one</li><li>two</li></ul>
    <script>const all = {}; for (const [box, parts] of [[grid, 'td'], [list, 'li']]) box.addEventListener('keydown', (e) => {
      const items = [...box.querySelectorAll(parts)];
      if ((e.ctrlKey || e.metaKey) && e.key === 'a') { all[box.id] = true; e.preventDefault(); }
      if (e.key === 'Backspace') for (const x of all[box.id] ? items : items.slice(0, 1)) x.textContent = '';
    });</script>`),
  // Sheets that keep the focus on a helper: it holds what the cell says, selected, so that copying works.
  // One is beside the page, one can be seen. Select-all is about the cells there.
  '/sheet': page('Sheet', `
    <table id="t"><tr><td>Ford</td><td>Volvo</td></tr></table>
    <div id="off" contenteditable aria-label="Off" style="position:absolute;left:-9999px;width:50px;height:20px">Ford</div>
    <div id="seen" contenteditable aria-label="Seen">Ford</div>
    <textarea id="copy" aria-label="Copy" style="position:fixed;left:0;top:0;width:1px;height:1px;padding:0;border:0">Ford</textarea>
    <script>const keys = []; const cells = [...t.querySelectorAll('td')]; let all = false;
      for (const el of [off, seen, copy]) {
        el.addEventListener('focus', () => { if (el === copy) el.select(); else getSelection().selectAllChildren(el); });
        el.addEventListener('keydown', (e) => {
          keys.push(e.key);
          if ((e.ctrlKey || e.metaKey) && e.key === 'a') { all = true; e.preventDefault(); }
          if (e.key === 'Backspace') { for (const c of all ? cells : [cells[0]]) c.textContent = ''; if (el !== copy) e.preventDefault(); }
        });
      }</script>`),
  // As Google Docs does it: the text is drawn on a canvas, and the keys go to an empty editable area in a frame beside the page.
  '/docs': page('Docs', `<canvas id="c" width="400" height="100" style="border:1px solid"></canvas>
    <iframe id="f" title="Keys" style="position:absolute;left:-10000px;top:0;width:1px;height:1px;border:0"></iframe>
    <script>let doc = 'old text'; const d = f.contentDocument; d.body.innerHTML = '<div contenteditable role="textbox" aria-label="Document"></div>';
      const e = d.body.firstChild; c.addEventListener('mousedown', (x) => { x.preventDefault(); e.focus(); });
      e.addEventListener('beforeinput', (x) => { x.preventDefault(); doc += x.data ?? ''; });</script>`),
  // Editors of their own make, on the browser's EditContext: one draws its text into the page, one on a canvas.
  '/context': page('Context', `
    <div id="dom" tabindex="0" role="textbox" aria-label="Own">old text</div>
    <canvas id="can" tabindex="0" role="textbox" aria-label="Drawn" width="300" height="60" style="border:1px solid"></canvas>
    <script>const keys = []; const texts = { can: 'secret plan' };
      for (const el of [dom, can]) {
        const c = new EditContext(); el.editContext = c; let all = false;
        const show = (t) => { if (el === dom) dom.textContent = t; else texts.can = t; };
        const get = () => (el === dom ? dom.textContent : texts.can);
        c.addEventListener('textupdate', (e) => { show(all ? e.text : get() + e.text); all = false; });
        el.addEventListener('keydown', (e) => { keys.push(el.id + ':' + e.key); if ((e.ctrlKey || e.metaKey) && e.key === 'a') all = true; if (e.key === 'Backspace') { show(all ? '' : get().slice(0, -1)); all = false; } });
      }</script>`),
  '/password': page('Password', `
    <label>Old <input id="old" type="password" value="hunter2-old"></label>
    <label>Shown <input id="shown" type="password" value="hunter2-shown" oninput="this.type = 'text'"></label>
    <label>Sealed <input id="sealed" type="password" value="hunter2-sealed" readonly></label>
    <label>Code <input id="code" autocomplete="section-a new-password" value="hunter2-code"></label>
    <label>Stuck <input id="stuck" type="password" value="hunter2-stuck" onkeydown="if (event.key === 'Backspace') event.preventDefault()" onchange="this.value = 'hunter2-again'"></label>`),
  '/asks': page('Asks', `
    <label>Plan <select id="plan"><option>Free</option><option>Paid</option></select></label>
    <label>Name <input id="name" value="Ada"></label> <label>Note <input id="note"></label> <label>Code <input id="code" value="x1"></label>
    <script>let changes = 0;
      plan.addEventListener('change', () => { changes++; confirm('Change the plan?'); });
      document.getElementById('name').addEventListener('keydown', (e) => { if (e.key === 'Backspace') alert('Deleting?'); });
      note.addEventListener('input', () => alert('Got it'));
      code.addEventListener('keydown', (e) => { if (e.key === 'Backspace') e.preventDefault(); });
      code.addEventListener('change', () => alert('Changed'));</script>`),
  // Clearing the field moves the focus on, or takes the field away.
  '/moves-on': page('Moves on', `<input id="one" aria-label="One" value="precious"> <input id="none" aria-label="None"> <input id="two" aria-label="Two">
    <script>one.addEventListener('input', () => { if (one.value) return; if (wait) setTimeout(() => two.focus(), wait); else two.focus(); }); let wait = 0; none.addEventListener('focus', () => setTimeout(() => two.focus(), 30));</script>`),
  // A key leads to another page, which counts what still comes.
  '/leaves': page('Leaves', `<input id="a" aria-label="Go" onkeydown="location.href = '/arrives'; for (const end = performance.now() + 20; performance.now() < end;) { /* busy */ }">`),
  '/arrives': page('Arrives', `<script>let got = 0; addEventListener('keydown', () => { got++; });</script>`),
  '/slow': page('Slow', `
    <input id="a" aria-label="Slow"> <textarea id="b" aria-label="Slower"></textarea>
    <script>let presses = 0; const wait = (ms) => { for (const end = performance.now() + ms; performance.now() < end;) { /* busy */ } };
      a.addEventListener('keydown', () => { presses++; wait(300); }); b.addEventListener('input', () => wait(3500));</script>`),
  '/rows': `<!doctype html><title>Rows</title><style>body { margin: 0 } .row { height: 50px }</style>
    ${Array.from({ length: 100 }, (_, i) => `<div class="row"><button id="b${i + 1}">Edit ${i + 1}</button></div>`).join('')}
    <div id="dot" style="position:fixed;right:0;top:0;width:20px;height:20px;background:red"></div>
    <script>let n = 0; (function f() { dot.style.top = (n++ % 300) + 'px'; requestAnimationFrame(f); })();</script>`,
};

before(async () => {
  server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (PAGES[pathname]) { res.end(PAGES[pathname]); return; }
    // Another site: the frame of a page that is opened as "localhost" itself.
    if (pathname === '/other-site') { res.end(page('Outer', `<iframe id="x" style="width:700px;height:380px" src="http://localhost:${server.address().port}/${searchParams.get('p')}"></iframe>`)); return; }
    res.end(await readFile(join(HERE, 'fixtures', 'pages', basename(pathname))).catch(() => ''));
  });
  await new Promise((r) => { server.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome({ extensions: [EXT], headless: process.env.CCTETHER_HEADED !== '1' });
  sw = await browser.extensionWorker(EXT_ID);
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

// ---- helpers -----------------------------------------------------------------------------------

let tab; // the one of this test

/** startedAt: ms ago that the call is said to have reached the extension. */
async function call(tool, args = {}, ago = 0) {
  const r = await sw.evaluate(`self.cctether.runTool(${js(tool)}, ${js({ tab, ...args })}, { startedAt: Date.now() - ${ago} })
    .then((r) => ({ text: r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n') }), (e) => ({ code: e.code, text: e.message }))`);
  return { ok: !r.code, code: null, ...r };
}
async function ok(tool, args, ago) {
  const r = await call(tool, args, ago);
  assert.ok(r.ok, `${tool} ${js(args).slice(0, 200)} failed: ${r.code}: ${r.text}`);
  return r.text;
}
async function fails(tool, args, code, ago) {
  const r = await call(tool, args, ago);
  assert.ok(!r.ok, `${tool} ${js(args).slice(0, 200)} should fail, but: ${r.text}`);
  assert.equal(r.code, code, r.text);
  return r.text;
}
/** Open a page of this server in a shared tab: in the background, as Claude does. */
async function open(path) {
  tab = Number((await ok('open_tab', { tab: undefined, url: path.startsWith('http') ? path : base + path })).match(/tab (\d+)/)[1]);
}
afterEach(async () => {
  if (tab) await sw.evaluate(`chrome.tabs.remove(${tab}).catch(() => {}).then(() => true)`);
  tab = null;
});
const inPage = async (expression) => JSON.parse((await ok('evaluate', { expression })).match(/<untrusted-page-content>\n([\s\S]*)\n<\/untrusted-page-content>/)[1]);

const CODE = `export default {
  async fetch(request) {
    if (request.url === "/a") {
      return new Response("(ok)", { status: 200 });
    }
  },
};
`;

// ---- what can't be written ----------------------------------------------------------------------

test('what can\'t be written is refused before anything is touched, however it got the focus', async () => {
  await open('/locked');
  const was = await inPage('values()');
  const hints = {
    ro: /^textbox "Day" is read-only .*click it and choose there\)\. Nothing was cleared or typed\.$/, rot: /^textbox "Terms" is read-only/, rod: /^date "Seen" is read-only/,
    col: /^color "Colour" takes no text: set its value with evaluate/, vol: /^slider "Volume" takes no text: use press_key/, cb: /^checkbox "News" takes no text: click it/, btn: /^button "Go" takes no text: click it/,
  };
  for (const [id, hint] of Object.entries(hints)) {
    for (const clear of [true, false]) assert.match(await fails('type', { selector: `#${id}`, text: '20', clear }, 'no_element'), hint);
  }
  assert.deepEqual(await inPage('log'), ['focusin:ro', 'focusin:rot', 'focusin:rod'], 'what never takes text is not even focused');
  // Without a target: whatever has the focus. And through what is around it.
  for (const [id, hint] of Object.entries(hints)) {
    await inPage(`document.getElementById('${id}').focus(), 1`);
    for (const clear of [true, false]) assert.match(await fails('type', { text: '20', clear }, 'no_element'), hint);
  }
  assert.match(await fails('type', { selector: '#lab', text: 'x', clear: true }, 'no_element'), /^textbox "Inner" is read-only/);
  // A label, or something in it, of what a click would switch or press.
  for (const [sel, hint] of [['#for', /^checkbox "Letter" takes no text/], ['#for2', /^button "Go.*" takes no text/], ['#word', /^button "Go.*" takes no text/]]) {
    await inPage('log.length = 0');
    assert.match(await fails('type', { selector: sel, text: 'x' }, 'no_element'), hint);
    assert.deepEqual(await inPage('[cb2.checked, ...log]'), [false], sel);
  }
  assert.equal(await inPage('values()'), was);
  // It can't be written any more once select-all was pressed: found out before Backspace.
  assert.match(await fails('type', { selector: '#late', text: 'new', clear: true }, 'no_element'), /^Stopped before clearing: (the focus moved from .*Late.* to nothing|.*Late.* is something else now than when it got the focus)\./);
  assert.equal(await inPage('late.textContent'), 'old');
  // What the focus makes of it counts: one that is read-only until then, one that turns into a date field.
  assert.match(await ok('type', { selector: '#until', text: 'me' }), /Its value is now "me"\.$/);
  assert.match(await ok('type', { selector: '#turns', text: '2026-02-03', clear: true }), /^Set date "Turns" to "2026-02-03"\. Its value is now "2026-02-03"\.$/);
  // Nothing to write, only Enter: that works on a button as before.
  assert.match(await ok('type', { selector: '#btn', text: '', submit: true }), /Pressed Enter\./);
  assert.ok((await inPage('log')).includes('pressed'));
});

test('date and time fields take a whole value, and keep the old one if the format is wrong', async () => {
  await open('/dates');
  const values = { date: '1990-05-17', time: '18:30', 'datetime-local': '2026-12-24T18:30', month: '2026-12', week: '2026-W52' };
  for (const [id, v] of Object.entries(values)) {
    assert.equal(await ok('type', { selector: `#${id}`, text: v }), `Set ${id} "${id}" to "${v}". Its value is now "${v}".`);
    assert.deepEqual(await inPage('log.splice(0)'), [`input:${id}=${v}`, `change:${id}=${v}`]);
    const wrong = await fails('type', { selector: `#${id}`, text: '17/05/1990', clear: true }, 'bad_args');
    assert.match(wrong, new RegExp(`^${id} "${id}" was left as it was: it takes (YYYY|HH).*, like .*${v.length > 7 ? '-' : ''}`));
    assert.equal(await inPage(`document.getElementById('${id}').value`), v);
  }
  assert.equal(await inPage('hooked'), 0, 'the setter the page put on its field was not used');
  assert.deepEqual(await inPage('log'), []);
  // Without a target; replaced as a whole with `clear` or without; emptied.
  await inPage('document.getElementById("date").focus(), 1');
  assert.match(await ok('type', { text: '1991-06-18', clear: true }), /^Set date "date" to "1991-06-18"\./);
  assert.match(await ok('type', { text: '1992-07-19' }), /Its value is now "1992-07-19"\./);
  assert.match(await ok('type', { text: '', clear: true }), /^Cleared date "date"\. Its value is now ""\./);
  // The page asks something when it changes.
  assert.match(await ok('type', { selector: '#asks', text: '2026-01-02', submit: true }), /^Set date "Asks" to "2026-01-02"\. Enter was not pressed\. It opened a JavaScript confirm dialog saying "Move it\?"/);
  await ok('handle_dialog', { accept: true });
  assert.equal(await inPage('asks.value'), '2026-01-02');
});

// ---- editable areas -------------------------------------------------------------------------------

test('an editable area is cleared by keys only, and never said to be empty when it is not', async () => {
  await open('/rich');
  assert.equal(await ok('type', { selector: '#plain', text: 'new', clear: true }), 'Typed 3 characters into textbox "Plain" (after clearing it). Its value is now "new".');
  assert.equal(await inPage('plain.innerText.trim()'), 'new');
  // Its own nodes stay the page's: what only looks like text left (a placeholder) is not removed by force.
  assert.match(await ok('type', { selector: '#hint', text: '', clear: true }), /^Typed 0 characters into textbox "Hint" \(after clearing it\)/);
  assert.equal(await inPage('placeholder.isConnected && hint.innerText.includes("Write a comment")'), true);
  assert.match(await ok('type', { selector: '#hint', text: 'mine', clear: true }), /^Typed 4 characters into textbox "Hint" \(it was empty already\)\. Its value is now "mine"\./);
  assert.equal(await inPage('placeholder.isConnected'), false);
  assert.match(await ok('type', { selector: '#pic', text: 'gone', clear: true }), /\(after clearing it\)/);
  assert.equal(await inPage('pic.querySelectorAll("img").length'), 0, 'a picture is something to clear');

  // One that deletes nothing keeps its text, and nothing is typed behind it.
  assert.match(await fails('type', { selector: '#stubborn', text: 'new', clear: true }, 'no_element'), /^Could not clear textbox "Stubborn": it still shows something after select-all and Backspace, .* Nothing was typed\./);
  assert.equal(await inPage('stubborn.textContent'), 'stays');
  // The same where the text is in something without a box of its own, or there is only a picture.
  for (const [id, name] of [['nobox', 'No box'], ['fixed', 'Fixed']]) {
    assert.match(await fails('type', { selector: `#${id}`, text: 'new', clear: true }, 'no_element'), new RegExp(`^Could not clear textbox "${name}": it still shows something`));
  }
  assert.deepEqual(await inPage('[nobox.textContent, fixed.innerText.trim(), fixed.children.length]'), ['stays too', '', 1]);
  // One whose page takes select-all for something else: Backspace would delete all of that.
  for (const args of [{ selector: '#takes' }, {}]) {
    assert.match(await fails('type', { ...args, text: 'new', clear: true }, 'no_element'), /^Could not clear textbox "Takes": the select-all keys did not select its text .* Nothing was deleted or typed\./);
  }
  assert.deepEqual(await inPage('[cells, takes.textContent]'), [9, 'cell text']);
  // The selection ends up in another area.
  assert.match(await fails('type', { selector: '#moves', text: 'x', clear: true }, 'no_element'), /^(Could not clear|Stopped before clearing)/);
  assert.deepEqual(await inPage('[moves.textContent, plain.innerText.trim()]'), ['first', 'new']);
});

test('an editor whose whole page is editable, in a frame: with a target and with the focus only', async () => {
  await open('/framed');
  assert.match(await ok('type', { selector: 'body[contenteditable]', text: 'Hi', clear: true }), /\(after clearing it\)\. Its value is now "Hi"\./);
  assert.match(await ok('type', { text: ' you' }), /^Typed 4 characters into textbox in frame "Mail"\. Its value is now "Hi you"\./);
  assert.match(await ok('type', { text: 'Bye', clear: true }), /\(after clearing it\)\. Its value is now "Bye"\./);
});

test('clear leaves alone what is no text field: cells, a list', async () => {
  await open('/cells');
  const was = await inPage('[grid.innerText, list.innerText]');
  for (const [sel, name] of [['#grid', 'focusable "Ford Volvo 10 11"|focusable "Sheet"'], ['#list', 'focusable "Files"']]) {
    for (const args of [{ selector: sel }, {}]) { // named, then as what has the focus
      const why = await fails('type', { ...args, text: 'x', clear: true }, 'no_element');
      assert.match(why, new RegExp(`^(${name}) is not a text field, so cctether can't tell what clear would delete there .* Nothing was cleared or typed\\.`));
    }
  }
  assert.deepEqual(await inPage('[grid.innerText, list.innerText]'), was);
  assert.match(await ok('type', { selector: '#list', text: 'x' }), /Note: it is not a text field/);
});

test('clear never takes the cells of a sheet for the text of the helper that has the focus', async () => {
  await open('/sheet');
  // Its text was selected before the select-all keys were pressed: that they selected it is not what that says.
  assert.match(await fails('type', { selector: '#seen', text: 'x', clear: true }, 'no_element'), /^Could not clear textbox "Seen": the select-all keys did not select its text .* Nothing was deleted or typed\./);
  assert.deepEqual((await inPage('keys.splice(0)')).filter((k) => k.length > 1 && !/Control|Meta/.test(k)), [], 'no Backspace');
  // One that can't be seen: what the page shows is not its text. Not one key.
  for (const args of [{ selector: '#off' }, {}]) {
    assert.match(await fails('type', { ...args, text: 'x', clear: true }, 'no_element'), /^cctether can't read what textbox "Off" shows, .* Nothing was cleared or typed\. Use press_key: Control\+A \(.*\), look at a screenshot to see what is selected, then Backspace, then type without clear\.$/);
  }
  assert.deepEqual(await inPage('[keys, t.innerText, off.textContent]'), [[], 'Ford\tVolvo', 'Ford']);
  // A field is emptied as before, but the answer says that this is all it says.
  assert.equal(await ok('type', { selector: '#copy', text: 'x', clear: true }), 'Typed 1 character into textbox "Copy" (after clearing it; this field can\'t be seen itself, so take a screenshot of what the page shows). Its value is now "x".');
  await ok('close_tab', { tab });

  await open('/docs');
  await ok('click', { selector: '#c' });
  assert.match(await fails('type', { text: 'new', clear: true }, 'no_element'), /^cctether can't read what textbox "Document" in frame "Keys" shows/);
  assert.equal(await inPage('doc'), 'old text', 'not mixed with the new one');
  assert.match(await ok('type', { text: ' and more' }), /^Typed 9 characters into textbox "Document"/);
  assert.equal(await inPage('doc'), 'old text and more');
});

test('a target that has several fields in it: the answer names the one that was cleared and typed into', async () => {
  await open('/password');
  await inPage("document.body.id = 'all', document.querySelector('label').insertAdjacentHTML('beforebegin', '<div id=box><input aria-label=One value=1><input id=two aria-label=Two value=2></div>'), two.focus(), 1");
  assert.equal(await ok('type', { selector: '#box', text: 'x', clear: true }), 'Typed 1 character into textbox "Two" (after clearing it). Its value is now "x".');
});

test('clear when the text is selected already, and what a field shows but does not tell', async () => {
  await open('/rich');
  await inPage('plain.focus(), getSelection().selectAllChildren(plain), 1');
  assert.equal(await ok('type', { text: 'new', clear: true }), 'Typed 3 characters into textbox "Plain" (after clearing it). Its value is now "new".');
  await inPage('plain.innerHTML = "&nbsp;&nbsp;", 1');
  assert.match(await ok('type', { selector: '#plain', text: 'x', clear: true }), /\(after clearing it\)\. Its value is now "x"\./);
  // Scrolled away, in the page or in a box or a frame in it: it is still what the page shows.
  for (const away of ['document.body.style.height = "9000px", scrollTo(0, 5000)', 'box.append(plain), plain.focus(), box.scrollTop = 5000', 'frame.contentDocument.body.firstChild.focus(), box.scrollTop = 5000']) {
    await inPage(`plain.textContent = 'old', plain.focus(), ${away}, 1`);
    assert.match(await ok('type', { text: 'x', clear: true }), /^Typed 1 character into textbox "(Plain|Framed)".* \(after clearing it\)\. Its value is now "x"\./, away);
  }
  // Empty ones that have hardly a box of their own until there is text in them.
  for (const style of ['', 'display:inline-block', 'display:flex;width:0']) {
    await inPage(`document.querySelector('h1')?.remove(), plain.insertAdjacentHTML('beforebegin', '<h1><span id=title contenteditable aria-label=Title style="${style}"></span></h1>'), 1`);
    assert.equal(await ok('type', { selector: '#title', text: 'Mine', clear: true }), 'Typed 4 characters into textbox "Title" (it was empty already). Its value is now "Mine".', style);
  }
  // A number field with half a number in it says that it is empty.
  await open('/numbers');
  await ok('type', { selector: '#n', text: '12e' });
  assert.deepEqual(await inPage('[n.value, n.validity.badInput]'), ['', true]);
  assert.equal(await ok('type', { selector: '#n', text: '', clear: true }), 'Typed 0 characters into spinbutton "N" (after clearing it). Its value is now "".');
  assert.equal(await inPage('n.validity.badInput'), false);
  // One that empties itself when its text is selected: Backspace would go on to what is before it.
  assert.match(await ok('type', { selector: '#tags', text: 'x', clear: true }), /^Typed 1 character into textbox "Tags" \(it was empty already\)\./);
  assert.equal(await inPage('gone'), 0);
});

// ---- code editors -----------------------------------------------------------------------------------

test('a code editor is really emptied, whichever hidden input it has and however that got the focus', async () => {
  for (const kind of ['ta', 'ec']) {
    await open(`/code-editor.html?${kind}`);
    const label = '"Editor content" (Monaco code editor)';
    assert.equal(await ok('type', { selector: '.inputarea, .native-edit-context', text: 'const a = 1;', clear: true }), `Typed 12 characters into textbox ${label} (after clearing it).`, kind);
    assert.equal(await inPage('doc'), 'const a = 1;');
    // Through the box around it, which needs a click.
    assert.equal(await ok('type', { selector: '#ed', text: 'two', clear: true }), `Typed 3 characters into textbox ${label} (after clearing it).`);
    assert.equal(await inPage('doc'), 'two');
    // Whatever has the focus.
    assert.equal(await ok('type', { text: 'x' }), `Typed 1 character into textbox ${label}.`);
    assert.equal(await inPage('doc'), 'twox');
    assert.equal(await ok('type', { text: '', clear: true }), `Typed 0 characters into textbox ${label} (after clearing it).`);
    assert.equal(await inPage('doc'), '');
    await ok('close_tab', { tab });

    // Read-only, which nothing on the element tells: neither cleared nor typed, and it says so.
    await open(`/code-editor.html?${kind}&ro`);
    assert.match(await fails('type', { selector: '.inputarea, .native-edit-context', text: 'x', clear: true }, 'no_element'), /^Could not clear textbox "Editor content" .*: it still shows something .* it may be read-only\. Nothing was typed\./);
    assert.deepEqual(await inPage('log.filter((l) => /typed|paste/.test(l))'), []);
    assert.match(await ok('type', { text: 'x' }), /^Sent 1 character to textbox "Editor content" .*, but the lines it shows are the same as before, so it may be read-only .* Take a screenshot\.$/);
    // Its hidden input does tell (Ace, CodeMirror 5): then no key is pressed at all.
    if (kind === 'ta') {
      await inPage("document.querySelector('.inputarea').readOnly = true, log.length = 0");
      assert.match(await fails('type', { selector: '#ed', text: 'x', clear: true }, 'no_element'), /belongs to a code editor that is read-only now\. Nothing was cleared or typed\.$/);
      assert.deepEqual(await inPage('log.filter((l) => /key|typed|paste/.test(l))'), []);
    }
    await ok('close_tab', { tab });
  }
});

test('several lines go into Monaco as one paste, with nothing added', async () => {
  for (const kind of ['ta', 'ec']) {
    await open(`/code-editor.html?${kind}`);
    await ok('click', { selector: '#ed' });
    assert.equal(await ok('type', { text: CODE, clear: true, submit: true }), `Pasted ${CODE.length} characters (7 lines) into textbox "Editor content" (Monaco code editor) (after clearing it) as one block; it shows the last line. Pressed Enter.`, kind);
    assert.equal(await inPage('doc'), `${CODE}\n`);
    assert.deepEqual((await inPage('log')).slice(-4), ['all', 'backspace', `paste ${CODE.length}`, 'typed 1']);
    // Where the cursor is, and instead of what is selected.
    await inPage('doc = "a(b)c"; from = 2; to = 3; draw(), 1');
    await ok('type', { text: '{\n  1' });
    assert.equal(await inPage('doc'), 'a({\n  1)c');
    // One line is typed: that opens suggestions, and closes brackets like the user's typing.
    await ok('type', { text: '{' });
    assert.equal(await inPage('doc'), 'a({\n  1{})c');
    // Over a bracket that is there: typed, though the lines look the same.
    assert.match(await ok('type', { text: '}' }), /^Sent 1 character to .*the text only went over a bracket the editor had added/);
    await ok('close_tab', { tab });

    await open(`/code-editor.html?${kind}&ro`);
    const was = await inPage('doc');
    assert.match(await fails('type', { selector: '#ed', text: CODE, submit: true }, 'no_element'), /^Handed \d+ characters to .* as one paste, but the lines it shows are the same as before, so it may be read-only\. Take a screenshot before you try again\.$/);
    assert.equal(await inPage('doc'), was);
    assert.ok(!(await inPage('log')).includes('typed 1'), 'Enter was not pressed');
    await ok('close_tab', { tab });

    // One that leaves a paste to the browser: typed, and it says what that can do.
    await open(`/code-editor.html?${kind}&nopaste`);
    assert.match(await ok('type', { selector: '#ed', text: 'if (a) {\n  b();\n}', clear: true }), /^Typed 17 characters into .*\(after clearing it\)\. It did not take a paste, so this went in like typing: it may have indented the lines itself or added brackets\.$/);
    assert.match(js(await inPage('log')), /"paste 17","typed \d+"/);
    await ok('close_tab', { tab });
  }
});

test('a code editor in a tab that is not drawn: no word about read-only, and no error for what may have gone in', async () => {
  await open('/code-editor.html?ec&still');
  await ok('click', { selector: '#ed' });
  // Chrome draws no frame of it (its window is covered, or the computer is busy).
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); const { lib } = s; s.lib = (fn, ...a) => (fn === 'drawn' ? Promise.resolve(false) : lib.call(s, fn, ...a)); })()`);
  assert.equal(await ok('type', { text: '\n// a\n// b' }), `Sent 10 characters to textbox "Editor content" (Monaco code editor). cctether can't read what it shows now: take a screenshot.`);
  assert.equal(await ok('type', { text: '!' }), `Sent 1 character to textbox "Editor content" (Monaco code editor). cctether can't read what it shows now: take a screenshot.`);
  assert.equal(await inPage('doc'), 'function f() {\n  one();\n}\n// a\n// b!');
  assert.match(await fails('type', { text: 'x', clear: true }, 'no_element'), /^Pressed the select-all keys and Backspace in textbox "Editor content" .*, but the page is not being drawn, so cctether can't see whether it is empty now\. Nothing was typed\. Take a screenshot\.$/);
});

test('an editor of its own make with an EditContext: cleared if what it shows can be read, else refused', async () => {
  await open('/context');
  assert.equal(await ok('type', { selector: '#dom', text: 'new', clear: true }), 'Typed 3 characters into textbox "Own" (after clearing it).');
  assert.equal(await inPage('dom.textContent'), 'new');
  await inPage('keys.length = 0');
  assert.match(await fails('type', { selector: '#can', text: 'new', clear: true }, 'no_element'), /^cctether can't read what textbox "Drawn" shows, so it could not check that clear works there\. Nothing was cleared or typed\./);
  assert.deepEqual(await inPage('[keys, texts.can]'), [[], 'secret plan']);
  assert.match(await ok('type', { selector: '#can', text: '!' }), /^Sent 1 character to textbox "Drawn"\. cctether can't read what it shows now: take a screenshot\.$/);
  assert.equal(await inPage('texts.can'), 'secret plan!');
  await ok('close_tab', { tab });

  // What the EditContext holds and has selected counts, if the editor keeps it up to date.
  await open('/context-kept');
  assert.equal(await ok('type', { selector: '#note', text: 'new', clear: true }), 'Sent 3 characters to textbox "Note" (after clearing it). cctether can\'t read what it shows now: take a screenshot.');
  assert.equal(await inPage('note.editContext.text'), 'new');
  assert.match(await fails('type', { selector: '#cells', text: 'x', clear: true }, 'no_element'), /^Could not clear textbox "Cells": the select-all keys did not select its text .* Nothing was deleted or typed\./);
  assert.deepEqual(await inPage('sheet.cells'), ['Ford', 'Volvo']);
});

// ---- terminals ---------------------------------------------------------------------------------------

test('a terminal gets key presses, in both its modes: everything arrives, line breaks as Enter', async () => {
  const lines = Array.from({ length: 12 }, (_, i) => `echo ${i} "it's (é 中文)" | grep x\n`).join('');
  for (const mode of ['', '?sr']) {
    await open(`/terminal.html${mode}`);
    assert.equal(await ok('type', { selector: '#t', text: 'ls\t/tmp\npwd', submit: true }), 'Sent 11 characters to textbox "Terminal input" (terminal) as key presses (1 line break as Enter, 1 tab as the Tab key). '
      + "cctether can't see what the program in the terminal did with them: take a screenshot. Pressed Enter.", mode);
    assert.equal(await inPage('got'), 'ls\t/tmp\rpwd\r');
    await inPage('got = "", 1');
    const long = `${lines}${'x'.repeat(230)}`;
    assert.match(await ok('type', { text: long }), new RegExp(`^Sent ${[...long].length} characters to textbox "Terminal input" \\(terminal\\) as key presses \\(12 line breaks as Enter\\)`));
    assert.equal(await inPage('got'), long.replaceAll('\n', '\r'));
    // Windows line ends are one Enter each; control characters go through.
    await inPage('got = "", 1');
    await ok('type', { text: 'a\r\nb\u0003\u001b[A\u007f' });
    assert.equal(await inPage('got'), 'a\rb\u0003\u001b[A\u007f');
    await inPage('got = "", 1');
    assert.match(await ok('type', { text: '' }), /^Typed 0 characters into textbox "Terminal input" \(terminal\)\.$/);
    // What can't be pressed, or takes too long, or makes no sense there: not one key.
    assert.match(await fails('type', { text: 'ok 😀' }, 'bad_args'), /^Nothing was typed\. .* can't carry emoji/);
    assert.match(await fails('type', { text: 'x'.repeat(2001) }, 'bad_args'), /at most 2000 characters per call \(this has 2001\)/);
    assert.match(await fails('type', { text: 'x', clear: true }, 'bad_args'), /clear does nothing\. Nothing was typed\. Press Control\+U .* with press_key, then type without clear\.$/);
    assert.equal(await inPage('got'), '');
    await ok('close_tab', { tab });
  }
});

test('typing into a terminal stops when the focus moves, the page changes, a dialog opens or time runs out, and says how far it got', async () => {
  const text = `${'a'.repeat(150)}\n${'b'.repeat(150)}`;
  const stopped = async (when, code, ago = 0) => {
    await open('/terminal.html');
    await ok('click', { selector: '#t' });
    await inPage(`onData = () => { ${when} }, 1`);
    return fails('type', { text }, code, ago);
  };
  // The first 100 are sent before it is looked at again: those of them that came after the change may have gone elsewhere.
  assert.match(await stopped("if (got.length === 40) document.getElementById('other').focus();", 'no_element'),
    /^Stopped typing: the focus moved from textbox "Terminal input" to textbox "Other"\. .* 100 of 301 characters had been sent as key presses, the last 100 of them perhaps not to the terminal\. Look at the terminal \(screenshot\) before you send the rest\.$/);
  assert.equal(await inPage("got.length + document.getElementById('other').value.length"), 100);
  // A line break ends a batch, as it is what makes programs do things: nothing of the second line is sent.
  assert.match(await stopped("if (got.endsWith('\\r')) document.getElementById('other').focus();", 'no_element'), /151 of 301 characters had been sent as key presses, the last 51/);
  assert.equal(await inPage("document.getElementById('other').value"), '');
  // Also when it happens with the very last characters.
  assert.match(await stopped("if (got.length === 301) document.getElementById('other').focus();", 'no_element'), /301 of 301 characters had been sent as key presses, the last 50/);
  assert.match(await stopped("if (got.endsWith('\\r')) location.href = '/cells';", 'stale_ref'), /^The page navigated .* 151 of 301 characters had been sent as key presses/);
  await stopped("if (got.length === 20) ta.readOnly = true;", 'no_element');
  assert.ok((await inPage('got.length')) <= 100);

  await open('/terminal.html');
  await ok('click', { selector: '#t' });
  await inPage("onData = () => { if (got.endsWith('\\r')) alert('Bell'); }, 1");
  assert.match(await ok('type', { text, submit: true }), /^Typing into textbox "Terminal input" \(terminal\) stopped: 151 of 301 characters had been sent as key presses\. Look at the terminal before you send the rest\. Enter was not pressed\. It opened a JavaScript alert dialog saying "Bell"/);
  await ok('handle_dialog', { accept: true });
  assert.equal(await inPage('got.length'), 151);

  // Something comes up while cctether makes sure that the tab is still shared, right before the keys: none is sent.
  await open('/terminal.html');
  await ok('click', { selector: '#t' });
  await sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); const input = s.input;
    s.input = function (...a) { s.input = input; s.scopeCheck = new Promise((r) => setTimeout(r, 300)).then(() => { s.scopeCheck = null; s.dialog = { type: 'alert', message: 'Hm' }; }); return input.apply(s, a); }; return true; })()`);
  assert.match(await fails('type', { text }, 'dialog_open'), /^(?!.*(150|100) of 301)/);
  await sw.evaluate(`self.cctether.existingSession(${tab}).dialog = null, true`);
  assert.equal(await inPage('got.length'), 0);

  // 28 s after a call reached the extension nothing more is sent: here that is in three seconds, and
  // a key takes 10 ms. (Or, on a busy computer, a batch isn't answered in the time left.)
  await open('/terminal.html?slow=10');
  await ok('click', { selector: '#t' });
  const late = await fails('type', { text: 'c'.repeat(800) }, 'timeout', 25_000);
  const n = Number(late.match(/^(?:Stopped typing: the time for this call ran out, as the page answers slowly|The page did not answer within .*)\. +(\d+) of 800 characters had been sent as key presses\. Look at the terminal \(screenshot\) before you send the rest\.$/)?.[1]);
  assert.ok(n > 0 && n < 800, late);
  await sleep(1500);
  assert.equal(await inPage('got.length'), n, 'exactly what it says, and nothing afterwards');
});

// ---- frames cctether can't see into ---------------------------------------------------------------------

test('several lines into a frame of another site: a warning about code editors and terminals', async () => {
  await open('/other-site?p=code-editor.html');
  await ok('click', { x: 200, y: 100 });
  assert.match(await ok('type', { text: 'a\nb' }), /can't check where the text went .* take a screenshot\. If it is a code editor, it may have indented the lines itself or added brackets\. If it is a terminal, the line breaks may be missing: .* press_key\.$/);
  assert.match(await ok('type', { text: 'one line' }), /take a screenshot\.$/);
});

// ---- passwords ------------------------------------------------------------------------------------------

test('no answer ever shows what a password field holds', async () => {
  await open('/password');
  const said = [];
  for (const id of ['old', 'shown', 'sealed', 'code', 'stuck']) {
    for (const args of [{ text: 'X' }, { text: 'Y', clear: true }, { text: '', clear: true }]) {
      if (id === 'shown') await inPage('shown.type = "password", shown.value = "hunter2-shown"');
      said.push((await call('type', { selector: `#${id}`, ...args })).text);
      said.push((await call('type', args)).text);
    }
  }
  said.push(await ok('press_key', { key: 'Tab' }));
  // Also when the page shows it: a button made an ordinary field of it, or it never was another. Read in every way.
  await open('/password');
  await inPage(`document.body.insertAdjacentHTML('beforeend', '<input id="dots" style="-webkit-text-security: disc" value="hunter2-dots"><input id="big" autocomplete="Current-Password" value="hunter2-big"><textarea id="combo" role="combobox" autocomplete="new-password">hunter2-combo</textarea>'), 1`);
  const looks = [['read_page', { mode: 'interactive' }], ['find', { selector: 'input, textarea' }], ['read_page', { mode: 'html', selector: 'input:not([type=password])' }], ['read_page', { mode: 'html' }]];
  await ok('read_page', { mode: 'interactive' });
  await inPage(`document.querySelectorAll('[type=password]').forEach((e) => { e.type = 'text'; e.setAttribute('value', e.value); }), 1`);
  for (const [tool, args] of looks) said.push(await ok(tool, args));
  assert.match(said.at(-3), /value="\(12 characters, hidden\)"/);
  said.push((await call('select_option', { selector: '#combo', value: 'x' })).text);
  assert.equal(said.length, 36);
  assert.match(said[0], /^Typed 1 character into textbox "Old"\.$/);
  for (const t of said) assert.doesNotMatch(t, /hunter2(?!-again'")/); // (that is the page's own code)
});

// ---- time ---------------------------------------------------------------------------------------------------

test('press_key stops pressing in time, and says how often it pressed', async () => {
  await open('/slow');
  await ok('click', { selector: '#a' });
  // Each key takes 0.3 s; 25 s after the call began no other is pressed: here that is in two seconds.
  const t = await ok('press_key', { key: 'ArrowDown', repeat: 50 }, 23_000);
  const n = Number(t.match(/^Pressed ArrowDown (\d+) times, not 50: the page answers so slowly that the time for this call ran out\. Look at the page before you press it again\. Focus is on textbox "Slow"\.$/)[1]);
  assert.ok(n > 1 && n < 15, t);
  await sleep(1000);
  assert.equal(await inPage('presses'), n);
  assert.equal(await ok('press_key', { key: 'ArrowDown', repeat: 3 }), 'Pressed ArrowDown 3 times. Focus is on textbox "Slow".');
  assert.equal(await ok('press_key', { key: 'ArrowDown' }), 'Pressed ArrowDown. Focus is on textbox "Slow".');
});

test('press_key doesn’t go on in the page that a key has led to', async () => {
  await open('/leaves');
  await ok('click', { selector: '#a' });
  const t = await ok('press_key', { key: 'ArrowDown', repeat: 50 });
  const n = Number(t.match(/^Pressed ArrowDown (\d+) times?, not 50: then the page was on its way to another one, which the rest was not meant for\. .*\/arrives/)?.[1]);
  assert.ok(n < 50, t);
  await sleep(300);
  // (One can be on its way when the page changes.)
  assert.ok(await inPage('got') <= 1, `${await inPage('got')} keys in the other page`);
});

test('what a field held is gone if clearing worked and typing did not: the answer says so, and only then', async () => {
  await open('/moves-on');
  assert.match(await fails('type', { selector: '#one', text: 'new', clear: true }, 'no_element'),
    /^Stopped while clearing: the focus moved from textbox "One" to textbox "Two"\. .* Backspace had been pressed with everything in textbox "One" selected, so what it held is most likely gone\.$/);
  // Right between the two: cctether has seen that it is empty.
  const beforeReady = (code) => sw.evaluate(`(() => { const s = self.cctether.existingSession(${tab}); const lib = s.lib;
    s.lib = async function (name, ...a) { if (name === 'checkReady') { s.lib = lib; ${code}; await new Promise((r) => setTimeout(r, 500)); } return lib.call(s, name, ...a); }; return true; })()`);
  await inPage("one.value = 'precious', wait = 400");
  await beforeReady('');
  assert.match(await fails('type', { selector: '#one', text: 'new', clear: true }, 'no_element'),
    /^Stopped before typing: the focus moved from textbox "One" to textbox "Two"\. .* What textbox "One" held before is gone: it had been cleared by then\.$/);
  assert.deepEqual(await inPage('[one.value, two.value]'), ['', '']);
  await beforeReady('');
  assert.doesNotMatch(await fails('type', { selector: '#none', text: 'new', clear: true }, 'no_element'), /is gone|cleared by then/);
  // Taken away from cctether right then.
  await inPage("one.value = 'precious', wait = 9999");
  await beforeReady(`chrome.tabs.ungroup(${tab})`);
  const taken = await fails('type', { selector: '#one', text: 'new', clear: true }, 'not_shared');
  assert.match(taken, /What the field held before is gone: it had been cleared by then\. Whether the new text went in is not known\./);
  assert.doesNotMatch(taken, /One/); // nothing of the page any more
});

test('text that the page takes long to take in: it may still arrive, so read the field first', async () => {
  await open('/slow');
  // (About a second is left, and then the one kept for the answer.)
  const t = await fails('type', { selector: '#b', text: 'line\nline' }, 'timeout', 26_500);
  assert.match(t, /^The page did not answer within \d s while the text went into textbox "Slower"\. All of it may still arrive .*: wait a moment and read the field before you type anything again\.$/);
  await sleep(3500);
  assert.equal(await inPage('b.value'), 'line\nline');
});

test('keys that scroll a tab in the background have scrolled it when the answer comes', async () => {
  await open('/rows');
  const at = [];
  for (const key of ['PageDown', 'PageDown', 'End', 'Home', 'PageDown', 'Home']) {
    await ok('press_key', { key });
    const y = await inPage('scrollY');
    await sleep(300);
    at.push([key, y, await inPage('scrollY')]);
  }
  for (const [key, y, later] of at) assert.equal(y, later, `${key}: still moving: ${js(at)}`);
  const [one, two, end, home] = at.map(([, y]) => y);
  assert.ok(one > 0 && two > one && end > two && home === 0, js(at));
});

// ---- dialogs ------------------------------------------------------------------------------------------------------

test('a dialog in between: the answer says what was done until then, and no more', async () => {
  await open('/asks');
  // The option is chosen by then: choosing it again would only make the page ask again.
  assert.match(await ok('select_option', { selector: '#plan', value: 'Paid' }),
    /^Tried to select "Paid" in select "Plan"\. It opened a JavaScript confirm dialog saying "Change the plan\?"\. .*call handle_dialog first .* Then check what is selected before you select anything again\.$/);
  await ok('handle_dialog', { accept: true });
  assert.deepEqual(await inPage('[plan.value, changes]'), ['Paid', 1]);

  const del = await ok('type', { selector: '#name', text: 'Bob', clear: true });
  assert.match(del, /^Selected everything in textbox "Name" and pressed Backspace\. Whether it is empty now is not known: .* Nothing was typed\. It opened a JavaScript alert/);
  await ok('handle_dialog', { accept: true });
  assert.equal(await inPage("document.getElementById('name').value"), '');

  assert.match(await ok('type', { selector: '#note', text: 'hi', submit: true }), /^Sent 2 characters to textbox "Note"\. Look at what it holds once the dialog is closed\. Enter was not pressed\. It opened a JavaScript alert/);
  await ok('handle_dialog', { accept: true });

  // Emptied by setting the value, as Backspace did nothing, and then the page's change handler asks.
  assert.match(await ok('type', { selector: '#code', text: 'y', clear: true }), /^Emptied textbox "Code"\. .* Nothing was typed\. It opened a JavaScript alert dialog saying "Changed"/);
  await ok('handle_dialog', { accept: true });
});
