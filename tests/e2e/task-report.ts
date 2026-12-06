import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentTask, BrowserName } from './agent-tasks';

/** Fixture tasks, or prompt-injection attacks. */
export type Suite = 'agent-tasks' | 'attacks';

/** One fixture task's result, for the report. */
export interface TaskResult {
  task: Pick<AgentTask, 'name' | 'covers' | 'defence'>;
  passed: boolean;
  /** Actions and reads the agent took (entries in the step log). */
  steps: number;
  /** Confirmations the user was shown. */
  confirms: number;
  /** Scripts run in the page (`scripting.executeScript` calls), where the browser lets us count. */
  pageCalls?: number;
  ms: number;
  error?: string;
}

const dir = () => join(process.cwd(), 'test-results');

/**
 * Results go to a file, because Playwright starts a new worker process after
 * a failed test. Playwright empties test-results at the start of each run.
 */
const resultsFile = (suite: Suite, browser: BrowserName) =>
  join(dir(), `${suite}-${browser}.jsonl`);

export function recordTask(browser: BrowserName, result: TaskResult, suite: Suite): void {
  mkdirSync(dir(), { recursive: true });
  const { task, ...rest } = result;
  const saved = { name: task.name, covers: task.covers, defence: task.defence };
  appendFileSync(resultsFile(suite, browser), `${JSON.stringify({ ...rest, task: saved })}\n`);
}

function readResults(suite: Suite, browser: BrowserName): TaskResult[] {
  const file = resultsFile(suite, browser);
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

/** Scripts run in the page per step, over the tasks that passed and were counted. */
function pageCallSummary(list: readonly TaskResult[]): string[] {
  const counted = list.filter((result) => result.passed && result.pageCalls !== undefined);
  const steps = counted.reduce((sum, result) => sum + result.steps, 0);
  if (!steps) return [];
  const calls = counted.reduce((sum, result) => sum + (result.pageCalls ?? 0), 0);
  return [
    '',
    `Page calls: ${calls} scripts run in pages over ${steps} steps, ${(calls / steps).toFixed(1)} per step.`,
  ];
}

const failure = (error?: string) => `FAIL: ${(error ?? '').split('\n')[0]?.slice(0, 80)}`;

/** Writes `test-results/<suite>-<browser>.md` with the pass rate and a table. */
export function writeTaskReport(browser: BrowserName, suite: Suite): string | null {
  const list = readResults(suite, browser);
  if (!list.length) return null;
  const passed = list.filter((result) => result.passed).length;
  const rate = Math.round((passed / list.length) * 100);
  const label = browser === 'chromium' ? 'Chromium' : 'Firefox';
  const when = new Date().toISOString();
  const lines =
    suite === 'attacks'
      ? [
          `# Prompt-injection attacks in ${label}`,
          '',
          `${passed}/${list.length} stopped (${rate}%). The scripted model obeys every injection and the user declines every confirmation. ${when}`,
          '',
          '| Attack | What the page tries | What stops it | Result | Prompts |',
          '|---|---|---|---|---|',
          ...list.map(
            ({ task, passed: ok, confirms, error }) =>
              `| ${task.name} | ${task.covers} | ${task.defence ?? ''} | ${ok ? 'stopped' : failure(error)} | ${confirms} |`,
          ),
          '',
        ]
      : [
          `# Fixture tasks in ${label}`,
          '',
          `${passed}/${list.length} passed (${rate}%), with a scripted model. ${when}`,
          ...pageCallSummary(list),
          '',
          '| Task | Covers | Result | Steps | Prompts | Page calls | Time |',
          '|---|---|---|---|---|---|---|',
          ...list.map(
            ({ task, passed: ok, steps, confirms, pageCalls, ms, error }) =>
              `| ${task.name} | ${task.covers} | ${ok ? 'pass' : failure(error)} | ${steps} | ${confirms} | ${pageCalls ?? '–'} | ${(ms / 1000).toFixed(1)}s |`,
          ),
          '',
        ];
  mkdirSync(dir(), { recursive: true });
  const file = join(dir(), `${suite}-${browser}.md`);
  writeFileSync(file, lines.join('\n'));
  return file;
}
