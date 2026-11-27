# Interactive Setup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `freerouter setup`, a nested `@clack/prompts` configuration wizard with in-memory staging, global provider/model disabling, custom named `freerouter/<name>` routes, and transactional save/cancel semantics.

**Architecture:** Extend `configSchema` with `disabled_providers`, `disabled_models`, and `routes`, upgrade `writeConfig()` to atomic temp-file + `rename()`, and enforce disabled entries and `freerouter/<name>` routing centrally in model resolution, `/v1/models`, and fallback routing. Isolate wizard staging and transactional commit logic (`src/setup/state.ts`, `src/setup/commit.ts`) from `@clack/prompts` UI (`src/cli/commands/setup.ts`) so state transitions, rollback, and disk/key persistence are fully unit-tested without TTY mocking.

**Tech Stack:** Node.js 24+, TypeScript (strict, ESM), Commander, Zod, `yaml`, `node:sqlite`, `@clack/prompts`, `@napi-rs/keyring` + AES-256-GCM `keys.enc`, Vitest, Biome.

**Spec:** `docs/superpowers/specs/2026-11-27-interactive-setup-design.md`

## Global Constraints

- Bind `127.0.0.1` by default; gateway auth defaults remain unchanged.
- Never log or display unmasked API keys or prompts/responses; write files with mode `0600`.
- All state lives under `FREEROUTER_HOME` (`~/.freerouter/`), resolved lazily.
- Shipped YAML files under `providers/` are never modified or deleted.
- `freerouter setup` requires an interactive TTY (`process.stdin.isTTY && process.stdout.isTTY`) and exits with code `2` when non-interactive.
- Cancel or Ctrl+C in `freerouter setup` leaves `config.yaml`, key storage, user provider YAML files, and SQLite untouched.
- Compression is displayed as unavailable/read-only and is never persisted to `config.yaml`.

## Review Focus

1. **Pre-routing alias rejection in `resolveModel()` when the first entry of `free/auto` or `freerouter/<name>` is cooling down or disabled:** `resolveModel()` must scan the route's candidate list for the first active, non-disabled, non-cooling model rather than only checking index `0`. (Pinned in Task 2)
2. **Namespace collision between custom provider IDs and `free/*` or `freerouter/*`:** `free` and `freerouter` must be rejected when creating custom providers in setup, and `resolveModel()` must check `free/default`, `free/auto`, and `freerouter/<name>` before `<provider>/<model>`. (Pinned in Tasks 2 and 5)
3. **Environment key precedence masking stored key edits or deletions:** Deleting a provider's stored key or setting a new stored key when `key_env` is set in `process.env` must clearly surface that the environment variable remains active and overrides stored keys. (Pinned in Task 5)
4. **Rollback when `config.yaml` write fails after staged provider YAML or key edits:** `commitSetupState()` must unlock `keys.enc` upfront and restore user provider YAML files and best-effort key state if a later step fails. (Pinned in Task 4)
5. **Malformed user YAML files during provider override deletion:** Deleting user overrides for a provider ID must delete all valid `.yaml`/`.yml` files whose parsed `id` matches (even if the filename differs) and skip malformed YAML files with a warning instead of crashing. (Pinned in Task 3)

---

### Task 1: Extend Config Schema and Atomic Config Writing

**Files:**
- Modify: `src/config/schema.ts`
- Modify: `src/config/load.ts`
- Modify: `test/unit/config.test.ts`
- Modify: `test/unit/resolve.test.ts` (update literal `Config` fixture)
- Modify: `test/integration/gateway.test.ts` (update literal `Config` fixture)

**Interfaces:**
- Produces in `src/config/schema.ts`:
  - `routeNameSchema`: `z.string().regex(/^[a-zA-Z0-9._-]+$/).refine((name) => name !== "default" && name !== "auto" ...)` — wait: `freerouter/<name>` uses `freerouter/` prefix (distinct from `free/`), so `^[a-zA-Z0-9._-]+$` suffices.
  - `configSchema` additions:
    - `disabled_providers: z.array(z.string().min(1)).default([])`
    - `disabled_models: z.array(z.string().min(1)).default([])`
    - `routes: z.record(routeNameSchema, z.array(z.string().min(1))).default({})`
  - `createDefaultConfig(): Config` returns `disabled_providers: []`, `disabled_models: []`, `routes: {}`.
- Produces in `src/config/load.ts`:
  - `writeConfig(config: Config): Promise<void>` writes atomically via temp file + `chmod(0o600)` + `rename()`, cleaning up the temp file on failure.

