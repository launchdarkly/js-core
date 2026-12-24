import { ClientContext, internal } from '@launchdarkly/js-sdk-common';

import TestData from '../../../src/integrations/test_data/TestData';
import TestDataSourceFDv2 from '../../../src/integrations/test_data/TestDataSourceFDv2';
import Configuration from '../../../src/options/Configuration';
import AsyncStoreFacade from '../../../src/store/AsyncStoreFacade';
import InMemoryFeatureStore from '../../../src/store/InMemoryFeatureStore';
import VersionedDataKinds from '../../../src/store/VersionedDataKinds';
import { createBasicPlatform } from '../../createBasicPlatform';

async function nextChange(source: TestDataSourceFDv2): Promise<internal.ChangeSetResult> {
  const result = await source.next();
  expect(result.type).toBe('changeSet');
  const change = result as internal.ChangeSetResult;
  change.acknowledge?.();
  return change;
}

it('sends the current flags and segments as a full payload when a synchronizer starts', async () => {
  const td = new TestData();
  td.update(td.flag('flag1').variationForAll(true));
  td.usePreconfiguredSegment({ key: 'segment1', version: 3, included: ['user1'] });

  // Start a synchronizer.
  const source = td.createFDv2Source('synchronizer');
  const result = await nextChange(source);

  // The synchronizer sends all current data as one full payload. The payload
  // carries a selector, so it is a basis.
  expect(result).toMatchObject({
    payload: {
      version: 2,
      state: '2',
      type: 'full',
      updates: [
        {
          kind: 'flag',
          key: 'flag1',
          version: 1,
          object: expect.objectContaining({
            key: 'flag1',
            on: true,
            fallthrough: { variation: 0 },
          }),
        },
        {
          kind: 'segment',
          key: 'segment1',
          version: 3,
          object: expect.objectContaining({ key: 'segment1', included: ['user1'] }),
        },
      ],
    },
  });
  source.close();
});

it('sends the current data one time and closes when used as an initializer', async () => {
  const td = new TestData();
  td.update(td.flag('flag1').variationForAll(true));

  // Start an initializer, then change the test data.
  const source = td.createFDv2Source('initializer');
  const resultPromise = source.run();
  td.update(td.flag('flag2').variationForAll(true));
  const result = await resultPromise;

  // The initializer sends only the data present at start, as one full payload with a
  // selector, and then closes.
  expect(result).toMatchObject({
    type: 'changeSet',
    payload: expect.objectContaining({
      type: 'full',
      state: '1',
      updates: [expect.objectContaining({ kind: 'flag', key: 'flag1' })],
    }),
  });
});

it('sends a change payload for each flag update after a synchronizer starts', async () => {
  const td = new TestData();
  const source = td.createFDv2Source('synchronizer');
  await nextChange(source);

  // Add a flag and then change it.
  td.update(td.flag('flag1').variationForAll(true));
  td.update(td.flag('flag1').variationForAll(false));

  // Each update is one change payload. The full payload and each change payload carry the
  // next selector number.
  const first = await nextChange(source);
  expect(first.payload).toEqual({
    version: 1,
    state: '1',
    type: 'partial',
    updates: [
      {
        kind: 'flag',
        key: 'flag1',
        version: 1,
        object: expect.objectContaining({ fallthrough: { variation: 0 } }),
      },
    ],
  });
  const second = await nextChange(source);
  expect(second.payload).toEqual({
    version: 2,
    state: '2',
    type: 'partial',
    updates: [
      {
        kind: 'flag',
        key: 'flag1',
        version: 2,
        object: expect.objectContaining({ fallthrough: { variation: 1 } }),
      },
    ],
  });
  source.close();
});

it('numbers the selector of every payload in order, across full and partial payloads', async () => {
  const td = new TestData();
  const source = td.createFDv2Source('synchronizer');
  const full = await nextChange(source);

  // Make a change, and then start another synchronizer of the same test data.
  td.update(td.flag('flag1').variationForAll(true));
  const change = await nextChange(source);
  const secondSource = td.createFDv2Source('synchronizer');
  const secondFull = await nextChange(secondSource);

  // Every payload that the test data makes, full or partial, carries the next selector
  // number.
  expect([full.payload.state, change.payload.state]).toEqual(['0', '1']);
  expect(secondFull.payload).toMatchObject({ type: 'full', version: 2, state: '2' });
  source.close();
  secondSource.close();
});

