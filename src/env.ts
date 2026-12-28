import type { D1Database, KVNamespace } from "@cloudflare/workers-types";
import type { Database } from "./db";

/**
 * Worker bindings.
 *
 * Secrets (set with `wrangler secret put`, never committed):
 *   - NVIDIA_API_KEY
 */
export interface Bindings {
  DB: D1Database;
  AI_CACHE: KVNamespace;

  ALLOWED_ORIGIN: string;
  JWKS_URL: string;
  API_BASE_URL: string;
  DAILY_MSG_LIMIT: string;
  GLOBAL_DAILY_MSG_CAP: string;
  MAX_PROJECTS_PER_USER: string;
  MAX_TOOL_STEPS: string;
  MAX_PROMPT_CHARS: string;
  MAX_CONTEXT_MESSAGES: string;
  PROVIDER_TIMEOUT_MS: string;

  /** Optional. "dev" enables http://localhost:3000 as an allowed Origin. */
  ENV_TYPE?: string;
  /** Optional secret. Provider is skipped when absent/empty. */
  NVIDIA_API_KEY?: string;
}

export interface UserContext {
  userId: string;
  name: string;
}

export interface Variables {
  db: Database;
  user: UserContext;
  authToken: string;
}

export type AppType = {
  Bindings: Bindings;
  Variables: Variables;
};
