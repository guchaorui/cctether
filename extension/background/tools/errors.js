// Error type for every expected tool failure. `code` is one of the codes listed in tools/index.js;
// `message` is English and says what happened and what Claude should do next.

export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/** A call stopped by the user's pause. app.js adds how to go on. */
export const pausedError = (message = 'Not done: the user paused cctether.') => new ToolError('paused', message);

/** A call that got to its work only after its deadline: the service has given up on it, or is about to. */
export const tooLateError = () => new ToolError('timeout', 'Not done: the time for this call ran out before cctether got to it. Try again.');
