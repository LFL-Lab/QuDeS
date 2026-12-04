# Installing QuDeS on Linux and macOS

QuDeS runs on Linux and on Macs with Apple silicon as well as on Windows. This page explains what you need, how to
install the app, how to set up the DRC service that protects the foundry rule decks, how to use Palace on your own
computer, and what does not work on macOS.

## What you need

On both systems the app needs three programs that it does not install by itself.

- uv, the Python package manager. The Linux installer offers to install it for you, and the macOS app installs it the
  first time it starts. Both download the uv release pinned in `packaging/uv-pin.txt` from GitHub and install it in
  `~/.local/bin` only if its SHA-256 matches. You can also install it yourself from https://docs.astral.sh/uv/.
- git, which fetches Qiskit Metal, pyEPR and SQuADDS. On Linux install it with your package manager (for example
  `sudo apt install git`). On macOS the Command Line Tools provide it (`xcode-select --install`).
- Node.js 22 or newer, but only for the Claude Code assistant. The app serves its web pages itself and works without
  Node.js; without it the Assistant panel stays off. Install the current LTS from https://nodejs.org, with nvm, or from
  your distribution if its version is new enough.

Plan for about 10 GB of free disk space for a first install. Everything the app downloads, including its own copy of
Python 3.13, the package caches and Julia, stays inside the app's folder.

Linux distributions with glibc 2.28 or newer are supported (RHEL 8, Debian 10, Ubuntu 20.04 and later). On x86_64 the
app installs a numpy build with OpenBLAS, so linear algebra runs at full speed. Linux on ARM (aarch64) works too, but
numpy is then built from source without an optimized BLAS, which makes large matrix work much slower.

On macOS you need a Mac with Apple silicon (M1 or newer) and macOS 11 or newer. Intel Macs are not supported, because
several Python packages the app depends on (numba and llvmlite) have no Python 3.13 builds for them.

## Installing on Linux

Download the release file `QuDeS-linux-<version>.tar.gz`, unpack it and run the installer from a terminal.

```bash
tar -xzf QuDeS-linux-<version>.tar.gz
cd QuDeS-linux-<version>
./install.sh
```

The installer copies the app to `~/.local/share/QuDeS` (use `--prefix <folder>` to choose another folder), sets up the
Python environment with uv, and adds an entry to your application menu together with a `qudes` command in
`~/.local/bin`. The first run takes several minutes and needs an internet connection. Use `./install.sh --check-only`
to check the requirements without installing anything.

The optional tools (gdswell and gdsfactory, the mesh tools, Julia with DeviceLayout.jl and JosephsonCircuits.jl, and
Claude Code for the assistant, about 3 GB together) are not set up by the installer. The app offers each one where you
first need it, and sets it up while you go on working. For a computer that will be offline later, run
`./install.sh --with-optional-tools` to set them all up now.

Start the app from the application menu, or run `qudes` in a terminal. `qudes --console` runs it in the terminal
without the small launcher window, which is handy over SSH. The app opens in your web browser.

Running `install.sh` again repairs or upgrades an installation. Your designs and settings in `user_data`, your own
components and the Python environment are kept, and the optional tools you set up are brought to the new version.

To remove the app, run `~/.local/share/QuDeS/packaging/linux/uninstall.sh`. It moves your `user_data` and
`custom_components` folders next to the app folder (`QuDeS-user_data` and `QuDeS-custom_components`; a name already
taken gets the date) before it deletes the app. Add `--purge` to delete them too.

You can also run the app from a source checkout. In that case run `packaging/linux/install.sh` inside the checkout,
which sets up the environments in place and installs the web app's packages with npm, and start it with
`python3 launcher/launcher.py --setup`. A source checkout runs the web app with the Vite dev server, so it needs
Node.js 20.19+ or 22.12+ (21 and 22.0 to 22.11 are too old).

## Installing on macOS

Download `QuDeS-<version>.dmg` (or the zip), open it, and drag QuDeS into your Applications folder. The app is not
signed by Apple, so the first time you open it, right click QuDeS in Applications and choose Open, then confirm. If
macOS still refuses, open System Settings, go to Privacy and Security, and click Open Anyway.

On its first start the app copies itself to `~/Library/Application Support/QuDeS/app`, checks for uv and git, looks
for Node.js (for the assistant), and sets up its environments, which takes several minutes. Later starts are quick. When a new version is opened, only
the program files are replaced; your `user_data`, settings and components stay.

For the numpy speed on a Mac, see `packaging/wheels/README.md`: numpy is built from source there unless a prebuilt wheel
has been added, and that page explains how to build one with Apple's Accelerate library.

## What does not work on macOS

Ansys Electronics Desktop (AEDT) does not run on macOS. On a Mac the app therefore cannot build, solve or export AEDT
projects, and it cannot read EPR participations from an AEDT project. The Simulate, Results and EPR pages disable those
buttons and say why. Everything else works: Palace simulations (on your Mac or on the HPC), the Modules page, the
Design and Schematic tabs, the DRC, and the HPC page. You can still send an existing AEDT project to the HPC cluster
from the HPC page, and results that were exported on another computer open normally.

On Linux AEDT works when it is installed, and the app finds it by itself.

## Setting up the DRC service

The open QPDK rules ship with the app and run without any setup. The service is for a foundry's own decks.

The foundry design rule decks are confidential. The DRC service keeps them away from your own account, and therefore
away from any AI agent or program that runs as you. It runs under a system account of its own, reads the decks from a
folder only that account can open, and answers the app with rule codes and marked regions only, never with a rule value.

