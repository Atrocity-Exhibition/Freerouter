# Milestone 4 Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add persistent reliability and operations features to FreeRouter without breaking its OpenAI-compatible gateway or streaming behavior.

**Architecture:** Keep `forwardChatCompletion` as one upstream attempt. Add SQLite-backed cooldown/usage primitives and a router that selects candidates, retries transient failures, and only falls back before a streamed body has emitted data. Add CLI commands over the existing config/cache APIs and metadata-only daily logs at the gateway boundary.

**Tech Stack:** Node.js 24+, TypeScript strict, Hono, SQLite via `node:sqlite`, Commander, Vitest, Biome.

**Spec:** `AGENTS.md` and the approved M4 requirements in the conversation.

## Global Constraints

- Bind locally by default; never log prompts, responses, or keys.
- Cooldowns persist in SQLite and models missing from sync remain inactive, not deleted.
- 429 honors `Retry-After` seconds or HTTP dates, otherwise 60 seconds.
- 5xx/timeouts retry once, then cooldown for 30 seconds.
- 400/404 deactivates the model; 401/403 skips the provider key without retry.
- Never switch models after the first streamed byte.
- Explicit models fall back only when `fallback: true`; aliases may fall back.

## Review Focus

- A cooldown must survive reopening the database and expire without stale selection.
- A timeout must not be mistaken for a client abort.
- A streaming response must remain incremental and must never be retried after body data is exposed.
- Provider-prefixed model IDs containing slashes must preserve the complete model ID.
- Logs and JSON CLI output must not contain request content or secrets.

### Task 1: Cooldown and usage storage

**Files:** Create `src/store/cooldowns.ts`, `src/store/usage.ts`; test with unit tests.

- Add typed CRUD/query helpers for the existing `cooldowns` and `usage` tables.
- Parse `Retry-After` seconds and HTTP dates, with the caller applying the 60-second default.
- Add aggregate usage statistics for a selected time window and recent failures.
- Test persistence, expiry, retry parsing, insertion, and error-rate aggregation.

### Task 2: Routing and gateway reliability

**Files:** Create `src/router/fallback.ts`, `src/util/logger.ts`; modify gateway resolution/server and model storage; add fallback integration tests.

- Resolve aliases with cooldown-aware candidate selection.
- Execute candidates with the specified retry, cooldown, inactive-model, missing-key, and all-failed behavior.
- Preserve upstream status/body pass-through and streaming headers.
- Record usage and write daily metadata-only JSONL logs with seven-day pruning.

### Task 3: CLI operations

**Files:** Create `src/cli/commands/chain.ts`, `token.ts`, `status.ts`; register them in `src/cli/index.ts`; add CLI tests.

- Implement chain set/show/clear with cached-model validation and JSON output.
- Implement gateway-token rotation using the existing token generator and config writer.
- Implement stopped/running status with cooldown and usage summaries.

### Task 4: Documentation and verification

- Update `AGENTS.md` to mark M4 features implemented and remove stale planned-feature claims.
- Run focused unit/integration tests, then `pnpm format`, `pnpm check`, `pnpm build`.
- Inspect `git diff` and `git status`; preserve unrelated changes.
