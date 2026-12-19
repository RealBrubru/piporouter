# PipoRouter 0.1.0-preview.4

Docker Compose and Native Linux now install the same application checkpoint, `1be21bc31fbf6511404b44283e24310e45dcc7e2`. Both distributions were tested on native Linux AMD64 and ARM64 runners. The Native Linux matrix uses Ubuntu 24.04. [Four-job installation matrix](https://github.com/RealBrubru/piporouter/actions/runs/50502186455).

```sh
# Docker Compose
curl -fsSL https://piporouter.com/install.sh | sh

# Native Linux
curl -fsSL https://piporouter.com/install.sh | sh -s -- --native
```

[Docker Verified Install](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.4/DOCKER.md#verified-install) · [Native Linux Verified Install](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.4/NATIVE-LINUX.md#verified-install) · [Português brasileiro](https://piporouter.com/pt-br/)

## What's included

- Provider logos for reviewed providers. Thanks to [@marcelaopimenta (Marcelão)](https://github.com/marcelaopimenta) for the original [provider images contribution](https://github.com/RealBrubru/piporouter/pull/4), integrated in [PR #7](https://github.com/RealBrubru/piporouter/pull/7).
- Model Catalog & Pricing with reviewed model identities and exact pricing inputs. Resource Economics provides evidence-aware administrative diagnostics.
- Smart Router planning and protected execution, Quota Guard and Budget Manager. Limited real OpenAI pilots were separately homologated for the isolated Guard, Smart Router and Budget paths.
- Experimental [Protected Gateway](https://github.com/RealBrubru/piporouter/blob/v0.1.0-preview.4/docs/fork/PROTECTED-GATEWAY.md), disabled by default. The gateway and unified routing were tested with loopback and synthetic data. Opt-in v1 is limited to one dedicated local key and direct OpenAI text Chat Completions JSON. Protected refusals never silently fall back to conventional routing.
- Quota Guard and Budget Manager account for local commitments under configured policies. Actual charges can differ from the local calculations. Review provider-reported billing independently.

## Verified artifacts

| Installer | SHA-256 |
| --- | --- |
| [Docker Compose](https://piporouter.com/releases/0.1.0-preview.4/install.sh) | `d512f96a89f6a5af519f5eae3793a73e055f793a841fff1237cdd5afe3d635d6` |
| [Native Linux](https://piporouter.com/releases/0.1.0-preview.4/install-native.sh) | `e0d93325ff21e4928796657ffb3add24417b6fdd2f649aea3830fa52be36bccf` |

Earlier versioned installers remain available. Updates are manual. Back up and verify existing SQLite data before switching releases.