- [ ] **Step 1: Write failing tests in `test/unit/config.test.ts`**

Add tests verifying:
1. Loading an older `config.yaml` missing `disabled_providers`, `disabled_models`, and `routes` parses with defaults `[]`, `[]`, `{}`.
2. Invalid route names containing `/` (e.g. `routes: { "bad/name": ["mock/chat:free"] }`) fail `configSchema` validation.
3. `writeConfig()` writes atomically with mode `0o600`, leaves no `.tmp` leftover files in `FREEROUTER_HOME`, and persists `disabled_providers`, `disabled_models`, and `routes`.

- [ ] **Step 2: Run unit test to verify it fails**

Run: `pnpm test test/unit/config.test.ts`
Expected: FAIL because new fields do not exist on `Config` / `configSchema`.

- [ ] **Step 3: Implement schema extensions and atomic `writeConfig()`**

1. Update `src/config/schema.ts` with `routeNameSchema`, `disabled_providers`, `disabled_models`, `routes`, and `createDefaultConfig()`.
2. Update `src/config/load.ts` so `writeConfig()` validates `configSchema.parse(config)`, writes to a unique temp file in `freerouterHome()` with `{ encoding: "utf8", mode: 0o600 }`, ensures `chmod(tmpPath, 0o600)`, and renames atomically to `configPath()`. On error, remove `tmpPath` (`rm(..., { force: true })`) before rethrowing.
3. Update the literal `config: Config` fixtures in `test/unit/resolve.test.ts` and `test/integration/gateway.test.ts` to include `disabled_providers: []`, `disabled_models: []`, `routes: {}`.

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm test test/unit/config.test.ts test/unit/resolve.test.ts test/integration/gateway.test.ts`
Expected: PASS.

---

### Task 2: Global Disabled Filtering and Custom `freerouter/<name>` Routing

**Files:**
- Modify: `src/gateway/resolve.ts`
- Modify: `src/router/fallback.ts`
- Modify: `src/gateway/server.ts`
- Modify: `test/unit/resolve.test.ts`
- Modify: `test/integration/gateway.test.ts`

**Interfaces:**
- Consumes: `Config` (`disabled_providers`, `disabled_models`, `routes`), `isCoolingDown()` from `src/store/cooldowns.ts`.
- Produces in `src/gateway/resolve.ts`:
  - `isModelDisabled(config: Config, providerId: string, modelId: string): boolean`
  - `listRouteCandidates(config: Config, requested: string): string[] | undefined` (returns ordered targets for `free/auto`, `free/default`, or `freerouter/<name>`)
  - `resolveModel(db, providers, config, requested): ResolveResult` rejects disabled providers/models, resolves `freerouter/<name>` before `<provider>/<model>`, and selects the first active, non-disabled, non-cooling candidate for `free/auto` and `freerouter/<name>`.

- [ ] **Step 1: Write failing unit & integration tests**

In `test/unit/resolve.test.ts`:
- `isModelDisabled` matches both `disabled_providers` and `disabled_models`.
- `resolveModel` rejects an explicit model when its provider is in `disabled_providers` or the model is in `disabled_models`, with message mentioning `"disabled"`.
- `resolveModel` rejects `free/default` if `default_model` is disabled.
- `resolveModel` resolves `freerouter/coding` from `config.routes.coding`, skipping disabled or cooling entries and selecting the first eligible entry.
- `resolveModel` resolves `free/auto` skipping a cooling first entry and picking the second active entry.
- `resolveModel` resolves `freerouter/coding` via `config.routes` even if a provider named `freerouter` existed (reserved namespace precedence).

In `test/integration/gateway.test.ts`:
- `GET /v1/models` omits models in `disabled_models` and models belonging to `disabled_providers`, omits `free/default` when default is disabled, and includes `freerouter/<name>` only when at least one candidate in `config.routes[name]` is active, enabled, and not cooling.
- `POST /v1/chat/completions` rejects explicit requests for disabled models/providers with `404 model_not_found`.
- `POST /v1/chat/completions` with `model: "freerouter/coding"` routes to the first active non-disabled candidate, falls back across `config.routes.coding` on 429 even when `config.fallback === false`, and skips disabled candidates during fallback.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test test/unit/resolve.test.ts test/integration/gateway.test.ts`
Expected: FAIL because disabled checks and `freerouter/<name>` routing are not implemented.

- [ ] **Step 3: Implement disabled enforcement and `freerouter/<name>` routing**

