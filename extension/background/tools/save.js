// evaluate's `save` (SPEC §5.2): the text a script gives goes into a file on the computer Claude Code runs
// on, and not into the conversation. So nothing else that is said of such a script may hold a part of it, and
// errors do quote values ("sk_live_4e"... is not valid JSON; x is not a function). What is told of one is
// looked up in the lists here and never copied from it. No browser needed (server/test/careful-exit.test.js).

import { ToolError } from './errors.js';
import { say, own } from '../said.js';

/** The most characters (UTF-16 units) of such a text: as many as `type` takes, so that it can be typed again. */
export const SAVE_MAX = 100_000;
/** The name such a script runs under: by it the places in an error's stack that are in the script are known. */
export const SAVE_URL = 'cctether-save-script.js';

export const NONE_SAVED = say`\nNothing was saved.`;
const notSaved = (why, how) => new ToolError('not_saved', say`Nothing was saved: the script ran, but ${why}. If running it again does no harm, ${how}`);

/** What a script can give that is no text, by Chrome's names for it. */
const VALUES = {
  undefined: say`nothing (undefined)`, null: say`null`, boolean: say`true or false`, number: say`a number`, bigint: say`a bigint`, symbol: say`a symbol`,
  function: say`a function`, object: say`an object`, array: say`an array`, node: say`an element or another node of the page`, regexp: say`a regular expression`,
  date: say`a date`, map: say`a map`, set: say`a set`, error: say`an error (it was not thrown)`, promise: say`a promise`, typedarray: say`an array of numbers`, arraybuffer: say`a buffer`,
};

/** The text that Runtime.evaluate gave (o: a RemoteObject), if it can be saved. */
export function textOf(o) {
  if (o?.type === 'string') return savedText(o.value);
  const kind = o?.subtype ?? o?.type;
  throw notSaved(say`it gave ${Object.hasOwn(VALUES, kind) ? VALUES[kind] : say`another kind of value`}, not a text`, say`let it return a text: for an element its value or textContent, for several values JSON.stringify of them.`);
}

/** The same check of what is handed over in the end (Exit). */
export function savedText(value) {
  if (typeof value !== 'string') throw notSaved(say`it gave no text`, say`let it return one.`);
  if (!value) throw notSaved(say`the text it gave is empty`, say`check that it finds what it should: let it return only whether it does.`);
  if (value.length > SAVE_MAX) throw notSaved(say`the text it gave is longer than ${SAVE_MAX} characters`, say`let it return less.`);
  return value;
}

/** Kinds of errors by their usual names. Any other name could be a page's own, or be the value. */
const KINDS = new Set(['Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
  'AbortError', 'DataCloneError', 'DataError', 'EncodingError', 'HierarchyRequestError', 'IndexSizeError', 'InvalidAccessError', 'InvalidCharacterError',
  'InvalidStateError', 'NamespaceError', 'NetworkError', 'NotAllowedError', 'NotFoundError', 'NotReadableError', 'NotSupportedError', 'OperationError',
  'QuotaExceededError', 'SecurityError', 'TimeoutError', 'UnknownError', 'WrongDocumentError']);
/** What an error of Chrome's own means, without the words that it puts in. */
const MEANINGS = [
  [/^Cannot (?:read|set) properties of (?:null|undefined)\b/, say`it uses a property of something that is null or undefined, such as an element it did not find`],
  [/ is not a function$/, say`it calls something that is no function`],
  [/ is not a constructor$/, say`it uses \`new\` with something that is no class`],
  [/ is not defined$/, say`it uses a name that is not defined`],
  [/^Cannot access .* before initialization$/s, say`it uses a name before the line that declares it`],
  [/^Assignment to constant variable\.$/, say`it changes a const`],
  [/ is not iterable\b/, say`it goes through something that is no list`],
  [/ is not valid JSON$|^Unexpected end of JSON input$| in JSON at position \d+/, say`what it parses is not valid JSON`],
  [/ is not a valid selector\.?$/, say`the selector is not valid`],
  [/^Failed to fetch$/, say`a request failed (the address, the network, or another site that doesn't allow it)`],
  [/^Maximum call stack size exceeded$/, say`it calls itself without an end`],
  [/ermission denied|not allowed by the user agent/, say`the browser doesn't allow it`],
];

/** The place in the script: the first line of a stack, or the error itself, that is in it. Numbers only. */
function placeOf(d) {
  const at = (f) => (Number.isInteger(f?.lineNumber) && Number.isInteger(f.columnNumber) ? say` at line ${f.lineNumber + 1}, column ${f.columnNumber + 1}` : '');
  const f = d.stackTrace?.callFrames?.find((c) => c.url === SAVE_URL);
  if (f) return at(f);
  const [, line, column] = new RegExp(`\\n {4}at (?:[^\\n]*\\()?${SAVE_URL.replaceAll('.', '\\.')}:(\\d{1,6}):(\\d{1,7})\\)?(?:\\n|$)`).exec(String(d.exception?.description ?? '')) ?? [];
  return line ? say` at line ${Number(line)}, column ${Number(column)}` : d.url === SAVE_URL ? at(d) : '';
}

/**
 * Did Chrome refuse to run the script at all, because it is no valid JavaScript? (What eval() or an import in it complains
 * about comes without a script's number, and what JSON.parse does with a stack.)
 */
const refused = (d) => !!d.scriptId && d.exception?.className === 'SyntaxError' && !d.stackTrace && !/\n {4}at /.test(d.exception.description ?? '');

/** The error for a script that threw. d: Runtime.ExceptionDetails. */
export function threw(d, { awaited = false } = {}) {
  const ex = d.exception;
  if (!awaited && refused(d)) {
    return new ToolError('js_error', say`Nothing was run or saved: the script is not valid JavaScript${Number.isInteger(d.lineNumber) && Number.isInteger(d.columnNumber) ? say` (see line ${d.lineNumber + 1}, column ${d.columnNumber + 1})` : ''}. What the error says is left out, as with every error of a script with \`save_as\`.`);
  }
  let what;
  if (ex && ex.subtype !== 'error') {
    what = say`${ex.type === 'string' ? say`a text` : say`a value that is no error`} was thrown${placeOf(d)}`;
  } else {
    const [, name = '', message = ''] = /^(\w+)(?:: ([^]*?))?(?=\n {4}at |$)/.exec(String(ex?.description ?? '')) ?? [];
    const meaning = MEANINGS.find(([re]) => re.test(message))?.[1];
    what = say`${KINDS.has(name) ? own(name) : say`an error of its own kind`}${placeOf(d)}${meaning ? say` (${meaning})` : ''}`;
  }
  return new ToolError('js_error', say`The script failed: ${what}. What the error says is left out, as the value could be in it; to find out more, try the script on made-up data. Nothing was saved, and the script may have run up to there.`);
}
