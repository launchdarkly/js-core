import { translateContext } from '../src/translateContext';
import TestLogger from './TestLogger';

it('Uses the targetingKey as the user key', () => {
  const logger = new TestLogger();
  expect(translateContext(logger, { targetingKey: 'the-key' })).toEqual({
    key: 'the-key',
    kind: 'user',
  });
  expect(logger.logs.length).toEqual(0);
});

it('gives targetingKey precedence over key', () => {
  const logger = new TestLogger();
  expect(translateContext(logger, { targetingKey: 'target-key', key: 'key-key' })).toEqual({
    key: 'target-key',
    kind: 'user',
  });
  // Should log a warning about both being defined.
  expect(logger.logs.length).toEqual(1);
});

describe.each([
  ['name', 'value2'],
  ['firstName', 'value3'],
  ['lastName', 'value4'],
  ['email', 'value5'],
  ['avatar', 'value6'],
  ['ip', 'value7'],
  ['country', 'value8'],
  ['anonymous', true],
])('given correct built-in attributes', (key, value) => {
  const logger = new TestLogger();
  it('translates the key correctly', () => {
    expect(translateContext(logger, { targetingKey: 'the-key', [key]: value })).toEqual({
      key: 'the-key',
      [key]: value,
      kind: 'user',
    });
    expect(logger.logs.length).toEqual(0);
  });
});

it.each(['key', 'targetingKey'])('handles key or targetingKey', (key) => {
  const logger = new TestLogger();
  expect(translateContext(logger, { [key]: 'the-key' })).toEqual({
    key: 'the-key',
    kind: 'user',
  });
  expect(logger.logs.length).toEqual(0);
});

describe.each([
  ['name', 17],
  ['anonymous', 'value'],
])('given incorrect built-in attributes', (key, value) => {
  it('the bad key is omitted', () => {
    const logger = new TestLogger();
    expect(translateContext(logger, { targetingKey: 'the-key', [key]: value })).toEqual({
      key: 'the-key',
      kind: 'user',
    });
    expect(logger.logs[0]).toMatch(new RegExp(`The attribute '${key}' must be of type.*`));
  });
});

it('accepts custom attributes', () => {
  const logger = new TestLogger();
  expect(translateContext(logger, { targetingKey: 'the-key', someAttr: 'someValue' })).toEqual({
    key: 'the-key',
    kind: 'user',
    someAttr: 'someValue',
  });
  expect(logger.logs.length).toEqual(0);
});

it('accepts string/boolean/number arrays', () => {
  const logger = new TestLogger();
  expect(
    translateContext(logger, {
      targetingKey: 'the-key',
      strings: ['a', 'b', 'c'],
      numbers: [1, 2, 3],
      booleans: [true, false],
    }),
  ).toEqual({
    key: 'the-key',
    kind: 'user',
    strings: ['a', 'b', 'c'],
    numbers: [1, 2, 3],
    booleans: [true, false],
  });
  expect(logger.logs.length).toEqual(0);
});

it('recursively converts array items without changing the input', () => {
  const date = new Date('2026-12-21T00:00:00Z');
  const items = [date, { dates: [date] }, [date, null, []], []];
  const logger = new TestLogger();

  expect(translateContext(logger, { targetingKey: 'the-key', items })).toEqual({
    key: 'the-key',
    kind: 'user',
    items: [
      date.toISOString(),
      { dates: [date.toISOString()] },
      [date.toISOString(), null, []],
      [],
    ],
  });
  expect(items[0]).toBe(date);
  expect(logger.logs).toEqual([]);
});

it.each([
  [{ date: new Date('x') }, { date: null }],
  [{ dates: [new Date('x')] }, { dates: [null] }],
  [{ nested: [{ dates: [new Date('x')] }] }, { nested: [{ dates: [null] }] }],
])('converts invalid dates to null and logs an error for %p', (attributes, expected) => {
  const logger = new TestLogger();

  expect(translateContext(logger, { targetingKey: 'the-key', ...attributes })).toEqual({
    key: 'the-key',
    kind: 'user',
    ...expected,
  });
  expect(logger.logs).toEqual(['Invalid date within the evaluation context. Using null instead.']);
});

