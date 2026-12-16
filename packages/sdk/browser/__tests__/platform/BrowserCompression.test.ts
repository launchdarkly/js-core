import { CompressionStream as NodeCompressionStream } from 'node:stream/web';
import { gunzipSync } from 'node:zlib';

import createBrowserCompression from '../../src/platform/BrowserCompression';

const eventsBody = JSON.stringify([{ kind: 'custom', key: 'metric', creationDate: 1 }]);

// jsdom does not provide CompressionStream.
function restoreGlobal(name: string, value: unknown) {
  if (value === undefined) {
    delete (globalThis as any)[name];
  } else {
    (globalThis as any)[name] = value;
  }
}

describe('given a gzip CompressionStream', () => {
  const originalCompressionStream = (globalThis as any).CompressionStream;

  beforeEach(() => {
    (globalThis as any).CompressionStream = NodeCompressionStream;
  });

  afterEach(() => {
    restoreGlobal('CompressionStream', originalCompressionStream);
  });

  it('gzips the UTF-8 bytes of the body', async () => {
    const compression = createBrowserCompression();

    const compressed = await compression.gzip?.(eventsBody);

    expect(compressed).toBeInstanceOf(Uint8Array);
    expect(gunzipSync(compressed as Uint8Array).toString('utf8')).toBe(eventsBody);
  });

  it('gzips non-ASCII text as UTF-8', async () => {
    const compression = createBrowserCompression();
    const body = JSON.stringify([{ kind: 'custom', key: 'café-日本' }]);

    const compressed = await compression.gzip?.(body);

    expect(gunzipSync(compressed as Uint8Array).toString('utf8')).toBe(body);
  });
});

it('returns undefined when CompressionStream is not available', async () => {
  delete (globalThis as any).CompressionStream;
  const compression = createBrowserCompression();

  expect(await compression.gzip?.(eventsBody)).toBeUndefined();
});

it('returns undefined when the CompressionStream constructor throws', async () => {
  (globalThis as any).CompressionStream = jest.fn(() => {
    throw new Error('gzip is not supported');
  });
  const compression = createBrowserCompression();

  expect(await compression.gzip?.(eventsBody)).toBeUndefined();
});

it('returns undefined when the compression stream fails', async () => {
  (globalThis as any).CompressionStream = jest.fn(() => ({
    writable: {
      getWriter: () => ({
        write: () => Promise.reject(new Error('write failed')),
        close: () => Promise.resolve(),
      }),
    },
    readable: {
      getReader: () => ({ read: () => Promise.reject(new Error('read failed')) }),
    },
  }));
  const compression = createBrowserCompression();

  expect(await compression.gzip?.(eventsBody)).toBeUndefined();
});
