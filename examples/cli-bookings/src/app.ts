import { Hono } from 'hono';
import { bookingRoutes } from './bookings';
import type { Db } from './db';
import { capture } from './logbird/hono';
import { type SessionEnv, signIn } from './session';

export function createApp(db: Db) {
  const app = new Hono<SessionEnv>();
  app.post('/healthz', (c) => c.text('ok'));
  app.use(capture);
  app.use('/api/*', signIn);
  app.route('/api/bookings', bookingRoutes(db));
  return app;
}
