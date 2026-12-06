/**
 * Turns a page snapshot into the compact text the model reads, within a
 * token budget. What's on screen comes first; offscreen content fills the
 * rest of the budget, and gaps are marked so the model knows to scroll.
 *
 *   Page: Checkout
 *   URL: https://shop.example/checkout
 *   Viewport: 1280×800, scrolled to the top of 2400px
 *   form "Shipping":
 *     [3] textbox "Full name" value="Ada"
 *     [4] combobox "Country" value="India" options: India | USA | +40
 *     [5] checkbox "Save address" checked
 *     [6] button "Continue"
 */
import type { PageSnapshot } from './merge';
import { estimateTokens } from './tokens';
import type { ControlNode, SnapNode } from './types';

export const DEFAULT_SNAPSHOT_BUDGET = 6000;

export interface FormattedSnapshot {
  text: string;
  tokens: number;
  controls: { shown: number; total: number };
  texts: { shown: number; total: number };
}

/** Group and frame headers are shown only when something inside them is. */
const HEADER = -1;

interface Line {
  text: string;
  depth: number;
  /** Lower is more important; HEADER for headers. */
  rank: number;
  parent: number;
  cost: number;
  controls: number;
  texts: number;
}

interface Placement {
  inViewport: boolean;
  /** Top edge in viewport coordinates. */
  y: number;
  /** Text ranks just after controls and headings on screen. */
  isText?: boolean;
}

/**
 * On-screen content first, then content by its distance from the screen, so
 * whatever is cut is far away and the kept part stays in one piece.
 */
function rankOf({ inViewport, y, isText }: Placement, viewportHeight: number): number {
  if (inViewport) return isText ? 1 : 0;
  const distance = y < 0 ? -y : y - viewportHeight;
  return 2 + Math.max(0, distance);
}

