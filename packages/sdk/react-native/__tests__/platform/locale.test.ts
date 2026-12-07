import type { Platform as PlatformType } from 'react-native';

const originalIntl = globalThis.Intl;

type NativeLocaleModules = {
  NativeModules: {
    SettingsManager?: {
      settings?: { AppleLocale?: string };
      getConstants?: () => { settings?: { AppleLocale?: string } };
    };
    I18nManager?: {
      localeIdentifier?: string;
      getConstants?: () => { localeIdentifier?: string };
    };
  };
  Platform: PlatformType;
};

// The optional setup runs after the registry reset, so it controls the same
// react-native instance the locale module imports.
function loadLocale(nativeSetup?: (rn: NativeLocaleModules) => void): string | undefined {
  jest.resetModules();
  if (nativeSetup) {
    nativeSetup(require('react-native') as NativeLocaleModules);
  }
  return require('../../src/platform/locale').default;
}

// Restored in afterEach.
function setIntl(value: unknown): void {
  Object.defineProperty(globalThis, 'Intl', {
    configurable: true,
    value,
    writable: true,
  });
}

// Targets the platform the test environment reports.
function withNativeLocale(locale: string | undefined) {
  return (rn: NativeLocaleModules): void => {
    if (rn.Platform.OS === 'ios') {
      rn.NativeModules.SettingsManager = { settings: { AppleLocale: locale } };
    } else {
      rn.NativeModules.I18nManager = { localeIdentifier: locale };
    }
  };
}

afterEach(() => {
  jest.restoreAllMocks();
  setIntl(originalIntl);
});

it('returns the locale resolved by Intl', () => {
  jest.spyOn(Intl, 'DateTimeFormat').mockReturnValue({
    resolvedOptions: () => ({ locale: 'en-GB' }),
  } as Intl.DateTimeFormat);

  expect(loadLocale()).toBe('en-GB');
});

it('returns the native locale when Intl is unavailable', () => {
  setIntl(undefined);

  expect(loadLocale(withNativeLocale('en-us'))).toBe('en-us');
});

it('returns the native locale when Intl.DateTimeFormat is unavailable', () => {
  setIntl({});

  expect(loadLocale(withNativeLocale('en-us'))).toBe('en-us');
});

it('returns the native locale when Intl is null', () => {
  setIntl(null);

  expect(loadLocale(withNativeLocale('en-us'))).toBe('en-us');
});

it('returns the native locale when the Intl formatter throws', () => {
  jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
    throw new Error('missing locale data');
  });

  expect(loadLocale(withNativeLocale('en-us'))).toBe('en-us');
});

it('returns the native locale when the Intl formatter has no resolvedOptions', () => {
  jest.spyOn(Intl, 'DateTimeFormat').mockReturnValue({} as Intl.DateTimeFormat);

  expect(loadLocale(withNativeLocale('en-us'))).toBe('en-us');
});

it('returns the native locale when resolvedOptions throws', () => {
  jest.spyOn(Intl, 'DateTimeFormat').mockReturnValue({
    resolvedOptions: () => {
      throw new Error('no locale data');
    },
  } as unknown as Intl.DateTimeFormat);

  expect(loadLocale(withNativeLocale('en-us'))).toBe('en-us');
});

it('returns the native locale when Intl resolves an empty locale', () => {
  jest.spyOn(Intl, 'DateTimeFormat').mockReturnValue({
    resolvedOptions: () => ({ locale: '' }),
  } as Intl.DateTimeFormat);

  expect(loadLocale(withNativeLocale('en-us'))).toBe('en-us');
});

it('returns undefined when neither Intl nor the native locale is available', () => {
  setIntl(undefined);

  expect(loadLocale()).toBeUndefined();
});

it('returns the Android native locale when Intl is unavailable', () => {
  setIntl(undefined);

  const androidSetup = (rn: NativeLocaleModules): void => {
    Object.defineProperty(rn.Platform, 'OS', { configurable: true, value: 'android' });
    rn.NativeModules.I18nManager = { localeIdentifier: 'en-US' };
  };

  expect(loadLocale(androidSetup)).toBe('en-US');
});

it('returns the iOS native locale from TurboModule constants', () => {
  setIntl(undefined);

  // Bridgeless mode exposes SettingsManager values only through
  // getConstants, without flattening them onto the module.
  const turboSetup = (rn: NativeLocaleModules): void => {
    rn.NativeModules.SettingsManager = {
      getConstants: () => ({ settings: { AppleLocale: 'en-us' } }),
    };
  };

  expect(loadLocale(turboSetup)).toBe('en-us');
});

it('returns the Android native locale from TurboModule constants', () => {
  setIntl(undefined);

  const turboSetup = (rn: NativeLocaleModules): void => {
    Object.defineProperty(rn.Platform, 'OS', { configurable: true, value: 'android' });
    rn.NativeModules.I18nManager = {
      getConstants: () => ({ localeIdentifier: 'en-US' }),
    };
  };

  expect(loadLocale(turboSetup)).toBe('en-US');
});
