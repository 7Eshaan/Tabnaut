/**
 * The user's controls over a running task: pause and resume, take over (pause
 * while the user works the page themselves) and stop. The loop calls `gate`
 * before every model call and every action.
 */
export type RunState = 'running' | 'paused' | 'taken-over' | 'stopped';

export class RunControl {
  readonly #abort = new AbortController();
  #state: RunState = 'running';
  #tookOver = false;
  #waiters: Array<() => void> = [];
  #listeners = new Set<(state: RunState) => void>();

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  get state(): RunState {
    return this.#state;
  }

  #set(state: RunState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }

  onChange(listener: (state: RunState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  pause(): void {
    if (this.#state === 'running') this.#set('paused');
  }

  /** Pauses so the user can use the page; the model is told when they hand it back. */
  takeOver(): void {
    if (this.#state === 'running' || this.#state === 'paused') {
      this.#tookOver = true;
      this.#set('taken-over');
    }
  }

  resume(): void {
    if (this.#state !== 'paused' && this.#state !== 'taken-over') return;
    this.#set('running');
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
  }

  stop(): void {
    if (this.#state === 'stopped') return;
    this.#set('stopped');
    this.#abort.abort();
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
  }

  /** Waits while paused. Rejects once stopped. */
  async gate(): Promise<void> {
    while (this.#state === 'paused' || this.#state === 'taken-over') {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
    if (this.#state === 'stopped') throw stopped();
  }

  /** Whether the user took over since the last call (each take-over is reported once). */
  consumeTakeOver(): boolean {
    const tookOver = this.#tookOver;
    this.#tookOver = false;
    return tookOver;
  }

  /** Waits for `promise`, rejecting as soon as the task is stopped. */
  async race<T>(promise: Promise<T>): Promise<T> {
    if (this.#abort.signal.aborted) throw stopped();
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(stopped());
      this.#abort.signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          this.#abort.signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          this.#abort.signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  /** Sleeps, waking early (with a rejection) if the task is stopped. */
  sleep(ms: number): Promise<void> {
    return this.race(new Promise((resolve) => setTimeout(resolve, ms)));
  }
}

export function stopped(): DOMException {
  return new DOMException('The task was stopped', 'AbortError');
}

export function isStopped(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}
