import {
  EventSourceCapabilities,
  EventSourceInitDict,
  EventSource as LDEventSource,
  LDEventSourceFactory,
  Options,
  Requests,
  Response,
} from '@launchdarkly/js-client-sdk-common';

import DefaultBrowserEventSource from './DefaultBrowserEventSource';

/**
 * The native browser EventSource, which this SDK uses unless an override is configured, supports
 * none of the optional transport features.
 */
const DEFAULT_CAPABILITIES: EventSourceCapabilities = {
  customMethod: false,
  readTimeout: false,
  headers: false,
};

const defaultEventSourceFactory: LDEventSourceFactory = {
  createEventSource: (url: string, eventSourceInitDict: EventSourceInitDict): LDEventSource =>
    new DefaultBrowserEventSource(url, eventSourceInitDict),
  capabilities: DEFAULT_CAPABILITIES,
};

/**
 * The init that goes to the native fetch. A compressed body is a byte array and not a stream,
 * because a keepalive request does not accept a stream body.
 */
type BrowserRequestInit = Omit<Options, 'body' | 'compressBodyIfPossible'> & {
  body?: string | Uint8Array<ArrayBuffer>;
};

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
 * Gzips the UTF-8 bytes of the body into one byte array. The write and the read run at the same
 * time, because the stream holds the input until a read takes the output.
 */
async function gzip(body: string): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new CompressionStream('gzip');
  const writer = stream.writable.getWriter();
  const writing = writer.write(new TextEncoder().encode(body)).then(() => writer.close());
  const [, chunks] = await Promise.all([writing, readChunks(stream.readable.getReader(), [])]);
  return concatChunks(chunks);
}

export default class BrowserRequests implements Requests {
  private _eventSourceFactory: LDEventSourceFactory;
  private _enableEventCompression: boolean;

  /**
   * @param eventSourceFactory Optional override for the EventSource implementation. When omitted,
   * the native browser EventSource is used.
   * @param enableEventCompression When true, {@link BrowserRequests.fetch} gzips a POST body that
   * the caller marks with `compressBodyIfPossible`, if the browser provides `CompressionStream`.
   */
  constructor(eventSourceFactory?: LDEventSourceFactory, enableEventCompression?: boolean) {
    this._eventSourceFactory = eventSourceFactory ?? defaultEventSourceFactory;
    this._enableEventCompression = enableEventCompression ?? false;
  }

  private _canCompress(options: Options): boolean {
    return (
      this._enableEventCompression &&
      (options.compressBodyIfPossible ?? false) &&
      options.method?.toLowerCase() === 'post' &&
      typeof options.body === 'string' &&
      options.body.length > 0 &&
      typeof CompressionStream !== 'undefined'
    );
  }

  async fetch(url: string, options: Options = {}): Promise<Response> {
    // The native fetch does not know compressBodyIfPossible, so the init does not include it.
    const { compressBodyIfPossible, ...rest } = options;
    const init: BrowserRequestInit = { ...rest };

    // On page exit, the keepalive fetch must start before the page unloads. A timer can fail to
    // fire at that time, so do not race the compression against a timeout.
    if (this._canCompress(options)) {
      // When compression fails, the request sends the body uncompressed.
      const compressed = await gzip(options.body as string).catch(() => undefined);
      if (compressed) {
        init.body = compressed;
        init.headers = { ...options.headers, 'content-encoding': 'gzip' };
      }
    }

    return fetch(url, init);
  }

  createEventSource(url: string, eventSourceInitDict: EventSourceInitDict): LDEventSource {
    return this._eventSourceFactory.createEventSource(url, eventSourceInitDict);
  }

  getEventSourceCapabilities(): EventSourceCapabilities {
    // Coerce to booleans so a truthy non-boolean from a custom factory cannot read as
    // support for a feature the transport lacks.
    const capabilities = this._eventSourceFactory.capabilities;
    return {
      customMethod: capabilities?.customMethod === true,
      readTimeout: capabilities?.readTimeout === true,
      headers: capabilities?.headers === true,
    };
  }
}
