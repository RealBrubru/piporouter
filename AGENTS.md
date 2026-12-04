# PipoRouter development

- Start with the [PipoRouter handoff](docs/fork/PIPOROUTER-TRANSITION.md#retomada). Use the [onboarding guide](docs/fork/README.md) for the code map. Read the [roadmap](docs/fork/ROADMAP.md) and [decisions](docs/fork/DECISIONS.md) before changing behavior.
- Keep changes small and close to upstream. Investigate the cause before fixing an issue, cover regressions with tests, and discuss contract or scope changes with the owner.
- Follow the applicable local instructions, especially [open-sse/AGENTS.md](open-sse/AGENTS.md) and [tests/translator/AGENTS.md](tests/translator/AGENTS.md).
- Use mocks and fictional data. Keep credentials, databases, logs containing real data, and private infrastructure details out of Git. Obtain authorization before making paid calls.
- Use the [runbook](docs/fork/RUNBOOK.md) for builds and homologation. Changes to an active installation, containers, an existing database, or Hermes require specific authorization. Push only when requested.
- Work in the PipoRouter checkout and preserve the 9Router fork and Git history. Keep publication suspended while historical security or licensing blockers remain.

## Language conventions

- Use English for new source code, identifiers, comments, filenames, directory names, API fields, technical logs, and commit messages.
- Write primary documentation in English. Keep translations in separate files. Use the application's internationalization system for new user-facing interface text.
- Apply the convention to new development. Preserve existing names and contracts unless a specific change is planned and approved.
- Track the future rename from `provisionamento.json` to `provisioning.json`. Preserve the existing filename and procedure for the pilot in progress.
