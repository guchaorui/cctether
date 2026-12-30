// End-to-end tests for texts that must not come into the conversation (SPEC §5.2, 存进文件，和不出声的调用):
// `type` with a text from a file, `evaluate` whose text goes into a file, and handle_dialog after them.
// What counts is the whole answer that goes to the service: no six characters of the text in a row, in no
// spelling. And the other way round: other calls say what they always say.
// Run: node --test test/e2e/saving.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from './lib/chrome.js';
import { cctetherPageLib } from '../../extension/background/page-scripts.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = join(HERE, '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const js = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// All made up. An ordinary word and Chinese characters, too: nothing about a secret tells that it is one.
const KEY = 'sk_test_FAKE7Qm2Zr9XwLp4';
const SECRETS = [KEY, 'Sunshine!', '春暖花开大江东去'];
const LINES = 'FAKE-1x_Ab3dEf7hJ2\nFAKE-2x_Kq9zXw2vT\nFAKE-3x_Mn5pRs8uY';
const CAREFUL = 'Careful mode: text from the page is filtered. Secrets may still be visible.\n';
const SHOWS = '\nMind that the page may be showing the text, and a screenshot or read_page would bring it into this conversation. To check without that, use evaluate with a script that returns only true or false, or ask the user.';
const LEFT_OUT = ' (what it says is left out: a call with `file` or `save_as` has just run in this tab or the one that opened it, and its text could be in it)';
const LET_THEM = " If you can't tell what it asks, let the user answer it.";

const page = (body, script = '') => `<!doctype html><meta charset=utf-8><title>Page</title><body style="margin:20px;font:14px sans-serif">${body}<script>${script}</script>`;
const field = (attrs = '') => `<label>Token <input id=f ${attrs}></label>`;
const onEnter = (code) => page(field(), `f.onkeydown = (e) => { if (e.key === 'Enter') { ${code} } }`);
const PAGES = {
  plain: page(field()),
  // The field's name, or what is around it, says the text.
  name: page(`<input id=f aria-label=Token oninput="this.setAttribute('aria-label', 'Token ' + this.value)">`),
  id: page('<input id=f>', 'f.oninput = (e) => { e.target.className = e.target.id = e.target.value; }'),
  focus: page(`${field()}<div id=s></div>`, 'f.oninput = () => { s.innerHTML = "<button id=b></button>"; b.textContent = "Use " + f.value; b.focus(); }'),
  self: page('<div id=f contenteditable role=textbox aria-labelledby=f></div>'),
  rows: page(`<table>${['ann', 'bob', 'cy'].map((n) => `<tr><td>${n}</td><td><input aria-label=Token></td></tr>`).join('')}</table>`),
  // Where the page goes, and what its title says then.
  form: page(`<form action=/titled>${field('name=token')}</form>`),
  none: page(`<form action=/none>${field('name=token')}</form>`),
  push: onEnter('history.pushState(0, "", "/s/" + encodeURIComponent(f.value)); document.title = "Results for " + f.value;'),
  coded: onEnter('location = "/next?auth=" + btoa(unescape(encodeURIComponent("u:" + f.value)));'),
  begins: onEnter('location = "/next/" + f.value.toUpperCase().slice(0, 7);'),
  host: onEnter('location = "http://" + f.value.replace(/[^a-z0-9]/gi, "") + ".localhost:1/";'),
  hash: page(field(), 'f.oninput = () => { location.hash = "t=" + f.value; document.title = f.value; }'),
  // Dialogs.
  alert: page(field('oninput="alert(\'Saved \' + this.value)"')),
  soon: page(field('oninput="setTimeout(() => alert(this.value), 30)"')),
  prompt: page(field('oninput="prompt(\'Again?\', this.value)"')),
  confirm: onEnter('if (confirm("Use " + f.value + "?")) location = "/titled?token=" + f.value;'),
  chain: page(field('oninput="confirm(\'Sure?\'); alert(\'It was \' + this.value)"')),
  // Errors that nobody catches.
  throws: page(field('oninput="setTimeout(() => { JSON.parse(this.value + \'!\'); }, 100)"')),
  promise: page(field(), 'f.oninput = () => { Promise.reject({ token: f.value }); }'),
  worker: page(field(), 'f.oninput = () => { new Worker(URL.createObjectURL(new Blob(["throw new Error(" + JSON.stringify(f.value) + ")"]))); }'),
  remarks: page(field() + '<input type=number id=g>', 'f.oninput = () => { g.value = f.value; new Image().src = "/none?token=" + f.value; }'),
  gone: page(field(), 'f.oninput = () => { f.remove(); }'),
  both: page(field(), 'f.oninput = () => { open("/throws?token=" + f.value, "_blank", "noopener"); alert(f.value); }'),
  opens: page(`<form action=/throws target=_blank>${field('name=token')}</form>`),
};

let browser;
let sw;
let server;
let base;

