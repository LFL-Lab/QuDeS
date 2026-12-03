# Signed DRC code

The DRC service keeps the foundry rule decks away from your own account, and so away from any AI agent that works as
you. That only holds if the code the service runs, and the scripts that run with administrator rights, cannot be
changed from your account. If both came from the app folder, which your account can write, an edit to the DRC engine,
even an innocent debug print, would reach the service with the next "update the DRC service", and an edited setup
script would run as administrator the next time someone approved the prompt.

The repository carries the three files below. Each release signs them again for its version before it is built; the
release workflow refuses to build when the signature does not match the files or names another version.

The service takes only code that a release signed. This page explains how that works, what the
maintainer does for each release, and what changes on a development copy of the app.

## How it works

Each release signs a manifest of the service's code and of every script that runs with administrator rights. The
manifest lists the SHA-256 of each file, with Windows line endings read as Unix ones so that a Windows and a Linux
checkout give the same hashes. It is signed with the release key, an Ed25519 key that only the maintainer holds. The
files are `packaging/drc_manifest.json`, `packaging/drc_manifest.sig` and the public half of the key,
`packaging/drc_signing_key.pub`. The signed list is in `packaging/drc_verify.py`.

The first time a signed release sets up the service, the setup pins that public key in the service's own folder
(`/opt/qudes-drc/trust` on Linux, `/Library/Application Support/QuDeS-DRC/trust` on macOS, `<drive>\QuDeS-DRC\trust` on
Windows). Only root or Administrators can change that folder. A key that the app folder brings later never replaces
the pinned one, so an agent that signs its own code with a key of its own gets the same answer as unsigned code.

Every later setup or update copies the files it is about to use into the service's folder (`incoming`), checks them
there with the service's own Python against the pinned key, and uses only that checked copy. When the checked copy
brings a newer setup script, that script takes over from the checked copy. The service also keeps its own copies of the
administrator scripts in `trust`, and once the service is installed the app, the Start menu entries and the
`drc-*.sh` scripts run those copies rather than the ones in the app folder.

## The release key

The maintainer makes the key once, in a terminal:

```bash
uv run python packaging/sign_drc.py keygen
```

It asks for a passphrase of at least 12 characters and writes the key, encrypted with that passphrase, outside the app
folder. The default place is `qudes-signing/drc_signing.key` in the folder that holds the app; the `--key` option or the
`QUDES_DRC_SIGNING_KEY` variable names another. It refuses a place inside the app folder, because an agent works there.
It also writes `packaging/drc_signing_key.pub` and prints the key's fingerprint. Commit the public key, and keep the
key file and the passphrase in a password manager. Without them a new release cannot be signed, and every installed
service would then ask for confirmation before taking new code, or would have to be set up again to trust a new key.

Never type the key's passphrase into a chat with an AI agent, and never let an agent run `sign_drc.py`.

## Each release

After the last change to any file in the signed list, and before the release commit, run:

```bash
uv run python packaging/sign_drc.py sign
```

It asks for the passphrase, writes the manifest and its signature, and checks the result. Commit both files with the
release. To see whether the current checkout is signed and unchanged, run `uv run python packaging/sign_drc.py check`,
which lists any file that changed since the last signature. The release workflow runs the same check and stops when it
fails (`docs/releasing.md`).

## A released copy

An installer built for release carries `packaging/release.json`. A copy with that file installs signed DRC code only:
when the code does not match the signature, or the signature is not the trusted key's, the setup stops and offers no
UNSIGNED override. A released copy should never have changed DRC code, so a mismatch there means the folder was
changed after it was installed. Reinstall the release, or use a development copy (a source checkout) to run changed
code.

## A development copy

On a copy of the app where you change the DRC code yourself, the files no longer match the last signature. The setup
then says that the code is not signed, lists the files that differ from what the service runs now, and asks you to
type UNSIGNED to install it anyway. Anything else stops the setup and changes nothing. Type UNSIGNED only when you made
or checked those changes yourself.

The same happens on a copy that has no signature at all (no `packaging/drc_manifest.json`, `drc_manifest.sig` and
`drc_signing_key.pub`): no release key is trusted yet, so the setup says the code is not signed and asks for UNSIGNED,
and no key is pinned. Once the maintainer signs a release, the first setup from it pins that release's key.

## What it does not cover

Whatever starts a DRC task lives in the app folder: the Start DRC service and Unlock rules buttons, the Windows Start
menu entries of an installed app (they run the scripts in the app folder) and the `drc-*.sh` scripts. An agent that can
change the app could therefore change what the first step runs, including the window that asks for the passphrase.
The service's own copies make sure that the administrator steps run checked code once that first step hands over to
them, but they cannot vouch for the first step itself. None of these ways in is safer than another, so use the app's
buttons. If a passphrase window or an administrator prompt appears when you did not ask for one, do not answer it.

The very first setup of the service has nothing pinned yet. It checks the copy against the public key in the app
folder, which a program running as you could have replaced together with the code before that first setup. The
released-copy rule above does not change this: the pinning protects every later update, not the first install. Set up
the service soon after installing a release, before running agents or untrusted scripts in that copy.

A program that can run DRC can still learn a rule value by trying shapes of different sizes and seeing which ones fail.
The service keeps the decks from being read and stops code changes from leaking them, but it cannot hide the values
from a program that sets out to probe them that way.
