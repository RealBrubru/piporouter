# PipoRouter project site

The official domain, [piporouter.com](https://piporouter.com), went live on December 7, 2026.

Serve only the contents of `public/`. The English page is at `/` and Brazilian Portuguese is at `/pt-br/`. The site uses local HTML, CSS and the project mark. It needs a static file server with no application upstream.

The public routes `/docs` and `/github` redirect to the official documentation and repository. Map `/install.sh` directly to `/releases/0.1.0-preview.1/install.sh` without a response transformation or generic HTML fallback. Serve the installer and checksum as plain text. Keep all versioned installer bytes stable.

## Provenance

- The English and Portuguese HTML and the CSS were prepared for the project site.
- The mark comes from the project's tracked `public/favicon.svg`.
- The installer is an exact copy of [install.sh at 4c964df](https://github.com/RealBrubru/piporouter/blob/4c964dfadb21b62a31b8e7f1ec17cd39756e1d94/install.sh). It pins application checkpoint `530d339008d3bbd0a949771cd671b5a2e23eb5c1`.
- The installer SHA-256 is `9f06009e19b3c20df4e6746bf0bf167d5bb73213f65c515589c5fe9ec90d2680`. The versioned checksum file states the same value. Verified Install checks this pinned checksum before invoking the shell. Quick Install runs the bytes as they arrive.

From this directory, check every public asset before staging:

```sh
(cd public && sha256sum -c ../PUBLIC-ASSETS.sha256)
```
