import { createMiddleware } from 'hono/factory';

export type SessionEnv = { Variables: { user: { id: string } } };

/** Stands in for real authentication: this example takes the caller's word for who they are. */
export const signIn = createMiddleware<SessionEnv>(async (c, next) => {
  const id = c.req.header('x-demo-user');
  if (!id) return c.json({ error: 'Sign in first.' }, 401);
  c.set('user', { id });
  await next();
});
