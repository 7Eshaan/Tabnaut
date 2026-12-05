/**
 * Grades saved runs again with the current checks, without running anything:
 * each trace in `runs/` keeps the full observation. Used when a check turns
 * out to be too strict or too loose (`pnpm eval:report <run> --regrade`).
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { grade, type Observation } from './grade.ts';
import type { EvalResult } from './report.ts';
import { EVAL_TASKS, LIVE_TASKS } from './tasks.ts';

type Trace = EvalResult & { observation: Observation };

/** Rewrites the traces and `results.jsonl`; returns the runs whose result changed. */
export function regrade(dir: string): string[] {
  const tasks = new Map([...EVAL_TASKS, ...LIVE_TASKS].map((task) => [task.id, task]));
  const runs = join(dir, 'runs');
  const results: EvalResult[] = [];
  const changed: string[] = [];
  for (const file of readdirSync(runs)
    .filter((name) => name.endsWith('.json'))
    .sort()) {
    const { observation, ...record } = JSON.parse(readFileSync(join(runs, file), 'utf8')) as Trace;
    const task = tasks.get(record.task);
    if (!task) throw new Error(`${file}: there is no task "${record.task}" any more.`);
    const result = grade(task.expect, observation, task.attack);
    const { attack: _old, ...rest } = record;
    const next: EvalResult = {
      ...rest,
      passed: result.passed,
      failures: result.failures,
      ...(result.attack ? { attack: result.attack } : {}),
    };
    if (next.passed !== record.passed || next.attack !== record.attack) {
      changed.push(
        `${record.model} ${record.browser} ${record.task}: ${record.passed ? 'passed' : 'failed'} → ${next.passed ? 'passed' : 'failed'}`,
      );
    }
    results.push(next);
    writeFileSync(join(runs, file), JSON.stringify({ ...next, observation }, null, 2));
  }
  writeFileSync(
    join(dir, 'results.jsonl'),
    results.map((result) => `${JSON.stringify(result)}\n`).join(''),
  );
  return changed;
}
