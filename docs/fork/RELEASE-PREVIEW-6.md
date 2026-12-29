# PipoRouter 0.1.0-preview.6 — Daily Use

PipoRouter is open source infrastructure for managing the AI resources you
already use. **Your AI. Your resources. Your rules.**

## Validated for this preview

- Docker Compose and Native Linux install the same reviewed application on
  Linux AMD64 and ARM64. The main installation needs no Hermes environment.
- The optional Hermes setup creates an isolated profile and a loopback-only
  OpenRouter Protected Gateway, pins Hermes Agent v1.0.6, requires a daily
  submission limit, and supports a restart and offline recovery procedure.
- In the owner's everyday OpenRouter trial, Hermes completed four
  submissions with 9,601 tokens, JSON tool calling and persistent
  conversation history. No commitments remained pending and the provider
  reported USD 0 for those submissions.
- The AMD64 setup check uses synthetic provider traffic. It covers install,
  route checks, required submission cap, periodic discovery, cross-session
  history, the local tool, ledger settlement and restart without replay.

## Experimental and pending

- Protected execution remains experimental and disabled by default.
  The optional Hermes setup uses a dedicated credential and previously
  approved route. Published zero prices and local limits cannot guarantee a
  provider's final charge or continued availability.
- Native Anthropic was only partially validated. The Haiku pilot returned
  HTTP 200, while exact text acceptance and attributable usage remain
  unconfirmed. The reserve remains outstanding. General-purpose Anthropic
  routing and other provider expansion remain queued.
- JSON tool calling is supported in the approved dogfood profile. Tool
  calling over SSE, additional tools and automatic cross-provider selection
  are outside this release's everyday-use configuration.
- The existing dedicated Budgets dashboard is read-only. Fresh optional
  dogfood setups include the CLI for usage and recovery. Separate
  administrative dashboard provisioning remains manual.

## Install

```sh
# Docker Compose
curl -fsSL https://piporouter.com/install.sh | sh

# Native Linux
curl -fsSL https://piporouter.com/install.sh | sh -s -- --native
```

For an inspectable, checksum-verified download, use
[Docker Verified Install](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.6/DOCKER.md#verified-install)
or [Native Linux Verified Install](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.6/NATIVE-LINUX.md#verified-install).
For the optional Hermes environment, follow the
[Protected Gateway setup](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.6/docs/fork/HERMES-DOGFOODING.md).
See the [Portuguese landing page](https://piporouter.com/pt-br/) for
installation and release guidance in Brazilian Portuguese.

Thanks to Bruno Oliveira for everyday-use validation, to Marcelão
(@marcelaopimenta) for early installation feedback and provider images, and
to Codex and Claude Sonnet for the dogfood launchers, reproducible setup and
validation work.
