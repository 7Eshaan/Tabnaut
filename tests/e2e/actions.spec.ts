import { test as base, expect, type Page } from '@playwright/test';
import { IdMap } from '../../src/perception/merge';
import type { ActionResult, PageAction } from '../../src/perception/types';
import { type FixtureSite, startFixtureSite } from '../fixtures/site-server';
import { idOf, readPage } from './perception-helpers';

/**
 * Page actions as shipped, run in plain Chromium and Firefox pages. Each test
 * reads the page, acts by element ID, and checks both what the page did and
 * what the action reported back (the agent's only way to see an effect).
 * Navigation, frames and full control need the extension; those are in the
 * extension specs.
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

/** A page action without its element ID (the test names the element by its line instead). */
type Unaddressed = PageAction extends infer A
  ? A extends PageAction
    ? Omit<A, 'id'>
    : never
  : never;

/** Reads the page and returns a function that acts on lines of it. */
async function reader(page: Page) {
  const ids = new IdMap();
  let text = '';
  const read = async () => {
    text = (await readPage(page, ids)).text;
    return text;
  };
  await read();
  const act = async (fragment: string | null, action: Unaddressed) => {
    let local: number | undefined;
    if (fragment !== null) {
      const ref = ids.resolve(idOf(text, fragment));
      if (!ref) throw new Error(`No element for ${fragment}`);
      local = ref.localId;
    }
    const full = { ...action, ...(local === undefined ? {} : { id: local }) } as PageAction;
    const result = await page.evaluate((value) => window.__tabnaut?.act(value) ?? null, full);
    if (!result) throw new Error('The reader is not installed.');
    return result as ActionResult;
  };
  return { act, read, text: () => text };
}