export function formatSnapshot(
  page: PageSnapshot,
  budget = DEFAULT_SNAPSHOT_BUDGET,
): FormattedSnapshot {
  const lines: Line[] = [];
  const height = page.viewport.height;
  const add = (
    text: string,
    depth: number,
    parent: number,
    rank: number,
    counts: { controls?: number; texts?: number } = {},
  ) => {
    const indented = `${'  '.repeat(depth)}${text}`;
    lines.push({
      text: indented,
      depth,
      rank,
      parent,
      cost: estimateTokens(indented) + 1,
      controls: counts.controls ?? 0,
      texts: counts.texts ?? 0,
    });
    return lines.length - 1;
  };

  const walk = (nodes: readonly SnapNode[], depth: number, parent: number, bullet = false) => {
    let first = true;
    for (const node of nodes) {
      const prefix = bullet && first ? '- ' : bullet ? '  ' : '';
      first = false;
      switch (node.kind) {
        case 'control': {
          const rank = rankOf({ inViewport: node.inViewport, y: node.rect.y }, height);
          const index = add(prefix + controlLine(node), depth, parent, rank, { controls: 1 });
          if (node.children) walk(node.children, depth + 1, index);
          break;
        }
        case 'heading':
          add(
            `${prefix}${'#'.repeat(node.level)} ${node.text}`,
            depth,
            parent,
            rankOf({ inViewport: node.inViewport, y: node.y }, height),
            {
              texts: 1,
            },
          );
          break;
        case 'text':
          add(
            prefix + escapeText(node.text),
            depth,
            parent,
            rankOf({ inViewport: node.inViewport, y: node.y, isText: true }, height),
            {
              texts: 1,
            },
          );
          break;
        case 'frame': {
          const label = `iframe${node.name ? ` ${JSON.stringify(node.name)}` : ''} (${shortUrl(node.url)})`;
          if (node.children) {
            const index = add(`${prefix}${label}:`, depth, parent, HEADER);
            walk(node.children, depth + 1, index);
          } else {
            const rank = rankOf({ inViewport: false, y: node.rect.y, isText: true }, height);
            const why = node.outside ? "not read: not one of this task's sites" : 'not readable';
            add(`${prefix}${label}: ${why}`, depth, parent, rank);
          }
          break;
        }
        case 'group':
          walkGroup(node, depth, parent, prefix);
          break;
      }
    }
  };

  const walkGroup = (
    node: Extract<SnapNode, { kind: 'group' }>,
    depth: number,
    parent: number,
    prefix: string,
  ) => {
    if (node.role === 'row') {
      const row = inlineRow(node.children);
      if (row.text) {
        const rank = rankOf({ inViewport: row.onScreen, y: row.y }, height);
        add(prefix + row.text, depth, parent, rank, { controls: row.controls, texts: row.texts });
      }
      return;
    }
    if (node.role === 'listitem') {
      walk(node.children, depth, parent, true);
      return;
    }
    // Unnamed lists and cells add nothing but indentation.
    if ((node.role === 'list' || node.role === 'cell') && !node.name) {
      walk(node.children, depth, parent);
      return;
    }
    const name = node.name ? ` ${JSON.stringify(node.name)}` : '';
    const states = node.states?.length ? ` (${node.states.join(', ')})` : '';
    const index = add(`${prefix}${node.role}${name}${states}:`, depth, parent, HEADER);
    walk(node.children, depth + 1, index);
  };

  walk(page.nodes, 0, -1);

  const header = headerLines(page);
  const included = new Array<boolean>(lines.length).fill(false);

  // Pick lines by rank, then page order, paying for any headers they need.
  const order = lines
    .map((_, index) => index)
    .filter((index) => (lines[index] as Line).rank !== HEADER)
    .sort((a, b) => (lines[a] as Line).rank - (lines[b] as Line).rank || a - b);
  const chosen: number[] = [];
  let used = estimateTokens(header) + 40;
  for (const index of order) {
    const line = lines[index] as Line;
    let cost = line.cost;
    const headers: number[] = [];
    for (let p = line.parent; p >= 0 && !included[p]; p = (lines[p] as Line).parent) {
      headers.push(p);
      cost += (lines[p] as Line).cost;
    }
    if (used + cost > budget) continue;
    used += cost;
    included[index] = true;
    for (const p of headers) included[p] = true;
    chosen.push(index);
  }

  let result = render(page, header, lines, included);
  // Gap markers aren't priced above; drop the least important lines until it fits.
  while (estimateTokens(result.text) > budget && chosen.length > 0) {
    included[chosen.pop() as number] = false;
    result = render(page, header, lines, included);
  }
  return result;
}

function render(
  page: PageSnapshot,
  header: string,
  lines: readonly Line[],
  chosen: readonly boolean[],
): FormattedSnapshot {
  // Headers are shown exactly when something under them is.
  const shown = lines.map((line, index) => line.rank !== HEADER && (chosen[index] as boolean));
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!shown[index]) continue;
    for (
      let p = (lines[index] as Line).parent;
      p >= 0 && !shown[p];
      p = (lines[p] as Line).parent
    ) {
      shown[p] = true;
    }
  }

  const out: string[] = [header];
  let skipped = 0;
  let skippedDepth = 0;
  const flushSkipped = () => {
    if (skipped > 0) out.push(`${'  '.repeat(skippedDepth)}… ${skipped} more not shown`);
    skipped = 0;
  };
  const totals = { controls: 0, texts: 0, shownControls: 0, shownTexts: 0 };
  lines.forEach((line, index) => {
    totals.controls += line.controls;
    totals.texts += line.texts;
    if (shown[index]) {
      flushSkipped();
      out.push(line.text);
      totals.shownControls += line.controls;
      totals.shownTexts += line.texts;
    } else if (line.rank !== HEADER && (line.parent < 0 || shown[line.parent])) {
      if (skipped === 0) skippedDepth = line.depth;
      skipped++;
    }
  });
  flushSkipped();

  const hidden = totals.controls - totals.shownControls + (totals.texts - totals.shownTexts);
  if (hidden > 0 || page.truncated) {
    out.push(
      `[${hidden > 0 ? 'Some content away from the visible area was left out to save space. ' : ''}${
        page.truncated ? 'The page is very large and was only partly read. ' : ''
      }Scroll to see more, or read the page text.]`,
    );
  }
  if (lines.length === 0) out.push('(The page shows no readable content.)');

  const text = out.join('\n');
  return {
    text,
    tokens: estimateTokens(text),
    controls: { shown: totals.shownControls, total: totals.controls },
    texts: { shown: totals.shownTexts, total: totals.texts },
  };
}