it('sends a change payload for a preconfigured flag and a preconfigured segment', async () => {
  const td = new TestData();
  const source = td.createFDv2Source('synchronizer');
  await nextChange(source);

  // Add a preconfigured flag and a preconfigured segment.
  td.usePreconfiguredFlag({
    key: 'pre-flag',
    version: 10,
    on: true,
    fallthrough: { variation: 0 },
    variations: ['a'],
  });
  td.usePreconfiguredSegment({ key: 'pre-segment', version: 20, included: ['user1'] });

  // Each item is one change payload that keeps the item version.
  const flagChange = await nextChange(source);
  expect(flagChange.payload).toEqual(
    expect.objectContaining({
      type: 'partial',
      updates: [
        {
          kind: 'flag',
          key: 'pre-flag',
          version: 10,
          object: expect.objectContaining({ key: 'pre-flag', variations: ['a'] }),
        },
      ],
    }),
  );
  const segmentChange = await nextChange(source);
  expect(segmentChange.payload).toEqual(
    expect.objectContaining({
      type: 'partial',
      updates: [
        {
          kind: 'segment',
          key: 'pre-segment',
          version: 20,
          object: expect.objectContaining({ key: 'pre-segment', included: ['user1'] }),
        },
      ],
    }),
  );
  source.close();
});

it('sends version 1 and then the next version for a preconfigured flag that has no version', async () => {
  const td = new TestData();
  const source = td.createFDv2Source('synchronizer');
  await nextChange(source);

  // Add a flag that has no version, and then replace it without a version.
  td.usePreconfiguredFlag({ key: 'flag1', on: true });
  td.usePreconfiguredFlag({ key: 'flag1', on: false });

  // Each change payload carries the version that the data store requires.
  const first = await nextChange(source);
  expect(first.payload).toEqual(
    expect.objectContaining({
      type: 'partial',
      updates: [
        {
          kind: 'flag',
          key: 'flag1',
          version: 1,
          object: expect.objectContaining({ key: 'flag1', on: true }),
        },
      ],
    }),
  );
  const second = await nextChange(source);
  expect(second.payload).toEqual(
    expect.objectContaining({
      type: 'partial',
      updates: [
        {
          kind: 'flag',
          key: 'flag1',
          version: 2,
          object: expect.objectContaining({ key: 'flag1', on: false }),
        },
      ],
    }),
  );
  source.close();
});

it('sends a preconfigured flag version that is greater than the current version', async () => {
  const td = new TestData();
  const source = td.createFDv2Source('synchronizer');
  await nextChange(source);

  // Add a flag, and then replace it with a greater version.
  td.usePreconfiguredFlag({ key: 'flag1', on: true, version: 1 });
  td.usePreconfiguredFlag({ key: 'flag1', on: false, version: 100 });

  await nextChange(source);
  // The change payload keeps the greater version.
  const change = await nextChange(source);
  expect(change.payload).toEqual(
    expect.objectContaining({
      type: 'partial',
      updates: [
        {
          kind: 'flag',
          key: 'flag1',
          version: 100,
          object: expect.objectContaining({ key: 'flag1', on: false }),
        },
      ],
    }),
  );
  source.close();
});

it('sends version 1 and then the next version for a preconfigured segment that has no version', async () => {
  const td = new TestData();
  const source = td.createFDv2Source('synchronizer');
  await nextChange(source);

  // Add a segment that has no version, and then replace it without a version.
  td.usePreconfiguredSegment({ key: 'segment1', included: ['user1'] });
  td.usePreconfiguredSegment({ key: 'segment1', included: ['user2'] });

  // Each change payload carries the version that the data store requires.
  const first = await nextChange(source);
  expect(first.payload).toEqual(
    expect.objectContaining({
      type: 'partial',
      updates: [
        {
          kind: 'segment',
          key: 'segment1',
          version: 1,
          object: expect.objectContaining({ key: 'segment1', included: ['user1'] }),
        },
      ],
    }),
  );
  const second = await nextChange(source);
  expect(second.payload).toEqual(
    expect.objectContaining({
      type: 'partial',
      updates: [
        {
          kind: 'segment',
          key: 'segment1',
          version: 2,
          object: expect.objectContaining({ key: 'segment1', included: ['user2'] }),
        },
      ],
    }),
  );
  source.close();
});

it('provides the current data through an orchestrator initializer', async () => {
  const td = new TestData();
  td.update(td.flag('flag1').variationForAll(true));
  const source = td.createFDv2Source('initializer');

  const result = await source.run();

  expect(result).toMatchObject({
    type: 'changeSet',
    payload: { type: 'full', state: '1' },
  });
  source.close();
});

it('sends each change to every started synchronizer of the same TestData', async () => {
  const td = new TestData();
  const firstSource = td.createFDv2Source('synchronizer');
  const secondSource = td.createFDv2Source('synchronizer');
  await nextChange(firstSource);
  await nextChange(secondSource);

  // Update a flag one time.
  td.update(td.flag('flag1').variationForAll(true));

  // Both synchronizers get the same change payload.
  const firstChange = await nextChange(firstSource);
  const secondChange = await nextChange(secondSource);
  expect(firstChange.payload).toMatchObject({
    type: 'partial',
    updates: [{ kind: 'flag', key: 'flag1' }],
  });
  expect(secondChange.payload).toEqual(firstChange.payload);
  firstSource.close();
  secondSource.close();
});

