// The one place where answers leave in careful mode (extension/background/tools/careful.js, SPEC §5.2 小心模式 三),
// without a browser: what the end-to-end tests can't bring about at the right moment.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const A = 'https://a.example/keys';
const NOTE = 'Careful mode: text from the page is filtered. Secrets may still be visible.\n';
const events = new Map();
let state;
let Exit;
let refuseMarker;
let ToolError;
let words;

before(async () => {
  /** A Chrome in which everything is there and nothing happens. */
  const nothing = (path) => new Proxy(() => {}, {
    get: (_t, key) => (key === 'then' || typeof key === 'symbol' ? undefined : key === 'addListener' ? (f) => events.set(path, [...events.get(path) ?? [], f]) : nothing(`${path}.${key}`)),
    apply: async () => (/\.query$/.test(path) ? [{ id: 1, url: A }, { id: 2, url: A }] : {}),
  });
  globalThis.chrome = nothing('chrome');
  state = await import('../../extension/background/careful.js');
  ({ Exit, refuseMarker } = await import('../../extension/background/tools/careful.js'));
  ({ ToolError } = await import('../../extension/background/tools/errors.js'));
  words = await import('../../extension/background/said.js');
  await state.carefulKnown();
  await state.makeCareful({ id: 1, url: A });
});
const goes = (id, url) => events.get('chrome.tabs.onUpdated').forEach((f) => f(id, { url }, { id, url }));
const texts = (r) => r.content.map((c) => c.text ?? `(${c.type})`).join('\n');

test('a picture that is kept back does not count as seen', () => {
  let seen = 0;
  const shot = (tab) => ({ content: [{ type: 'image', data: 'x' }, { type: 'text', text: 'JPEG' }], tab: { id: tab }, onGiven: () => { seen++; } });
  assert.equal(texts(new Exit('screenshot', {}, 's').result(shot(2))), '(image)\nJPEG');
  assert.equal(seen, 1);
  assert.equal(texts(new Exit('screenshot', {}, 's').result(shot(1))), `${NOTE}JPEG`);
  const exit = new Exit('screenshot', {}, 's');
  exit.touch(1);
  exit.touched.get(1).was = false; // turned on meanwhile
  assert.throws(() => exit.result(shot(1)), /turned on for this tab meanwhile/);
  assert.equal(seen, 1);
  assert.ok(!('onGiven' in new Exit('screenshot', {}, 's').result(shot(2))));
});

test('its own refusals leave by the same way', () => {
  const e = new ToolError('careful', words.say`Did not load ${words.at(`${A}?__cf_chl_tk=AA123`)}: ${'key9x'}.`);
  e.tab = { id: 1 };
  assert.equal(new Exit('open_tab', {}, 's').error(e), 'Did not load https://a.example: ‹hidden›.');
});

test('what `show` names is for the tab and the site the text is from', async () => {
  await state.setShow('s', 1, ['DB_1']);
  const say = (exit, tab = 1) => texts(exit.result({ content: [{ type: 'text', text: words.say`Clicked ${'DB_1 and DB_2'}.` }], tab: { id: tab } })).split('\n')[1];
  assert.equal(say(new Exit('click', {}, 's')), 'Clicked DB_1 and ‹hidden›.');
  assert.equal(say(new Exit('click', {}, 't')), 'Clicked ‹hidden› and ‹hidden›.');
  // Two tabs: nothing says which one the word is from.
  await state.makeCareful({ id: 2, url: A });
  const both = new Exit('click', {}, 's');
  both.touch(2);
  assert.equal(say(both), 'Clicked ‹hidden› and ‹hidden›.');
  // Another site by the time it is handed over.
  const exit = new Exit('click', {}, 's');
  exit.touch(1);
  assert.deepEqual([...exit.words(1)], ['DB_1']);
  goes(1, 'https://b.example/');
  await state.setShow('s', 1, ['DB_1']); // (also if it is allowed there)
  assert.equal(exit.words(1).size, 0);
  assert.equal(say(exit), 'Clicked ‹hidden› and ‹hidden›.');
  assert.equal(new Exit('click', {}, 's').showFor(1).size, 0, 'a tab the call has not touched');
});

