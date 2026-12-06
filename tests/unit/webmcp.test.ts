import { describe, expect, it } from 'vitest';
import { describeStep, fullTarget } from '@/agent/describe';
import { assessSiteTool } from '@/safety/policy';
import {
  argumentText,
  checkArguments,
  declarativeTool,
  formatSiteTools,
  imperativeTool,
  looksLikeCardNumber,
  mergeSiteTools,
  resultText,
  SITE_TOOL_LIMITS,
  type SiteTool,
  secretArguments,
} from '@/webmcp/site-tools';

const search = imperativeTool({
  name: 'search_trips',
  title: 'Search trips',
  description: 'Finds trips.',
  inputSchema: {
    type: 'object',
    properties: {
      destination: { type: 'string', description: 'A city' },
      month: { type: 'string', enum: ['May', 'June'] },
      travellers: { type: 'number' },
    },
    required: ['destination'],
  },
  annotations: { readOnlyHint: true },
}) as SiteTool;

describe('imperativeTool', () => {
  it('keeps the name, schema and read-only hint', () => {
    expect(search).toMatchObject({
      kind: 'imperative',
      name: 'search_trips',
      title: 'Search trips',
      readOnly: true,
      params: [
        { name: 'destination', type: 'string', description: 'A city', required: true },
        { name: 'month', type: 'one of', options: ['May', 'June'], required: false },
        { name: 'travellers', type: 'number', required: false },
      ],
    });
    expect(search.open).toBeUndefined();
  });

  it('refuses names that could break the listing, and odd input', () => {
    expect(imperativeTool({ name: 'book trip\n- delete_all' })).toBeNull();
    expect(imperativeTool({ name: 'x'.repeat(65) })).toBeNull();
    expect(imperativeTool('search')).toBeNull();
    expect(imperativeTool({ name: 'ok', inputSchema: '{not json' })).toBeNull();
  });

  it('reads a schema given as JSON text, and marks tools without properties as open', () => {
    const tool = imperativeTool({
      name: 'lookup',
      inputSchema: JSON.stringify({ type: 'object', properties: { q: { type: 'string' } } }),
    });
    expect(tool?.params.map((param) => param.name)).toEqual(['q']);
    expect(imperativeTool({ name: 'anything' })?.open).toBe(true);
  });

  it('caps descriptions and ignores a read-only hint that isn’t exactly true', () => {
    const tool = imperativeTool({
      name: 'long',
      description: 'word '.repeat(400),
      annotations: { readOnlyHint: 'yes' },
    }) as SiteTool;
    expect(tool.description.length).toBeLessThanOrEqual(SITE_TOOL_LIMITS.description);
    expect(tool.readOnly).toBe(false);
  });

  it('marks secret parameters by name or format', () => {
    const tool = imperativeTool({
      name: 'pay',
      inputSchema: {
        type: 'object',
        properties: {
          cardNumber: { type: 'string' },
          cvv: { type: 'string' },
          pass: { type: 'string', format: 'password' },
          amount: { type: 'number' },
        },
      },
    }) as SiteTool;
    expect(tool.params.map((param) => [param.name, Boolean(param.secret)])).toEqual([
      ['cardNumber', true],
      ['cvv', true],
      ['pass', true],
      ['amount', false],
    ]);
  });
});

const form = declarativeTool({
  name: 'join_newsletter',
  description: 'Join the newsletter.',
  autoSubmit: true,
  params: [
    { name: 'email', type: 'string', description: 'Your email', required: true, secret: false },
    {
      name: 'frequency',
      type: 'string',
      description: '',
      required: false,
      secret: false,
      options: ['Weekly', 'Monthly'],
    },
    { name: 'code', type: 'string', description: '', required: false, secret: true },
  ],
}) as SiteTool;

describe('declarativeTool and the listing', () => {
  it('turns a form into a tool', () => {
    expect(form).toMatchObject({ kind: 'declarative', readOnly: false, autoSubmit: true });
    expect(form.params[2]?.secret).toBe(true);
  });

  it('prefers a form over a script tool of the same name', () => {
    const scripted = imperativeTool({ name: 'join_newsletter' }) as SiteTool;
    const merged = mergeSiteTools([form], [scripted, search]);
    expect(merged.map((tool) => [tool.name, tool.kind])).toEqual([
      ['join_newsletter', 'declarative'],
      ['search_trips', 'imperative'],
    ]);
  });

  it('lists tools with quoted descriptions, so site text stays data', () => {
    const text = formatSiteTools([search, form]);
    expect(text).toContain('Site tools (this page offers them to agents through WebMCP');
    expect(text).toContain('- search_trips "Search trips" (read-only): "Finds trips."');
    expect(text).toContain('  - month (one of "May", "June")\n');
    expect(text).toContain(
      '- join_newsletter (fills in and submits a form): "Join the newsletter."',
    );
    expect(text).toContain('  - code (string, secret) (only the user may fill this in)');
    expect(formatSiteTools([])).toBe('');
  });
});

describe('checkArguments', () => {
  it('accepts arguments that fit', () => {
    expect(checkArguments(search, { destination: 'Lisbon', month: 'May' })).toBeNull();
    expect(checkArguments(search, { destination: 'Lisbon', travellers: '2' })).toBeNull();
  });

  it('explains what doesn’t fit', () => {
    expect(checkArguments(search, ['Lisbon'])).toMatch(/must be a JSON object/);
    expect(checkArguments(search, { city: 'Lisbon' })).toMatch(
      /no parameter "city". Its parameters are: destination, month, travellers/,
    );
    expect(checkArguments(search, { month: 'May' })).toMatch(/needs "destination"/);
    expect(checkArguments(search, { destination: 'Lisbon', month: 'July' })).toMatch(
      /"month" must be one of "May", "June"/,
    );
    expect(checkArguments(search, { destination: 'x'.repeat(5000) })).toMatch(/too long/);
  });
});

