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

test('only the marker itself is refused as a value', () => {
  for (const v of ['‹hidden›', 'my ‹hidden› key', ['a', '‹hidden›'], { files: [{ name: '‹hidden›' }] }]) assert.throws(() => refuseMarker(v), /is what cctether writes/);
  for (const v of ['hidden', '‹hiddenness›', '‹hidden', '«hidden»', 5, null, undefined, ['a'], {}]) refuseMarker(v);
});