test('what was filtered or drawn for one site is not handed over once the tab was on another', async () => {
  goes(1, A);
  await state.setShow('s', 1, ['DB_1']);
  const made = () => { const exit = new Exit('read_page', {}, 's'); exit.touch(1); return exit; };
  const answer = { content: [{ type: 'text', text: words.own('DB_1') }], tab: { id: 1 } };
  let exit = made();
  assert.deepEqual([...exit.showFor(1, A)], ['DB_1']);
  assert.equal(texts(exit.result(answer)), `${NOTE}DB_1`);
  // Gone and back meanwhile: before it was filtered, and after.
  exit = made();
  goes(1, 'https://b.example/');
  goes(1, A);
  assert.equal(exit.showFor(1).size, 0);
  exit = made();
  assert.equal(exit.showFor(1, 'https://b.example/').size, 0, 'the text is from another site');
  assert.equal(exit.showFor(1, A).size, 1);
  goes(1, 'https://b.example/');
  goes(1, A);
  assert.throws(() => exit.result(answer), /^Error: Tab 1 went to another site while this was made|went to another site/);
  // Without words to show it doesn't matter.
  exit = made();
  goes(1, 'https://b.example/');
  assert.equal(exit.showFor(1).size, 0);
  assert.equal(texts(exit.result(answer)), `${NOTE}DB_1`);
});

test('read_page judges the title like the text, by the page both are from', async () => {
  const { readPage } = await import('../../extension/background/tools/page.js');
  goes(1, A);
  await state.setShow('s', 1, ['DB_1']);
  const read = async (url) => {
    const exit = new Exit('read_page', {}, 's');
    exit.touch(1);
    const s = { lib: async (name) => name === 'readText' && { title: 'DB_1 settings', url, text: 'Your DB_1 is here' } };
    return texts(exit.result({ ...await readPage({ tab: { id: 1 }, s, showFor: (id, u) => exit.showFor(id, u) }, {}), tab: { id: 1 } }));
  };
  assert.match(await read(A), /Title: DB_1 settings\nURL: https:\/\/a\.example\n\nYour DB_1 is here\n/);
  // (The tab is on another page already, only Chrome hasn't said so yet.)
  assert.match(await read('https://b.example/x'), /Title: ‹hidden› settings\nURL: https:\/\/b\.example\n\nYour ‹hidden› is here\n/);
});

test('from_text: once the tab is on another site, the answer does not tell whether the text was there', async () => {
  const { readPage } = await import('../../extension/background/tools/page.js');
  const read = async (from_text, mode, leaves, text) => {
    goes(1, A);
    await state.setShow('s', 1, ['DB_1']);
    const exit = new Exit('read_page', { from_text, mode }, 's');
    exit.touch(1);
    const lib = async (name) => (name === 'readText' ? { title: 'T', url: A, text } : name === 'interactive' && { title: 'T', url: A, lines: [text], total: 1, shown: 1 });
    const showFor = (id, u) => { const r = exit.showFor(id, u); if (leaves) goes(1, 'https://b.example/'); return r; };
    try {
      return texts(exit.result({ ...await readPage({ tab: { id: 1 }, s: { lib }, showFor }, { from_text, mode }), tab: { id: 1 } }));
    } catch (e) {
      e.tab = { id: 1 };
      return exit.error(e);
    }
  };
  for (const mode of ['text', 'interactive']) {
    assert.match(await read('DB_1', mode, false, 'Your DB_1 is here'), /DB_1 is here/);
    assert.match(await read('DB_1', mode, false, 'Your DB_2 is here'), /"DB_1" is not in what careful mode hands over of the /);
    const [there, not] = [await read('DB_1', mode, true, 'Your DB_1 is here'), await read('DB_1', mode, true, 'Your DB_2 is here')];
    assert.equal(there, not);
    assert.match(there, /^Tab 1 went to another site while this was made/);
  }
});

