// Careful mode's one rule for text (SPEC §5.2): only what is known to be an ordinary word is handed
// over, the rest becomes a marker. It never looks for secrets, so there is none it could miss for
// not knowing its shape. What it lets through is still no promise: a password can be a plain word.
// Pure functions, no browser needed (server/test/careful.test.js).

import { ENGLISH, WEB, NAMES } from './vocab.js';

/** What stands where something was left out. It is refused in every tool's arguments. */
export const HIDDEN = '‹hidden›';

const listOf = (text) => text.split(/\s+/).filter(Boolean);
const words = new Set([...listOf(ENGLISH), ...listOf(WEB)]);
const names = new Set(listOf(NAMES));

// Letters of these scripts are handed over as they are: keys and codes are written in Latin letters
// and digits. (Their digits are not letters. Full-width Latin letters count as Latin.)
const SCRIPTS = ['Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo', 'Cyrillic', 'Greek', 'Armenian', 'Georgian', 'Hebrew',
  'Arabic', 'Devanagari', 'Bengali', 'Tamil', 'Telugu', 'Thai', 'Lao', 'Khmer', 'Myanmar', 'Ethiopic'];
// (Some letters are never drawn, such as U+3164: they hold a run together like any other sign.)
const OTHER_LETTER = new RegExp(`^(?=[\\p{L}\\p{M}])(?!\\p{Default_Ignorable_Code_Point})[${SCRIPTS.map((s) => `\\p{Script=${s}}`).join('')}ー]$`, 'u');
/** A code can be written in these, too: so many in a row are left out. */
const NUMERALS = '零〇一二三四五六七八九十百千万亿两幺廿卅壹贰叁肆伍陆柒捌玖拾佰仟貳貮參叄陸兩萬億弌弍弎';
const NUMERALS_IN_A_ROW = 3;

// What a character is. A run (no white space in it) falls apart where that changes; RUN is judged as a word.
const [RUN, OTHER, NUMERAL, CJK_SIGN, DASH, SPACE, BREAK] = [1, 2, 3, 4, 5, 6, 7];
const KIND = new Uint8Array(0x10000); // of the characters up to U+FFFF; 0: not known yet
const setKind = (chars, kind) => { for (const c of chars) KIND[c.charCodeAt(0)] = kind; };
setKind(NUMERALS, NUMERAL);
setKind('、。〈〉《》「」『』【】〔〕・！（），．：；？～', CJK_SIGN);
setKind('—–→←↑↓·•…', DASH); // between words, also without a space; never part of a key
// (No others count as white space: one of no width could make words out of a key.)
setKind(' \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\u3000', SPACE);
setKind('\n\r\t\v\f\u0085\u2028\u2029', BREAK); // between lines, and between the cells of a table
KIND.fill(RUN, 0x21, 0x7f);
function kindOf(code) {
  if (code > 0xffff) return OTHER_LETTER.test(String.fromCodePoint(code)) ? OTHER : RUN;
  return KIND[code] || (KIND[code] = OTHER_LETTER.test(String.fromCharCode(code)) ? OTHER : RUN);
}

