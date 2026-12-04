import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentTask, BrowserName } from './agent-tasks';

/** One fixture task's result, for the success-rate report. */
export interface TaskResult {
  task: Pick<AgentTask, 'name' | 'covers'>;
  passed: boolean;
  /** Actions and reads the agent took (entries in the step log). */
  steps: number;
  ms: number;
  error?: string;
}

/**
 * Results go to a file, because Playwright starts a new worker process after
 * a failed test. Playwright empties test-results at the start of each run.
 */
const resultsFile = (browser: BrowserName) =>
  join(process.cwd(), 'test-results', `agent-tasks-${browser}.jsonl`);

export function recordTask(browser: BrowserName, result: TaskResult): void {
  mkdirSync(join(process.cwd(), 'test-results'), { recursive: true });
  const { task, ...rest } = result;
  appendFileSync(
    resultsFile(browser),
    `${JSON.stringify({ ...rest, task: { name: task.name, covers: task.covers } })}\n`,
  );
}

function readResults(browser: BrowserName): TaskResult[] {
  const file = resultsFile(browser);
  if (!existsSync(file)) return [];
  const byName = new Map<string, TaskResult>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const result = JSON.parse(line) as TaskResult;
    // A retried task counts once, with its last result.
    byName.set(result.task.name, result);
  }
  return [...byName.values()];
}

/** Writes `test-results/agent-tasks-<browser>.md` with the success rate and a table. */
export function writeTaskReport(browser: BrowserName): string | null {
  const list = readResults(browser);
  if (!list.length) return null;
  const passed = list.filter((result) => result.passed).length;
  const rate = Math.round((passed / list.length) * 100);
  const label = browser === 'chromium' ? 'Chromium' : 'Firefox';
  const lines = [
    `# Fixture tasks in ${label}`,
    '',
    `${passed}/${list.length} passed (${rate}%), with a scripted model. ${new Date().toISOString()}`,
    '',
    '| Task | Covers | Result | Steps | Time |',
    '|---|---|---|---|---|',
    ...list.map(
      ({ task, passed: ok, steps, ms, error }) =>
        `| ${task.name} | ${task.covers} | ${ok ? 'pass' : `FAIL: ${(error ?? '').split('\n')[0]?.slice(0, 80)}`} | ${steps} | ${(ms / 1000).toFixed(1)}s |`,
    ),
    '',
  ];
  const dir = join(process.cwd(), 'test-results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `agent-tasks-${browser}.md`);
  writeFileSync(file, lines.join('\n'));
  return file;
}
