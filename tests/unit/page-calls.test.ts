// @vitest-environment jsdom
/**
 * Round trips into the page: each read or action is one
 * `scripting.executeScript`, the perception script is injected only where
 * it's missing, and the "working" frame rides along with other calls. Here
 * `executeScript` runs its function in this jsdom document, against the real
 * perception API, and counts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { PageActor } from '@/page/act-page';
import { PageReader } from '@/page/read-page';
import { SiteTools } from '@/page/site-tools';
import { installPerceptionApi } from '@/perception/page-api';
import type { PageRequest } from '@/perception/types';

interface Injection {
  files?: string[];
  world?: string;
  target: { frameIds?: number[]; allFrames?: boolean };
  func?: (...args: never[]) => unknown;
  args?: unknown[];
}

let calls: Injection[];
let tabId: number;

beforeEach(async () => {
  fakeBrowser.reset();
  delete (globalThis as { __tabnaut?: unknown }).__tabnaut;
  document.body.innerHTML = `
    <main><h1>Settings</h1>
      <form toolname="save_settings" tooldescription="Saves the settings.">
        <label for="city">City</label><input id="city" name="city">
        <button type="submit">Save</button>
      </form>
    </main>`;
  document.elementFromPoint = () => null;
  // jsdom has no layout: give everything a box, so it counts as shown.
  const box = { x: 10, y: 10, width: 100, height: 20, top: 10, left: 10, right: 110, bottom: 30 };
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    ...box,
    toJSON: () => box,
  });
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);
  calls = [];
  // biome-ignore lint/suspicious/noExplicitAny: a stand-in for the browser's injection API
  (fakeBrowser.scripting as any).executeScript = vi.fn(async (options: Injection) => {
    calls.push(options);
    if (options.files) {
      installPerceptionApi();
      return [{ frameId: 0, result: undefined }];
    }
    // The page's own world has no WebMCP here.
    if (options.world === 'MAIN') return [{ frameId: 0, result: null }];
    const func = options.func as (...args: unknown[]) => unknown;
    return [{ frameId: 0, result: await func(...(options.args ?? [])) }];
  });
  const tab = await fakeBrowser.tabs.create({ url: 'https://shop.example/settings' });
  tabId = tab.id as number;
});

afterEach(() => vi.restoreAllMocks());

const requests = () =>
  calls
    .filter((call) => !call.files && call.world !== 'MAIN')
    .map((call) => (call.args?.[3] as PageRequest | undefined)?.op);

describe('page calls', () => {
  it('injects the script once, then reads in one call', async () => {
    const reader = new PageReader();
    const first = await reader.snapshot(tabId);
    // Missing, so injected, then asked again: three calls the first time.
    expect(calls.map((call) => (call.files ? 'inject' : 'call'))).toEqual([
      'call',
      'inject',
      'call',
    ]);
    expect(first.top.toolForms.map((form) => form.name)).toEqual(['save_settings']);
    calls = [];
    const second = await reader.snapshot(tabId);
    expect(calls).toHaveLength(1);
    expect(second.top.documentKey).toBe(first.top.documentKey);
  });

  it('shows the working frame once, then keeps it up through other calls', async () => {
    const reader = new PageReader();
    await reader.snapshot(tabId);
    calls = [];
    await reader.setFrame(tabId, 'working');
    await reader.setFrame(tabId, 'working');
    expect(requests()).toEqual(['working']);
    expect(document.querySelector('tabnaut-agent')).not.toBeNull();
    // A new document (the page loaded again) gets the frame with the next read.
    delete (globalThis as { __tabnaut?: unknown }).__tabnaut;
    document.querySelector('tabnaut-agent')?.remove();
    calls = [];
    await reader.snapshot(tabId);
    expect(calls.map((call) => (call.files ? 'inject' : 'call'))).toEqual([
      'call',
      'inject',
      'call',
    ]);
    expect(calls.at(-1)?.args?.[1]).toBe('working');
    expect(document.querySelector('tabnaut-agent')).not.toBeNull();
    // Hiding it doesn't load the script into a page that doesn't have it.
    delete (globalThis as { __tabnaut?: unknown }).__tabnaut;
    calls = [];
    await reader.setFrame(tabId, 'off');
    expect(calls.filter((call) => call.files)).toHaveLength(0);
  });

  it('checks and acts in two calls: the facts, then highlight and act together', async () => {
    const reader = new PageReader();
    const actor = new PageActor(reader);
    const tools = new SiteTools(reader);
    const read = await reader.snapshot(tabId);
    const listed = await tools.list(tabId, { top: read.top });
    const field = listed.forms.get('save_settings')?.controls.city;
    const id = field && 'id' in field ? field.id : 0;
    calls = [];
    const action = { type: 'type', id, text: 'Nairobi' } as const;
    expect(await actor.facts(tabId, action)).toMatchObject({ field: { secret: null } });
    const outcome = await actor.act(tabId, action);
    expect(outcome).toMatchObject({ ok: true, navigated: false });
    expect((document.getElementById('city') as HTMLInputElement).value).toBe('Nairobi');
    expect(requests()).toEqual(['facts', 'act']);
    const act = calls.at(-1)?.args?.[3] as Extract<PageRequest, { op: 'act' }>;
    expect(act).toMatchObject({ highlight: 'type', leadMs: 250 });
  });

  it('lists a document’s script tools once, until asked to look again', async () => {
    const reader = new PageReader();
    const tools = new SiteTools(reader);
    const read = await reader.snapshot(tabId);
    const main = () => calls.filter((call) => call.world === 'MAIN').length;
    await tools.list(tabId, { top: read.top });
    await tools.list(tabId, { top: read.top, fresh: false });
    expect(main()).toBe(1);
    await tools.list(tabId, { top: read.top, fresh: true });
    expect(main()).toBe(2);
    // Another document: listed again.
    await tools.list(tabId, { top: { ...read.top, documentKey: 'other' }, fresh: false });
    expect(main()).toBe(3);
  });

  it('holds the element a confirmation is about until the user decides, then lets go', async () => {
    const reader = new PageReader();
    const actor = new PageActor(reader);
    const tools = new SiteTools(reader);
    const read = await reader.snapshot(tabId);
    const listed = await tools.list(tabId, { top: read.top });
    const field = listed.forms.get('save_settings')?.controls.city;
    const id = field && 'id' in field ? field.id : 0;
    calls = [];
    const release = await actor.hold(tabId, { type: 'click', id }, 'danger');
    expect(requests()).toEqual(['hold']);
    expect(calls[0]?.args?.[3]).toMatchObject({ tone: 'danger', label: 'Asking you · click' });
    await release();
    expect(requests()).toEqual(['hold', 'release']);
    // No element (opening an address): nothing to hold, and no call.
    calls = [];
    await (await actor.hold(tabId, { type: 'scroll', direction: 'down' }, 'routine'))();
    expect(calls).toHaveLength(0);
  });

  it('answers stale for an ID from another document, without acting', async () => {
    const reader = new PageReader();
    const actor = new PageActor(reader);
    const read = await reader.snapshot(tabId);
    const id = reader.pageIdFor(tabId, { frameId: 0, documentKey: 'gone', localId: 1 });
    expect(read.top.documentKey).not.toBe('gone');
    const outcome = await actor.act(tabId, { type: 'click', id });
    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('changed since it was read'),
    });
  });
});