function headerLines(page: PageSnapshot): string {
  const { viewport } = page;
  const lines = [`Page: ${page.title || '(untitled)'}`, `URL: ${page.url}`];
  const maxScroll = Math.max(0, viewport.scrollHeight - viewport.height);
  const position =
    maxScroll <= 0
      ? 'the whole page fits'
      : viewport.scrollY <= 0
        ? `scrolled to the top of ${viewport.scrollHeight}px`
        : viewport.scrollY >= maxScroll - 1
          ? `scrolled to the bottom of ${viewport.scrollHeight}px`
          : `scrolled to ${viewport.scrollY}px of ${viewport.scrollHeight}px`;
  lines.push(`Viewport: ${viewport.width}×${viewport.height}, ${position}`);
  if (page.modal) {
    lines.push(
      `A modal dialog is open (${JSON.stringify(page.modal)}); only its contents are shown.`,
    );
  }
  return lines.join('\n');
}

/** One control on one line: `[12] checkbox "Remember me" checked`. */
export function controlLine(node: ControlNode): string {
  let line = `[${node.id}] ${node.role}`;
  if (node.name) line += ` ${JSON.stringify(node.name)}`;
  if (node.states?.length) line += ` ${node.states.join(' ')}`;
  if (node.value) line += ` value=${JSON.stringify(node.value)}`;
  if (node.href) line += ` → ${node.href}`;
  if (node.options?.length) {
    line += ` options: ${node.options.join(' | ')}${node.moreOptions ? ` | +${node.moreOptions}` : ''}`;
  }
  return line;
}

function inlineRow(cells: readonly SnapNode[]) {
  let controls = 0;
  let texts = 0;
  let onScreen = false;
  let y = Number.POSITIVE_INFINITY;
  const render = (nodes: readonly SnapNode[]): string =>
    nodes
      .map((node) => {
        switch (node.kind) {
          case 'control':
            controls++;
            onScreen ||= node.inViewport;
            y = Math.min(y, node.rect.y);
            return (
              controlLine({ ...node, children: undefined }) +
              (node.children ? ` ${render(node.children)}` : '')
            );
          case 'text':
          case 'heading':
            texts++;
            onScreen ||= node.inViewport;
            y = Math.min(y, node.y);
            return node.text;
          case 'frame':
            return node.children ? render(node.children) : '';
          case 'group':
            return render(node.children);
          default:
            return '';
        }
      })
      .filter(Boolean)
      .join(' ');
  const parts = cells.map((cell) => render(cell.kind === 'group' ? cell.children : [cell]));
  const text = parts.some(Boolean) ? `| ${parts.join(' | ')} |` : '';
  return { text, controls, texts, onScreen, y: Number.isFinite(y) ? y : 0 };
}

/**
 * Page text that looks like snapshot syntax is escaped, so a page can't pass
 * off its text as a control line.
 */
function escapeText(text: string): string {
  return /^[[#|\-…]/.test(text) ? `\\${text}` : text;
}

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    const short = `${parsed.host}${path}`;
    return short.length > 50 ? `${short.slice(0, 49)}…` : short;
  } catch {
    return url.slice(0, 50);
  }
}
