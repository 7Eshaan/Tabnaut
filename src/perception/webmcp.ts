/**
 * Reads forms a page declares as WebMCP tools (`<form toolname>`), in the
 * content script's isolated world, so the page can't change what Tabnaut
 * sees by replacing DOM functions. Fields get the same temporary IDs as in
 * snapshots, so filling a form goes through the normal checked actions.
 */
import type { RawFormParam, RawToolForm } from '@/webmcp/site-tools';
import { secretKind } from './collect';
import type { ElementRegistry } from './registry';

/** How to fill one parameter: type into a field, choose an option, or click a box. */
export type FormControl =
  | { kind: 'text'; id: number }
  | { kind: 'select'; id: number; values: string[] }
  | { kind: 'checkbox'; id: number; checked: boolean }
  | { kind: 'radio'; choices: Array<{ value: string; label: string; id: number }> };

export interface ToolForm extends RawToolForm {
  controls: Record<string, FormControl>;
  /** The form's submit button, if it has one. */
  submitId: number | null;
  /** The last text field, to submit with Enter when there's no button. */
  lastTextId: number | null;
}

const SKIP = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'file']);
const MAX_FORMS = 20;

function squash(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function visible(element: Element): boolean {
  const check = (element as HTMLElement).checkVisibility;
  if (typeof check === 'function') {
    return check.call(element, { checkOpacity: true, checkVisibilityCSS: true });
  }
  return (element as HTMLElement).getClientRects().length > 0;
}

function labelOf(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): string {
  const label = element.labels?.[0];
  if (label) return squash(label.textContent);
  return squash(element.getAttribute('aria-label') ?? element.getAttribute('placeholder'));
}

function typeOf(input: HTMLInputElement): string {
  if (input.type === 'number' || input.type === 'range') return 'number';
  if (input.type === 'checkbox') return 'boolean';
  return 'string';
}

export function toolForms(doc: Document, registry: ElementRegistry): ToolForm[] {
  const forms: ToolForm[] = [];
  for (const form of Array.from(doc.querySelectorAll<HTMLFormElement>('form[toolname]'))) {
    if (forms.length >= MAX_FORMS) break;
    if (!visible(form)) continue;
    const params: RawFormParam[] = [];
    const controls: Record<string, FormControl> = {};
    let lastTextId: number | null = null;
    for (const element of Array.from(form.elements)) {
      if (
        !(
          element instanceof HTMLInputElement ||
          element instanceof HTMLSelectElement ||
          element instanceof HTMLTextAreaElement
        )
      ) {
        continue;
      }
      const name = element.name;
      if (!name || element.disabled || !visible(element)) continue;
      if (element instanceof HTMLInputElement && SKIP.has(element.type)) continue;
      const description = squash(element.getAttribute('toolparamdescription')) || labelOf(element);
      const secret = secretKind(element) !== null;
      if (element instanceof HTMLInputElement && element.type === 'radio') {
        const existing = controls[name];
        const choice = {
          value: element.value,
          label: labelOf(element) || element.value,
          id: registry.idFor(element),
        };
        if (existing?.kind === 'radio') {
          existing.choices.push(choice);
          const param = params.find((entry) => entry.name === name);
          param?.options?.push(choice.label);
          if (param && element.required) param.required = true;
        } else if (!existing) {
          controls[name] = { kind: 'radio', choices: [choice] };
          const group = element.closest('fieldset')?.querySelector('legend');
          params.push({
            name,
            type: 'string',
            description:
              squash(element.getAttribute('toolparamdescription')) || squash(group?.textContent),
            required: element.required,
            secret: false,
            options: [choice.label],
          });
        }
        continue;
      }
      if (controls[name]) continue;
      const id = registry.idFor(element);
      if (element instanceof HTMLSelectElement) {
        const options = Array.from(element.options).filter((option) => !option.disabled);
        controls[name] = { kind: 'select', id, values: options.map((option) => option.value) };
        params.push({
          name,
          type: 'string',
          description,
          required: element.required,
          secret,
          options: options.map((option) => squash(option.text) || option.value),
        });
      } else if (element instanceof HTMLInputElement && element.type === 'checkbox') {
        controls[name] = { kind: 'checkbox', id, checked: element.checked };
        params.push({ name, type: 'boolean', description, required: false, secret });
      } else {
        controls[name] = { kind: 'text', id };
        lastTextId = id;
        params.push({
          name,
          type: element instanceof HTMLInputElement ? typeOf(element) : 'string',
          description,
          required: element.required,
          secret,
        });
      }
    }
    const submit = form.querySelector<HTMLElement>(
      'button[type="submit"], button:not([type]), input[type="submit"], input[type="image"]',
    );
    forms.push({
      name: form.getAttribute('toolname') ?? '',
      description: squash(form.getAttribute('tooldescription')),
      autoSubmit: form.hasAttribute('toolautosubmit'),
      params,
      controls,
      submitId: submit ? registry.idFor(submit) : null,
      lastTextId,
    });
  }
  return forms;
}
