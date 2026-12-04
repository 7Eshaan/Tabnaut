import { describe, expect, it } from 'vitest';
import { GECKO_ID } from '@/shared/ids';
import config from '../../wxt.config';

async function manifestFor(browser: 'chrome' | 'firefox') {
  if (typeof config.manifest !== 'function') throw new Error('Expected a manifest function');
  return config.manifest({
    browser,
    manifestVersion: 3,
    mode: 'production',
    command: 'build',
  });
}

describe('manifest config', () => {
  it('targets Manifest V3 for every browser', () => {
    expect(config.manifestVersion).toBe(3);
  });

  it('gives Firefox an add-on ID and an honest data collection declaration', async () => {
    const gecko = (await manifestFor('firefox')).browser_specific_settings?.gecko;
    expect(gecko?.id).toBe(GECKO_ID);
    expect(gecko?.data_collection_permissions?.required).toEqual(['websiteContent']);
    expect(gecko?.strict_min_version).toBe('140.0');
  });

  it('requires Chrome 148 for the browser namespace', async () => {
    const manifest = await manifestFor('chrome');
    expect(manifest.minimum_chrome_version).toBe('148');
    expect(manifest.browser_specific_settings).toBeUndefined();
  });

  it('asks for no host permissions yet', async () => {
    for (const browser of ['chrome', 'firefox'] as const) {
      const manifest = await manifestFor(browser);
      expect(manifest.host_permissions).toBeUndefined();
      expect(manifest.permissions).toEqual(['storage']);
    }
  });
});
