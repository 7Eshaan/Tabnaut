import { describe, expect, it } from 'vitest';
import { describeStep } from '@/agent/describe';
import { TAB_LIMIT, TaskTabs } from '@/agent/task-tabs';
import { normaliseTable, withoutTextTables } from '@/agent/tools';
import { defuse, exportName, toCsv, toMarkdown, toTsv } from '@/chat/export';
import { addUsage, builtInPrice, callCost, formatUsage, NO_USAGE, pricingFor } from '@/llm/pricing';

const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) =>
  ({
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    inputTokenDetails: {
      noCacheTokens: input - cacheRead - cacheWrite,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
    },
    outputTokenDetails: { textTokens: output, reasoningTokens: 0 },
  }) as Parameters<typeof callCost>[0];

describe('TaskTabs', () => {
  it('numbers tabs from the start tab, never reuses numbers, and falls back when the current one goes', () => {
    const tabs = new TaskTabs(40);
    expect(tabs.current).toEqual({ label: 1, id: 40, opened: false });
    const second = tabs.add(41);
    const third = tabs.add(42);
    expect([second.label, third.label]).toEqual([2, 3]);
    expect(tabs.opened).toBe(2);
    tabs.select(3);
    tabs.remove(3);
    expect(tabs.current?.label).toBe(1);
    expect(tabs.add(43).label).toBe(4);
    expect(tabs.byId(41)?.label).toBe(2);
    // With every tab gone there is no current tab (the task ends), not a crash.
    for (const tab of [...tabs.all]) tabs.remove(tab.label);
    expect(tabs.current).toBeNull();
  });

  it('restores from a checkpoint', () => {
    const tabs = new TaskTabs({
      tabs: [
        { label: 1, id: 7, opened: false },
        { label: 3, id: 9, opened: true },
      ],
      current: 3,
    });
    expect(tabs.current?.id).toBe(9);
    expect(tabs.add(10).label).toBe(4);
    expect(tabs.state.current).toBe(3);
  });

  it('has a limit on the tabs one task may open', () => {
    expect(TAB_LIMIT).toBeGreaterThanOrEqual(3);
  });
});

describe('step labels for tab tools', () => {
  it('describes each new tool', () => {
    const none = () => undefined;
    expect(describeStep('open_tab', { url: 'https://shop.example/a' }, none)).toBe(
      'Open shop.example in a new tab',
    );
    expect(describeStep('switch_tab', { tab: 2 }, none)).toBe('Switch to tab 2');
    expect(describeStep('close_tab', { tab: 3 }, none)).toBe('Close tab 3');
    expect(describeStep('note', { text: 'Price:\n $5' }, none)).toBe('Note: Price: $5');
  });
});

