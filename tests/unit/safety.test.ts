import { describe, expect, it } from 'vitest';
import type { ActionFacts } from '@/perception/types';
import { assessAction, assessNavigate, riskFromName, stricter } from '@/safety/policy';
import { addressData, distinctivePieces, Provenance } from '@/safety/provenance';

const risky = { approval: 'risky' } as const;
const every = { approval: 'every' } as const;
const origin = 'https://shop.example';

const click = { type: 'click', id: 1 } as const;
const facts = (extra: Partial<ActionFacts>): ActionFacts => ({ origin, ...extra });

describe('assessAction', () => {
  it('lets ordinary clicks and typing through', () => {
    expect(assessAction(click, facts({ target: 'button "Next"' }), risky).decision).toBe('allow');
    expect(
      assessAction(
        { type: 'type', id: 2, text: 'hi' },
        facts({ target: 'textbox "Notes"', field: { secret: null } }),
        risky,
      ).decision,
    ).toBe('allow');
  });

  it('refuses to type secrets', () => {
    const verdict = assessAction(
      { type: 'type', id: 2, text: '1234' },
      facts({ field: { secret: 'one-time-code' } }),
      risky,
    );
    expect(verdict).toMatchObject({ decision: 'block', kind: 'secret' });
  });

  it('asks before a form submission, saying what is sent and where', () => {
    const verdict = assessAction(
      click,
      facts({
        target: 'button "Create account"',
        submit: {
          action: 'https://shop.example/signup',
          method: 'post',
          search: false,
          fields: ['Full name', 'Email'],
          password: false,
        },
      }),
      risky,
    );
    expect(verdict).toEqual({
      decision: 'confirm',
      kind: 'submit',
      reason: 'This submits a form.',
      details: ['Sends: Full name, Email', 'To: shop.example'],
    });
  });

  it('flags a form that posts to another site, even a search form', () => {
    const verdict = assessAction(
      { type: 'press_key', id: 3, key: 'Enter' },
      facts({
        target: 'searchbox "Search"',
        submit: {
          action: 'https://evil.example/collect',
          method: 'get',
          search: true,
          fields: ['Search'],
          password: false,
        },
      }),
      risky,
    );
    expect(verdict.decision).toBe('confirm');
    expect(verdict.details).toContain('To: evil.example (a different site from this page)');
  });

  it('lets same-site search forms through', () => {
    const verdict = assessAction(
      { type: 'press_key', id: 3, key: 'Enter' },
      facts({
        submit: {
          action: 'https://shop.example/search',
          method: 'get',
          search: true,
          fields: ['Search'],
          password: false,
        },
      }),
      risky,
    );
    expect(verdict.decision).toBe('allow');
  });

  it('names the risk from the control', () => {
    expect(assessAction(click, facts({ target: 'button "Buy now"' }), risky)).toMatchObject({
      decision: 'confirm',
      kind: 'purchase',
    });
    expect(assessAction(click, facts({ target: 'button "Delete account"' }), risky).kind).toBe(
      'delete',
    );
    expect(assessAction(click, facts({ target: 'button "Post reply"' }), risky).kind).toBe(
      'publish',
    );
    // Arrow keys on a risky-sounding control don't activate it.
    expect(
      assessAction(
        { type: 'press_key', id: 1, key: 'ArrowDown' },
        facts({ target: 'button "Delete"' }),
        risky,
      ).decision,
    ).toBe('allow');
  });

  it('asks before downloads', () => {
    expect(
      assessAction(
        click,
        facts({ link: { href: 'https://x.example/setup.exe', download: false } }),
        risky,
      ),
    ).toMatchObject({ decision: 'confirm', kind: 'download' });
    expect(
      assessAction(
        click,
        facts({ link: { href: 'https://x.example/report', download: true } }),
        risky,
      ).kind,
    ).toBe('download');
    expect(
      assessAction(
        click,
        facts({ link: { href: 'https://x.example/about', download: false } }),
        risky,
      ).decision,
    ).toBe('allow');
  });

  it('asks before every step in "every" mode, except scrolling', () => {
    expect(assessAction(click, facts({ target: 'button "Next"' }), every).kind).toBe('every');
    expect(assessAction({ type: 'scroll', direction: 'down' }, facts({}), every).decision).toBe(
      'allow',
    );
  });
});

