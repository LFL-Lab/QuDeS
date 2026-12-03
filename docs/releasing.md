# Releasing QuDeS

This page is for the maintainer who publishes a release. It explains what the release workflow builds and checks, what
has to be done by hand before a tag is pushed, how to set up code signing, and how someone who downloads QuDeS can
check what they got. The last section lists the platforms a release supports.

## What the workflow does

`.github/workflows/release.yml` runs when a tag such as `v1.2.0` is pushed. It can also be started by hand (Actions,
Release, Run workflow), which builds and tests everything but publishes nothing. Every job starts from a clean checkout
of the tagged commit, with Git LFS so that the tutorial media are real files, and with no caches.

The first job checks that the tag equals `v` plus the version in `pyproject.toml`, and that the DRC manifest is signed
for that version and matches the files (see below). Nothing is built if either check fails.

Each platform job builds its installer with `--release`. A release build stages only files that git tracks under the
paths listed in `packaging/build_payload.py`, so a stray local file can never ship. It refuses a tree with uncommitted
changes, stamps the version with the commit time, writes `packaging/release.json` into the payload (a released copy,
see the DRC section), and writes `FILES.sha256`, the SHA-256 of every file in the payload. The payload and the finished
archive are then scanned by `packaging/scan_payload.py`, which fails the job on local or secret files (site settings,
user data, rule decks, keys, `.env` files, git metadata), on text shaped like a credential, and on Git LFS pointer
files. On Windows and macOS the installer is signed when the signing settings below exist.

Two smoke jobs then install the built packages on fresh Windows and Linux runners. On each they run a first install,
the setup step again as a retry after an interrupted install, an import of the backend from the installed folder, an
upgrade over the installed copy, and an uninstall. They check that files written into `user_data` and
`custom_components` survive the upgrade and the uninstall, and that the code folders are gone after the uninstall. There
is no macOS smoke job yet.

The last job writes `QuDeS-sbom.tar.gz` (CycloneDX bills of materials of every locked Python environment and every npm
lock file), writes `SHA256SUMS` over all assets, records build provenance with GitHub's artifact attestations when the
repository is public, and creates a draft GitHub release. The draft's notes say which installers are signed. Review the
draft and its assets, then publish it by hand.

## Before you push a tag

1. Set the version in `pyproject.toml` and commit it.
2. Sign the DRC code for that version: `uv run python packaging/sign_drc.py sign` (it asks for the key's passphrase;
   see `docs/drc-signing.md`). Commit `packaging/drc_manifest.json` and `packaging/drc_manifest.sig`. Any later change
   to a signed file needs a new signature, so do this last.
3. Check it: `uv run python packaging/sign_drc.py check` must list no changed files.
4. Push the commit, then the tag: `git tag v<version>` and `git push origin v<version>`.

## Signing settings

The workflow signs only when the settings exist; without them it still builds, and the draft notes warn that the
installers are not signed. They are set under the repository's Settings, Secrets and variables, Actions.

