import { createMessageHandler } from '@/background/message-handler';
import { type PanelApis, registerPanelOpener, type TargetBrowser } from '@/platform/panel';

const target: TargetBrowser = import.meta.env.FIREFOX ? 'firefox' : 'chrome';

export default defineBackground(() => {
  // Chrome runs this as a service worker and Firefox as an event page. Both
  // can be shut down when idle, so listeners are registered synchronously here
  // and no state is kept in memory.
  registerPanelOpener(browser as unknown as PanelApis, target);

  browser.runtime.onMessage.addListener(
    createMessageHandler({
      extensionId: browser.runtime.id,
      target,
      version: browser.runtime.getManifest().version,
    }),
  );
});
