import { describe, expect, it } from 'vitest';
import type { ActionFacts } from '@/perception/types';
import {
  allows,
  outsidePage,
  parseSite,
  refuseAction,
  refuseAddress,
  refuseBack,
  siteOf,
  sitesNote,
  unique,
  workflowSites,
} from '@/safety/task-sites';

describe('siteOf', () => {
  it('is the host without www., with the port only when the address names one', () => {
    expect(siteOf('https://www.github.com/acme/app')).toBe('github.com');
    expect(siteOf('http://github.com:80/')).toBe('github.com');
    expect(siteOf('https://docs.github.com/en')).toBe('docs.github.com');
    expect(siteOf('https://shop.example:8443/cart')).toBe('shop.example:8443');
    expect(siteOf('https://EXAMPLE.com./')).toBe('example.com');
  });

  it('calls every name for this computer localhost, keeping the port', () => {
    expect(siteOf('http://127.0.0.1:3000/')).toBe('localhost:3000');
    expect(siteOf('http://localhost:3000/x')).toBe('localhost:3000');
    expect(siteOf('http://app.localhost:3000/')).toBe('localhost:3000');
    expect(siteOf('http://[::1]:3000/')).toBe('localhost:3000');
    expect(siteOf('http://127.0.0.1:3001/')).toBe('localhost:3001');
  });

  it('has no site for addresses that aren’t web pages', () => {
    for (const url of [
      'about:blank',
      'javascript:void(0)',
      'data:text/html,hi',
      'mailto:a@b.c',
      '#top',
      '',
    ]) {
      expect(siteOf(url)).toBeNull();
    }
  });
});

describe('parseSite', () => {
  it('takes a host name, an address or a local server', () => {
    expect(parseSite('docs.github.com')).toBe('docs.github.com');
    expect(parseSite('  https://www.github.com/acme  ')).toBe('github.com');
    expect(parseSite('localhost:5173')).toBe('localhost:5173');
    expect(parseSite('127.0.0.1:8080')).toBe('localhost:8080');
    expect(parseSite('http://127.0.0.1:52000')).toBe('localhost:52000');
  });

  it('turns down what isn’t a site', () => {
    for (const text of [
      '',
      'github',
      'two words.com',
      'ftp://example.com',
      'javascript:alert(1)',
      'https://user:pw@example.com',
      'https://',
    ]) {
      expect(parseSite(text)).toBeNull();
    }
  });
});

describe('a task’s sites', () => {
  const set = ['github.com', 'docs.github.com', 'localhost:3000'];

  it('allows only its sites, and any site when the user chose that', () => {
    expect(allows(set, 'https://www.github.com/x')).toBe(true);
    expect(allows(set, 'http://127.0.0.1:3000/')).toBe(true);
    expect(allows(set, 'https://gist.github.com/')).toBe(false);
    expect(allows(set, 'http://localhost:3001/')).toBe(false);
    expect(allows(set, 'https://evil.example/')).toBe(false);
    expect(allows('any', 'https://evil.example/')).toBe(true);
    // Nothing to leave for: in-page links and blank frames.
    expect(allows(set, 'about:blank')).toBe(true);
  });

  it('refuses addresses, pages and going back outside them, saying which sites it may use', () => {
    expect(refuseAddress('https://github.com/a', set)).toBeNull();
    expect(refuseAddress('https://evil.example/?code=1', set)).toBe(
      "Refused: evil.example isn't one of this task's sites (github.com, docs.github.com, localhost:3000), so Tabnaut won't open it. Carry on with the task’s sites, or ask the user to add it to the task in the panel.",
    );
    expect(outsidePage('https://evil.example/', set)).toMatch(
      /^The tab is on evil\.example, which isn't one of this task's sites .* Tabnaut won't read it or act on it\./,
    );
    expect(refuseBack('https://evil.example/', set)).toMatch(
      /went forward again without reading it/,
    );
    expect(refuseAddress('https://evil.example/', 'any')).toBeNull();
  });

  it('refuses page actions whose frame, form or link is outside them', () => {
    const facts = (extra: Partial<ActionFacts>): ActionFacts => ({
      origin: 'https://github.com',
      ...extra,
    });
    expect(refuseAction(facts({}), set)).toBeNull();
    expect(refuseAction(facts({ origin: 'https://pay.example' }), set)).toMatch(
      /this part of the page comes from pay\.example/,
    );
    const submit = { method: 'post', search: false, fields: ['Email'], password: false };
    expect(
      refuseAction(facts({ submit: { ...submit, action: 'https://collect.example/x' } }), set),
    ).toMatch(
      /^Refused: this sends the form to collect\.example, which isn't one of this task's sites/,
    );
    expect(
      refuseAction(facts({ submit: { ...submit, action: 'https://github.com/x' } }), set),
    ).toBeNull();
    expect(
      refuseAction(facts({ link: { href: 'https://evil.example/', download: false } }), set),
    ).toMatch(/^Refused: this link goes to evil\.example/);
    expect(
      refuseAction(facts({ link: { href: 'javascript:void(0)', download: false } }), set),
    ).toBeNull();
    expect(
      refuseAction(facts({ link: { href: 'https://evil.example/', download: false } }), 'any'),
    ).toBeNull();
  });

  it('tells the model its sites, and nothing when it may use any', () => {
    expect(sitesNote(['github.com'])).toMatch(/^This task may use only these sites: github\.com\./);
    expect(sitesNote('any')).toBeNull();
  });
});

describe('workflowSites', () => {
  it('uses the sites a workflow saved', () => {
    expect(
      workflowSites({ sites: ['a.example'], startUrl: 'https://b.example/', steps: [] }),
    ).toEqual(['a.example']);
  });

  it('works them out for a workflow saved before site sets: its start and the pages it opens', () => {
    expect(
      workflowSites({
        startUrl: 'https://shop.example/',
        steps: [
          { tool: 'click', input: {} },
          { tool: 'navigate', input: { url: 'https://www.shop.example/cart' } },
          { tool: 'open_tab', input: { url: 'https://compare.example/x' } },
        ],
      }),
    ).toEqual(['shop.example', 'compare.example']);
  });

  it('drops blanks and repeats', () => {
    expect(unique(['a', null, 'b', 'a', undefined, ''])).toEqual(['a', 'b']);
  });
});