test('from_text: two pages that differ only in what is hidden get the same answers, whatever is looked for', async () => {
  const { readPage } = await import('../../extension/background/tools/page.js');
  const { carefully } = words;
  let seed = 5;
  const rnd = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const pick = (list) => list[rnd(list.length)];
  const secret = () => Array.from({ length: 6 + rnd(12) }, () => pick([...'abcXYZ0189_-.=/'])).join('') + pick(['tree', '7Q', 'token9', 'Save4']);
  goes(1, A);
  let found = 0;
  let not = 0;
  for (let round = 0; round < 400; round++) {
    const parts = Array.from({ length: 4 + rnd(12) }, () => (rnd(3) ? pick(['Save', 'your token', 'hidden', '密钥', 'Copy', '\n', 'DB_KEY', 'tree']) : null));
    const [one, two] = [0, 1].map(() => parts.map((w) => w ?? secret()).join(' '));
    if (carefully(one, {}) !== carefully(two, {})) continue; // (a "secret" that is let through)
    const from = pick([one, two]);
    const at = rnd(from.length);
    const wanted = pick([from.slice(at, at + 1 + rnd(9)), pick(parts) ?? 'none', 'HIDDEN', 'e n']).replace(/[‹›]/g, '');
    if (!wanted.trim()) continue;
    for (const mode of ['text', 'interactive']) {
      const [a, b] = await Promise.all([one, two].map(async (text) => {
        const exit = new Exit('read_page', { from_text: wanted, mode }, 's');
        exit.touch(1);
        const lib = async (name) => (name === 'readText' ? { title: 'T', url: A, text } : name === 'interactive' && { title: 'T', url: A, lines: text.split('\n'), total: 1, shown: 1 });
        try {
          return texts(exit.result({ ...await readPage({ tab: { id: 1 }, s: { lib }, showFor: (id, u) => exit.showFor(id, u) }, { from_text: wanted, mode }), tab: { id: 1 } }));
        } catch (e) {
          assert.equal(e.code, 'not_found', e.stack);
          return exit.error(Object.assign(e, { tab: { id: 1 } }));
        }
      }));
      assert.equal(a, b, JSON.stringify([wanted, one, two]));
      if (/is not in what careful mode/.test(a)) not++; else found++;
    }
  }
  assert.ok(found > 100 && not > 100, `${found} ${not}`);
});

test('only the marker itself is refused as a value', () => {
  for (const v of ['‹hidden›', 'my ‹hidden› key', ['a', '‹hidden›'], { files: [{ name: '‹hidden›' }] }]) assert.throws(() => refuseMarker(v), /is what cctether writes/);
  for (const v of ['hidden', '‹hiddenness›', '‹hidden', '«hidden»', 5, null, undefined, ['a'], {}]) refuseMarker(v);
});

// ---- quiet calls (SPEC §5.2, 存进文件，和不出声的调用) ----

const SHOWS = /\nMind that the page may be showing the text, and a screenshot or read_page would bring it into this conversation\./g;
const answer = (text, tab, more = {}) => ({ content: [{ type: 'text', text }], tab: { id: tab }, ...more });

test('a quiet call says nothing of the page, on a careful tab and on any other; all else says what it always says', () => {
  const { say, q, at, cut, given, own, site, either, untrusted } = words;
  const made = () => say`Typed ${either(say`5 characters`, say`the text`)} into ${own('textbox')} ${q('Settings')}. It went to ${at('https://key.example/x')} on ${site('key.example')}: ${cut('Settings of KEY', 9)}, ${'Edit'}, ${q('')}. You passed ${given('#f')}.`;
  assert.equal(texts(new Exit('type', {}, 's', true).result(answer(made(), 3))),
    'Typed 5 characters into textbox "‹hidden›". It went to ‹hidden› on ‹hidden›: ‹hidden›, ‹hidden›, "". You passed "#f".');
  assert.equal(texts(new Exit('type', {}, 's', true).result(answer(made(), 1))),
    `${NOTE}Typed the text into textbox "‹hidden›". It went to ‹hidden› on ‹hidden›: ‹hidden›, ‹hidden›, "". You passed "#f".`);
  assert.equal(texts(new Exit('type', {}, 's').result(answer(made(), 3))),
    'Typed 5 characters into textbox "Settings". It went to https://key.example/x on key.example: Settings…, Edit, "". You passed "#f".');
  assert.equal(texts(new Exit('type', {}, 's').result(answer(made(), 1))),
    `${NOTE}Typed the text into textbox "Settings". It went to https://key.example on key.example: Settings…, Edit, "". You passed "#f".`);
  assert.match(texts(new Exit('type', {}, 's', true).result(answer(say`Look: ${untrusted('my key')}`, 3))), /<untrusted-page-content>\n‹hidden›\n</);
  const fails = (tab, quiet) => new Exit('type', {}, 's', quiet).error(Object.assign(new ToolError('no_element', say`No ${q('Edit')} there.`), { tab: { id: tab } }));
  assert.deepEqual([fails(3, true), fails(1, true), fails(3, false), fails(1, false)], ['No "‹hidden›" there.', `${NOTE}No "‹hidden›" there.`, 'No "Edit" there.', `${NOTE}No "Edit" there.`]);
});

