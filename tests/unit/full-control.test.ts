// @vitest-environment jsdom
/**
 * Full control (ADR 0031): the new actions as the page does them with script
 * events (hover, double and right clicks, drags, typing into the focused
 * field), how the page gets ready for real input and reports on it, the
 * policy for the new steps (CAPTCHAs, drop targets, the page's dialogs), and
 * the panel's pieces that need no browser (labels, keys, screenshots).
 */
import type { ModelMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeStep } from '@/agent/describe';
import { OLD_SCREENSHOT, pruneOldPages } from '@/agent/prune';
import { closedDialogText, dialogText } from '@/page/act-page';
import { clickableIn, keyFor } from '@/page/full-control';
import { arm, finish, locate, performAction } from '@/perception/act';
import { actionFacts, isHumanCheck } from '@/perception/facts';
import { ElementRegistry } from '@/perception/registry';
import type { ActionFacts, PageAction } from '@/perception/types';
import { factsDigest } from '@/safety/digest';
import {
  assessAction,
  assessDialog,
  HUMAN_CHECK_REASON,
  type PolicyContext,
} from '@/safety/policy';
import { modelSees, screenshotsOn } from '@/shared/providers';

const risky: PolicyContext = { approval: 'risky' };
const every: PolicyContext = { approval: 'every' };

let registry: ElementRegistry;
const deps = () => ({ doc: document, registry });
const byId = (id: string) => document.getElementById(id) as HTMLElement;
const idOf = (id: string) => registry.idFor(byId(id));

beforeEach(() => {
  registry = new ElementRegistry();
  document.execCommand = vi.fn(() => true);
  // jsdom has no layout: nothing covers anything.
  document.elementFromPoint = () => null;
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

/** The events an element receives, in order. */
function record(element: Element, types: string[]): string[] {
  const seen: string[] = [];
  for (const type of types) element.addEventListener(type, () => seen.push(type));
  return seen;
}

describe('gestures by script events', () => {
  it('hovers: the pointer enters the element before moving over it', async () => {
    document.body.innerHTML = '<nav><button id="account">Account</button></nav>';
    const seen = record(byId('account'), ['mouseover', 'mouseenter', 'mousemove', 'click']);
    const result = await performAction(deps(), { type: 'hover', id: idOf('account') });
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/^Hovered over button "Account"\./);
    expect(seen).toEqual(['mouseover', 'mouseenter', 'mousemove']);
  });

  it('double-clicks with two clicks then dblclick, and right-clicks without a click', async () => {
    document.body.innerHTML = '<span id="file" role="button" tabindex="0">Q3 plan.docx</span>';
    const file = byId('file');
    const seen = record(file, ['click', 'dblclick', 'contextmenu']);
    const double = await performAction(deps(), { type: 'click', id: idOf('file'), double: true });
    expect(double.message).toMatch(/^Double-clicked button "Q3 plan\.docx"\./);
    expect(seen).toEqual(['click', 'click', 'dblclick']);
    seen.length = 0;
    const right = await performAction(deps(), { type: 'click', id: idOf('file'), button: 'right' });
    expect(right.message).toMatch(/^Right-clicked/);
    expect(seen).toEqual(['contextmenu']);
  });

  it('drags with pointer events sent to the source, as drag libraries expect', async () => {
    document.body.innerHTML =
      '<div id="card" role="button">Write report</div><div id="done">Done</div>';
    const seen = record(byId('card'), ['pointerdown', 'pointermove', 'pointerup']);
    const result = await performAction(deps(), {
      type: 'drag',
      id: idOf('card'),
      to: idOf('done'),
    });
    expect(result.ok).toBe(true);
    // The pointer moves onto the card, presses, travels, and lets go.
    const down = seen.indexOf('pointerdown');
    expect(down).toBeGreaterThan(-1);
    expect(seen.slice(down).filter((type) => type === 'pointermove').length).toBeGreaterThan(3);
    expect(seen.at(-1)).toBe('pointerup');
  });

  it('types into the focused field when the step names none', async () => {
    document.body.innerHTML = '<label for="q">Search</label><input id="q">';
    byId('q').focus();
    const result = await performAction(deps(), { type: 'type', text: 'boots' });
    expect(result.ok).toBe(true);
    expect((byId('q') as HTMLInputElement).value).toBe('boots');
    document.body.focus();
    (document.activeElement as HTMLElement | null)?.blur();
    const nothing = await performAction(deps(), { type: 'type', text: 'boots' });
    expect(nothing.ok).toBe(false);
    expect(nothing.message).toMatch(/Nothing has focus/);
  });
});

describe('real input: ready, then report', () => {
  it('leaves dates, numbers, dropdowns, scrolling and files to script events', () => {
    document.body.innerHTML = `
      <input id="when" type="date"><input id="name">
      <select id="size"><option>S</option></select>`;
    const synthetic = (action: PageAction) => {
      const element = action.id === undefined ? null : (registry.resolve(action.id) ?? null);
      return locate(deps(), element, action);
    };
    expect(synthetic({ type: 'type', id: idOf('when'), text: '2026-06-01' })).toMatchObject({
      ready: false,
      reason: 'synthetic',
    });
    expect(synthetic({ type: 'select', id: idOf('size'), option: 'S' })).toMatchObject({
      reason: 'synthetic',
    });
    expect(synthetic({ type: 'scroll', direction: 'down' })).toMatchObject({ reason: 'synthetic' });
    expect(synthetic({ type: 'type', id: idOf('name'), text: 'Ada' })).toEqual({
      ready: true,
      point: null,
    });
    // A point from a screenshot is used as it is.
    expect(synthetic({ type: 'click', id: idOf('name'), at: { x: 40, y: 60 } })).toEqual({
      ready: true,
      point: { x: 40, y: 60 },
    });
  });

  it('selects the field’s text before typing, then reports what the field holds', async () => {
    document.body.innerHTML = '<label for="name">Full name</label><input id="name" value="Old">';
    const field = byId('name') as HTMLInputElement;
    const action: PageAction = { type: 'type', id: idOf('name'), text: 'Ada' };
    const armed = arm(deps(), field, action);
    if (typeof armed === 'string') throw new Error(armed);
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 3]);
    // The real key presses, as Chrome would make them.
    field.value = 'Ada';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const result = await finish(armed);
    expect(result).toMatchObject({ ok: true, changed: true });
    expect(result.message).toMatch(/^Typed into input\./);
  });

  it('won’t get a password field ready for typing', () => {
    document.body.innerHTML = '<label for="pw">Password</label><input id="pw" type="password">';
    const armed = arm(deps(), byId('pw'), { type: 'type', id: idOf('pw'), text: 'x' });
    expect(armed).toMatch(/never types into password/);
  });
});

