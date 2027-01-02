# PipoRouter project site

The official domain, [piporouter.com](https://piporouter.com), went live on December 7, 2026.

Serve only the contents of `public/`. The English page is at `/` and Brazilian Portuguese is at `/pt-br/`. The site uses static HTML, CSS and the project mark with no application upstream. The public routes `/docs` and `/github` redirect to the official documentation and repository.

Serve the Quick Install dispatcher at `/install.sh`. The default selects Docker Compose; `--native` selects Native Linux. Both preview.7 installers pin application checkpoint `56d5d7f53d1ba5c51d4534b675a91f4a111da436`. The dispatcher verifies the complete installer bytes before execution. Verified Install uses the separately documented SHA-256 and permits inspection before execution.

| Preview 7 asset | SHA-256 |
| --- | --- |
| `/releases/0.1.0-preview.7/install.sh` | `1958fda9d88aecadc815b374fee4c48420205b24f362b517132a6aa9edd5c2c9` |
| `/releases/0.1.0-preview.7/install-native.sh` | `483b23b9c8ef07a8c2b73b163a8726d5648806376273ae00a3d0d7ac29ec7459` |

Serve installers and the adjacent `.sha256` files as plain text, without transformations or an HTML fallback. Keep all older versioned paths and bytes stable. The Docker installer copies the tracked root installer; the Native Linux installer is generated with `scripts/developer-preview/render-native-installer.sh` from the pinned application checkpoint.

From this directory, verify the public tree before publication:

```sh
(cd public && sha256sum -c ../PUBLIC-ASSETS.sha256)
```

See [Docker](../DOCKER.md) and [Native Linux](../NATIVE-LINUX.md) for the public install commands.
