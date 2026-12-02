import TestData from '../src/integrations/test_data/TestData';

/**
 * Adds a flag with many rules. Each rule matches the first segment of a chain of nested
 * segments, and the rule of each segment matches the next segment in the chain. The rule of the
 * last segment matches only the context key "other-user". For any other context, no rule of the
 * flag matches, and the flag falls through to the value false. One evaluation of the flag visits
 * every rule and every segment, so a test can use the flag to check that stack use does not grow
 * with the number of visited items.
 */
export default async function useDeepSegmentChainFlag(td: TestData, flagKey: string) {
  const depth = 10;
  await Promise.all(
    Array.from({ length: depth }, (_, level) =>
      td.usePreconfiguredSegment({
        key: `segment${level}`,
        version: 1,
        included: [],
        excluded: [],
        rules: [
          {
            id: `segment${level}-rule`,
            clauses:
              level === depth - 1
                ? [{ attribute: 'key', op: 'in', values: ['other-user'], contextKind: 'user' }]
                : [{ attribute: '', op: 'segmentMatch', values: [`segment${level + 1}`] }],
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
    rules: Array.from({ length: 50 }, (_, index) => ({
      id: `rule${index}`,
      variation: 0,
      clauses: [{ attribute: '', op: 'segmentMatch', values: ['segment0'] }],
    })),
  });
}
