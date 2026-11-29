# FreeRouter

## Description

FreeRouter is a local CLI and OpenAI-compatible gateway for using free models from configured providers. It listens at `http://127.0.0.1:8787/v1` by default and can route requests across models, with fallback before streaming begins.

The gateway is local-only: it is not a hosted or multi-user service. Embeddings and prompt/response compression are not implemented.

## Installation / Getting started

Requirements: Node.js 24 or newer, plus `curl`, `tar`, and `npm` (included with Node.js).

Install FreeRouter `v1.3.0` from GitHub with one command:

```bash
curl -fsSL https://raw.githubusercontent.com/Atrocity-Exhibition/Freerouter/main/install.sh | bash
```

The installer builds FreeRouter and installs the `freerouter` command under `~/.local/bin`. It adds that directory to the startup file for Bash, Zsh, or Fish when needed. Open a new terminal after installation. For other shells, add `~/.local/bin` to your `PATH`.

Run the setup wizard:

```bash
freerouter setup
```

Configure at least one provider key, then start the gateway:

```bash
freerouter start
```

In another terminal, print OpenAI-compatible client settings:

```bash
freerouter env
```

Use the printed `OPENAI_BASE_URL` and `OPENAI_API_KEY` in your OpenAI-compatible client. All endpoints except `/health` require the gateway token.

## User commands

Run `freerouter <command> --help` for command-specific options.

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
| `freerouter usage [--since <duration>] [--by model\|provider\|day] [--json]` | Show token usage and request statistics. |
| `freerouter token rotate [--json]` | Generate a new gateway token. |
| `freerouter key set <provider>` | Store a provider API key. |
| `freerouter key list [--json]` | List provider key status. |
| `freerouter key rm <provider>` | Remove a provider API key. |
| `freerouter update [--check] [--force] [--json]` | Update FreeRouter to the latest release. |
| `freerouter uninstall [-y, --yes] [--purge] [--keep-data]` | Uninstall the CLI and optionally remove `~/.freerouter`. |

## Features

- OpenAI-compatible `GET /v1/models` and `POST /v1/chat/completions`, including streaming.
- `free/auto` routing across active, enabled cached models and named routes exposed as `freerouter/<name>`.
- Ten routing strategies: `priority`, `fill-first`, `auto`, `context-optimized`, `least-used`, `lkgp`, `p2c`, `round-robin`, `random`, and `strict-random`.
- Interactive model selection (rate-limit-aware live model testing, test all/filtered, and disabling failed models), route ordering, route import/export, provider details/caveats/limits in setup, and key management (`Esc` goes back; `Ctrl+C` quits).
- Local token usage, latency, and TTFB tracking (`freerouter usage`, `freerouter status`), with 90-day default retention and character-based fallback estimation when providers omit token counts.
- Provider registry based on YAML; user definitions can override shipped providers.
- Local OS-keychain storage when available; otherwise a plaintext key file with mode `0600`.
- Metadata-only request logs. FreeRouter does not log prompts or responses.
- Default bind is `127.0.0.1`; the gateway token remains required when binding to `0.0.0.0`.
- No telemetry. Requests are sent only to configured provider endpoints.

Explicit `provider/model` requests do not fall back to another model. Alias routes may fall back only before the first streamed response byte. Provider policies still apply to data sent through their services; review them before sending sensitive information.

## Providers

FreeRouter ships definitions for these providers:

| Provider | Notes |
| --- | --- |
| Agnes | Flash models. |
| APInex | Requires a one-time top-up of at least $5 to unlock advertised free daily tokens. |
| Bazaarlink | Free models use the `:free` suffix. |
| BlazeAPI | Free tier has daily token and request-rate limits; email verification is required. |
| Electron Hub | Free tier uses daily Neutrinos, which reset at 21:00 UTC. |
| Google Gemini | Free-tier prompts/responses may be logged and used for training by Google. |
| Groq | Free tier has request-rate and daily limits. |
| Inferbase | Free plan has daily request and token-usage limits. |
| Mistral AI | Experimentation tier is rate limited. |
| NVIDIA NIM | Signup includes trial credits. |
| OpenRouter | Free models have a request-rate limit. |
| UnoRouter | Free models use the `:free` suffix. |
| Z.ai | Includes the free `glm-4-flash` model. |

Availability, pricing, and limits can change; check each provider's current terms. Some providers' free access is conditional or limited.

Provider keys can be set from an environment variable or stored with the CLI:

```bash
freerouter key set <provider>
freerouter key list
```

Keys are read from the provider's configured environment variable first, then from the OS keychain or `~/.freerouter/keys.json`. The file backend is plaintext and is not encrypted. Set `FREEROUTER_KEY_STORE=file` to force it.

## Development

Requirements: Node.js 24 or newer and pnpm.

```bash
git clone https://github.com/Atrocity-Exhibition/Freerouter.git
cd Freerouter
pnpm install
pnpm check   # Biome, TypeScript, and tests
pnpm build   # dist/cli.js
```

Run the CLI from source with `pnpm dev <command>` (do not insert `--`), for example `pnpm dev setup`. Automated tests use fixtures and local mock providers; they do not call real provider APIs.
