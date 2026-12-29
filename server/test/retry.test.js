// What the client is told when a call was sent and no answer came (SPEC §5.2): by tool, and in the
// answers of the service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RETRY_KINDS, TRY_AGAIN, isQuiet, looksOnly, retryAdvice } from '../src/retry.js';
import { TOOLS, TOOL_NAMES } from '../src/tools.js';
import { createMcpSession } from '../src/mcp.js';
import { GatewayError } from '../src/gateway.js';

const ACT = /^It may already have taken effect\. Look at the page first \(read_page or screenshot\) and repeat it only if nothing changed\.$/;
const TABS = /^It may have happened already\. Look at list_tabs first/;
const TABS_AND_PAGE = /^It may have happened already\. Look at list_tabs and at the page \(read_page or screenshot\) first/;
const SAVED = /^The script may have run, and its text may have been saved: see whether the file "tunnel-token" is in cctether's saved directory \(don't print it\) before you run it again\. If it isn't there, a secret that is shown only once may have to be made anew\.$/;
const FROM_FILE = /^All of the text, or part of it, may have been typed already\. Don't look with screenshot or read_page: .* Ask the user what is there, or have evaluate answer with true or false only, and repeat the call only if nothing was typed\.$/;
const CLEARED = /may have been cleared already: try again without `clear` first/;

// Every tool, with arguments that the browser would accept: [arguments, only looks, advice].
const EXPECTED = {
  list_tabs: [[{}, true, TRY_AGAIN]],
  open_tab: [[{ url: 'https://example.com' }, false, TABS]],
  close_tab: [[{ tab: 1 }, false, TABS]],
  mute_tab: [[{ muted: true }, false, TRY_AGAIN]],
  careful_mode: [[{ show: ['A'] }, false, TRY_AGAIN]],
  navigate: [
    [{ url: 'https://example.com' }, false, TABS],
    [{ action: 'reload' }, false, TABS_AND_PAGE],
    [{ action: 'back' }, false, TABS_AND_PAGE],
    [{ action: 'forward' }, false, TABS_AND_PAGE],
  ],
  read_page: [[{}, true, TRY_AGAIN]],
  find: [[{ text: 'a' }, true, TRY_AGAIN]],
  screenshot: [[{}, true, TRY_AGAIN]],
  resize_viewport: [[{ width: 400 }, false, TRY_AGAIN]],
  set_color_scheme: [[{ scheme: 'dark' }, false, TRY_AGAIN]],
  click: [[{ ref: 1 }, false, ACT]],
  type: [[{ text: 'a' }, false, ACT], [{ file: 'secret.txt', submit: true }, false, FROM_FILE]],
  press_key: [[{ key: 'Enter' }, false, ACT]],
  scroll: [[{ direction: 'down' }, false, /^It may have scrolled already\. Look where the page is first \(screenshot\)\.$/]],
  hover: [[{ ref: 1 }, false, ACT]],
  drag: [[{ from: { ref: 1 }, to: { ref: 2 } }, false, ACT]],
  select_option: [[{ ref: 1, value: 'a' }, false, ACT]],
  wait_for: [[{ text: 'a' }, true, TRY_AGAIN]],
  evaluate: [[{ expression: '1' }, false, ACT], [{ file: 'a.js' }, false, ACT], [{ expression: '1', save_as: 'tunnel-token' }, false, SAVED], [{ file: 'a.js', save_as: 'tunnel-token' }, false, SAVED]],
  upload_file: [[{ files: ['a.pdf'], tab: 1, origin: 'https://example.com' }, false, /^The files may or may not have been given to the page: check the page/]],
  console_messages: [[{}, true, TRY_AGAIN], [{ clear: false }, true, TRY_AGAIN], [{ clear: true }, false, CLEARED]],
  network_requests: [[{ id: 3 }, true, TRY_AGAIN], [{ clear: true }, false, CLEARED]],
  handle_dialog: [[{ accept: true }, false, ACT]],
  list_extensions: [[{}, true, TRY_AGAIN]],
  reload_extension: [[{ id: 'a'.repeat(32) }, false, ACT]],
};

test('every tool has its advice', () => {
  // A new tool must be sorted in here and in retry.js: is it harmless to call it twice?
  assert.deepEqual(Object.keys(EXPECTED).sort(), [...TOOL_NAMES].sort());
  assert.deepEqual([...RETRY_KINDS.keys()].sort(), [...TOOL_NAMES].sort());
  for (const [tool, cases] of Object.entries(EXPECTED)) {
    for (const [args, looks, advice] of cases) {
      const what = `${tool} ${JSON.stringify(args)}`;
      assert.equal(looksOnly(tool, args), looks, what);
      if (advice === TRY_AGAIN) assert.equal(retryAdvice(tool, args), TRY_AGAIN, what);
      else assert.match(retryAdvice(tool, args), advice, what);
    }
  }
  // What only looks is marked read-only for the client as well.
  for (const t of TOOLS) assert.equal(t.annotations.readOnlyHint, looksOnly(t.name, {}), t.name);
});