1. In `src/gateway/resolve.ts`:
   - Export `isModelDisabled(config, providerId, modelId)`.
   - Export `isCustomRoute(requested): string | undefined` (extracts `<name>` for `freerouter/<name>` when `<name>` matches `^[a-zA-Z0-9._-]+$`).
   - Update `resolveAlias` / `resolveModel` to handle `free/default`, `free/auto`, and `freerouter/<name>` before `<provider>/<model>` lookup:
     - For `free/auto` and `freerouter/<name>`, iterate configured candidates, resolving each canonical `provider/model` against active models, checking `!isModelDisabled(...)` and `!isCoolingDown(...)`, and return the first eligible candidate (or a descriptive `model_not_found` error when empty / all disabled / all cooling / none active).
     - For explicit `<provider>/<model>` and `free/default`, reject when `isModelDisabled(config, providerId, modelId)` is true.
2. In `src/router/fallback.ts`:
   - Update `allowFallback` to return `true` for `free/auto`, `free/default`, `isCustomRoute(options.requested) !== undefined`, or `options.config.fallback`.
   - Update `candidateNames()` so `free/auto` uses `config.chain`, `freerouter/<name>` uses `config.routes[name] ?? []`, `free/default` uses `[config.default_model, ...config.chain]`, and explicit uses `config.fallback ? [requested, ...config.chain] : [requested]`. Filter out disabled, inactive, and cooling candidates.
3. In `src/gateway/server.ts`:
   - Filter `GET /v1/models` using `!isModelDisabled(context.config, row.provider, row.model_id)`.
   - Only expose `free/default`, `free/auto`, and each `freerouter/<name>` in `Object.keys(context.config.routes)` when at least one candidate in that alias/route is active, non-disabled, and not cooling (for `free/default`, active and non-disabled).

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm test test/unit/resolve.test.ts test/integration/gateway.test.ts`
Expected: PASS.

---

### Task 3: User Provider File Management & Registry Metadata

**Files:**
- Modify: `src/registry/load.ts`
- Create: `src/registry/user-providers.ts`
- Create: `test/unit/user-providers.test.ts`

**Interfaces:**
- Produces in `src/registry/load.ts`:
  - `LoadProvidersResult` extended cleanly (or helper `loadProviderSources(options?)`) returning `shippedIds: Set<string>` and `userIds: Set<string>` without breaking existing `loadProviders()` callers.
- Produces in `src/registry/user-providers.ts`:
  - `RESERVED_PROVIDER_IDS = new Set(["free", "freerouter"])`
  - `validateNewProviderId(id: string): string | undefined` (checks regex `^[a-z0-9][a-z0-9_-]*$` and rejects reserved IDs)
  - `findUserProviderFiles(providerId: string, userDir?: string): Promise<{ files: string[]; warnings: string[] }>`
  - `writeUserProviderFile(provider: Provider, userDir?: string): Promise<string>` (validates `providerSchema`, writes `<userDir>/<id>.yaml` atomically with `0600`)
  - `deleteUserProviderFiles(providerId: string, userDir?: string): Promise<{ deleted: string[]; warnings: string[] }>`

- [ ] **Step 1: Write failing tests in `test/unit/user-providers.test.ts`**

Verify:
1. `validateNewProviderId` rejects `"free"`, `"freerouter"`, uppercase/spaces, and accepts `"my-custom_1"`.
2. `writeUserProviderFile` writes valid YAML readable by `loadProviders()` with mode `0o600`.
3. `deleteUserProviderFiles` removes every `.yaml`/`.yml` file in `userDir` whose parsed `id` matches (even if the filename is `custom-alias.yml`), leaves other providers' YAML files untouched, and skips malformed YAML files while reporting a warning instead of throwing.
4. `loadProviderSources` accurately reports `shippedIds` vs `userIds` (including when a user file overrides a shipped provider ID).

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test test/unit/user-providers.test.ts`
Expected: FAIL because `src/registry/user-providers.ts` does not exist.

- [ ] **Step 3: Implement `src/registry/user-providers.ts` and `loadProviderSources()`**

