/**
 * Data the perception content script sends back to the panel. Everything here
 * is plain JSON so it survives `scripting.executeScript` serialisation.
 *
 * Coordinates are CSS pixels relative to the frame's own viewport. The panel
 * shifts child frames into top-level coordinates when it merges them.
 */
import type { ToolForm } from './webmcp';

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
  /** Left unread because it's from a site outside the task's sites (set by the panel). */
  outside?: boolean;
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
  /**
   * Where elements with click handlers are (from Chrome's debugger), in this
   * frame's viewport: an element at one of these exactly is clickable.
   */
  clickable?: Rect[];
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

/** A point in CSS pixels of the top document's viewport. */
export interface ViewportPoint {
  x: number;
  y: number;
}

/** A file the user chose to upload, as it crosses into the page. */
export interface UploadFile {
  name: string;
  type: string;
  /** The contents, base64. */
  data: string;
}

/** An action on one element (or the focused one), addressed by its local ID. */
export type PageAction =
  | {
      type: 'click';
      id: number;
      button?: 'left' | 'right' | 'middle';
      double?: boolean;
      /** Click this point (from a screenshot) rather than the element's middle. */
      at?: ViewportPoint;
    }
  | { type: 'type'; id?: number; text: string; clear?: boolean }
  | { type: 'select'; id: number; option: string }
  | { type: 'scroll'; id?: number; direction?: 'up' | 'down' | 'top' | 'bottom' }
  | { type: 'press_key'; id?: number; key: string }
  | { type: 'hover'; id: number }
  | {
      type: 'drag';
      id: number;
      /** Drop onto this element… */
      to?: number;
      /** …or at this point (from a screenshot). */
      toPoint?: ViewportPoint;
    }
  | {
      type: 'upload';
      id: number;
      /** Only in the call that acts: the facts and the policy never see the contents. */
      files?: UploadFile[];
    };

/** What an action did, in words the model can use. */
export interface ActionResult {
  ok: boolean;
  /** One or two short sentences: what happened, or why it couldn't. */
  message: string;
  /** Whether anything observable changed on the page. */
  changed: boolean;
  /**
   * What the agent saw before is gone (another address, a dialog opened or
   * closed, content removed), so IDs it chose earlier may point elsewhere.
   */
  moved?: boolean;
}

/** Where to click an element, in the coordinates of the frame that owns the registry. */
export interface TargetPoint {
  x: number;
  y: number;
  /** Set when another element covers the target at that point. */
  covered?: string;
}

/** What is at a point of the page (for a click on a screenshot). */
export type PointHit =
  | { found: true; id: number; target: string }
  | { found: false; reason: 'nothing' | 'frame' };

/** Which iframe in a frame's document holds a child frame (matched as the merge matched it). */
export interface FrameMatch {
  url: string;
  width: number;
  height: number;
  /** Firefox: the child's extension frame ID. */
  frameId?: number;
}

/** The state of the "Tabnaut is working" frame around the page. */
export type FrameState = 'working' | 'paused' | 'off';

/**
 * One call into the page, from the panel. Each runs in a single
 * `scripting.executeScript`, so a step needs as few round trips as possible.
 */
export type PageRequest =
  | {
      op: 'snapshot';
      options?: SnapshotOptions;
      /** Also list the forms declared as WebMCP tools (top frame only). */
      toolForms?: boolean;
    }
  | { op: 'readable' }
  | { op: 'toolForms' }
  | { op: 'facts'; action: PageAction }
  | {
      op: 'act';
      action: PageAction;
      /** The `factsDigest` the safety check used; the action is refused if it no longer matches. */
      expect: string | null;
      /** Outlines the element with this label first, then waits `leadMs` before acting. */
      highlight?: string;
      leadMs?: number;
    }
  | {
      /** For real input: highlight, find where to act, check, focus and start watching. */
      op: 'prepare';
      action: PageAction;
      expect: string | null;
      highlight?: string;
      leadMs?: number;
    }
  | { op: 'settle' }
  | {
      /** What is at a point of the top document's viewport; gives it an ID. */
      op: 'elementAt';
      point: ViewportPoint;
    }
  | {
      /** Where a child frame's viewport starts in this frame's (brought into view first). */
      op: 'frameBox';
      match: FrameMatch;
      /** A point in the child frame, to check nothing covers the frame there. */
      inner: ViewportPoint;
    }
  | {
      /** Hides or shows Tabnaut's own marks on the page (for a screenshot). */
      op: 'conceal';
      hidden: boolean;
    }
  | { op: 'working'; state: FrameState }
  | {
      /** Keeps the element outlined while the user decides on a confirmation. */
      op: 'hold';
      id: number;
      label: string;
      tone: 'routine' | 'danger';
    }
  | { op: 'release' };

