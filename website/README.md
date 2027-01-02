# PipoRouter project site

The official domain, [piporouter.com](https://piporouter.com), went live on December 7, 2026.

Serve only the contents of `public/`. The English page is at `/` and Brazilian Portuguese is at `/pt-br/`. The site uses static HTML, CSS and the project mark with no application upstream. The public routes `/docs` and `/github` redirect to the official documentation and repository.

Serve the Quick Install dispatcher at `/install.sh`. The default selects Docker Compose; `--native` selects Native Linux. Both preview.7 installers pin application checkpoint `38586ce033109f2e1d598505e44f5743cceb39a9`. The dispatcher verifies the complete installer bytes before execution. Verified Install uses the separately documented SHA-256 and permits inspection before execution.

| Preview 7 asset | SHA-256 |
| --- | --- |
| `/releases/0.1.0-preview.7/install.sh` | `8404f77524ee623b48d57398d011c8ecf720d5c411ddb54adf2a653d9e37c13b` |
| `/releases/0.1.0-preview.7/install-native.sh` | `46e34f78367764b0354156c63e99020e5f5f7669d97aaa995358cd9b56c3d52f` |

Serve installers and the adjacent `.sha256` files as plain text, without transformations or an HTML fallback. Keep all older versioned paths and bytes stable. The Docker installer copies the tracked root installer; the Native Linux installer is generated with `scripts/developer-preview/render-native-installer.sh` from the pinned application checkpoint.

From this directory, verify the public tree before publication:

```sh
(cd public && sha256sum -c ../PUBLIC-ASSETS.sha256)
```

See [Docker](../DOCKER.md) and [Native Linux](../NATIVE-LINUX.md) for the public install commands.