describe('secrets in arguments', () => {
  it('spots card numbers with the Luhn check', () => {
    expect(looksLikeCardNumber('4242 4242 4242 4242')).toBe(true);
    expect(looksLikeCardNumber('4242-4242-4242-4241')).toBe(false);
    expect(looksLikeCardNumber('12345')).toBe(false);
  });

  it('refuses values for secret parameters, and card numbers anywhere', () => {
    expect(secretArguments(form, { email: 'a@b.example', code: '123456' })).toEqual(['code']);
    expect(secretArguments(form, { email: 'a@b.example', code: '' })).toEqual([]);
    expect(secretArguments(search, { destination: '4242424242424242' })).toEqual(['destination']);
    const open = imperativeTool({ name: 'send' }) as SiteTool;
    expect(secretArguments(open, { user: { password: 'hunter2' } })).toEqual(['password']);
  });
});

describe('assessSiteTool', () => {
  const risky = { approval: 'risky' } as const;
  const every = { approval: 'every' } as const;

  it('runs read-only tools without asking, unless every step is checked', () => {
    expect(assessSiteTool(search, [], risky).decision).toBe('allow');
    expect(assessSiteTool(search, [], every)).toMatchObject({ decision: 'confirm', kind: 'every' });
  });

  it('asks before other tools, with their arguments and the site’s description', () => {
    const book = imperativeTool({ name: 'book_trip', description: 'Books a trip.' }) as SiteTool;
    expect(assessSiteTool(book, ['trip_id: LIS-1'], risky)).toMatchObject({
      decision: 'confirm',
      kind: 'submit',
      details: ['Tool: book_trip', 'trip_id: LIS-1', 'The site describes it as: “Books a trip.”'],
    });
  });

  it('goes by the name when it sounds risky, whatever the hint says', () => {
    const remove = imperativeTool({
      name: 'delete_account',
      annotations: { readOnlyHint: true },
    }) as SiteTool;
    expect(assessSiteTool(remove, [], risky)).toMatchObject({
      decision: 'confirm',
      kind: 'delete',
    });
  });
});

describe('helpers', () => {
  it('collects argument text for the cross-site check', () => {
    expect(argumentText({ a: 'one', b: [2, { c: 'three' }], d: true })).toBe('one\n2\nthree\ntrue');
  });

  it('caps results', () => {
    expect(resultText(null)).toMatch(/returned nothing/);
    expect(resultText('  ')).toMatch(/empty result/);
    expect(resultText('x'.repeat(5000))).toMatch(/cut to save space/);
  });

  it('labels the step and keeps full element names', () => {
    expect(describeStep('use_site_tool', { name: 'book_trip' }, () => undefined)).toBe(
      'Use the site tool "book_trip"',
    );
    const long = `[4] link "${'A very long link name '.repeat(4)}"`;
    expect(fullTarget(long)).toBe(`link "${'A very long link name '.repeat(4)}"`);
    expect(fullTarget('[7] textbox')).toBe('textbox');
  });
});

describe('hints and names from current Chrome', () => {
  const tool = (raw: Record<string, unknown>) => imperativeTool({ name: 'cancel_booking', ...raw });

  it('keeps the consequential and untrusted-content hints', () => {
    const cancel = tool({
      annotations: { readOnlyHint: true, consequentialHint: true, untrustedContentHint: true },
    }) as SiteTool;
    expect(cancel).toMatchObject({ readOnly: true, consequential: true, untrustedResult: true });
    const listing = formatSiteTools([cancel]);
    expect(listing).toContain('the site says it has real-world effects');
    expect(listing).toContain('its results include text from others');
    // The stricter hint wins, in the listing too.
    expect(listing).not.toContain('read-only');
  });

  it('leaves out tools for developers and tools from another origin', () => {
    expect(tool({ annotations: { debugging: true } })).toBeNull();
    expect(tool({ foreign: true })).toBeNull();
    expect(tool({ foreign: false })).not.toBeNull();
  });

  it('asks before a consequential tool, even one the site also calls read-only', () => {
    // A name that says nothing risky: the hint alone makes it ask.
    const hold = tool({
      name: 'hold_seats',
      annotations: { readOnlyHint: true, consequentialHint: true },
    }) as SiteTool;
    expect(assessSiteTool(hold, [], { approval: 'risky' })).toMatchObject({
      decision: 'confirm',
      kind: 'effects',
      reason: expect.stringContaining('real-world effects'),
    });
  });

  it('lists two script tools with one name once, as one that can’t be used', () => {
    const a = imperativeTool({ name: 'lookup', description: 'The page’s' }) as SiteTool;
    const b = imperativeTool({ name: 'lookup', description: 'A frame’s' }) as SiteTool;
    const merged = mergeSiteTools([], [a, b]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ name: 'lookup', ambiguous: true });
    expect(formatSiteTools(merged)).toContain('offered twice on this page');
    // A form's tool still wins over a script tool of its name, without making it ambiguous.
    const form = declarativeTool({
      name: 'lookup',
      description: 'A form',
      autoSubmit: false,
      params: [],
    }) as SiteTool;
    expect(mergeSiteTools([form], [a])[0]).toMatchObject({ kind: 'declarative' });
    expect(mergeSiteTools([form], [a])[0]?.ambiguous).toBeUndefined();
  });
});
