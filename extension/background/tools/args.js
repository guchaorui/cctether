// Defensive argument checks. The server validates against the JSON schemas in
// server/src/tools.js, but the extension does not trust its input blindly.

import { ToolError } from './errors.js';
import { say, own } from '../said.js';

const bad = (msg) => new ToolError('bad_args', msg);

export const int = (min, max) => (v, k) => {
  if (!Number.isInteger(v) || (min != null && v < min) || (max != null && v > max)) {
    const range = min != null && max != null ? say` between ${min} and ${max}` : min != null ? say` ≥ ${min}` : '';
    throw bad(say`\`${own(k)}\` must be an integer${range}.`);
  }
};

export const num = () => (v, k) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(say`\`${own(k)}\` must be a number.`);
};

export const bool = () => (v, k) => {
  if (typeof v !== 'boolean') throw bad(say`\`${own(k)}\` must be true or false.`);
};

export const str = (min = 0, max = 100000) => (v, k) => {
  if (typeof v !== 'string') throw bad(say`\`${own(k)}\` must be a string.`);
  if (v.length < min) throw bad(say`\`${own(k)}\` must not be empty.`);
  if (v.length > max) throw bad(say`\`${own(k)}\` is too long (at most ${max} characters).`);
};

export const oneOf = (...values) => (v, k) => {
  if (!values.includes(v)) throw bad(say`\`${own(k)}\` must be one of: ${own(values.map((x) => JSON.stringify(x)).join(', '))}.`);
};

export const strOrStrings = (maxItems, maxLen = 10000) => (v, k) => {
  const list = Array.isArray(v) ? v : [v];
  if (!list.length || list.length > maxItems || list.some((x) => typeof x !== 'string' || x.length > maxLen)) {
    throw bad(say`\`${own(k)}\` must be a string or an array of 1–${maxItems} strings.`);
  }
};

export const listOf = (maxItems, item) => (v, k) => {
  if (!Array.isArray(v) || v.length > maxItems) throw bad(say`\`${own(k)}\` must be an array of at most ${maxItems} items.`);
  v.forEach((x, i) => item(x, `${k}[${i}]`));
};

/** An object with only the given fields (each checked; null counts as absent). */
export const obj = (spec) => (v, k) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad(say`\`${own(k)}\` must be an object.`);
  for (const [kk, vv] of Object.entries(v)) {
    if (!Object.hasOwn(spec, kk)) throw bad(say`Unknown field \`${own(kk)}\` in \`${own(k)}\`. Valid fields: ${own(Object.keys(spec).join(', '))}.`);
    if (vv != null) spec[kk](vv, `${k}.${kk}`);
  }
};

export const pattern = (re, hint) => (v, k) => {
  if (typeof v !== 'string' || !re.test(v)) throw bad(say`\`${own(k)}\` must be ${own(hint)}.`);
};

/** Shared argument specs. */
export const A = {
  tab: int(0),
  ref: int(1),
  selector: str(1, 2000),
  text: str(1, 1000),
  screenshot: int(1),
  x: num(),
  y: num(),
  timeout: (max) => int(100, max),
};

/**
 * Check `args` against `spec` ({ name: validator }). Unknown keys are rejected; null counts as
 * absent. Returns a clean copy.
 */
export function checkArgs(tool, args, spec, required = []) {
  if (args == null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) throw bad(say`Arguments for ${own(tool)} must be an object.`);
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(spec, k)) {
      const valid = Object.keys(spec);
      throw bad(say`Unknown argument \`${own(k)}\` for ${own(tool)}.${valid.length ? say` Valid arguments: ${own(valid.join(', '))}.` : say` It takes no arguments.`}`);
    }
    if (v === null || v === undefined) continue;
    spec[k](v, k);
    out[k] = v;
  }
  for (const k of required) {
    if (out[k] === undefined) throw bad(say`\`${own(k)}\` is required for ${own(tool)}.`);
  }
  return out;
}
