# AGENTS.md

## Status

Gateway M4 reliability + key storage + interactive setup + usage tracking. Implemented: `init`,
`setup`, `providers`, `sync`, `models`, `start`, `env`, `use`, `test`,
`chain set|show|clear`, `status`, `usage`, `token rotate`, `key set|rm|list`, `update`,
`uninstall`, provider schema/override, SQLite cache, persistent cooldowns and token/latency usage tracking,
OS-keychain/local key-file storage, metadata-only request logs, auto routing
(`free/auto`) with custom named routes (`freerouter/<name>`), global disabled
providers/models,
and the gateway routes `/health`, `/v1/models`, `/v1/chat/completions`.
Embeddings and prompt/response compression remain unimplemented. Do not claim
unimplemented features work. If code and this file disagree, trust the code and
update this file.

## What FreeRouter is

A local CLI plus an OpenAI-compatible gateway that exposes free models from
configured providers at `http://127.0.0.1:8787/v1`. v1 is local-only: no paid
routing, no hosted/multi-user service, no key sharing, no translation for
non-OpenAI providers, and no dashboard.

## Non-negotiable constraints

- Bind `127.0.0.1` by default. `--bind 0.0.0.0` must warn and keep the gateway
  token required.
- No telemetry. Outbound traffic goes only to configured provider `base_url`s.
- All state lives under `~/.freerouter/`: `config.yaml`, `providers/`,
  `keys.json`, `cache.db`, `logs/`. Never commit keys or user data; never write
  keys to config or logs; mask keys to the last four characters.
- Provider keys live in the OS keychain when available, otherwise in
  `keys.json` (mode `0600`, atomically written). `FREEROUTER_KEY_STORE=file`
  forces the file backend. There is no passphrase and no encryption at rest.
- Never log prompts or responses, only metadata.
- Every list command supports `--json`.
- Exit codes: `0` success, `1` general error, `2` bad arguments, `3` missing
  key, `4` provider unreachable.

## Stack

Node.js 24+ (dev machine is on 26), pnpm, ESM, TypeScript strict.

- CLI: commander
- Server: Hono + `@hono/node-server`
- Validation: zod; YAML: `yaml`; prompts: `@clack/prompts`
- Keychain: `@napi-rs/keyring` (prebuilt native)
- SQLite: `node:sqlite` (no native dependency)
- Build: tsup; test: vitest; lint/format: Biome

Commands:

```bash
pnpm dev init             # run the CLI from source; do not use `pnpm dev -- ...`
pnpm dev start            # foreground gateway
pnpm dev env              # base URL + gateway token
pnpm dev key set <provider>
pnpm dev key list
pnpm dev use <provider/model>
pnpm dev test <provider/model>
pnpm build                # dist/cli.js
pnpm typecheck
pnpm test
pnpm check                # biome + typecheck + test
pnpm format
```

Use `FREEROUTER_HOME=$(mktemp -d)` to isolate runs from the real
`~/.freerouter`.

## Layout

- `src/cli/` — commander entry and commands
- `src/config/` — paths, schema, load/init
- `src/registry/` — provider schema, loader, free rules, provider auth
- `src/sync/` — fetch/normalize provider models
- `src/store/` — `node:sqlite` DB, migrations, model queries
- `src/keys/` — keychain/local-file storage and secret prompting
- `src/gateway/` — Hono app, auth, model resolution, chat forwarding
- `providers/` — shipped provider YAML at package root (not `src/providers/`)
- `test/` — fixtures, mock upstream, unit + integration tests

## Provider registry

- One YAML file per provider under `providers/`; adding a provider must not
  require code changes. User files in `~/.freerouter/providers/` override
  shipped files with the same `id`.
- Required fields: `id`, `name`, `base_url`, `api_style`, `auth`, `free_rule`.
  `auth.type` supports `bearer`, `header`, and `none` (`key_env` is optional for
  keyless providers). Optional metadata fields: `description`, `limits`
  (`requests_per_second`, `requests_per_minute`, `requests_per_day`,
  `tokens_per_day`, `note`, `tight_daily_quota`), `caveats`, `signup_url`, and
  `extra_headers`. Only `api_style: openai` is in scope for v1.
- `free_rule` types: `suffix`, `prefix`, `price_zero` (prompt and completion
  prices both `0`), `allowlist`.
