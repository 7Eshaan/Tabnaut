import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { type FormattedSnapshot, formatSnapshot } from '../../src/perception/format';
import { IdMap, mergeFrames, type PageSnapshot } from '../../src/perception/merge';
import type { FrameSnapshot, ReadableText } from '../../src/perception/types';
import { builtExtension } from './paths';

/** The page reader exactly as shipped in the extension. */
export const perceptionScript = () => join(builtExtension('chrome-mv3-e2e'), 'perception.js');

declare global {
  interface Window {
    __tabnaut?: import('../../src/perception/types').PerceptionApi;
  }
}

export async function installReader(page: Page): Promise<void> {
  await page.addScriptTag({ path: perceptionScript() });
}

export interface Reading {
  frame: FrameSnapshot;
  page: PageSnapshot;
  formatted: FormattedSnapshot;
  text: string;
}

/** Reads the top frame the way the panel does (without cross-origin frames). */
export async function readPage(page: Page, ids = new IdMap(), budget?: number): Promise<Reading> {
  await installReader(page);
  const frame = await page.evaluate(() => window.__tabnaut?.snapshot() ?? null);
  if (!frame) throw new Error('The reader returned nothing for the top frame.');
  const merged = mergeFrames([{ frameId: 0, snapshot: frame }], ids);
  const formatted = formatSnapshot(merged, budget);
  return { frame, page: merged, formatted, text: formatted.text };
}

export async function readText(page: Page): Promise<ReadableText> {
  await installReader(page);
  const result = await page.evaluate(() => window.__tabnaut?.readable() ?? null);
  if (!result) throw new Error('No readable text.');
  return result;
}

/** The ID shown for the line that contains `fragment`. */
export function idOf(text: string, fragment: string): number {
  const line = text.split('\n').find((candidate) => candidate.includes(fragment));
  const match = line && /\[(\d+)\]/.exec(line);
  if (!match) throw new Error(`No control line containing ${fragment}\n\n${text}`);
  return Number(match[1]);
}
