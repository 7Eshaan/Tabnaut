// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { AgentOverlay } from '@/perception/agent-overlay';
import { confirmView, factsOf } from '@/safety/confirm-view';
import type { ConfirmRequest } from '@/safety/policy';

const request = (over: Partial<ConfirmRequest>): ConfirmRequest => ({
  step: 'Click button "Join"',
  site: 'shop.example',
  kind: 'submit',
  reason: 'This submits a form.',
  details: [],
  ...over,
});

describe('confirmView', () => {
  it('keeps Allow first for a form sent to the same site, or when every step asks', () => {
    for (const kind of ['submit', 'every'] as const) {
      expect(
        confirmView(request({ kind, details: ['Sends: Email', 'To: shop.example'] })),
      ).toMatchObject({ tier: 'routine', allow: 'Allow' });
    }
  });

  it('makes steps that are hard to undo consequential, and names what allowing does', () => {
    const cases: Array<[ConfirmRequest['kind'], string]> = [
      ['delete', 'Delete'],
      ['purchase', 'Pay'],
      ['publish', 'Send'],
      ['account', 'Approve'],
      ['download', 'Download'],
      ['effects', 'Go ahead'],
    ];
    for (const [kind, allow] of cases) {
      expect(confirmView(request({ kind }))).toMatchObject({ tier: 'consequential', allow });
    }
  });

  it('treats data going to another site as consequential, naming the site', () => {
    const data = request({
      kind: 'data',
      details: ['From: mail.example', 'To: collect.example', 'Data: “482913”'],
    });
    expect(confirmView(data)).toMatchObject({
      tier: 'consequential',
      allow: 'Send to collect.example',
    });
    // A form posted to a different site, or one that carries a password, is too.
    const crossSite = request({
      details: ['Sends: Email', 'To: other.example (a different site from this page)'],
    });
    expect(confirmView(crossSite)).toMatchObject({
      tier: 'consequential',
      allow: 'Send to other.example',
    });
    const password = request({ details: ['Sends: Password', 'Includes a password you entered'] });
    expect(confirmView(password).tier).toBe('consequential');
  });

  it('lists what, where and what’s sent as label–value pairs', () => {
    expect(
      factsOf(
        request({
          details: [
            'Sends: Email, Name',
            'To: other.example (a different site from this page)',
            'The site describes it as: “Books a trip.”',
            'Sends the form',
          ],
        }),
      ),
    ).toEqual([
      { term: 'Action', value: 'Click button "Join"' },
      { term: 'Site', value: 'shop.example' },
      { term: 'Sends', value: 'Email, Name' },
      { term: 'To', value: 'other.example', note: 'a different site from this page' },
      { term: 'Described as', value: '“Books a trip.”' },
      { term: 'Note', value: 'Sends the form' },
    ]);
  });
});

describe('AgentOverlay.hold', () => {
  it('keeps the element outlined until released, then tidies up', () => {
    document.body.innerHTML = '<button>Delete account</button>';
    const overlay = new AgentOverlay(document);
    const button = document.querySelector('button') as HTMLButtonElement;
    overlay.hold(button, 'Asking you · click', 'danger');
    expect(overlay.holding).toBe(true);
    expect(document.querySelector('tabnaut-agent')).not.toBeNull();
    overlay.release();
    expect(overlay.holding).toBe(false);
    // Nothing else was showing, so the overlay goes too.
    expect(document.querySelector('tabnaut-agent')).toBeNull();
    // Turning the working frame off lets go as well.
    overlay.hold(button, 'Asking you · click');
    overlay.setWorking('off');
    expect(overlay.holding).toBe(false);
  });

  it('clears the previous step’s highlight, so only the element asked about is outlined', () => {
    document.body.innerHTML = '<input type="checkbox"><button>Create account</button>';
    const overlay = new AgentOverlay(document);
    overlay.highlight(document.querySelector('input') as Element, 'click');
    overlay.hold(document.querySelector('button') as Element, 'Asking you · click');
    overlay.release();
    // Had the highlight been left to fade, the overlay would still be showing it.
    expect(document.querySelector('tabnaut-agent')).toBeNull();
  });
});