To set it up, copy the rule deck (for example `foundry.json`) into `user_data/drc_vault` in the app folder, open the Design
tab, and click Start DRC service. The file name is the rule set's name: lowercase letters, digits and underscores, starting with a letter. A foundry profile uses the deck it names (`drc_ruleset`), else the one named like the foundry (`acme.json`), else its newest versioned deck such as `acme3_1.json` (docs/foundry/README.md). A terminal window opens and explains what will happen. Then sudo asks for your password
once, and you choose a passphrase that encrypts the decks. Keep the passphrase in a password manager, because the decks
cannot be read without it, and never type it into a chat with an AI agent. When the setup is done, the plain deck in
`user_data/drc_vault` has been encrypted, moved into the service's vault and deleted.

After the setup, Start DRC service and Stop DRC service work without a password. Each time the service starts, its
rules are locked until you type the passphrase in the small window that opens. You can also unlock them from a terminal
with `packaging/linux/drc-unlock.sh` (on macOS `packaging/macos/drc-unlock.sh`, inside
`~/Library/Application Support/QuDeS/app`).

On Linux the service is the systemd unit `qudes-drc.service`, running as the system user `qudes-drc` with a locked-down
sandbox. Its program is in `/opt/qudes-drc`, the vault is `/var/lib/qudes-drc/vault` and its log is in
`/var/log/qudes-drc`. It only runs when you start it. A polkit rule lets local users start and stop this one unit without
a password. The terminal is found automatically (GNOME Terminal, Konsole, Xfce Terminal, xterm and others); without one,
the setup uses a pkexec prompt and asks for the passphrase in a small window.

On macOS the service is the LaunchDaemon `app.qudes.drc`, running as the hidden user `_qudesdrc`. Its program and vault
are in `/Library/Application Support/QuDeS-DRC` and its log is in `/Library/Logs/QuDeS-DRC`. Because launchd restarts a
service that fails, macOS also starts it when the computer starts, with the rules locked until you unlock them. A sudoers
rule lets local users start and stop only this service without a password.

The setup also makes a recovery key next to the service's home (`/opt/qudes-drc-recovery` on Linux,
`/Library/Application Support/QuDeS-DRC-recovery` on macOS) that only root can open. Every deck written while it is
there carries a second copy that this key opens, so root can recover the rules when the passphrase is forgotten.
Both copies use AES-256-GCM, and new recovery copies use ML-KEM-1024 to establish the encryption key. When you update
the service, enter your DRC passphrase at the recovery prompt to upgrade the copies in the vault. Recover rules can
also upgrade them with the old recovery key if you forgot the passphrase. Keep that key for any older deck backups.

The DRC rules menu next to Start DRC service in the Design tab edits a deck, changes the passphrase, recovers the rules,
or starts over. Each opens a terminal where sudo asks for your password. Edit rules opens an encrypted deck in an editor
window that decrypts it in memory only. Change passphrase encrypts every deck again with a new passphrase once you have
typed the current one. Recover rules is for a forgotten passphrase: you choose a new one, and every deck is opened with
the recovery key and encrypted again with it. Start over stops the service and moves the encrypted decks to a
`set-aside` folder in the recovery folder, where they stay encrypted. You then copy the foundry's deck into
`user_data/drc_vault` and press Start DRC service, which sets it up with a new passphrase.

The other DRC tasks have their own scripts in `packaging/linux` (or `packaging/macos`). `drc-edit.sh` does what the
menu does (`--change-passphrase`, `--recover` and `--start-over` for the other three items), and needs sudo. `drc-service-uninstall.sh --unlock-vault`
removes the service and gives the encrypted decks back to `user_data/drc_vault`; without `--unlock-vault` the vault stays
locked. Uninstalling leaves the recovery folder (`/opt/qudes-drc-recovery` on Linux,
`/Library/Application Support/QuDeS-DRC-recovery` on macOS) in place on purpose: it holds the recovery key and the decks
set aside by Start over, and a later install reuses the key. Delete the folder yourself when you no longer need them. `drc-service-install.sh --dry-run` prints what the setup would do without changing anything.

Never run an AI agent as root, or with sudo rights it can use without a password, because root can read any file,
including the vault.

## Palace on your own computer

On Linux and macOS, Run here on the Simulate page runs a native Palace build directly (on Windows the app uses Palace
inside WSL instead). Install Palace with Spack (`spack install palace`) or with the CMake superbuild described in the
Palace documentation at https://awslabs.github.io/palace/. If `palace` is on your PATH the app finds it. Otherwise tell
the app where it is in `user_data/settings/site.json`:

```json
{
  "palace_local": {
    "palace": "/path/to/palace/bin/palace",
    "np": 8
  }
}
```

`palace` is the path to the Palace executable and `np` is the number of MPI processes. The app starts Palace through a
login shell (`bash -lc`), so module loads and PATH settings from your shell profile apply. The `wsl_distro` setting is
only used on Windows. Stop on the Simulate page ends the runner together with mpirun and every Palace process. Palace
jobs on the HPC cluster work the same way on every system.

## Native file dialogs and Show in folder

The Browse and Save buttons open your system's own file dialogs. On Linux the app uses zenity (GNOME) or kdialog (KDE)
when installed, and otherwise a simple Tk dialog; the app must be started from your desktop session so that it has a
display. On macOS the standard Finder dialogs appear. Show in folder opens the file in your file manager (Finder on
macOS, and on Linux the desktop's file manager, or `xdg-open` as a fallback).
