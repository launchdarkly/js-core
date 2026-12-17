import Context from '../../../src/Context';
import EventSummarizer from '../../../src/internal/events/EventSummarizer';
import InputCustomEvent from '../../../src/internal/events/InputCustomEvent';
import InputIdentifyEvent from '../../../src/internal/events/InputIdentifyEvent';

describe('given an event summarizer', () => {
  const summarizer = new EventSummarizer();
  const context = Context.fromLDContext({ key: 'key' });

  it('does nothing for an identify event.', () => {
    const beforeSummary = summarizer.getSummary();
    summarizer.summarizeEvent(new InputIdentifyEvent(context));
    const afterSummary = summarizer.getSummary();
    expect(beforeSummary).toEqual(afterSummary);
  });

  it('does nothing for a custom event.', () => {
    const beforeSummary = summarizer.getSummary();
    summarizer.summarizeEvent(new InputCustomEvent(context, 'custom', 'potato', 17));
    const afterSummary = summarizer.getSummary();
    expect(beforeSummary).toEqual(afterSummary);
  });

  it('does nothing for an event with excludeFromSummaries set to true', () => {
    const event = {
      kind: 'feature',
      creationDate: 2000,
      key: 'key',
      context,
      excludeFromSummaries: true,
    };
    const beforeSummary = summarizer.getSummary();
    summarizer.summarizeEvent(event as any);
    const afterSummary = summarizer.getSummary();
    expect(beforeSummary).toEqual(afterSummary);
  });

  it('sets start and end dates for feature events', () => {
    const event1 = {
      kind: 'feature',
      creationDate: 2000,
      key: 'key',
      context,
    };
    const event2 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key',
      context,
    };
    const event3 = {
      kind: 'feature',
      creationDate: 1500,
      key: 'key',
      context,
    };

    summarizer.summarizeEvent(event1 as any);
    summarizer.summarizeEvent(event2 as any);
    summarizer.summarizeEvent(event3 as any);
    const data = summarizer.getSummary();

    expect(data.startDate).toEqual(1000);
    expect(data.endDate).toEqual(2000);
  });

  it('increments counters for feature events', () => {
    Date.now = jest.fn(() => 1000);
    const event1 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context,
      variation: 1,
      value: 100,
      default: 111,
    };
    const event2 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context,
      variation: 2,
      value: 200,
      default: 111,
    };
    const event3 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key2',
      version: 22,
      context,
      variation: 1,
      value: 999,
      default: 222,
    };
    const event4 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context,
      variation: 1,
      value: 100,
      default: 111,
    };
    const event5 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'badkey',
      context,
      value: 333,
      default: 333,
    };
    const event6 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'zero-version',
      version: 0,
      context,
      variation: 1,
      value: 100,
      default: 444,
    };

    summarizer.summarizeEvent(event1 as any);
    summarizer.summarizeEvent(event2 as any);
    summarizer.summarizeEvent(event3 as any);
    summarizer.summarizeEvent(event4 as any);
    summarizer.summarizeEvent(event5 as any);
    summarizer.summarizeEvent(event6 as any);
    const summary = summarizer.getSummary();

    summary.features.key1.counters.sort((a, b) => a.value - b.value);
    const expectedFeatures = {
      'zero-version': {
        default: 444,
        counters: [
          {
            variation: 1,
            value: 100,
            version: 0,
            count: 1,
          },
        ],
        contextKinds: ['user'],
      },
      key1: {
        default: 111,
        counters: [
          {
            variation: 1,
            value: 100,
            version: 11,
            count: 2,
          },
          {
            variation: 2,
            value: 200,
            version: 11,
            count: 1,
          },
        ],
        contextKinds: ['user'],
      },
      key2: {
        default: 222,
        counters: [
          {
            variation: 1,
            value: 999,
            version: 22,
            count: 1,
          },
        ],
        contextKinds: ['user'],
      },
      badkey: {
        default: 333,
        counters: [{ value: 333, unknown: true, count: 1 }],
        contextKinds: ['user'],
      },
    };
    expect(summary.features).toEqual(expectedFeatures);
  });

  it('distinguishes between zero and null/undefined in feature variation', () => {
    const event1 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context,
      variation: 0,
      value: 100,
      default: 111,
    };
    const event2 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context,
      variation: null,
      value: 111,
      default: 111,
    };
    const event3 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context,
      /* variation undefined */ value: 111,
      default: 111,
    };
    summarizer.summarizeEvent(event1 as any);
    summarizer.summarizeEvent(event2 as any);
    summarizer.summarizeEvent(event3 as any);
    const data = summarizer.getSummary();

    data.features.key1.counters.sort((a, b) => a.value - b.value);
    const expectedFeatures = {
      key1: {
        default: 111,
        counters: [
          {
            variation: 0,
            value: 100,
            version: 11,
            count: 1,
          },
          { value: 111, version: 11, count: 2 },
        ],
        contextKinds: ['user'],
      },
    };
    expect(data.features).toEqual(expectedFeatures);
  });

  it('includes keys from all kinds', () => {
    const event1 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context: Context.fromLDContext({ key: 'test' }),
      variation: 1,
      value: 100,
      default: 111,
    };
    const event2 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context: Context.fromLDContext({ kind: 'org', key: 'test' }),
      variation: 1,
      value: 100,
      default: 111,
    };
    const event3 = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context: Context.fromLDContext({
        kind: 'multi',
        bacon: { key: 'crispy' },
        eggs: { key: 'scrambled' },
      }),
      variation: 1,
      value: 100,
      default: 111,
    };
    summarizer.summarizeEvent(event1 as any);
    summarizer.summarizeEvent(event2 as any);
    summarizer.summarizeEvent(event3 as any);
    const data = summarizer.getSummary();

    const expectedFeatures = {
      key1: {
        default: 111,
        counters: [
          {
            variation: 1,
            value: 100,
            version: 11,
            count: 3,
          },
        ],
        contextKinds: ['user', 'org', 'bacon', 'eggs'],
      },
    };
    expect(data.features).toEqual(expectedFeatures);
  });

  it('automatically clears summaries after getSummary() is called', () => {
    const event = {
      kind: 'feature',
      creationDate: 1000,
      key: 'key1',
      version: 11,
      context,
      variation: 1,
      value: 100,
      default: 111,
    };

    summarizer.summarizeEvent(event as any);
    summarizer.getSummary();

    const secondSummary = summarizer.getSummary();
    expect(secondSummary.features).toEqual({});
    expect(secondSummary.startDate).toBe(0);
    expect(secondSummary.endDate).toBe(0);
  });
});

