/**
 * What to do after an exchange says "too many requests" (HTTP 429) or bans
 * this address for a while (418). Asking again before the wait is over makes
 * the ban longer, from minutes to days on Binance and Aster, so until then
 * nothing more is sent and the caller is told how long is left.
 */
export class RateHold {
  private until = 0;

  /** Note an answer. An order-count limit (-1015) does not stop reads, so it does not count. */
  observe(status: number, code: string, retryAfterMs: number | undefined): void {
    if ((status !== 429 && status !== 418) || code === "-1015") return;
    const wait = retryAfterMs ?? (status === 418 ? 120_000 : 10_000);
    this.until = Math.max(this.until, Date.now() + wait);
  }

  /** Whole seconds still to wait, or 0. */
  secondsLeft(): number {
    return Math.max(0, Math.ceil((this.until - Date.now()) / 1_000));
  }
}
