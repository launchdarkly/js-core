import { Compression, Crypto, Requests } from '../../api';
import {
  LDDeliveryStatus,
  LDEventSender,
  LDEventSenderResult,
  LDEventType,
} from '../../api/subsystem';
import {
  isHttpLocallyRecoverable,
  isHttpRecoverable,
  LDUnexpectedResponseError,
} from '../../errors';
import { ClientContext, getEventsUri } from '../../options';
import { httpErrorMessage, LDHeaders, sleep } from '../../utils';

/**
 * The Fetch standard caps the total body size of in-flight keepalive requests at 64 KiB. The
 * limit is shared by all code on the page, so the SDK cannot know how much of it remains. A
 * body over the limit alone can never fit, so it is sent without keepalive on the first
 * attempt. A string body is measured in UTF-16 code units, which is a lower bound on its
 * UTF-8 byte length. A compressed body is measured in bytes.
 */
const KEEPALIVE_BODY_LIMIT = 64 * 1024;

export default class EventSender implements LDEventSender {
  private _crypto: Crypto;
  private _defaultHeaders: {
    [key: string]: string;
  };
  private _diagnosticEventsUri: string;
  private _eventsUri: string;
  private _requests: Requests;
  private _compression?: Compression;
  private _eventCompressionV2: boolean;
  private _retryWithoutCompression: boolean;

  constructor(clientContext: ClientContext, baseHeaders: LDHeaders) {
    const { basicConfiguration, platform } = clientContext;
    const {
      serviceEndpoints: { analyticsEventPath, diagnosticEventPath },
    } = basicConfiguration;
    const { compression, crypto, requests } = platform;

    this._defaultHeaders = { ...baseHeaders };
    this._eventsUri = getEventsUri(basicConfiguration.serviceEndpoints, analyticsEventPath, []);
    this._diagnosticEventsUri = getEventsUri(
      basicConfiguration.serviceEndpoints,
      diagnosticEventPath,
      [],
    );
    this._requests = requests;
    this._crypto = crypto;
    this._compression = compression;
    this._eventCompressionV2 = basicConfiguration.eventCompressionV2 ?? false;
    this._retryWithoutCompression = basicConfiguration.retryWithoutCompression ?? false;
  }

  private async _tryPostingEvents(
    events: any,
    uri: string,
    payloadId: string | undefined,
    canRetry: boolean,
    afterTransportError = false,
  ): Promise<LDEventSenderResult> {
    const tryRes: LDEventSenderResult = {
      status: LDDeliveryStatus.Succeeded,
    };

    const headers: Record<string, string> = {
      ...this._defaultHeaders,
      'content-type': 'application/json',
    };

    if (payloadId) {
      headers['x-launchdarkly-payload-id'] = payloadId;
      headers['x-launchDarkly-event-schema'] = '4';
    }
    let error;
    let transportError = false;
    try {
      const json = JSON.stringify(events);
      let body: string | Uint8Array = json;
      let compressBodyIfPossible = true;
      // A browser blocks a compressed request when the endpoint does not allow the
      // content-encoding header in CORS, and the block looks like a transport error. A
      // runtime that enforces CORS therefore retries without compression. An HTTP response
      // means CORS did not block the request, so a retry after one keeps compression.
      const skipCompression = !canRetry && this._retryWithoutCompression && afterTransportError;
      if (!skipCompression && this._compression && this._eventCompressionV2) {
        try {
          const compressed = await this._compression.gzip?.(json);
          if (compressed) {
            body = compressed;
            compressBodyIfPossible = false;
            headers['content-encoding'] = 'gzip';
          }
        } catch {
          // A failed compression sends the body uncompressed.
        }
      }
      const bodySize = typeof body === 'string' ? body.length : body.byteLength;
      const { status, headers: resHeaders } = await this._requests.fetch(uri, {
        headers,
        body,
        compressBodyIfPossible,
        method: 'POST',
        // When sending events from browser environments the request should be completed even
        // if the user is navigating away from the page.
        keepalive: canRetry && bodySize <= KEEPALIVE_BODY_LIMIT,
      });

      const serverDate = Date.parse(resHeaders.get('date') || '');
      if (serverDate) {
        tryRes.serverTime = serverDate;
      }

      if (status <= 204) {
        return tryRes;
      }

      error = new LDUnexpectedResponseError(
        httpErrorMessage({ status, message: 'some events were dropped' }, 'event posting'),
      );

      if (!isHttpRecoverable(status)) {
        // If the HTTP request isn't recoverable. Meaning if we made the same request it
        // would not recover, then we check if a different request could recover.
        // If a different request could not recover, then we shutdown. If a different request could
        // recover, then we just don't retry this specific request.
        if (!isHttpLocallyRecoverable(status)) {
          tryRes.status = LDDeliveryStatus.FailedAndMustShutDown;
        } else {
          tryRes.status = LDDeliveryStatus.Failed;
        }
        tryRes.error = error;
        return tryRes;
      }
    } catch (err) {
      error = err;
      transportError = true;
    }

    // recoverable but not retrying
    if (error && !canRetry) {
      tryRes.status = LDDeliveryStatus.Failed;
      tryRes.error = error;
      return tryRes;
    }

    // wait 1 second before retrying
    await sleep();

    return this._tryPostingEvents(events, uri, payloadId, false, transportError);
  }

  async sendEventData(type: LDEventType, data: any): Promise<LDEventSenderResult> {
    const payloadId = type === LDEventType.AnalyticsEvents ? this._crypto.randomUUID() : undefined;
    const uri = type === LDEventType.AnalyticsEvents ? this._eventsUri : this._diagnosticEventsUri;

    return this._tryPostingEvents(data, uri, payloadId, true);
  }
}
