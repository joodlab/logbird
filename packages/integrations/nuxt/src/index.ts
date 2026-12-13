export type { AuditedH3Event } from './runtime/capture';

export type { LogbirdHooks } from './runtime/hooks';

import { addImports, addServerHandler, addServerPlugin, addServerTemplate, createResolver, defineNuxtModule } from '@nuxt/kit';
export interface ModuleOptions {
  endpoint?: string;
  ingestKey?: string;
  readKey?: string;
  /** Absolute path to a server-only module exporting authorize and optional capture resolvers. */
  hooks?: string;
}
export default defineNuxtModule<ModuleOptions>({
  meta: { name: '@logbird/nuxt', configKey: 'logbird' },
  defaults: { endpoint: 'http://127.0.0.1:4731', ingestKey: '', readKey: '' },
  setup(options, nuxt) {
    const resolver = createResolver(import.meta.url);
    const configured = nuxt.options.runtimeConfig.logbird;
    nuxt.options.runtimeConfig.logbird = {
      endpoint: options.endpoint,
      ingestKey: options.ingestKey,
      readKey: options.readKey,
      ...(configured && typeof configured === 'object' ? configured : {}),
    };
    const hooks = resolver.resolve(options.hooks ?? './runtime/deny');
    addServerTemplate({
      filename: '#logbird-hooks',
      getContents: () => `export { default } from ${JSON.stringify(hooks)};`,
    });
    addServerPlugin(resolver.resolve('./runtime/plugin'));
    addServerHandler({ route: '/api/_logbird/events', method: 'get', handler: resolver.resolve('./runtime/events') });
    addImports({ name: 'useAuditTrail', from: resolver.resolve('./runtime/composable') });
  },
});
