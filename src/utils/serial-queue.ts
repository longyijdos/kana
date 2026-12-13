// Runs tasks one at a time in submission order. A failed task rejects only its
// own promise; later tasks still run.
export class SerialTaskQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(task: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    if (!signal) {
      const result = this.tail.then(task);
      this.tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }

    if (signal.aborted) {
      return Promise.reject(abortError(signal));
    }

    const turn = this.tail;
    let releaseTurn!: () => void;
    this.tail = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(abortError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      void turn.then(async () => {
        signal.removeEventListener("abort", onAbort);
        if (settled || signal.aborted) {
          if (!settled) {
            settled = true;
            reject(abortError(signal));
          }
          releaseTurn();
          return;
        }
        try {
          resolve(await task());
        } catch (error) {
          reject(error);
        } finally {
          settled = true;
          releaseTurn();
        }
      });
    });
  }
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error(typeof signal.reason === "string" ? signal.reason : "Operation aborted.");
  error.name = "AbortError";
  return error;
}
