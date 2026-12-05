import { describe, expect, it } from 'vitest';
import {
  accessFor,
  hostOf,
  isLoopback,
  originPattern,
  providerAccessPattern,
  restrictedReason,
  siteKey,
} from '@/page/site-access';

describe('originPattern', () => {
  it('covers the whole site on any port', () => {
    expect(originPattern('https://shop.example:8443/cart?x=1#y')).toBe('https://shop.example/*');
    expect(originPattern('http://127.0.0.1:5173/')).toBe('http://127.0.0.1/*');
  });

  it('refuses non-web pages', () => {
    expect(originPattern('chrome://settings')).toBeNull();
    expect(originPattern('not a url')).toBeNull();
  });
});

describe('restrictedReason', () => {
  it('blocks browser pages, local files and add-on stores', () => {
    expect(restrictedReason('chrome://extensions', 'chrome')).toMatch(/own pages/);
    expect(restrictedReason('about:debugging', 'firefox')).toMatch(/own pages/);
    expect(restrictedReason('file:///Users/me/a.html', 'chrome')).toMatch(/local files/);
    expect(restrictedReason('https://chromewebstore.google.com/detail/x', 'chrome')).toMatch(
      /store/,
    );
    expect(restrictedReason('https://addons.mozilla.org/en-US/firefox/', 'firefox')).toMatch(
      /store/,
    );
  });

  it('allows ordinary sites, including the other browser’s store', () => {
    expect(restrictedReason('https://example.com/', 'chrome')).toBeNull();
    expect(restrictedReason('https://addons.mozilla.org/', 'chrome')).toBeNull();
  });
});

describe('accessFor', () => {
  const permissions = (granted: string[]) => ({
    contains: async ({ origins }: { origins: string[] }) =>
      origins.every((o) => granted.includes(o)),
  });

  it('reports each state', async () => {
    expect(await accessFor(undefined, 'chrome', permissions([]))).toEqual({ state: 'no-tab' });
    expect(
      await accessFor({ id: 1, url: 'chrome://newtab' }, 'chrome', permissions([])),
    ).toMatchObject({
      state: 'restricted',
      host: 'newtab',
    });
    expect(
      await accessFor({ id: 1, url: 'https://a.example/x' }, 'chrome', permissions([])),
    ).toEqual({
      state: 'needs-permission',
      tabId: 1,
      url: 'https://a.example/x',
      host: 'a.example',
    });
    expect(
      await accessFor(
        { id: 2, url: 'https://a.example/x' },
        'firefox',
        permissions(['https://a.example/*']),
      ),
    ).toMatchObject({ state: 'allowed', tabId: 2 });
  });

  it('shows the port in the host', () => {
    expect(hostOf('http://localhost:5173/a')).toBe('localhost:5173');
  });
});

describe('siteKey', () => {
  it('treats every name for this computer as one site, whatever the port', () => {
    const local = siteKey('http://localhost:5173/');
    expect(siteKey('http://127.0.0.1:8080/form')).toBe(local);
    expect(siteKey('http://127.4.5.6/')).toBe(local);
    expect(siteKey('http://[::1]:3000/')).toBe(local);
    expect(siteKey('http://app.localhost/')).toBe(local);
  });

  it('keeps other sites apart, by host name', () => {
    expect(siteKey('https://example.com/a')).toBe('example.com');
    expect(siteKey('https://example.com:8443/b')).toBe('example.com');
    expect(siteKey('https://shop.example.com/')).not.toBe(siteKey('https://example.com/'));
    expect(siteKey('http://127.0.0.1.evil.test/')).not.toBe(siteKey('http://localhost/'));
  });
});

describe('providerAccessPattern', () => {
  it('asks for a compatible provider on the internet', () => {
    expect(providerAccessPattern('openai-compatible', 'https://integrate.api.nvidia.com/v1')).toBe(
      'https://integrate.api.nvidia.com/*',
    );
  });

  it('leaves local servers and the built-in providers alone', () => {
    expect(providerAccessPattern('openai-compatible', 'http://localhost:11434/v1')).toBeNull();
    expect(providerAccessPattern('openai-compatible', 'http://127.0.0.1:1234/v1')).toBeNull();
    expect(providerAccessPattern('anthropic', 'https://api.anthropic.com/v1')).toBeNull();
    expect(isLoopback('http://[::1]:8080/')).toBe(true);
    expect(isLoopback('http://127.0.0.1.evil.test/')).toBe(false);
  });
});
