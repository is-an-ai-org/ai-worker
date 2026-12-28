import type { Bindings } from "../env";

export interface AppConfig {
  allowedOrigin: string;
  dailyMsgLimit: number;
  globalDailyMsgCap: number;
  maxProjectsPerUser: number;
  maxToolSteps: number;
  maxPromptChars: number;
  maxContextMessages: number;
  providerTimeoutMs: number;
}

function intFromEnv(raw: string | undefined, fallback: number, min: number): number {
  const parsed = Number.parseInt((raw ?? "").trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

/** Parse numeric tuning vars from the environment with safe defaults. */
export function getConfig(env: Bindings): AppConfig {
  return {
    allowedOrigin: env.ALLOWED_ORIGIN,
    dailyMsgLimit: intFromEnv(env.DAILY_MSG_LIMIT, 50, 1),
    globalDailyMsgCap: intFromEnv(env.GLOBAL_DAILY_MSG_CAP, 5000, 1),
    maxProjectsPerUser: intFromEnv(env.MAX_PROJECTS_PER_USER, 5, 1),
    maxToolSteps: intFromEnv(env.MAX_TOOL_STEPS, 6, 0),
    maxPromptChars: intFromEnv(env.MAX_PROMPT_CHARS, 4000, 1),
    maxContextMessages: intFromEnv(env.MAX_CONTEXT_MESSAGES, 20, 0),
    providerTimeoutMs: intFromEnv(env.PROVIDER_TIMEOUT_MS, 90_000, 1),
  };
}
