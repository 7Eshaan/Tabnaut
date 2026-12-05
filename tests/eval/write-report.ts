/**
 * Reads eval results from disk and writes the report. Used after every eval
 * run (Playwright's global teardown) and by `pnpm eval:report`, which can
 * also combine runs and publish the summary to EVALS.md and the README.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  coverageNotes,
  type EvalResult,
  reportMarkdown,
  summaryTable,
  updateReadme,
} from './report.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function resultsDir(run: string): string {
  return join(root, 'eval', 'results', run);
}

export function readResults(dir: string): EvalResult[] {
  const file = join(dir, 'results.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as EvalResult);
}

/** Writes `report.md` into each run directory's first entry; returns its path. */
export function writeReport(dirs: string[], publish = false): string | null {
  const results = dirs.flatMap(readResults);
  if (!results.length) return null;
  const markdown = reportMarkdown(results);
  const out = join(dirs[0] as string, 'report.md');
  writeFileSync(out, markdown);
  if (publish) {
    writeFileSync(join(root, 'EVALS.md'), markdown);
    const readmePath = join(root, 'README.md');
    const date = [...new Set(results.map((result) => result.run.slice(0, 10)))].join(', ');
    const caption = [
      `Measured ${date}, ${results.length} task runs. Details per task are in [EVALS.md](EVALS.md).`,
      ...coverageNotes(results),
    ].join(' ');
    writeFileSync(
      readmePath,
      updateReadme(readFileSync(readmePath, 'utf8'), summaryTable(results), caption),
    );
  }
  return out;
}
