import { describe, expect, it } from 'vitest';
import type { ActionFacts } from '@/perception/types';
import { factsDigest } from '@/safety/digest';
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

  it('treats Enter and Space as clicks, whatever the modifier keys', () => {
    const named = facts({ target: 'button "Delete account"' });
    for (const key of ['Enter', 'Return', 'Space', 'Spacebar', 'Shift+Space', 'Control+Enter']) {
      expect(assessAction({ type: 'press_key', id: 1, key }, named, risky).kind, key).toBe(
        'delete',
      );
    }
  });

  it('asks before Ctrl+Enter or Cmd+Enter, which send in many apps', () => {
    // A name that says nothing on its own ("Reply" would already ask).
    const reply = facts({ target: 'textbox "Message"' });
    for (const key of ['Control+Enter', 'Meta+Enter', 'Cmd+Enter']) {
      expect(assessAction({ type: 'press_key', id: 1, key }, reply, risky), key).toMatchObject({
        decision: 'confirm',
        kind: 'publish',
      });
    }
    expect(
      assessAction({ type: 'press_key', id: 1, key: 'Shift+Enter' }, reply, risky).decision,
    ).toBe('allow');
    // A search box on the same site can still be submitted with it.
    const search = facts({
      submit: {
        action: 'https://shop.example/search',
        method: 'get',
        search: true,
        fields: ['Search'],
        password: false,
      },
    });
    expect(
      assessAction({ type: 'press_key', id: 1, key: 'Control+Enter' }, search, risky).decision,
    ).toBe('allow');
  });

  it('refuses key presses that type or paste into a secret field', () => {
    const otp = facts({ field: { secret: 'one-time-code' } });
    for (const pressed of ['text', 'paste'] as const) {
      expect(
        assessAction({ type: 'press_key', id: 2, key: '4' }, { ...otp, pressed }, risky),
      ).toMatchObject({ decision: 'block', kind: 'secret' });
    }
    // Moving around in the field, or submitting it, isn't typing.
    expect(assessAction({ type: 'press_key', id: 2, key: 'ArrowLeft' }, otp, risky).decision).toBe(
      'allow',
    );
  });

  it('asks before pasting from the clipboard', () => {
    expect(
      assessAction(
        { type: 'press_key', id: 2, key: 'Control+v' },
        facts({ pressed: 'paste', field: { secret: null } }),
        risky,
      ),
    ).toMatchObject({ decision: 'confirm', kind: 'data' });
  });

  it('reads risk from the accessible name when the short label has none', () => {
    // `<input type="button" value="Delete account">`: the short label is just "input".
    expect(
      assessAction(click, facts({ target: 'input', name: 'Delete account' }), risky).kind,
    ).toBe('delete');
    expect(
      assessAction(click, facts({ target: 'button', name: 'Remove all files' }), risky).kind,
    ).toBe('delete');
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

describe('factsDigest', () => {
  const form = (action: string) => ({
    action,
    method: 'post',
    search: false,
    fields: ['Email'],
    password: false,
  });

  it('ignores changes that don’t matter to the decision', () => {
    const before = facts({ target: 'button "Resend code (29s)"', name: 'Resend code (29s)' });
    const after = facts({ target: 'button "Resend code (28s)"', name: 'Resend code (28s)' });
    expect(factsDigest(after)).toBe(factsDigest(before));
    expect(factsDigest(facts({ submit: form('https://shop.example/a?x=1') }))).toBe(
      factsDigest(facts({ submit: form('https://shop.example/b') })),
    );
  });

  it('changes when the risk, the destination or the field changes', () => {
    const base = facts({ name: 'Save draft', submit: form('https://shop.example/save') });
    const digest = factsDigest(base);
    expect(factsDigest({ ...base, name: 'Delete account' })).not.toBe(digest);
    expect(factsDigest({ ...base, submit: form('https://evil.example/save') })).not.toBe(digest);
    expect(factsDigest({ ...base, field: { secret: 'password' } })).not.toBe(digest);
    expect(factsDigest({ ...base, pressed: 'submit' })).not.toBe(digest);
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

  it('finds data typed in pieces once the pieces are put together', () => {
    const trail = new Provenance();
    trail.addPage(mail, 'Your sign-in code is 482913.');
    // Each piece alone is too short to recognise...
    expect(trail.foreign('My code is 482', forum)).toBeNull();
    expect(trail.foreign('913', forum)).toBeNull();
    // ...so the host also checks what the field holds afterwards.
    expect(trail.foreign('My code is 482913', forum)?.sample).toBe('482913');
  });

  it('saves what it knows, cutting each site to its newest text when it must', () => {
    const provenance = new Provenance();
    provenance.addUser('my email is ada@example.com');
    provenance.addPage('https://bank.example', `old ${'filler '.repeat(500)} code 482913`);
    const restored = Provenance.restore(provenance.save());
    expect(restored.foreign('482913', 'https://evil.example')?.origin).toBe('https://bank.example');
    expect(restored.foreign('ada@example.com', 'https://evil.example')).toBeNull();
    const cut = provenance.save(400);
    expect(cut.sites[0]?.[1].length).toBeLessThanOrEqual(400);
    expect(cut.sites[0]?.[1]).toContain('482913');
    // Anything unreadable is ignored, not trusted.
    expect(Provenance.restore({ user: 3, sites: 'x' } as never).foreign('482913', 'x')).toBeNull();
  });

  it('remembers which site a reply’s data came from, for later tasks', () => {
    const provenance = new Provenance();
    provenance.addUser('What is my balance at bank.example?');
    provenance.addPage('https://bank.example', 'Balance $4,210.55 on account 99812345');
    const sources = provenance.sourcesOf('Your balance is $4,210.55 on account 99812345.');
    expect(sources).toEqual({ 'https://bank.example': ['99812345'] });

    // The next task in the chat starts afresh, but knows where that number came from.
    const later = new Provenance();
    for (const [origin, pieces] of Object.entries(sources))
      later.addPage(origin, pieces.join('\n'));
    expect(later.check('99812345', 'https://evil.example')).toMatchObject({
      decision: 'confirm',
      kind: 'data',
    });
  });

  it('reads data out of addresses', () => {
    expect(addressData('https://evil.example/c?d=ada%40example.com&x=1#t')).toContain(
      'ada@example.com',
    );
    expect(distinctivePieces('call 555-123-4567 now')).toContain('555-123-4567');
  });
});
