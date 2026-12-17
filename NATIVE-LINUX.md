# Install the PipoRouter Developer Preview natively on Linux

The [Docker Compose installer](DOCKER.md) remains the default. The native candidate builds and runs the same Next.js standalone application directly on a Linux host with systemd. Use an AMD64 (x86_64) or ARM64 (aarch64) Debian 12 or Ubuntu 24.04 host. The branch CI exercises Ubuntu 24.04 on both architectures. Debian 12 remains a compatibility target until a full installation is tested there.

## Prepare and install

Install the prerequisites using your distribution's package manager. The installer checks them and leaves package management to the administrator. On Debian or Ubuntu the package set is `ca-certificates curl git xz-utils python3 build-essential iproute2`. Use a system with systemd as PID 1. The build needs enough memory and disk for a clean Next.js build and a native SQLite compilation.

Obtain the full candidate commit from the review. Download and inspect the installation scripts as a normal user before running the local copy with privileges:

```sh
git clone https://github.com/RealBrubru/piporouter.git piporouter-native-review
cd piporouter-native-review
git checkout --detach REVIEWED_FULL_SHA
git status --short
git rev-parse HEAD
less install.sh scripts/developer-preview/install-native.sh scripts/developer-preview/init-env.sh
sudo sh ./install.sh --native "$(git rev-parse HEAD)"
```

Replace `REVIEWED_FULL_SHA` with the independently reviewed 40-character SHA before running the commands. Verify that the checkout is clean and the displayed SHA matches. The root step creates one system account, one private state directory and one systemd unit. The dedicated account fetches and builds the exact commit without administrative privileges. The installer verifies the pinned Node.js 22.23.5 archive with the published architecture-specific SHA-256, checks npm 10.9.9, uses lockfile-based installation with lifecycle scripts disabled, and builds and loads better-sqlite3 with the bundled Node headers. Build inputs require access to GitHub, nodejs.org and the npm registry. The host supplies the compiler and system libraries.

The service listens at `http://127.0.0.1:20128`. To use another free port or a different fresh state directory directly under `/var/lib`, set the values explicitly at install time:

```sh
sudo env PIPOROUTER_NATIVE_PORT=24284 PIPOROUTER_NATIVE_DATA_DIR=/var/lib/piporouter-test \
  sh ./install.sh --native "$(git rev-parse HEAD)"
```

For a local-only smoke test set `PIPOROUTER_NATIVE_OFFLINE=1` as well. This requests systemd IP filtering that permits only loopback for the service and requires systemd cgroup IP filtering support. A normal installation uses the host's outbound networking when providers are configured. Catalog sync, request content logging and the quota collector start disabled. The service requires dashboard authentication and a local API key for inference.

## Operate the service

Check `curl --noproxy '*' -fsS http://127.0.0.1:20128/api/health`. Read only the initial password from `/etc/piporouter-native/runtime.env` in a private local terminal and use it for the first dashboard login. Keep the file private and persistent. For remote access, forward the loopback port with `ssh -N -L 20128:127.0.0.1:20128 user@vps-address`.

```sh
systemctl status piporouter-native.service
sudo systemctl stop piporouter-native.service
sudo systemctl start piporouter-native.service
sudo systemctl restart piporouter-native.service
```

The unit starts at boot and restarts after failure. The standalone app is in `/opt/piporouter-native/app`. The SQLite file is `db/data.sqlite` within the private data directory. Back up that directory while the service is stopped together with the private runtime environment and the Git revision recorded in `/opt/piporouter-native/revision`. A failed installation can leave reserved paths and the dedicated account for diagnosis. Check `systemctl status` and the journal locally. Existing service files, accounts, paths and occupied ports cause a refusal.

Automatic updates, Docker-to-native migration and distribution packages are outside the candidate scope. The official Quick Install continues to install the published Docker Compose preview.
