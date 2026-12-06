/**
 * Key names the model may use with `press_key`, and what browsers need to
 * describe them: `key`, `code` and the legacy `keyCode` many sites still read.
 * Shared by the in-page key events and Chrome's real input (full control).
 */
export interface KeyInfo {
  key: string;
  code: string;
  keyCode: number;
  /** Text the key types, if any (Enter types "\r" in Chrome's input pipeline). */
  text?: string;
}

export interface KeyChord {
  key: KeyInfo;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

const NAMED: Record<string, Omit<KeyInfo, 'key'>> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

const ALIASES: Record<string, string> = {
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  escape: 'Escape',
  esc: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  space: ' ',
  spacebar: ' ',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
};

const MODIFIERS: Record<string, 'ctrl' | 'shift' | 'alt' | 'meta'> = {
  control: 'ctrl',
  ctrl: 'ctrl',
  shift: 'shift',
  alt: 'alt',
  option: 'alt',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
};

function keyInfo(name: string): KeyInfo | null {
  const canonical = ALIASES[name.toLowerCase()] ?? name;
  const named = NAMED[canonical];
  if (named) return { key: canonical, ...named };
  if ([...canonical].length !== 1) return null;
  const char = canonical;
  const upper = char.toUpperCase();
  if (/^[a-z]$/i.test(char)) {
    return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: char };
  }
  if (/^\d$/.test(char))
    return { key: char, code: `Digit${char}`, keyCode: 48 + Number(char), text: char };
  return { key: char, code: '', keyCode: 0, text: char };
}

/** Parses "Enter", "Shift+Tab" or "Control+a". Returns null for unknown keys. */
export function parseKeyChord(input: string): KeyChord | null {
  const parts = input
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  // "Control++" means the plus key.
  if (input.endsWith('++')) parts.push('+');
  const chord: KeyChord = {
    key: { key: '', code: '', keyCode: 0 },
    ctrl: false,
    shift: false,
    alt: false,
    meta: false,
  };
  const keyName = parts.pop();
  for (const part of parts) {
    const modifier = MODIFIERS[part.toLowerCase()];
    if (!modifier) return null;
    chord[modifier] = true;
  }
  const info = keyName === undefined ? null : keyInfo(keyName);
  if (!info) return null;
  // Modified chords (other than Shift) don't type text.
  if (chord.ctrl || chord.alt || chord.meta) delete info.text;
  chord.key = info;
  return chord;
}

export function chordLabel(chord: KeyChord): string {
  const mods = [
    chord.ctrl && 'Control',
    chord.alt && 'Alt',
    chord.shift && 'Shift',
    chord.meta && 'Meta',
  ].filter(Boolean);
  const key = chord.key.key === ' ' ? 'Space' : chord.key.key;
  return [...mods, key].join('+');
}
