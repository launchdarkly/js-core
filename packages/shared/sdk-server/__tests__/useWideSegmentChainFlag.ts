import TestData from '../src/integrations/test_data/TestData';

/**
 * Adds a flag with one rule that matches the first segment of a deep chain of nested segments.
 * The rule of each segment matches a list of 51 segments. The first segment in the list never
 * matches, the second is the next segment in the chain, and the others are never checked. The
 * rule of the last segment matches only the context key "user". For that context, the flag
 * matches its rule and serves the value true. One evaluation of the flag nests far deeper than
 * the stack can hold as nested calls.
 */
export default async function useWideSegmentChainFlag(td: TestData, flagKey: string) {
  const depth = 600;
  const unmatched = Array.from({ length: 49 }, (_, index) => `wide-unmatched${index}`);
  await Promise.all(
    ['wide-miss', ...unmatched].map((key) =>
      td.usePreconfiguredSegment({ key, version: 1, included: [], excluded: [], rules: [] }),
    ),
  );
  await Promise.all(
    Array.from({ length: depth }, (_, level) =>
      td.usePreconfiguredSegment({
        key: `wide-segment${level}`,
        version: 1,
        included: [],
        excluded: [],
        rules: [
          {
            id: `wide-segment${level}-rule`,
            clauses:
              level === depth - 1
                ? [{ attribute: 'key', op: 'in', values: ['user'], contextKind: 'user' }]
                : [
                    {
                      attribute: '',
                      op: 'segmentMatch',
                      values: ['wide-miss', `wide-segment${level + 1}`, ...unmatched],
                    },
                  ],
          },
        ],
      }),
    ),
  );
  await td.usePreconfiguredFlag({
    key: flagKey,
    version: 1,
    on: true,
    variations: [true, false],
    fallthrough: { variation: 1 },
    offVariation: 1,
    rules: [
      {
        id: 'rule0',
        variation: 0,
        clauses: [{ attribute: '', op: 'segmentMatch', values: ['wide-segment0'] }],
      },
    ],
  });
}
