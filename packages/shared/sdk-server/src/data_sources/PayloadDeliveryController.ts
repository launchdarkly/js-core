import { internal } from '@launchdarkly/js-sdk-common';

export interface BufferedPollingPayload {
  basis: boolean;
  data: any;
  missingBasis: boolean;
}

export interface DeferredGoodbye {
  reason: string;
  fallback: internal.FallbackDirective;
}

/**
 * Owns the buffered payloads and deferred outcome state for one polling
 * response body.
 */
export interface PayloadDeliveryController {
  readonly payloads: ReadonlyArray<BufferedPollingPayload>;
  readonly producedPayload: boolean;
  readonly payloadFailed: boolean;
  readonly hadActionableError: boolean;
  readonly missingBasis: boolean;
  readonly fallbackDeferred: boolean;
  readonly deferredGoodbye: DeferredGoodbye | undefined;
  readonly deferredOrdinaryGoodbye: DeferredGoodbye | undefined;
  addPayload(payload: BufferedPollingPayload): void;
  markPayloadFailed(): void;
  markActionableError(): void;
  markMissingBasis(): void;
  deferFallback(): void;
  deferGoodbye(reason: string, fallback: internal.FallbackDirective, directive: boolean): void;
  deliver(
    entries: ReadonlyArray<BufferedPollingPayload>,
    callback: (basis: boolean, data: any) => void,
  ): void;
  deliveryStarted(): boolean;
  markResultReporting(): void;
  resultReportingStarted(): boolean;
}

export function createPayloadDeliveryController(): PayloadDeliveryController {
  const payloads: BufferedPollingPayload[] = [];
  let producedPayload = false;
  let payloadFailed = false;
  let hadActionableError = false;
  let missingBasis = false;
  let fallbackDeferred = false;
  let goodbye: (DeferredGoodbye & { directive: boolean }) | undefined;
  let delivery: 'pending' | 'delivering' | 'delivered' = 'pending';
  let resultReporting = false;

  return {
    get payloads(): ReadonlyArray<BufferedPollingPayload> {
      return payloads;
    },

    get producedPayload(): boolean {
      return producedPayload;
    },

    get payloadFailed(): boolean {
      return payloadFailed;
    },

    get hadActionableError(): boolean {
      return hadActionableError;
    },

    get missingBasis(): boolean {
      return missingBasis;
    },

    get fallbackDeferred(): boolean {
      return fallbackDeferred;
    },

    get deferredGoodbye(): DeferredGoodbye | undefined {
      return goodbye?.directive ? goodbye : undefined;
    },

    get deferredOrdinaryGoodbye(): DeferredGoodbye | undefined {
      return goodbye && !goodbye.directive ? goodbye : undefined;
    },

    addPayload(payload: BufferedPollingPayload): void {
      producedPayload = true;
      payloads.push(payload);
    },

    markPayloadFailed(): void {
      payloadFailed = true;
    },

    markActionableError(): void {
      hadActionableError = true;
    },

    markMissingBasis(): void {
      missingBasis = true;
    },

    deferFallback(): void {
      fallbackDeferred = true;
    },

    deferGoodbye(reason: string, fallback: internal.FallbackDirective, directive: boolean): void {
      payloadFailed = true;
      goodbye = { reason, fallback, directive };
    },

    deliver(
      entries: ReadonlyArray<BufferedPollingPayload>,
      callback: (basis: boolean, data: any) => void,
    ): void {
      if (entries.length === 0) {
        return;
      }
      delivery = 'delivering';
      entries.forEach((entry) => callback(entry.basis, entry.data));
      delivery = 'delivered';
    },

    deliveryStarted(): boolean {
      return delivery !== 'pending';
    },

    markResultReporting(): void {
      resultReporting = true;
    },

    resultReportingStarted(): boolean {
      return resultReporting;
    },
  };
}
