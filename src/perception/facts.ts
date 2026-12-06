/**
 * What an action would do, as far as the page's own markup can tell: which
 * form it would submit and where to, which link it would follow, and what kind
 * of field it would type into. The panel's safety policy decides from these
 * facts whether to ask the user first. They are read from the DOM, not from
 * anything the model says.
 */
import { accessibleName, nameHint } from './accname';
import { describe as describeElement, editableIn, keyEffect } from './act';
import { secretKind } from './collect';
import { deepActiveElement } from './dom';
import { parseKeyChord } from './keys';
import type { ElementRegistry } from './registry';
import { classify } from './roles';
import type { ActionFacts, FieldFacts, FormFacts, PageAction } from './types';

/** The longest field value the facts carry, for the data checks. */
const MAX_AFTER = 20_000;

/** Inputs whose value a form sends but that aren't something the user typed. */
const NOT_TYPED = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'file']);
/** autocomplete tokens and input types that mark personal details. */
const PERSONAL =
  /\b(name|given-name|family-name|email|tel|street-address|address-line\d|address-level\d|postal-code|country|country-name|bday|bday-day|bday-month|bday-year|sex|organization|username)\b/;

function originOf(doc: Document): string {
  try {
    return doc.location.origin;
  } catch {
    return '';
  }
}

export function fieldFacts(field: Element): FieldFacts {
  const facts: FieldFacts = { secret: secretKind(field) };
  const autocomplete = field.getAttribute('autocomplete') ?? '';
  const type = field.localName === 'input' ? (field as HTMLInputElement).type : '';
  const personal =
    PERSONAL.exec(autocomplete)?.[1] ?? (type === 'email' || type === 'tel' ? type : '');
  if (personal) facts.personal = personal;
  return facts;
}

/**
 * The element's name as the snapshot shows it to the model (its accessible
 * name), or a hint from its markup when it has none. The policy reads risk
 * from this, so it judges the control the model chose, not a cruder label.
 */
function nameFor(element: Element): string {
  const kind = classify(element, false);
  // Anything clickable takes its name from its content, as buttons do.
  const role = kind.type === 'control' ? kind.role : 'button';
  return accessibleName(element, role) || nameHint(element);
}

/**
 * What `field` will hold after `text` goes in. Typing replaces the text or adds
 * to the end, as `typeInto` does; a key press types at the caret if the field
 * has focus.
 */
function textAfter(field: Element, text: string, clear: boolean, atCaret = false): string {
  let after: string;
  if (field.localName === 'input' || field.localName === 'textarea') {
    const input = field as HTMLInputElement | HTMLTextAreaElement;
    const value = input.value;
    after = clear ? text : value + text;
    if (atCaret && !clear && deepActiveElement(field.ownerDocument) === field) {
      try {
        const start = input.selectionStart;
        const end = input.selectionEnd;
        if (start !== null && end !== null) after = value.slice(0, start) + text + value.slice(end);
      } catch {
        // Some input types (email, number) have no selection API.
      }
    }
  } else {
    after = clear ? text : (field.textContent ?? '') + text;
  }
  return after.slice(0, MAX_AFTER);
}

function isSearchForm(form: HTMLFormElement): boolean {
  return (
    form.getAttribute('role') === 'search' ||
    form.closest('[role="search"], search') !== null ||
    form.querySelector('input[type="search"], [role="searchbox"]') !== null
  );
}

