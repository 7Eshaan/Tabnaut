/**
 * Decides what an element is to the agent: something to act on (a control),
 * a structural group, a heading, a frame, or nothing in particular.
 * Roles follow WAI-ARIA names so models recognise them.
 */

export type Kind =
  | { type: 'control'; role: string }
  | { type: 'group'; role: string }
  | { type: 'heading'; level: number }
  | { type: 'frame' }
  | { type: 'generic' };

const CONTROL_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'combobox',
  'textbox',
  'searchbox',
  'slider',
  'spinbutton',
  'treeitem',
]);

const GROUP_ROLES = new Set([
  'navigation',
  'main',
  'banner',
  'contentinfo',
  'complementary',
  'form',
  'search',
  'region',
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'group',
  'list',
  'listitem',
  'table',
  'grid',
  'treegrid',
  'row',
  'cell',
  'gridcell',
  'columnheader',
  'rowheader',
  'tablist',
  'tabpanel',
  'menu',
  'menubar',
  'listbox',
  'radiogroup',
  'toolbar',
  'tree',
  'article',
]);

/** Shorter names for a few landmark roles, to save tokens. */
const GROUP_ALIASES: Record<string, string> = {
  banner: 'header',
  contentinfo: 'footer',
  complementary: 'aside',
  gridcell: 'cell',
  columnheader: 'cell',
  rowheader: 'cell',
  grid: 'table',
  treegrid: 'table',
};

const INPUT_ROLES: Record<string, string> = {
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  file: 'button',
  color: 'button',
};

/** Input types worth mentioning, because they change how the agent fills them. */
export const NOTABLE_INPUT_TYPES = new Set([
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
  'email',
  'tel',
  'url',
  'number',
  'password',
  'file',
  'color',
  'range',
]);

const IMPLICIT_GROUPS: Record<string, string> = {
  nav: 'navigation',
  main: 'main',
  form: 'form',
  search: 'search',
  dialog: 'dialog',
  fieldset: 'group',
  ul: 'list',
  ol: 'list',
  menu: 'list',
  li: 'listitem',
  table: 'table',
  tr: 'row',
  td: 'cell',
  th: 'cell',
  article: 'article',
  aside: 'complementary',
};

function explicitRole(element: Element): string | null {
  const value = element.getAttribute('role');
  if (!value) return null;
  return value.trim().split(/\s+/)[0]?.toLowerCase() ?? null;
}

/** Whether a section, header or footer counts as a landmark. */
function landmarkFor(element: Element): string | null {
  const name = element.localName;
  if (name === 'section') {
    return element.hasAttribute('aria-label') || element.hasAttribute('aria-labelledby')
      ? 'region'
      : null;
  }
  if (name === 'header' || name === 'footer') {
    // Only page-level headers and footers are landmarks.
    const scoped = element.parentElement?.closest('article, aside, main, nav, section');
    if (scoped) return null;
    return name === 'header' ? 'banner' : 'contentinfo';
  }
  return null;
}

/**
 * Classifies an element. `pointerHint` is true when its cursor is a pointer
 * that it did not inherit, a common sign of a custom clickable element.
 */
export function classify(element: Element, pointerHint: boolean): Kind {
  const tag = element.localName;
  const role = explicitRole(element);

  if (tag === 'iframe' || tag === 'frame') return { type: 'frame' };

  if (role === 'presentation' || role === 'none') {
    // Focusable elements ignore presentational roles.
    return isNativeControl(element) ? nativeControl(element) : { type: 'generic' };
  }

  if (role === 'heading') {
    const level = Number(element.getAttribute('aria-level')) || 2;
    return { type: 'heading', level };
  }
  if (role && CONTROL_ROLES.has(role)) return { type: 'control', role };
  if (role && GROUP_ROLES.has(role)) {
    return { type: 'group', role: GROUP_ALIASES[role] ?? role };
  }

  if (/^h[1-6]$/.test(tag)) return { type: 'heading', level: Number(tag[1]) };
  if (isNativeControl(element)) return nativeControl(element);

  const implicit = IMPLICIT_GROUPS[tag] ?? landmarkFor(element);
  if (implicit) return { type: 'group', role: GROUP_ALIASES[implicit] ?? implicit };

  if ((element as HTMLElement).isContentEditable && !element.parentElement?.isContentEditable) {
    return { type: 'control', role: 'textbox' };
  }

  // Custom widgets: focusable or styled as clickable.
  if (tag === 'label' || tag === 'body' || tag === 'html') return { type: 'generic' };
  const tabIndex = element.getAttribute('tabindex');
  if (tabIndex !== null && Number(tabIndex) >= 0) return { type: 'control', role: 'clickable' };
  if (pointerHint || element.hasAttribute('onclick')) {
    return { type: 'control', role: 'clickable' };
  }
  return { type: 'generic' };
}

/** Elements that are (or claim to be) controls, ignoring cursor hints. */
export function isControlLike(element: Element): boolean {
  const role = explicitRole(element);
  return (role !== null && CONTROL_ROLES.has(role)) || isNativeControl(element);
}

export function isNativeControl(element: Element): boolean {
  switch (element.localName) {
    case 'a':
    case 'area':
      return element.hasAttribute('href');
    case 'button':
    case 'select':
    case 'textarea':
    case 'summary':
      return true;
    case 'input':
      return (element as HTMLInputElement).type !== 'hidden';
    default:
      return false;
  }
}

function nativeControl(element: Element): Kind {
  switch (element.localName) {
    case 'a':
    case 'area':
      return { type: 'control', role: 'link' };
    case 'button':
    case 'summary':
      return { type: 'control', role: 'button' };
    case 'textarea':
      return { type: 'control', role: 'textbox' };
    case 'select': {
      const select = element as HTMLSelectElement;
      return { type: 'control', role: select.multiple || select.size > 1 ? 'listbox' : 'combobox' };
    }
    case 'input': {
      const input = element as HTMLInputElement;
      if (input.list) return { type: 'control', role: 'combobox' };
      return { type: 'control', role: INPUT_ROLES[input.type] ?? 'textbox' };
    }
    default:
      return { type: 'generic' };
  }
}

/** Form fields whose own box may be hidden while a styled label stands in for them. */
export function isFormField(element: Element): boolean {
  const tag = element.localName;
  return tag === 'input' || tag === 'select' || tag === 'textarea';
}

/** Roles whose accessible name comes from their text content. */
export const NAME_FROM_CONTENT = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'treeitem',
  'clickable',
  'heading',
  'cell',
  'row',
  'listitem',
]);
