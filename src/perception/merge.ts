/**
 * Joins the snapshots from a tab's frames into one page, with IDs that are
 * unique across frames and stable across snapshots. Runs in the panel.
 */
import type { FrameMatch, FrameNode, FrameSnapshot, Rect, SnapNode, Viewport } from './types';

/** Where a global ID points: an element in one frame's document. */
export interface ElementRef {
  frameId: number;
  documentKey: string;
  localId: number;
}

/**
 * The next free ID. One counter is shared by every tab's map, so an ID from
 * one tab is never also an element in another: a model that clicks an ID it
 * remembers from another tab gets an error, not a click on something else.
 */
export class IdCounter {
  next = 1;
}

/** Hands out page-wide IDs. Keep one per tab so IDs stay stable between snapshots. */
export class IdMap {
  #byKey = new Map<string, number>();
  #refs = new Map<number, ElementRef>();
  readonly #counter: IdCounter;

  constructor(counter: IdCounter = new IdCounter()) {
    this.#counter = counter;
  }

  idFor(ref: ElementRef): number {
    const key = `${ref.frameId}:${ref.documentKey}:${ref.localId}`;
    let id = this.#byKey.get(key);
    if (id === undefined) {
      id = this.#counter.next++;
      this.#byKey.set(key, id);
      this.#refs.set(id, ref);
    }
    return id;
  }

  resolve(id: number): ElementRef | undefined {
    return this.#refs.get(id);
  }

  /** Forgets documents that are gone, so the map doesn't grow forever. */
  retain(documentKeys: ReadonlySet<string>): void {
    for (const [id, ref] of this.#refs) {
      if (!documentKeys.has(ref.documentKey)) {
        this.#refs.delete(id);
        this.#byKey.delete(`${ref.frameId}:${ref.documentKey}:${ref.localId}`);
      }
    }
  }
}

export interface FrameResult {
  frameId: number;
  snapshot: FrameSnapshot;
}

/** Where a frame read on its own sits: the frame whose document holds its iframe, and how to find it there. */
export interface FramePlacement {
  parent: number;
  match: FrameMatch;
}

export interface PageSnapshot {
  url: string;
  title: string;
  viewport: Viewport;
  modal?: string;
  nodes: SnapNode[];
  /** Frames read, including the top one. */
  frames: number;
  /** Cross-origin frames whose place in the page couldn't be found; listed at the end. */
  unplacedFrames: number;
  /** Where each frame read on its own sits, by frame ID (for real input into it). */
  placements: Record<number, FramePlacement>;
  truncated: boolean;
  elapsedMs: number;
}

/** The frame each copied frame node was read from. */
const ownerOf = new WeakMap<FrameNode, number>();

/** Copies nodes with page-wide IDs and rects shifted into top-frame coordinates. */
function relabel(
  nodes: readonly SnapNode[],
  frameId: number,
  documentKey: string,
  ids: IdMap,
  dx: number,
  dy: number,
): SnapNode[] {
  const shift = (rect: Rect): Rect => ({ ...rect, x: rect.x + dx, y: rect.y + dy });
  return nodes.map((node): SnapNode => {
    switch (node.kind) {
      case 'control': {
        const copy = { ...node, id: ids.idFor({ frameId, documentKey, localId: node.id }) };
        copy.rect = shift(node.rect);
        if (node.children)
          copy.children = relabel(node.children, frameId, documentKey, ids, dx, dy);
        return copy;
      }
      case 'group':
        return { ...node, children: relabel(node.children, frameId, documentKey, ids, dx, dy) };
      case 'frame': {
        const copy: FrameNode = { ...node, rect: shift(node.rect) };
        ownerOf.set(copy, frameId);
        if (node.children) {
          copy.children = relabel(node.children, frameId, documentKey, ids, dx, dy);
        }
        return copy;
      }
      default:
        return { ...node };
    }
  });
}

function* frameNodes(nodes: readonly SnapNode[]): Generator<FrameNode> {
  for (const node of nodes) {
    if (node.kind === 'frame') {
      yield node;
      if (node.children) yield* frameNodes(node.children);
    } else if (node.kind === 'group' || (node.kind === 'control' && node.children)) {
      yield* frameNodes(node.children ?? []);
    }
  }
}

const withoutHash = (url: string) => url.split('#')[0] ?? url;
const near = (a: number, b: number) => Math.abs(a - b) <= 2;

function matchFrame(node: FrameNode, pending: FrameResult[]): FrameResult | undefined {
  if (node.frameId !== undefined) {
    const exact = pending.find((result) => result.frameId === node.frameId);
    if (exact) return exact;
  }
  const sameSize = (result: FrameResult) =>
    near(result.snapshot.viewport.width, node.rect.width) &&
    near(result.snapshot.viewport.height, node.rect.height);
  const byUrl = pending.filter(
    (result) => withoutHash(result.snapshot.url) === withoutHash(node.url),
  );
  if (byUrl.length > 0) return byUrl.find(sameSize) ?? byUrl[0];
  // Redirected frames: fall back to a unique size match.
  const bySize = pending.filter(sameSize);
  return bySize.length === 1 ? bySize[0] : undefined;
}

/** Merges per-frame snapshots (frame 0 is the top document) into one page. */
export function mergeFrames(results: readonly FrameResult[], ids: IdMap): PageSnapshot {
  const top = results.find((result) => result.frameId === 0);
  if (!top) throw new Error('The top frame did not return a snapshot.');

  const nodes = relabel(top.snapshot.nodes, 0, top.snapshot.documentKey, ids, 0, 0);
  return finish(top, nodes, results, ids);
}

function finish(
  top: FrameResult,
  nodes: SnapNode[],
  results: readonly FrameResult[],
  ids: IdMap,
): PageSnapshot {
  const pending = results.filter((result) => result !== top);
  const placements: Record<number, FramePlacement> = {};
  // Place child frames breadth-first; placed frames may contain more frames.
  let placedSome = true;
  while (pending.length > 0 && placedSome) {
    placedSome = false;
    for (const node of frameNodes(nodes)) {
      if (node.children) continue;
      const match = matchFrame(node, pending);
      if (!match) continue;
      pending.splice(pending.indexOf(match), 1);
      const { snapshot, frameId } = match;
      placements[frameId] = {
        parent: ownerOf.get(node) ?? 0,
        match: {
          url: node.url,
          width: node.rect.width,
          height: node.rect.height,
          ...(node.frameId !== undefined ? { frameId: node.frameId } : {}),
        },
      };
      node.children = relabel(
        snapshot.nodes,
        frameId,
        snapshot.documentKey,
        ids,
        node.rect.x,
        node.rect.y,
      );
      placedSome = true;
    }
  }
  for (const { snapshot, frameId } of pending) {
    nodes.push({
      kind: 'frame',
      url: snapshot.url,
      rect: { x: 0, y: 0, width: 0, height: 0 },
      children: relabel(snapshot.nodes, frameId, snapshot.documentKey, ids, 0, 0),
    });
  }

  const page: PageSnapshot = {
    url: top.snapshot.url,
    title: top.snapshot.title,
    viewport: top.snapshot.viewport,
    nodes,
    frames: results.length,
    unplacedFrames: pending.length,
    placements,
    truncated: results.some((result) => result.snapshot.truncated),
    elapsedMs: Math.max(...results.map((result) => result.snapshot.elapsedMs)),
  };
  if (top.snapshot.modal) page.modal = top.snapshot.modal;
  ids.retain(new Set(results.map((result) => result.snapshot.documentKey)));
  return page;
}