- Malformed provider YAML is skipped with a warning, never crashes the gateway.
- Shipped providers:
  - `unorouter.yaml` — free models use the `:free` suffix;
    `key_env: UNOROUTER_API_KEY`.
  - `apinex.yaml` — free models use the `free/` prefix;
    `key_env: APINEX_API_KEY`.
  - `blaze.yaml` — free models use the `free/` prefix;
    `key_env: BLAZE_API_KEY`.
  - `electronhub.yaml` — free models use the `:free` suffix;
    `key_env: ELECTRONHUB_API_KEY`.
  - `bazaarlink.yaml` — free models use the `:free` suffix;
    `key_env: BAZAARLINK_API_KEY`.
  - `openrouter.yaml` — free models use the `:free` suffix;
    `key_env: OPENROUTER_API_KEY`.
  - `gemini.yaml` — Google Gemini via OpenAI-compatible endpoint;
    `key_env: GEMINI_API_KEY`.
  - `nvidia.yaml` — NVIDIA NIM serverless models;
    `key_env: NVIDIA_API_KEY`.
  - `groq.yaml` — Groq open models free tier;
    `key_env: GROQ_API_KEY`.
  - `mistral.yaml` — Mistral AI experimentation tier;
    `key_env: MISTRAL_API_KEY`.
  - `zai.yaml` — Zhipu GLM-4-Flash free tier;
    `key_env: ZAI_API_KEY`.
  - `agnes.yaml` — Agnes AI flash models (`agnes-` prefix);
    `key_env: AGNES_API_KEY`.
  - `inferbase.yaml` — Inferbase managed models under $2.00/1M output tokens;
    `key_env: INFERBASE_API_KEY`.

## Provider caveats

- **APInex:** model discovery works on a fresh account, but chat requests fail
  until the account makes a one-time top-up of **$5 or more**. That unlocks
  **25M free tokens daily for life**. Without it, APInex returns:
  `Make a single top-up of $5 or more to unlock 25M free tokens daily for life.`
  The `free/` models are not unconditionally free for new accounts.
- **BlazeAPI:** 450,000 tokens/day on `free/` models at 10 requests/minute.
  Requires email verification upon signup. No credit card required.
- **Electron Hub:** free models (`:free`) use Neutrinos instead of credits. Free
  tier accounts receive 10 Neutrinos daily (resets at 21:00 UTC), costing 1-2
  Neutrinos per request. No credit card required.
- **OpenRouter:** 20 requests/minute limit on free tier models.
- **Gemini:** 15 RPM / 1,500 RPD for Flash models; 2 RPM for Pro models. Free tier
  prompts/responses may be logged and used by Google for training. No card required.
- **NVIDIA NIM:** 1,000 free trial credits given upon email signup (expandable to 5,000).
- **Groq:** Free tier with 30 RPM, 1,000 RPD. No card required.
- **Mistral AI:** Experimentation tier allows 1 request/second on open models.
- **Z.ai:** `glm-4-flash` is completely free ($0/1M tokens).
- **Inferbase:** Free plan ($0/mo, no card required) allows 100 managed requests/day
  and $0.50 of model token usage/day on models costing $\le \$2.00/1\text{M}$ output tokens.

## Sync, cache, cooldowns

- SQLite `cache.db` tables: `models`, `cooldowns`, `usage` (schema v2 tracks
  `requested_model`, `status`, `latency_ms`, `ttfb_ms`, `tokens_in`, `tokens_out`,
  `estimated`, `streamed`). `usage_retention_days` (default `90`) is pruned on
  `freerouter start`.
- A model missing from a resync is marked inactive, never deleted. This keeps
  favorites and chains intact through temporary provider outages.
- M3 reads provider keys from `key_env` first, then the OS keychain or
  `keys.json`. `providers` reports `env`, `keychain`, `file`, or `missing`.
- `gateway start` preloads keys once; per-request gateway code never prompts.
- `start` syncs when the cache is empty, skips providers declaring `key_env`
  with no resolved key (keyless providers still sync), and resyncs every
  `sync_interval_hours` while running. Config, token, and key changes require a
  gateway restart.
