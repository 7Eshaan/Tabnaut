/**
 * Opening Tabnaut's panel from the toolbar button.
 *
 * This is the only place where the side panel differs between browsers:
 * Chrome has `sidePanel` with a built-in "open on action click" setting, while
 * Firefox has `sidebarAction`, whose `toggle()` has to be called from the
 * action's click handler. WXT builds the right manifest entry for each browser
 * from the single `sidepanel` entrypoint.
 *
 * The browser APIs are passed in, so this can be unit-tested with fakes.
 */

export type TargetBrowser = 'chrome' | 'firefox';

export interface PanelApis {
  action: {
    onClicked: { addListener(callback: () => void): void };
  };
  /** Chrome only. */
  sidePanel?: {
    setPanelBehavior(behavior: { openPanelOnActionClick: boolean }): Promise<void>;
  };
  /** Firefox only. */
  sidebarAction?: {
    toggle(): Promise<void>;
  };
}

/**
 * Make the toolbar button open the panel. Call it synchronously when the
 * background script starts, so the listener exists every time the event page
 * or service worker wakes up.
 */
export function registerPanelOpener(apis: PanelApis, target: TargetBrowser): void {
  if (target === 'firefox') {
    const sidebarAction = apis.sidebarAction;
    if (!sidebarAction) {
      throw new Error('sidebarAction API is missing; is sidebar_action in the manifest?');
    }
    // toggle() only works inside a user-gesture handler, so it must be called
    // directly in the listener, never after an await.
    apis.action.onClicked.addListener(() => {
      sidebarAction.toggle().catch((error: unknown) => {
        console.error('[tabnaut] Could not toggle the sidebar', error);
      });
    });
    return;
  }

  const sidePanel = apis.sidePanel;
  if (!sidePanel) {
    throw new Error('sidePanel API is missing; is side_panel in the manifest?');
  }
  sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((error: unknown) => {
    console.error('[tabnaut] Could not set the side panel behavior', error);
  });
}
