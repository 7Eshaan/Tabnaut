// @vitest-environment jsdom
/**
 * The policy and the page must agree on what a step does. For every key,
 * modifier and kind of element, the facts (which use `keyEffect`, the same
 * function `pressKey` acts on) must make the policy ask before anything risky
 * and refuse typing into secret fields. A few key presses are then really
 * performed, to check that `pressKey` does what `keyEffect` says.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keyEffect, performAction } from '@/perception/act';
import { actionFacts } from '@/perception/facts';
import { parseKeyChord } from '@/perception/keys';
import { ElementRegistry } from '@/perception/registry';
import type { ActionFacts, PageAction } from '@/perception/types';
import { assessAction } from '@/safety/policy';

const risky = { approval: 'risky' } as const;

const PAGE = `
  <button type="button" id="delete">Delete account</button>
  <input type="button" id="input-delete" value="Delete account">
  <button type="button" id="titled" title="Delete project"><svg></svg></button>
  <span id="purge-label">Remove all files</span>
  <div role="button" tabindex="0" id="purge" aria-labelledby="purge-label">x</div>
  <form id="signup" action="/signup" method="post">
    <label for="name">Name</label><input id="name" value="Ada">
  </form>
  <label for="notes">Notes</label><textarea id="notes"></textarea>
  <label for="pw">Password</label><input id="pw" type="password">
  <label for="otp">Verification code</label><input id="otp">
  <label for="card">Card number</label><input id="card">
  <a id="setup" href="/setup.exe">Get the app</a>
`;
/** Controls whose names say they're risky. */
const RISKY = new Set(['delete', 'input-delete', 'titled', 'purge']);
const SECRET = new Set(['pw', 'otp', 'card']);
const KEYS = ['Enter', 'Return', 'Space', 'Spacebar', 'a', '4', 'v'];
const MODIFIERS = ['', 'Shift+', 'Control+', 'Alt+', 'Meta+'];

let registry: ElementRegistry;
const deps = () => ({ doc: document, registry });
const byId = (id: string) => document.getElementById(id) as HTMLElement;
const idOf = (id: string) => registry.idFor(byId(id));

beforeEach(() => {
  document.body.innerHTML = PAGE;
  registry = new ElementRegistry();
});

function judge(elementId: string, key: string) {
  const action: PageAction = { type: 'press_key', id: idOf(elementId), key };
  const facts = actionFacts(deps(), action) as ActionFacts;
  return {
    facts,
    verdict: assessAction(action, facts, risky),
    effect: keyEffect(byId(elementId), parseKeyChord(key) ?? fail(key)),
  };
}

function fail(key: string): never {
  throw new Error(`Can't parse ${key}`);
}

