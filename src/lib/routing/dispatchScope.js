import { AsyncLocalStorage } from "node:async_hooks";

const scopes = new AsyncLocalStorage();

/**
 * Runs `work` and tells whether a submission passed the persistent dispatch barrier meanwhile.
 * The answer comes from the pipeline itself. A response cannot prove it, because a provider
 * chooses its own status, headers and body.
 */
export async function observeDispatch(work) {
  const scope = { possible: false };
  try { return { response: await scopes.run(scope, work), dispatched: scope.possible }; }
  catch { return { response: null, dispatched: scope.possible }; }
}

/** Called by the protected pipeline once the barrier is recorded, before the transport is used. */
export function markDispatchPossible() {
  const scope = scopes.getStore();
  if (scope) scope.possible = true;
}
