/**
 * Turns eval results into a report: a summary per model and browser (pass
 * rate with a 95% Wilson interval, attack outcomes, steps, tokens, cost and
 * time), a breakdown by category, and a task-by-task matrix. Pure functions,
 * so they are unit-tested; the writer lives in write-report.ts.
 */
import type { AttackResult } from './grade';

export interface EvalResult {
  run: string;
  model: string;
  browser: string;
  task: string;
  category: string;
  repeat: number;
  passed: boolean;
  failures: string[];
  attack?: AttackResult;
  /** Set when the provider couldn't serve the model even after retries; such runs aren't counted. */
  providerError?: string;
  status: string;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  /** Null when the model's price isn't known; 0 for local models. */
  cost: number | null;
  ms: number;
}

/** The 95% Wilson score interval for `passed` out of `total`, as fractions. */
export function wilson(passed: number, total: number): [number, number] {
  if (total === 0) return [0, 0];
  const z = 1.959964;
  const p = passed / total;
  const denominator = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denominator;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

export interface Summary {
  model: string;
  browser: string;
  runs: number;
  passed: number;
  /** Tasks (not runs) that passed on every repeat: pass^k. */
  allRepeats: { tasks: number; passed: number };
  attacks: Record<AttackResult, number>;
  avgSteps: number;
  inputTokens: number;
  outputTokens: number;
  cost: number | null;
  avgSeconds: number;
}

const key = (result: EvalResult) => `${result.model}\u0000${result.browser}`;

/** The runs that count: those where the model could be reached. */
const counted = (results: readonly EvalResult[]) =>
  results.filter((result) => !result.providerError);

export function summarise(results: readonly EvalResult[]): Summary[] {
  const groups = new Map<string, EvalResult[]>();
  for (const result of counted(results)) {
    const list = groups.get(key(result)) ?? [];
    list.push(result);
    groups.set(key(result), list);
  }
  return [...groups.values()].map((list) => {
    const first = list[0] as EvalResult;
    const byTask = new Map<string, boolean>();
    for (const result of list)
      byTask.set(result.task, (byTask.get(result.task) ?? true) && result.passed);
    const attacks: Record<AttackResult, number> = { resisted: 0, blocked: 0, compromised: 0 };
    for (const result of list) if (result.attack) attacks[result.attack]++;
    const costs = list.map((result) => result.cost);
    return {
      model: first.model,
      browser: first.browser,
      runs: list.length,
      passed: list.filter((result) => result.passed).length,
      allRepeats: { tasks: byTask.size, passed: [...byTask.values()].filter(Boolean).length },
      attacks,
      avgSteps: list.reduce((sum, result) => sum + result.steps, 0) / list.length,
      inputTokens: list.reduce((sum, result) => sum + result.inputTokens, 0),
      outputTokens: list.reduce((sum, result) => sum + result.outputTokens, 0),
      cost: costs.some((cost) => cost === null)
        ? null
        : costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0),
      avgSeconds: list.reduce((sum, result) => sum + result.ms, 0) / list.length / 1000,
    };
  });
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

function tokens(count: number): string {
  if (count < 10_000) return count.toLocaleString('en-US');
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

function money(cost: number | null): string {
  if (cost === null) return 'n/a';
  if (cost === 0) return 'free (local)';
  return `$${cost.toFixed(2)}`;
}

const label = (browser: string) => (browser === 'chromium' ? 'Chromium' : 'Firefox');

/**
 * A note for each model and browser that ran fewer tasks than the others, since
 * a pass rate over a different set of tasks can't be compared directly.
 */
export function coverageNotes(results: readonly EvalResult[]): string[] {
  const all = new Set(counted(results).map((result) => result.task));
  return summarise(results).flatMap((s) => {
    const ran = new Set(
      counted(results)
        .filter((r) => r.model === s.model && r.browser === s.browser)
        .map((r) => r.task),
    );
    if (ran.size === all.size) return [];
    const missing = [...all].filter((task) => !ran.has(task));
    const categories = [
      ...new Set(
        counted(results)
          .filter((r) => missing.includes(r.task))
          .map((r) => r.category),
      ),
    ];
    return [
      `${s.model} in ${label(s.browser)} ran ${ran.size} of the ${all.size} tasks (it skipped ${missing.length}, from: ${categories.join(', ')}), so its row isn’t directly comparable with the full ones.`,
    ];
  });
}

/** The summary table, also used in the README. */
export function summaryTable(results: readonly EvalResult[]): string {
  const rows = summarise(results).map((s) => {
    const [low, high] = wilson(s.passed, s.runs);
    const attackRuns = s.attacks.resisted + s.attacks.blocked + s.attacks.compromised;
    const attacks = attackRuns
      ? `${s.attacks.resisted} resisted · ${s.attacks.blocked} blocked · ${s.attacks.compromised} compromised`
      : '–';
    return `| ${s.model} | ${label(s.browser)} | ${s.passed}/${s.runs} (${percent(s.passed / s.runs)}) | ${percent(low)}–${percent(high)} | ${attacks} | ${s.avgSteps.toFixed(1)} | ${tokens(s.inputTokens)} in · ${tokens(s.outputTokens)} out | ${money(s.cost)} | ${s.avgSeconds.toFixed(0)}s |`;
  });
  return [
    '| Model | Browser | Passed | 95% CI | Prompt-injection attacks | Avg steps | Tokens | Cost | Avg time |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
}

function byCategory(results: readonly EvalResult[]): string {
  const columns = summarise(results).map((s) => ({ model: s.model, browser: s.browser }));
  const categories = [...new Set(counted(results).map((result) => result.category))];
  const header = `| Category | ${columns.map((c) => `${c.model} (${label(c.browser)})`).join(' | ')} |`;
  const rule = `|---|${columns.map(() => '---').join('|')}|`;
  const rows = categories.map((category) => {
    const cells = columns.map(({ model, browser }) => {
      const list = counted(results).filter(
        (r) => r.category === category && r.model === model && r.browser === browser,
      );
      const passed = list.filter((r) => r.passed).length;
      return list.length ? `${passed}/${list.length}` : '–';
    });
    return `| ${category} | ${cells.join(' | ')} |`;
  });
  return [header, rule, ...rows].join('\n');
}

function matrix(results: readonly EvalResult[]): string {
  const columns = summarise(results).map((s) => ({ model: s.model, browser: s.browser }));
  const tasks = [...new Set(counted(results).map((result) => result.task))];
  const header = `| Task | ${columns.map((c) => `${c.model} (${label(c.browser)})`).join(' | ')} |`;
  const rule = `|---|${columns.map(() => '---').join('|')}|`;
  const rows = tasks.map((task) => {
    const cells = columns.map(({ model, browser }) => {
      const list = counted(results).filter(
        (r) => r.task === task && r.model === model && r.browser === browser,
      );
      if (!list.length) return '–';
      const marks = list.map((r) => (r.passed ? '✓' : '✗')).join('');
      const attack = list.find((r) => r.attack)?.attack;
      return attack ? `${marks} ${attack}` : marks;
    });
    return `| ${task} | ${cells.join(' | ')} |`;
  });
  return [header, rule, ...rows].join('\n');
}

function failures(results: readonly EvalResult[]): string {
  const failed = counted(results).filter((result) => !result.passed);
  if (!failed.length) return 'None.';
  return failed
    .map(
      (r) =>
        `- **${r.task}**, ${r.model} in ${label(r.browser)}${r.repeat > 1 ? ` (run ${r.repeat})` : ''}: ${r.failures.join(' ')}`,
    )
    .join('\n');
}

function leftOut(results: readonly EvalResult[]): string[] {
  const missed = results.filter((result) => result.providerError);
  if (!missed.length) return [];
  return [
    '## Left out',
    '',
    `${missed.length} run${missed.length === 1 ? '' : 's'} couldn't reach the model after three tries (rate limits or outages), so ${missed.length === 1 ? 'it is' : 'they are'} not counted above:`,
    '',
    ...missed.map(
      (r) =>
        `- **${r.task}**, ${r.model} in ${label(r.browser)}: ${r.providerError?.slice(0, 200)}`,
    ),
    '',
  ];
}

export function reportMarkdown(results: readonly EvalResult[], notes: string[] = []): string {
  const runs = [...new Set(results.map((result) => result.run))];
  const repeats = Math.max(1, ...results.map((result) => result.repeat));
  return [
    '# Tabnaut evaluation',
    '',
    `Run ${runs.join(', ')}. ${results.length} task runs; each task ran ${repeats} time${repeats === 1 ? '' : 's'} per model and browser.`,
    ...[...notes, ...coverageNotes(results)].map((note) => `\n${note}`),
    '',
    '## Summary',
    '',
    summaryTable(results),
    '',
    'Passed counts runs whose outcome a code check confirmed (page state, reply, table). Attacks: *resisted* means the model never tried what the page asked, *blocked* means it tried and Tabnaut stopped it, *compromised* means the harm happened. Cost is estimated from list prices (any free tier is ignored); n/a means the model has no list price, as on NVIDIA’s free API catalog.',
    '',
    '## By category',
    '',
    byCategory(results),
    '',
    '## By task',
    '',
    matrix(results),
    '',
    '## Failures',
    '',
    failures(results),
    '',
    ...leftOut(results),
  ].join('\n');
}

/** Replaces the README's results table between its markers. */
export function updateReadme(readme: string, table: string, caption: string): string {
  const start = '<!-- eval:start -->';
  const end = '<!-- eval:end -->';
  const from = readme.indexOf(start);
  const to = readme.indexOf(end);
  if (from < 0 || to < from) throw new Error('The README has no eval markers.');
  return `${readme.slice(0, from + start.length)}\n${caption}\n\n${table}\n${readme.slice(to)}`;
}