before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const token = (url.searchParams.get('token') ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (url.pathname.startsWith('/p/')) return res.end(PAGES[url.pathname.slice(3)]);
    if (url.pathname.startsWith('/secret/')) return res.end(withSecret(SECRETS[Number(url.pathname.slice(8))]));
    if (url.pathname === '/slow') return;
    if (/^\/(code-editor|terminal)\.html$/.test(url.pathname)) return res.end(await readFile(join(HERE, 'fixtures', 'pages', url.pathname.slice(1))));
    if (url.pathname === '/none') res.statusCode = 404;
    if (url.pathname === '/throws') return res.end(page('', `throw new Error(${js(url.searchParams.get('token'))});`));
    res.end(`<!doctype html><title>${token ? `Results for ${token}` : 'Next page'}</title>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome({ extensions: [EXT] });
  sw = await browser.extensionWorker(EXT_ID);
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

/** What the service gets: { ok, code, text, data (all of it) }. */
const answer = (r) => (r.ok ? { ok: true, text: r.data.content.map((c) => c.text).join('\n'), data: r.data } : { ok: false, code: r.error.code, text: r.error.message, data: r.error });
const made = (tool, args, how = {}) => `self.cctether.onCall(${js(tool)}, ${js(args)}, ${js({ session: 's1', ...how })})`;
const call = async (tool, args, how) => answer(await sw.evaluate(made(tool, args, how)));
const ok = async (tool, args, how) => {
  const r = await call(tool, args, how);
  assert.ok(r.ok, `${tool} ${js(args)} failed: ${r.code}: ${r.text}`);
  return r.text;
};
const typed = (tab, text, more = {}) => call('type', { tab, ...(!more.ref && { selector: '#f' }), text, ...more }, { fromFile: true });
const save = (tab, expression, more = {}) => call('evaluate', { tab, expression, save: true, ...more });
const inWorker = (code) => sw.evaluate(`(async () => { ${code} })()`);
/** In the page itself, not by a tool. */
const inPage = (tab, expression) => inWorker(`return (await chrome.debugger.sendCommand({ tabId: ${tab} }, 'Runtime.evaluate', { expression: ${js(expression)}, returnByValue: true, awaitPromise: true })).result.value;`);
async function open(path, careful = false) {
  const text = await ok('open_tab', { url: `${base}${path}`, ...(careful && { careful: true }) });
  return Number(/\btab (\d+)/.exec(text)[1]);
}
const close = (tab) => inWorker(`await chrome.tabs.remove(${tab}).catch(() => {});`);

const backwards = (s) => [...s].reverse().join('');
/** Fails if six characters of the text in a row are in what a call says, in any case, backwards or as base64, or if a sentence can't be read. */
function clean(r, secret, what) {
  const all = js(r.data).toLowerCase();
  const forms = [secret, backwards(secret), Buffer.from(`u:${secret}`).toString('base64').slice(3), encodeURIComponent(secret)];
  for (const form of forms) for (const text of form.split('\n')) for (let i = 0; i + 6 <= text.length; i++) assert.ok(!all.includes(text.slice(i, i + 6).toLowerCase()), `${what}: ${js(text.slice(i, i + 6))} is in\n${r.text}`);
  assert.ok(!(secret.length < 9 && all.includes(secret)), `${what}: it is in\n${r.text}`);
  assert.doesNotMatch(r.text, /\uE000|[0-9a-f]{8}-[0-9a-f]{4}[<>]|\[object |\bundefined(?![,)])|NaN/, what);
  // Only cctether's words are left, and those are all there: no sentence is nothing but what was left out.
  for (const line of r.text.split('\n')) assert.match(line.replaceAll('‹hidden›', ''), /^$|[a-z]{2,}\W+[a-z]{2,}/i, `${what}: a line can't be read in\n${r.text}`);
  assert.doesNotMatch(r.text, /\(‹hidden›\)|[.!?] ‹hidden›(?:[.!?]|\s*$)/, `${what}: a sentence can't be read in\n${r.text}`);
}

test('a text from a file is in no answer, however the page repeats it', async () => {
  const cases = [
    ['plain'], ['name'], ['id'], ['self'], ['hash'], ['focus', { submit: true }], ['form', { submit: true }], ['none', { submit: true }], ['push', { submit: true }],
    ['coded', { submit: true }], ['begins', { submit: true }], ['host', { submit: true }], ['alert'], ['alert', { submit: true }], ['soon', { submit: true }], ['prompt'],
    ['confirm', { submit: true }], ['chain'], ['throws'], ['promise'],
  ];
  const said = {};
  for (const careful of [false, true]) {
    for (const [name, more = {}] of cases) {
      for (const secret of careful || !['name', 'form', 'host', 'coded', 'confirm', 'chain'].includes(name) ? [KEY] : SECRETS) {
        const what = `${name}${careful ? ', careful' : ''}`;
        const tab = await open(`/p/${name}`, careful);
        let r = await typed(tab, secret, more);
        clean(r, secret, what);
        assert.equal(r.text.startsWith(CAREFUL), careful, r.text);
        assert.equal(r.text.includes(SHOWS), /\bscreenshot|\bread_page|\blook at/i.test(r.text.replace(SHOWS, '')), r.text);
        if (secret === KEY && !careful) said[name] ??= r.text;
        for (let i = 0; /handle_dialog/.test(r.text); i++) {
          assert.ok(i < 3, `${what}: no end of dialogs`);
          assert.match(r.text, new RegExp(`${LEFT_OUT.replace(/[()]/g, '\\$&')}.*${LET_THEM}`), what);
          r = await call('handle_dialog', { tab, accept: true });
          assert.ok(r.ok, r.text);
          clean(r, secret, `${what}, its dialog`);
        }
        // Once more, with the names that the page has given things by now.
        if (!more.submit) clean(await typed(tab, secret, { clear: true, selector: 'input, [contenteditable]' }), secret, `${what}, again`);
        await close(tab);
      }
    }
  }
  assert.equal(said.plain, 'Typed 24 characters into textbox "‹hidden›". The field now holds exactly the text from the file.');
  assert.equal(said.form, 'Typed 24 characters into textbox "‹hidden›". Pressed Enter. The page navigated to ‹hidden› (HTTP 200): "‹hidden›".');
  assert.match(said.host, /Pressed Enter\. The page went to ‹hidden›, but that could not be loaded: net::ERR_UNSAFE_PORT\. ‹hidden› is the computer the browser runs on/);
  assert.match(said.focus, /^Stopped before pressing Enter \(the text was typed\): the focus moved from textbox "‹hidden›" to button "‹hidden›"\. Check the page \(read_page or screenshot\) before trying again\./);
  assert.match(said.confirm, /It opened a JavaScript confirm dialog \(what it says is left out/);
});

test('the same in editors and terminals', async () => {
  const cases = [
    ['/code-editor.html?ta', '#ed', LINES, {}, /^Pasted 54 characters \(3 lines\) into .* as one block; it shows the last line\.$/],
    ['/code-editor.html?ta&ro', '#ed', LINES, {}, /^Handed 54 characters to .* as one paste, but the lines it shows are the same as before, so it may be read-only\. Take a screenshot before you try again\./],
    ['/code-editor.html?ta&nopaste', '#ed', LINES, { submit: true }, /It did not take a paste, so this went in like typing: it may have indented the lines itself or added brackets\. Pressed Enter\.$/],
    ['/terminal.html', '#t', LINES, { submit: true }, /^Sent 54 characters to textbox "‹hidden›" \(terminal\) as key presses \(2 line breaks as Enter\)\. cctether can't see what the program in the terminal did with them: take a screenshot\. Pressed Enter\./],
    ['/terminal.html', '#t', `${KEY}\u{1F600}`, {}, /^Nothing was typed\. textbox "‹hidden›" \(terminal\) gets text as key presses, which can't carry emoji/],
    ['/terminal.html', '#t', KEY.repeat(6), {}, /^Stopped typing: the focus moved from textbox "‹hidden›" to textbox "‹hidden›"\. .* 100 of 144 characters had been sent as key presses/, 'onData = () => { if (got.length === 40) { other.setAttribute("aria-label", got); other.focus(); } }'],
    ['/terminal.html', '#t', LINES, {}, /^Typing into .* stopped: \d+ of 54 characters had been sent as key presses\. .*It opened a JavaScript alert dialog \(what it says is left out/, 'onData = () => { if (got.length === 28) alert(got); }'],
  ];
  for (const [path, selector, text, more, says, prepare] of cases) {
    const tab = await open(path);
    if (prepare) await ok('evaluate', { tab, expression: `${prepare}; 1` });
    const r = await typed(tab, text, { selector, ...more });
    clean(r, text.slice(0, 54), path);
    assert.match(r.text, says);
    await close(tab);
  }
});

test('how the field compares with the text is told truthfully, without a number', async () => {
  const same = 'The field now holds exactly the text from the file.';
  const space = 'The field now holds the text from the file, but some spaces or line breaks are different.';
  const more = 'The field now holds the text from the file and something else besides:';
  const cut = 'The field now holds only the beginning of the text from the file:';
  const other = 'What the field holds now is not the same as the text from the file:';
  const empty = 'The field holds nothing now,';
  const unknown = "Whether the field took the text can't be told:";
  const area = '<textarea id=f></textarea>';
  const rich = (attrs = '', inner = '') => `<div id=f contenteditable aria-label=Note ${attrs}>${inner}</div>`;
  const cases = [
    [field(), KEY, same], [field('type=password'), KEY, same], [area, LINES, same], [area, LINES.replaceAll('\n', '\r\n'), same], [area, `  ${KEY}  \n\n`, same],
    [field(), LINES, space], [field('type=email'), ' fake.user77@example.com ', space], [field('type=email'), 'fake@b\u00fccher.example', other], [field('type=url'), ' https://example.com/FAKE77 ', /same|space/],
    [field('type=number step=any'), '007.50', same], [field('type=number'), '1,234', other], [field('type=number'), '12e', unknown], [field('type=number'), KEY, unknown],
    [field('type=date'), '2031-07-19', same], [field('type=time'), '18:34:00', same],
    [field('value="old "'), KEY, more], [field('oninput="this.value = \'Bearer \' + this.value"'), KEY, more], [field('maxlength=10'), KEY, cut],
    [field('oninput="this.value = this.value.toUpperCase()"'), KEY, other], [field('oninput="this.value = this.value.match(/.{1,4}/g).join(\'-\')"'), KEY, other],
    [field('oninput="this.value = this.value.match(/.{1,4}/g).join(\' \')"'), KEY, space], [field('oninput="this.value = \'•\'.repeat(20) + this.value.slice(-4)"'), KEY, other],
    [field('oninput="this.value = \'\'"'), KEY, empty], [field('oninput="this.closest(\'label\').remove()"'), KEY, unknown], [field('style="text-transform:uppercase"'), KEY, same],
    [rich(), KEY, same], [rich(), LINES, same], [rich('', '<p><br></p>'), LINES, space], [rich('', 'old '), KEY, more], [rich('style="text-transform:uppercase"'), KEY, same],
    // What is shown and what is in it are not the same: letters in another case, a line break, something hidden.
    [rich('style="text-transform:uppercase" oninput="this.textContent = this.textContent.toLowerCase()"'), 'FAKEKEY77', other], [area, 'FAKE\rKEY77', space],
    [rich('oninput="this.querySelector(\'br\') || (this.innerHTML = this.textContent.slice(0, 5) + \'<br>\' + this.textContent.slice(5))"'), 'FAKEKEY77', space],
    [rich('oninput="this.querySelector(\'i\') || this.insertAdjacentHTML(\'beforeend\', \'<i hidden>x</i>\')"'), KEY, more],
    [rich('oninput="this.textContent = \'\'"'), KEY, empty], [rich('oninput="this.textContent = this.textContent.toUpperCase()"'), KEY, other], [rich(), 'FAKE  two   three\tfour ', space],
  ];
  const tab = await open('/p/plain');
  for (const [html, text, want] of cases) {
    await inPage(tab, `document.body.innerHTML = ${js(html)}; 1`);
    const r = await typed(tab, text);
    const told = r.text.split(/(?:Typed \d+ characters into|Set) [^.]*\. /)[1] ?? r.text;
    const what = `${html} with ${js(text)}: ${r.text}`;
    if (want instanceof RegExp) assert.ok([same, space].some((x) => told.startsWith(x)), what);
    else assert.ok(told.startsWith(want), what);
    assert.doesNotMatch(told, /\d/, what);
    // "Exactly" is only said if it is so.
    if (told.startsWith(same)) {
      const holds = await inPage(tab, `'value' in f ? f.value : f.textContent`);
      const is = text.replaceAll('\r\n', '\n');
      assert.ok(holds === (html.startsWith('<div') ? is.replaceAll('\n', '') : is), what);
    }
    clean(r, text.trim().split(/\s/)[0].padEnd(6, '\u0000'), what);
  }
  await close(tab);
});

test('dialogs and uncaught errors are quiet until three seconds after it, dialogs also as long as they go on, and then no more', async () => {
  const tab = await open('/p/chain');
  let r = await typed(tab, KEY);
  clean(r, KEY, 'the first dialog');
  // Any other call hears of it in the same way.
  r = await call('read_page', { tab });
  assert.equal(r.code, 'dialog_open');
  assert.match(r.text, /^A JavaScript confirm dialog \(what it says is left out: .*let the user answer it\.$/);
  await sleep(3500); // The user is asked. The next dialog comes right after this one is closed.
  r = await call('handle_dialog', { tab, accept: true });
  clean(r, KEY, 'the answer to the first dialog');
  assert.match(r.text, /^Accepted the confirm dialog\. A JavaScript alert dialog \(what it says is left out/);
  clean(await call('handle_dialog', { tab, accept: true }), KEY, 'the answer to the second dialog');
  await inPage(tab, `setTimeout(() => { throw new Error('early ${KEY}'); }, 0); setTimeout(() => { throw new Error('late one'); }, 3300); 1`);
  await sleep(3600);
  // By now this is a tab like any other.
  r = await call('evaluate', { tab, expression: `alert('Hello there')` });
  assert.equal(r.text, 'The expression opened a JavaScript alert dialog ("Hello there"), so its result is not available. The page is frozen until the dialog is closed: call handle_dialog.');
  r = await call('handle_dialog', { tab, accept: true });
  assert.match(r.text, /^Accepted the alert dialog "Hello there"\./);
  const said = await ok('console_messages', { tab, level: 'error' });
  clean({ text: '', data: said }, KEY, 'the console');
  const errors = said.split('\n').filter((l) => / error /.test(l));
  assert.equal(errors.length, 2, said);
  assert.match(errors[0], / error page: Uncaught error \(what it says is left out: a call with `file` or `save_as` had just run in this tab or the one that opened it, and its text could be in it\)$/);
  assert.match(errors[1], /Uncaught Error: late one/);
  await close(tab);
  // The user closes the first one, long after the call, and the next one comes.
  const by = await open('/p/chain');
  clean(await typed(by, KEY), KEY, 'the first dialog');
  await sleep(3300);
  await inWorker(`await chrome.debugger.sendCommand({ tabId: ${by} }, 'Page.handleJavaScriptDialog', { accept: true }); await new Promise((r) => setTimeout(r, 200));`);
  r = await call('read_page', { tab: by });
  assert.match(r.text, /^A JavaScript alert dialog \(what it says is left out/);
  assert.ok(!js(await inWorker(`return self.cctether.existingSession(${by}).dialog;`)).includes('FAKE'));
  clean(await call('handle_dialog', { tab: by, accept: true }), KEY, 'the dialog after that of the user');
  await close(by);
});

test('a dialog that is open for long, a pause meanwhile, and a tab opened by the page: hushed as long as that lasts, and not longer', async () => {
  const [chain, stays, last, opens] = [await open('/p/chain'), await open('/p/chain?stays'), await open('/p/alert?last'), await open('/p/opens')];
  const userOf = async (end) => {
    const { targetId } = (await browser.cdp.send('Target.getTargets')).targetInfos.find((t) => t.url.endsWith(end));
    const user = await browser.cdp.attach(targetId);
    await user.send('Page.enable');
    return user;
  };
  const [user, other] = [await userOf('?stays'), await userOf('?last')];
  await typed(chain, KEY);
  await typed(stays, KEY);
  await typed(last, KEY);
  await typed(opens, KEY, { submit: true });
  await sleep(3300);
  // What Chrome writes to the console while the dialog is open, and once more when cctether comes back.
  const at = Date.now();
  const tell = () => inWorker(`self.cctether.existingSession(${chain}).handleEvent('Log.entryAdded', { entry: { source: 'network', level: 'error', text: 'GET ${KEY}', timestamp: ${at} } });`);
  await tell();
  for (let i = 0; i < 2; i++) clean(await call('handle_dialog', { tab: chain, accept: true }), KEY, 'the answer');
  const child = await inWorker(`return (await chrome.tabs.query({})).find((t) => t.url.includes('/throws?')).id;`);
  await pause(true);
  await sleep(3300);
  await pause(false);
  await ok('console_messages', { tab: chain });
  await tell();
  const said = await ok('console_messages', { tab: chain });
  clean({ text: '', data: said }, KEY, 'the console');
  assert.match(said, /Message \(what it says is left out/);
  // In the tab with only one dialog the user closes it once cctether has given up asking the page. Three seconds later it is a tab like any other.
  const alone = call('read_page', { tab: last }).then(async (r) => {
    clean(r, KEY, 'the only dialog');
    await other.send('Page.handleJavaScriptDialog', { accept: true });
    await sleep(3300);
    return inWorker(`return self.cctether.existingSession(${last}).hushed();`);
  });
  // The other dialog is still open, and Chrome doesn't tell of it again. The user closes it only now, and the next one opens.
  clean(await call('read_page', { tab: stays }), KEY, 'the dialog that was open during the pause'); // (it takes longer than three seconds)
  await user.send('Page.handleJavaScriptDialog', { accept: true });
  await sleep(300);
  const r = await call('read_page', { tab: stays });
  clean(r, KEY, 'the dialog after that one');
  assert.match(r.text, /alert dialog \(what it says is left out/);
  clean(await call('handle_dialog', { tab: stays, accept: true }), KEY, 'the answer after the pause');
  await sleep(3300);
  await ok('evaluate', { tab: stays, expression: `setTimeout(() => alert('Hello'), 0); 1` });
  await sleep(200);
  assert.match((await call('read_page', { tab: stays })).text, /alert dialog saying "Hello"/);
  assert.equal(await alone, false);
  // A quiet call in the new tab is none in the one that opened it.
  await ok('read_page', { tab: opens });
  assert.ok((await save(child, `'x'`)).ok);
  assert.deepEqual(await inWorker(`return [${child}, ${opens}].map((t) => self.cctether.existingSession(t).hushed());`), [true, false]);
  for (const tab of [chain, stays, last, opens, child]) await close(tab);
});

test('a tab that was opened by one that is closed with its dialog still open is hushed for three more seconds', async () => {
  const opener = await open('/p/both');
  clean(await typed(opener, KEY), KEY, 'the dialog');
  const child = await inWorker(`return (await chrome.tabs.query({})).find((t) => t.url.includes('/throws?')).id;`);
  assert.equal((await call('read_page', { tab: opener })).code, 'dialog_open');
  await ok('read_page', { tab: child });
  const hushed = () => inWorker(`return self.cctether.existingSession(${child}).hushed();`);
  await sleep(3300);
  assert.equal(await hushed(), true);
  await close(opener);
  await sleep(3300);
  assert.equal(await hushed(), false);
  await close(child);
});

test('what keeps a tab hushed is let go of: a new call of the tab that opened it, a crash, a dialog that Chrome knows nothing of', async () => {
  const [opener, crashes, lost] = [await open('/p/opens'), await open('/p/alert'), await open('/p/alert')];
  await typed(opener, KEY, { submit: true });
  await sleep(300);
  const child = await inWorker(`return (await chrome.tabs.query({})).find((t) => t.url.includes('/throws?')).id;`);
  await ok('read_page', { tab: child });
  // Within the three seconds, a new quiet call that takes long. The new tab is no part of that.
  const long = save(opener, `new Promise((r) => setTimeout(() => r('x'), 5000))`);
  await typed(crashes, KEY);
  await typed(lost, KEY);
  await inWorker(`self.cctether.existingSession(${crashes}).handleEvent('Inspector.targetCrashed', {});`);
  await inWorker(`globalThis.usual = chrome.debugger.sendCommand; chrome.debugger.sendCommand = async (t, m, ...a) => { if (t.tabId === ${lost} && m === 'Page.handleJavaScriptDialog') throw new Error('{"code":-32602,"message":"No dialog is showing"}'); return globalThis.usual.call(chrome.debugger, t, m, ...a); };`);
  assert.equal((await call('handle_dialog', { tab: lost, accept: true })).code, 'not_found');
  await inWorker('chrome.debugger.sendCommand = globalThis.usual;');
  await sleep(3400);
  assert.deepEqual(await inWorker(`return [${opener}, ${child}, ${lost}].map((t) => self.cctether.existingSession(t).hushed());`), [true, false, false]);
  assert.equal(await inWorker(`const s = self.cctether.existingSession(${crashes}); return s.hushed();`), false);
  assert.ok((await long).ok);
  for (const tab of [opener, child, crashes, lost]) await close(tab);
});

test('uncaught errors of a quiet call are kept without text and address, in console_messages and wherever it is kept', async () => {
  for (const name of ['throws', 'promise']) {
    const tab = await open(`/p/${name}`);
    await typed(tab, KEY);
    await sleep(250);
    const said = await ok('console_messages', { tab });
    clean({ text: '', data: said }, KEY, name);
    assert.match(said, /Uncaught error \(what it says is left out/);
    const kept = await inWorker(`return JSON.stringify(self.cctether.existingSession(${tab}).console);`);
    clean({ text: '', data: kept }, KEY, `${name}, in the session`);
    assert.ok(JSON.parse(kept).filter((m) => m.level === 'error').every((m) => m.where === ''), kept);
    await close(tab);
  }
});

test('what Chrome itself writes to the console meanwhile is kept without text and address', async () => {
  const tab = await open('/p/remarks');
  await ok('console_messages', { tab });
  await typed(tab, KEY);
  await sleep(400);
  const said = await ok('console_messages', { tab });
  clean({ text: '', data: said }, KEY, 'the console');
  assert.equal(said.match(/ browser: Message \(what it says is left out: a call with `file` or `save_as` had just run in this tab or the one that opened it, and its text could be in it\)\n/g)?.length, 2, said);
  await sleep(3000);
  await inPage(tab, `document.querySelector('#g').value = 'plain words'; 1`);
  await sleep(200);
  assert.match(await ok('console_messages', { tab }), /The specified value "plain words" cannot be parsed/, 'later ones are told as always');
  await close(tab);
});

test('the field is gone once it has the text: said that the text was typed, and Enter was not pressed', async () => {
  const tab = await open('/p/gone');
  const r = await call('type', { tab, selector: '#f', text: KEY, submit: true }, { fromFile: true });
  assert.match(r.text, /The text was typed, but Enter was not pressed\./);
  clean(r, KEY, 'the field is gone');
  await close(tab);
});

test('the same for an error in a worker and in a tab that the page opened, also when Chrome tells it again much later', async () => {
  const tabs = [await open('/p/worker'), await open('/p/opens')];
  await typed(tabs[0], KEY);
  await typed(tabs[1], KEY, { submit: true });
  await sleep(3500);
  // (cctether is not attached to the new tab yet. To the others it is attached anew after this.)
  await pause(true);
  await pause(false);
  tabs.push(await inWorker(`return (await chrome.tabs.query({})).find((t) => t.url.includes('/throws?')).id;`));
  for (const tab of [tabs[0], tabs[2]]) {
    const said = (await ok('console_messages', { tab })).replace(/.*--- navigated to .*/g, '');
    clean({ text: '', data: said }, KEY, 'the console');
    assert.match(said, / error (?:page|browser): Uncaught error \(what it says is left out: [^)]*\)\n/);
    // What happens there from now on is told as always.
    await inPage(tab, `setTimeout(() => { throw new Error('late one'); }); new Worker(URL.createObjectURL(new Blob(['throw new Error("late two")']))); 1`);
    await sleep(300);
    const then = await ok('console_messages', { tab });
    assert.match(then, /Uncaught Error: late one/);
    assert.match(then, /Uncaught Error: late two/);
  }
  for (const tab of tabs) await close(tab);
});

// ---- evaluate ----------------------------------------------------------------------------------

const withSecret = (secret) => `<!doctype html><meta charset=utf-8><title>Keys</title><p id=t>${secret}</p><button id=copy onclick="alert('Copied ' + document.querySelector('#t').textContent)">Copy</button>
<script>const taken = 0; function readToken(s) { throw new TypeError('bad token ' + document.querySelector(s).textContent); }</script>`;
const T = "const T = document.querySelector('#t').textContent;";

test('the text of a script is in `value`, whole and only there; without `save` there is no `value`', async () => {
  const at = '/secret/0';
  const plain = await open(at);
  const careful = await open(at, true);
  for (const expression of [`document.querySelector('#t').textContent`, `{ ${T} T } // the token`, `(async () => { ${T} return T; })()`, `await Promise.resolve(document.querySelector('#t').textContent)`]) {
    assert.deepEqual((await save(plain, expression)).data, { content: [], value: KEY });
    assert.deepEqual((await save(careful, expression)).data, { content: [{ type: 'text', text: CAREFUL.trim() }], value: KEY });
  }
  const odd = 'a\u0000b "\\" \u{1F600}\r\n \u200b‹hidden';
  assert.equal((await save(plain, js(odd))).data.value, odd);
  assert.equal((await save(plain, `'x'.repeat(100000)`)).data.value.length, 100000);
  for (const tab of [plain, careful]) {
    for (const args of [{}, { save: false }]) {
      const r = await call('evaluate', { tab, expression: `'Token'`, ...args });
      assert.deepEqual(Object.keys(r.data), ['content']);
      assert.match(r.text, /Result \(string/);
    }
    assert.deepEqual(Object.keys((await call('find', { tab, text: 'Copy' })).data), ['content']);
  }
  assert.match((await call('evaluate', { tab: plain, expression: '1', save: 'yes' })).text, /`save` must be true or false/);
  // Something that cctether has to say comes along.
  await ok('resize_viewport', { tab: plain, width: 700, height: 500 });
  await pause(true);
  await pause(false);
  const r = await save(plain, `document.querySelector('#t').textContent`);
  assert.equal(r.data.value, KEY);
  assert.match(r.text, /^Note: the 700×500 viewport override set with resize_viewport ended when cctether detached/);
  await close(plain);
  await close(careful);
});

test('what is no text, empty or too long is not saved, and the answer says which', async () => {
  const cases = [
    ['48213907', /it gave a number, not a text/], ['48213907n', /it gave a bigint/], ['({ token: T })', /it gave an object/], ['[T]', /it gave an array/], ['null', /it gave null/], ['undefined', /it gave nothing \(undefined\)/],
    ['T.length > 5', /it gave true or false/], ['new String(T)', /it gave an object/], ['Symbol(T)', /it gave a symbol/], ["Object.defineProperty(() => 1, 'name', { value: T })", /it gave a function/],
    ['new Error(T)', /it gave an error \(it was not thrown\)/], ["document.querySelector('#t')", /it gave an element or another node/], ['new RegExp(T.slice(0, 5))', /it gave a regular expression/], ['new Map([[T, T]])', /it gave a map/],
    ['Object.assign(new (class extends Array {})(), [T])', /it gave an array/], ['new Proxy({ T }, {})', /it gave another kind of value|it gave an object/], ['(async () => ({ token: T }))()', /it gave an object/],
    ["''", /the text it gave is empty/], ["'x'.repeat(100001)", /the text it gave is longer than 100000 characters/],
  ];
  for (const [i, secret] of SECRETS.entries()) {
    const tab = await open(`/secret/${i}`);
    for (const [value, says] of cases) {
      const r = await save(tab, value.startsWith('(async') ? value.replace('T })', "document.querySelector('#t').textContent })") : `{ ${T}\n (${value}) }`);
      assert.equal(r.code, 'not_saved', `${value}: ${r.text}`);
      assert.match(r.text, /^Nothing was saved: the script ran, but /);
      assert.match(r.text, says);
      clean(r, secret, value);
    }
    await close(tab);
  }
});

test('of an error in the script only its kind, its place and what it usually means is told', async () => {
  // Every one of them is a plausible slip, and most errors quote what the script had in its hands.
  const cases = [
    ['JSON.parse(T).token', /SyntaxError at line 2, column 7 \(what it parses is not valid JSON\)/], ['await new Response(T).json()', /SyntaxError (?:at line 2, column \d+ )?\(what it parses is not valid JSON\)/], // (Chrome 159 doesn't say where)
   
    ['BigInt(T)', /SyntaxError at line 2/], ["new RegExp('[' + T).source", /SyntaxError at line 2/], ['T.trimm()', /TypeError at line 2, column 4 \(it calls something that is no function\)/], ['window[T]()', /TypeError at line 2/],
    ['const store = null; store[T]', /TypeError at line 2, column 27 \(it uses a property of something that is null or undefined/], ['const o = {}; o[T].value', /TypeError at line 2/], ["document.querySelector('#nothing').textContent", /TypeError at line 2/],
    ["document.querySelector('[' + T + '=')", /SyntaxError at line 2, column \d+ \(the selector is not valid\)/], ["await fetch('http://' + T + ' :x/')", /TypeError/], ["new URL('http://' + T + ' :x').host", /TypeError/], ["'a' in T", /TypeError/],
    ["Object.defineProperty(Object.freeze({}), T, { value: 1 })", /TypeError/], ["(() => { 'use strict'; Object.freeze([])[T] = 1; })()", /TypeError/], ["document.body.setAttribute(T + ' =', '')", /InvalidCharacterError at line 2/],
    ["atob(T + '!')", /InvalidCharacterError/], ["new Intl.DateTimeFormat('en', { timeZone: T }).format()", /RangeError/], ["new Intl.NumberFormat(T + '_').format(1)", /RangeError/], ["eval('no_such_' + 'name;' + JSON.stringify(T))", /ReferenceError at line 2, column \d+ \(it uses a name that is not defined\)/],
    ["new Function(T + ' x y')()", /SyntaxError/], ["document.body.insertAdjacentHTML(T, 'x')", /SyntaxError/], ['throw T', /failed: a text was thrown/], ['throw { token: T, n: 1 }', /failed: a value that is no error was thrown/],
    ["throw new Error('unexpected value: ' + T)", /failed: Error at line 2, column 8\. /], ["throw new Error('no such row')", /failed: Error at line 2/], ["throw new Error('could not read it', { cause: T })", /failed: Error at line 2/],
    ["throw new Error('could not read it', { cause: new Error(T) })", /failed: Error at line 2/], ["const e = new Error('x'); e.name = T; throw e", /failed: an error of its own kind/], ['class TokenError extends Error {}; throw new TokenError(T)', /failed: an error of its own kind at line 2/],
    ["const e = new Error('x'); e.stack = T; throw e", /failed: Error at line 2/], ["throw Object.assign(() => 1, { token: T })", /no error was thrown/], ['throw [T]', /no error was thrown/], ['throw 48213907', /no error was thrown/],
    ['await Promise.reject(T)', /failed: a text was thrown/], ['await Promise.reject(new Error(T))', /failed: Error at line 2/], ['await Promise.any([Promise.reject(new Error(T))])', /failed: AggregateError/], ["throw new Error('a\\nb\\n' + T)", /failed: Error at line 2/],
    ["throw new Error('terminated ' + T)", /failed: Error at line 2/], ["throw 'terminated ' + T", /a text was thrown/], ["readToken('#t')", /TypeError at line 2, column 2\. /],
  ];
  const whole = [
    [`(async () => { ${T}\n throw new Error(T); })()`, /failed: Error at line 2/], [`(async () => { ${T}\n await new Promise((r) => setTimeout(r, 100)); JSON.parse(T); })()`, /SyntaxError at line 2, column \d+ \(what it parses/],
  ];
  for (const [i, secret] of SECRETS.entries()) {
    for (const careful of i ? [false] : [false, true]) {
      const tab = await open(`/secret/${i}`, careful);
      for (const [script, says] of [...cases.map(([code, x]) => [`{ ${T}\n ${code} }`, x]), ...whole]) {
        const r = await save(tab, script);
        assert.equal(r.code, 'js_error', `${script}: ${r.text}`);
        clean(r, secret, script);
        assert.match(r.text, says, script);
        assert.match(r.text, /What the error says is left out, as the value could be in it; to find out more, try the script on made-up data\. Nothing was saved, and the script may have run up to there\.$/);
      }
      // These never ran.
      let r = await save(tab, `{ ${T}\n T. }`);
      assert.match(r.text, /Nothing was run or saved: the script is not valid JavaScript \(see line 2, column 5\)\./);
      clean(r, secret, 'a syntax error');
      r = await save(tab, 'const taken = 1; taken');
      assert.match(r.text, /Nothing was run or saved: the script declares a name that is taken\. That name was there before: from an earlier evaluate call, or the page has it\. Put the whole script in a block/);
      if (!careful) clean({ text: '', data: await ok('console_messages', { tab }) }, secret, 'the console');
      await close(tab);
    }
  }
});

test('dialogs, the time limit and other pages: nothing is saved, and nothing is said of them', async () => {
  const cases = [
    [`{ ${T}\n alert(T); T }`, {}, 'dialog_open', /^Nothing was saved: a JavaScript alert dialog \(what it says is left out.* opened while the script ran, so what the script gives is lost\. The page is frozen .*let the user answer it\. The script goes on after that\.$/],
    [`{ ${T}\n prompt('Copy your key:', T); T }`, {}, 'dialog_open', /accept: true with text for the answer/],
    [`{ document.querySelector('#copy').click(); 'x' }`, {}, 'dialog_open', /alert dialog \(what it says is left out/],
    [`(async () => { ${T}\n await 1; confirm(T); return T; })()`, {}, 'dialog_open', /confirm dialog \(what it says is left out/],
    [`{ ${T}\n await new Promise(() => {}) }`, { timeout_ms: 300 }, 'timeout', /^The script did not finish within 300 ms [^\n]*Nothing was saved, but what it has done by now stays done: [^\n]*made anew\.$/],
    [`{ ${T}\n for (;;); }`, { timeout_ms: 300 }, 'timeout', /did not finish within 300 ms/],
    [`{ ${T}\n location.href = '/next?token=' + T; await new Promise(() => {}) }`, { timeout_ms: 3000 }, 'navigated', /\nNothing was saved\.\nMind that the page may be showing the text/],
    [`{ ${T}\n location.href = '/slow?token=' + T; await new Promise(() => {}) }`, { timeout_ms: 800 }, 'timeout', /waiting for another page \("‹hidden›"\)/],
  ];
  for (const careful of [false, true]) {
    for (const [script, more, code, says] of cases) {
      const tab = await open('/secret/0', careful);
      let r = await save(tab, script, more);
      assert.equal(r.code, code, `${script}: ${r.text}`);
      clean(r, KEY, script);
      assert.match(r.text.replace(CAREFUL, ''), says);
      if (code === 'dialog_open') {
        r = await call('handle_dialog', { tab, accept: true });
        assert.ok(r.ok, r.text);
        clean(r, KEY, `${script}, its dialog`);
      }
      await close(tab);
    }
  }
  // It gave its text, and the page says it a moment later.
  const tab = await open('/secret/0');
  assert.equal((await save(tab, `{ setTimeout(() => document.querySelector('#copy').click(), 200); ${T} T }`)).data.value, KEY);
  await sleep(400);
  const r = await call('read_page', { tab });
  assert.equal(r.code, 'dialog_open');
  clean(r, KEY, 'a dialog that came later');
  const other = await call('evaluate', { tab, expression: '1' });
  clean(other, KEY, 'another call that finds it');
  clean(await call('handle_dialog', { tab, accept: true }), KEY, 'its answer');
  // An ordinary script that opens one right after a quiet call says so, and no more.
  const next = await call('evaluate', { tab, expression: `document.querySelector('#copy').click()` });
  assert.match(next.text, /^The expression opened a JavaScript alert dialog \(what it says is left out.*\), so its result is not available\. The page is frozen until it is closed/);
  clean(next, KEY, 'an ordinary script right after it');
  await close(tab);
});

// ---- what happens meanwhile --------------------------------------------------------------------

const popup = async (what) => {
  const { targetId } = await browser.cdp.send('Target.createTarget', { url: `chrome-extension://${EXT_ID}/popup/popup.html` });
  const pg = await browser.cdp.attach(targetId);
  // (On a busy computer it takes a while until the page is there.)
  for (let i = 0; i < 100 && !await pg.evaluate(`document.readyState === 'complete' && !!globalThis.chrome?.runtime?.id`).catch(() => false); i++) await sleep(50);
  await sleep(150);
  const r = await what(pg);
  await browser.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  return r;
};
const pause = (paused) => popup((pg) => pg.evaluate(`chrome.runtime.sendMessage({ type: 'setPaused', paused: ${paused} })`));

test('a pause and a tab that is taken away keep the text back, careful mode that is turned on does not', async () => {
  const slow = `(async () => { ${T} await new Promise((r) => setTimeout(r, 1200)); return T; })()`;
  let tab = await open('/secret/0');
  let running = save(tab, slow);
  await sleep(500);
  assert.match(await ok('careful_mode', { tab }), /^Careful mode is on|\nCareful mode is on/);
  assert.deepEqual((await running).data, { content: [{ type: 'text', text: CAREFUL.trim() }], value: KEY });
  // An ordinary script is held back, as ever.
  await close(tab);
  tab = await open('/secret/0');
  running = call('evaluate', { tab, expression: slow });
  await sleep(500);
  await ok('careful_mode', { tab });
  assert.match((await running).text, /Careful mode was turned on for this tab meanwhile, so the result is not handed over/);
  await close(tab);

  tab = await open('/secret/0');
  running = save(tab, slow);
  await sleep(400);
  await inWorker(`await chrome.tabs.ungroup(${tab});`);
  let r = await running;
  assert.equal(r.code, 'not_shared', js(r));
  assert.match(r.text, /What was running may already have taken effect\..*\nNothing was saved\.$/s);
  clean(r, KEY, 'taken away');
  await inWorker(`await chrome.tabs.remove(${tab});`);

  tab = await open('/secret/0');
  running = save(tab, slow);
  await sleep(300);
  await pause(true);
  r = await running;
  await pause(false);
  assert.equal(r.code, 'paused', js(r));
  assert.match(r.text, /\nNothing was saved\. /);
  clean(r, KEY, 'paused');
  await close(tab);

  // The same when the script has already given its text, but that is not handed over yet.
  for (const [what, code, take] of [
    ['taken away', 'not_shared', () => inWorker(`await chrome.tabs.ungroup(${tab});`)],
    ['paused', 'paused', () => pause(true)],
  ]) {
    tab = await open('/secret/0');
    await ok('evaluate', { tab, expression: '1' });
    await inWorker(`const s = self.cctether.existingSession(${tab}); const send = s.send;
      self.gave = null; self.held = new Promise((r) => { self.goOn = r; });
      s.send = async function (method, params, o) {
        const r = await send.call(this, method, params, o);
        if (method === 'Runtime.evaluate' && params.expression.includes('cctether-save-script')) { self.gave = r.result?.value; await self.held; }
        return r;
      };`);
    running = save(tab, "document.querySelector('#t').textContent");
    await sleep(500);
    assert.equal(await inWorker('return self.gave;'), KEY, `${what}: the script had given its text`);
    await take();
    await inWorker('self.goOn();');
    r = await running;
    await pause(false);
    assert.equal(r.code, code, js(r));
    assert.match(r.text, /\nNothing was saved\./);
    clean(r, KEY, `${what} at the end`);
    await inWorker(`await chrome.tabs.remove(${tab});`);
  }
});

test('calls on the same tab at the same time, and later ones, are not touched by it', async () => {
  const table = `<table>${Array.from({ length: 5 }, (_, i) => `<tr><td>disk-${i}</td><td><button>Edit</button> <input aria-label=Size></td></tr>`).join('')}</table>`;
  // Two tabs with the same page: in one nothing quiet happens, and every other answer has to be the same in both.
  const tabs = [await open('/p/plain'), await open('/p/plain')];
  for (const tab of tabs) {
    await ok('resize_viewport', { tab, width: 760, height: 480 });
    await inPage(tab, `document.body.insertAdjacentHTML('beforeend', ${js(table)}); 1`);
  }
  const asked = [['read_page', { mode: 'interactive' }], ['find', { text: 'Edit' }], ['click', { text: 'Edit' }], ['read_page', {}]];
  const same = (r) => r.text.replace(/\btab \d+/g, 'tab N').replace(/ value="[^"]*"/, '');
  for (let i = 0; i < 6; i++) {
    const both = [];
    for (const [n, tab] of tabs.entries()) {
      const type = { tab, selector: '#f', text: `${KEY}${i}`, clear: true };
      const [t, ...rest] = await sw.evaluate(`Promise.all([${[made('type', type, n ? { fromFile: true } : {}), ...asked.map(([tool, a]) => made(tool, { tab, ...a }))].join(', ')}])`);
      if (n) {
        clean(answer(t), KEY, 'at the same time');
        assert.match(answer(t).text, /exactly the text from the file/);
      } else assert.match(answer(t).text, /Its value is now "sk_test/);
      both.push(rest.map(answer).map(same));
    }
    assert.deepEqual(both[1], both[0]);
  }
  // What the page library remembers of rows, for numbers that a quiet call has given out or used.
  const later = [];
  for (const [n, tab] of tabs.entries()) {
    const number = Number(/\[(\d+)\] textbox "Size"/.exec(await ok('read_page', { tab, mode: 'interactive' }))[1]);
    await call('type', { tab, ref: number, text: '5' }, n ? { fromFile: true } : {});
    const rename = (x) => inPage(tab, `document.querySelectorAll('tr').forEach((r, i) => { r.cells[0].textContent = '${x}' + i + ' has a long name that is told only in part, wherever it is cut off, by whom ever'; }); 1`);
    await rename('new-');
    const refused = await call('type', { tab, ref: number, text: '6' }, n ? { fromFile: true } : {});
    assert.equal(refused.code, 'stale_ref');
    if (n) assert.match(refused.text, /^What stands in the row of element \d+ has changed since you got that number \(‹hidden›\), so nothing was done/);
    const next = Number(/\[(\d+)\]/.exec(refused.text)[1]);
    await rename('later-');
    later.push([await call('click', { tab, ref: next }), await call('click', { tab, ref: number }), await call('read_page', { tab, mode: 'interactive' })].map(same));
  }
  assert.deepEqual(later[1], later[0]);
  assert.match(later[1][0], /\(it was in the row "new-0 has a long name [^"]*…"\)/);
  for (const tab of tabs) await close(tab);
});

test('a page that still has the library of an older version is refused before anything is typed', async () => {
  const tab = await open('/p/plain');
  // The library as it was put into pages before the update: without marks for a single call.
  await inWorker(`const s = await (async () => { for (;;) { const s = self.cctether.existingSession(${tab}); if (s) return s; await self.cctether.runTool('list_tabs', {}, {}); await self.cctether.runTool('wait_for', { tab: ${tab}, timeout_ms: 1, selector: 'body' }, { sessionId: 's1' }).catch(() => {}); } })(); return !!s;`);
  await ok('navigate', { tab, action: 'reload' });
  const done = await inWorker(`const s = self.cctether.existingSession(${tab}); const contextId = await s.world();
    const r = await chrome.debugger.sendCommand({ tabId: ${tab} }, 'Runtime.evaluate', { contextId, returnByValue: true, expression: ${js(`if (globalThis.__cctether) throw new Error('too late'); { const { marked, ...old } = (${cctetherPageLib})(); Object.defineProperty(globalThis, '__cctether', { value: old }); } 'old'`)} });
    return r.result.value ?? JSON.stringify(r);`);
  assert.equal(done, 'old');
  const r = await typed(tab, KEY);
  assert.equal(r.code, 'old_page', r.text);
  assert.equal(r.text, 'Not done: this page was opened before cctether was updated, and typing from a file needs it anew. Reload it (navigate with action: "reload"), then try again.');
  assert.equal(await inPage(tab, 'f.value'), '');
  assert.match(await ok('type', { tab, selector: '#f', text: 'ordinary' }), /Its value is now "ordinary"\.$/);
  assert.equal((await save(tab, 'f.value')).data.value, 'ordinary'); // (needs no library)
  await ok('navigate', { tab, action: 'reload' });
  assert.match((await typed(tab, KEY)).text, /exactly the text from the file\.$/);
  await close(tab);
});

test('the recent activity keeps only what was done and in which tab', async () => {
  const last = () => inWorker(`return (await chrome.storage.session.get('activity')).activity[0];`);
  let tab = await open('/p/confirm');
  const about = async (what, tool, okay = true, error = 'js_error') => {
    const { t: _, ...entry } = await last();
    assert.deepEqual(entry, { tool, tab: { id: tab, title: '', host: '' }, ok: okay, ...(!okay && { error: error }) }, what);
  };
  await typed(tab, KEY, { submit: true });
  await about('typed', 'type');
  await call('read_page', { tab });
  await about('one that meets the dialog', 'read_page', false, 'dialog_open');
  // Also if the dialog is closed before that call is over.
  const other = await open('/p/alert');
  await typed(other, KEY);
  // (When it looks at the tab for the last time, to say in which one it was: counted in a first call.)
  await inWorker(`self.realGet = chrome.tabs.get; self.gets = 0; self.closeAt = 0;
    chrome.tabs.get = async (...a) => {
      if (++self.gets === self.closeAt) { await chrome.debugger.sendCommand({ tabId: ${other} }, 'Page.handleJavaScriptDialog', { accept: true }); await new Promise((r) => setTimeout(r, 200)); }
      return self.realGet.apply(chrome.tabs, a);
    };`);
  assert.equal((await call('read_page', { tab: other })).code, 'dialog_open');
  await inWorker('self.closeAt = self.gets; self.gets = 0;');
  assert.equal((await call('read_page', { tab: other })).code, 'dialog_open');
  assert.equal(await inWorker(`return self.cctether.existingSession(${other}).dialog;`), null, 'closed by now');
  await inWorker('chrome.tabs.get = self.realGet;');
  assert.deepEqual((await last()).tab, { id: other, title: '', host: '' });
  await close(other);
  await call('handle_dialog', { tab, accept: true }); // goes on to an address and a title with the text
  assert.match((await inWorker(`return (await chrome.tabs.get(${tab})).title;`)), /FAKE/);
  await about('its dialog', 'handle_dialog');
  await save(tab, 'document.title');
  await about('saved', 'evaluate');
  await save(tab, 'throw document.title');
  await about('failed', 'evaluate', false);
  await close(tab);
  tab = await open('/p/plain');
  await ok('type', { tab, selector: '#f', text: 'ordinary' });
  assert.deepEqual((await last()).tab, { id: tab, title: 'Page', host: new URL(base).host });
  await close(tab);
});

test('a script that Chrome says it has stopped did not finish in time', async () => {
  const tab = await open('/p/plain');
  await ok('find', { tab, text: 'Token' });
  await inWorker(`globalThis.usual = chrome.debugger.sendCommand; chrome.debugger.sendCommand = async (t, m, p, ...a) => (m === 'Runtime.evaluate' && p.replMode ? { exceptionDetails: { exceptionId: 1, text: 'Execution was terminated', lineNumber: 0, columnNumber: 0 } } : globalThis.usual.call(chrome.debugger, t, m, p, ...a));`);
  const r = await save(tab, `'x'`);
  await inWorker('chrome.debugger.sendCommand = globalThis.usual;');
  assert.equal(r.code, 'timeout', r.text);
  assert.match(r.text, /Nothing was saved/);
  await close(tab);
});

test('an error nobody has thought of is not repeated', async () => {
  const tab = await open('/p/plain');
  await ok('find', { tab, text: 'Token' });
  for (const [r, name] of [[() => typed(tab, KEY), 'type'], [() => save(tab, `'x'`), 'evaluate']]) {
    await inWorker(`globalThis.usual = chrome.debugger.sendCommand; chrome.debugger.sendCommand = () => { throw new RangeError('odd: ${KEY}'); };`);
    const got = await r();
    await inWorker('chrome.debugger.sendCommand = globalThis.usual;');
    assert.equal(got.code, 'internal', got.text);
    clean(got, KEY, name);
    assert.match(got.text, new RegExp(`^${name} failed unexpectedly: ‹hidden›`));
  }
  await close(tab);
});
