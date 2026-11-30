import { NativeModules, Platform } from 'react-native';

const getIntlLocale = (): string | undefined => {
  try {
    if (typeof Intl === 'undefined' || typeof Intl.DateTimeFormat !== 'function') {
      return undefined;
    }

    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    // Some polyfills define Intl without complete locale data. Treat the
    // failure as an unavailable locale and use the native fallback.
    return undefined;
  }
};

// JavaScriptCore without the international build has no Intl, so keep the
// native reads as a fallback for those runtimes. Engines with Intl, including
// Hermes on both architectures, never reach this path.
const getNativeLocale = (): string | undefined =>
  Platform.OS === 'ios'
    ? NativeModules.SettingsManager?.settings?.AppleLocale
    : NativeModules.I18nManager?.localeIdentifier;

const locale = getIntlLocale() ?? getNativeLocale();

export default locale;
