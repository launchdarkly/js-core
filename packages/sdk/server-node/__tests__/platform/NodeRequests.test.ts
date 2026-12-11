import * as http from 'http';
import * as zlib from 'zlib';

import NodeRequests from '../../src/platform/NodeRequests';

const PORT = '3333';
const TEXT_RESPONSE = 'Test Text';
const JSON_RESPONSE = '{"text": "value"}';

interface TestRequestData {
  body: string | Buffer;
  method: string | undefined;
  headers: http.IncomingHttpHeaders;
}

let resolve: (value: TestRequestData | PromiseLike<TestRequestData>) => void;
let promise: Promise<TestRequestData>;
let server: http.Server;
let resetResolve: () => void;
let resetPromise: Promise<void>;

beforeEach(() => {
  resetPromise = new Promise((res) => {
    resetResolve = res;
  });

  promise = new Promise<TestRequestData>((res) => {
    resolve = res;
  });
  server = http.createServer({ keepAlive: false }, (req, res) => {
    const chunks: any[] = [];
    req.on('data', (chunk) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve({
        method: req.method,
        body:
          req.headers['content-encoding'] === 'gzip'
            ? Buffer.concat(chunks)
            : Buffer.concat(chunks).toString(),
        headers: req.headers,
      });
    });
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Connection', 'close');
    if ((req.url?.indexOf('json') || -1) >= 0) {
      res.end(JSON_RESPONSE);
    } else if ((req.url?.indexOf('interrupt') || -1) >= 0) {
      res.destroy();
    } else if ((req.url?.indexOf('404') || -1) >= 0) {
      res.statusCode = 404;
      res.end();
    } else if ((req.url?.indexOf('reset') || -1) >= 0) {
      res.statusCode = 200;
      res.flushHeaders();
      res.write('potato');
      setTimeout(() => {
        res.destroy();
        resetResolve();
      }, 0);
    } else if ((req.url?.indexOf('gzip') || -1) >= 0) {
      res.setHeader('Content-Encoding', 'gzip');
      res.end(zlib.gzipSync(Buffer.from(JSON_RESPONSE, 'utf8')));
    } else {
      res.end(TEXT_RESPONSE);
    }
  });
  server.listen(PORT);
});

afterEach(
  async () =>
    new Promise((resolveClose) => {
      server.close(resolveClose);
    }),
);

describe('given a default instance of NodeRequests', () => {
  const requests = new NodeRequests();
  it('can make a basic get request', async () => {
    const res = await requests.fetch(`http://localhost:${PORT}`);
    expect(res.headers.get('content-type')).toEqual('text/plain');
    expect(res.status).toEqual(200);
    const text = await res.text();
    expect(text).toEqual(TEXT_RESPONSE);
    const serverResult = await promise;
    expect(serverResult.method).toEqual('GET');
    expect(serverResult.body).toEqual('');
  });

  it('can get json from a response', async () => {
    const res = await requests.fetch(`http://localhost:${PORT}/json`);
    expect(res.headers.get('content-type')).toEqual('text/plain');
    const json = await res.json();
    expect(json).toEqual({ text: 'value' });
    const serverResult = await promise;
    expect(serverResult.method).toEqual('GET');
    expect(serverResult.body).toEqual('');
  });

  it('can handle errors establishing a connection', async () =>
    expect(async () => requests.fetch(`http://badurl:${PORT}/json`)).rejects.toThrow());

  it('can handle handle errors after a connection is established', async () =>
    expect(async () => requests.fetch(`http://localhost:${PORT}/interrupt`)).rejects.toThrow());

  it('can handle status codes', async () => {
    const res = await requests.fetch(`http://localhost:${PORT}/404`);
    expect(res.headers.get('content-type')).toEqual('text/plain');
    expect(res.status).toEqual(404);

    const serverResult = await promise;
    expect(serverResult.method).toEqual('GET');
    expect(serverResult.body).toEqual('');
  });

  it('can make a basic post', async () => {
    await requests.fetch(`http://localhost:${PORT}`, { method: 'POST', body: 'BODY TEXT' });
    const serverResult = await promise;
    expect(serverResult.method).toEqual('POST');
    expect(serverResult.body).toEqual('BODY TEXT');
  });

  it('can make a basic post ignoring compressBodyIfPossible', async () => {
    await requests.fetch(`http://localhost:${PORT}`, {
      method: 'POST',
      body: 'BODY TEXT',
      compressBodyIfPossible: true,
    });
    const serverResult = await promise;
    expect(serverResult.method).toEqual('POST');
    expect(serverResult.body).toEqual('BODY TEXT');
  });

  it('can make a request with headers', async () => {
    await requests.fetch(`http://localhost:${PORT}`, {
      method: 'POST',
      body: 'BODY TEXT',
      headers: {
        'Sample-Header': 'Some header value',
      },
    });
    const serverResult = await promise;
    expect(serverResult.method).toEqual('POST');
    expect(serverResult.body).toEqual('BODY TEXT');
    expect(serverResult.headers['sample-header']).toEqual('Some header value');
  });

  it('rejection is handled for response even if not awaited', async () => {
    const res = await requests.fetch(`http://localhost:${PORT}/reset`);
    expect(res.status).toEqual(200);
    await resetPromise;
  });

  it('rejection is propagated with json promise', async () => {
    const res = await requests.fetch(`http://localhost:${PORT}/reset`);
    expect(res.status).toEqual(200);

    await expect(async () => {
      await res.json();
    }).rejects.toThrow();
  });

  it('includes accept-encoding header', async () => {
    await requests.fetch(`http://localhost:${PORT}/gzip`, { method: 'GET' });
    const serverResult = await promise;
    expect(serverResult.method).toEqual('GET');
    expect(serverResult.headers['accept-encoding']).toEqual('gzip');
  });

  it('can get compressed json from a response', async () => {
    const res = await requests.fetch(`http://localhost:${PORT}/gzip`, { method: 'GET' });
    expect(res.headers.get('content-type')).toEqual('text/plain');
    const json = await res.json();
    expect(json).toEqual({ text: 'value' });
    const serverResult = await promise;
    expect(serverResult.method).toEqual('GET');
    expect(serverResult.body).toEqual('');
  });
});

