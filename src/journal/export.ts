/**
 * The journal as files the user saves: JSON (the records as kept) or
 * Markdown, to read. Text in the journal comes from web pages and the model,
 * so the Markdown escapes it: a page can't add links or images (which a
 * viewer might load) or break the layout. The answer goes in a code block.
 */
import type { JournalEntry, JournalRun } from './types';

export function journalJson(runs: JournalRun | readonly JournalRun[]): string {
  return `${JSON.stringify(runs, null, 2)}\n`;
}

/** One line of text, with Markdown's special characters escaped. */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_{}[\]()<>#+!|~]/g, '\\$&')
    .replace(/^(\d+)\./, '$1\\.')
    .replace(/^-/, '\\-');
}

/** A code block whose fence no line of `text` can close. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

function two(value: number): string {
  return String(value).padStart(2, '0');
}

/** A local date and time, as 2026-12-06 14:03. */
export function formatWhen(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** Time into the run, as 0:04 or 1:02:03. */
export function formatOffset(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = two(seconds % 60);
  return hours ? `${hours}:${two(minutes)}:${rest}` : `${minutes}:${rest}`;
}

/** How a run ended, in words. */
export function endedText(run: Pick<JournalRun, 'status' | 'outcome'>, active = false): string {
  if (run.status === 'running') return active ? 'Running' : 'Unfinished';
  if (run.status === 'stopped') return 'Stopped';
  if (run.status === 'error') return 'Error';
  switch (run.outcome) {
    case 'failed':
      return 'Not completed';
    case 'step-limit':
      return 'Stopped at the step limit';
    case 'stuck':
      return 'Stopped: going in circles';
    case 'empty':
      return 'No answer';
    default:
      return 'Done';
  }
}

/** The word before an entry, as in the panel's step log. */
export function entryWord(entry: JournalEntry): string {
  switch (entry.kind) {
    case 'confirm':
      return entry.decision === 'allowed'
        ? 'You allowed'
        : entry.decision === 'declined'
          ? 'You declined'
          : 'Asked you';
    case 'access':
      return 'Site access';
    case 'question':
      return 'Question';
    case 'narration':
      return 'Tabnaut said';
    case 'finding':
      return 'Noted';
    case 'note':
      return 'Note';
    default:
      if (entry.status === 'error' && entry.detail?.startsWith('Refused')) return 'Refused';
      return entry.status === 'error' ? 'Failed' : entry.status === 'done' ? 'Done' : 'Unfinished';
  }
}

/** An entry's label; a confirmation's without the "You allowed: " the panel puts in front. */
export function entryLabel(entry: JournalEntry): string {
  if (entry.kind !== 'confirm') return entry.label;
  return entry.label.replace(/^(?:Asked you|You allowed|You didn’t allow): /, '');
}

function runMarkdown(run: JournalRun): string {
  const lines = [`## ${escapeMarkdown(run.task) || 'Task'}`, ''];
  const facts: string[] = [`Started: ${formatWhen(run.startedAt)}`];
  if (run.endedAt) facts.push(`Took: ${formatOffset(run.endedAt - run.startedAt)}`);
  facts.push(`Ended: ${endedText(run)}`);
  if (run.model) facts.push(`Model: ${escapeMarkdown(run.model)}`);
  if (run.workflow) facts.push(`Saved workflow: ${escapeMarkdown(run.workflow)}`);
  if (run.continued) facts.push('Continued an earlier run that stopped short');
  facts.push(
    `Sites: ${run.sites === 'any' ? 'any site allowed' : escapeMarkdown(run.sites.join(', ')) || 'none'}`,
  );
  facts.push(`Steps: ${run.steps}${run.refusals ? ` (${run.refusals} refused)` : ''}`);
  if (run.usage) {
    const cost = run.usage.local
      ? ', free (local)'
      : run.usage.cost !== null
        ? `, ~$${run.usage.cost.toFixed(4)}`
        : '';
    facts.push(`Tokens: ${run.usage.input} in, ${run.usage.output} out${cost}`);
  }
  lines.push(...facts.map((fact) => `- ${fact}`), '');
  if (run.plan) {
    lines.push(`### Plan (${run.plan.state === 'cancelled' ? 'cancelled' : 'approved'})`, '');
    run.plan.steps.forEach((step, index) => {
      const state = run.plan?.progress?.[String(index + 1)];
      lines.push(`${index + 1}. ${escapeMarkdown(step)}${state ? ` (${state})` : ''}`);
    });
    lines.push('');
  }
  if (run.entries.length) {
    lines.push('### Log', '');
    for (const entry of run.entries) {
      const detail = entry.detail ? ` — ${escapeMarkdown(entry.detail)}` : '';
      lines.push(
        `- ${formatOffset(entry.at)} **${entryWord(entry)}:** ${escapeMarkdown(entryLabel(entry))}${detail}`,
      );
    }
    if (run.dropped) lines.push(`- … and ${run.dropped} more entries, not kept`);
    lines.push('');
  }
  if (run.error) lines.push('### Error', '', escapeMarkdown(run.error), '');
  if (run.answer) lines.push('### Answer', '', fenced(run.answer), '');
  if (run.table) {
    lines.push(
      `A result table: ${run.table.rows} rows of ${escapeMarkdown(run.table.columns.join(', '))}.`,
      '',
    );
  }
  return lines.join('\n');
}

export function journalMarkdown(runs: JournalRun | readonly JournalRun[]): string {
  const list = Array.isArray(runs) ? runs : [runs as JournalRun];
  return [
    '# Tabnaut journal',
    '',
    `Exported ${formatWhen(Date.now())}. ${list.length} ${list.length === 1 ? 'task' : 'tasks'}, newest first.`,
    '',
    ...list.map(runMarkdown),
  ].join('\n');
}

/** `tabnaut-journal-2026-12-06-sign-me-up.json`, or `tabnaut-journal-2026-12-06.md` for all. */
export function journalFileName(run: JournalRun | null, extension: 'json' | 'md'): string {
  const day = formatWhen(run?.startedAt ?? Date.now())
    .slice(0, 10)
    .replace(/[^0-9-]/g, '');
  const slug = (run?.task ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `tabnaut-journal-${day}${slug ? `-${slug}` : ''}.${extension}`;
}
