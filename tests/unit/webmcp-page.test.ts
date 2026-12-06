// @vitest-environment jsdom
/**
 * The functions Tabnaut runs in a page's own JavaScript world to list and run
 * its WebMCP tools, against the API as each Chrome version shapes it: input as
 * JSON text before 155, interface objects from 160, `origin` and `source` on
 * each tool, and a signal to cancel.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cancelInPage, listInPage, RUNS, runInPage } from '@/page/site-tools';

type Context = Record<string, unknown>;
const holder = document as unknown as { modelContext?: Context };
afterEach(() => {
  delete holder.modelContext;
});

const schema = {
  type: 'object',
  properties: { destination: { type: 'string' } },
  required: ['destination'],
};
const search = (input: unknown) =>
  `Found trips to ${(input as { destination: string }).destination}`;

/** Chrome 149–154: the schema comes back as text, and input must be JSON text. */
function olderChrome() {
  const tool = {
    name: 'search_trips',
    description: 'Finds trips.',
    inputSchema: JSON.stringify(schema),
  };
  holder.modelContext = {
    getTools: async () => [tool],
    executeTool: async (_tool: unknown, input: unknown) => {
      if (typeof input !== 'string') throw new Error('Failed to parse input arguments');
      return search(JSON.parse(input));
    },
  };
}

/** Chrome 160: tools are interface objects that JSON can't copy. */
class ToolObject {
  readonly #name: string;
  constructor(name: string) {
    this.#name = name;
  }
  get name() {
    return this.#name;
  }
  get title() {
    return 'Search trips';
  }
  get description() {
    return 'Finds trips.';
  }
  get inputSchema() {
    return schema;
  }
  get annotations() {
    return { readOnlyHint: true, consequentialHint: false, untrustedContentHint: true };
  }
  get origin() {
    return location.origin;
  }
  get source() {
    return window;
  }
  toJSON() {
    return {};
  }
}

describe('listing a page’s script tools', () => {
  it('reads Chrome 160’s tool objects field by field, hints included', async () => {
    holder.modelContext = { getTools: async () => [new ToolObject('search_trips')] };
    expect(JSON.stringify(new ToolObject('x'))).toBe('{}');
    const [listed] = (await listInPage(100)) ?? [];
    expect(listed).toEqual({
      name: 'search_trips',
      title: 'Search trips',
      description: 'Finds trips.',
      inputSchema: schema,
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        untrustedContentHint: true,
        debugging: false,
      },
      foreign: false,
    });
  });

  it('marks a tool from another origin as foreign, and keeps older schemas as text', async () => {
    olderChrome();
    const tools = (await holder.modelContext?.getTools) as () => Promise<Context[]>;
    const older = await tools();
    holder.modelContext = {
      getTools: async () => [...older, { name: 'frame_tool', origin: 'https://ads.example' }],
    };
    const listed = (await listInPage(100)) as Array<Record<string, unknown>>;
    expect(listed[0]).toMatchObject({
      name: 'search_trips',
      inputSchema: JSON.stringify(schema),
      foreign: false,
    });
    expect(listed[1]).toMatchObject({ name: 'frame_tool', foreign: true });
  });
});

describe('running a page’s script tool', () => {
  it('passes an object, and JSON text to Chrome 149–154 when they refuse it', async () => {
    olderChrome();
    expect(await runInPage('search_trips', { destination: 'Lisbon' }, 'r1', RUNS)).toEqual({
      ok: true,
      result: 'Found trips to Lisbon',
    });
  });

  it('passes an object to Chrome 155 and later', async () => {
    const inputs: unknown[] = [];
    holder.modelContext = {
      getTools: async () => [new ToolObject('search_trips')],
      executeTool: async (_tool: unknown, input: unknown) => {
        inputs.push(input);
        return search(input);
      },
    };
    const result = await runInPage('search_trips', { destination: 'Porto' }, 'r2', RUNS);
    expect(result).toEqual({ ok: true, result: 'Found trips to Porto' });
    expect(inputs).toEqual([{ destination: 'Porto' }]);
  });

  it('refuses a name two parts of the page use, and ignores another origin’s tool', async () => {
    const frame = { name: 'lookup', origin: 'https://ads.example', execute: () => 'ad' };
    const own = { name: 'lookup', origin: location.origin, execute: () => 'own' };
    holder.modelContext = { getTools: async () => [frame, own] };
    expect(await runInPage('lookup', {}, 'r3', RUNS)).toEqual({ ok: true, result: 'own' });
    holder.modelContext = { getTools: async () => [own, { ...own }] };
    expect(await runInPage('lookup', {}, 'r4', RUNS)).toEqual({ ok: false, reason: 'ambiguous' });
  });

  it('stops a running tool when the panel cancels it', async () => {
    let started = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    holder.modelContext = {
      getTools: async () => [{ name: 'slow' }],
      executeTool: (_tool: unknown, _input: unknown, options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          started();
          options.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    };
    const result = runInPage('slow', {}, 'r5', RUNS);
    await running;
    cancelInPage('r5', RUNS);
    expect(await result).toEqual({ ok: false, reason: 'stopped' });
  });
});
