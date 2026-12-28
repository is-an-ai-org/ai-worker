# is-an-ai-builder-worker

Backend for the is-an.ai AI site builder (Phases 1 + 2). Cloudflare Worker written in TypeScript with Hono, Wrangler v4, Drizzle ORM on D1, `jose` (RS256 JWKS JWT verification), and `zod`.

## What's included

### Phase 1 — backend core

- **Config & bindings** (`wrangler.jsonc`): worker `is-an-ai-builder-worker`, D1 `DB`, KV `AI_CACHE`, tuning vars. The only secret is `NVIDIA_API_KEY` (never committed).
- **D1 schema** (`drizzle/schema.ts`, `drizzle/migrations/`): `ai_projects`, `ai_messages` (one linear chat per project), `ai_usage`, `ai_global_usage`.
- **Security middleware** (`src/middleware/`):
  - Strict Origin gate + CORS (only `ALLOWED_ORIGIN`, plus `http://localhost:3000` when `ENV_TYPE=dev`; missing/unknown Origin → 403; clean `OPTIONS` preflight).
  - RS256 JWT auth via `jose`, JWKS fetched from `JWKS_URL`, cached in KV (`jwks:v1`, 3600s) with an in-memory fallback. Generic 401 on any failure.
  - Generic client errors; no provider names, model names, upstream URLs, system prompts, API keys, or stack traces.
- **Rate limits**:
  - Daily per-user limit (`DAILY_MSG_LIMIT`) and global daily cap (`GLOBAL_DAILY_MSG_CAP`) reserved atomically in D1 via conditional UPSERTs. No per-minute burst limit.
  - Per-user stream lock (`stream_lock:<userId>`, 60s TTL, always deleted in `finally`).
- **Provider router** (`src/providers/`): `ProviderAdapter` interface + priority router with fallback on timeout / 429 / 5xx / network errors before any event is emitted. One adapter implemented: NVIDIA NIM (OpenAI-compatible streaming chat completions with tool calls). Provider/model identifiers are stripped from client-facing data.
- **Core routes**: `GET /health`, `GET /quota`, `GET /projects`, `POST /projects/:subdomain`, `GET /projects/:subdomain`, `DELETE /projects/:subdomain`.

### Phase 2 — safe builder tools, SSE chat, and undo

- **File validation** (`src/lib/files.ts`):
  - Text allowlist: `.html`, `.css`, `.js`, `.mjs`, `.json`, `.svg`, `.txt`, `.md`.
  - Binary image upload/reference only: `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif` (magic-byte checked; AI tools cannot create/edit binary bytes).
  - Blocks `..` traversal, leading `/`, backslashes, dotfiles, and any other extension.
  - Limits: 50 files/project, 512 KB per text file, 10 MB total draft.
  - `index.html` is protected from `delete_file` unless recreated in the same flow (and is restored if missing at turn end).
- **Diff engine** (`src/lib/diff.ts`): unified-style hunks with only changed lines + 2 context lines: `{ path, added, removed, hunks }`.
- **Agent tools** (`src/tools/`): no shell/exec/network tools. Operates only on the in-memory draft map:
  - `list_files()`, `read_file({ path, start_line?, end_line? })`
  - `create_file({ path, content })` (full-add patch for new files)
  - `edit_file({ path, search, replace })` (exact unique partial patch; helpful missing/ambiguous errors)
  - `delete_file({ path })`
  - Agent loop capped at `MAX_TOOL_STEPS` (6) using the priority provider router + last `MAX_CONTEXT_MESSAGES` (20) messages + compact file tree.
- **Guardrails** (`src/lib/prompt.ts`, `src/lib/sanitize.ts`):
  - Server-side static-builder-only system prompt with anti-prompt-injection rules (never sent to clients, never logged, never echoed).
  - User prompts wrapped in `<user_request>`, file contents in `<file_content>`, tool results in `<tool_result>`; delimiter breakout tags are neutralized.
  - All SSE output and errors are sanitized/redacted: provider names, model names, upstream URLs, `nvapi-` keys, and stack traces cannot reach the client (including across split stream chunks).
