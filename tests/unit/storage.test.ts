import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  CHECKPOINT_LIMIT,
  clearCheckpoint,
  loadCheckpoint,
  markCheckpoint,
  saveCheckpoint,
} from '@/agent/checkpoint';
import { loadChat, saveChat } from '@/chat/chat-store';
import { Provenance } from '@/safety/provenance';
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
    await saveChat(1, [{ id: '1', role: 'user', text: 'hi', status: 'done' }]);
    expect(await loadChat(1)).toEqual([{ id: '1', role: 'user', text: 'hi', status: 'done' }]);
  });

  it('marks a reply that was still streaming as stopped', async () => {
    await saveChat(1, [{ id: '2', role: 'assistant', text: 'hal', status: 'streaming' }]);
    expect((await loadChat(1))[0]?.status).toBe('stopped');
  });

  it('keeps each window’s chat apart', async () => {
    await saveChat(1, [{ id: '1', role: 'user', text: 'in window 1', status: 'done' }]);
    await saveChat(2, [{ id: '2', role: 'user', text: 'in window 2', status: 'done' }]);
    expect((await loadChat(1))[0]?.text).toBe('in window 1');
    expect((await loadChat(2))[0]?.text).toBe('in window 2');
  });
});

describe('checkpoint', () => {
  const page = (n: number) =>
    `Clicked.\n\n<page_content url="https://a.example/">\nPage ${n}: ${'x'.repeat(1000)}\n</page_content>`;
  const messages = [
    { role: 'user' as const, content: 'Do the thing' },
    ...[1, 2, 3].flatMap((n) => [
      {
        role: 'assistant' as const,
        content: [
          { type: 'tool-call' as const, toolCallId: `c${n}`, toolName: 'click', input: { id: n } },
        ],
      },
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: `c${n}`,
            toolName: 'click',
            output: { type: 'text' as const, value: page(n) },
          },
        ],
      },
    ]),
  ];
  const task = { tabId: 5, task: 'Do the thing', messages, steps: 3 };

  it('saves only the newest page, with the provenance, per window', async () => {
    const provenance = new Provenance();
    provenance.addPage('https://bank.example', 'Your code is 482913');
    expect(await saveCheckpoint(7, task, provenance)).toBe(true);
    const saved = await loadCheckpoint(7);
    expect(JSON.stringify(saved?.messages)).not.toContain('Page 1:');
    expect(JSON.stringify(saved?.messages)).toContain('Page 3:');
    // The restored provenance still knows where the code came from.
    const restored = Provenance.restore(saved?.provenance);
    expect(restored.foreign('482913', 'https://evil.example')?.origin).toBe('https://bank.example');
    expect(await loadCheckpoint(8)).toBeNull();
  });

  it('cuts provenance to fit, and saves nothing rather than too much', async () => {
    const provenance = new Provenance();
    for (const site of ['a', 'b', 'c']) {
      provenance.addPage(`https://${site}.example`, `${site} `.repeat(150_000));
    }
    expect(await saveCheckpoint(7, task, provenance)).toBe(true);
    const stored = JSON.stringify(await fakeBrowser.storage.session.get(null));
    expect(stored.length).toBeLessThan(CHECKPOINT_LIMIT * 1.05);
    expect((await loadCheckpoint(7))?.provenance?.sites).toHaveLength(3);

    const huge = {
      ...task,
      messages: [{ role: 'user' as const, content: 'y'.repeat(CHECKPOINT_LIMIT) }],
    };
    expect(await saveCheckpoint(9, huge)).toBe(false);
    expect(await loadCheckpoint(9)).toBeNull();
  });

  it('remembers how a task stopped, until it is cleared', async () => {
    await saveCheckpoint(7, task);
    await markCheckpoint(7, 'error');
    expect((await loadCheckpoint(7))?.ended).toBe('error');
    await clearCheckpoint(7);
    expect(await loadCheckpoint(7)).toBeNull();
    // Nothing saved: nothing to mark.
    await markCheckpoint(7, 'error');
    expect(await loadCheckpoint(7)).toBeNull();
  });
});
