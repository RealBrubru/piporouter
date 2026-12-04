# Install the PipoRouter Developer Preview with Docker

The supported installation is a local build on Linux ARM64 from a verified Git commit. Use Docker Engine with Buildx and the Compose v2 plugin. The host needs Git, a POSIX shell, and standard file utilities. Node.js, npm and the compiler run inside the build image.

## Install

Use the reviewed installer and instructions from the documentation checkpoint of this independent distribution.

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
