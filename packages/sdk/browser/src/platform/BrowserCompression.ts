import { Compression } from '@launchdarkly/js-client-sdk-common';

function readChunks(
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  chunks: Uint8Array<ArrayBuffer>[],
): Promise<Uint8Array<ArrayBuffer>[]> {
  return reader.read().then(({ done, value }) => {
    if (done) {
      return chunks;
    }
    if (value) {
      chunks.push(value);
    }
    return readChunks(reader, chunks);
  });
}

function concatChunks(chunks: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  chunks.forEach((chunk) => {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  });
  return output;
}

/**
 * Gzip compression through the browser `CompressionStream` API. The event sender applies it
 * before the request, so request implementations stay unaware of compression.
 */
export default function createBrowserCompression(): Compression {
  return {
    async gzip(body: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
      if (typeof CompressionStream === 'undefined') {
        return undefined;
      }

      // On page exit, the keepalive fetch must start before the page unloads. A timer can fail to
      // fire at that time, so do not race the compression against a timeout.
      try {
        const stream = new CompressionStream('gzip');
        const writer = stream.writable.getWriter();
        const writing = writer.write(new TextEncoder().encode(body)).then(() => writer.close());
        const [, chunks] = await Promise.all([
          writing,
          readChunks(stream.readable.getReader(), []),
        ]);
        return concatChunks(chunks);
      } catch {
        // A failed compression sends the body uncompressed.
        return undefined;
      }
    },
  };
}
