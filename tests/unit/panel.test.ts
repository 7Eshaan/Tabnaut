import { describe, expect, it, vi } from 'vitest';
import { type PanelApis, registerPanelOpener } from '@/platform/panel';

function fakeApis(overrides: Partial<PanelApis> = {}) {
  const listeners: Array<() => void> = [];
  const apis: PanelApis = {
    action: { onClicked: { addListener: (callback) => listeners.push(callback) } },
    ...overrides,
  };
  const click = () => {
    for (const listener of listeners) listener();
  };
  return { apis, click, listeners };
}

describe('registerPanelOpener on Chrome', () => {
  it('asks Chrome to open the side panel when the toolbar button is clicked', () => {
    const setPanelBehavior = vi.fn().mockResolvedValue(undefined);
    const { apis, listeners } = fakeApis({ sidePanel: { setPanelBehavior } });

    registerPanelOpener(apis, 'chrome');

    expect(setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
    // Chrome opens the panel itself, so no click listener is needed.
    expect(listeners).toHaveLength(0);
  });

  it('logs instead of throwing when Chrome rejects the setting', async () => {
    const error = new Error('nope');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { apis } = fakeApis({
      sidePanel: { setPanelBehavior: vi.fn().mockRejectedValue(error) },
    });

    registerPanelOpener(apis, 'chrome');
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());

    expect(consoleError.mock.calls[0]).toContain(error);
  });

  it('fails loudly when the sidePanel API is missing', () => {
    expect(() => registerPanelOpener(fakeApis().apis, 'chrome')).toThrow(/sidePanel/);
  });
});

describe('registerPanelOpener on Firefox', () => {
  it('toggles the sidebar synchronously inside the click handler', () => {
    const toggle = vi.fn().mockResolvedValue(undefined);
    const { apis, click } = fakeApis({ sidebarAction: { toggle } });

    registerPanelOpener(apis, 'firefox');
    expect(toggle).not.toHaveBeenCalled();

    click();
    // No await between the click and toggle(): Firefox requires a user gesture.
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('fails loudly when the sidebarAction API is missing', () => {
    expect(() => registerPanelOpener(fakeApis().apis, 'firefox')).toThrow(/sidebarAction/);
  });
});
