import { createNvidiaAdapter } from "./nvidia";
import { ProviderRouter } from "./router";

/**
 * Builds the priority-ordered provider list.
 * Phase 1 ships only NVIDIA NIM; additional adapters slot in here with their
 * own `priority` number.
 */
export function createProviderRouter(): ProviderRouter {
  return new ProviderRouter([createNvidiaAdapter()]);
}

/** Shared router instance (stateless, safe to reuse across requests). */
export const providerRouter = createProviderRouter();

export { ProviderRouter } from "./router";
export * from "./types";
