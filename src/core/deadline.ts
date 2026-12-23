// Timers interrupt asynchronous waits. During synchronous preparation, SQLite
// writes or validation, the event loop may not get a chance to fire a timer
// before the next dispatch. Check elapsed time at those boundaries as well.
const deadlines = new WeakMap<
  AbortSignal,
  { expires: number; elapsed: AbortController }
>();

export function runSignal(parent: AbortSignal, timeoutMs: number) {
  const expires = performance.now() + timeoutMs;
  const elapsed = new AbortController();
  const signal = AbortSignal.any([
    parent,
    AbortSignal.timeout(timeoutMs),
    elapsed.signal,
  ]);
  deadlines.set(signal, { expires, elapsed });
  return signal;
}

export function checkDeadline(signal: AbortSignal) {
  const deadline = deadlines.get(signal);
  if (deadline && !signal.aborted && performance.now() >= deadline.expires)
    deadline.elapsed.abort(new DOMException("Time limit", "TimeoutError"));
  signal.throwIfAborted();
}