test('an unknown tool and odd arguments get the careful advice', () => {
  for (const tool of ['new_tool', undefined, null, 7, 'constructor', '__proto__']) {
    assert.match(retryAdvice(tool, {}), ACT);
    assert.equal(looksOnly(tool, {}), false);
  }
  // The name of a file is repeated only if it is one (the shim gets the arguments unchecked).
  for (const save_as of ['', 'a b', '../x', 'x'.repeat(65), 5, null, ['a'], { a: 1 }]) assert.match(retryAdvice('evaluate', { save_as }), /: see whether the file is in cctether's saved directory/);
  for (const args of [undefined, null, 'x', 7]) {
    assert.match(retryAdvice('evaluate', args), ACT);
    assert.match(retryAdvice('type', args), ACT);
    assert.equal(retryAdvice('read_page', args), TRY_AGAIN);
    assert.match(retryAdvice('navigate', args), TABS);
    assert.equal(retryAdvice('network_requests', args), TRY_AGAIN);
  }
});

/** A session whose browser answers each call with `outcome` (thrown if it is an error). */
function session(outcome, extension) {
  const out = [];
  const browser = {
    status: () => (extension ? { connected: true, info: { extension } } : { connected: true, info: null }),
    async call() { if (outcome instanceof Error) throw outcome; return outcome; },
  };
  const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '1.2.3' });
  return async (name, args) => {
    await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
    const r = out.pop().result;
    assert.equal(r.isError, true);
    return r.content[0].text;
  };
}

test('a call without an answer: "try again" only where a second run does no harm', async () => {
  for (const e of [new GatewayError('timeout', 'The browser did not answer within 30 s.'), new GatewayError('disconnected', 'The browser disconnected before answering.')]) {
    const call = session(e, '0.16.0');
    for (const [tool, cases] of Object.entries(EXPECTED)) {
      if (tool === 'upload_file') continue; // its own path, in mcp.test.js
      for (const [args] of cases) {
        if (isQuiet(tool, args) || args.file) continue; // they read and write files: save-as.test.js
        const text = await call(tool, args);
        assert.ok(text.startsWith(e.message), text);
        assert.ok(text.endsWith(` ${retryAdvice(tool, args)}`), `${tool}: ${text}`);
        if (retryAdvice(tool, args) !== TRY_AGAIN) assert.doesNotMatch(text, /; try again|\. Try again/, `${tool} is not simply repeated`);
      }
    }
  }
});

test('a call that surely never reached the browser is simply tried again', async () => {
  for (const e of [
    new GatewayError('timeout', 'It waited 30 s for a large upload to the browser to finish and was not sent. Nothing was run.'),
    new GatewayError('disconnected', 'The browser disconnected before the whole message reached it. Nothing was run.'),
    new GatewayError('disconnected', 'The browser connection changed while cctether was preparing the call, so nothing was run.'),
  ]) {
    const text = await session(e)('click', { ref: 1 });
    assert.ok(text.startsWith(e.message), text);
    assert.match(text, / Try again\.$/);
    assert.doesNotMatch(text, /may already have/);
  }
});

test('an older extension says "try again" after a click that timed out: the advice is added', async () => {
  const words = 'The page did not answer within 10 s (Input.dispatchMouseEvent). It may be busy or frozen; try again, or reload it with navigate.';
  const timedOut = { ok: false, error: { code: 'timeout', message: words } };
  for (const ext of ['0.10.2', '0.5.0', null]) {
    assert.equal(await session(timedOut, ext)('click', { ref: 1 }), `${words} ${retryAdvice('click', {})}`);
    assert.equal(await session(timedOut, ext)('read_page', {}), words, 'a call that only looks can be repeated');
  }
  // From 0.11.0 on the extension says it itself.
  assert.equal(await session(timedOut, '0.11.0')('click', { ref: 1 }), words);
  // It lost the tab, maybe between the text and Enter: also "try again". (Its notes are kept.)
  const lost = 'cctether lost its connection to tab 5 (the tab was closed, crashed or navigated to a page extensions can\'t control).';
  const note = '\nNote: the dark color scheme set with set_color_scheme ended.';
  const gone = { ok: false, error: { code: 'no_tab', message: `${lost} Call list_tabs and try again.${note}` } };
  for (const [tool, args] of [['type', { text: 'x', submit: true }], ['click', { ref: 1 }], ['navigate', { url: 'https://example.com' }]]) {
    assert.equal(await session(gone, '0.10.2')(tool, args), `${lost} ${retryAdvice(tool, args)}${note}`);
  }
  for (const [ext, tool] of [['0.10.2', 'read_page'], ['0.10.2', 'mute_tab'], ['0.11.0', 'press_key']]) {
    assert.equal(await session(gone, ext)(tool, tool === 'press_key' ? { key: 'a' } : {}), gone.error.message, `${ext} ${tool}`);
  }
  const none = { ok: false, error: { code: 'no_tab', message: '3 tabs are shared and none of them is the current tab. Call list_tabs and pass `tab`.' } };
  assert.equal(await session(none, '0.10.2')('click', { ref: 1 }), none.error.message);
  // Other errors are passed on as they are.
  const other = { ok: false, error: { code: 'not_found', message: 'No element.' } };
  assert.equal(await session(other, '0.10.2')('click', { ref: 1 }), 'No element.');
});
