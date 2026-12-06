import { describe, expect, it } from 'vitest';
import { IdCounter, IdMap, mergeFrames } from '@/perception/merge';
import type { ControlNode, FrameNode, FrameSnapshot, SnapNode } from '@/perception/types';

const viewport = (width = 1000, height = 800) => ({
  width,
  height,
  scrollX: 0,
  scrollY: 0,
  scrollWidth: width,
  scrollHeight: height,
});

const control = (id: number, name: string, x = 0, y = 0): ControlNode => ({
  kind: 'control',
  id,
  role: 'button',
  name,
  rect: { x, y, width: 10, height: 10 },
  inViewport: true,
});

function frame(
  documentKey: string,
  url: string,
  nodes: SnapNode[],
  size = viewport(),
): FrameSnapshot {
  return { documentKey, url, title: '', viewport: size, nodes, truncated: false, elapsedMs: 1 };
}

/** The first child of a frame node, which must exist. */
function firstChild<T extends SnapNode>(node: FrameNode): T {
  const child = node.children?.[0];
  if (!child) throw new Error('The frame has no children');
  return child as T;
}

const iframe = (url: string, extra: Partial<FrameNode> = {}): FrameNode => ({
  kind: 'frame',
  url,
  rect: { x: 100, y: 200, width: 300, height: 150 },
  ...extra,
});

describe('IdMap', () => {
  it('never gives two tabs the same ID when they share a counter', () => {
    const counter = new IdCounter();
    const first = new IdMap(counter);
    const second = new IdMap(counter);
    const a = first.idFor({ frameId: 0, documentKey: 'a', localId: 1 });
    const b = second.idFor({ frameId: 0, documentKey: 'b', localId: 1 });
    expect(a).not.toBe(b);
    // An ID from the other tab doesn't resolve here, so clicking it fails instead of landing.
    expect(second.resolve(a)).toBeUndefined();
  });

  it('gives the same element the same ID and new documents new IDs', () => {
    const ids = new IdMap();
    const a = ids.idFor({ frameId: 0, documentKey: 'doc1', localId: 1 });
    expect(ids.idFor({ frameId: 0, documentKey: 'doc1', localId: 1 })).toBe(a);
    const b = ids.idFor({ frameId: 0, documentKey: 'doc2', localId: 1 });
    expect(b).not.toBe(a);
    expect(ids.resolve(b)).toEqual({ frameId: 0, documentKey: 'doc2', localId: 1 });
  });

  it('forgets documents that are gone', () => {
    const ids = new IdMap();
    const old = ids.idFor({ frameId: 0, documentKey: 'old', localId: 1 });
    ids.retain(new Set(['new']));
    expect(ids.resolve(old)).toBeUndefined();
  });
});

describe('mergeFrames', () => {
  it('renumbers frames so IDs are unique across the page', () => {
    const ids = new IdMap();
    const page = mergeFrames(
      [
        {
          frameId: 0,
          snapshot: frame('top', 'https://a.example/', [
            control(1, 'Top'),
            iframe('https://b.example/pay'),
          ]),
        },
        {
          frameId: 7,
          snapshot: frame(
            'child',
            'https://b.example/pay',
            [control(1, 'Pay', 5, 5)],
            viewport(300, 150),
          ),
        },
      ],
      ids,
    );
    const [top, placed] = page.nodes as [ControlNode, FrameNode];
    const pay = firstChild<ControlNode>(placed);
    expect(top.id).not.toBe(pay.id);
    expect(ids.resolve(pay.id)).toEqual({ frameId: 7, documentKey: 'child', localId: 1 });
    // Child rects are moved into top-frame coordinates.
    expect(pay.rect).toMatchObject({ x: 105, y: 205 });
    expect(page.frames).toBe(2);
    expect(page.unplacedFrames).toBe(0);
  });

  it('places frames by Firefox frame ID first, then by URL, then by size', () => {
    const results = [
      {
        frameId: 0,
        snapshot: frame('top', 'https://a.example/', [
          iframe('https://x.example/a', { frameId: 9, name: 'By id' }),
          iframe('https://redirected.example/start', {
            name: 'By size',
            rect: { x: 0, y: 0, width: 640, height: 480 },
          }),
        ]),
      },
      {
        frameId: 9,
        snapshot: frame(
          'a',
          'https://somewhere-else.example/',
          [control(1, 'In A')],
          viewport(1, 1),
        ),
      },
      {
        frameId: 4,
        snapshot: frame(
          'b',
          'https://redirected.example/final',
          [control(1, 'In B')],
          viewport(640, 480),
        ),
      },
    ];
    const page = mergeFrames(results, new IdMap());
    const [byId, bySize] = page.nodes as [FrameNode, FrameNode];
    expect(firstChild<ControlNode>(byId).name).toBe('In A');
    expect(firstChild<ControlNode>(bySize).name).toBe('In B');
  });

  it('places nested cross-origin frames and lists unmatched ones at the end', () => {
    const page = mergeFrames(
      [
        {
          frameId: 0,
          snapshot: frame('top', 'https://a.example/', [iframe('https://b.example/')]),
        },
        {
          frameId: 1,
          snapshot: frame(
            'b',
            'https://b.example/',
            [iframe('https://c.example/')],
            viewport(300, 150),
          ),
        },
        {
          frameId: 2,
          snapshot: frame('c', 'https://c.example/', [control(1, 'Deep')], viewport(300, 150)),
        },
        {
          frameId: 3,
          snapshot: frame('d', 'https://ads.example/', [control(1, 'Ad')], viewport(5, 5)),
        },
      ],
      new IdMap(),
    );
    const outer = page.nodes[0] as FrameNode;
    const inner = firstChild<FrameNode>(outer);
    expect(firstChild<ControlNode>(inner).name).toBe('Deep');
    expect(page.unplacedFrames).toBe(1);
    expect((page.nodes.at(-1) as FrameNode).url).toBe('https://ads.example/');
    // Where each frame sits, for real input into it: its parent frame, and how to find it there.
    expect(page.placements[1]).toMatchObject({ parent: 0, match: { url: 'https://b.example/' } });
    expect(page.placements[2]).toMatchObject({ parent: 1, match: { url: 'https://c.example/' } });
    expect(page.placements[3]).toBeUndefined();
  });

  it('needs the top frame', () => {
    expect(() =>
      mergeFrames([{ frameId: 3, snapshot: frame('x', 'https://x.example/', []) }], new IdMap()),
    ).toThrow('top frame');
  });
});
