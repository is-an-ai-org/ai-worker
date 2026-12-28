import type { Bindings } from "../env";
import type {
  ProviderAdapter,
  ProviderRequest,
  ProviderStreamEvent,
} from "./types";
import { ProviderError, ProviderUnavailableError } from "./types";

/**
 * Priority-ordered multi-provider router.
 *
 * Adapters are tried from lowest `priority` number to highest, skipping any
 * that are not configured. Fallback to the next provider happens only when the
 * current provider fails BEFORE emitting any event with a retryable error
 * (timeout, 429, 5xx, network error). Once bytes/events have been emitted the
 * stream cannot be transparently replayed, so a failure surfaces as a generic
 * `provider_stream_interrupted` error.
 *
 * Nothing returned from the router includes provider or model identifiers.
 */
export class ProviderRouter {
  private readonly adapters: ProviderAdapter[];

  constructor(adapters: ProviderAdapter[]) {
    this.adapters = [...adapters].sort((a, b) => a.priority - b.priority);
  }

  configuredAdapters(env: Bindings): ProviderAdapter[] {
    return this.adapters.filter((adapter) => adapter.isConfigured(env));
  }

  async *stream(
    request: ProviderRequest,
    env: Bindings,
    signal?: AbortSignal,
  ): AsyncGenerator<ProviderStreamEvent> {
    const candidates = this.configuredAdapters(env);
    if (candidates.length === 0) {
      throw new ProviderUnavailableError("no_provider_available");
    }

    const abortSignal = signal ?? request.signal;

    for (const adapter of candidates) {
      if (abortSignal?.aborted) {
        throw new ProviderUnavailableError("provider_request_failed");
      }

      let emitted = false;
      try {
        for await (const event of adapter.stream(request, env, abortSignal)) {
          emitted = true;
          yield event;
        }
        return;
      } catch (err) {
        const failure =
          err instanceof ProviderError ? err : new ProviderError("unknown", undefined, { cause: err });

        if (failure.kind === "aborted") {
          throw new ProviderUnavailableError("provider_request_failed");
        }
        if (!emitted && failure.retryable) {
          // Try the next configured provider in priority order.
          continue;
        }
        if (emitted) {
          throw new ProviderUnavailableError("provider_stream_interrupted");
        }
        throw new ProviderUnavailableError("provider_request_failed");
      }
    }

    throw new ProviderUnavailableError("provider_request_failed");
  }
}
