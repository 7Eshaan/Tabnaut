/**
 * Short labels for the step log, such as `Click button "Sign in"`, made from
 * a tool call and the page line its ID points to.
 */
const VERBS: Record<string, string> = {
  click: 'Click',
  type: 'Type into',
  select: 'Choose in',
  scroll: 'Scroll',
  press_key: 'Press',
  hover: 'Hover over',
  drag: 'Drag',
  upload: 'Upload a file',
};

/** "Click", "Double-click", "Right-click" or "Middle-click". */
function clickVerb(input: Record<string, unknown>): string {
  if (input.button === 'right') return 'Right-click';
  if (input.button === 'middle') return 'Middle-click';
  return input.double ? 'Double-click' : 'Click';
}

/** ` at (80, 100)`, for a click on a point of a screenshot. */
function atPoint(input: Record<string, unknown>): string {
  const at = input.at as { x?: unknown; y?: unknown } | undefined;
  return at && typeof at.x === 'number' && typeof at.y === 'number'
    ? ` at (${Math.round(at.x)}, ${Math.round(at.y)})`
    : '';
}

/** `[12] button "Sign in" disabled` → `button "Sign in"`. */
export function targetFromLine(line: string | undefined): string | undefined {
  if (!line) return undefined;
  const match = /\[\d+\]\s+(\S+)(?:\s+("(?:[^"\\]|\\.)*"))?/.exec(line);
  if (!match) return undefined;
  const name = match[2] ? ` ${truncate(match[2], 48)}` : '';
  return `${match[1]}${name}`;
}

/** `[12] button "Sign in" disabled` → `button "Sign in"`, the name in full (for saved workflows). */
export function fullTarget(line: string | undefined): string | undefined {
  if (!line) return undefined;
  const match = /\[\d+\]\s+(\S+)(?:\s+("(?:[^"\\]|\\.)*"))?/.exec(line);
  if (!match) return undefined;
  return match[2] ? `${match[1]} ${match[2]}` : match[1];
}

function truncate(quoted: string, max: number): string {
  return quoted.length <= max ? quoted : `${quoted.slice(0, max - 2)}…"`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function describeStep(
  tool: string,
  input: Record<string, unknown>,
  lineFor: (id: number) => string | undefined,
): string {
  const id = typeof input.id === 'number' ? input.id : undefined;
  const target = id === undefined ? undefined : (targetFromLine(lineFor(id)) ?? `[${id}]`);
  switch (tool) {
    case 'read_page':
      return input.mode === 'text' ? 'Read the page text' : 'Read the page';
    case 'extract':
      return `Look for "${String(input.query ?? '')}"`;
    case 'click':
      return `${clickVerb(input)} ${target ?? 'element'}${atPoint(input)}`;
    case 'click_at':
      return `${clickVerb(input)} at (${Math.round(Number(input.x ?? 0))}, ${Math.round(Number(input.y ?? 0))})`;
    case 'hover':
      return `Hover over ${target ?? 'element'}`;
    case 'drag': {
      // The tool names the drop target `to_id`; the action, `to`.
      const to = typeof input.to_id === 'number' ? input.to_id : input.to;
      const onto =
        typeof to === 'number'
          ? (targetFromLine(lineFor(to)) ?? `[${to}]`)
          : atPoint({ at: input.toPoint }).replace(' at ', '') || 'a point';
      return `Drag ${target ?? 'element'} to ${onto}`;
    }
    case 'upload':
    case 'upload_file':
      return `Upload a file to ${target ?? 'element'}`;
    case 'screenshot':
      return 'Take a screenshot';
    case 'answer_dialog':
      return input.accept ? 'Press OK on the page’s dialog' : 'Press Cancel on the page’s dialog';
    case 'type': {
      const text = String(input.text ?? '');
      const shown = text.length > 30 ? `${text.slice(0, 29)}…` : text;
      return `Type "${shown}" into ${target ?? 'the focused field'}`;
    }
    case 'select':
      return `Choose "${String(input.option ?? '')}" in ${target ?? 'dropdown'}`;
    case 'scroll':
      return target && !input.direction
        ? `Scroll to ${target}`
        : `Scroll ${String(input.direction ?? 'down')}${target ? ` in ${target}` : ''}`;
    case 'press_key':
      return `Press ${String(input.key ?? '')}${target ? ` on ${target}` : ''}`;
    case 'navigate':
      return `Open ${hostOf(String(input.url ?? ''))}`;
    case 'back':
      return 'Go back';
    case 'wait_for':
      return input.text
        ? `Wait for "${String(input.text)}"${input.gone ? ' to go away' : ''}`
        : `Wait ${Number(input.seconds ?? 1)}s`;
    case 'ask_user':
      return 'Ask you';
    case 'note': {
      const text = String(input.text ?? '').replace(/\s+/g, ' ');
      return `Note: ${text.length > 120 ? `${text.slice(0, 119)}…` : text}`;
    }
    case 'list_tabs':
      return 'List the task’s tabs';
    case 'open_tab':
      return `Open ${hostOf(String(input.url ?? ''))} in a new tab`;
    case 'switch_tab':
      return `Switch to tab ${Number(input.tab ?? 0)}`;
    case 'close_tab':
      return `Close tab ${Number(input.tab ?? 0)}`;
    case 'use_site_tool':
      return `Use the site tool "${String(input.name ?? '')}"`;
    case 'propose_plan':
      return 'Write a plan';
    case 'plan_progress':
      return `Mark plan step ${Number(input.step ?? 0)} ${input.status === 'skipped' ? 'skipped' : 'done'}`;
    case 'done':
      return 'Finish';
    default:
      return VERBS[tool] ?? tool;
  }
}