test('fills and submits a React form, reporting each change', async ({ page, site }) => {
  await page.goto(site.url('react-form.html'));
  const { act } = await reader(page);

  expect(await act('textbox "Full name"', { type: 'type', text: 'Ada' })).toMatchObject({
    ok: true,
    changed: true,
  });
  await act('textbox "Email"', { type: 'type', text: 'ada@example.com' });
  expect(await act('combobox "Country"', { type: 'select', option: 'japan' })).toMatchObject({
    ok: true,
    message: expect.stringContaining('Selected "Japan"'),
  });
  expect(await act('radio "Pro"', { type: 'click' })).toMatchObject({
    ok: true,
    message: expect.stringContaining('It is now checked.'),
  });
  expect(await act('checkbox "Subscribe', { type: 'click' })).toMatchObject({
    message: expect.stringContaining('It is now checked.'),
  });
  expect(await act('button "Password tips"', { type: 'click' })).toMatchObject({
    message: expect.stringContaining('It is now expanded.'),
  });

  // React saw every change through its own event handlers.
  const submitted = await act('button "Create account"', { type: 'click' });
  expect(submitted.message).toMatch(/The element is no longer on the page|The page updated/);
  await expect(page.getByRole('heading', { name: 'Welcome, Ada!' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText(
    'Email: ada@example.com · Country: Japan · Plan: pro · Newsletter: yes',
  );
});

test('never types into password fields, and refuses unknown IDs', async ({ page, site }) => {
  await page.goto(site.url('react-form.html'));
  const { act } = await reader(page);
  const refused = await act('textbox "Password"', { type: 'type', text: 'hunter2' });
  expect(refused).toMatchObject({ ok: false, changed: false });
  expect(refused.message).toContain('never types into password, payment or one-time-code fields');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');

  const missing = await page.evaluate(() => window.__tabnaut?.act({ type: 'click', id: 99_999 }));
  expect(missing?.ok).toBe(false);
  expect(missing?.message).toContain('no longer on the page');
});

test('explains choices that are not in a dropdown', async ({ page, site }) => {
  await page.goto(site.url('react-form.html'));
  const { act } = await reader(page);
  const result = await act('combobox "Country"', { type: 'select', option: 'Atlantis' });
  expect(result.ok).toBe(false);
  expect(result.message).toContain('Options: "India", "United States"');
});

test('works custom Vue widgets: combobox, switch and date', async ({ page, site }) => {
  await page.goto(site.url('vue-form.html'));
  const { act, read } = await reader(page);

  expect((await act('combobox "Size"', { type: 'click' })).message).toContain('expanded');
  await read();
  await act('option "Large"', { type: 'click' });
  await read();
  expect((await act('switch "In stock only"', { type: 'click' })).message).toContain(
    'It is now checked.',
  );
  expect(await act('searchbox "Search products"', { type: 'type', text: 'parka' })).toMatchObject({
    ok: true,
  });
  await act('button "Apply filters"', { type: 'click' });
  await expect(page.getByRole('status')).toHaveText('Showing Large jackets under $50');
  await expect(page.getByRole('searchbox')).toHaveValue('parka');
});

test('closes dialogs with buttons and with Escape', async ({ page, site }) => {
  await page.goto(site.url('modal.html?dialog=native'));
  const { act } = await reader(page);
  const pressed = await act(null, { type: 'press_key', key: 'Escape' });
  expect(pressed.message).toContain('The dialog closed.');
  expect(
    await page.evaluate(() => (document.getElementById('native') as HTMLDialogElement).open),
  ).toBe(false);

  await page.goto(site.url('modal.html?dialog=aria'));
  const aria = await reader(page);
  const result = await aria.act('button "Reject all"', { type: 'click' });
  expect(result.message).toContain('The dialog closed.');
  await expect(page.getByRole('status')).toHaveText('Cookies: rejected');
});

test('types into a rich-text editor and drives a combobox by keyboard', async ({ page, site }) => {
  await page.goto(site.url('widgets.html'));
  const { act, read } = await reader(page);

  await act('textbox "Team notes"', { type: 'type', text: 'Ship it on Friday' });
  await expect(page.locator('#notes')).toHaveText('Ship it on Friday');
  await expect(page.locator('#notes-count')).toHaveText('17 characters');

  await act('combobox "Office city"', { type: 'press_key', key: 'ArrowDown' });
  await act('combobox "Office city"', { type: 'press_key', key: 'ArrowDown' });
  await act('combobox "Office city"', { type: 'press_key', key: 'Enter' });
  await expect(page.locator('#city')).toHaveText('Nairobi');

  await act('button "Show tips"', { type: 'click' });
  await read();
  const escaped = await act(null, { type: 'press_key', key: 'Escape' });
  expect(escaped.changed).toBe(true);
  await expect(page.locator('#tips')).toBeHidden();
});

test('notes when something covers the target, and reports clicks that do nothing', async ({
  page,
  site,
}) => {
  await page.goto(site.url('widgets.html'));
  const { act, read } = await reader(page);

  const covered = await act('button "Save settings"', { type: 'click' });
  expect(covered.message).toContain('was on top of it');
  expect(covered.message).toContain('Cookie notice');

  await act('tab "Advanced"', { type: 'click' });
  await read();
  // This button ignores script-made clicks; the agent is told nothing happened.
  const ignored = await act('button "Confirm with a real click"', { type: 'click' });
  expect(ignored).toMatchObject({ ok: true, changed: false });
  expect(ignored.message).toContain('Nothing visible changed.');
});

test('scrolls the page and knows when it reaches the end', async ({ page, site }) => {
  await page.goto(site.url('long.html'));
  const { act } = await reader(page);
  const down = await act(null, { type: 'scroll', direction: 'down' });
  expect(down.message).toMatch(/Scrolled the page down; now \d+% of the way down\./);
  await act(null, { type: 'scroll', direction: 'bottom' });
  const again = await act(null, { type: 'scroll', direction: 'down' });
  expect(again).toEqual({
    ok: true,
    changed: false,
    message: 'Already at the bottom of the page.',
  });
});

test('moves focus with Tab and submits forms with Enter', async ({ page, site }) => {
  await page.goto(site.url('react-form.html'));
  const { act } = await reader(page);
  await act('textbox "Full name"', { type: 'type', text: 'Grace' });
  await act(null, { type: 'press_key', key: 'Tab' });
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('email');
  await act('textbox "Email"', { type: 'type', text: 'grace@example.com' });
  await act('textbox "Email"', { type: 'press_key', key: 'Enter' });
  await expect(page.getByRole('heading', { name: 'Welcome, Grace!' })).toBeVisible();
});
