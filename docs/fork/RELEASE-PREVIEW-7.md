# PipoRouter 0.1.0-preview.7 — Your resources, one gateway

PipoRouter is open source infrastructure for managing the AI resources you
already use. **Your AI. Your resources. Your rules.**

This preview brings OpenRouter, an OpenAI daily allowance and OpenAI API
credits together behind one protected gateway, and connects it to the Hermes
Agent you already have.

## New since preview 6

**One gateway, three resources**

- OpenRouter, the daily allowance of a personal OpenAI organization and the API
  credits of a second organization share one port and one local key. Each keeps
  its own ledger, limits and approval.
- Automatic selection follows the order you approve and shows which resource and
  model answered. It never sends a message again after a possible dispatch.
- The cap of this gateway and the allowance that your organization shares with
  other keys are counted apart, each with its own safety margin.

**In your main Hermes**

- `./manage hermes on` adds the resources and the automatic mode as models of an
  existing Hermes, with tools. `off` removes them, and other providers, profiles
  and default models stay as they are.
- The two OpenAI resources have clear names: *GPT-5.6 Luna — Daily Quota* and
  *GPT-5.6 Luna — API Credits*.

**Simpler setup**

- `./manage setup openai` and `./manage setup openai-credits` ask for one Admin
  key and one approval. OpenAI names the organization, projects and keys, and a
  dedicated key can be created in an existing project.
- The setup finds the other PipoRouter installations of the computer, in Docker
  or native, and asks you to confirm them. No settings file to edit in the usual
  case.

**Control and recovery**

- A daily summary by provider, organization, model and tier. It keeps measured
  usage, estimates, reservations and reported charges apart, and shows unknown
  values as unknown.
- A submission with an unknown result can be kept as estimated exposure, after
  your approval, so the resource opens again without releasing the reservation.
- Budgets in the Dashboard shows every resource, why one is blocked, and changes
  limits with a confirmation. **This control of the gateway is optional and
  experimental**, and you connect it by hand.

**Fixed**

- The OpenAI resource no longer changes between available and blocked each time
  a usage report arrives.
- After some restarts, a resource could stay closed because the network library
  loaded without its contents. It is now loaded before the gateway opens its
  control socket.

## Validated for this preview

- Docker Compose and Native Linux install the same reviewed application on Linux
  AMD64 and ARM64. The optional Hermes setup is tested on both, with synthetic
  provider traffic.
- In the owner's everyday use: one real answer through each of the three
  resources, a real automatic selection, and a real task with tools in the
  owner's main Hermes, with nothing left pending.

## Experimental and pending

- Protected execution stays experimental and disabled by default. Limits and
  calculated costs are estimates. They are not the provider's balance, and a
  provider can still charge.
- OpenAI's reported charge for the daily allowance is still unknown.
- The guided setup was tested with a simulated OpenAI. Reading the organization
  and listing service accounts were not verified against the real service.
- A streamed answer arrives all at once. Images are refused.
- The dedicated chat launcher pins Hermes v1.0.6. The connection to your main
  Hermes was tested with v1.1.2. The Hermes Desktop model picker was not tested.
- On a new installation the OpenAI allowance usually opens at the next UTC day,
  because the usage collector starts disabled.
- Munito AI, Ollama and general Anthropic routing are not in this release.

## Install

```sh
# Docker Compose
curl -fsSL https://piporouter.com/install.sh | sh

# Native Linux
curl -fsSL https://piporouter.com/install.sh | sh -s -- --native
```

For an inspectable, checksum-verified download, use
[Docker Verified Install](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.7/DOCKER.md#verified-install)
or [Native Linux Verified Install](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.7/NATIVE-LINUX.md#verified-install).
The gateway and Hermes are optional: follow the
[Protected Gateway setup](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.7/docs/fork/HERMES-DOGFOODING.md).
An existing gateway is updated with its
[update procedure](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.7/docs/fork/HERMES-DOGFOODING.md#update-an-existing-instance),
which keeps its keys, ledgers and conversations.
See the [Portuguese landing page](https://piporouter.com/pt-br/) for
installation and release guidance in Brazilian Portuguese.

Thanks to Bruno Oliveira for everyday-use validation, to Marcelão
(@marcelaopimenta) for the AMD64 installation test, and to Codex and Claude for
the implementation and reviews.