const LEAD = /^["'“‘«`([{<]{1,3}/;
const TRAIL = /["'”’»`)\]}>.,:;?!*]{1,4}$/;
/** Signs only, and few of them. */
const SIGNS = /^[-!"#$%&'()*+,./:;<=>?@[\\\]^_`{|}~“”‘’«»©®™]{1,3}$/;
const ENDING = /^([A-Za-z]+)['’](?:s|t|re|ve|ll|d|m)$/;
/** These short ones are what a button says all by itself. */
const ALONE = new Set(['OK', 'Ok', 'No', 'NO', 'Go', 'GO', 'On', 'ON', 'Up', 'ID', 'AI', 'or', 'OR']);
const LONG_ENOUGH = 3;
/** So many short words in a row are no sentence, whatever stands beside them; nor are so many single letters. */
const SHORT_IN_A_ROW = 4;
const LETTERS_IN_A_ROW = 2;

/** Without the signs around it. Marks: how many "!" there may be, and how many "*". More is no punctuation, and stays. */
function bareOf(s, marks = 1) {
  const tail = TRAIL.exec(s)?.[0] ?? '';
  const many = (sign) => tail.split(sign).length - 1 > marks;
  return (many('!') || many('*') ? s : s.slice(0, s.length - tail.length)).replace(LEAD, '');
}

const oneCase = (w) => /^(?:[a-z]+|[A-Z][a-z]*|[A-Z]+)$/.test(w);
const letters = (w) => w.replace(/[^A-Za-z]/g, '').length;
const listed = (w) => oneCase(w) && words.has(w.toLowerCase());

/** (With a hyphen also as the first word of a line: Read-only) */
const named = (word) => names.has(word) || (word.includes('-') && names.has(word[0].toLowerCase() + word.slice(1)));

/** The part for a word: len, how long it is if it may be said, else 0; name: it needs no company, however short it is. */
function judge(piece) {
  if (piece.length > 60) return { len: 0 };
  const word = bareOf(piece);
  if (named(piece) || named(word)) return { len: letters(word), name: true }; // (e.g. is one with its dots)
  if (listed(word) || word === 'a' || word === 'A' || word === 'I') return { len: word.length };
  const m = ENDING.exec(word);
  if (m && (listed(m[1]) || names.has(m[1]) || (oneCase(m[1]) && words.has(word.toLowerCase().replace('’', "'"))))) return { len: word.length };
  // The names of settings: CF_ACCESS_CLIENT_SECRET
  if (/^[A-Z]{2,}(?:_[A-Z]{2,})+$/.test(word) && word.split('_').every(listed)) return { len: word.length };
  return { len: 0 };
}

/** Leave out what comes `many` times in a row or more, with nothing but signs in between. */
function leaveOutRows(parts, many, is) {
  let row = [];
  const over = () => {
    if (row.length >= many) for (const p of row) p.len = 0;
    row = [];
  };
  for (const p of parts) {
    if (is(p)) row.push(p);
    else if (!p.sign) over();
  }
  over();
}

/** Short words need company: there are pages that write a key letter by letter, or two by two. */
function decide(parts, text) {
  const short = (p) => p.len > 0 && p.len < LONG_ENOUGH && !p.name;
  if (parts.some(short)) {
    leaveOutRows(parts, SHORT_IN_A_ROW, short);
    leaveOutRows(parts, LETTERS_IN_A_ROW, (p) => p.len === 1 && !p.name);
    const said = (p) => p.other || p.name || p.len > 0;
    const others = parts.filter((p) => !p.sign);
    const alone = others.length === 1 && ALONE.has(bareOf(text.slice(others[0].from, others[0].to)));
    // First the single letters: what stood beside one of them may lose its company with it.
    for (const least of [1, 2]) {
      for (let i = 0; i < parts.length && !alone;) {
        let n = i;
        while (n < parts.length && (parts[n].sign || said(parts[n]))) n++;
        const group = parts.slice(i, n);
        if (!group.some((p) => p.len >= LONG_ENOUGH || (least === 2 && p.other))) for (const p of group) if (p.len === least && !p.name) p.len = 0;
        i = Math.max(n, i + 1);
      }
    }
  }
  for (const p of parts) p.shown = !!(p.sign || p.other || p.name || p.len);
}

const NONE = new Set();

/** The parts of one line, text from `at` to `end`: { from, to } and one of sign, other (letters), name, len (of a word). None of them: left out. */
function partsOf(text, at, end, show) {
  const parts = [];
  while (at < end) {
    if (KIND[text.charCodeAt(at)] === SPACE) {
      at++;
      continue;
    }
    let to = at;
    let kinds = 0; // which there are in this run
    while (to < end) {
      const kind = kindOf(text.codePointAt(to));
      if (kind === SPACE) break;
      kinds |= 1 << kind;
      to += text.codePointAt(to) > 0xffff ? 2 : 1;
    }
    const run = to - at <= 300 ? text.slice(at, to) : null; // (nothing that long is known)
    if (run && show.size && (show.has(run) || show.has(bareOf(run, 0)))) parts.push({ from: at, to, len: letters(run), name: true }); // (AB12! may be more than Claude knew when it wrote AB12)
    else if (kinds === 1 << RUN && run && !run.includes(HIDDEN[0])) parts.push(wordOf(run, at, to));
    else if ((kinds & (1 << RUN)) && isAddress(text, at, to)) parts.push({ from: at, to });
    else pieces(text, at, to, parts);
    at = to;
  }
  return parts;
}

function isAddress(text, from, to) {
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x40 || (c === 0x3a && text.startsWith('://', i) && i + 3 <= to)) return true;
  }
  return false;
}

function wordOf(piece, from, to) {
  if (piece.includes('@') || piece.includes('://')) return { from, to };
  return SIGNS.test(piece) ? { from, to, sign: true } : { from, to, ...judge(piece) };
}

/** A run of several kinds: where one ends and the next begins. */
function pieces(text, at, end, parts) {
  while (at < end) {
    if (text.startsWith(HIDDEN, at)) { // left out before
      parts.push({ from: at, to: at += HIDDEN.length });
      continue;
    }
    const from = at;
    let kind = 0;
    let numerals = 0; // at the end of a piece of letters
    while (at < end) {
      const code = text.codePointAt(at);
      let k = kindOf(code);
      if (k === NUMERAL) k = OTHER;
      if ((kind && k !== kind) || (at > from && text.startsWith(HIDDEN, at))) break;
      kind = k;
      at += code > 0xffff ? 2 : 1;
    }
    if (kind === OTHER) {
      // A number within them is a piece of its own.
      let last = from;
      for (let i = from; i <= at; i++) {
        if (i < at && KIND[text.charCodeAt(i)] === NUMERAL) {
          numerals++;
          continue;
        }
        if (numerals >= NUMERALS_IN_A_ROW) {
          if (i - numerals > last) parts.push({ from: last, to: i - numerals, other: true });
          parts.push({ from: i - numerals, to: i });
          last = i;
        }
        numerals = 0;
      }
      if (at > last) parts.push({ from: last, to: at, other: true });
    } else if (kind === RUN) parts.push(at - from <= 300 ? wordOf(text.slice(from, at), from, at) : { from, to: at });
    else parts.push({ from, to: at, sign: kind === CJK_SIGN || at - from <= 3 });
  }
}

/** No more of a text than this is looked at: the rest is left out. */
export const MAX_TEXT = 2_000_000;

/** Where the line that begins at `at` ends: past MAX_TEXT, if it goes on there. */
function lineEnd(text, at) {
  while (at < text.length && at <= MAX_TEXT && KIND[text.charCodeAt(at)] !== BREAK) at++;
  return at;
}

/**
 * Which parts of a text may be handed over: [{ from, to, shown }], in order; what is between them is
 * white space. show: words Claude knows and asked for, a Set.
 * The text must be whole, never cut before: a key cut in two can begin with a word.
 */
export function spans(text, show = NONE) {
  text = String(text);
  const out = [];
  for (let at = 0; at < text.length; at++) {
    const end = lineEnd(text, at);
    if (end > MAX_TEXT) {
      out.push({ from: at, to: text.length, shown: false });
      break;
    }
    const parts = partsOf(text, at, end, show);
    decide(parts, text);
    for (const { from, to, shown } of parts) out.push({ from, to, shown });
    at = end;
  }
  return out;
}

/** The first line of a text as it may be handed over; at: where in the text it begins, end: where it ends. */
function filterLine(text, at, end, show) {
  const parts = partsOf(text, at, end, show);
  decide(parts, text);
  if (parts.every((p) => p.shown)) return text.slice(at, end);
  let out = '';
  let hid = false; // the last thing written was the marker
  for (const p of parts) {
    // Several side by side are one: how many there were is not told. (Lines and cells stay apart.)
    if (p.shown || !hid) out += text.slice(at, p.from) + (p.shown ? text.slice(p.from, p.to) : HIDDEN);
    at = p.to;
    hid = !p.shown;
  }
  return out + text.slice(at, end);
}

/**
 * The text as it may be handed over. Filtering it once more changes nothing (unless the markers made it longer than MAX_TEXT).
 * enough: stop after the line in which the result has got so long (for reading a page part by part).
 */
export function filterText(raw, show = NONE, enough = Infinity) {
  const text = String(raw ?? '');
  const out = [];
  let length = 0;
  for (let at = 0; at < text.length && length < enough; at++) {
    const end = lineEnd(text, at);
    if (end > MAX_TEXT) { // (A line that goes on past the limit is left out whole.)
      out.push(HIDDEN);
      break;
    }
    const line = filterLine(text, at, end, show);
    out.push(line, text.slice(end, end + 1));
    length += line.length + 1;
    at = end;
  }
  return out.join('');
}

/** Where an address leads, and nothing that could be a key: "https://example.com". */
export function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.host) return `${u.protocol}//${u.host}`;
    return u.href === 'about:blank' ? u.href : u.protocol;
  } catch {
    return '(no address)';
  }
}

/** Cut a filtered text to max characters, but never within a marker: a part of one could be taken for a value. */
export function shorten(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, notInMarker(text, Math.max(0, max - 1)))}…`;
}

/** Where the markers are in a filtered text: [from, to) each. */
export function markersIn(text) {
  const out = [];
  for (let at = text.indexOf(HIDDEN); at !== -1; at = text.indexOf(HIDDEN, at + HIDDEN.length)) out.push([at, at + HIDDEN.length]);
  return out;
}

/** at, or where the marker begins that it is in. */
export function notInMarker(text, at) {
  const from = text.lastIndexOf(HIDDEN[0], at - 1);
  return from >= 0 && from < at && at < from + HIDDEN.length && text.startsWith(HIDDEN, from) ? from : at;
}
