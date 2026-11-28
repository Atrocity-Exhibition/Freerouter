# Codebase Audit Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix every actionable finding from the codebase audit with focused regression tests while preserving existing behavior outside the identified issues.

**Architecture:** Implement in three independently testable batches: CLI/config correctness, storage and gateway reliability, then usability/startup behavior. Keep existing module boundaries and use the current Vitest, Biome, TypeScript, and tsup toolchain; prefer targeted helpers over broad refactors.

**Tech Stack:** Node.js 24+, TypeScript (strict), Commander, Hono, `node:sqlite`, Vitest, Biome, tsup.

**Spec:** Audit findings and scope are recorded in the preceding conversation; this plan is the implementation source of truth.

## Global Constraints

- Bind `127.0.0.1` by default; `--bind 0.0.0.0` must warn and keep the gateway token required.
- All state lives under `~/.freerouter/`; never commit keys or user data, write keys to config/logs, or log prompts/responses.
- Automated tests must never call real providers; use temporary `FREEROUTER_HOME`, fixtures, and local mock upstreams.
- Preserve exit codes: `0` success, `1` general error, `2` bad arguments, `3` missing key, `4` provider unreachable.
- Use existing project tooling: `pnpm check`, `pnpm build`, and `pnpm format`; do not add dependencies without need.
- Keep Node `node:sqlite` and `@napi-rs/keyring` runtime loading via `createRequire(...)` as documented in `AGENTS.md`.

## Review Focus

- Aliases, reserved namespaces, disabled models/providers, and cooldowns must not become valid configuration targets or misleadingly available models.
- Empty, unusually large, and changing provider catalogs must sync without SQLite variable-limit failures or deleting cached models.
- In-flight/keep-alive requests and filesystem failures must not hang shutdown or silently hide request-log failures.
- Periodic sync and initial sync must respect configured interval and available credentials without contacting real providers in tests.
- Non-loopback binds, missing keys, unsaved setup changes, and token rotation must have accurate, discoverable CLI behavior.

---

## File map

- `src/cli/commands/{use,chain,status,models,providers,start,token}.ts`: validation, disabled-state reporting, bind-aware status, startup/sync lifecycle, restart notices.
- `src/cli/commands/setup.ts`, `src/cli/index.ts`, and `src/cli/commands/test.ts`: setup discoverability and onboarding polish.
- `src/gateway/{resolve,server}.ts`, `src/router/fallback.ts`: route candidate resolution, alias metadata, request logging and forwarding behavior.
- `src/store/models.ts`, `src/util/logger.ts`, and new `src/util/atomic-write.ts`: bounded SQL parameter use, throttled log pruning, atomic private file writes.
- `src/config/load.ts`, `src/registry/{load,user-providers}.ts`, `src/keys/encrypted-file.ts`: reuse atomic writes and consolidate provider YAML scanning where useful.
- `test/unit/` and `test/integration/`: add focused regression coverage, following existing fixture and temp-home patterns.

## Batch 1: CLI and configuration correctness

### Task 1: Reject aliases in canonical configuration commands

**Files:**
- Modify: `src/cli/commands/use.ts`
- Modify: `src/cli/commands/chain.ts`
- Test: `test/unit/use-command.test.ts` (create)
- Test: `test/unit/chain-command.test.ts` (create)

- [ ] Add tests asserting `use free/auto`, `use free/default`, and `use freerouter/<name>` fail without changing `default_model`, while canonical active `provider/model` still succeeds.
- [ ] Add tests asserting `chain set` rejects all reserved alias namespaces (`free/*`, `freerouter/*`) and accepts canonical active models.
- [ ] Run the targeted tests and confirm the alias cases fail against current behavior.
- [ ] Implement canonical-target validation before resolving or writing config; use the first slash to parse provider/model and reject reserved provider IDs.
- [ ] Run the two targeted test files and confirm pass.

### Task 2: Make status and catalog commands reflect effective configuration

**Files:**
- Modify: `src/cli/commands/status.ts`
- Modify: `src/cli/commands/models.ts`
- Modify: `src/cli/commands/providers.ts`
- Test: `test/unit/status-command.test.ts` (create)
- Test: `test/unit/models-command.test.ts` (create)
- Test: `test/unit/providers-command.test.ts` (create)