describe('checks that the visitor is a person', () => {
  it('knows them by their words, their markup and their frames', () => {
    document.body.innerHTML = `
      <div class="challenge"><input type="checkbox" id="robot"><label for="robot">I’m not a robot</label></div>
      <div class="g-recaptcha"><div><span id="inside">x</span></div></div>
      <button id="hold">Press and hold</button>
      <form class="captcha-protected-login"><div><div><div><button id="sign-in">Sign in</button></div></div></div></form>
      <button id="buy">Buy now</button>`;
    expect(isHumanCheck(byId('robot'))).toBe(true);
    expect(isHumanCheck(byId('inside'))).toBe(true);
    expect(isHumanCheck(byId('hold'))).toBe(true);
    // A wrapper round a whole form doesn't make its buttons part of the check.
    expect(isHumanCheck(byId('sign-in'))).toBe(false);
    expect(isHumanCheck(byId('buy'))).toBe(false);
  });

  it('refuses clicking one, in code, and lets the model look at it', () => {
    document.body.innerHTML =
      '<input type="checkbox" id="robot"><label for="robot">I\'m not a robot</label>';
    const click: PageAction = { type: 'click', id: idOf('robot') };
    const facts = actionFacts(deps(), click) as ActionFacts;
    expect(facts.humanCheck).toBe(true);
    expect(assessAction(click, facts, risky)).toMatchObject({
      decision: 'block',
      reason: HUMAN_CHECK_REASON,
    });
    const hover: PageAction = { type: 'hover', id: idOf('robot') };
    expect(assessAction(hover, actionFacts(deps(), hover) as ActionFacts, risky).decision).toBe(
      'allow',
    );
    // The check is part of what the page verifies again before acting.
    expect(factsDigest(facts)).not.toBe(factsDigest({ ...facts, humanCheck: false }));
  });
});

