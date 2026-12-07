# Install the PipoRouter Developer Preview with Docker

The supported installation is a local build on Linux ARM64 from a verified Git commit. Use Docker Engine with Buildx and the Compose v2 plugin. The host needs Git, a POSIX shell, and standard file utilities. Node.js, npm and the compiler run inside the build image.

## Install

The [installer](install.sh) builds the candidate application commit `530d339008d3bbd0a949771cd671b5a2e23eb5c1`. The script was pinned separately in `4c964dfadb21b62a31b8e7f1ec17cd39756e1d94`. A later documentation commit records its byte checksum. This lets readers verify the script before execution without embedding its own commit hash.

### Quick Install

```sh
curl -fsSL https://piporouter.com/install.sh | sh
```

Quick Install executes the bytes received from the domain as they arrive, before checking a checksum. A broken download can leave a partial installation, and a plain shell pipeline can hide a curl failure. Verified Install checks the complete file against the published SHA-256 before running it. HTTPS authenticates the transport. For verification against a separately obtained digest, use the SHA-256 published in the reviewed repository.

### Verified Install

The command below downloads the immutable installer revision and runs it only after the SHA-256 check succeeds.

```sh
(d=$(mktemp -d) && cd "$d" && curl --proto '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/RealBrubru/piporouter/4c964dfadb21b62a31b8e7f1ec17cd39756e1d94/install.sh -o install.sh && echo '9f06009e19b3c20df4e6746bf0bf167d5bb73213f65c515589c5fe9ec90d2680  install.sh' | sha256sum -c - && sh install.sh)
```

### Manual installation

Use a fresh directory to download, verify and inspect the same immutable installer before execution. The commands are intended to be run in order.

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/RealBrubru/piporouter/4c964dfadb21b62a31b8e7f1ec17cd39756e1d94/install.sh -o install.sh
echo '9f06009e19b3c20df4e6746bf0bf167d5bb73213f65c515589c5fe9ec90d2680  install.sh' | sha256sum -c - || exit 1
less install.sh
sh install.sh
```

To install from a local checkout containing the application revision, set `PIPOROUTER_CHECKOUT` to that checkout when executing the verified script. The installer still verifies the pinned application SHA.

The installer checks the host and local Docker Engine architecture, Buildx, Compose, curl and standard tools including iproute2's `ss`. Use a trusted user-owned parent directory. Set `PIPOROUTER_INSTALL_DIR` to an absolute new directory or `PIPOROUTER_PORT` to an unused local port before invoking it. Defaults are `$HOME/.local/share/piporouter-preview` and `20128`. The port and a digest of the canonical installation path identify the Compose project. Existing installations, volumes and project resources cause a refusal. After a partial installation, inspect the private directory and project resources before deciding whether to resume with its manage script. Keep the volume and runtime.env together.

Open **http://127.0.0.1:20128**. Read `INITIAL_PASSWORD` with a private local editor from `runtime.env`. The independent login and JWT secrets are needed across restarts. Treat Docker access as privileged. Create local inference API keys in Endpoint & Key when ready. Keep administrative login and inference authentication required.

## Manage, back up and restore

From the installation directory run `./manage ps`, `./manage stop`, `./manage start` or `./manage restart`. Use `./manage up -d --wait --no-build` to wait for readiness. The volume name is the identifier stored in `project` with the suffix `_data`. Avoid `down -v` for a persistent installation.

For a private cold backup, quiesce ingress, verify there are no active submissions, then run:

```sh
umask 077
backup=$(mktemp -d "$HOME/piporouter-backup.XXXXXX")
cid=$(./manage ps -q piporouter) && test -n "$cid" || exit 1
./manage stop && docker cp "$cid:/app/data/." - > "$backup/data.tar" &&
  cp runtime.env revision port project "$backup/" &&
  (cd "$backup" && sha256sum data.tar runtime.env revision port project > SHA256SUMS && sha256sum -c SHA256SUMS)
```

Keep a private copy of the installation directory or its verified source and management files. Test the archive in a **separate empty volume** under the recorded revision. Restore ownership and private modes, verify the database with SQLite integrity and foreign-key checks and validate login before relying on the backup. Protect the archive as a credential store.

Updates are manual. Review the new installer digest, release notes and schema compatibility. Rehearse on an isolated restored volume with inference blocked and the original service stopped. Once validated, perform a controlled switch with only one writer per volume. For rollback, isolate all inference ingress, stop the candidate and restore the matching old checkpoint, backup and secrets. An older binary can ignore newer financial or eligibility controls. Keep ingress blocked until those controls are validated. Rerunning the installer does not perform a migration of an existing deployment.

## Storage and network

Compose creates a dedicated volume at `/app/data`. The non-root service requires the volume root to be accessible only to that user. New SQLite files inherit an owner-only umask. Use the same directory and Compose project on future starts to keep the volume association. The generated manage script supplies the saved revision, project name and private environment file on each invocation. `docker compose down` preserves the volume. Deleting the volume deletes the SQLite data.

The build pulls pinned public Docker images and integrity-locked packages from the npm registry. The build downloads eight pinned Bookworm ARM64 or architecture-independent security archives from the official Debian security pool. It checks their hashes before the offline package installation. If a pinned archive becomes unavailable, stop and use a reviewed successor checkpoint. The runtime uses six of these packages. SQLite compilation and Next.js build run with network access disabled. The build uses local font packages from the npm lockfile. The Compose service uses a regular bridge and can reach configured providers once an administrator adds their credentials. Background catalog sync, collection, OpenAI Attempt Registry instrumentation and request content logging start disabled in this setup. Outbound connections needed by optional tools, external authentication or provider-specific flows are outside the supported first-run guide.

The supported inference path is OpenAI direct text Chat Completions. The preview image omits the inherited CLI, FFmpeg and downloaded browser binaries. Workflows that require those components are outside this preview. Upstream updates and Cloudflare Tunnel stay unavailable. The existing `Dockerfile` is retained for legacy workflows. The Compose guide uses `Dockerfile.preview` only.

See [scope and readiness](docs/fork/DEVELOPER-PREVIEW.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

### OpenAI direct response handling

The reviewed Chat Completions transport requires verified HTTPS to the OpenAI endpoint. The dispatcher requests identity encoding and rejects other encodings before handing response headers to Undici fetch. This applies to JSON, SSE and HTTP error responses. A response is limited to 64 MiB, including streams without Content-Length. Redirects, proxy connections, relays and custom adapters are refused for this endpoint. The Attempt Registry keeps unsuccessful and incomplete attempts distinct from measured consumption.

Other OpenAI endpoints, custom compatible providers and other providers are outside this mitigation. The reviewed Quota Guard single-send path uses raw Node HTTPS with its own two MiB limit. The runtime still contains the bundled zstd version. Review a fixed Node build before expanding the supported transport scope.