it('keeps override-affected evaluations in a separate counter that carries the marker', () => {
  const summarizer = new EventSummarizer();
  const context = Context.fromLDContext({ key: 'key' });
  const base = {
    kind: 'feature',
    creationDate: 1000,
    key: 'key1',
    version: 11,
    context,
    variation: 1,
    value: 100,
    default: 111,
  };

  summarizer.summarizeEvent(base as any);
  summarizer.summarizeEvent({ ...base, overrideAffected: true } as any);
  summarizer.summarizeEvent({ ...base, overrideAffected: true } as any);

  const data = summarizer.getSummary();
  const { counters } = data.features.key1;
  expect(counters).toHaveLength(2);

  const plain = counters.find((counter) => !counter.overrideAffected);
  const marked = counters.find((counter) => counter.overrideAffected);
  expect(plain).toEqual({ value: 100, count: 1, variation: 1, version: 11 });
  expect(plain).not.toHaveProperty('overrideAffected');
  expect(marked).toEqual({
    value: 100,
    count: 2,
    variation: 1,
    version: 11,
    overrideAffected: true,
  });
});

it('counts the default value when the flag value was null', () => {
  const summarizer = new EventSummarizer();
  const context = Context.fromLDContext({ key: 'key' });

  // When a flag value is null, the client SDK sends the caller's default value
  // in the feature event. The summary counter must carry that same value.
  summarizer.summarizeEvent({
    kind: 'feature',
    creationDate: 1000,
    key: 'null-value-flag',
    version: 11,
    context,
    value: false,
    default: false,
  } as any);

  const data = summarizer.getSummary();
  expect(data.features['null-value-flag']).toEqual({
    default: false,
    counters: [{ value: false, count: 1, version: 11 }],
    contextKinds: ['user'],
  });
});

it('summarizes flags whose keys are names of built-in object members', () => {
  const summarizer = new EventSummarizer();
  const context = Context.fromLDContext({ key: 'key' });
  const keys = ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf'];

  keys.forEach((key) => {
    summarizer.summarizeEvent({
      kind: 'feature',
      creationDate: 1000,
      key,
      version: 1,
      context,
      variation: 0,
      value: true,
      default: false,
    } as any);
  });
  const data = summarizer.getSummary();

  // Every key gets its own summary, including __proto__, which survives serialization.
  const features = JSON.parse(JSON.stringify(data)).features;
  expect(Object.keys(features).sort()).toEqual([...keys].sort());
  keys.forEach((key) => {
    expect(features[key]).toEqual({
      default: false,
      counters: [{ value: true, count: 1, variation: 0, version: 1 }],
      contextKinds: ['user'],
    });
  });
});
