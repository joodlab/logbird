declare module '#logbird-hooks' {
  const hooks: import('./runtime/hooks').LogbirdHooks;
  export default hooks;
}
declare module '#imports' {
  export const useRequestFetch: (typeof import('nuxt/app'))['useRequestFetch'];
}
// Nuxt generates this in the consuming app. Standalone checks use Nuxt 4's Nitro 2 fetch types.
declare module '#build/server-routes' {
  export type RouteTypesEngine = 'internal-api';
}
