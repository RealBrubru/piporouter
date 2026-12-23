# PipoRouter project site

The official domain, [piporouter.com](https://piporouter.com), went live on December 7, 2026.

Serve only the contents of `public/`. The English page is at `/` and Brazilian Portuguese is at `/pt-br/`. The site uses static HTML, CSS and the project mark with no application upstream. The public routes `/docs` and `/github` redirect to the official documentation and repository.

Serve the Quick Install dispatcher at `/install.sh`. The default selects Docker Compose; `--native` selects Native Linux. Both preview.5 installers pin application checkpoint `331493b894f474dfe85e9e42023951b6d0581bca`. The dispatcher verifies the complete installer bytes before execution. Verified Install uses the separately documented SHA-256 and permits inspection before execution.

| Preview.4 asset | SHA-256 |
| --- | --- |
| `/releases/0.1.0-preview.5/install.sh` | `b2f94693233031d5e1f05e81cb3f86234c94924bd44846851b36ff103b11752f` |
| `/releases/0.1.0-preview.5/install-native.sh` | `e6ae2cf2389ac7a314cc8b08e3eadf230548a94deb97c56187d029180ece3d6f` |

Serve installers and the adjacent `.sha256` files as plain text, without transformations or an HTML fallback. Keep all older versioned paths and bytes stable. The Docker installer copies the tracked root installer; the Native Linux installer is generated with `scripts/developer-preview/render-native-installer.sh` from the pinned application checkpoint.

From this directory, verify the public tree before publication:

```sh
(cd public && sha256sum -c ../PUBLIC-ASSETS.sha256)
```

See [Docker](../DOCKER.md) and [Native Linux](../NATIVE-LINUX.md) for the public install commands.