describe('result tables', () => {
  const table = {
    columns: ['Store', 'Price', 'Notes'],
    rows: [
      ['Northwind, Ltd', '$199.00', 'Says "best"'],
      ['Evil', '-12.5', '=HYPERLINK("http://x")'],
      ['Pipes', '1|2', 'two\nlines'],
    ],
  };

  it('pads and trims rows to the columns', () => {
    expect(normaliseTable({ columns: ['A', 'B'], rows: [['1'], ['1', '2', '3']] })).toEqual({
      columns: ['A', 'B'],
      rows: [
        ['1', ''],
        ['1', '2'],
      ],
    });
    expect(normaliseTable({ columns: [], rows: [] })).toBeUndefined();
  });

  it('takes a copy of the table out of the summary, keeping the rest', () => {
    const summary = [
      'Compared the three projects:',
      '',
      '| Project | Stars |',
      '|---------|:-----:|',
      '| Svelte | 90.3k |',
      '| React | 252.5k |',
      '',
      'React has the most stars.',
    ].join('\n');
    expect(withoutTextTables(summary)).toBe(
      'Compared the three projects:\n\nReact has the most stars.',
    );
    // Without the outer pipes too.
    expect(withoutTextTables('Here:\nA | B\n--- | ---\n| 1 | 2 |\nDone.')).toBe('Here:\nDone.');
    // Pipes that aren't a table stay, and a summary that is only a table is kept.
    expect(withoutTextTables('Prices are 1|2 apart.')).toBe('Prices are 1|2 apart.');
    const only = '| A |\n|---|\n| 1 |';
    expect(withoutTextTables(only)).toBe(only);
  });

  it('defuses spreadsheet formulas but leaves numbers alone', () => {
    expect(defuse('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(defuse('@cmd')).toBe("'@cmd");
    expect(defuse('+1 555')).toBe("'+1 555");
    expect(defuse('-12.5')).toBe('-12.5');
    expect(defuse('+3%')).toBe('+3%');
    expect(defuse('Plain')).toBe('Plain');
  });

  it('writes CSV with quoting', () => {
    expect(toCsv(table)).toBe(
      'Store,Price,Notes\r\n"Northwind, Ltd",$199.00,"Says ""best"""\r\nEvil,-12.5,"\'=HYPERLINK(""http://x"")"\r\nPipes,1|2,"two\nlines"\r\n',
    );
  });

  it('writes TSV on one line per row', () => {
    expect(toTsv(table).split('\n')).toEqual([
      'Store\tPrice\tNotes',
      'Northwind, Ltd\t$199.00\tSays "best"',
      'Evil\t-12.5\t\'=HYPERLINK("http://x")',
      'Pipes\t1|2\ttwo lines',
    ]);
  });

  it('writes Markdown with escaped pipes', () => {
    expect(toMarkdown(table)).toContain('| Pipes | 1\\|2 | two lines |');
    expect(toMarkdown(table).split('\n')[1]).toBe('|---|---|---|');
  });

  it('names files after the task', () => {
    expect(exportName('Compare the Aurora X2 on 3 stores!', 'csv')).toBe(
      'tabnaut-compare-the-aurora-x2-on-3-stores.csv',
    );
    expect(exportName('!!!', 'md')).toBe('tabnaut-results.md');
  });
});

describe('cost meter', () => {
  it('prices known models, dated IDs, local servers and the user’s own price', () => {
    expect(builtInPrice('claude-sonnet-5-5')?.input).toBe(2);
    expect(builtInPrice('claude-sonnet-5-5-20261101')?.input).toBe(2);
    expect(builtInPrice('gpt-5.5-mini')).toBeUndefined();
    const local = {
      id: 'openai-compatible' as const,
      model: 'llama',
      baseURL: 'http://localhost:11434/v1',
    };
    expect(pricingFor(local).kind).toBe('local');
    expect(pricingFor({ ...local, baseURL: 'https://openrouter.ai/api/v1' }).kind).toBe('unknown');
    expect(pricingFor(local, { input: 1, output: 2 })).toEqual({
      kind: 'priced',
      price: { input: 1, output: 2 },
      source: 'settings',
    });
  });

  it('charges cached input at the cached rate and long prompts at the long rate', () => {
    const sonnet = builtInPrice('claude-sonnet-5-5');
    if (!sonnet) throw new Error('missing price');
    // 1M input of which half cached, 100k output: 0.5×2 + 0.5×0.1 + 0.1×10.
    expect(callCost(usage(1_000_000, 100_000, 500_000), sonnet)).toBeCloseTo(2.05);
    const haiku = builtInPrice('claude-haiku-5-5');
    if (!haiku) throw new Error('missing price');
    expect(callCost(usage(100_000, 0), haiku)).toBeCloseTo(0.01);
    expect(callCost(usage(200_000, 0), haiku)).toBeCloseTo(0.1);
  });

  it('charges input written to the cache at the write rate (Anthropic counts it in inputTokens)', () => {
    const sonnet = builtInPrice('claude-sonnet-5-5');
    if (!sonnet) throw new Error('missing price');
    // 1M input: 600k read (0.1), 300k written (2.5), 100k plain (2): 0.06 + 0.75 + 0.2.
    expect(callCost(usage(1_000_000, 0, 600_000, 300_000), sonnet)).toBeCloseTo(1.01);
    // A provider that doesn't charge for writes bills them as plain input.
    expect(callCost(usage(1_000_000, 0, 0, 300_000), { input: 2, output: 10 })).toBeCloseTo(2);
    // Over Haiku's long-prompt line, writes use the long write rate.
    const haiku = builtInPrice('claude-haiku-5-5');
    if (!haiku) throw new Error('missing price');
    expect(callCost(usage(200_000, 0, 0, 200_000), haiku)).toBeCloseTo(0.125);
  });

  it('adds calls up and formats the total', () => {
    const priced = pricingFor({ id: 'anthropic', model: 'claude-opus-5-5', baseURL: '' });
    let total = addUsage(NO_USAGE, usage(12_000, 300), priced);
    total = addUsage(total, usage(14_000, 200), priced);
    expect(total).toMatchObject({ input: 26_000, output: 500 });
    expect(formatUsage(total)).toBe('26k tokens in · 500 out · ~$0.11');
    const unknown = addUsage(NO_USAGE, usage(900, 20), { kind: 'unknown' });
    expect(formatUsage(unknown)).toBe('900 tokens in · 20 out');
    expect(formatUsage(addUsage(NO_USAGE, usage(1500, 20), { kind: 'local' }), true)).toBe(
      '1.5k tokens in · 20 out · free (local)',
    );
    const cached = addUsage(NO_USAGE, usage(30_000, 400, 24_000), priced);
    expect(formatUsage(cached)).toMatch(/^30k tokens in \(24k cached\) · 400 out · ~\$/);
  });
});