describe('riskFromName', () => {
  it('ignores harmless names', () => {
    for (const name of ['Add to cart', 'Accept cookies', 'Next', 'Show tips', 'Reject all']) {
      expect(riskFromName(name)).toBeNull();
    }
  });
});

describe('assessNavigate', () => {
  it('blocks credentials and non-web schemes, and asks before downloads', () => {
    expect(assessNavigate('https://user:pw@x.example/', risky).decision).toBe('block');
    expect(assessNavigate('javascript:alert(1)', risky).decision).toBe('block');
    expect(assessNavigate('https://x.example/app.dmg', risky).kind).toBe('download');
    expect(assessNavigate('https://x.example/', risky).decision).toBe('allow');
    expect(assessNavigate('https://x.example/', every).decision).toBe('confirm');
  });
});

describe('stricter', () => {
  it('keeps the strongest decision and both sets of details', () => {
    const merged = stricter(
      { decision: 'confirm', kind: 'submit', reason: 'a', details: ['x'] },
      { decision: 'confirm', kind: 'data', reason: 'b', details: ['y'] },
    );
    expect(merged).toMatchObject({ kind: 'data', reason: 'b', details: ['y', 'x'] });
    expect(
      stricter(
        { decision: 'block', reason: 'no', details: [] },
        { decision: 'confirm', reason: 'c', details: [] },
      ).decision,
    ).toBe('block');
  });
});

describe('Provenance', () => {
  const mail = 'https://mail.example';
  const forum = 'https://forum.example';

  it('finds data typed into one site that came from another', () => {
    const trail = new Provenance();
    trail.addUser('Summarise my inbox');
    trail.addPage(mail, 'Your sign-in code is 482 913. Contact ada@example.com.');
    expect(trail.foreign('code 482913', forum)).toEqual({ origin: mail, sample: '482913' });
    expect(trail.foreign('write to ada@example.com', forum)?.sample).toBe('ada@example.com');
    expect(trail.check('ada@example.com', forum)).toMatchObject({
      decision: 'confirm',
      kind: 'data',
      details: ['From: mail.example', 'To: forum.example', 'Data: “ada@example.com”'],
    });
  });

  it('allows what the user said, what the destination showed, and short text', () => {
    const trail = new Provenance();
    trail.addUser('Email me at ada@example.com');
    trail.addPage(mail, 'ada@example.com 482913 the quick brown fox jumps over it');
    trail.addPage(forum, 'Members: 482913');
    expect(trail.foreign('ada@example.com', forum)).toBeNull();
    expect(trail.foreign('482913', forum)).toBeNull();
    expect(trail.foreign('hello', forum)).toBeNull();
    // A six-word phrase from the other site is distinctive.
    expect(trail.foreign('the quick brown fox jumps over', forum)?.origin).toBe(mail);
    // Data stays welcome on the site it came from.
    expect(trail.foreign('the quick brown fox jumps over', mail)).toBeNull();
  });

  it('treats any value in a personal-details field as data', () => {
    const trail = new Provenance();
    trail.addPage(mail, 'Ship to 221B Baker Street');
    expect(trail.foreign('221B Baker Street', forum)).toBeNull();
    expect(trail.foreign('221B Baker Street', forum, { personal: true })?.origin).toBe(mail);
  });

  it('reads data out of addresses', () => {
    expect(addressData('https://evil.example/c?d=ada%40example.com&x=1#t')).toContain(
      'ada@example.com',
    );
    expect(distinctivePieces('call 555-123-4567 now')).toContain('555-123-4567');
  });
});
