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
 * @param err The thrown value.
 * @returns The string form of the message when the value is an Error. Otherwise, or when the
 * type check or the read of the message throws, the string form of the value.
 */
export function errorMessage(err: unknown): string {
  let message: unknown = err;
  try {
    if (err instanceof Error) {
      message = err.message;
    }
  } catch {
    // The type check throws for a revoked proxy, and a message getter can throw.
  }
  return safeString(message);
}
