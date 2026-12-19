# xtr-dev shared workflows

Reusable GitHub Actions workflows for the xtr-dev npm packages. (The organization profile lives in `profile/README.md`.)

| Workflow | Purpose |
|---|---|
| `.github/workflows/plugin-release.yml` | Manual release: checks, then [@xtr-dev/changelog](https://github.com/xtr-dev/changelog) derives the version and CHANGELOG.md from conventional commits, then publishes to npm via OIDC trusted publishing with provenance. The commit and tag are pushed only after npm accepted the package, and a GitHub Release is created. |
| `.github/workflows/pr-title.yml` | Fails PRs whose title is not a conventional commit (the squash-merge subject feeds the changelog). |
| `.github/workflows/claude-review.yml` | Claude code review on every non-draft PR. |
| `.github/workflows/claude.yml` | `@claude` on issues and PRs, only for the logins in `allowed-actors`. |
| `.github/workflows/plugin-upgrade-test.yml` | Upgrade test: a database that a published version of the plugin filled is upgraded with the build of the checkout, on SQLite, Postgres and MongoDB. See [upgrade-test/README.md](upgrade-test/README.md). |

## Adopting in a package repo

Copy `callers/release.yml`, `callers/pr.yml` and `callers/claude.yml` into the repo's `.github/workflows/`, and `callers/changelog.config.json` into the repo root. Then:

1. On npmjs.com → package → Settings → Trusted Publisher → GitHub Actions: organization `xtr-dev`, the repository, workflow `release.yml`, no environment. Delete the repo's `NPM_TOKEN` secret.
2. Repository settings: allow squash merging only, with the PR title as the default commit message.
3. Make sure the repo has a `CLAUDE_CODE_OAUTH_TOKEN` secret.

Callers pin `@v1`, a moving tag on the latest v1.x of these workflows. Breaking changes get a new major tag.

## Upgrade test

Every plugin runs the same upgrade test: install the last published version in a host application, seed data, install the build, upgrade the database and check the data. It runs with migrations and with the schema push of development on SQLite and Postgres, and on a MongoDB replica set. Everything is done a second time, which must find nothing left to do.

The runner is `upgrade-test/runner.mjs` in this repository. A plugin supplies a folder `upgrade-test/` with a config file, a host config, a seed and assertions, and optionally its upgrade steps. [upgrade-test/README.md](upgrade-test/README.md) describes them.

To adopt it in a plugin:

1. Write `upgrade-test/config.json`, `host-config.mjs`, `seed.mjs` and `assert.mjs`.
2. Copy `callers/upgrade-test/run.mjs` to `upgrade-test/run.mjs` and add the script `"test:upgrade": "pnpm build && node upgrade-test/run.mjs"`.
3. Copy `callers/upgrade-test.yml` into `.github/workflows/`.

The workflow needs no secrets and only reads the repository. `upgrade-test/fixture` is a small plugin that this repository tests the runner and the workflow with.

## Documentation style

[DOCS-STYLE.md](DOCS-STYLE.md) is the writing rule for the README, the manual pages in `docs/` and the code comments of every xtr-dev plugin. It ends with a checklist to run before merging a documentation change and before every release.

## Releasing

Actions → Release → Run workflow. Optional inputs: `dry-run` (preview only), `release-as` (force a version), `preid` (pre-release, published under the `next` dist-tag).

Version bumps: `feat` → minor, `fix`/`perf`/`refactor`/`revert`/`security`/`deps` → patch, breaking (`!` or `BREAKING CHANGE:`) → major (minor while on 0.x). `docs`, `test`, `ci`, `chore` and the rest are listed in the changelog but do not cause a release on their own.

A "## Unreleased" heading in `UPGRADING.md` is renamed to the released version in the release commit. While that section has any content, the workflow refuses a patch release, in dry runs too, because hosts must act on upgrade steps and do not expect them in a patch. The error names the next minor version. Rerun with `release-as` set to it, or mark the change breaking with `fix!:`. A `release-as` input skips the check. A pre-release is judged by its base version, so `1.2.4-beta.0` after `1.2.3` is refused.
