import { logbird } from '@logbird/hono';
import type { EventInput } from '@logbird/sdk';
import { type Audit, typedAudit } from '@logbird/sdk/integration';
import type { Context } from 'hono';
import type { SessionEnv } from '../session';
import { actions } from './actions';
import { client, reportAuditError } from './client';

/** The signed-in user. A request that was refused before sign-in has none. */
function actor(c: Context<SessionEnv>): EventInput['actor'] {
  const user = c.get('user') as SessionEnv['Variables']['user'] | undefined;
  return user && { type: 'user', id: user.id };
}

/** Install once on the root app, before the routes: `app.use(capture)`. */
export const capture = logbird({ client, actor, onError: reportAuditError });

/** In a handler, after the write has committed: `auditFor(c)('booking.cancelled', { targets: [...] })`. */
export const auditFor = (c: { var: { audit: Audit } }) => typedAudit(c.var.audit, actions);
