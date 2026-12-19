# PipoRouter project site

The official domain, [piporouter.com](https://piporouter.com), went live on December 7, 2026.

Serve only the contents of `public/`. The English page is at `/` and Brazilian Portuguese is at `/pt-br/`. The site uses static HTML, CSS and the project mark with no application upstream. The public routes `/docs` and `/github` redirect to the official documentation and repository.

Serve the Quick Install dispatcher at `/install.sh`. The default selects Docker Compose; `--native` selects Native Linux. Both preview.4 installers pin application checkpoint `1be21bc31fbf6511404b44283e24310e45dcc7e2`. The dispatcher verifies the complete installer bytes before execution. Verified Install uses the separately documented SHA-256 and permits inspection before execution.

| Preview.4 asset | SHA-256 |
| --- | --- |
| `/releases/0.1.0-preview.4/install.sh` | `d512f96a89f6a5af519f5eae3793a73e055f793a841fff1237cdd5afe3d635d6` |
| `/releases/0.1.0-preview.4/install-native.sh` | `e0d93325ff21e4928796657ffb3add24417b6fdd2f649aea3830fa52be36bccf` |

Serve installers and the adjacent `.sha256` files as plain text, without transformations or an HTML fallback. Keep all older versioned paths and bytes stable. The Docker installer copies the tracked root installer; the Native Linux installer is generated with `scripts/developer-preview/render-native-installer.sh` from the pinned application checkpoint.

From this directory, verify the public tree before publication:

```sh
(cd public && sha256sum -c ../PUBLIC-ASSETS.sha256)
```

See [Docker](../DOCKER.md) and [Native Linux](../NATIVE-LINUX.md) for the public install commands.