/** What submitting `form` would send, and where. */
export function formFacts(form: HTMLFormElement, submitter?: Element | null): FormFacts {
  // The submitter can override the form's action and method.
  const button = submitter as HTMLButtonElement | null | undefined;
  const action = (button?.hasAttribute?.('formaction') && button.formAction) || form.action;
  const method = (button?.hasAttribute?.('formmethod') && button.formMethod) || form.method;
  const fields: string[] = [];
  let password = false;
  for (const element of Array.from(form.elements)) {
    const tag = element.localName;
    if (tag === 'input') {
      const input = element as HTMLInputElement;
      if (NOT_TYPED.has(input.type)) continue;
      if ((input.type === 'checkbox' || input.type === 'radio') && !input.checked) continue;
      if (!input.value) continue;
      if (input.type === 'password') password = true;
    } else if (tag === 'textarea' || tag === 'select') {
      if (!(element as HTMLTextAreaElement).value) continue;
    } else {
      continue;
    }
    const name = accessibleName(element, 'textbox') || element.getAttribute('name') || tag;
    if (!fields.includes(name)) fields.push(name);
  }
  return {
    action: String(action),
    method: String(method || 'get').toLowerCase(),
    search: isSearchForm(form),
    fields,
    password,
  };
}

/** The form a click on `element` would submit, if any. */
function submittedBy(element: Element): { form: HTMLFormElement; submitter: Element } | null {
  const control = element.closest('button, input');
  if (!control) return null;
  if (control.localName === 'button') {
    const button = control as HTMLButtonElement;
    return button.type === 'submit' && button.form
      ? { form: button.form, submitter: button }
      : null;
  }
  const input = control as HTMLInputElement;
  return (input.type === 'submit' || input.type === 'image') && input.form
    ? { form: input.form, submitter: input }
    : null;
}

function linkFacts(element: Element): ActionFacts['link'] {
  const anchor = element.closest('a[href], area[href]') as HTMLAnchorElement | null;
  if (!anchor) return undefined;
  return { href: anchor.href, download: anchor.hasAttribute('download') };
}

/**
 * A native checkbox or radio button in a form: clicking it only sets a value,
 * which the form sends later (and sending is checked on its own).
 */
function setsFormValue(element: Element): boolean {
  if (element.localName !== 'input') return false;
  const input = element as HTMLInputElement;
  return (input.type === 'checkbox' || input.type === 'radio') && input.form !== null;
}

/** Facts about a click (or a key press that acts like one) on `element`. */
function activationFacts(facts: ActionFacts, element: Element): void {
  if (setsFormValue(element)) facts.formValue = true;
  const submit = submittedBy(element);
  if (submit) facts.submit = formFacts(submit.form, submit.submitter);
  const link = linkFacts(element);
  if (link) facts.link = link;
}

export interface FactsDeps {
  doc: Document;
  registry: ElementRegistry;
}

/** Facts about `action`, or null when its element is gone. */
export function actionFacts({ doc, registry }: FactsDeps, action: PageAction): ActionFacts | null {
  const element = action.id === undefined ? null : (registry.resolve(action.id) ?? null);
  if (action.id !== undefined && !element) return null;
  const facts: ActionFacts = { origin: originOf(element?.ownerDocument ?? doc) };
  if (element) {
    facts.target = describeElement(element);
    facts.name = nameFor(element);
  }

  switch (action.type) {
    case 'click':
      if (element) activationFacts(facts, element);
      break;
    case 'type': {
      const field = element ? editableIn(element) : null;
      if (field) {
        facts.field = fieldFacts(field);
        if (!facts.field.secret) {
          facts.field.after = textAfter(field, action.text, action.clear ?? true);
        }
      }
      break;
    }
    case 'press_key': {
      // The same decision pressKey() makes, whatever the modifier keys.
      const chord = parseKeyChord(action.key);
      const target = element ?? deepActiveElement(doc);
      if (!chord || !target) break;
      if (!element) {
        facts.target = describeElement(target);
        facts.name = nameFor(target);
      }
      if (editableIn(target) === target) facts.field = fieldFacts(target);
      const effect = keyEffect(target, chord);
      if (effect) facts.pressed = effect;
      if (effect === 'click') activationFacts(facts, target);
      else if (effect === 'submit') {
        const form = (target as HTMLInputElement).form;
        if (form) facts.submit = formFacts(form, null);
      } else if (effect === 'text' && facts.field && !facts.field.secret && chord.key.text) {
        facts.field.after = textAfter(target, chord.key.text, false, true);
      }
      break;
    }
    case 'select':
    case 'scroll':
      break;
  }
  return facts;
}
