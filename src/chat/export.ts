/**
 * Turns a result table into CSV, Markdown or TSV (for pasting into a
 * spreadsheet). Cells come from web pages, so a cell that a spreadsheet would
 * run as a formula (starting with =, +, -, @, a tab or a carriage return) is
 * prefixed with an apostrophe, as OWASP recommends against CSV injection.
 * Plain numbers such as -12.5 are left alone.
 */
import type { ResultTable } from '@/agent/tools';

const NUMBER = /^[-+]?\d[\d,]*(?:\.\d+)?%?$/;

/** Stops a spreadsheet from running a cell as a formula. */
export function defuse(cell: string): string {
  if (NUMBER.test(cell)) return cell;
  return /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
}

function csvCell(cell: string): string {
  const safe = defuse(cell);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(table: ResultTable): string {
  return [table.columns, ...table.rows]
    .map((row) => row.map(csvCell).join(','))
    .join('\r\n')
    .concat('\r\n');
}

/** Tab-separated, for the clipboard: spreadsheets split pasted text on tabs and newlines. */
export function toTsv(table: ResultTable): string {
  const cell = (value: string) => defuse(value.replace(/[\t\r\n]+/g, ' '));
  return [table.columns, ...table.rows].map((row) => row.map(cell).join('\t')).join('\n');
}

export function toMarkdown(table: ResultTable): string {
  const cell = (value: string) =>
    value
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|')
      .replace(/[\r\n]+/g, ' ')
      .trim() || ' ';
  const line = (row: string[]) => `| ${row.map(cell).join(' | ')} |`;
  return [
    line(table.columns),
    `|${table.columns.map(() => '---').join('|')}|`,
    ...table.rows.map(line),
  ]
    .join('\n')
    .concat('\n');
}

/** A file name from the task, such as `tabnaut-compare-headphones.csv`. */
export function exportName(task: string, extension: 'csv' | 'md'): string {
  const slug = task
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `tabnaut-${slug || 'results'}.${extension}`;
}
