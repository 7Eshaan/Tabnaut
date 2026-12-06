import { describe, expect, it } from 'vitest';
import { GECKO_ID } from '@/shared/ids';
import config from '../../wxt.config';
import { LIVE_HOSTS } from '../eval/tasks';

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

  it('asks for page access per site at runtime, never at install', async () => {
    for (const browser of ['chrome', 'firefox'] as const) {
      const manifest = await manifestFor(browser);
      expect(manifest.host_permissions).toBeUndefined();
      // Chrome also asks for the debugger, for full control (ADR 0031). Tabnaut attaches it only to
      // a running task's tabs, after the same per-site checks as everything else.
      const extra = browser === 'chrome' ? ['debugger'] : [];
      expect(manifest.permissions).toEqual(['storage', 'scripting', 'tabs', 'tabGroups', ...extra]);
      expect(manifest.optional_host_permissions).toEqual(['<all_urls>']);
      expect(manifest.content_scripts).toBeUndefined();
    }
  });

  it('lets only e2e builds read the local test servers', async () => {
    if (typeof config.manifest !== 'function') throw new Error('Expected a manifest function');
    const manifest = await config.manifest({
      browser: 'chrome',
      manifestVersion: 3,
      mode: 'e2e',
      command: 'build',
    });
    expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*']);
    // ...and, like every Chrome build, Chrome's debugger, for full control.
    expect(manifest.permissions).toContain('debugger');
  });

  it('lets eval builds read only the local servers and the live tasks’ sites', async () => {
    if (typeof config.manifest !== 'function') throw new Error('Expected a manifest function');
    const manifest = await config.manifest({
      browser: 'firefox',
      manifestVersion: 3,
      mode: 'eval',
      command: 'build',
    });
    const hosts = (manifest.host_permissions ?? []).map((pattern) => new URL(pattern).hostname);
    expect(hosts.sort()).toEqual(['127.0.0.1', ...LIVE_HOSTS].sort());
    expect(config.zip?.excludeSources).toContain('eval/results/**');
  });

  it('lets media builds read only the demo sites', async () => {
    if (typeof config.manifest !== 'function') throw new Error('Expected a manifest function');
    const manifest = await config.manifest({
      browser: 'chrome',
      manifestVersion: 3,
      mode: 'media',
      command: 'build',
    });
    expect(manifest.host_permissions).toEqual(['http://*.test/*']);
    expect(manifest.permissions).not.toContain('debugger');
  });

  it('asks for the debugger in Chrome builds only, for full control', async () => {
    expect((await manifestFor('chrome')).permissions).toContain('debugger');
    expect((await manifestFor('firefox')).permissions).not.toContain('debugger');
  });

  it('keeps local-only files out of the sources zip Mozilla reviews', () => {
    expect(config.zip?.excludeSources).toEqual(
      expect.arrayContaining(['docs/**', '.claude/**', '**/CLAUDE*.md']),
    );
  });
});
