/**
 * Renders src/assets/icon.svg to the PNG sizes the manifests use
 * (public/icon/<size>.png, picked up automatically by WXT).
 *
 * Usage: pnpm icons   (needs `pnpm exec playwright install chromium` once)
 */
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const SIZES = [16, 32, 48, 96, 128];
const svg = await readFile(new URL('../src/assets/icon.svg', import.meta.url), 'utf8');

const browser = await chromium.launch();
try {
  for (const size of SIZES) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
    );
    const path = new URL(`../public/icon/${size}.png`, import.meta.url).pathname;
    await page.screenshot({ path, omitBackground: true });
    await page.close();
    console.log(`wrote public/icon/${size}.png`);
  }
} finally {
  await browser.close();
}
