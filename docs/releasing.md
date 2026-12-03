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