- Cooldown behavior:
  - `429`: honor `Retry-After`, else 60s.
  - `5xx`/timeout: retry once on the same model, then fall back; 30s cooldown.
  - `401`/`403`: do not retry; mark the provider key invalid until the key
    changes.
  - `400`/`404` for the model: fall back; mark the model inactive until the next
    sync.
- Request timeout is 60s to first byte, configurable.

## Key storage

- `key set` prompts with hidden input; `key list` masks to `****` plus the last
  four characters; `key rm` removes the stored entry.
- OS keychain: `@napi-rs/keyring` (macOS Keychain, Windows Credential Manager,
  Linux Secret Service). Linux requires Secret Service; if unavailable, fall
  back to the local key file (no kernel keyutils, so keys persist).
- `keys.json`: versioned JSON (`{"version":1,"keys":{...}}`) written atomically
  with mode `0600`. There is no passphrase and no encryption; file permissions
  are the only protection. `FREEROUTER_KEY_STORE=file` forces this backend.
- A legacy `keys.enc` is never read. Commands that touch keys warn once and ask
  the user to re-enter keys and remove the old file.

## Routing and streaming

- Implemented aliases: `provider/model` selects directly; `free/auto` resolves
  across all active, enabled cached models (excluding `auto_disabled`), trying
  any `config.chain` entries first in priority order; `freerouter/<name>`
  resolves to the first active, non-disabled, non-cooling entry in
  `config.routes[name]`.
- `free` and `freerouter` are reserved provider namespaces; `disabled_providers`
  and `disabled_models` block models globally across `/v1/models`,
  `resolveModel()`, and aliases, while `auto_disabled` excludes models from
  `free/auto` only.
- Split on the first slash only, so `provider/model/with/slashes` keeps the
  provider id and the full model id.
- Aliases (`free/auto`, `freerouter/<name>`) fall back through their list, but
  only before the first streamed byte. After streaming starts, pass errors
  through; switching models mid-answer corrupts the output.
- Explicit model requests never fall back: the client asked for that model, and
  silently swapping it can change tools, context, or vision. An unknown or
  disabled explicit model returns 404 `model_not_found`.
- `freerouter use <provider/model>` prepends the model to `config.chain`, making
  it the first `free/auto` candidate (the effective primary model).
- Routing strategies are configured per route (`auto_strategy` for `free/auto`,
  `route_strategies[name]` for `freerouter/<name>`, defaulting to `priority`):
  `priority`, `fill-first`, `auto` (live multi-factor scorer),
  `context-optimized`, `least-used`, `lkgp`, `p2c`, `round-robin`, `random`, and
  `strict-random`.
- Forward the body unchanged except: strip the provider prefix, replace the
  auth header with the provider key, and for `stream: true` requests inject
  `stream_options: { include_usage: true }` unless already set by the client
  (stripping the trailing empty-choices usage chunk when injected). Drop the
  client `authorization`, `cookie`, `host`, `content-length`, `accept-encoding`,
  and hop-by-hop headers. Pass SSE through unbuffered. Add `x-freerouter-model`
  to successful responses. When an upstream response omits token counts,
  estimate tokens (`Math.ceil(chars / 4)`, `estimated: true`); mid-stream client
  disconnects record `"aborted"` without inflating error rates.

## Gateway API

- Implemented: `GET /health` (no auth), `GET /v1/models`, and
  `POST /v1/chat/completions` with `stream: true`. Embeddings are not
  implemented yet.
- Every request except `/health` requires
  `Authorization: Bearer <gateway_token>`; otherwise 401
  `invalid_gateway_token`.
- `/v1/models` reads active, non-disabled cached models and returns
  `provider/model` IDs. `free/auto` and configured `freerouter/<name>` routes
  appear when active, enabled, and non-cooling.
- Errors use the OpenAI error shape plus a `freerouter` field. Implemented codes:
  400 `invalid_request`, 401 `invalid_gateway_token`, 404 `model_not_found`, 424
  `provider_key_missing`, 424 `provider_key_invalid`, 500 `internal_error`, 502
  `upstream_error`, 504 `upstream_timeout`. `all_models_failed` is returned when
  every candidate in an alias route fails.
- Upstream non-2xx responses pass through with their status and body.
- Logs are metadata-only JSON lines in `~/.freerouter/logs/`, rotated daily,
  with 7 days kept.

## CLI surface

