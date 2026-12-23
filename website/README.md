# PipoRouter project site

The official domain, [piporouter.com](https://piporouter.com), went live on December 7, 2026.

Serve only the contents of `public/`. The English page is at `/` and Brazilian Portuguese is at `/pt-br/`. The site uses static HTML, CSS and the project mark with no application upstream. The public routes `/docs` and `/github` redirect to the official documentation and repository.

Serve the Quick Install dispatcher at `/install.sh`. The default selects Docker Compose; `--native` selects Native Linux. Both preview.5 installers pin application checkpoint `52579e672d15ee22c57e944d13c53f06fba11ff1`. The dispatcher verifies the complete installer bytes before execution. Verified Install uses the separately documented SHA-256 and permits inspection before execution.

| Preview.4 asset | SHA-256 |
| --- | --- |
| `/releases/0.1.0-preview.5/install.sh` | `5ed6cc9190653b5a2fa3866e0c48d884016c7728b79778d3f55e67e3ce94ec5e` |
| `/releases/0.1.0-preview.5/install-native.sh` | `abfa7df974313f8c17113b512ebb5e3675168307d03fa5fdb37e0e8f681ef752` |

Serve installers and the adjacent `.sha256` files as plain text, without transformations or an HTML fallback. Keep all older versioned paths and bytes stable. The Docker installer copies the tracked root installer; the Native Linux installer is generated with `scripts/developer-preview/render-native-installer.sh` from the pinned application checkpoint.

From this directory, verify the public tree before publication:

```sh
(cd public && sha256sum -c ../PUBLIC-ASSETS.sha256)
```

See [Docker](../DOCKER.md) and [Native Linux](../NATIVE-LINUX.md) for the public install commands.
