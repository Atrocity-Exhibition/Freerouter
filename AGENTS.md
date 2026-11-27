# AGENTS.md

## Status

Gateway MVP (M2). Implemented: `init`, `providers`, `sync`, `models`, `start`,
`env`, `use`, `test`, provider schema/override, SQLite cache, the gateway routes
`/health`, `/v1/models`, `/v1/chat/completions`, and tests. Not implemented yet:
key storage, fallback/cooldowns, `chain`, `status`, `token rotate`, embeddings.
Keys come only from `key_env`. Do not claim unimplemented features work. If code
and this file disagree, trust the code and update this file.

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
  `keys.enc`, `cache.db`, `logs/`. Never commit keys or user data; never write
  keys to config or logs; mask keys to the last four characters.
- Never log prompts or responses, only metadata.
- Every list command supports `--json`.
- Exit codes: `0` success, `1` general error, `2` bad arguments, `3` missing
  key, `4` provider unreachable.

## Stack

Node.js 24+ (dev machine is on 26), pnpm, ESM, TypeScript strict.

- CLI: commander
- Server: Hono + `@hono/node-server`
- Validation: zod; YAML: `yaml`; prompts: `@clack/prompts` (not wired yet)
- SQLite: `node:sqlite` (no native dependency)
- Build: tsup; test: vitest; lint/format: Biome

Commands:

```bash
pnpm dev init             # run the CLI from source; do not use `pnpm dev -- ...`
pnpm dev start            # foreground gateway
pnpm dev env              # base URL + gateway token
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
- `src/gateway/` — Hono app, auth, model resolution, chat forwarding
- `providers/` — shipped provider YAML at package root (not `src/providers/`)
- `test/` — fixtures, mock upstream, unit + integration tests

## Provider registry

- One YAML file per provider under `providers/`; adding a provider must not
  require code changes. User files in `~/.freerouter/providers/` override
  shipped files with the same `id`.
- Required fields: `id`, `name`, `base_url`, `api_style`, `auth`, `free_rule`.
  Only `api_style: openai` is in scope for v1.
- `free_rule` types: `suffix`, `price_zero` (prompt and completion prices both
  `0`), `allowlist`.
- Malformed provider YAML is skipped with a warning, never crashes the gateway.
- `providers/unorouter.yaml` is the first shipped provider; its `base_url` and
  `signup_url` are confirmed. `key_env` is `UNOROUTER_API_KEY`.

## Sync, cache, cooldowns

- SQLite `cache.db` tables: `models`, `cooldowns`, `usage`.
- A model missing from a resync is marked inactive, never deleted. This keeps
  favorites and chains intact through temporary provider outages.
- M2 still reads provider keys only from `key_env`; keychain/`keys.enc` is not
  implemented yet.
- Planned cooldown behavior (not implemented yet):
  - `429`: honor `Retry-After`, else 60s.
  - `5xx`/timeout: retry once on the same model, then fall back; 30s cooldown.
  - `401`/`403`: do not retry; mark the provider key invalid until the key
    changes.
  - `400`/`404` for the model: fall back; mark the model inactive until the next
    sync.
- Request timeout is 60s to first byte, configurable.

## Routing and streaming

- Implemented aliases: `provider/model` selects directly; `free/default`
  resolves to `default_model`; `free/auto` resolves to the first chain entry.
  Cooldown-aware `free/auto` and fallback are not implemented yet.
- Split on the first slash only, so `provider/model/with/slashes` keeps the
  provider id and the full model id.
- Fall back only before the first streamed byte. After streaming starts, pass
  errors through; switching models mid-answer corrupts the output.
- Explicit model requests do not fall back by default; aliases do.
  `fallback: true` enables it. The spec flags this default as needing
  confirmation. Fallback itself is not implemented yet.
- Forward the body unchanged except: strip the provider prefix and replace the
  auth header with the provider key. Drop the client `authorization`, `cookie`,
  `host`, `content-length`, `accept-encoding`, and hop-by-hop headers. Pass SSE
  through unbuffered. Add `x-freerouter-model` to successful responses.

## Gateway API

- Implemented: `GET /health` (no auth), `GET /v1/models`, and
  `POST /v1/chat/completions` with `stream: true`. Embeddings are not
  implemented yet.
- Every request except `/health` requires
  `Authorization: Bearer <gateway_token>`; otherwise 401
  `invalid_gateway_token`.
- `/v1/models` reads active cached models and returns `provider/model` IDs.
  Aliases `free/default` and `free/auto` appear when configured and active.
- Errors use the OpenAI error shape plus a `freerouter` field. Implemented codes:
  400 `invalid_request`, 401 `invalid_gateway_token`, 404 `model_not_found`, 424
  `provider_key_missing`, 502 `upstream_error`, 504 `upstream_timeout`.
  `all_models_failed` belongs to the later fallback milestone.
- Upstream non-2xx responses pass through with their status and body.
- Logs are JSON lines in `~/.freerouter/logs/`, rotated daily, 7 days kept.
  Gateway request logging is not wired yet.

## CLI surface

Implemented: `init` (safe to re-run), `providers`, `sync [provider]`, `models`
(`--provider`, `--search`, `--tools`, `--json`), `start` (`--port`, `--bind`),
`env` (`--format openai|json`), `use <provider/model>`, `test <provider/model>`
(`--prompt`, `--json`).

Planned: `key set|rm|list`, `chain set|show|clear`, `status`, `token rotate`,
and guided setup with no arguments. `sync` exits non-zero if every provider
fails.

## Testing

- `pnpm check` is the gate: Biome, `tsc --noEmit`, then Vitest.
- Automated tests must never call real providers. Unit tests use recorded
  model-list fixtures; integration tests use a local mock upstream.
- Gateway integration tests cover auth, model listing, aliases, non-streaming
  forwarding, incremental SSE, unknown models, missing keys, and upstream error
  pass-through.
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
- Do not write `pnpm dev -- <command>`. This pnpm setup passes the literal `--`
  to tsx. Use `pnpm dev <command>`.

## Open decisions

- Additional v1 providers and their free-rule type.
- Whether explicit-model requests should fall back by default (spec says no).
