// Every sentence of cctether's that a quiet call can say (SPEC §5.2, 存进文件，和不出声的调用) has to be said with
// say`…` (extension/background/said.js): a plain string counts as the page's there, and "Not done: …" would come
// out as "‹hidden›". This reads the sources and finds the plain ones, so that a new sentence can't be forgotten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SOURCES = ['tabs.js', 'careful.js', 'debugger.js', 'page-scripts.js',
  ...['args', 'errors', 'index', 'input', 'page', 'browser', 'logs', 'util', 'careful', 'save'].map((n) => `tools/${n}.js`)];
/** Plain ones that no quiet call comes to: drag and network_requests, which careful mode refuses, and names for scroll and select_option. */
const OTHERS = [
  /^`Screenshot \$\{args\.screenshot\} is a full-page one: drag needs/, /^'`from` and `to` are the same point: nothing to drag\.'$/,
  /^`There is no request #\$\{id\}/, /^'(top|bottom|\(none\))'$/,
];

/** The same for whole parts of the page library: a picture of all that an element scrolls, and upload_file. */
const PARTS = ['full capture of a scrolling element', 'upload_file (SPEC §5.2)'];

const AFTER = /^(return|case|typeof|in|of|throw|await|yield|new|else)$/; // a word after which a value comes

/** JavaScript as a list of tokens { k: str | tpl | re | id | num | p, v, from, to }. Templates: tag (or null), exprs (lists of tokens). */
function tokens(src) {
  let i = 0;
  const isValue = (t) => !!t && (t.k === 'id' ? !AFTER.test(t.v) : t.k !== 'p' || [')', ']'].includes(t.v));
  const template = (before) => {
    const t = { k: 'tpl', v: '', from: i++, exprs: [], tag: isValue(before) ? before.v : null };
    for (;;) {
      assert.ok(i < src.length, 'a template without an end');
      if (src[i] === '\\') { t.v += src.slice(i, i + 2); i += 2; } else if (src[i] === '`') { i++; break; } else if (src.startsWith('${', i)) { i += 2; t.exprs.push(list('}')); } else t.v += src[i++];
    }
    return { ...t, to: i };
  };
  /** Past what goes on until the sign `end`. */
  const past = (end) => {
    let set = false; // [...] in a regular expression
    for (i++; src[i] !== end || set; i++) {
      if (!src[i] || src[i] === '\n') throw new Error(`no ${end} in line ${src.slice(0, i).split('\n').length}`);
      if (src[i] === '\\') i++;
      else if (end === '/' && src[i] === '[') set = true;
      else if (src[i] === ']') set = false;
    }
    i++;
  };
  function list(end) {
    const out = [];
    for (let depth = 0; i < src.length;) {
      const from = i;
      const add = (k) => out.push({ k, v: src.slice(from, i), from, to: i });
      const rest = src.slice(i, i + 200);
      if (/^\s/.test(rest)) i++;
      else if (rest.startsWith('//')) i = (src.indexOf('\n', i) + 1 || src.length + 1) - 1;
      else if (rest.startsWith('/*')) i = src.indexOf('*/', i) + 2;
      else if (rest[0] === end && !depth) { i++; return out; } else if (rest[0] === '`') out.push(template(out.at(-1)));
      else if (/^['"]/.test(rest)) { past(rest[0]); add('str'); } else if (rest[0] === '/' && !isValue(out.at(-1)) && out.at(-1)?.v !== '}') { past('/'); add('re'); } else {
        const word = /^[\p{ID_Start}$_#][\p{ID_Continue}$]*/u.exec(rest) ?? /^\d[\w.]*/.exec(rest);
        if (word) { i += word[0].length; add(/^\d/.test(rest) ? 'num' : 'id'); continue; }
        if (/^[([{]/.test(rest)) depth++;
        if (/^[)\]}]/.test(rest)) depth--;
        i += (/^(===|!==|\?\?|\?\.|=>|==|!=|&&|\|\||\.\.\.|<=|>=)/.exec(rest)?.[0] ?? rest[0]).length;
        add('p');
      }
    }
    assert.ok(!end, `no ${end}`);
    return out;
  }
  return list(null);
}

/** Functions whose words are cctether's or are no words of a sentence at all: names, patterns, what is looked for or sent. */
const TAKES = new Set(['own', 'plural', 'q', 'given', 'said', 'includes', 'startsWith', 'endsWith', 'replace', 'replaceAll', 'split', 'join', 'test', 'has', 'get', 'getAttribute', 'lib', 'send']);
/** The plain texts among these tokens that can end up in a sentence. */
function plain(list) {
  const inside = []; // the function whose arguments we are in, '[' for an index, '' for any other bracket
  return list.filter((t, n) => {
    const [before, next] = [list[n - 1], list[n + 1]];
    if (t.k === 'p' && t.v === '(') inside.push(before?.k === 'id' ? before.v : '');
    else if (t.k === 'p' && t.v === '[') inside.push(before && (before.k === 'id' || [')', ']'].includes(before.v)) ? '[' : '');
    else if (t.k === 'p' && t.v === '{') inside.push('');
    else if (t.k === 'p' && [')', ']', '}'].includes(t.v)) inside.pop();
    if (t.k !== 'str' && (t.k !== 'tpl' || t.tag)) return false;
    if (!/[\p{L}\p{N}]/u.test(t.k === 'str' ? t.v.slice(1, -1) : t.v)) return false; // signs only
    if ([before, next].some((x) => x?.k === 'p' && /^[!=]==?$/.test(x.v)) || /^(case|typeof)$/.test(before?.v) || next?.v === 'in') return false; // compared
    return !inside.some((f) => f === '[' || TAKES.has(f));
  });
}

/** Where a sentence is made, and which of its arguments it is. */
const SAYS = { ToolError: 1, pausedError: 0, sayMore: 1, bad: 0, late: 0, ERR: 1, add: 0 };
/** Plain texts in what a source says: in say`…`, and as what an error says. */
function plainIn(src) {
  const found = new Set();
  const look = (list) => list.forEach((t, n) => {
    for (const e of t.exprs ?? []) {
      if (['say', 'and'].includes(t.tag)) for (const x of plain(e)) found.add(src.slice(x.from, x.to));
      look(e);
    }
    if (t.k !== 'id' || !Object.hasOwn(SAYS, t.v) || list[n + 1]?.v !== '(' || list[n - 1]?.v === 'function') return;
    let depth = 0;
    let nth = 0;
    const words = [];
    for (const x of list.slice(n + 1)) {
      if (x.k === 'p' && '([{'.includes(x.v)) depth++;
      if (x.k === 'p' && ')]}'.includes(x.v) && !--depth) break;
      if (x.v === ',' && depth === 1) nth++;
      else if (nth === SAYS[t.v]) words.push(x);
    }
    for (const x of plain(words.slice(SAYS[t.v] ? 0 : 1))) found.add(src.slice(x.from, x.to));
  });
  look(tokens(src));
  return [...found];
}

test('it finds what is plain, and only that', () => {
  const finds = (src, ...want) => assert.deepEqual(plainIn(src), want, src);
  finds("throw new ToolError('busy', 'Not done.');", "'Not done.'");
  finds("throw new ToolError('busy', `Not done: ${say`x`}.`);", '`Not done: ${say`x`}.`');
  finds("throw new ToolError('busy', ok ? say`Not done.` : 'Try again.');", "'Try again.'");
  finds("throw new ToolError('busy', say`Not done. ${ok ? 'Try' : say`x`} ${plural(3, 'tab')} ${list.join(', ')} ${a === 'b' ? 1 : 2}`);", "'Try'");
  finds("e.add(' And more.'); pausedError('It is paused.'); bad(`no ${k}`); sayMore(e, 'more');", "' And more.'", "'It is paused.'", '`no ${k}`', "'more'");
  finds("const a = b / 2; const c = /['\"`]/.test(d) ? say`x ${own('y')} ${v[0]} ${names['z']}` : say`It said ${f('one', { two: 'three' })}`; // 'four'", "'one'", "'three'");
  finds("return say`a`.and` ${x ? 'b' : ''}, ${'.'}`;", "'b'");
});

test('every sentence that a quiet call can come to is said with say`…`', () => {
  let sentences = 0;
  const left = new Set(OTHERS);
  for (const name of SOURCES) {
    let src = readFileSync(new URL(`../../extension/background/${name}`, import.meta.url), 'utf8');
    for (const part of name === 'page-scripts.js' ? PARTS : []) {
      const from = src.indexOf(`  // ---- ${part} -`);
      const to = src.indexOf('\n  // ---- ', from + 1);
      assert.ok(from > 0 && to > from, `no part "${part}"`);
      src = src.slice(0, from) + src.slice(to);
    }
    sentences += src.split('say`').length - 1;
    const found = plainIn(src).filter((x) => { const known = OTHERS.find((o) => o.test(x)); left.delete(known); return !known; });
    assert.deepEqual(found, [], `${name}: these would be hidden in a quiet call's answer`);
  }
  assert.ok(sentences > 1000, `only ${sentences} sentences were read`);
  assert.deepEqual([...left], [], 'no longer there: take them off the list');
});
