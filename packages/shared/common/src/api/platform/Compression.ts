/**
 * The interface for compressing request bodies. A platform provides it when the SDK may
 * compress event payloads. The event sender applies it before the request, so request
 * implementations receive the body that they send.
 */
export interface Compression {
  /**
   * Compress the UTF-8 encoding of the body with gzip. The platform omits this function when it
   * does not support gzip. Returns undefined when the platform cannot compress the input, so the
   * caller sends it uncompressed.
   */
  gzip?(body: string): Promise<Uint8Array | undefined>;
}
