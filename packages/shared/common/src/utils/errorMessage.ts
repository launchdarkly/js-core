/**
 * Returns the string form of a value. This function does not throw, even when the conversion of
 * the value throws.
 *
 * @param value The value to convert.
 * @returns The result of `String(value)`. When that conversion throws, the result of
 * `Object.prototype.toString`. When that also throws, `'[unprintable value]'`.
 */
export function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      // Object.prototype.toString throws for a revoked proxy.
      return '[unprintable value]';
    }
  }
}

/**
 * Returns a message for a thrown value. This function does not throw for any value.
 *
 * The check for an Error uses the shape of the value, not the Error type of this realm. An
 * instanceof check does not recognize an Error that another realm creates.
 *
 * @param err The thrown value.
 * @returns The message property when the value is an object with a string message. Otherwise, or
 * when the read of the message property throws, the string form of the value.
 */
export function errorMessage(err: unknown): string {
  let message: unknown = err;
  try {
    if (
      err !== null &&
      typeof err === 'object' &&
      typeof (err as { message?: unknown }).message === 'string'
    ) {
      message = (err as { message: string }).message;
    }
  } catch {
    // The read of the message property throws for a revoked proxy, and a message getter can
    // throw.
  }
  return safeString(message);
}
