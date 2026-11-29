# FreeRouter

FreeRouter is a local CLI and OpenAI-compatible gateway for using free models from configured providers. It exposes a single endpoint at `http://127.0.0.1:8787/v1` and can route requests across models, with fallback before streaming begins.

## Features

- OpenAI-compatible `GET /v1/models` and `POST /v1/chat/completions` endpoints, including streaming.
- Automatic routing through `free/auto` and named routes exposed as `freerouter/<name>`.
- Ten routing strategies: `priority`, `fill-first`, `auto`, `context-optimized`, `least-used`, `lkgp`, `p2c`, `round-robin`, `random`, and `strict-random`.
- Interactive setup for providers, models, routes, priorities, and strategies.
- Provider registry based on YAML; user provider definitions can override shipped definitions.
- Provider keys stored in the OS keychain when available, or in a local file with restricted permissions.
- Metadata-only request logs; prompts and responses are not logged by FreeRouter.

Embeddings and prompt/response compression are not implemented.

## Requirements

- Node.js 24 or newer
- pnpm

## Get started

Clone the repository and build the CLI:

```bash
git clone <repository-url>
cd FreeRouter
pnpm install
pnpm build
```

Run the interactive setup wizard:

```bash
node dist/cli.js setup
```

Configure at least one provider key when prompted. Then start the gateway:

```bash
node dist/cli.js start
```

The gateway listens on `127.0.0.1:8787` by default. In another terminal, print the OpenAI client settings:

```bash
node dist/cli.js env
```

Use the printed `OPENAI_BASE_URL` and `OPENAI_API_KEY` with an OpenAI-compatible client. The gateway token is required for all endpoints except `/health`.

For development, run CLI commands from source with `pnpm dev <command>` (do not insert `--`):

```bash
pnpm dev setup
pnpm dev start
```

## Providers and keys

FreeRouter ships provider definitions for:

| Provider | Notes |
| --- | --- |
| Agnes | Flash models |
| APInex | Requires a one-time account top-up of at least $5 to unlock its advertised free daily tokens. |
| Bazaarlink | Free models use the `:free` suffix. |
| BlazeAPI | Free tier has daily token and request-rate limits; email verification is required. |
| Electron Hub | Free tier uses daily Neutrinos, which reset at 21:00 UTC. |
| Google Gemini | OpenAI-compatible endpoint; Google's free tier may log prompts and responses and use them for training. |
| Groq | Free tier has request-rate and daily limits. |
| Inferbase | Free plan has daily request and token-usage limits. |
| Mistral AI | Experimentation tier is rate limited. |
| NVIDIA NIM | Signup includes trial credits. |
| OpenRouter | Free models have a request-rate limit. |
| Z.ai | Includes the free `glm-4-flash` model. |
| UnoRouter | Free models use the `:free` suffix. |

Provider availability, pricing, and limits can change; check each provider's current terms before use. Some providers' “free” access is conditional or limited.

Manage keys with the CLI:

```bash
freerouter key set <provider>
freerouter key list
freerouter key rm <provider>
```

Keys are read from a provider's configured environment variable first, then from the OS keychain or `~/.freerouter/keys.json`. The file backend is plaintext (mode `0600`); it is not encrypted. Set `FREEROUTER_KEY_STORE=file` to force file storage.

## Routing

- `provider/model` selects one model explicitly. Explicit requests do not fall back to another model.
- `free/auto` tries active, enabled cached models, using the configured priority list first and then other eligible models.
- `freerouter/<name>` uses the ordered models in a custom named route.

Aliases can fall back across candidates only before the first streamed response byte. Once streaming starts, FreeRouter cannot safely switch models. `freerouter use <provider/model>` makes that model first in the `free/auto` priority list. Models/providers can be disabled globally; models can also be excluded from `free/auto` only.

Routing strategy is configurable separately for `free/auto` and each named route. Strategies that use request history read locally recorded usage metrics. Configure routes with `freerouter setup`; routes can also be imported or exported as JSON under `~/.freerouter/routes.json` by default.

## CLI reference

| Command | Description |
| --- | --- |
| `freerouter` | Open setup in a TTY. |
| `freerouter init` | Initialize the local config and data directory. |
| `freerouter setup` | Interactive configuration wizard. |
| `freerouter providers [--enabled] [--json]` | List providers and key status. |
| `freerouter sync [provider] [--all] [--json]` | Fetch and cache provider models. |
| `freerouter models [--provider <id>] [--search <text>] [--tools] [--enabled] [--all] [--json]` | List cached models. |
| `freerouter start [--port <port>] [--bind <address>]` | Run the local gateway. |
| `freerouter env [--format openai\|json]` | Print client connection settings. |
| `freerouter use <provider/model>` | Put a model first in the `free/auto` priority list. |
| `freerouter test <provider/model> [--prompt <text>] [--json]` | Test a model with a prompt. |
| `freerouter chain set\|show\|clear` | Manage the `free/auto` priority list. |
| `freerouter status` | Show gateway, routing, cooldown, and usage status. |
| `freerouter token rotate [--json]` | Generate a new gateway token. |
| `freerouter key set\|rm\|list` | Manage provider API keys. |

Use `freerouter <command> --help` for command-specific options.

## Security and privacy

- The gateway binds to `127.0.0.1` by default. Binding to `0.0.0.0` emits a warning; the gateway token remains required.
- No telemetry is sent. Provider requests go to configured provider endpoints.
- Provider keys are never written to config or logs. Keys are masked in listings.
- Request logs contain metadata only, not prompts or responses.
- Provider policies still apply to data sent through their services; review them before sending sensitive information.

All FreeRouter state is stored under `~/.freerouter/` by default. Set `FREEROUTER_HOME` to use another directory.

## Development

```bash
pnpm install
pnpm check   # Biome, TypeScript, and tests
pnpm build   # dist/cli.js
```

Automated tests use fixtures and local mock providers; they do not call real provider APIs.