describe('the policy for the new steps', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <form action="/drafts" method="post"><button id="delete">Delete draft</button></form>
      <div id="card" role="button">Write report</div>
      <div id="trash" role="region" aria-label="Trash">Trash</div>
      <div id="done" role="region" aria-label="Done">Done</div>
      <input type="file" id="photo" aria-label="Upload photo">`;
  });
  const judge = (action: PageAction, context = risky) =>
    assessAction(action, actionFacts(deps(), action) as ActionFacts, context);

  it('treats a right-click as opening a menu, not pressing the button', () => {
    const right = actionFacts(deps(), { type: 'click', id: idOf('delete'), button: 'right' });
    expect(right?.submit).toBeUndefined();
    expect(judge({ type: 'click', id: idOf('delete'), button: 'right' }).decision).toBe('allow');
    expect(judge({ type: 'click', id: idOf('delete'), double: true }).decision).toBe('confirm');
  });

  it('asks before dropping onto something that deletes', () => {
    const trash = judge({ type: 'drag', id: idOf('card'), to: idOf('trash') });
    expect(trash).toMatchObject({ decision: 'confirm', kind: 'delete' });
    expect(trash.reason).toMatch(/Trash/);
    expect(judge({ type: 'drag', id: idOf('card'), to: idOf('done') }).decision).toBe('allow');
  });

  it('doesn’t ask about hovering or choosing a file even when checking every step', () => {
    expect(judge({ type: 'hover', id: idOf('card') }, every).decision).toBe('allow');
    expect(judge({ type: 'upload', id: idOf('photo') }, every).decision).toBe('allow');
    expect(judge({ type: 'drag', id: idOf('card'), to: idOf('done') }, every).decision).toBe(
      'confirm',
    );
  });

  it('judges a dialog by what it asks, unless the user allowed the step that opened it', () => {
    const question = {
      type: 'confirm' as const,
      message: 'Delete this draft? This can’t be undone.',
    };
    expect(assessDialog(question, true, risky, false)).toMatchObject({
      decision: 'confirm',
      kind: 'delete',
    });
    expect(assessDialog(question, true, risky, false).details[0]).toMatch(/Delete this draft/);
    expect(assessDialog(question, true, risky, true).decision).toBe('allow');
    expect(assessDialog(question, false, risky, false).decision).toBe('allow');
    expect(assessDialog({ type: 'alert', message: 'Saved' }, true, every, false).decision).toBe(
      'allow',
    );
    expect(
      assessDialog({ type: 'confirm', message: 'Continue?' }, true, risky, false).decision,
    ).toBe('allow');
    expect(
      assessDialog({ type: 'confirm', message: 'Continue?' }, true, every, false).decision,
    ).toBe('confirm');
    expect(assessDialog({ type: 'beforeunload', message: '' }, true, risky, false).decision).toBe(
      'confirm',
    );
  });
});

describe('the panel’s side', () => {
  it('labels the new steps for the step log and confirmations', () => {
    const line = (id: number) =>
      ({ 3: '[3] button "Write report"', 4: '[4] button "Add a card to Done"' })[id];
    expect(describeStep('click', { id: 3, double: true }, line)).toBe(
      'Double-click button "Write report"',
    );
    expect(describeStep('click', { id: 3, button: 'right' }, line)).toBe(
      'Right-click button "Write report"',
    );
    expect(describeStep('click', { id: 3, at: { x: 80.4, y: 100 } }, line)).toBe(
      'Click button "Write report" at (80, 100)',
    );
    expect(describeStep('drag', { id: 3, to_id: 4 }, line)).toBe(
      'Drag button "Write report" to button "Add a card to Done"',
    );
    expect(describeStep('hover', { id: 3 }, line)).toBe('Hover over button "Write report"');
    expect(describeStep('click_at', { x: 80, y: 100 }, line)).toBe('Click at (80, 100)');
    expect(describeStep('screenshot', {}, line)).toBe('Take a screenshot');
    expect(describeStep('answer_dialog', { accept: false }, line)).toBe(
      'Press Cancel on the page’s dialog',
    );
    expect(describeStep('upload_file', { id: 3 }, line)).toBe(
      'Upload a file to button "Write report"',
    );
  });

  it('types each character with its own key on a US keyboard', () => {
    expect(keyFor('a')).toEqual({ key: 'a', code: 'KeyA', keyCode: 65, shift: false });
    expect(keyFor('A')).toMatchObject({ code: 'KeyA', shift: true });
    expect(keyFor('7')).toMatchObject({ code: 'Digit7', shift: false });
    expect(keyFor('@')).toMatchObject({ code: 'Digit2', shift: true });
    // Accents and line breaks go in as text, never as an Enter key that could submit.
    expect(keyFor('é')).toBeNull();
    expect(keyFor('\n')).toBeNull();
  });

  it('finds elements Chrome says take clicks that nothing else marks as controls', () => {
    const strings = ['DIV', 'BUTTON', 'class', 'row', 'role', 'button', 'SPAN'];
    const rects = clickableIn({
      strings,
      documents: [
        {
          nodes: {
            nodeName: [0, 1, 0, 6, 0],
            attributes: [[2, 3], [], [4, 5], [], []],
            // A plain div, a native button, a div with a role, a speck, and one scrolled past.
            isClickable: { index: [0, 1, 2, 3, 4] },
          },
          layout: {
            nodeIndex: [0, 1, 2, 3, 4],
            bounds: [
              [10, 120, 300, 20],
              [0, 0, 80, 30],
              [0, 40, 80, 30],
              [5, 5, 2, 2],
              [10, 600, 300, 20],
            ],
          },
          scrollOffsetY: 100,
        },
      ],
    });
    expect(rects).toEqual([
      { x: 10, y: 20, width: 300, height: 20 },
      { x: 10, y: 500, width: 300, height: 20 },
    ]);
    expect(clickableIn({ strings: [], documents: [] })).toEqual([]);
  });

  it('tells the model about a dialog, and that the page waits for it', () => {
    const text = dialogText({
      type: 'confirm',
      message: 'Delete this draft?',
      url: 'https://a.example/',
    });
    expect(text).toMatch(
      /^The page opened a dialog, a question with OK and Cancel: "Delete this draft\?"/,
    );
    expect(text).toMatch(/answer_dialog/);
  });

  it('tells the model when a dialog was answered before Tabnaut could, and to take that answer', () => {
    const text = closedDialogText({
      dialog: { type: 'confirm', message: 'Delete this draft?', url: 'https://a.example/' },
      accepted: false,
    });
    expect(text).toMatch(
      /"Delete this draft\?"\. It was closed with Cancel before Tabnaut answered it/,
    );
    expect(text).toMatch(/don't open it again unless the user asks/);
    expect(text).not.toMatch(/answer_dialog/);
  });

  it('keeps only the newest screenshot in what the model is sent', () => {
    const shot = (data: string): ModelMessage => ({
      role: 'user',
      content: [
        { type: 'text', text: 'Screenshot' },
        { type: 'image', image: data, mediaType: 'image/jpeg' },
      ],
    });
    const sent = pruneOldPages([shot('old'), { role: 'user', content: 'go on' }, shot('new')]);
    const first = sent[0] as { content: Array<{ type: string; text?: string }> };
    expect(first.content.some((part) => part.type === 'image')).toBe(false);
    expect(first.content.at(-1)?.text).toBe(OLD_SCREENSHOT);
    const last = sent[2] as { content: Array<{ type: string; image?: string }> };
    expect(last.content.find((part) => part.type === 'image')?.image).toBe('new');
  });

  it('offers screenshots to models that can see, unless the user says otherwise', () => {
    expect(modelSees({ id: 'anthropic', model: 'claude-sonnet-5-5' })).toBe(true);
    expect(modelSees({ id: 'google', model: 'gemini-2.5-flash' })).toBe(true);
    expect(modelSees({ id: 'openai', model: 'gpt-3.5-turbo' })).toBe(false);
    expect(modelSees({ id: 'openai-compatible', model: 'meta/llama-4-maverick-17b' })).toBe(true);
    expect(modelSees({ id: 'openai-compatible', model: 'qwen2.5-vl-7b' })).toBe(true);
    expect(modelSees({ id: 'openai-compatible', model: 'llama3.1:8b' })).toBe(false);
    const text = { id: 'openai-compatible' as const, model: 'llama3.1:8b' };
    expect(screenshotsOn('auto', text)).toBe(false);
    expect(screenshotsOn('on', text)).toBe(true);
    expect(screenshotsOn('off', { id: 'anthropic', model: 'claude-opus-5-5' })).toBe(false);
  });
});