it('converts date to ISO strings', () => {
  const date = new Date();
  const logger = new TestLogger();
  expect(translateContext(logger, { targetingKey: 'the-key', date })).toEqual({
    key: 'the-key',
    kind: 'user',
    date: date.toISOString(),
  });
  expect(logger.logs.length).toEqual(0);
});

it('can convert a single kind context', () => {
  const evaluationContext = {
    kind: 'organization',
    targetingKey: 'my-org-key',
  };

  const expectedContext = {
    kind: 'organization',
    key: 'my-org-key',
  };

  const logger = new TestLogger();
  expect(translateContext(logger, evaluationContext)).toEqual(expectedContext);
  expect(logger.logs.length).toEqual(0);
});

it('can convert a multi-context', () => {
  const evaluationContext = {
    kind: 'multi',
    organization: {
      targetingKey: 'my-org-key',
      myCustomAttribute: 'myAttributeValue',
    },
    user: {
      targetingKey: 'my-user-key',
    },
  };

  const expectedContext = {
    kind: 'multi',
    organization: {
      key: 'my-org-key',
      myCustomAttribute: 'myAttributeValue',
    },
    user: {
      key: 'my-user-key',
    },
  };

  const logger = new TestLogger();
  expect(translateContext(logger, evaluationContext)).toEqual(expectedContext);
  expect(logger.logs.length).toEqual(0);
});

it('can handle privateAttributes in a single context', () => {
  const evaluationContext = {
    kind: 'organization',
    name: 'the-org-name',
    targetingKey: 'my-org-key',
    myCustomAttribute: 'myCustomValue',
    privateAttributes: ['myCustomAttribute'],
  };

  const expectedContext = {
    kind: 'organization',
    name: 'the-org-name',
    key: 'my-org-key',
    myCustomAttribute: 'myCustomValue',
    _meta: {
      privateAttributes: ['myCustomAttribute'],
    },
  };

  const logger = new TestLogger();
  expect(translateContext(logger, evaluationContext)).toEqual(expectedContext);
  expect(logger.logs.length).toEqual(0);
});

it('logs an error when privateAttributes is not an array', () => {
  const logger = new TestLogger();
  expect(
    translateContext(logger, {
      targetingKey: 'my-key',
      myCustomAttribute: 'myCustomValue',
      privateAttributes: 'myCustomAttribute' as unknown as string[],
    }),
  ).toEqual({
    kind: 'user',
    key: 'my-key',
    myCustomAttribute: 'myCustomValue',
  });
  expect(logger.logs).toEqual(["The attribute 'privateAttributes' must be an array"]);
});

it('omits non-string privateAttributes entries and logs an error', () => {
  const logger = new TestLogger();
  expect(
    translateContext(logger, {
      targetingKey: 'my-key',
      privateAttributes: ['myCustomAttribute', 17 as unknown as string],
    }),
  ).toEqual({
    kind: 'user',
    key: 'my-key',
    _meta: {
      privateAttributes: ['myCustomAttribute'],
    },
  });
  expect(logger.logs).toEqual(["'privateAttributes' must be an array of only string values"]);
});

it('does not set metadata when privateAttributes is empty', () => {
  const logger = new TestLogger();
  expect(translateContext(logger, { targetingKey: 'my-key', privateAttributes: [] })).toEqual({
    kind: 'user',
    key: 'my-key',
  });
  expect(logger.logs.length).toEqual(0);
});

it('detects a cycle and logs an error', () => {
  const a: any = {
    b: { c: {} },
  };

  a.b.c = a;
  const evaluationContext = {
    key: 'a-key',
    kind: 'singularity',
    a,
  };

  const expectedContext = {
    key: 'a-key',
    kind: 'singularity',
    a: { b: {} },
  };

  const logger = new TestLogger();
  expect(translateContext(logger, evaluationContext)).toEqual(expectedContext);
  expect(logger.logs.length).toEqual(1);
});

it('allows references in different branches', () => {
  const a = { test: 'test' };

  const evaluationContext = {
    key: 'a-key',
    kind: 'singularity',
    b: { a },
    c: { a },
  };

  const expectedContext = {
    key: 'a-key',
    kind: 'singularity',
    b: { a: { test: 'test' } },
    c: { a: { test: 'test' } },
  };

  const logger = new TestLogger();
  expect(translateContext(logger, evaluationContext)).toEqual(expectedContext);
  expect(logger.logs.length).toEqual(0);
});

