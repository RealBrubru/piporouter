# Install the PipoRouter Developer Preview natively on Linux

Native Linux is available in `0.1.0-preview.5` and runs the Next.js standalone application directly under systemd. The default [Docker Compose installer](DOCKER.md) serves `0.1.0-preview.5`. Use an AMD64 (x86_64) or ARM64 (aarch64) Debian 12 or Ubuntu 24.04 host. Release CI exercises Ubuntu 24.04 on both architectures. Debian 12 remains a compatibility target until a full installation is tested there.

## Prepare and install

Install the prerequisites using your distribution's package manager. The installer checks them and leaves package management to the administrator. On Debian or Ubuntu the package set is `ca-certificates curl git xz-utils python3 build-essential iproute2`. Use a system with systemd as PID 1. The build needs enough memory and disk for a clean Next.js build and a native SQLite compilation.

### Quick Install

```sh
curl -fsSL https://piporouter.com/install.sh | sh -s -- --native
```

Quick Install runs the dispatcher received from the project domain. The dispatcher downloads the complete versioned installer and checks its pinned SHA-256 before execution. Verified Install uses a checksum obtained independently from the reviewed documentation and lets you inspect the installer before running it. The dispatcher invokes sudo only for non-root Native Linux installs. Run it from a terminal if sudo requires a password.

### Verified Install

Copy and run this command as a normal user. It verifies the complete versioned installer against the expected SHA-256 before invoking sudo on the local file:

```sh
(
  set -eu
  umask 077
  install_dir=$(mktemp -d)
  cd "$install_dir"
  curl --proto '=https' --tlsv1.2 -fsSL https://piporouter.com/releases/0.1.0-preview.5/install-native.sh -o install-native.sh
  printf '%s\n' 'e6ae2cf2389ac7a314cc8b08e3eadf230548a94deb97c56187d029180ece3d6f  install-native.sh' | sha256sum -c -
  sudo sh ./install-native.sh
)
```

To inspect before installation, insert `less ./install-native.sh` between the checksum check and sudo. Keep the expected checksum from the reviewed documentation. The [versioned checksum file](https://piporouter.com/releases/0.1.0-preview.5/install-native.sh.sha256) is also available for automation. The installer contains the secret generator and pins application commit `331493b894f474dfe85e9e42023951b6d0581bca`. Users need Git on the host for this internal fetch, with no manual checkout or application SHA.

The root step creates one system account, one private state directory and one systemd unit. The dedicated account fetches and builds the exact commit without administrative privileges. The installer verifies the pinned Node.js 22.23.5 archive with the published architecture-specific SHA-256, checks npm 10.9.9, uses lockfile-based installation with lifecycle scripts disabled, and builds and loads better-sqlite3 with the bundled Node headers. Build inputs require access to GitHub, nodejs.org and the npm registry. [Protected Gateway](docs/fork/PROTECTED-GATEWAY.md) remains disabled by default. Its experimental provision and recovery commands ship under `/opt/piporouter-native/app/scripts`. The host supplies the compiler and system libraries.

The service listens at `http://127.0.0.1:20128`. To use another free port or a different fresh state directory directly under `/var/lib`, set the values explicitly at install time:

```sh
sudo env PIPOROUTER_NATIVE_PORT=24284 PIPOROUTER_NATIVE_DATA_DIR=/var/lib/piporouter-test \
  sh ./install-native.sh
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

Automatic updates, Docker-to-native migration and distribution packages are outside the native preview scope. The Quick Install defaults to the published Docker Compose preview. Pass `--native` to select Native Linux.

## Verify from a checkout

Use the reviewed Git tree or branch checkout and compare the bytes before running the local installer:

```sh
PREVIEW_RELEASE=0.1.0-preview.5 sh tests/fixtures/native-release-artifact.sh
(cd website/public/releases/0.1.0-preview.5 &&
  sha256sum -c install-native.sh.sha256 &&
  sudo sh ./install-native.sh)
```

The first command reproduces the installer from its pinned commit and compares it with the tracked artifact without installing anything.
