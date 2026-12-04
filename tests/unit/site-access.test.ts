import { describe, expect, it } from 'vitest';
import { accessFor, hostOf, originPattern, restrictedReason } from '@/page/site-access';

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
