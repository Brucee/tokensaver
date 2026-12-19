# Contributing to tokenSaver

Thanks for your interest! Contributions are welcome. A few simple rules keep things smooth for everyone.

## Open an issue first

For anything beyond a small fix, please **open an issue before writing code**: describe the problem or the idea and the approach you have in mind. That way we can agree on the direction before you spend time on it, and you avoid a PR that overlaps with work already in progress or goes somewhere the project doesn't plan to go.

You can send a PR directly, without an issue, for:

- typos and documentation fixes;
- obvious bug fixes (please include a short description of how to reproduce the bug).

## Pull requests

1. Fork the repo and create a branch from `main`.
2. Keep each PR focused on one change. Several unrelated fixes are easier to review as separate PRs.
3. Add or update tests in `test/` for any behavior change, and make sure the suite passes:

   ```bash
   npm ci
   npm test
   ```

   The suite runs in isolated temporary directories and does not touch your real Claude Code / Codex settings. DuckDB tests are skipped unless `TEST_DUCKDB_BIN` is set (see the README).
4. For user-facing changes, update the README and summarize the change in your pull request for the release notes.
5. Reference the related issue in the PR description (`Closes #123`).

## Maintainer checklist

Before starting work and again before each release, run `gh pr list --state open --limit 100` or check [open pull requests](https://github.com/Brucee/tokensaver/pulls). Read related changes and comments before implementing overlapping work. Acknowledge contributions and explain which parts were adopted or deferred. Preserve commit authorship and credit contributors by GitHub handle and PR link in the changelog and release notes.

## Code style

- Plain, readable JavaScript (ES modules, Node >= 22.16). No bundled, minified or obfuscated code.
- Follow the style of the surrounding code; avoid unrelated refactors or reformatting in the same PR.
- Keep the plugin fully local: no telemetry, no new network calls, no accounts.
- Hooks must never throw and must always exit 0.
- Changes should work on both Claude Code and Codex CLI, and on Windows, macOS and Linux. If something is host-specific, say so in the PR.

## Reporting bugs

Open an issue with:

- tokenSaver version, host (Claude Code or Codex CLI) and OS;
- what you did, what you expected, what happened;
- relevant output (the output of `tokensaver doctor` helps). **Remove any paths, credentials or data you don't want to make public.**

## License

By contributing, you agree that your contributions are licensed under the project's [MIT License](LICENSE).
