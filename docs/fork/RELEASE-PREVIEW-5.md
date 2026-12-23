# PipoRouter 0.1.0-preview.5

PipoRouter is open-source infrastructure for managing the AI resources you already have. Connect models, understand how they are used, and apply local controls for spending and routing.

**Your AI. Your resources. Your rules.**

Docker Compose and Native Linux install the same application checkpoint, `331493b894f474dfe85e9e42023951b6d0581bca`, on Linux AMD64 and ARM64. Native Linux release validation uses Ubuntu 24.04 with systemd.

```sh
# Docker Compose
curl -fsSL https://piporouter.com/install.sh | sh

# Native Linux
curl -fsSL https://piporouter.com/install.sh | sh -s -- --native
```

## What changed since preview.4

- OpenRouter Resource Management tracks exact model variants and endpoint identities, pricing and scoped evidence.
- Dynamic Free Model Discovery & Verification distinguishes advertised free variants, verified zero tariffs and attributable zero charges. Automated Resource Discovery and Model Lifecycle Management track availability, price changes, removals and declared end-of-life dates.
- The experimental OpenRouter Protected Gateway uses separately approved routes and tariffs, persistent admission, reservations and single dispatch. It supports JSON text and tool calling, and protected SSE text streaming.
- Response Receipts & Reconciliation keep measured usage, financial settlement and functional results distinct. A known zero charge is different from an unknown charge.
- Configurable local daily submission limits count dispatches independently of money. Approved OpenRouter profiles can allow up to 1,024 output tokens per request.
- The isolated Hermes profile completed real OpenRouter text and JSON tool exchanges. Permanent dogfooding preserves a separate ledger. The authenticated Budgets view shows recent protected operations, evidence and commitments in read-only mode.
- Administrative diagnostics distinguish endpoint availability, price mismatches, evidence freshness and preparation failures. Reviewed provider images continue to carry their original attributions.

## Scope and limits

Protected execution is experimental and disabled on fresh installations. Operational provisioning uses the CLI. The dedicated dogfood Dashboard is read-only. Protected coverage is limited to the adapters and routes in the [gateway contract](PROTECTED-GATEWAY.md) and [dogfood runbook](HERMES-DOGFOODING.md). OpenRouter tool calling over SSE remains pending. Free model availability can vary by endpoint and credential. Observed zero charges apply to the recorded requests. Local protection and limits cannot guarantee the provider's final invoice.

## Verified installers

| Installer | SHA-256 |
| --- | --- |
| [Docker Compose](https://piporouter.com/releases/0.1.0-preview.5/install.sh) | `b2f94693233031d5e1f05e81cb3f86234c94924bd44846851b36ff103b11752f` |
| [Native Linux](https://piporouter.com/releases/0.1.0-preview.5/install-native.sh) | `e6ae2cf2389ac7a314cc8b08e3eadf230548a94deb97c56187d029180ece3d6f` |

[Docker Verified Install](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.5/DOCKER.md#verified-install) · [Native Linux Verified Install](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.5/NATIVE-LINUX.md#verified-install) · [Português brasileiro](https://piporouter.com/pt-br/)

Previous versioned installers remain available. Back up SQLite and verify the backup before switching a running installation.
