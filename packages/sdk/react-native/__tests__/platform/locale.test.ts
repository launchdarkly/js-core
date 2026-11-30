const originalIntl = globalThis.Intl;

function loadLocale(): string | undefined {
  jest.resetModules();
  return require('../../src/platform/locale').default;
}

afterEach(() => {
  jest.restoreAllMocks();
  Object.defineProperty(globalThis, 'Intl', {
    configurable: true,
    value: originalIntl,
    writable: true,
  });
});

it('returns the locale resolved by Intl', () => {
  jest.spyOn(Intl, 'DateTimeFormat').mockReturnValue({
    resolvedOptions: () => ({ locale: 'en-GB' }),
  } as Intl.DateTimeFormat);

  expect(loadLocale()).toBe('en-GB');
});

it('returns undefined when Intl is unavailable', () => {
  Object.defineProperty(globalThis, 'Intl', {
    configurable: true,
    value: undefined,
    writable: true,
  });

  expect(loadLocale()).toBeUndefined();
});

it('returns undefined when Intl.DateTimeFormat is unavailable', () => {
  Object.defineProperty(globalThis, 'Intl', {
    configurable: true,
    value: {},
    writable: true,
  });

  expect(loadLocale()).toBeUndefined();
});
