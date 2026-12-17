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

Docker Compose is the default. The optional [native Linux installation guide](NATIVE-LINUX.md) covers the review candidate for Ubuntu and Debian.

Install Git, Docker Engine with local socket access, Buildx, Compose v2, a POSIX shell, curl and standard Linux utilities including `ss`.

> The public Quick Install serves the Docker Compose installer for `0.1.0-preview.2`. The Docker build and install passed on native Linux AMD64 and ARM64 runners.

### Quick Install

```sh
curl -fsSL https://piporouter.com/install.sh | sh
```

Quick Install executes the bytes received from the domain as they arrive, before checking a checksum. A broken download can leave a partial installation, and a plain shell pipeline can hide a curl failure. Verified Install checks the complete file against the published SHA-256 before running it.

### Verified Install

Use the [verified download and manual installation instructions](DOCKER.md#verified-install). To install from a checkout containing the reviewed installer at `60dd56d`, run:

```sh
echo '6bc292b7ee69ecdb99ea3b39e28bc25ac7cd102c7f25f48cb6789274d4166502  install.sh' | sha256sum -c - && PIPOROUTER_CHECKOUT="$PWD" sh ./install.sh
```

Open `http://127.0.0.1:20128`. Read `INITIAL_PASSWORD` privately in `~/.local/share/piporouter-preview/runtime.env`. The installer generates separate login and session secrets. SQLite persists in the project volume. Request content logging starts disabled. Use the installation's `manage` script with `ps`, `stop`, `start` or `restart`. See the [Docker guide](DOCKER.md) for verified download, custom port, backup, manual updates and rollback.

## Security and contributions

The preview version is **0.1.0-preview.2**. Administrative views require login. The Attempt Registry records operational metadata and has partial coverage. Provider records may arrive late. Automatic updates and the inherited Cloudflare Tunnel are disabled. See the [roadmap](docs/fork/ROADMAP.md).

Report ordinary issues with a commit SHA, platform and synthetic reproduction. For a security issue, use GitHub's private **Report a vulnerability** when available, or ask the maintainer for a private contact without disclosing details. Keep secrets, private data and operational logs out of issues and contributions. See the [contributor guide](docs/fork/README.md).

## License and credits

PipoRouter builds on [9Router](https://github.com/decolua/9router) by decolua and contributors. The full original Git history remains in the [archived fork](https://github.com/RealBrubru/9router). The independent repository records its [provenance and attribution](docs/fork/PIPOROUTER-TRANSITION.md). See the [MIT license](LICENSE), the [CLI license](cli/LICENSE), and the [third-party notices](THIRD_PARTY_NOTICES.md).