describe('given a request to a server that never responds', () => {
  let hangingServer: http.Server;
  let hangingPort: number;

  beforeAll(
    async () =>
      new Promise<void>((resolveListening) => {
        hangingServer = http.createServer((_req, _res) => {
          // Intentionally never respond — simulates a hung upstream.
        });
        hangingServer.listen(0, () => {
          hangingPort = (hangingServer.address() as { port: number }).port;
          resolveListening();
        });
      }),
  );

  afterAll(
    async () =>
      new Promise<void>((resolveClose) => {
        hangingServer.close(() => resolveClose());
      }),
  );

  it('rejects with "Request timed out" when the timeout elapses', async () => {
    const requests = new NodeRequests();
    await expect(
      requests.fetch(`http://localhost:${hangingPort}`, { timeout: 50 }),
    ).rejects.toThrow('Request timed out');
  });
});

describe('given an instance of NodeRequests with enableEventCompression turned on', () => {
  const requests = new NodeRequests(undefined, undefined, undefined, undefined, true);
  it('can make a basic post with compressBodyIfPossible enabled', async () => {
    await requests.fetch(`http://localhost:${PORT}`, {
      method: 'POST',
      body: 'BODY TEXT',
      compressBodyIfPossible: true,
    });
    const serverResult = await promise;
    expect(serverResult.method).toEqual('POST');
    expect(serverResult.headers['content-encoding']).toEqual('gzip');
    expect(serverResult.body).toEqual(zlib.gzipSync('BODY TEXT'));
  });

  it('can make a basic post with compressBodyIfPossible disabled', async () => {
    await requests.fetch(`http://localhost:${PORT}`, {
      method: 'POST',
      body: 'BODY TEXT',
      compressBodyIfPossible: false,
    });
    const serverResult = await promise;
    expect(serverResult.method).toEqual('POST');
    expect(serverResult.headers['content-encoding']).toBeUndefined();
    expect(serverResult.body).toEqual('BODY TEXT');
  });

  it('does not compress a Uint8Array body', async () => {
    await requests.fetch(`http://localhost:${PORT}`, {
      method: 'POST',
      body: new TextEncoder().encode('plain-bytes'),
      compressBodyIfPossible: true,
    });
    const serverResult = await promise;
    expect(serverResult.headers['content-encoding']).toBeUndefined();
    expect(serverResult.body).toEqual('plain-bytes');
  });

  it('does not compress a Buffer body', async () => {
    await requests.fetch(`http://localhost:${PORT}`, {
      method: 'POST',
      body: Buffer.from('buffer-bytes'),
      compressBodyIfPossible: true,
    });
    const serverResult = await promise;
    expect(serverResult.headers['content-encoding']).toBeUndefined();
    expect(serverResult.body).toEqual('buffer-bytes');
  });

  it('does not compress an empty string body', async () => {
    await requests.fetch(`http://localhost:${PORT}`, {
      method: 'POST',
      body: '',
      compressBodyIfPossible: true,
    });
    const serverResult = await promise;
    expect(serverResult.headers['content-encoding']).toBeUndefined();
    expect(serverResult.body).toEqual('');
  });
});

describe('given an instance of NodeRequests with a proxyAgent and proxyOptions both supplied', () => {
  it('logs a warning and uses the supplied proxyAgent instead of building one from proxyOptions', async () => {
    const agent = new http.Agent({ keepAlive: false });
    // addRequest exists at runtime but is not part of the public http.Agent type.
    // @ts-ignore
    const addRequestSpy = jest.spyOn(agent, 'addRequest');
    const logger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };

    const requests = new NodeRequests(
      undefined,
      { host: 'proxy.invalid', port: 8080 },
      agent,
      logger,
    );
    await requests.fetch(`http://localhost:${PORT}`);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('proxyAgent'));
    expect(addRequestSpy).toHaveBeenCalled();
    // Same best-effort reasoning as usingProxy(): the SDK can't verify whether the supplied agent
    // carries its own auth, but reporting true is the better default here.
    expect(requests.usingProxyAuth()).toBe(true);
  });
});

describe('given an instance of NodeRequests with only a proxyAgent supplied', () => {
  it('uses the supplied agent for requests and reports usingProxy as a best-effort true', async () => {
    const agent = new http.Agent({ keepAlive: false });
    // addRequest exists at runtime but is not part of the public http.Agent type.
    // @ts-ignore
    const addRequestSpy = jest.spyOn(agent, 'addRequest');

    const requests = new NodeRequests(undefined, undefined, agent);
    await requests.fetch(`http://localhost:${PORT}`);

    expect(addRequestSpy).toHaveBeenCalled();
    // The SDK can't verify a caller-supplied agent is actually proxying (it could just as easily
    // be for mTLS), but reporting true is the better default for this option's motivating case
    // (a SOCKS proxy), so usingProxy() treats any supplied proxyAgent as a best-effort signal.
    expect(requests.usingProxy()).toBe(true);
    // Same reasoning applies to auth: the agent could carry its own credentials (e.g. a SOCKS
    // URL's embedded username/password) that the SDK has no way to inspect.
    expect(requests.usingProxyAuth()).toBe(true);
  });
});
