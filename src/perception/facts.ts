/**
 * What an action would do, as far as the page's own markup can tell: which
 * form it would submit and where to, which link it would follow, and what kind
 * of field it would type into. The panel's safety policy decides from these
 * facts whether to ask the user first. They are read from the DOM, not from
 * anything the model says.
 */
import { accessibleName, nameHint } from './accname';
import { describeElement, editableIn, keyEffect } from './act';
import { secretKind } from './collect';
import { deepActiveElement } from './dom';
import { elementAt } from './gestures';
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

/** Words of a check that the visitor is a person. */
const HUMAN_CHECK_WORDS =
  /\b(i[’']?m not a robot|i am not a robot|i[’']?m (?:a )?human|verify (?:that )?you(?:[’']re| are) (?:a )?human|are you (?:a )?(?:human|robot)|confirm you(?:[’']re| are) (?:a )?human|press (?:and|&) hold|human verification|captcha)\b/i;
/** The markup the common CAPTCHA services put on a page. */
const HUMAN_CHECK_MARKUP =
  '.g-recaptcha, .h-captcha, .cf-turnstile, #px-captcha, .px-captcha, .geetest_holder, [data-sitekey]';
/** Class names and IDs that say a box holds a CAPTCHA. */
const HUMAN_CHECK_NAMES = /captcha|turnstile|challenge-(?:form|widget|box)/i;
/** How far up from an element a CAPTCHA's box can be: a wrapper round a whole form doesn't count. */
const HUMAN_CHECK_DEPTH = 3;
/** The CAPTCHA services' own frames. */
const HUMAN_CHECK_HOSTS =
  /(^|\.)(recaptcha\.net|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|geetest\.com|perimeterx\.net|px-cloud\.net)$/;

/**
 * Whether `element` is part of a check that the visitor is a person: a
 * CAPTCHA's own frame, its markup, or a control that says so. Tabnaut leaves
 * those to the user (ADR 0031): passing them is the user's call, not the agent's.
 */
export function isHumanCheck(element: Element): boolean {
  const location = element.ownerDocument.location;
  try {
    const host = location.hostname;
    if (HUMAN_CHECK_HOSTS.test(host)) return true;
    if (/(^|\.)google\.com$/.test(host) && location.pathname.startsWith('/recaptcha')) return true;
  } catch {
    // An opaque or unreadable location: go by the markup.
  }
  let node: Element | null = element;
  for (let depth = 0; node && depth <= HUMAN_CHECK_DEPTH; depth++, node = node.parentElement) {
    if (/^(body|html|form|main)$/.test(node.localName)) break;
    if (node.matches(HUMAN_CHECK_MARKUP)) return true;
    if (HUMAN_CHECK_NAMES.test(`${node.id} ${node.getAttribute('class') ?? ''}`)) return true;
  }
  const label =
    element.localName === 'input' ? ((element as HTMLInputElement).labels?.[0] ?? null) : null;
  const words = [nameFor(element), label?.textContent ?? '', element.getAttribute('title') ?? ''];
  return words.some((text) => HUMAN_CHECK_WORDS.test(text));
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
    if (isHumanCheck(element)) facts.humanCheck = true;
  }

  switch (action.type) {
    case 'click':
      // A right click opens a menu; it doesn't press the element.
      if (element && action.button !== 'right') activationFacts(facts, element);
      break;
    case 'drag': {
      const target =
        action.to !== undefined
          ? registry.resolve(action.to)
          : action.toPoint
            ? elementAt(doc, action.toPoint)
            : null;
      if (action.to !== undefined && !target) return null;
      if (target && target !== 'frame') {
        facts.drop = nameFor(target) || describeElement(target);
        if (isHumanCheck(target)) facts.humanCheck = true;
      } else {
        facts.drop = '';
      }
      break;
    }
    case 'type': {
      // With no ID, typing goes to whatever has focus.
      const focused = element ? null : deepActiveElement(doc);
      if (focused && focused !== doc.body) {
        facts.target = describeElement(focused);
        facts.name = nameFor(focused);
        if (isHumanCheck(focused)) facts.humanCheck = true;
      }
      const into = element ?? focused;
      const field = into ? editableIn(into) : null;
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
        if (isHumanCheck(target)) facts.humanCheck = true;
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
    case 'hover':
    case 'upload':
      break;
  }
  return facts;
}