Implement atomic YAML write (`writeFile` temp + `chmod(0o600)` + `rename`), ID-matching `.yaml`/`.yml` file scanner that catches YAML/schema errors into `warnings`, and `loadProviderSources()` in `src/registry/load.ts` (reusing shared directory scan logic with `loadProviders()`).

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm test test/unit/user-providers.test.ts test/unit/registry.test.ts test/unit/shipped-providers.test.ts`
Expected: PASS.

---

### Task 4: Transactional Key-Store Batching and Setup State/Commit Engine

**Files:**
- Modify: `src/keys/store.ts`
- Create: `src/setup/state.ts`
- Create: `src/setup/commit.ts`
- Modify: `test/unit/key-store.test.ts`
- Create: `test/unit/setup-state.test.ts`

**Interfaces:**
- Produces in `src/keys/store.ts`:
  - `StagedKeyChange = { action: "set"; key: string } | { action: "delete" }`
  - `applyStagedKeyChanges(changes: Map<string, StagedKeyChange>): Promise<{ applied: string[]; rollback: () => Promise<void> }>`
    - No-ops immediately when `changes.size === 0` (no passphrase prompt).
    - Unlocks/creates `keys.enc` upfront once when file storage is needed (so wrong passphrase aborts before mutating anything).
    - Snapshots prior stored values (`keychain`/`keys.enc`) where available so `rollback()` restores previous state on downstream failure.
- Produces in `src/setup/state.ts`:
  - `SetupState` holding working `config: Config`, `stagedProviders: Map<string, Provider>`, `deletedProviders: Set<string>`, `stagedKeys: Map<string, StagedKeyChange>`, `dirty: boolean`.
  - Pure operations: `createSetupState(config)`, `toggleProviderDisabled(state, id)`, `stageProviderAdd(state, provider, key?)`, `stageProviderKey(state, id, key)`, `stageProviderDelete(state, id)`, `toggleModelDisabled(state, canonicalModel)`, `setDefaultModel(state, canonicalModel | undefined)`, `setAutoChain(state, models)`, `setNamedRoute(state, name, models)`, `deleteNamedRoute(state, name)`, `toggleFallback(state)`, `effectiveProviders(state, baseProviders)`.
- Produces in `src/setup/commit.ts`:
  - `commitSetupState(state: SetupState, options?: { userDir?: string }): Promise<{ warnings: string[] }>`
    - Validates `configSchema` and all `stagedProviders`.
    - Reads backups of existing matching user provider files, applies provider YAML deletes/writes, applies `applyStagedKeyChanges(state.stagedKeys)`, then calls `writeConfig(state.config)`.
    - On error during keys or `writeConfig()`, restores backed-up user provider YAML files, removes newly created provider YAML files, and invokes key rollback before rethrowing.

- [ ] **Step 1: Write failing tests**

In `test/unit/key-store.test.ts`:
- `applyStagedKeyChanges` sets multiple keys and deletes another in a single `keys.enc` unlock, and `rollback()` restores the prior key map when invoked.
- `applyStagedKeyChanges` with empty map does not prompt or create `keys.enc`.

In `test/unit/setup-state.test.ts`:
- Pure state tests: toggling `disabled_providers`, `disabled_models`, `default_model`, `chain`, `routes`, `fallback`, staging provider add + key + delete.
- `commitSetupState` persists config, custom provider YAML, deleted user override files, and staged keys under `FREEROUTER_HOME`.
- Cancel test: creating/mutating `SetupState` without calling `commitSetupState` leaves `config.yaml`, `keys.enc`, and `providers/` completely unchanged.
- Rollback test: simulating a failure when writing `config.yaml` (e.g., making `configPath` unwritable/directory or injecting test seam) restores previously existing user provider YAML and stored keys in `keys.enc`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test test/unit/key-store.test.ts test/unit/setup-state.test.ts`
Expected: FAIL because staged key batching and `src/setup/` do not exist.

- [ ] **Step 3: Implement `applyStagedKeyChanges`, `src/setup/state.ts`, and `src/setup/commit.ts`**

