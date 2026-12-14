import { AsyncLocalStorage } from 'node:async_hooks';
import { locateTransaction, observeEngineRejection, statementFailed, type TransactionContext } from './transactions';

type Prepare = (result: unknown, args: unknown) => ((hookRejected: boolean) => void) | undefined;
interface Observation {
  prepare?: Prepare;
  executed: boolean;
  captures: NonNullable<ReturnType<Prepare>>[];
}

const requests = new AsyncLocalStorage<Observation>();
const wrappers = new WeakSet<object>();

export function observeResult(prepare: Prepare): (() => boolean) | undefined {
  const observation = requests.getStore();
  if (!observation) return;
  observation.prepare = prepare;
  return () => observation.executed;
}

/**
 * Prisma 6 and 7 run application hooks inside _request and resolve _executeRequest
 * from the engine result. Decorate only this extended client (or its transaction
 * proxy), leaving the base client's methods untouched. When methods are unavailable,
 * the query hook falls back to observing its own result.
 */
export function observeExecution(client: object, owner: TransactionContext): void {
  try {
    const execute: unknown = Reflect.get(client, '_executeRequest');
    const request: unknown = Reflect.get(client, '_request');
    if (typeof execute !== 'function' || typeof request !== 'function') return;
    if (wrappers.has(execute) && wrappers.has(request)) return;

    const executeObserved = async function (this: object, params: unknown) {
      const observation = requests.getStore();
      let result: unknown;
      try {
        result = await Reflect.apply(execute, this, [params]);
      } catch (error) {
        observeEngineRejection(owner, params, error);
        throw error;
      }
      const prepare = observation?.prepare;
      if (!prepare) return result;
      observation.executed = true;
      let args: unknown;
      let unreadable = false;
      try {
        if (params && typeof params === 'object') args = Reflect.get(params, 'args');
        else unreadable = true;
      } catch {
        unreadable = true;
      }
      const capture = prepare(result, unreadable ? {} : args);
      if (capture) observation.captures.push((rejected) => capture(rejected || unreadable));
      return result;
    };

    const requestObserved = function (this: object, params: unknown) {
      const observation: Observation = { captures: [], executed: false };
      return requests.run(observation, async () => {
        let result: unknown;
        try {
          result = await Reflect.apply(request, this, [params]);
        } catch (error) {
          statementFailed(locateTransaction(owner, { __internalParams: params }));
          for (const capture of observation.captures) capture(true);
          throw error;
        }
        for (const capture of observation.captures) capture(false);
        return result;
      });
    };

    // Interactive proxies can inherit either wrapper from their enclosing client.
    if (!wrappers.has(execute)) {
      if (!Reflect.set(client, '_executeRequest', executeObserved)) return;
      wrappers.add(executeObserved);
    }
    if (!wrappers.has(request) && Reflect.set(client, '_request', requestObserved)) wrappers.add(requestObserved);
  } catch {
    // Unsupported Prisma internals leave the user's query hook in charge.
  }
}
