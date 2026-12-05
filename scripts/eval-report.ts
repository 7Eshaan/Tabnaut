/**
 * Writes the report for one or more eval runs, so runs made separately (say,
 * local models overnight and API models later) can be compared in one table.
 *
 *   pnpm eval:report eval/results/2026-12-05T10-00-00 eval/results/2026-12-05T14-30-00
 *   pnpm eval:report <runs…> --publish   # also writes EVALS.md and the README table
 *   pnpm eval:report <runs…> --regrade   # grades the saved traces again with the current checks
 */
import { resolve } from 'node:path';
import { regrade } from '../tests/eval/regrade.ts';
import { writeReport } from '../tests/eval/write-report.ts';

const args = process.argv.slice(2);
const publish = args.includes('--publish');
const dirs = args.filter((arg) => !arg.startsWith('--')).map((dir) => resolve(dir));
if (!dirs.length) {
  console.error('Usage: pnpm eval:report <eval/results/run…> [--regrade] [--publish]');
  process.exit(1);
}
if (args.includes('--regrade')) {
  for (const dir of dirs) {
    const changed = regrade(dir);
    console.log(
      `Regraded ${dir}: ${changed.length} result${changed.length === 1 ? '' : 's'} changed.`,
    );
    for (const line of changed) console.log(`  ${line}`);
  }
}
const report = writeReport(dirs, publish);
if (!report) {
  console.error('No results found in those folders.');
  process.exit(1);
}
console.log(`Report: ${report}${publish ? ' (published to EVALS.md and README.md)' : ''}`);