it('stops sending changes to a synchronizer after it stops', async () => {
  const td = new TestData();
  const stopped = td.createFDv2Source('synchronizer');
  const active = td.createFDv2Source('synchronizer');
  await nextChange(stopped);
  await nextChange(active);

  // Stop one synchronizer, then update a flag.
  stopped.close();
  td.update(td.flag('flag1').variationForAll(true));

  // Only the synchronizer that is still active gets the change.
  await expect(stopped.next()).resolves.toMatchObject({ state: 'shutdown' });
  const activeChange = await nextChange(active);
  expect(activeChange.payload).toMatchObject({
    type: 'partial',
    updates: [expect.objectContaining({ key: 'flag1' })],
  });
  active.close();
});

it('sends an update to FDv1 and FDv2 clients that use the same TestData', async () => {
  const td = new TestData();
  const store = new InMemoryFeatureStore();
  const processor = td.getFactory()(
    new ClientContext('', new Configuration({}), createBasicPlatform()),
    store,
    jest.fn(),
  );
  processor.start();
  const source = td.createFDv2Source('synchronizer');
  await nextChange(source);

  // Update a flag.
  const updatePromise = td.update(td.flag('flag1').variationForAll(true));
  const change = await nextChange(source);
  await updatePromise;

  // The FDv1 store and the FDv2 synchronizer both get the flag.
  const stored = await new AsyncStoreFacade(store).get(VersionedDataKinds.Features, 'flag1');
  expect(stored).toMatchObject({ key: 'flag1', version: 1 });
  expect(change.payload).toEqual(
    expect.objectContaining({
      updates: [expect.objectContaining({ key: 'flag1', version: 1 })],
    }),
  );
  source.close();
});

it('provides full and partial payloads through an orchestrator synchronizer', async () => {
  const td = new TestData();
  const source = td.createFDv2Source('synchronizer');

  const full = await source.next();
  td.update(td.flag('flag1').variationForAll(true));
  const partial = await source.next();

  expect(full).toMatchObject({ type: 'changeSet', payload: { type: 'full' } });
  expect(partial).toMatchObject({
    type: 'changeSet',
    payload: { type: 'partial', updates: [expect.objectContaining({ key: 'flag1' })] },
  });
  source.close();
});

it('returns shutdown when closed before the first read', async () => {
  const td = new TestData();
  const source = td.createFDv2Source('synchronizer');

  source.close();

  await expect(source.next()).resolves.toMatchObject({ state: 'shutdown' });
});

it('stops only once across repeated closes', () => {
  const onStart = jest.fn();
  const onStop = jest.fn();
  const source = new TestDataSourceFDv2(
    'synchronizer',
    () => ({ version: 0, state: '0', type: 'full', updates: [] }),
    onStart,
    onStop,
  );

  source.close();
  source.close();

  expect(onStop).toHaveBeenCalledTimes(1);
});

it('settles a pending read when close is called and the stop hook throws', async () => {
  const source = new TestDataSourceFDv2(
    'synchronizer',
    () => ({ version: 1, state: '1', type: 'full', updates: [] }),
    () => {},
    () => {
      throw new Error('stop failed');
    },
  );
  await nextChange(source);
  const pending = source.next();

  expect(() => source.close()).not.toThrow();
  await expect(pending).resolves.toMatchObject({ state: 'shutdown' });
});

it('resolves shutdown when the synchronizer start hook throws', async () => {
  const source = new TestDataSourceFDv2(
    'synchronizer',
    () => ({ version: 1, state: '1', type: 'full', updates: [] }),
    () => {
      throw new Error('start failed');
    },
    () => {},
  );

  await expect(source.next()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
  });
  await expect(source.next()).resolves.toMatchObject({ state: 'shutdown' });
});

it('resolves shutdown when making the initial synchronizer payload throws', async () => {
  const source = new TestDataSourceFDv2(
    'synchronizer',
    () => {
      throw new Error('payload failed');
    },
    () => {},
    () => {},
  );

  await expect(source.next()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
  });
});

it('resolves shutdown when making the initializer payload throws', async () => {
  const source = new TestDataSourceFDv2(
    'initializer',
    () => {
      throw new Error('payload failed');
    },
    () => {},
    () => {},
  );

  await expect(source.run()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
  });
});

it('resolves updates sent after a failed synchronizer start', async () => {
  const source = new TestDataSourceFDv2(
    'synchronizer',
    () => {
      throw new Error('payload failed');
    },
    () => {},
    () => {},
  );
  await expect(source.next()).resolves.toMatchObject({ state: 'shutdown' });

  await expect(
    source.sendPayload({ version: 1, state: '1', type: 'full', updates: [] }),
  ).resolves.toBeUndefined();
});
