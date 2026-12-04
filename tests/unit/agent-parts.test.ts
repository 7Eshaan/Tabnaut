import { describe, expect, it } from 'vitest';
import { matchingLines } from '@/agent/browser-host';
import { RunControl } from '@/agent/control';
import { describeStep, targetFromLine } from '@/agent/describe';
import { LoopGuard, REPEAT_STOP, REPEAT_WARN, UNCHANGED_STOP, UNCHANGED_WARN } from '@/agent/guard';
import { chordLabel, parseKeyChord } from '@/perception/keys';

describe('parseKeyChord', () => {
  it('understands names, aliases and modifiers', () => {
    expect(parseKeyChord('Enter')?.key).toMatchObject({ key: 'Enter', keyCode: 13, text: '\r' });
    expect(parseKeyChord('esc')?.key.key).toBe('Escape');
    const chord = parseKeyChord('Shift+Tab');
    expect(chord).toMatchObject({ shift: true, ctrl: false, key: { key: 'Tab', keyCode: 9 } });
    const selectAll = parseKeyChord('Control+a');
    expect(selectAll).toMatchObject({ ctrl: true, key: { key: 'a', code: 'KeyA', keyCode: 65 } });
    // Shortcuts don't type their letter.
    expect(selectAll?.key.text).toBeUndefined();
    expect(parseKeyChord('Space')?.key).toMatchObject({ key: ' ', text: ' ' });
  });

  it('rejects unknown keys and modifiers', () => {
    expect(parseKeyChord('Banana')).toBeNull();
    expect(parseKeyChord('Hyper+a')).toBeNull();
    expect(parseKeyChord('')).toBeNull();
  });

  it('labels chords for messages', () => {
    const chord = parseKeyChord('ctrl+shift+ArrowDown');
    expect(chord && chordLabel(chord)).toBe('Control+Shift+ArrowDown');
  });
});

describe('LoopGuard', () => {
  it('warns, then stops, on repeats of the same step on the same page', () => {
    const guard = new LoopGuard();
    const verdicts = Array.from({ length: REPEAT_STOP }, () =>
      guard.record('click', { id: 1 }, 'u', true),
    );
    expect(verdicts[REPEAT_WARN - 2]).toBe('ok');
    expect(verdicts[REPEAT_WARN - 1]).toBe('warn');
    expect(verdicts.at(-1)).toBe('stop');
  });

  it('counts different actions that change nothing', () => {
    const guard = new LoopGuard();
    let verdict = 'ok';
    for (let i = 0; i < UNCHANGED_WARN; i++) verdict = guard.record('click', { id: i }, 'u', false);
    expect(verdict).toBe('warn');
    for (let i = UNCHANGED_WARN; i < UNCHANGED_STOP; i++) {
      verdict = guard.record('click', { id: i }, 'u', false);
    }
    expect(verdict).toBe('stop');
  });

  it('forgets after progress, a new page, or the user taking over', () => {
    const guard = new LoopGuard();
    guard.record('click', { id: 1 }, 'a', false);
    guard.record('click', { id: 1 }, 'a', false);
    expect(guard.record('click', { id: 1 }, 'b', true)).toBe('ok');
    guard.reset();
    expect(guard.record('click', { id: 1 }, 'a', false)).toBe('ok');
  });
});

describe('describeStep', () => {
  const lines = new Map([
    [7, '[7] button "Sign in" disabled'],
    [9, '- [9] textbox "Email" value="x"'],
  ]);
  const lineFor = (id: number) => lines.get(id);

  it('names the element from the latest page', () => {
    expect(describeStep('click', { id: 7 }, lineFor)).toBe('Click button "Sign in"');
    expect(describeStep('type', { id: 9, text: 'a@b.c' }, lineFor)).toBe(
      'Type "a@b.c" into textbox "Email"',
    );
    expect(describeStep('click', { id: 3 }, lineFor)).toBe('Click [3]');
  });

  it('describes the other tools', () => {
    expect(describeStep('navigate', { url: 'https://example.com/a' }, lineFor)).toBe(
      'Open example.com',
    );
    expect(describeStep('press_key', { key: 'Enter' }, lineFor)).toBe('Press Enter');
    expect(describeStep('wait_for', { text: 'Saved' }, lineFor)).toBe('Wait for "Saved"');
    expect(describeStep('scroll', { direction: 'down' }, lineFor)).toBe('Scroll down');
  });

  it('parses snapshot lines', () => {
    expect(targetFromLine('[12] link "Home" → /')).toBe('link "Home"');
    expect(targetFromLine('[3] checkbox')).toBe('checkbox');
    expect(targetFromLine('plain text')).toBeUndefined();
  });
});

describe('matchingLines', () => {
  const page = [
    'Page: Shop',
    '# Fruit',
    '[1] button "Add apple"',
    'Apples are crisp',
    '## Vegetables',
    '[2] button "Add carrot"',
  ].join('\n');

  it('returns matching lines with their headings', () => {
    expect(matchingLines(page, 'add carrot')).toEqual({
      lines: ['## Vegetables', '[2] button "Add carrot"'],
      total: 1,
    });
    expect(matchingLines(page, 'apple').lines).toEqual([
      '# Fruit',
      '[1] button "Add apple"',
      'Apples are crisp',
    ]);
  });

  it('brings the rest of a list item along with a match in it', () => {
    const list = [
      '- [5] link "Classic tent 1200"',
      '  $10.00 · In stock',
      '  [6] button "Add to cart"',
      '- [7] link "Eco tent 1201"',
      '  [8] button "Add to cart"',
    ].join('\n');
    expect(matchingLines(list, 'classic tent 1200')).toEqual({
      lines: ['- [5] link "Classic tent 1200"', '$10.00 · In stock', '[6] button "Add to cart"'],
      total: 1,
    });
    // A match on a later line of the item still shows the item from its start, once.
    expect(matchingLines(list, 'in stock').lines).toEqual([
      '- [5] link "Classic tent 1200"',
      '$10.00 · In stock',
      '[6] button "Add to cart"',
    ]);
  });

  it('matches all words in any order', () => {
    expect(matchingLines(page, 'carrot add').total).toBe(1);
    expect(matchingLines(page, 'banana').total).toBe(0);
  });
});

describe('RunControl', () => {
  it('pauses, resumes and reports a take-over once', async () => {
    const control = new RunControl();
    control.takeOver();
    let passed = false;
    const gate = control.gate().then(() => {
      passed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(passed).toBe(false);
    control.resume();
    await gate;
    expect(passed).toBe(true);
    expect(control.consumeTakeOver()).toBe(true);
    expect(control.consumeTakeOver()).toBe(false);
  });

  it('rejects waits once stopped', async () => {
    const control = new RunControl();
    const sleeping = control.sleep(10_000);
    control.stop();
    await expect(sleeping).rejects.toMatchObject({ name: 'AbortError' });
    await expect(control.gate()).rejects.toMatchObject({ name: 'AbortError' });
    expect(control.signal.aborted).toBe(true);
  });
});
