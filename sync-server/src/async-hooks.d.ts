/** The part of node:async_hooks the Workers runtime provides with the nodejs_als flag (wrangler.jsonc). */
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, fn: () => R): R;
  }
}
