/**
 * Data the perception content script sends back to the panel. Everything here
 * is plain JSON so it survives `scripting.executeScript` serialisation.
 *
 * Coordinates are CSS pixels relative to the frame's own viewport. The panel
 * shifts child frames into top-level coordinates when it merges them.
 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An element the agent can act on, such as a link, button or text field. */
export interface ControlNode {
  kind: 'control';
  /** Temporary ID, unique within one frame's document. */
  id: number;
  role: string;
  name: string;
  /** Short facts such as "checked", "disabled" or "type=date". */
  states?: string[];
  value?: string;
  /** For links: where they go, shortened. */
  href?: string;
  /** For native selects: the first few option labels. */
  options?: string[];
  /** Number of options left out of `options`. */
  moreOptions?: number;
  rect: Rect;
  inViewport: boolean;
  /** Controls nested inside this one, such as links inside a clickable card. */
  children?: SnapNode[];
}

/** A structural container worth showing: landmarks, forms, dialogs, lists, tables. */
export interface GroupNode {
  kind: 'group';
  role: string;
  name?: string;
  /** Extra facts, such as "modal" for dialogs. */
  states?: string[];
  children: SnapNode[];
}

export interface HeadingNode {
  kind: 'heading';
  level: number;
  text: string;
  inViewport: boolean;
  /** Top edge in viewport coordinates, used to keep content near the screen. */
  y: number;
}

export interface TextNode {
  kind: 'text';
  text: string;
  inViewport: boolean;
  y: number;
}

/** An iframe. Same-origin frames are read inline; others are filled in by the panel. */
export interface FrameNode {
  kind: 'frame';
  name?: string;
  url: string;
  /** The iframe's content box in the parent frame's viewport. */
  rect: Rect;
  /** Firefox only: the extension frame ID, from `runtime.getFrameId`. */
  frameId?: number;
  /** Present when the frame was readable from its parent (same origin). */
  children?: SnapNode[];
}

export type SnapNode = ControlNode | GroupNode | HeadingNode | TextNode | FrameNode;

export interface Viewport {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  scrollWidth: number;
  scrollHeight: number;
}

/** What one frame's content script returns. */
export interface FrameSnapshot {
  /** Random per document, so IDs from an old document are never reused. */
  documentKey: string;
  url: string;
  title: string;
  viewport: Viewport;
  /** Set when a modal dialog is open and only its contents were read. */
  modal?: string;
  nodes: SnapNode[];
  /** True when the node limit cut the walk short. */
  truncated: boolean;
  /** How long the walk took, in milliseconds. */
  elapsedMs: number;
}

export interface SnapshotOptions {
  /** Stop collecting after this many controls, headings and text blocks. */
  maxNodes?: number;
}

/** Readable article text, from Mozilla's Readability. */
export interface ReadableText {
  title: string;
  byline?: string;
  /** Lightweight Markdown: headings, paragraphs, lists, quotes and code. */
  text: string;
  /** False when the page doesn't look like an article and the whole body was used. */
  isArticle: boolean;
}

/** The API the perception script installs in its isolated world. */
export interface PerceptionApi {
  version: number;
  snapshot(options?: SnapshotOptions): FrameSnapshot | null;
  readable(): ReadableText;
  /** Draws numbered boxes over elements. Labels are `[localId, shownLabel]` pairs. */
  showLabels(labels: Array<[number, number]>): number;
  hideLabels(): void;
}

declare global {
  var __tabnaut: PerceptionApi | undefined;
}
