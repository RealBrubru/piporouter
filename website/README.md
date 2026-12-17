# PipoRouter project site

The official domain, [piporouter.com](https://piporouter.com), went live on December 7, 2026.

Serve only the contents of `public/`. The English page is at `/` and Brazilian Portuguese is at `/pt-br/`. The site uses local HTML, CSS and the project mark. It needs a static file server with no application upstream.

The public routes `/docs` and `/github` redirect to the official documentation and repository. The `/install.sh` route serves `/releases/0.1.0-preview.2/install.sh` directly without a response transformation or generic HTML fallback. Serve the installer and checksum as plain text. Keep all versioned installer bytes stable.

The preview.1 and preview.2 versioned Docker installers and checksums remain available.

## Provenance

- The English and Portuguese HTML and the CSS were prepared for the project site.
- The mark comes from the project's tracked `public/favicon.svg`.
- The installer is an exact copy of [install.sh at 60dd56d](https://github.com/RealBrubru/piporouter/blob/60dd56d86026f59825e6d1d64201021c2ac72c79/install.sh). It pins application checkpoint `33cd0deaee57ddce38d4dd6cb4200dedf20c0bb7`.
- The installer SHA-256 is `6bc292b7ee69ecdb99ea3b39e28bc25ac7cd102c7f25f48cb6789274d4166502`. The versioned checksum file states the same value. Verified Install checks this pinned checksum before invoking the shell. Quick Install runs the bytes as they arrive.

From this directory, check every public asset before staging:

```sh
(cd public && sha256sum -c ../PUBLIC-ASSETS.sha256)
```

The native preview.3 candidate stages `/releases/0.1.0-preview.3/install-native.sh` and its `.sha256` file. At publication, expose the two exact routes as plain text with no transformation or HTML fallback. Verify both downloads anonymously against the manifest. Preserve existing versioned files and the Docker Quick Install route. The application pin, static verification and proposed public command are documented in [Native Linux](../NATIVE-LINUX.md).