Implemented: `init` (safe to re-run), `setup` (interactive configuration wizard),
`providers` (`--enabled`, `--json`), `sync [provider]` (`--all`, `--json`), `models` (`--provider`,
`--search`, `--tools`, `--enabled`, `--all`, `--json`), `start` (`--port`, `--bind`),
`env` (`--format openai|json`), `use <provider/model>`, `test <provider/model>`
(`--prompt`, `--json`), `chain set|show|clear`, `status`, `usage` (`--since`, `--by`, `--json`), `token rotate`,
`key set|rm|list` (`--json` on list), `update` (`--check`, `--force`, `--json`),
`uninstall` (`--yes`, `--purge`, `--keep-data`). Running `freerouter` with no arguments in
a TTY opens `setup`.

`setup` navigates submenus back with `Esc` / `←` (staying on the main menu for
`Esc`), and quits only on `Ctrl+C` (or `Exit`). `Configure providers` shows
compact rate-limit/caveat hints, renders each provider's description, free rule,
limits, caveats, and signup details inside `Manage provider`, and lets you test
a provider's cached models. `Configure models` opens the interactive model
picker (`x` disable, `t` test selected/current, `u` test all or filtered models
with provider-interleaved RPM/RPS pacing, tight-quota confirmation, and
`429`/`401` skipping, `f` or post-test `y/n` prompt to disable failed models,
`s` search, `Enter`/`Esc`/`q` back).

`setup` → `Configure routing` edits `free/auto` and custom routes. `free/auto`
includes all active enabled models by default (no Add option) and supports
`Disable / enable models` (`auto_disabled`), `Priority order` (interactive
order picker updating `config.chain` via grab/drop, `u`/`d`, `t` top, `b`
bottom, `s` find, `r` reset), `Strategy` (`auto_strategy`), and `Update` (tests
every active model with live progress using a `1+1` prompt and lets you disable
selected failures in `auto_disabled`). Each custom route has a model list (add,
interactive reorder, remove, clear), `Strategy` (`route_strategies`), `Update`
(tests route models with live progress and lets you remove selected failures
from the route), and delete.
`freerouter status` includes a one-line `Usage totals:` summary (`usage_totals`
in `--json`); `freerouter usage` supports `--since <duration>`,
`--by model|provider|day`, and `--json`.
`Import / export routes` reads and writes a JSON file
(`{ "auto": [...], "auto_disabled": [...], "auto_strategy": "...", "routes": { "name": [...] }, "route_strategies": { "name": "..." } }`,
default `~/.freerouter/routes.json`); import merges custom routes and their
strategies by name and replaces `auto`/`auto_disabled`/`auto_strategy` when
present.

Planned: compression (shown as `not implemented` in `setup`). `sync` exits
non-zero if every provider fails.

## Testing

- `pnpm check` is the gate: Biome, `tsc --noEmit`, then Vitest.
- Automated tests must never call real providers. Unit tests use recorded
  model-list fixtures; integration tests use a local mock upstream.
- Gateway integration tests cover auth, model listing, aliases, non-streaming
  forwarding, incremental SSE, unknown models, missing keys, and upstream error
  pass-through.
- Key tests cover local key-file round-trip, format rejection, and masking. OS-keychain success is not
  automated.
- Tests set `FREEROUTER_HOME` to a temp dir; keep path resolution lazy so this
  works. The gateway tests use an in-memory SQLite database.
- Real keys/providers are a small manual pass only.

## Toolchain gotchas

- tsup/esbuild rewrites `node:sqlite` to `sqlite` and breaks the bundle. Keep
  the runtime import in `src/store/db.ts` as
  `createRequire(...)("node:sqlite")` with a type-only import. Do not replace it
  with a static import.
- `pnpm exec biome` misresolves in this environment; use `pnpm check`,
  `pnpm format`, or `./node_modules/.bin/biome`.
- `@napi-rs/keyring` is loaded with `createRequire(...)` because it is a native
  optional-platform package; do not replace it with a static import. Linux
  requires Secret Service, otherwise keys fall back to `keys.json`.
- `keys.json` is plaintext; keep it out of backups and never commit it.
- Do not write `pnpm dev -- <command>`. This pnpm setup passes the literal `--`
  to tsx. Use `pnpm dev <command>`.

## Open decisions

- Whether explicit-model requests should fall back by default (spec says no).
