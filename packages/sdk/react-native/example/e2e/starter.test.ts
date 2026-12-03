import { by, device, element, expect, waitFor } from 'detox';

describe('given the example application', () => {
  beforeAll(async () => {
    await device.launchApp({
      newInstance: true,
      launchArgs: {
        // Detox waits for HTTP requests to complete. Blacklist all LD endpoints so
        // streaming, polling, and event requests don't block test synchronization.
        detoxURLBlacklistRegex:
          '\\(".*clientstream.launchdarkly.com.*",".*clientsdk.launchdarkly.com.*",".*events.launchdarkly.com.*"\\)',
      },
    });
  });

  it('loads and renders correctly with default values', async () => {
    await expect(element(by.text(/welcome to launchdarkly/i))).toBeVisible();
    await expect(element(by.text(/sample-feature: false/i))).toBeVisible();
  });

  it('can identify and evaluate with non-default values', async () => {
    const featureFlagKey = process.env.LAUNCHDARKLY_FLAG_KEY ?? 'sample-feature';
    await element(by.id('userKey')).typeText('example-user-key');
    await element(by.id('flagKey')).replaceText(featureFlagKey);
    await element(by.text(/identify/i)).tap();

    await waitFor(element(by.text(new RegExp(`${featureFlagKey}: true`))))
      .toBeVisible()
      .withTimeout(2000);
  });

  it('includes a locale in the auto-env application context', async () => {
    // The context panel renders the evaluation context as JSON once a
    // context is active. The auto-env ld_application block must carry a
    // non-empty locale. Detox regex matching covers the whole text and
    // the panel scrolls, so anchor both ends and assert existence.
    await waitFor(element(by.text(/[\s\S]*"ld_application"[\s\S]*"locale": ".+"[\s\S]*/)))
      .toExist()
      .withTimeout(10000);
  });

  it('can set a flag and has defaults for a non-existent flag', async () => {
    await element(by.id('flagKey')).replaceText('not-found-flag');

    await waitFor(element(by.text(/not-found-flag: false/i)))
      .toBeVisible()
      .withTimeout(2000);
  });
});
