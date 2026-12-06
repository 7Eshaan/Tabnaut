import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { ChatMessage } from '@/chat/types';
import {
  escapeMarkdown,
  formatOffset,
  journalFileName,
  journalJson,
  journalMarkdown,
} from '@/journal/export';
import { JournalRecorder, redactor } from '@/journal/recorder';
import {
  clearJournal,
  loadAllRuns,
  loadIndex,
  loadRun,
  parseIndex,
  saveRun,
  watchJournal,
} from '@/journal/store';
import { JOURNAL_LIMITS, type JournalRun } from '@/journal/types';

beforeEach(() => fakeBrowser.reset());
afterEach(() => vi.useRealTimers());

function reply(extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'r1',
    role: 'assistant',
    text: '',
    status: 'streaming',
    model: 'Local or compatible · mock-model',
    activity: [],
    ...extra,
  };
}

function run(id: string, startedAt: number, extra: Partial<JournalRun> = {}): JournalRun {
  return {
    version: 1,
    id,
    task: `Task ${id}`,
    startedAt,
    updatedAt: startedAt,
    status: 'done',
    steps: 0,
    refusals: 0,
    model: 'mock',
    sites: ['shop.example'],
    entries: [],
    ...extra,
  };
}

describe('redactor', () => {
  it('replaces fill-in values with their labels wherever they stand on their own', () => {
    const redact = redactor({ Email: 'grace@example.com', Name: 'Ada' });
    expect(redact('Type "grace@example.com" into textbox "Email"')).toBe(
      'Type "‹Email›" into textbox "Email"',
    );
    expect(redact('Hello Ada, welcome. Adam stays.')).toBe('Hello ‹Name›, welcome. Adam stays.');
  });

  it('also replaces the escaped form a step label quotes', () => {
    const redact = redactor({ Note: 'say "hi"' });
    expect(redact('Type "say \\"hi\\"" into textbox "Note"')).toBe(
      'Type "‹Note›" into textbox "Note"',
    );
  });

  it('leaves text alone when there are no values', () => {
    expect(redactor()('ada@example.com')).toBe('ada@example.com');
  });
});