it('falls back to user kind when kind is not a string and does not leak the invalid value', () => {
  const logger = new TestLogger();
  const errorSpy = jest.spyOn(logger, 'error');
  expect(
    translateContext(logger, { targetingKey: 'the-key', kind: 42 as unknown as string }),
  ).toEqual({
    key: 'the-key',
    kind: 'user',
  });
  expect(logger.logs).toEqual(["Specified 'kind' of context was not a string."]);
  expect(errorSpy).toHaveBeenCalledWith("Specified 'kind' of context was not a string.");
});

it('preserves other attributes when kind is non-string', () => {
  const logger = new TestLogger();
  expect(
    translateContext(logger, {
      targetingKey: 'the-key',
      kind: 42 as unknown as string,
      name: 'Sandy',
      custom: 'value',
    }),
  ).toEqual({
    key: 'the-key',
    kind: 'user',
    name: 'Sandy',
    custom: 'value',
  });
  expect(logger.logs).toEqual(["Specified 'kind' of context was not a string."]);
});

it('preserves null attribute values without crashing', () => {
  const logger = new TestLogger();
  expect(translateContext(logger, { targetingKey: 'the-key', myAttr: null })).toEqual({
    key: 'the-key',
    kind: 'user',
    myAttr: null,
  });
  expect(logger.logs.length).toEqual(0);
});

it('preserves null values inside nested structure attributes', () => {
  const logger = new TestLogger();
  expect(
    translateContext(logger, {
      targetingKey: 'the-key',
      profile: { nickname: 'sandy', sponsor: null },
    }),
  ).toEqual({
    key: 'the-key',
    kind: 'user',
    profile: { nickname: 'sandy', sponsor: null },
  });
  expect(logger.logs.length).toEqual(0);
});

it('ignores a non-string key and logs a warning and an error', () => {
  const logger = new TestLogger();
  expect(translateContext(logger, { key: 42 as unknown as string })).toEqual({
    key: undefined,
    kind: 'user',
  });
  expect(logger.logs).toEqual([
    "A non-string 'key' attribute was provided.",
    "The EvaluationContext must contain either a 'targetingKey' or a 'key' and the type must be a string.",
  ]);
});

it('uses the key attribute when the targetingKey is empty', () => {
  const logger = new TestLogger();
  expect(translateContext(logger, { targetingKey: '', key: 'the-key' })).toEqual({
    key: 'the-key',
    kind: 'user',
  });
  expect(logger.logs.length).toEqual(0);
});

it('logs an error when the only key is empty', () => {
  const logger = new TestLogger();
  expect(translateContext(logger, { targetingKey: '' })).toEqual({
    key: undefined,
    kind: 'user',
  });
  expect(logger.logs).toEqual([
    "The EvaluationContext must contain either a 'targetingKey' or a 'key' and the type must be a string.",
  ]);
});

it('ignores a non-string targetingKey within a multi-context', () => {
  const logger = new TestLogger();
  expect(
    translateContext(logger, {
      kind: 'multi',
      user: { targetingKey: 42 as unknown as string, key: 'user-key' },
    }),
  ).toEqual({
    kind: 'multi',
    user: { key: 'user-key' },
  });
  expect(logger.logs.length).toEqual(0);
});

it('logs a warning and skips null sub-contexts in a multi-context without crashing', () => {
  const logger = new TestLogger();
  const warnSpy = jest.spyOn(logger, 'warn');
  expect(
    translateContext(logger, {
      kind: 'multi',
      organization: { targetingKey: 'org-key' },
      user: null as unknown as Record<string, never>,
    }),
  ).toEqual({
    kind: 'multi',
    organization: { key: 'org-key' },
  });
  expect(logger.logs).toEqual([
    'Top level attributes in a multi-kind context should be Structure types.',
  ]);
  expect(warnSpy).toHaveBeenCalledWith(
    'Top level attributes in a multi-kind context should be Structure types.',
  );
});
