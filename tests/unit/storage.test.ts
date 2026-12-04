import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { loadChat, saveChat } from '@/chat/chat-store';
import { defaultSettings } from '@/shared/providers';
import { loadSettings, saveSettings, watchSettings } from '@/shared/settings-store';

beforeEach(() => fakeBrowser.reset());

describe('settings store', () => {
  it('returns defaults when nothing is saved, or when the saved value is corrupt', async () => {
    expect(await loadSettings()).toEqual(defaultSettings());
    await fakeBrowser.storage.local.set({ settings: { activeProvider: 42 } });
    expect(await loadSettings()).toEqual(defaultSettings());
  });

  it('keeps settings (and keys) in local storage only', async () => {
    const settings = defaultSettings();
    settings.activeProvider = 'openai';
    settings.providers.openai.apiKey = 'sk-test';
    await saveSettings(settings);

    expect(await loadSettings()).toEqual(settings);
    expect(await fakeBrowser.storage.sync.get(null)).toEqual({});
  });

  it('notifies watchers of changes', async () => {
    const seen: Array<string | null> = [];
    const stop = watchSettings((settings) => seen.push(settings.activeProvider));
    const settings = defaultSettings();
    settings.activeProvider = 'google';
    await saveSettings(settings);
    stop();
    await saveSettings(defaultSettings());
    expect(seen).toEqual(['google']);
  });
});

describe('chat store', () => {
  it('round-trips messages through session storage', async () => {
    await saveChat([{ id: '1', role: 'user', text: 'hi', status: 'done' }]);
    expect(await loadChat()).toEqual([{ id: '1', role: 'user', text: 'hi', status: 'done' }]);
  });

  it('marks a reply that was still streaming as stopped', async () => {
    await saveChat([{ id: '2', role: 'assistant', text: 'hal', status: 'streaming' }]);
    expect((await loadChat())[0]?.status).toBe('stopped');
  });
});