describe('JournalRecorder', () => {
  it('records steps, confirmations, access, questions and refusals from the reply', () => {
    const live = reply({
      activity: [
        { id: 'a', kind: 'step', tool: 'click', label: 'Click button "Next"', status: 'done' },
        { id: 'b', kind: 'note', label: 'You allowed: Submit the form', status: 'done' },
        { id: 'c', kind: 'note', label: 'Not allowed on pay.example', status: 'error' },
        { id: 'd', kind: 'question', label: 'Which plan?', status: 'done', detail: 'You: pro' },
        {
          id: 'e',
          kind: 'step',
          tool: 'navigate',
          label: 'Open evil.example',
          status: 'error',
          detail: 'Refused: evil.example isn’t…',
        },
        { id: 'f', kind: 'note', label: 'Asked you: Delete the account', status: 'stopped' },
      ],
    });
    const recorder = new JournalRecorder(
      { task: 'Sign me up', sites: () => ['shop.example'] },
      () => live,
      async () => undefined,
    );
    recorder.mark('b', 'confirm');
    recorder.mark('c', 'access');
    recorder.mark('f', 'confirm');
    const full =
      "Refused: evil.example isn't one of this task's sites (shop.example), so Tabnaut won't open it.";
    recorder.result('e', `${full}\n\nMore text`);
    const record = recorder.record();
    expect(record.status).toBe('running');
    expect(record.endedAt).toBeUndefined();
    expect(record.steps).toBe(2);
    expect(record.refusals).toBe(1);
    expect(record.entries.map((entry) => [entry.kind, entry.decision])).toEqual([
      ['step', undefined],
      ['confirm', 'allowed'],
      ['access', 'declined'],
      ['question', undefined],
      ['step', undefined],
      ['confirm', undefined],
    ]);
    expect(record.entries[3]?.detail).toBe('You: pro');
    // The full refusal, not the log's short one.
    expect(record.entries[4]?.detail).toBe(full);
    expect(record.sites).toEqual(['shop.example']);
  });

  it('records how the run ended, the answer, usage and the plan', () => {
    const live = reply({
      status: 'done',
      outcome: 'failed',
      text: 'I couldn’t finish.',
      usage: { input: 1200, output: 80, cacheRead: 0, cost: 0.004 },
      plan: { steps: ['Open the form', 'Fill it in'], state: 'running', progress: { 1: 'done' } },
      table: { columns: ['Store', 'Price'], rows: [['A', '1']] },
    });
    const record = new JournalRecorder(
      { task: 'Do it', sites: () => 'any', continued: true, workflow: 'Sign up' },
      () => live,
      async () => undefined,
    ).record();
    expect(record).toMatchObject({
      status: 'done',
      outcome: 'failed',
      answer: 'I couldn’t finish.',
      usage: { input: 1200, output: 80, cost: 0.004 },
      plan: { steps: ['Open the form', 'Fill it in'], progress: { 1: 'done' } },
      table: { columns: ['Store', 'Price'], rows: 1 },
      sites: 'any',
      continued: true,
      workflow: 'Sign up',
    });
    expect(record.endedAt).toBeGreaterThanOrEqual(record.startedAt);
  });

  it('never writes fill-in values: the task, steps, results and answer have their labels', () => {
    const value = 'grace@example.com';
    const live = reply({
      status: 'done',
      text: `Signed up ${value}.`,
      activity: [
        {
          id: 'a',
          kind: 'step',
          tool: 'type',
          label: `Type "${value}" into textbox "Email"`,
          status: 'done',
          detail: `Typed "${value}"`,
        },
      ],
    });
    const recorder = new JournalRecorder(
      {
        task: `Sign me up as Ada with ${value}`,
        sites: () => ['shop.example'],
        values: { Email: value },
      },
      () => live,
      async () => undefined,
    );
    recorder.result('a', `Typed "${value}" into textbox "Email".`);
    const record = JSON.stringify(recorder.record());
    expect(record).not.toContain(value);
    expect(record).toContain('Sign me up as Ada with ‹Email›');
    expect(record).toContain('Type \\"‹Email›\\" into textbox \\"Email\\"');
  });

  it('keeps within its limits', () => {
    const long = 'x'.repeat(2000);
    const live = reply({
      status: 'done',
      text: 'y'.repeat(10_000),
      activity: Array.from({ length: JOURNAL_LIMITS.entries + 20 }, (_, index) => ({
        id: String(index),
        kind: 'step' as const,
        label: long,
        status: 'done' as const,
      })),
    });
    const record = new JournalRecorder(
      { task: long.repeat(3), sites: () => [] },
      () => live,
      async () => undefined,
    ).record();
    expect(record.entries).toHaveLength(JOURNAL_LIMITS.entries);
    expect(record.dropped).toBe(20);
    expect(record.entries[0]?.label).toHaveLength(JOURNAL_LIMITS.text);
    expect(record.task).toHaveLength(JOURNAL_LIMITS.task);
    expect(record.answer).toHaveLength(JOURNAL_LIMITS.answer);
  });

  it('writes soon after changes while running, and at once when the run ends', async () => {
    vi.useFakeTimers();
    const live = reply();
    const save = vi.fn(async (_run: JournalRun) => undefined);
    const recorder = new JournalRecorder({ task: 'T', sites: () => [] }, () => live, save);
    await recorder.start();
    expect(save).toHaveBeenCalledTimes(1);
    live.activity = [{ id: 'a', kind: 'step', label: 'Click', status: 'running' }];
    recorder.saw('a');
    recorder.saw('a');
    expect(save).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(2);
    live.status = 'stopped';
    recorder.changed();
    await recorder.end();
    expect(save).toHaveBeenCalledTimes(3);
    expect(save.mock.calls[2]?.[0]).toMatchObject({ status: 'stopped' });
    // Nothing more after the end.
    recorder.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenCalledTimes(3);
  });

  it('a failed write doesn’t stop the next', async () => {
    const live = reply();
    const save = vi.fn().mockRejectedValueOnce(new Error('full')).mockResolvedValue(undefined);
    const recorder = new JournalRecorder({ task: 'T', sites: () => [] }, () => live, save);
    await recorder.start();
    await recorder.end();
    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe('journal store', () => {
  it('keeps runs in local storage, newest first, each under its own key', async () => {
    await saveRun(run('a', 1000));
    await saveRun(run('b', 2000));
    await saveRun(run('a', 1000, { steps: 3, updatedAt: 3000 }));
    expect((await loadIndex()).map((entry) => [entry.id, entry.steps])).toEqual([
      ['b', 0],
      ['a', 3],
    ]);
    expect((await loadRun('a'))?.steps).toBe(3);
    expect(await loadRun('missing')).toBeNull();
    expect((await loadAllRuns()).map((entry) => entry.id)).toEqual(['b', 'a']);
    const stored = await fakeBrowser.storage.local.get(null);
    expect(Object.keys(stored).sort()).toEqual(['journal:index', 'journal:run:a', 'journal:run:b']);
  });

  it(`keeps the last ${JOURNAL_LIMITS.runs} runs, deleting the oldest records`, async () => {
    for (let index = 0; index < JOURNAL_LIMITS.runs + 2; index += 1) {
      await saveRun(run(`r${index}`, index));
    }
    const index = await loadIndex();
    expect(index).toHaveLength(JOURNAL_LIMITS.runs);
    expect(index.at(-1)?.id).toBe('r2');
    expect(await loadRun('r0')).toBeNull();
    expect(await loadRun('r1')).toBeNull();
    expect(await loadRun('r2')).not.toBeNull();
  });

  it('clears the journal and nothing else', async () => {
    await fakeBrowser.storage.local.set({ workflows: [], settings: {} });
    await saveRun(run('a', 1));
    await clearJournal();
    expect(await loadIndex()).toEqual([]);
    expect(Object.keys(await fakeBrowser.storage.local.get(null)).sort()).toEqual([
      'settings',
      'workflows',
    ]);
  });

  it('tells the panel when the list changes', async () => {
    const seen: string[][] = [];
    const stop = watchJournal((runs) => seen.push(runs.map((entry) => entry.id)));
    await saveRun(run('a', 1));
    await clearJournal();
    stop();
    await saveRun(run('b', 2));
    expect(seen).toEqual([['a'], []]);
  });

  it('skips records that aren’t valid', () => {
    expect(parseIndex('nope')).toEqual([]);
    expect(parseIndex([{ id: 'x' }, run('a', 1)]).map((entry) => entry.id)).toEqual(['a']);
  });
});

describe('journal export', () => {
  const record = run('a', new Date(2026, 11, 6, 14, 3).getTime(), {
    task: 'Sign me up ![x](https://evil.example/t.png)',
    endedAt: new Date(2026, 11, 6, 14, 4, 2).getTime(),
    steps: 2,
    refusals: 1,
    entries: [
      { at: 1500, kind: 'step', label: 'Click button "Next"', status: 'done' },
      {
        at: 4000,
        kind: 'confirm',
        label: 'You allowed: Submit the form',
        status: 'done',
        decision: 'allowed',
      },
      {
        at: 62_000,
        kind: 'step',
        label: 'Open evil.example',
        status: 'error',
        detail: 'Refused: evil.example isn’t one of this task’s sites',
      },
    ],
    answer: 'Done.\n```\n<img src=x>\n```',
  });

  it('writes Markdown a page can’t inject links, images or HTML into', () => {
    const text = journalMarkdown([record]);
    expect(text).toContain('## Sign me up \\!\\[x\\]\\(https://evil.example/t.png\\)');
    expect(text).toContain('- Started: 2026-12-06 14:03');
    expect(text).toContain('- Took: 1:02');
    expect(text).toContain('- Steps: 2 (1 refused)');
    expect(text).toContain('- 0:04 **You allowed:** Submit the form');
    expect(text).toContain('- 1:02 **Refused:** Open evil.example — Refused: evil.example');
    // The answer sits in a fence longer than any it contains.
    expect(text).toContain('````text\nDone.\n```\n<img src=x>\n```\n````');
    expect(escapeMarkdown('<b>1. x</b>')).toBe('\\<b\\>1. x\\</b\\>');
    expect(escapeMarkdown('1. first')).toBe('1\\. first');
  });

  it('writes JSON as kept, and names files by day and task', () => {
    expect(JSON.parse(journalJson(record))).toEqual(record);
    expect(journalFileName(record, 'md')).toBe(
      'tabnaut-journal-2026-12-06-sign-me-up-x-https-evil-example-t-png.md',
    );
    expect(journalFileName(null, 'json')).toMatch(/^tabnaut-journal-\d{4}-\d{2}-\d{2}\.json$/);
    expect(formatOffset(3_723_000)).toBe('1:02:03');
  });
});