Windows uses Azure Artifact Signing (formerly Trusted Signing) through OpenID Connect, so no certificate or password is
stored in GitHub. Set the variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` (an app
registration with a federated credential for this repository's tags and the Artifact Signing Certificate Profile
Signer role), and `SIGNING_ENDPOINT`, `SIGNING_ACCOUNT` and `SIGNING_PROFILE` (the signing account and its certificate
profile). The setup program is signed with a timestamp; the job fails if the signature is not valid or has no
timestamp. The uninstaller inside it (`unins000.exe`) is not signed separately yet.

macOS needs a Developer ID Application certificate and an Apple ID for notarization. Set the variable `MACOS_SIGN_ID`
(the certificate's name, `Developer ID Application: <name> (<team>)`) and the secrets `MACOS_CERT_P12` (the
certificate and its key exported as .p12, base64), `MACOS_CERT_PASSWORD`, `APPLE_ID`, `APPLE_TEAM_ID` and
`APPLE_APP_PASSWORD` (an app-specific password). The job signs the app with the hardened runtime, notarizes and
staples the disk image, and checks the result with `codesign`, `spctl` and `stapler`.

Linux has no platform signature. Its tarball is covered by `SHA256SUMS` and by the build provenance.

## Checking a download

Anyone can check a download against the release's `SHA256SUMS`:

```bash
sha256sum --check --ignore-missing SHA256SUMS        # Linux
shasum -a 256 --check --ignore-missing SHA256SUMS    # macOS
```

```powershell
(Get-FileHash .\QuDeS-Setup-<version>.exe -Algorithm SHA256).Hash   # compare with the line in SHA256SUMS
```

When the repository is public, the GitHub CLI checks that a file was built by this workflow from this repository:

```bash
gh attestation verify QuDeS-linux-<version>.tar.gz --repo LFL-Lab/QuDeS
```

A signed Windows setup shows the publisher in its properties (Digital Signatures) and in the Windows prompt, and
`Get-AuthenticodeSignature .\QuDeS-Setup-<version>.exe` reports `Valid`. A signed Mac app passes
`spctl --assess --type execute -v /Applications/QuDeS.app` and opens without the right-click step.

An installed copy carries `FILES.sha256`, the list of the files it was built from.

## Downloads at first start

The installers fetch some things the first time they run. uv is downloaded only when it is missing, from uv's GitHub
release of the version pinned in `packaging/uv-pin.txt` (the same version CI uses), and installed only if its SHA-256
matches the one recorded there. Python packages come from `uv.lock` and npm packages from the `package-lock.json`
files, both with hashes. Python 3.13 itself is the build uv selects for the locked project. Git and Node.js are not
downloaded by the app: on Windows the setup offers to install them with winget, and on Linux and macOS you install
them yourself.

## Making the repository public

Changing the repository's visibility publishes more than the source on `main`. Everyone can then read every branch,
tag and pull request head with all of their history and commit authors, the Git LFS files, the logs and artifacts of
past Actions runs (until they expire), the release assets, and the issues and pull requests with their comments. Review
all of it first, at the commit you are about to make public.

1. Fetch every public ref into a clone: `git fetch origin '+refs/heads/*:refs/remotes/origin/*'
   '+refs/tags/*:refs/tags/*' '+refs/pull/*/head:refs/remotes/origin-pr/*'`, then run
   `uv run python packaging/scan_payload.py --git --words <your list> .` in it. The list is a text file outside the
   repository with the names that must not appear: cluster accounts and host names, private paths, license servers,
   unpublished project names. Every finding is either a placeholder you can explain or something to remove.
2. Download the logs of every Actions run and every artifact that has not expired (`gh run list`,
   `gh api repos/<owner>/<repo>/actions/runs/<id>/logs`, `gh api repos/<owner>/<repo>/actions/artifacts`), unpack
   them, and scan the folders with the same command without `--git`. The Pages artifact is the built demo: check it the
   same way, and open it to look at the examples it shows.
3. Scan each release asset (`scan_payload.py <archive>`). A setup program cannot be read as an archive: install it into
   an empty folder with `/VERYSILENT /NOENV=1 /DIR=<folder>`, scan the folder, and uninstall it. Assets built before the
   release workflow existed are best replaced by a release that the workflow built.
4. Look at the tutorial screenshots and clips (`frontend/public/tutorials/media`) and `docs/images`. Text recognition
   over every image and a frame every two seconds of each clip, searched with the same word list, finds names and paths;
   then look at the pictures of the HPC, Simulate and Results tutorials yourself for designs that are not published.
5. Read the open and closed issues and pull requests as a stranger would.
6. Check `THIRD_PARTY_NOTICES.md` against what is stored in the repository, and that every build ships the notices: the
   installers carry `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md` and `LICENSES/`, and the web builds (the demo
   included) carry the first three and `THIRD_PARTY_LICENSES.md`, the licenses of every bundled npm package.
7. If a credential turns up anywhere, revoke it at its service first. Removing it from the repository does not make it
   secret again.

Record the signoff where the team can find it later, for example as a comment on the issue that tracks the release: the
commit that was reviewed, the date, who reviewed it, what each step above found and what was done about it, and the
SHA-256 of each release asset that was checked. Make the repository public only at that commit, or review the new
commits too.

## Withdrawing an installer and rolling back the demo

Keep the assets of every published release: they stay attached to their GitHub release, and a copy of each with its
`SHA256SUMS` belongs somewhere outside GitHub too, so a release can be restored or compared later.

To withdraw an installer, edit its GitHub release: delete the asset (or turn the whole release back into a draft, which
hides it), say in the release notes why and which release replaces it, and publish the replacement as a new version.
Never upload a different file under an existing version's name: `SHA256SUMS` and the build provenance would no longer
match, and anyone who checked the old file would be told it changed. A withdrawn version stays withdrawn.

The demo on GitHub Pages is whatever the Static demo workflow last deployed, and it deploys every push to `main`. To
roll it back, revert the change on `main`. Running the workflow by hand (Actions, Static demo, Run workflow) on a tag or
another branch also deploys that version, but only if the `github-pages` environment allows that ref (Settings,
Environments; GitHub may limit it to the default branch). To take the demo down at once, unpublish the site in
Settings, Pages.

## Supported platforms

| System | Architecture | Notes |
|---|---|---|
| Windows 10 and 11 | x64 | The setup program. Windows on ARM is not tested. |
| macOS 11 or newer | Apple silicon (arm64) | Intel Macs are not supported (numba and llvmlite have no Python 3.13 builds for them). |
| Linux with glibc 2.28 or newer | x86_64 | RHEL 8, Debian 10, Ubuntu 20.04 and later; numpy with OpenBLAS. |
| Linux with glibc 2.28 or newer | aarch64 | Works, but numpy is built without an optimized BLAS and large matrix work is slow. |

Every platform needs git, Node.js 20.19+ or 22.12+ (the Claude Code assistant needs 22 or newer), an internet
connection for the first setup, and about 10 GB of free disk space. uv and Python 3.13 are installed by the setup.
Ansys AEDT, for the Ansys steps, runs on Windows and Linux only.