- [ ] Add tests for status probing the configured bind host, including IPv4 loopback and IPv6 loopback, and for display-host safety on wildcard binds.
- [ ] Add tests that human-readable status includes default model, chain, custom-route count/names, fallback state, error rate, recent errors, and cooldowns; retain JSON fields.
- [ ] Add tests that providers/models expose disabled state and that disabled records are distinguishable in human and JSON output without changing existing filtering defaults.
- [ ] Run targeted tests and confirm they fail where audit behavior is missing.
- [ ] Implement status using `config.bind` for health probing while keeping wildcard display/probe safe; include the missing routing and usage summary fields.
- [ ] Implement disabled-state annotations/fields using `disabled_providers` and `disabled_models`; do not silently remove records from default lists.
- [ ] Run targeted tests and confirm pass.

## Batch 2: Storage and gateway reliability/performance

### Task 3: Use atomic private writes for all sensitive/configuration files

**Files:**
- Create: `src/util/atomic-write.ts`
- Modify: `src/config/load.ts`
- Modify: `src/registry/user-providers.ts`
- Modify: `src/keys/encrypted-file.ts`
- Test: `test/unit/atomic-write.test.ts` (create)
- Test: `test/unit/encrypted-file.test.ts`
- Test: `test/unit/config.test.ts`
- Test: `test/unit/registry.test.ts`

- [ ] Add utility tests for atomic replacement, mode `0600`, unique temporary names, and temp-file cleanup on write/rename failure.
- [ ] Run utility tests and confirm failure before implementation.
- [ ] Implement `atomicWriteFile(path: string, content: string | Uint8Array): Promise<void>` with same-directory random temp file, explicit `chmod(0o600)`, rename, and `finally` cleanup.
- [ ] Replace duplicate atomic-write logic in config/provider writes and secure encrypted key writes with the shared helper.
- [ ] Run targeted tests; verify existing encrypted-file round-trip/tamper behavior remains unchanged and mode is private.

### Task 4: Bound model-sync SQL parameters

**Files:**
- Modify: `src/store/models.ts`
- Test: `test/unit/models-store.test.ts` (create or extend existing model-store coverage)

- [ ] Add a test syncing more than 999 models and assert all are active after sync while previously cached missing models are marked inactive, not deleted.
- [ ] Run the test and confirm the existing parameterized `NOT IN` query fails at the SQLite parameter limit.
- [ ] Change inactive-model marking to avoid one placeholder per model (e.g. mark provider rows inactive first, then upsert incoming rows within the same transaction).
- [ ] Run the targeted test and confirm pass; retain transaction rollback behavior.

### Task 5: Resolve route candidates once and correct retry/cooldown reporting

**Files:**
- Modify: `src/gateway/resolve.ts`
- Modify: `src/gateway/server.ts`
- Modify: `src/router/fallback.ts`
- Test: `test/unit/resolve.test.ts`
- Test: `test/integration/gateway.test.ts`

- [ ] Add gateway tests for `free/default` when the configured default is cooling and the chain is empty, asserting a meaningful unavailable-model error rather than `all_models_failed` with `tried: []`.
- [ ] Add tests that alias `/v1/models` metadata reflects the active target model’s `supports_tools` and `context_length`.
- [ ] Add route tests asserting retry attempts do not duplicate the same model in `tried`, while preserving failure status/latency and fallback order.
- [ ] Run targeted tests and confirm they expose current behavior.
- [ ] Refactor routing to resolve active/enabled/non-cooling candidates once and pass resolved candidate records into the attempt loop; remove `server.ts`’s redundant pre-resolution where route handling already returns a typed resolution failure.
- [ ] Derive alias metadata from the resolved active target without adding repeated DB lookups.
- [ ] Preserve explicit-model fallback policy and existing no-fallback-after-first-streamed-byte behavior.
- [ ] Run gateway integration and resolver tests and confirm pass.

### Task 6: Prune request logs at most once per day and report write failures

**Files:**
- Modify: `src/util/logger.ts`
- Modify: `src/gateway/server.ts`
- Test: `test/unit/logger.test.ts` (create)
- Test: `test/integration/gateway.test.ts`

- [ ] Add tests proving repeated requests on the same UTC date prune only once, a later date triggers pruning again, and records remain metadata-only.
- [ ] Add a test for request-log write failure being surfaced to the configured error reporting path without breaking or hanging the client response.
- [ ] Run targeted tests and confirm the pruning-frequency assertion fails.
- [ ] Add in-memory date tracking for pruning; keep daily rotation and seven-day retention.
- [ ] Replace silent `void logRequest(...)` rejection swallowing with explicit error reporting that does not include prompts, responses, or keys and cannot affect response delivery.
- [ ] Run targeted tests and confirm pass.

