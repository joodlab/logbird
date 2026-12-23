export interface Session {
  user: { id: string; name: string };
  tenant: { id: string; name: string };
}

/** Fictional sign-in. Replace it with your own session lookup, which must check the token on the server. */
const sessions: Record<string, Session> = {
  'demo-lina': { user: { id: 'usr_lina', name: 'Lina Haddad' }, tenant: { id: 'azure-hotels', name: 'Azure Hotels' } },
  'demo-omar': { user: { id: 'usr_omar', name: 'Omar Nasser' }, tenant: { id: 'cedar-inn', name: 'Cedar Inn' } },
};

export function sessionFor(token: string | null | undefined): Session | undefined {
  return token && Object.hasOwn(sessions, token) ? sessions[token] : undefined;
}

export function bearerToken(authorization: string | null | undefined): string | undefined {
  return /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
}
