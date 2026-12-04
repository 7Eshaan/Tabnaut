/**
 * Notices when the agent is going round in circles: the same step with the
 * same inputs on the same page again and again, or many actions in a row
 * that change nothing. First it warns the model; then it stops the task.
 */
export type GuardVerdict = 'ok' | 'warn' | 'stop';

export const REPEAT_WARN = 3;
export const REPEAT_STOP = 5;
export const UNCHANGED_WARN = 5;
export const UNCHANGED_STOP = 8;
const WINDOW = 10;

export class LoopGuard {
  #recent: string[] = [];
  #unchanged = 0;

  /**
   * Records one step. `changed` is whether the page visibly changed (left
   * undefined for steps that only read).
   */
  record(tool: string, input: unknown, url: string, changed?: boolean): GuardVerdict {
    const signature = `${tool}|${JSON.stringify(input)}|${url}`;
    this.#recent.push(signature);
    if (this.#recent.length > WINDOW) this.#recent.shift();
    const repeats = this.#recent.filter((item) => item === signature).length;

    if (changed === true) this.#unchanged = 0;
    else if (changed === false) this.#unchanged++;

    if (repeats >= REPEAT_STOP || this.#unchanged >= UNCHANGED_STOP) return 'stop';
    if (repeats >= REPEAT_WARN || this.#unchanged >= UNCHANGED_WARN) return 'warn';
    return 'ok';
  }

  /** Called when the user takes over: whatever they did counts as progress. */
  reset(): void {
    this.#recent = [];
    this.#unchanged = 0;
  }
}

export const GUARD_WARNING =
  "Warning: you've repeated this step or made no progress several times. Try a different approach, or use ask_user if you're stuck.";
