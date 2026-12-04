import { test as base, expect } from '@playwright/test';
import { IdMap } from '../../src/perception/merge';
import { estimateTokens } from '../../src/perception/tokens';
import { type FixtureSite, startFixtureSite } from '../fixtures/site-server';
import { idOf, installReader, readPage, readText } from './perception-helpers';

/**
 * The page reader as shipped, run in plain Chromium and Firefox pages
 * against the fixture site. Closed shadow roots and cross-origin frames need
 * the extension; those are covered in the extension specs.
 */
const test = base.extend<object, { site: FixtureSite }>({
  site: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures must destructure their first argument.
    async ({}, use) => {
      const site = await startFixtureSite();
      await use(site);
      await site.close();
    },
    { scope: 'worker' },
  ],
});

test('a React form: names, values, states and stable IDs', async ({ page, site }) => {
  await page.goto(site.url('react-form.html'));
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  const ids = new IdMap();

  const { text } = await readPage(page, ids);
  expect(text).toContain('form "Sign up":');
  expect(text).toContain('textbox "Email" type=email required');
  expect(text).toContain('textbox "Password" type=password');
  expect(text).toContain('combobox "Country" value="India" options: India | United States');
  expect(text).toContain('| +4');
  expect(text).toContain('group "Plan":');
  expect(text).toMatch(/\[\d+\] radio "Free" checked/);
  expect(text).toContain('checkbox "Subscribe to the newsletter" unchecked');
  expect(text).toContain('button "Password tips" collapsed');
  expect(text).toContain('clickable "Need help?"');
  // Label text isn't repeated next to the field it names.
  expect(text).not.toMatch(/^\s*Full name$/m);

  const nameId = idOf(text, 'textbox "Full name"');
  await page.getByLabel('Full name').fill('Ada Lovelace');
  await page.getByLabel('Password', { exact: true }).fill('correct horse');
  await page.getByRole('button', { name: 'Create account' }).click();

  const after = await readPage(page, ids);
  expect(idOf(after.text, 'textbox "Full name"')).toBe(nameId);
  expect(after.text).toContain('textbox "Full name" value="Ada Lovelace"');
  expect(after.text).toContain('value="(filled, hidden)"');
  expect(after.text).not.toContain('correct horse');
  expect(after.text).toContain('Please enter your email address.');
  expect(after.text).toMatch(/textbox "Email" type=email required invalid/);
});

test('Vue custom widgets: combobox, listbox, switch, slider and date', async ({ page, site }) => {
  await page.goto(site.url('vue-form.html'));
  await expect(page.getByRole('heading', { name: 'Find a jacket' })).toBeVisible();

  const before = await readPage(page);
  expect(before.text).toContain('searchbox "Search products"');
  expect(before.text).toContain('combobox "Size" collapsed');
  expect(before.text).toContain('switch "In stock only" unchecked');
  expect(before.text).toContain('slider "Price limit" type=range value="50"');
  expect(before.text).toContain('textbox "Delivery date" type=date');

  await page.getByRole('combobox', { name: 'Size' }).click();
  await page.getByRole('switch', { name: 'In stock only' }).click();
  const after = await readPage(page);
  expect(after.text).toContain('combobox "Size" expanded');
  expect(after.text).toContain('listbox "Sizes":');
  expect(after.text).toMatch(/\[\d+\] option "Medium"/);
  expect(after.text).toContain('switch "In stock only" checked');
});

test('tables become rows, and a small budget keeps what is on screen', async ({ page, site }) => {
  await page.goto(site.url('table.html'));
  await expect(page.getByRole('row')).toHaveCount(41);

  const full = await readPage(page);
  expect(full.text).toContain('table "Orders":');
  expect(full.text).toContain('| Order | Date | Total | Actions |');
  expect(full.text).toMatch(
    /\| \[\d+\] link "#1001" → \/table\.html#order-1001 \| 2026-11-02 \| \$7\.50 \| \[\d+\] button "Cancel order 1001" \|/,
  );
  expect(full.formatted.controls).toEqual({ shown: 83, total: 83 });

  const small = await readPage(page, new IdMap(), 700);
  expect(small.formatted.tokens).toBeLessThanOrEqual(700);
  expect(small.text).toContain('#1001');
  expect(small.text).not.toContain('#1040');
  expect(small.text).toMatch(/… \d+ more not shown/);
  expect(small.text).toContain('Scroll to see more');
});

for (const kind of ['native', 'aria'] as const) {
  test(`only the ${kind} modal dialog is read while it is open`, async ({ page, site }) => {
    await page.goto(site.url(`modal.html?dialog=${kind}`));
    await expect(page.getByRole('dialog')).toBeVisible();
    const { text, page: snapshot } = await readPage(page);
    const name = kind === 'native' ? 'Confirm deletion' : 'Cookie preferences';
    expect(snapshot.modal).toBe(name);
    expect(text).toContain(`A modal dialog is open ("${name}")`);
    expect(text).toContain(`dialog "${name}" (modal):`);
    expect(text).not.toContain('Delete account');
    expect(text).not.toContain('Privacy settings');
  });
}

