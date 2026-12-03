# Contributing to QuDeS

Bug reports, feature requests and pull requests are welcome. Open an Issue first for a larger change, so the approach
can be agreed before you write it. The short version of the rules is in the Contributing section of the
[README](README.md#contributing); this page covers the checks.

## Set up

Install [uv](https://docs.astral.sh/uv/) and Node.js 22, then from the repository root:

```bash
uv sync                      # Python 3.13 environment from uv.lock, including the dev tools
cd frontend && npm ci        # frontend dependencies
uv run pre-commit install    # run the fast checks on every commit
```

If you prefer, install pre-commit on its own (`pipx install pre-commit` or `uv tool install pre-commit`) and run
`pre-commit install` instead.

## Checks that run on every commit

The hooks are in `.pre-commit-config.yaml`. They are fast and fix what they can:

- whitespace, end-of-file, merge-conflict markers, file syntax (YAML, JSON, TOML) and files over 1 MB
- codespell, with American spelling (`canceled`, `color`, `behavior`). The words it must leave alone, such as camelCase
  names, are in `.codespellrc`.
- oxlint on the frontend
- `requirements/*.txt` against the uv locks, when a lock or `pyproject.toml` changes. Fix it with
  `uv run python packaging/export_requirements.py`.
- `docs/tutorials.md` against the tutorials, when they change. Fix it with
  `cd frontend && node scripts/list-tutorials.mjs`.

Run all hooks on every file, which is what CI does:

```bash
uv run pre-commit run --all-files
```

When a hook changes a file, the commit stops. Stage the changes and commit again. Pylint is too slow for a commit hook;
`uv run pre-commit run pylint-errors --hook-stage manual --all-files` runs its error checks.

## Tests

```bash
uv run pytest -q -p no:cacheprovider                  # backend: unit and API tests (Ansys is faked)
uv run pytest -q -p no:cacheprovider backend/tests/unit/test_layout_document.py   # one file
cd frontend && npm test                               # frontend: components and utilities
cd frontend && npm run test:e2e:isolated              # end to end, with its own backend and Vite
```

Test the feature you changed; [TESTING.md](TESTING.md) maps each feature to its tests. Tests that need Ansys, Palace,
Julia or the layout and mesh environments skip themselves when those are missing.

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and every push to `main`: the pre-commit hooks, the backend unit and API tests (two parallel jobs),
the frontend lint, tests and demo build, and the developer guide build with warnings as errors. A newer push to the same
pull request cancels the run before it. The end-to-end tests are not part of CI; run them locally before a large
frontend change.

`.github/workflows/security.yml` runs on every pull request, every push to `main` and once a week. It checks the
locked Python packages of the three uv environments and the npm packages of the web app and the assistant's agents
against the published advisories, and checks the workflows with [zizmor](https://docs.zizmor.sh). Its weekly run
(and a manual one) also checks the Julia manifests of the optional Julia tooling and the wheels in `packaging/wheels`
with the native libraries inside them, against the OSV database. Run the Python check yourself with
`uv run --no-project python packaging/audit_dependencies.py`, the Julia and wheel one with
`uv run --no-project python packaging/audit_bundled.py` and the npm one with `npm audit` in the folder of a
`package-lock.json`. To fix a match, upgrade that package in its lock (`uv lock --upgrade-package
NAME`, `npm audit fix`), export the requirements files again and run the tests.

The workflows pin every action, and `.pre-commit-config.yaml` every hook, to a commit, with the version in a comment.
To update one, resolve the new tag to its commit (`gh api repos/OWNER/ACTION/commits/TAG --jq .sha`) and change both.

## Pull requests

Keep a pull request to one topic and add tests for what it changes. Commit messages follow
[Conventional Commits](https://www.conventionalcommits.org/), for example `fix(design): keep route lengths when a pin
moves`.