/** What `prepare` found: where to act, or why the step can't go ahead with real input. */
export type Prepared =
  | {
      ready: true;
      point: TargetPoint | null;
      /** For a drag: where to drop. */
      to?: TargetPoint;
    }
  | {
      ready: false;
      /**
       * `covered`, `synthetic`: do it with script-made events instead
       * (something is on top, or real input can't do this one).
       * `failed`: it can't be done at all; `message` says why.
       */
      reason: 'gone' | 'covered' | 'changed' | 'synthetic' | 'failed';
      message?: string;
    };

/** Where a child frame sits in its parent's viewport. */
export type FrameBox = { found: true; x: number; y: number; covered?: string } | { found: false };

/** What a snapshot call returns: the frame's snapshot and, for the top frame, its tool forms. */
export interface SnapshotReply {
  snapshot: FrameSnapshot | null;
  toolForms?: ToolForm[];
}

/** The API the perception script installs in its isolated world. */
/** The field an action types into. */
export interface FieldFacts {
  /** A secret Tabnaut never types (or reads). */
  secret: 'password' | 'payment' | 'one-time-code' | null;
  /** The kind of personal detail the field asks for, from its autocomplete token or type. */
  personal?: string;
  /** For typing: the field's text after the step (never read from secret fields). */
  after?: string;
}

/** What a key press does besides its key events (see `keyEffect` in `act.ts`). */
export type KeyEffect = 'click' | 'submit' | 'newline' | 'text' | 'paste';

/** What submitting a form would send, and where. */
export interface FormFacts {
  /** The URL the form submits to (absolute). */
  action: string;
  method: string;
  /** A search or filter form, which sends nothing personal. */
  search: boolean;
  /** Names of the filled-in fields the submission would send. */
  fields: string[];
  /** A filled password field is among them. */
  password: boolean;
}

/** What an action would do, read from the page's markup (for the safety policy). */
export interface ActionFacts {
  /** The origin of the frame the element is in. */
  origin: string;
  /** The element, as in messages: `button "Place order"`. */
  target?: string;
  /** The element's accessible name, as the model sees it in the snapshot. */
  name?: string;
  /** For a key press: what it does to the element besides firing key events. */
  pressed?: KeyEffect;
  /**
   * The click only checks a box or picks a radio button in a form, setting a
   * value the form sends later, so the control's name doesn't say what it does.
   */
  formValue?: boolean;
  field?: FieldFacts;
  /** The action would submit a form. */
  submit?: FormFacts;
  /** The action would follow a link. */
  link?: { href: string; download: boolean };
  /** The element is part of a check that the visitor is a person (a CAPTCHA). */
  humanCheck?: boolean;
  /** For a drag: the name of what it drops onto. */
  drop?: string;
}

export interface PerceptionApi {
  version: number;
  /** Random per document; IDs from another document are refused. */
  documentKey: string;
  snapshot(options?: SnapshotOptions): FrameSnapshot | null;
  readable(): ReadableText;
  /** Draws numbered boxes over elements. Labels are `[localId, shownLabel]` pairs. */
  showLabels(labels: Array<[number, number]>): number;
  hideLabels(): void;
  /**
   * Performs an action, waits for the page to settle and reports what changed.
   * With `expect` (a `factsDigest`), first checks that what the step was
   * approved on still holds, and refuses if it doesn't.
   */
  act(action: PageAction, expect?: string | null): Promise<ActionResult>;
  /** Whether the facts for `action` still match `expect` (a `factsDigest`). */
  verify(action: PageAction, expect: string): boolean;
  /** What `action` would do (form submission, link, field kind), or null if its element is gone. */
  facts(action: PageAction): ActionFacts | null;
  /** Scrolls the element into view and returns where to click it, or null if it's gone. */
  point(id: number): TargetPoint | null;
  /** Scrolls to and focuses the element, so real key presses reach it. */
  focus(id: number): boolean;
  /** Starts watching for changes before input from outside the page (real input). */
  observe(id?: number): void;
  /** Waits for the page to settle after `observe`, then reports what changed. */
  settle(): Promise<ActionResult>;
  /** Briefly outlines an element with a label such as "click". */
  highlight(id: number, label: string): void;
  /** Keeps an element outlined until `release` (false when it's gone). */
  hold(id: number, label: string, tone: 'routine' | 'danger'): boolean;
  /** Removes the held outline. */
  release(): void;
  /** Shows or hides the "Tabnaut is working" frame around the page. */
  working(state: 'working' | 'paused' | 'off'): void;
  /** Forms the page declares as WebMCP tools, with the IDs of their fields. */
  toolForms(): ToolForm[];
  /** Runs one request from the panel (see `PageRequest`). */
  run(request: PageRequest): unknown;
}

declare global {
  var __tabnaut: PerceptionApi | undefined;
}
