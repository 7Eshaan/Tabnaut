import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { DEFAULT_SNAPSHOT_BUDGET } from '../../src/perception/format';
import { estimateTokens } from '../../src/perception/tokens';
import { readPage, readText } from '../e2e/perception-helpers';

/**
 * Measures snapshots of live public pages: do they fit the budget, and how
 * much of each page fits? Opt-in (`pnpm measure:pages`) because live sites
 * change and need the network; results go to test-results/real-world.md.
 */
const PAGES = [
  'https://en.wikipedia.org/wiki/International_Space_Station',
  'https://github.com/mozilla/readability',
  'https://developer.mozilla.org/en-US/docs/Web/API/Element/checkVisibility',
  'https://news.ycombinator.com/',
  'https://www.bbc.com/news',
  'https://www.gov.uk/',
  'https://www.python.org/',
  'https://www.npmjs.com/package/ai',
  'https://stackoverflow.com/questions',
  'https://www.amazon.com/s?k=backpack',
];

interface Row {
  url: string;
  tokens: number;
  controls: string;
  texts: string;
  ms: number;
  textTokens: number;
  article: boolean;
}

const rows: Row[] = [];

test.use({ bypassCSP: true, viewport: { width: 1280, height: 800 } });
test.describe.configure({ mode: 'serial' });

for (const url of PAGES) {
  test(url, async ({ page }) => {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    test.skip(!response || response.status() >= 400, `HTTP ${response?.status()}`);
    await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(1500);

    const reading = await readPage(page);
    const text = await readText(page);
    rows.push({
      url,
      tokens: reading.formatted.tokens,
      controls: `${reading.formatted.controls.shown}/${reading.formatted.controls.total}`,
      texts: `${reading.formatted.texts.shown}/${reading.formatted.texts.total}`,
      ms: reading.frame.elapsedMs,
      textTokens: estimateTokens(text.text),
      article: text.isArticle,
    });
    expect(reading.formatted.tokens).toBeLessThanOrEqual(DEFAULT_SNAPSHOT_BUDGET);
  });
}

test.afterAll(() => {
  const lines = [
    `Snapshot budget: ${DEFAULT_SNAPSHOT_BUDGET} tokens (estimated at 3.5 characters per token)`,
    '',
    '| Page | Snapshot tokens | Controls shown | Text blocks shown | Walk (ms) | Full text tokens | Article |',
    '|---|---|---|---|---|---|---|',
    ...rows.map(
      (row) =>
        `| ${row.url} | ${row.tokens} | ${row.controls} | ${row.texts} | ${row.ms} | ${row.textTokens} | ${row.article ? 'yes' : 'no'} |`,
    ),
  ];
  writeFileSync('test-results/real-world.md', `${lines.join('\n')}\n`);
  console.log(`\n${lines.join('\n')}`);
});
