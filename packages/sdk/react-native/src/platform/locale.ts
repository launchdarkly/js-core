import { NativeModules, Platform } from 'react-native';

const getIntlLocale = (): string | undefined => {
  try {
    if (typeof Intl === 'undefined' || typeof Intl.DateTimeFormat !== 'function') {
      return undefined;
    }

    // An empty result carries no locale, so treat it as unavailable.
    return Intl.DateTimeFormat().resolvedOptions().locale || undefined;
  } catch {
    // Some polyfills define Intl without complete locale data. Treat the
    // failure as an unavailable locale and use the native fallback.
    return undefined;
  }
};

// Runtimes without a usable Intl, such as JavaScriptCore without the
// international build, read the locale from native settings instead. The
// legacy bridge flattens constants onto the module; bridgeless mode exposes
// them only through getConstants.
const getNativeLocale = (): string | undefined => {
  if (Platform.OS === 'ios') {
    const { SettingsManager } = NativeModules;
    return (
      SettingsManager?.settings?.AppleLocale ??
      SettingsManager?.getConstants?.().settings?.AppleLocale
    );
  }

  const { I18nManager } = NativeModules;
  return I18nManager?.localeIdentifier ?? I18nManager?.getConstants?.().localeIdentifier;
};

const locale = getIntlLocale() ?? getNativeLocale();

export default locale;