test('open shadow roots and slotted content are read', async ({ page, site }) => {
  await page.goto(site.url('shadow.html'));
  await expect(page.getByRole('button', { name: 'Claim offer' })).toBeVisible();
  const { text } = await readPage(page);
  expect(text).toContain('## Spring sale');
  expect(text).toContain('20% off everything this week.');
  expect(text).toContain('button "Claim offer"');
});

test('same-origin frames are read inline; cross-origin frames are marked', async ({
  page,
  site,
}) => {
  await page.goto(site.url('frames.html'));
  await expect(page.frameLocator('iframe[title="Address form"]').getByLabel('City')).toBeVisible();
  const { text } = await readPage(page);
  expect(text).toMatch(
    /iframe "Address form" \(127\.0\.0\.1:\d+\/frame-child\.html\):\n\s+form:\n\s+\[\d+\] textbox "Street"/,
  );
  expect(text).toContain('button "Save address"');
  expect(text).toMatch(/iframe "Payment" \(127\.0\.0\.1:\d+\/frame-child\.html\): not readable/);
  expect(text).toContain('button "Place order"');
});

test('hidden things stay hidden, secrets stay secret', async ({ page, site }) => {
  await page.goto(site.url('visibility.html'));
  const { text } = await readPage(page);
  for (const shown of [
    'button "Visible button"',
    'Visible child text',
    'checkbox "Accept terms" unchecked',
    'button "More info" collapsed',
    'Some inline text that belongs together.',
    'button "Far below"',
  ]) {
    expect(text).toContain(shown);
  }
  for (const hidden of [
    'Hidden by display',
    'Hidden by visibility',
    'Hidden attribute',
    'Aria hidden',
    'Inert button',
    'Zero size',
    'Transparent',
    'Skip to content',
    'Secret details',
    'Skipped content',
    'hunter2',
    '4242',
  ]) {
    expect(text).not.toContain(hidden);
  }
});

test('a very long page fits the budget, keeping the top of the page', async ({ page, site }) => {
  await page.goto(site.url('long.html'));
  await expect(page.getByRole('listitem')).toHaveCount(1500);
  const reading = await readPage(page);
  expect(reading.formatted.tokens).toBeLessThanOrEqual(6000);
  expect(estimateTokens(reading.text)).toBe(reading.formatted.tokens);
  expect(reading.text).toContain('link "Classic backpack 0"');
  expect(reading.text).not.toContain('#product-1499');
  expect(reading.text).toContain('Scroll to see more');
  expect(reading.frame.elapsedMs).toBeLessThan(2000);

  // Past the node limit only what's on screen is collected, so products near
  // the bottom still show up when scrolled to.
  for (const product of [701, 1495]) {
    await page.locator(`a[href="#product-${product}"]`).scrollIntoViewIfNeeded();
    const scrolled = await readPage(page);
    expect(scrolled.text).toContain(`→ /long.html#product-${product}\n`);
    expect(scrolled.text).toMatch(/scrolled to \d+px of \d+px|scrolled to the bottom/);
    expect(scrolled.formatted.tokens).toBeLessThanOrEqual(6000);
  }
});

test('readable text extracts the article and skips the boilerplate', async ({ page, site }) => {
  await page.goto(site.url('article.html'));
  const article = await readText(page);
  expect(article.isArticle).toBe(true);
  expect(article.title).toMatch(/^How astronauts sleep in space/);
  expect(article.byline).toBe('Ada Okafor');
  expect(article.text).toContain('## Why sleep is hard in orbit');
  expect(article.text).toContain('- Sixteen sunrises a day confuse the body clock');
  expect(article.text).toContain('> You get used to floating');
  expect(article.text).not.toContain('All rights reserved');
  expect(article.text).not.toContain('Subscribe');

  await page.goto(site.url('react-form.html'));
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  const form = await readText(page);
  expect(form.isArticle).toBe(false);
  expect(form.text).toContain('Create your account');
});

test('debug labels draw over controls and never appear in snapshots', async ({ page, site }) => {
  await page.goto(site.url('react-form.html'));
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  const { page: snapshot } = await readPage(page);
  const controls = snapshot.nodes.length;
  expect(controls).toBeGreaterThan(0);

  await installReader(page);
  const shown = await page.evaluate(() =>
    window.__tabnaut?.showLabels([
      [1, 1],
      [2, 2],
      [9, 9],
    ]),
  );
  expect(shown).toBe(3);
  await expect(page.locator('tabnaut-labels')).toHaveCount(1);
  // The overlay is in a closed shadow root: invisible to the page's own scripts.
  expect(
    await page.evaluate(() => document.querySelector('tabnaut-labels')?.shadowRoot),
  ).toBeNull();

  const again = await readPage(page);
  expect(again.text).not.toContain('tabnaut');

  await page.evaluate(() => window.__tabnaut?.hideLabels());
  await expect(page.locator('tabnaut-labels')).toHaveCount(0);
});
