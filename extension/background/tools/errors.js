// Error type for every expected tool failure. `code` is one of the codes listed in tools/index.js;
// `message` is English and says what happened and what Claude should do next.

import { say } from '../said.js';

export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string | object} message a string, or a sentence that knows which words are the page's (../said.js)
   */
  constructor(code, message) {
    super(String(message));
    this.name = 'ToolError';
    this.code = code;
    this.said = message;
  }

  /** Say something else. */
  say(message) {
    this.said = message;
    this.message = String(message);
  }

  /** Say more, after what is said already. */
  add(more) {
    this.say(say`${this.said}${more}`);
  }
}

/** Say more in an error of any kind. (Another one's own words count as the page's: runTool puts the two together.) */
export function sayMore(e, more) {
  if (e instanceof ToolError) e.add(more);
  else e.more = say`${e.more ?? ''}${more}`;
}

/** A call stopped by the user's pause. app.js adds how to go on. */
export const pausedError = (message = say`Not done: the user paused cctether.`) => new ToolError('paused', message);

/** A call that got to its work only after its deadline: the service has given up on it, or is about to. */
export const tooLateError = () => new ToolError('timeout', say`Not done: the time for this call ran out before cctether got to it. Try again.`);
