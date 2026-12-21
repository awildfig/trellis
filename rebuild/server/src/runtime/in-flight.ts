/**
 * What the bots are waiting on the exchange for, so a shutdown can let it
 * finish.
 *
 * A round that has just opened a trade may still be placing its stop. Ending
 * the process there leaves the position waiting for the next start, so the
 * server counts the exchange calls its runners have open and gives them a
 * moment to come back before it exits.
 */

export class InFlight {
  private open = 0;

  get count(): number {
    return this.open;
  }

  /** Count one piece of work from its start until it is over. Returns the "over" call; a second call does nothing. */
  begin(): () => void {
    this.open += 1;
    let over = false;
    return () => {
      if (over) return;
      over = true;
      this.open -= 1;
    };
  }

  /** The same object, with every call it makes counted while its answer is awaited. */
  watch<T extends object>(venue: T | null): T | null {
    if (!venue) return null;
    return new Proxy(venue, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const answer = value.apply(target, args);
          if (!(answer instanceof Promise)) return answer;
          return answer.finally(this.begin());
        };
      },
    });
  }

  /**
   * Resolve true once nothing has been open for `quietMs` (a round makes one
   * call after another, so a single zero is not the end of it), or false when
   * `limitMs` has passed first.
   */
  async settled(limitMs: number, quietMs = 100): Promise<boolean> {
    // The clock that only runs forward: a corrected wall clock must not stretch the wait.
    const deadline = performance.now() + limitMs;
    let quietSince = performance.now();
    for (;;) {
      const now = performance.now();
      if (this.open > 0) quietSince = now;
      else if (now - quietSince >= quietMs) return true;
      if (now >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
