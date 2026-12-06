// @vitest-environment jsdom
/**
 * What the page script reports after an action, for the loop's decisions: the
 * change watcher always stops, and `moved` says when IDs the model chose
 * before the action may no longer mean what they did.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { performAction } from '@/perception/act';
import { ElementRegistry } from '@/perception/registry';

let registry: ElementRegistry;
const deps = () => ({ doc: document, registry });
const idOf = (id: string) => registry.idFor(document.getElementById(id) as HTMLElement);

beforeEach(() => {
  registry = new ElementRegistry();
  document.execCommand = vi.fn(() => true);
  // jsdom has no layout: nothing covers anything.
  document.elementFromPoint = () => null;
});
afterEach(() => vi.restoreAllMocks());

describe('performAction', () => {
  it('stops watching the page on every way out, failures included', async () => {
    document.body.innerHTML = `
      <button id="off" disabled>Off</button>
      <div id="plain">Not a field</div>
      <label for="pw">Password</label><input id="pw" type="password">`;
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const failures = [
      { type: 'click', id: idOf('off') },
      { type: 'type', id: idOf('plain'), text: 'x' },
      { type: 'type', id: idOf('pw'), text: 'x' },
      { type: 'press_key', id: idOf('plain'), key: 'NoSuchKey' },
      { type: 'select', id: idOf('plain'), option: 'x' },
    ] as const;
    for (const action of failures) {
      const before = disconnect.mock.calls.length;
      const result = await performAction(deps(), action);
      expect(result.ok, action.type).toBe(false);
      expect(disconnect.mock.calls.length, action.type).toBeGreaterThan(before);
    }
  });

  it('says the view moved on when the address changes or content goes, not when a field is typed in', async () => {
    document.body.innerHTML = `
      <label for="name">Name</label><input id="name">
      <button id="open">Open</button>
      <ul id="list"><li>One</li><li>Two</li></ul>
      <button id="clear">Clear</button>`;
    // A single-page app moving to its next screen.
    document.getElementById('open')?.addEventListener('click', () => {
      history.pushState({}, '', '#step-2');
    });
    document.getElementById('clear')?.addEventListener('click', () => {
      document.getElementById('list')?.replaceChildren();
    });

    const typed = await performAction(deps(), { type: 'type', id: idOf('name'), text: 'Ada' });
    expect(typed).toMatchObject({ ok: true });
    expect(typed.moved).toBeUndefined();

    const cleared = await performAction(deps(), { type: 'click', id: idOf('clear') });
    expect(cleared.moved).toBe(true);

    const opened = await performAction(deps(), { type: 'click', id: idOf('open') });
    expect(opened.message).toMatch(/The address changed/);
    expect(opened.moved).toBe(true);
  });
});
