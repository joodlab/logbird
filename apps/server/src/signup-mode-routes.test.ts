import { parseSignupDomains } from '@logbird/auth/signup-policy';
import { routes, signupModeResponseSchema } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { signupModeFor } from './signup-mode-routes';

const open = { mode: 'open' as const, domains: parseSignupDomains('') };
const restricted = { mode: 'restricted' as const, domains: parseSignupDomains('approved.logbird.test') };

describe('sign-up mode (#355)', () => {
  it('is a public contract route', () => {
    expect(routes.signupMode).toEqual({ method: 'GET', path: '/api/signup-mode', auth: 'none' });
  });

  it('reports only the mode when signed out', () => {
    expect(signupModeFor(null, open)).toEqual({ mode: 'open', canCreateWorkspace: null });
    expect(signupModeFor(null, restricted)).toEqual({ mode: 'restricted', canCreateWorkspace: null });
  });

  it("answers workspace creation for the caller's own email only", () => {
    expect(signupModeFor('ana@elsewhere.logbird.test', open).canCreateWorkspace).toBe(true);
    expect(signupModeFor('ana@Approved.Logbird.Test', restricted).canCreateWorkspace).toBe(true);
    expect(signupModeFor('ana@elsewhere.logbird.test', restricted).canCreateWorkspace).toBe(false);
  });

  it('never carries the approved domains', () => {
    for (const email of [null, 'ana@approved.logbird.test', 'ana@elsewhere.logbird.test']) {
      const body = JSON.stringify(signupModeFor(email, restricted));
      expect(body).not.toContain('approved.logbird.test');
      expect(Object.keys(JSON.parse(body)).sort()).toEqual(['canCreateWorkspace', 'mode']);
    }
    // Extra keys never survive the response schema.
    expect(signupModeResponseSchema.parse({ mode: 'restricted', canCreateWorkspace: null, domains: ['x.test'] })).not.toHaveProperty('domains');
  });
});
