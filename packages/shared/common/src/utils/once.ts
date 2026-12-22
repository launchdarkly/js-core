/**
 * Wraps a callback so only its first invocation runs. The flag is set before
 * the callback runs, so a throwing first call still consumes the wrapper.
 */
export default function once<T extends (...args: any[]) => void>(
  fn: T,
): (...args: Parameters<T>) => void {
  let called = false;
  return (...args: Parameters<T>) => {
    if (called) {
      return;
    }
    called = true;
    fn(...args);
  };
}
