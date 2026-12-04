// @types/selenium-webdriver lags behind selenium-webdriver 4.54, which added
// installWebExtension (WebDriver BiDi webExtension.install with a fallback).
import 'selenium-webdriver/firefox';

declare module 'selenium-webdriver/firefox' {
  interface Driver {
    installWebExtension(
      extension: string,
      options?: { permanent?: boolean; allowPrivateBrowsing?: boolean },
    ): Promise<unknown>;
  }
}