describe('key presses, policy and page agree', () => {
  it('asks before every key press that clicks, submits or sends, and refuses typing secrets', () => {
    const hits = { risky: 0, submit: 0, secret: 0, send: 0, download: 0 };
    for (const elementId of [...document.querySelectorAll('[id]')].map((el) => el.id)) {
      if (elementId === 'purge-label' || elementId === 'signup') continue;
      for (const modifier of MODIFIERS) {
        for (const key of KEYS) {
          const chord = `${modifier}${key}`;
          const where = `${chord} on #${elementId}`;
          const { facts, verdict, effect } = judge(elementId, chord);
          // The facts describe what pressKey() will do.
          expect(facts.pressed ?? null, where).toBe(effect);
          if ((effect === 'click' || effect === 'submit') && RISKY.has(elementId)) {
            hits.risky++;
            expect(verdict.decision, where).toBe('confirm');
          }
          if (effect === 'submit') {
            hits.submit++;
            expect(verdict, where).toMatchObject({ decision: 'confirm', kind: 'submit' });
          }
          if (effect === 'click' && elementId === 'setup') {
            hits.download++;
            expect(verdict, where).toMatchObject({ decision: 'confirm', kind: 'download' });
          }
          if ((effect === 'text' || effect === 'paste') && SECRET.has(elementId)) {
            hits.secret++;
            expect(verdict, where).toMatchObject({ decision: 'block', kind: 'secret' });
          }
          if (/^(Control|Meta)\+(Enter|Return)$/.test(chord)) {
            hits.send++;
            expect(verdict.decision, where).not.toBe('allow');
          }
        }
      }
    }
    // Each rule was really exercised, not passed by having nothing to check.
    for (const [rule, count] of Object.entries(hits)) expect(count, rule).toBeGreaterThan(0);
  });

  it('names controls the way the snapshot does', () => {
    const name = (elementId: string) =>
      actionFacts(deps(), { type: 'click', id: idOf(elementId) })?.name;
    expect(name('input-delete')).toBe('Delete account');
    expect(name('titled')).toBe('Delete project');
    expect(name('purge')).toBe('Remove all files');
  });

  it('lets a box be ticked in a form whatever its name, since sending the form asks', () => {
    document.body.innerHTML = `
      <form action="/signup" method="post">
        <label><input type="checkbox" id="news"> Subscribe to the newsletter</label>
        <label><input type="radio" name="plan" id="pro"> Upgrade to Pro</label>
        <button id="create">Create account</button>
      </form>
      <label><input type="checkbox" id="renew"> Subscribe to auto-renewal</label>
      <span role="switch" tabindex="0" aria-checked="false" id="switch">Subscribe to Pro</span>`;
    const verdict = (elementId: string, action: 'click' | 'Space') => {
      const id = idOf(elementId);
      const step: PageAction =
        action === 'click' ? { type: 'click', id } : { type: 'press_key', id, key: 'Space' };
      return assessAction(step, actionFacts(deps(), step) as ActionFacts, risky).decision;
    };
    for (const how of ['click', 'Space'] as const) {
      expect(verdict('news', how), how).toBe('allow');
      expect(verdict('pro', how), how).toBe('allow');
      expect(verdict('create', how), how).toBe('confirm');
      // Outside a form, or a page's own switch, the page may act at once.
      expect(verdict('renew', how), how).toBe('confirm');
      expect(verdict('switch', how), how).toBe('confirm');
    }
  });

  it('finds card and code fields by their labels and names, not only autocomplete', () => {
    document.body.innerHTML = `
      <label for="a">Card number</label><input id="a">
      <label for="b">Verification code</label><input id="b" inputmode="numeric">
      <input id="c" name="otp_code" aria-label="Code">
      <input id="d" name="cardNumber" aria-label="Number">
      <label for="e">Promo code</label><input id="e">
      <label for="f">Postal code</label><input id="f">
      <label for="g">Confirmation code</label><input id="g">`;
    const secret = (elementId: string) =>
      actionFacts(deps(), { type: 'type', id: idOf(elementId), text: 'x' })?.field?.secret;
    expect(secret('a')).toBe('payment');
    expect(secret('b')).toBe('one-time-code');
    expect(secret('c')).toBe('one-time-code');
    expect(secret('d')).toBe('payment');
    for (const harmless of ['e', 'f', 'g']) expect(secret(harmless), harmless).toBeNull();
  });

  it('says what a field will hold after typing', () => {
    document.body.innerHTML = `
      <label for="c">Comment</label><input id="c" value="My code is 482">
      <label for="p">Password</label><input id="p" type="password" value="hunter2">`;
    const valueAfter = (action: PageAction) => actionFacts(deps(), action)?.field?.after;
    const id = idOf('c');
    expect(valueAfter({ type: 'type', id, text: '913', clear: false })).toBe('My code is 482913');
    expect(valueAfter({ type: 'type', id, text: '913' })).toBe('913');
    expect(valueAfter({ type: 'press_key', id, key: '9' })).toBe('My code is 4829');
    // Secret fields are never read.
    expect(valueAfter({ type: 'type', id: idOf('p'), text: 'x', clear: false })).toBeUndefined();
  });
});

describe('pressKey', () => {
  it('clicks and submits exactly when keyEffect says it will', async () => {
    document.body.innerHTML = `
      <button type="button" id="b">Go</button>
      <form id="f"><input id="i" value="x"><input type="submit" id="s" value="Save"></form>`;
    let clicks = 0;
    let submits = 0;
    byId('b').addEventListener('click', () => clicks++);
    byId('s').addEventListener('click', () => clicks++);
    byId('f').addEventListener('submit', (event) => {
      event.preventDefault();
      submits++;
    });
    document.execCommand = vi.fn(() => true);
    for (const elementId of ['b', 'i', 's']) {
      for (const key of ['Enter', 'Spacebar', 'Shift+Enter', 'Control+Enter', 'Control+Space']) {
        const before = { clicks, submits };
        const effect = keyEffect(byId(elementId), parseKeyChord(key) ?? fail(key));
        await performAction(deps(), { type: 'press_key', id: idOf(elementId), key });
        const where = `${key} on #${elementId}`;
        expect(clicks - before.clicks, where).toBe(effect === 'click' ? 1 : 0);
        // Clicking a submit button submits too.
        const submitted = effect === 'submit' || (effect === 'click' && elementId === 's');
        expect(submits - before.submits, where).toBe(submitted ? 1 : 0);
      }
    }
  });

  it('types only into the focused field, and never into a secret one', async () => {
    document.body.innerHTML = `
      <label for="pw">Password</label><input id="pw" type="password">
      <label for="n">Name</label><input id="n">
      <label for="off">Locked</label><input id="off" disabled>`;
    const exec = vi.fn(() => true);
    document.execCommand = exec;

    const secret = await performAction(deps(), { type: 'press_key', id: idOf('pw'), key: 'h' });
    expect(secret).toMatchObject({ ok: false, message: expect.stringMatching(/never types/) });
    expect(exec).not.toHaveBeenCalled();

    await performAction(deps(), { type: 'press_key', id: idOf('n'), key: 'h' });
    expect(exec).toHaveBeenCalledWith('insertText', false, 'h');

    // A field that can't take focus leaves it where it was (here, the password field).
    exec.mockClear();
    byId('pw').focus();
    await performAction(deps(), { type: 'press_key', id: idOf('off'), key: 'h' });
    expect(exec).not.toHaveBeenCalled();
  });
});
