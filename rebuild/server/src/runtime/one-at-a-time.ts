/**
 * Work on one record, one piece at a time.
 *
 * A grid or a hedge is looked after by its runner every few seconds, and a
 * button ("Check now", creating a grid) can run a round as well. Two rounds on
 * the same record at once would both see an order missing and both send it, so
 * the second waits for the first.
 */

const tails = new WeakMap<object, Promise<unknown>>();

export function oneAtATime<T>(record: object, run: () => Promise<T>): Promise<T> {
  const before = tails.get(record);
  const next = before ? before.then(run, run) : run();
  tails.set(record, next.catch(() => undefined));
  return next;
}
