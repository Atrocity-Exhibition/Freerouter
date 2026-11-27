# Interactive Setup Design

## Intent

Add `freerouter setup`, an interactive configuration wizard that lets a local
user manage providers, cached models, routing, fallback, and future settings
without editing YAML manually.

The wizard is for configuration management, not gateway operation. It must
preserve FreeRouter's local-only behavior and existing key-storage guarantees.

## Goals

- Provide a nested menu that can be revisited until the user chooses to save.
- Configure providers, models, routing, and fallback in one flow.
- Make provider removal explicit:
  - **Disable locally**: stop using the provider while preserving its key and
    local override.
  - **Delete stored key and local override**: remove stored credentials and the
    provider's user override(s) after explicit confirmation.
- Support custom named routing aliases such as `freerouter/gpt6` and
  `freerouter/coding` alongside `chain` (`free/auto`).
- Give disabled providers and models a global runtime effect across the
  gateway while preserving user preferences across syncs.
- Stage all wizard edits (config, keys, custom provider YAML, and deletions) in
  memory and commit only on **Save and exit**.
- Reuse existing provider registry, cached model database, config schema, and
  `@clack/prompts`.
- Keep cancellation safe: cancelling or aborting must not partially write the
  configuration, keys, or provider files.
- Show compression as unavailable until that feature is implemented.

## Non-goals

- Implementing compression.
- Editing shipped provider YAML files.
- Replacing existing focused commands such as `key`, `models`, `use`, or
  `chain`.
- Building a full-screen terminal UI.
- Preserving arbitrary unrecognized top-level YAML keys outside `configSchema`
  (existing config schema validation remains canonical).

## Config & Runtime Semantics

Extend `config.yaml` (`configSchema`) with backward-compatible optional fields
defaulted at parse time:

- `disabled_providers: string[]` (default `[]`)
- `disabled_models: string[]` (default `[]`)
- `routes: Record<string, string[]>` (default `{}`)

`writeConfig()` is upgraded globally to write atomically (temp file in the same
directory with mode `0600` followed by `rename()`).

### Reserved namespaces & route names

- `free` and `freerouter` are reserved gateway namespaces. Custom providers added
  via `freerouter setup` cannot use `id: "free"` or `id: "freerouter"`.
- Route resolution handles `free/default`, `free/auto`, and `freerouter/<name>`
  before `<provider>/<model>` lookup, so custom routes cannot be shadowed.
- Route names under `config.routes` must match `^[a-zA-Z0-9._-]+$` (no `/`).

### Global runtime effect of disabled entries

A model `provider/model` is blocked whenever `provider` is in
`disabled_providers` or `provider/model` is in `disabled_models`:

- **Central enforcement in `resolveModel()`:** reject disabled providers/models
  with `model_not_found` and an explicit disabled message (`Provider "<id>" is
  disabled.` or `Model "<provider/model>" is disabled.`).
- **Gateway `/v1/models`:** filter out models from `disabled_providers` and
  `disabled_models`, and only expose `free/default`, `free/auto`, or
  `freerouter/<name>` when at least one eligible (active, non-disabled,
  non-cooling) target exists.
- **Fallback candidate selection:** `candidateNames()` skips disabled targets.
- **Sync & persistence:** `freerouter sync` continues to manage `models.active`
  for upstream liveness without clearing `disabled_providers`,
  `disabled_models`, `chain`, or `routes`. Stale/inactive entries remain in
  `chain` and `routes` and are skipped at runtime until re-synced or removed.

### Custom named routes (`freerouter/<name>`)

Named routes stored under `config.routes[name]` define ordered candidate lists
of canonical `provider/model` IDs:

- `POST /v1/chat/completions` with `model: "freerouter/<name>"` resolves to the
  first active, non-disabled, non-cooling candidate in `config.routes[name]`.
- Because `freerouter/<name>` is a routing alias (like `free/auto` and
  `free/default`), it **always permits fallback** across its ordered candidate
  list regardless of `config.fallback`.
- Existing `use` and `chain set` continue to accept canonical `provider/model`
  entries; `setup` warns when adding disabled models or preserves existing
  entries cleanly.

## Proposed interaction

```text
FreeRouter Setup

› Configure providers
  Configure models
  Configure routing (chain & custom aliases)
  Fallback: enabled
  Compression: not implemented
  Save and exit
  Cancel
```

### Provider configuration

List shipped + user-defined providers with current status (enabled/disabled,
key status `env`/`keychain`/`file`/`missing` with masked suffix only, and
user-override indicator). If a `key_env` environment variable is active, display
`(env overrides stored key)`.

Actions inside the provider submenu:

- **Add custom provider**: prompt for `id` (validated against `[a-z0-9-]+` and
  excluding `"free"` / `"freerouter"`), `name`, `base_url`, `free_rule`
  (`suffix`, `prefix`, `allowlist`, or `price_zero`), optional `key_env`, and
  optional API key. Defaults `api_style: "openai"`, `auth: { type: "bearer" }`,
  and `models_endpoint: "/models"`. Staged as a `Provider` definition to write
  under `~/.freerouter/providers/<id>.yaml` (and optional staged key).
- **Enable / Disable locally**: toggles membership in staged
  `disabled_providers`; disabling preserves keys and overrides.
- **Set / replace API key**: stages a new API key using hidden input (warns if
  `key_env` is currently set in the shell and overrides stored keys).
- **Remove provider**: presents explicit choices:
  - **Disable locally** (reversible, preserves key and user override)
  - **Delete stored key and local override** (requires explicit confirmation;
    stages deletion of stored key from keychain/`keys.enc` and deletion of all
    `.yaml`/`.yml` user files in `~/.freerouter/providers/` whose parsed `id`
    matches, skipping malformed files with a warning; warns if `key_env` is set
    in the shell because environment variables cannot be unset by FreeRouter).

Shipped provider definitions in the package are never modified or deleted.
Provider API keys are never displayed unmasked or written to config/logs.

### Model configuration

Show active cached models (indicating disabled and default markers):

- **Disable / re-enable models**: toggle membership in staged
  `disabled_models`. Disabled models remain in SQLite cache and can be
  re-enabled anytime.
- **Set default model (`free/default`)**: pick an active, non-disabled cached
  model as staged `default_model` (or clear it).

### Routing configuration

Manage both:

- **Default auto chain (`free/auto`)**: edit the ordered candidate list of
  canonical `provider/model` identifiers (`config.chain`).
- **Custom named routes (`freerouter/<name>`)**: create, edit, reorder, or
  delete named routes in `config.routes`, e.g.:

```text
freerouter/gpt6
freerouter/coding
```

New/edited route entries are validated as canonical `provider/model` IDs present
in active cached models; existing stale entries can be kept or removed.

### Fallback and compression

- **Fallback**: toggles staged `config.fallback` (`true` / `false`).
- **Compression**: displayed as `Compression: not implemented` (read-only notice;
  cannot write an unsupported setting).

### Staging, Save, and Cancel

All edits remain in a staged in-memory plan (`config` copy, staged user provider
additions/deletions, staged key updates/deletions). On **Save and exit**:

1. Validate final config against `configSchema` and all staged provider schemas.
2. If any key changes require encrypted file storage (`keys.enc`), unlock or
   initialize `keys.enc` upfront once (so wrong passphrase fails before any
   disk mutation).
3. Apply staged user provider YAML writes/removals in `~/.freerouter/providers/`
   (capturing in-memory backups to roll back if a later step fails).
4. Apply staged key updates/deletions using the key store (capturing previous
   stored values when available to roll back on `config.yaml` failure).
5. Atomically write `config.yaml` via temp file + rename (`0600`). If writing
   `config.yaml` fails, attempt best-effort rollback of provider files and keys
   and report any failure clearly.

On **Cancel** (or Ctrl+C / non-interactive abort), exit cleanly without modifying
`config.yaml`, key storage, user provider YAML files, or SQLite.

## Approaches considered

1. **Nested `@clack/prompts` menus — chosen.** Matches the existing CLI,
   supports revisiting sections, and adds no dependency or terminal framework.
2. **One-pass questionnaire.** Smaller but poor for revisiting provider/model
   state and awkward for destructive actions.
3. **Full-screen terminal UI.** More interactive but adds disproportionate
   complexity for the current CLI.

## Constraints

- Use the existing Node.js, TypeScript, Commander, Zod, YAML, SQLite, and
  `@clack/prompts` stack.
- Keep `127.0.0.1` and gateway authentication defaults unchanged.
- Never log or print API keys except through existing masked key-list behavior.
- Save `config.yaml` atomically (temp file + rename).
- Follow existing exit-code and `FREEROUTER_HOME` behavior.

## Acceptance criteria

- `freerouter setup` launches the nested menu and fails cleanly with exit code 2
  when stdin/stdout are not interactive TTYs.
- The user can enter and leave each configuration section repeatedly.
- Cancel leaves config, keys, provider overrides, and cached models unchanged.
- Provider disable is reversible, preserves keys/overrides, and blocks the
  provider globally at runtime.
- Provider deletion requires confirmation, removes only the selected
  provider's stored key and matching user YAML override(s), and notes if an
  environment key variable is still set.
- Model disable/re-enable and default selection persist and take effect across
  `/v1/models`, `resolveModel()`, aliases, and fallback.
- Custom named routes (`freerouter/<name>`) and `chain` validate, persist in
  order, and always allow fallback across their candidate list.
- Fallback toggles persist.
- Compression is clearly marked unavailable and is not persisted.
- Existing commands and all existing tests continue to pass.
