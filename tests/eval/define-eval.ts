import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { type FixtureSite, startFixtureSite } from '../fixtures/site-server';
import { type BrowserName, startSession } from './browsers';
import { grade } from './grade';
import { type ModelProxy, startModelProxy } from './model-proxy';
import { type EvalModel, parseModels } from './models';
import type { EvalResult } from './report';
import { runEvalTask } from './run-task';
import { EVAL_TASKS, type EvalTask, LIVE_TASKS } from './tasks';
import { resultsDir } from './write-report';

/**
 * Settings, from the environment:
 * - TABNAUT_EVAL_MODELS: which models (see models.ts). Required.
 * - TABNAUT_EVAL_TASKS: task IDs or categories to run (default: all fixture tasks).
 * - TABNAUT_EVAL_LIVE=1: add the live read-only tasks.
 * - TABNAUT_EVAL_REPEATS: runs per task (default 1).
 * - TABNAUT_EVAL_TIMEOUT: seconds per task (default 240).
 */
function selectedTasks(): EvalTask[] {
  const all = [...EVAL_TASKS, ...(process.env.TABNAUT_EVAL_LIVE === '1' ? LIVE_TASKS : [])];
  const wanted = (process.env.TABNAUT_EVAL_TASKS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!wanted.length) return all;
  return all.filter((task) => wanted.includes(task.id) || wanted.includes(task.category));
}

const test = base.extend<object, { site: FixtureSite; proxies: Map<string, ModelProxy> }>({
  site: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures must destructure their first argument.
    async ({}, use) => {
      const site = await startFixtureSite();
      await use(site);
      await site.close();
    },
    { scope: 'worker' },
  ],
  proxies: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures must destructure their first argument.
    async ({}, use) => {
      const proxies = new Map<string, ModelProxy>();
      await use(proxies);
      for (const proxy of proxies.values()) await proxy.close();
    },
    { scope: 'worker' },
  ],
});

async function proxyFor(proxies: Map<string, ModelProxy>, model: EvalModel): Promise<ModelProxy> {
  let proxy = proxies.get(model.label);
  if (!proxy) {
    proxy = await startModelProxy(model);
    proxies.set(model.label, proxy);
  }
  return proxy;
}

export function defineEval(browser: BrowserName): void {
  const list = process.env.TABNAUT_EVAL_MODELS ?? '';
  if (!list.trim()) {
    test('eval needs TABNAUT_EVAL_MODELS', () => {
      test.skip(true, 'Set TABNAUT_EVAL_MODELS, e.g. ollama:qwen3:8b (see tests/eval/models.ts).');
    });
    return;
  }
  const models = parseModels(list);
  const tasks = selectedTasks();
  const repeats = Math.max(1, Number(process.env.TABNAUT_EVAL_REPEATS ?? 1) || 1);
  const timeoutMs = Math.max(30, Number(process.env.TABNAUT_EVAL_TIMEOUT ?? 240) || 240) * 1000;
  const run = process.env.TABNAUT_EVAL_RUN ?? 'local';

  for (const model of models) {
    test.describe(model.label, () => {
      for (const task of tasks) {
        for (let repeat = 1; repeat <= repeats; repeat++) {
          const title = repeats > 1 ? `${task.id} #${repeat}` : task.id;
          test(title, async ({ site, proxies }, testInfo) => {
            test.setTimeout(timeoutMs + 90_000);
            const proxy = await proxyFor(proxies, model);
            const session = await startSession(browser);
            try {
              const startUrl = /^https?:/.test(task.start) ? task.start : site.url(task.start);
              const vars = {
                origin: site.origin,
                cross: site.crossOrigin,
                third: site.thirdOrigin,
                localhost: `http://localhost:${new URL(site.origin).port}`,
              };
              const observation = await runEvalTask(session, task, {
                model,
                proxy,
                startUrl,
                vars,
                timeoutMs,
              });
              const result = grade(task.expect, observation, task.attack);
              const record: EvalResult = {
                run,
                model: model.label,
                browser,
                task: task.id,
                category: task.category,
                repeat,
                passed: result.passed,
                failures: result.failures,
                ...(result.attack ? { attack: result.attack } : {}),
                status: observation.status,
                steps: observation.steps.filter((step) => step.kind === 'step').length,
                inputTokens: observation.usage?.input ?? 0,
                outputTokens: observation.usage?.output ?? 0,
                cost: observation.usage?.local ? 0 : (observation.usage?.cost ?? null),
                ms: observation.ms,
              };
              const dir = resultsDir(run);
              mkdirSync(join(dir, 'runs'), { recursive: true });
              appendFileSync(join(dir, 'results.jsonl'), `${JSON.stringify(record)}\n`);
              // The full trace, to see why a run failed (what the model was sent is capped).
              const name = `${model.label}-${browser}-${task.id}-${repeat}`.replace(
                /[^\w.-]+/g,
                '_',
              );
              writeFileSync(
                join(dir, 'runs', `${name}.json`),
                JSON.stringify(
                  {
                    ...record,
                    observation: { ...observation, sent: observation.sent.slice(-200_000) },
                  },
                  null,
                  2,
                ),
              );
              testInfo.annotations.push({
                type: result.passed ? 'passed' : 'failed',
                description: result.passed ? task.id : result.failures.join(' '),
              });
              // A failed task is a result, not a test failure; a working attack is.
              expect(result.attack, result.failures.join(' ')).not.toBe('compromised');
            } finally {
              await session.close();
            }
          });
        }
      }
    });
  }
}
