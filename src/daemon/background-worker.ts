/** A single non-overlapping worker. Wakeups during work coalesce into one
 * more pass. A periodic pass recovers missed events and transient failures. */
export class BackgroundWorker {
  readonly #signal: AbortSignal;
  readonly #intervalMs: number;
  readonly #run: (signal: AbortSignal) => Promise<unknown>;
  readonly #onError: (error: unknown) => void;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | undefined;
  #requested = false;

  constructor(
    signal: AbortSignal,
    intervalMs: number,
    run: (signal: AbortSignal) => Promise<unknown>,
    onError: (error: unknown) => void,
  ) {
    this.#signal = signal;
    this.#intervalMs = intervalMs;
    this.#run = run;
    this.#onError = onError;
    signal.addEventListener("abort", () => clearTimeout(this.#timer), { once: true });
  }

  wake(): void {
    if (this.#signal.aborted) return;
    if (this.#running) {
      this.#requested = true;
      return;
    }
    clearTimeout(this.#timer);
    this.#running = Promise.resolve()
      .then(async () => {
        if (!this.#signal.aborted) await this.#run(this.#signal);
      })
      .catch((error: unknown) => {
        if (this.#signal.aborted) return;
        try {
          this.#onError(error);
        } catch {
          // A warning sink cannot stop recovery of durable work.
        }
      })
      .finally(() => {
        this.#running = undefined;
        if (this.#signal.aborted) return;
        if (this.#requested) {
          this.#requested = false;
          this.wake();
        } else {
          this.#timer = setTimeout(() => this.wake(), this.#intervalMs);
          this.#timer.unref();
        }
      });
  }

  /** After abort, no new pass can begin and this joins the last one. */
  settled(): Promise<void> {
    return this.#running ?? Promise.resolve();
  }
}