- **New routes**:
  - `POST /projects/:subdomain/chat` — SSE streaming chat (auth + strict Origin + ownership). Validates prompt (`MAX_PROMPT_CHARS`), acquires the 429 stream lock, atomically consumes quota, saves a pre-turn snapshot on the user message, runs the agent loop, persists draft + assistant message (`events_json` with trace/diff events), and emits: `quota`, `snapshot`, `trace_start`, `trace_delta`, `trace_end`, `diff_start`, `diff_delta`, `diff_end`, `text_delta`, `error`, `done`.
  - `PUT /projects/:subdomain/files` — save CodeMirror manual edits (`{ files }` or direct map), validated against allowlist and limits.
  - `POST /projects/:subdomain/files/upload` — safe image upload (multipart `file` + optional `path`, or JSON `{ path, contentBase64 | dataUrl | content }`), magic-byte and draft-cap validated.
  - `POST /projects/:subdomain/undo` (`{ messageId }`) — restores `draft_files_json` from that user message's `snapshot_json`, deletes that message and all messages with `seq >= target.seq`, returns `{ files, messages }`.

All routes require an allowed `Origin` header. Authenticated routes also require `Authorization: Bearer <RS256 JWT>`.

## Setup

```bash
npm install

# 1. Create the D1 database and KV namespace, then paste the real IDs into wrangler.jsonc
npx wrangler d1 create is-an-ai-builder-db
npx wrangler kv namespace create AI_CACHE

# 2. Apply the migration
npm run db:migrate:remote      # or: npm run db:migrate:local

# 3. Configure secrets (production)
npx wrangler secret put NVIDIA_API_KEY

# 4. Local development
cp .dev.vars.example .dev.vars   # then fill NVIDIA_API_KEY
npm run dev

# Verification
npm run typecheck                # tsc --noEmit
npm test                         # vitest unit tests
```

### Local development notes

- `.dev.vars` is gitignored. Copy `.dev.vars.example` and fill in `NVIDIA_API_KEY`.
- Set `ENV_TYPE=dev` in `.dev.vars` to additionally allow `Origin: http://localhost:3000`.
- Replace the placeholder `database_id` and KV `id` values in `wrangler.jsonc` with the IDs from the create commands above.
- `NVIDIA_API_KEY` is optional at runtime: if unset, the provider reports itself as not configured and chat returns a generic SSE error.

## Layout

```
wrangler.jsonc          Worker bindings, vars, placeholders
drizzle/schema.ts       Drizzle D1 schema
drizzle/migrations/     SQL migrations (wrangler d1 migrations apply)
src/index.ts            Hono app + core project/quota routes
src/routes/             chat (SSE agent loop), files (PUT + upload), undo
src/env.ts              Bindings / Variables types
src/db.ts               Drizzle D1 factory
src/middleware/         origin (CORS gate), init (Drizzle), auth (RS256 JWKS)
src/lib/                config, errors, sanitize, prompt, files, diff, quota, lock, ownership, projects, schemas, params
src/tools/              structured draft-file tools + agent loop
src/providers/          ProviderAdapter types, NVIDIA NIM adapter, priority router
tests/                  vitest unit tests (files, diff, tools, prompt/redaction, agent)
```

## Security notes

- No API keys or secrets are hardcoded anywhere; `NVIDIA_API_KEY` comes only from Worker secrets/`.dev.vars`.
- Provider and model details stay inside `src/providers/` and are never included in client responses, SSE events, errors, or persisted trace events.
- Error responses use `{ "error": { "code": "...", "message": "..." } }` with generic messages only; SSE `error` events use `{ code, message }`.
- No shell, process execution, or network tools are exposed to the model; the only network call is the internal provider request.
- Health endpoint is still subject to the Origin gate.