### Task 7: Implement interval-based sync and safe shutdown

**Files:**
- Modify: `src/cli/commands/start.ts`
- Test: `test/unit/start-command.test.ts` (create)
- Test: `test/integration/sync.test.ts`

- [ ] Add tests for initial sync skipping providers that require a key when no key exists; test providers without required credentials still follow current behavior.
- [ ] Add tests that configured `sync_interval_hours` schedules subsequent syncs and that stopping the gateway clears timers.
- [ ] Add shutdown tests that close the listener and active connections/streams on SIGINT/SIGTERM.
- [ ] Run targeted tests and confirm current behavior fails these assertions.
- [ ] Cache one model-list result instead of calling `listModels(db)` twice during startup.
- [ ] Implement timer-based resync using the configured interval, skip key-required providers without keys, and avoid real provider calls in tests through injected/mocked sync dependencies.
- [ ] On shutdown, clear sync timers and call `server.closeAllConnections?.()` before/with `server.close()`; preserve idempotent signal handling.
- [ ] Run targeted tests and confirm pass.

## Batch 3: Setup and ease-of-use

### Task 8: Make first-run setup discoverable and explain gateway reload requirements

**Files:**
- Modify: `src/cli/index.ts`
- Modify: `src/cli/commands/setup.ts`
- Modify: `src/cli/commands/token.ts`
- Modify: `src/cli/commands/test.ts`
- Modify: `src/cli/commands/models.ts`
- Test: `test/unit/setup-command.test.ts`
- Test: `test/unit/token-command.test.ts` (create)
- Test: CLI entry tests (create or extend existing test harness)

- [ ] Add tests that no-argument invocation starts setup in a TTY; non-interactive invocation retains help and points uninitialized users to `init`/`setup`.
- [ ] Add tests that setup and token rotation explain that a running gateway must be restarted to load changed config, token, or keys; JSON output remains machine-readable and free of extra text.
- [ ] Add tests that `test`/`models` show a one-line `freerouter setup` hint only when no provider keys are configured.
- [ ] Run targeted tests and confirm missing behavior.
- [ ] Implement the TTY/uninitialized no-args setup path; preserve help behavior otherwise.
- [ ] Add concise restart notices to human-readable setup-save and token-rotation output, omitting notices from JSON output.
- [ ] Add the no-keys onboarding hint without changing command exit codes or provider request behavior.
- [ ] Run targeted tests and confirm pass.

### Task 9: Improve setup provider editing and navigation feedback

**Files:**
- Modify: `src/cli/commands/setup.ts`
- Modify: `test/unit/setup-command.test.ts`
- Modify: `test/unit/setup-state.test.ts`

- [ ] Add tests that a custom provider can set a supported `free_rule` (prefix, suffix, or allowlist), inspect discovered model IDs/count after sync, and manually re-sync using its staged/stored key without re-entering it.
- [ ] Add tests that setup menu labels indicate pending changes and that the header surfaces the supported left/right navigation keys.
- [ ] Run targeted tests and confirm missing behaviors.
- [ ] Implement free-rule editing, a discovered-model summary, and a “Sync now” action within provider management, reusing existing validation and sync helpers.
- [ ] Add a concise arrow-key navigation hint and change-count/pending-change label for save/cancel options.
- [ ] Run setup tests and confirm pass.

### Task 10: Consolidate provider YAML directory scanning

**Files:**
- Modify: `src/registry/load.ts`
- Modify: `src/registry/user-providers.ts`
- Test: `test/unit/registry.test.ts`

- [ ] Add tests covering `.yaml`/`.yml` filtering, missing directories, malformed YAML warnings, deterministic ordering, and user-provider ID/file discovery.
- [ ] Extract a small shared scanner/parser only if it removes repeated scan and error-handling logic without changing warning behavior or provider override precedence.
- [ ] Run registry tests and confirm shipped/user provider loading behavior remains unchanged.

## Final verification

- [ ] Run `pnpm format`.
- [ ] Run `pnpm check` (Biome, TypeScript, Vitest).
- [ ] Run `pnpm build`.
- [ ] Inspect `git diff` for unrelated edits, key/prompt/response leakage, and unhandled timers/listeners.
- [ ] Update `AGENTS.md` only if implementation changes a documented behavior or resolves an explicitly documented limitation.
