import {
  Encoding,
  getPollingUri,
  HttpErrorResponse,
  LDHeaders,
  Requests,
  ServiceEndpoints,
} from '@launchdarkly/js-sdk-common';

import { DataSourcePaths } from './DataSourceConfig';

function isOk(status: number) {
  return status >= 200 && status <= 299;
}

export class LDRequestError extends Error implements HttpErrorResponse {
  public status?: number;
  public responseHeaders?: { get(name: string): string | null };

  constructor(message: string, status?: number, headers?: { get(name: string): string | null }) {
    super(message);
    this.status = status;
    this.responseHeaders = headers;
    this.name = 'LaunchDarklyRequestError';
  }
}

/**
 * A successful poll response: the body and the response headers.
 */
export interface RequestorSuccess {
  body: string;
  headers: { get(name: string): string | null };
}

/**
 * The requestor is independent of polling so it can serve a one-off request.
 */
export interface Requestor {
  requestPayload(): Promise<string>;

  /**
   * Like {@link requestPayload}, but also returns the response headers of the
   * successful request, so callers can read directives the server sent
   * alongside a 2xx response. Optional; a requestor without it never reports
   * headers.
   */
  requestPayloadWithHeaders?(): Promise<RequestorSuccess>;
}

export function makeRequestor(
  plainContextString: string,
  serviceEndpoints: ServiceEndpoints,
  paths: DataSourcePaths,
  requests: Requests,
  encoding: Encoding,
  baseHeaders?: LDHeaders,
  baseQueryParams?: { key: string; value: string }[],
  withReasons?: boolean,
  useReport?: boolean,
  secureModeHash?: string,
): Requestor {
  let body: string | undefined;
  let method = 'GET';
  const headers: { [key: string]: string } = { ...baseHeaders };

  if (useReport) {
    method = 'REPORT';
    headers['content-type'] = 'application/json';
    body = plainContextString; // REPORT carries the context in the body
  }

  const path = useReport
    ? paths.pathReport(encoding, plainContextString)
    : paths.pathGet(encoding, plainContextString);

  const parameters: { key: string; value: string }[] = [...(baseQueryParams ?? [])];
  if (withReasons) {
    parameters.push({ key: 'withReasons', value: 'true' });
  }
  if (secureModeHash) {
    parameters.push({ key: 'h', value: secureModeHash });
  }

  const uri = getPollingUri(serviceEndpoints, path, parameters);

  async function fetchPayload(): Promise<RequestorSuccess> {
    let status: number | undefined;
    let responseHeaders: { get(name: string): string | null } | undefined;
    try {
      const res = await requests.fetch(uri, {
        method,
        headers,
        body,
      });
      responseHeaders = res.headers;
      if (isOk(res.status)) {
        return { body: await res.text(), headers: res.headers };
      }
      // Assigned here so it can be thrown after the try/catch.
      status = res.status;
    } catch (err: any) {
      throw new LDRequestError(err?.message, status, responseHeaders);
    }
    throw new LDRequestError(`Unexpected status code: ${status}`, status, responseHeaders);
  }

  return {
    async requestPayload(): Promise<string> {
      return (await fetchPayload()).body;
    },
    requestPayloadWithHeaders: fetchPayload,
  };
}

export default Requestor;