Keep `src/setup/commit.ts` cleanly structured with an optional internal writer seam or filesystem-based verification so rollback is genuinely exercised in tests without production pollution.

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm test test/unit/key-store.test.ts test/unit/setup-state.test.ts`
Expected: PASS.

---

### Task 5: `freerouter setup` Interactive Wizard Command & Docs

**Files:**
- Create: `src/cli/commands/setup.ts`
- Modify: `src/cli/index.ts`
- Modify: `AGENTS.md`
- Create: `test/unit/setup-cli.test.ts`

**Interfaces:**
- Consumes: `SetupState` + operations from `src/setup/state.ts`, `commitSetupState` from `src/setup/commit.ts`, `loadConfig`/`initConfig`, `loadProviderSources`, `resolveProviderKeys`, `maskKey`, `listModels`, `validateNewProviderId`, `routeNameSchema`.
- Produces: `setupCommand(): Command` registered as `freerouter setup` in `src/cli/index.ts`.

- [ ] **Step 1: Write failing CLI non-interactive/help tests in `test/unit/setup-cli.test.ts`**

Verify:
1. `freerouter setup --help` prints command description without touching disk.
2. Invoking `setupCommand()` when `stdin`/`stdout` are not TTYs throws `BadArgumentsError` (exit code 2) without mutating `config.yaml`, `keys.enc`, or `providers/`.
3. Helper formatters (provider label showing `(disabled)`, `(env overrides stored key)`, masked key suffix, model status markers, route summary) behave accurately for env-active and disabled cases.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test test/unit/setup-cli.test.ts`
Expected: FAIL because `src/cli/commands/setup.ts` does not exist.

- [ ] **Step 3: Implement `src/cli/commands/setup.ts` and wire into `src/cli/index.ts`**

Interactive menu structure using `@clack/prompts` (`intro`, `outro`, `select`, `multiselect`, `text`, `password`, `confirm`, `note`, `isCancel`):
1. TTY guard (`if (!process.stdin.isTTY || !process.stdout.isTTY)` throw `BadArgumentsError`).
2. Load config (or prompt to initialize via `initConfig()` if missing, or require `initConfig()` upfront — wait: `initConfig()` ensures directories exist, or better: if `config.yaml` doesn't exist yet, prompt or initialize working default in memory and create dirs on Save! Doing `loadConfig()` with fallback to `createDefaultConfig()` when `ConfigNotFoundError` ensures even **Cancel** on a fresh `FREEROUTER_HOME` leaves zero files on disk!).
3. Main loop (`while (true)`):
   - `Configure providers` — list providers with status (`enabled/disabled`, `key=env|keychain|file|missing`, `user-override`, `(env overrides stored key)`), plus **Add custom provider**:
     - Selecting an existing/staged provider offers:
       - `Enable locally` / `Disable locally`
       - `Set / replace API key` (warns if `key_env` is active in shell)
       - `Remove provider` -> `Disable locally (keep key & override)` OR `Delete stored key and local override` (requires `confirm`, notes if `key_env` is still set in shell).
   - `Configure models` — active cached models:
     - `Disable / re-enable models` (`multiselect` or toggle loop)
     - `Set default model (free/default)` (select active non-disabled model or clear)
   - `Configure routing` — manage:
     - `Default auto chain (free/auto)` (`config.chain`: add/reorder/remove active models)
     - `Custom named routes (freerouter/<name>)` (create route e.g. `gpt6` / `coding`, edit candidates, delete route)
   - `Fallback: <enabled|disabled>` — toggle `state.config.fallback`
   - `Compression: not implemented` — display note explaining compression will be implemented later; make no config change
   - `Save and exit` — commit staged changes via `commitSetupState(state)`, show summary + any env warnings, exit `0`
   - `Cancel` (or `isCancel` on main menu; `isCancel` inside a submenu returns to parent menu or aborts cleanly without saving) — exit `0` without writing anything.

4. Update `AGENTS.md`:
   - Add `setup` to Implemented CLI surface, document `disabled_providers`, `disabled_models`, `routes` (`freerouter/<name>`), and atomic `writeConfig()`.

- [ ] **Step 4: Run full verification suite**

Run:
- `pnpm format`
- `pnpm check`
- `pnpm build`
- `node dist/cli.js setup --help`
Expected: All pass cleanly.

---

### Self-Review Checklist (verified against `docs/superpowers/specs/2026-11-27-interactive-setup-design.md`)

- **Spec coverage:**
  - `disabled_providers`, `disabled_models`, `routes` + atomic `writeConfig()`: Task 1
  - Central enforcement in `resolveModel()`, `/v1/models`, and fallback + `freerouter/<name>`: Task 2
  - User provider YAML CRUD + malformed skip + reserved IDs: Task 3
  - Staged key batching + in-memory setup state + transactional commit/rollback: Task 4
  - Interactive `freerouter setup` nested wizard + TTY guard + compression notice + `AGENTS.md`: Task 5
- **Type consistency:** `Config` (`disabled_providers`, `disabled_models`, `routes`), `SetupState`, `StagedKeyChange`, `commitSetupState`, `isModelDisabled`, `isCustomRoute`, `validateNewProviderId` match across tasks.
- **Proportion:** Concise task boundaries, exact signatures, pinned Review Focus tests.