test('what a quiet call is about is known when it ends, and app.js is told', () => {
  const exit = new Exit('handle_dialog', {}, 's');
  exit.quiet = true; // the dialog turned out to be one of a quiet call
  const r = exit.result(answer(words.say`Accepted it. The page is ${'Edit'} now.`, 3));
  assert.deepEqual([r.quiet, texts(r)], [true, 'Accepted it. The page is ‹hidden› now.']);
  assert.ok(!('quiet' in new Exit('handle_dialog', {}, 's').result(answer('x', 3))));
});

test('who is told to look at the page is told once what that would show', () => {
  const { say } = words;
  for (const [text, times] of [[say`Take a screenshot.`, 1], [say`Check it (read_page or screenshot). Look at the page.`, 1], [say`Look at the terminal.`, 1], [say`Pressed Enter.`, 0], [say`It says ${'screenshot'}.`, 0]]) {
    for (const tab of [1, 3]) {
      assert.equal([...texts(new Exit('type', {}, 's', true).result(answer(text, tab))).matchAll(SHOWS)].length, times, String(text));
      assert.equal([...new Exit('type', {}, 's', true).error(Object.assign(new ToolError('timeout', text), { tab: { id: tab } })).matchAll(SHOWS)].length, times, String(text));
      assert.equal([...texts(new Exit('type', {}, 's').result(answer(text, tab))).matchAll(SHOWS)].length, 0);
    }
  }
});

test('a text to be saved leaves only in `value`, only of evaluate with `save`, and only if it is one', () => {
  const save = () => new Exit('evaluate', { save: true }, 's', true);
  assert.deepEqual(save().result({ content: [], value: 'made-up key', tab: { id: 3 } }), { content: [], value: 'made-up key', quiet: true, tab: { id: 3 } });
  assert.deepEqual(save().result({ content: [], value: 'made-up key', tab: { id: 1 } }).content, [{ type: 'text', text: NOTE.trim() }]);
  // Careful mode that was turned on meanwhile keeps back what is for the conversation, and this is not.
  const later = (exit) => { exit.touch(1); exit.touched.get(1).was = false; return exit; };
  assert.equal(later(save()).result({ content: [], value: 'made-up key', tab: { id: 1 } }).value, 'made-up key');
  assert.throws(() => later(new Exit('evaluate', {}, 's')).result(answer('Result: 1', 1)), /turned on for this tab meanwhile/);
  for (const [name, args, quiet] of [['evaluate', {}, false], ['evaluate', { save: false }, false], ['evaluate', { save: 'true' }, false], ['type', { save: true }, true], ['type', {}, true], ['find', { save: true }, false], ['handle_dialog', {}, true]]) {
    for (const tab of [1, 3]) assert.ok(!('value' in new Exit(name, args, 's', quiet).result(answer('x', tab, { value: 'made-up key' }))), `${name} ${JSON.stringify(args)}`);
  }
  for (const value of [undefined, null, 5, { a: 1 }, ['a'], '', 'x'.repeat(100001)]) assert.throws(() => save().result({ content: [], value, tab: { id: 3 } }), (e) => e.code === 'not_saved' && /^Nothing was saved: /.test(e.message));
  assert.equal(save().result({ content: [], value: 'x'.repeat(100000), tab: { id: 3 } }).value.length, 100000);
});

test('every error of such a call says that nothing was saved, and says it once', () => {
  const fails = (code, text) => new Exit('evaluate', { save: true }, 's', true).error(Object.assign(new ToolError(code, text), { tab: { id: 3 } }));
  assert.equal(fails('timeout', words.say`It did not finish.`), 'It did not finish.\nNothing was saved.');
  assert.equal(fails('js_error', words.say`Nothing was run or saved: no.`), 'Nothing was run or saved: no.');
  assert.equal(fails('js_error', words.say`It failed. Nothing was saved, and so on.`), 'It failed. Nothing was saved, and so on.');
});
