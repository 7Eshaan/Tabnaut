/**
 * Screenshots with numbered boxes, for models that can see images. The boxes
 * are drawn in the panel on a copy of the capture, never on the page.
 */
import type { PageSnapshot } from '@/perception/merge';
import { controlsOf } from './read-page';

const COLORS = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#e03131'];

/** Long edge of the returned image. Larger images cost more and rarely help. */
export const MAX_SCREENSHOT_EDGE = 1568;

export interface LabeledScreenshot {
  /** A `data:image/jpeg;base64,…` URL. */
  dataUrl: string;
  width: number;
  height: number;
  labels: number;
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [meta, base64 = ''] = dataUrl.split(',');
  const type = /data:([^;]+)/.exec(meta ?? '')?.[1] ?? 'image/png';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Draws labels for the snapshot's on-screen controls onto a captured image. */
export async function labelScreenshot(
  captureDataUrl: string,
  page: PageSnapshot,
): Promise<LabeledScreenshot> {
  const bitmap = await createImageBitmap(dataUrlToBlob(captureDataUrl));
  const scale = Math.min(1, MAX_SCREENSHOT_EDGE / Math.max(bitmap.width, bitmap.height));
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  // Page coordinates are CSS pixels; the capture is in device pixels.
  const ratio = (bitmap.width / Math.max(1, page.viewport.width)) * scale;

  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable.');
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  let labels = 0;
  const fontSize = Math.max(11, Math.round(12 * ratio));
  context.font = `600 ${fontSize}px system-ui, sans-serif`;
  context.textBaseline = 'top';
  context.lineWidth = Math.max(1.5, ratio * 1.5);
  for (const control of controlsOf(page.nodes)) {
    const { rect } = control;
    if (!control.inViewport || rect.width === 0 || rect.height === 0) continue;
    const x = rect.x * ratio;
    const y = rect.y * ratio;
    const color = COLORS[control.id % COLORS.length] as string;
    context.strokeStyle = color;
    context.strokeRect(x, y, rect.width * ratio, rect.height * ratio);
    const label = String(control.id);
    const labelWidth = context.measureText(label).width + 6;
    const labelY = y >= fontSize + 2 ? y - fontSize - 2 : y;
    context.fillStyle = color;
    context.fillRect(x, labelY, labelWidth, fontSize + 2);
    context.fillStyle = '#fff';
    context.fillText(label, x + 3, labelY + 1);
    labels++;
  }

  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  return { dataUrl: await blobToDataUrl(blob), width, height, labels };
}

/** Captures the visible part of the tab. The tab must be the active one in its window. */
export async function captureTab(windowId: number): Promise<string> {
  return browser.tabs.captureVisibleTab(windowId, { format: 'png' });
}
