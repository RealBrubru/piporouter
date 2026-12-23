# PipoRouter

<img src="public/favicon.svg" alt="PipoRouter" width="72" height="72">

**Open Source AI Infrastructure**

*Your AI. Your resources. Your rules.*

[Official website](https://piporouter.com) · [Leia em português](README.pt-BR.md)

![PipoRouter color palette](docs/fork/piporouter-palette.svg)

## Make the most of your AI resources.

AI resources are spread across providers, subscriptions, credits, and quotas. It can be hard to see what each application uses, which allowance applies, and what the provider has reported. PipoRouter is a self-hosted gateway that brings those views together and keeps provider observations and local measurements visible as separate sources.

| Pillar | What it means | Status |
| --- | --- | --- |
| **Connect** | Use a unified gateway to reach AI providers. | Available |
| **Understand** | See usage, configured quotas, and reported administrative costs. | Available in the validated scope |
| **Control** | Set budgets, limits, and policies for your resources. | Administrative and simulated tools available |
| **Optimize** | Route requests using your resources and rules. | Administrative and simulated tools available |

## What works today

- **AI gateway.** Route requests through a common API. The direct OpenAI Chat Completions path was validated with JSON and server-sent events.
- **Quota Collector.** Read OpenAI organization usage and Costs API data on a schedule and store snapshots in SQLite.
- **Quota Reconciliation.** Compare provider observations with local evidence. The engine reports an indicative balance only when the available evidence supports one.
- **Quota Dashboard.** Inspect organizations, configured quota groups, usage by source, reported administrative costs, and collection health. The read-only dashboard was validated on ARM64 with synthetic and previously collected real data.
- **Eligibility Policies** restrict local keys to selected connections in the supported direct chat path. Unsupported paths refuse restricted keys.
- **Quota Guard** has an administrative interface and a one-request isolated pilot. Its estimates carry residual billing risk. Real Quota Only is unavailable.
- **Budgets and Smart Router** simulate monetary reservations and explain candidate ordering. Conventional inference runs independently of those simulations.
- **Cost & Savings** separates measured usage, internal reference prices and reported charges. Attribution can be partial. Unknown charges and savings stay unknown.

## Quick start on Linux AMD64 or ARM64

Docker Compose is the default. The optional [Native Linux 0.1.0-preview.5 installer](NATIVE-LINUX.md) runs directly under systemd.

Install Git, Docker Engine with local socket access, Buildx, Compose v2, a POSIX shell, curl and standard Linux utilities including `ss`.

> The default Quick Install selects Docker Compose `0.1.0-preview.5`. The Docker build and install passed on native Linux AMD64 and ARM64 runners.

### Quick Install

```sh
curl -fsSL https://piporouter.com/install.sh | sh
```

**Native Linux · 0.1.0-preview.5**

```sh
curl -fsSL https://piporouter.com/install.sh | sh -s -- --native
```

Quick Install runs the dispatcher received from the project domain. The dispatcher downloads the complete versioned installer and checks its pinned SHA-256 before execution. Verified Install uses a checksum obtained independently from the reviewed documentation and lets you inspect the installer before running it.

### Verified Install

Use the [verified download and manual installation instructions](DOCKER.md#verified-install). To install from a checkout containing the reviewed preview.5 installer, run:

```sh
echo '5ed6cc9190653b5a2fa3866e0c48d884016c7728b79778d3f55e67e3ce94ec5e  install.sh' | sha256sum -c - && PIPOROUTER_CHECKOUT="$PWD" sh ./install.sh
```

Open `http://127.0.0.1:20128`. Read `INITIAL_PASSWORD` privately in `~/.local/share/piporouter-preview/runtime.env`. The installer generates separate login and session secrets. SQLite persists in the project volume. Request content logging starts disabled. Use the installation's `manage` script with `ps`, `stop`, `start` or `restart`. See the [Docker guide](DOCKER.md) for verified download, custom port, backup, manual updates and rollback.

## Integrated preview

Docker and Native Linux install the same reviewed application. Preview.5 adds OpenRouter resource discovery and model lifecycle tracking, protected SSE text streaming and JSON tool calling, response receipts and reconciliation, and local submission and output limits. Hermes has been validated on an isolated real route. Its dedicated read-only Budgets view shows protected operations and evidence. Protected execution remains experimental and disabled by default. Operational provisioning uses the CLI. SSE tool calling is pending. Route availability and final provider billing can vary. See the [release notes](docs/fork/RELEASE-PREVIEW-5.md), [gateway contract](docs/fork/PROTECTED-GATEWAY.md) and [Hermes guide](docs/fork/HERMES-DOGFOODING.md).

## Security and contributions

The preview version is **0.1.0-preview.5**. Administrative views require login. The Attempt Registry records operational metadata and has partial coverage. Provider records may arrive late. Automatic updates and the inherited Cloudflare Tunnel are disabled. See the [roadmap](docs/fork/ROADMAP.md).

Report ordinary issues with a commit SHA, platform and synthetic reproduction. For a security issue, use GitHub's private **Report a vulnerability** when available, or ask the maintainer for a private contact without disclosing details. Keep secrets, private data and operational logs out of issues and contributions. See the [contributor guide](docs/fork/README.md).

## License and credits

PipoRouter builds on [9Router](https://github.com/decolua/9router) by decolua and contributors. The full original Git history remains in the [archived fork](https://github.com/RealBrubru/9router). The independent repository records its [provenance and attribution](docs/fork/PIPOROUTER-TRANSITION.md). See the [MIT license](LICENSE), the [CLI license](cli/LICENSE), and the [third-party notices](THIRD_PARTY_NOTICES.md).
