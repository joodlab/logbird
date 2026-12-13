import { describe, expect, it } from 'vitest';
import {
  inviteLinkAnyEmailHelp,
  inviteLinkDialogDescription,
  inviteLinkPanelDescription,
  joinSignInNote,
  joinWhoCanJoin,
  loginIntro,
} from './signup-copy';

const createsAccount = /creates? (your|an) account/i;

describe('sign-up copy (#355)', () => {
  it('login promises account creation only when sign-up is open', () => {
    expect(loginIntro('open')).toMatch(/sign in or create an account/);
    expect(loginIntro('restricted')).not.toMatch(createsAccount);
    expect(loginIntro('restricted')).toMatch(/approved work email or an invitation/);
    expect(loginIntro(undefined)).not.toMatch(createsAccount);
  });

  it('a domain-less join link under restricted points outsiders at an email invitation', () => {
    expect(joinSignInNote('open', null)).toMatch(createsAccount);
    expect(joinSignInNote('restricted', null)).not.toMatch(createsAccount);
    expect(joinSignInNote('restricted', null)).toMatch(/email invitation/);
    expect(joinSignInNote(undefined, null)).not.toMatch(createsAccount);
    expect(joinWhoCanJoin('open')).toBe('Anyone with this link');
    expect(joinWhoCanJoin('restricted')).not.toMatch(/anyone/i);
  });

  it('a link limited to a domain approves that domain, so it still creates accounts', () => {
    expect(joinSignInNote('restricted', 'acme.logbird.test')).toMatch(createsAccount);
  });

  it('invite-link copy stops saying anyone can join under restricted', () => {
    for (const copy of [inviteLinkPanelDescription, inviteLinkDialogDescription, inviteLinkAnyEmailHelp]) {
      expect(copy('open')).toMatch(/^Any(one)? /);
      expect(copy('restricted')).not.toMatch(/^Any/);
    }
    expect(inviteLinkDialogDescription('restricted')).toMatch(/invite anyone else by email/);
  });
});
