import { definePlugin } from 'nitro';

// Nitro applies the asset directory's cache policy even when the file is missing.
// A transient miss during deployment must never stick in the browser for a year.
export default definePlugin((app) => {
  app.hooks.hook('response', (response) => {
    if (response.status >= 400) response.headers.set('Cache-Control', 'no-store');
  });
});
