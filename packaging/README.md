# Installers

The installed app runs the same backend as in development. Its web app is built when the release is made
(`frontend/dist`) and served by `backend/web_server.py`, so it needs no Node.js. `launcher/launcher.py` starts the
servers, opens the browser and shows a small window; closing that window stops them all.

Requirements on the target machine: [uv](https://docs.astral.sh/uv/) and git. Node.js 22 or newer is needed only for
the Claude Code assistant; without it the app runs and the Assistant panel stays off. The installers offer to install
what is missing or too old.
A fresh install needs about 10 GB of free disk space on the install drive. Building
and solving with Ansys also need AEDT, which runs on Windows and Linux, not on macOS. The user guide for Linux and
macOS is [docs/install-linux-macos.md](../docs/install-linux-macos.md).

| | Build (from the app folder) | Output |
|---|---|---|
| Windows | `powershell -ExecutionPolicy Bypass -File packaging\windows\build_installer.ps1` | `dist\QuDeS-Setup-<version>.exe` |
| macOS (any OS) | `uv run python packaging/macos/make_app.py` | `dist/QuDeS-macOS-<version>.zip` |
| macOS (on a Mac) | `./packaging/macos/build_dmg.sh` (`SIGN_ID=...` to sign, `NOTARY_PROFILE=...` to notarize) | `dist/QuDeS-<version>.dmg` |
| Linux (any OS) | `uv run python packaging/linux/make_tarball.py` | `dist/QuDeS-linux-<version>.tar.gz` |

Every build makes the web app with `npm ci` and `vite build` in `frontend` (`packaging/build_payload.py`), so the build
computer needs Node.js 20.19+ or 22.12+ and npm. Of the web app's source only the Knowledge docs go into the payload.

**Windows.** `QuDeS-Setup-<version>.exe` is a normal setup wizard (Inno Setup, `packaging/windows/QuDeS.iss`): welcome,
license, install folder (default `%LOCALAPPDATA%\Programs\QuDeS`; no admin rights are needed), optional desktop shortcut,
progress, finish. After copying the files it opens a console window that sets up the environment (`setup-env.ps1`:
`uv sync --frozen --no-default-groups` on Python 3.13; the first time several minutes, internet needed) and offers to
install uv, git or Node.js if they are missing. The optional tools are left to first use (see below); **QuDeS - set up
all optional tools** in the Start menu sets them all up at once. If that step fails the files stay installed and **QuDeS - finish setup** in
the Start menu runs it again. Start menu and Apps & features (Uninstall) entries are added; uninstalling removes the whole
folder including the environments and the logs.

Running a newer setup upgrades in place: the code folders are replaced (no stale files), the environments and
`config\site.json` are kept, there is still one Apps & features entry, and the optional tools already set up are
brought to this version (each only when its lock file changed). The whole `frontend` folder is replaced, which also removes the web app's packages that versions
before the built web app installed. An upgrade that changes the Python version rebuilds the Python environment (uv does it by
itself: the old one no longer fits the project) and adds the mesh environment, so it needs about 4 GB free.
Installing an older version over a newer one asks first. Quit the app before upgrading (the setup
stops if its ports are in use).

Disk space and drives: the wizard refuses a fresh install on a drive with less than 10 GB free (also when silent).
`setup-env.ps1` then keeps everything on the install drive, so a nearly full `C:` does not matter: uv's download cache,
npm's cache and the temp folder go to `<app>\.setup` (deleted when the setup ends), the Python the environment is built
on goes to `<app>\python` (uv never uses a Windows Store or system Python), and Julia's packages go to
`<app>\tools\julia-depot` (the launcher points the app's Julia workers at it). Only Git, Node.js and uv themselves, when
they have to be installed, land where their own installers put them. An environment built on some other Python (an older
setup) is rebuilt on the one in `<app>\python`. The script also looks for Node.js 22 or newer, which only the Assistant
needs, and offers to install the current LTS with winget; without it the setup goes on and the Assistant panel stays off. `setup-env.ps1 -CheckOnly` runs just the checks.

Uninstall: Apps & features (or **Uninstall QuDeS** in the Start menu) removes the program folder, the environments
and the logs. It asks whether to also delete your files in `user_data` and `custom_components`, which hold your
designs, your settings with the GitHub token and any unsent reports. By default they are kept. A silent uninstall
deletes them only with `/PURGE=1`.
Julia's package manager gives its files a permission set without the Delete right (not even for the owner), which makes a plain
delete leave the package folder behind; the uninstaller first resets the permissions of the install folder (`icacls /reset`, allowed
for the owner) and then deletes it, including read-only files and very long paths.

Silent install: `QuDeS-Setup-<version>.exe /VERYSILENT /DIR="D:\apps\QuDeS"`. `/NOENV=1` skips the environment step,
`/IGNORERUNNING=1` skips the check for a running app, `/LOG=<file>` writes Inno Setup's log.

Building the Windows setup needs Inno Setup 6 on the build computer, once: `winget install -e --id JRSoftware.InnoSetup`.

**Assistant (Claude Code).** The sidebar's Assistant is the unmodified Claude Code CLI in a terminal, signed in by each
person with their own Claude account (no API key, no billing through the app). It is pinned in
`tools/claude_code/package.json` / `package-lock.json` (the official npm package), shipped in the payload, and installed
by the setup with `npm ci` into `tools\claude_code\node_modules` - inside the app folder, and again only when its lock
file changed; its auto-updater is off, so an app update is what moves it (change the version
there and run `npm install` in that folder). It runs with its own configuration folder, `user_data\claude`
(`CLAUDE_CONFIG_DIR`): its login and history are separate from Claude Desktop and any other Claude Code on the computer.
Its instructions, skills and subagents are `assistant/` (`AGENTS.md`, which `CLAUDE.md` imports, `.claude/skills`,
`.claude/agents`), replaced by each update. A failed install of it never fails the setup: the panel says how to retry. The chats run in their own
process, the assistant host (`backend/assistant_server.py`, the API port + 2, log `assistant.log`), which the launcher
starts with the app, so Restart backend and backend code edits never end a chat. In a source folder, an edit to the
host's own code restarts it once no chat is busy and the open tabs reopen their chats resumed; `claude_code.py`,
`statusline.py` and `agent_hook.py` apply without any restart.

**Other agents.** The panel also runs Codex CLI (ChatGPT, and Perplexity or any other OpenAI Responses-compatible
service as a model provider), Gemini CLI, Grok Build and GitHub Copilot CLI (`backend/services/assistant/agents.py`).
None of them is installed by the setup: each is pinned in `tools/agents/<agent>/package.json` / `package-lock.json`,
shipped in the payload, and installed only when the user clicks **Install** in the panel's **Agents and accounts**
(`npm ci --ignore-scripts` into `tools/agents/<agent>/node_modules`, from the npm registry; they need Node.js). Each
runs unmodified with its own home in `user_data/agents/<agent>` (its login, history and settings) and the app's MCP
server, and on the account the user picks there: signing in inside the chat (personal, team or enterprise plans), or
an API key or a cloud account (Azure OpenAI, Vertex AI, Bedrock) billed by usage. Keys are kept in
`user_data/agents/secrets.json`, encrypted for the Windows user (DPAPI), and passed only to that agent's process.
For these agents the app asks the user itself (a dialog in the app tab) before the tools that need approval.

The app's tools reach Claude Code over MCP at `http://127.0.0.1:8767/mcp` (local only); browser-side tools run in an open
app tab. Claude Desktop or another Claude Code can use them too: `claude mcp add --transport http qudes
http://127.0.0.1:8767/mcp` (the panel's account menu has the command).

**DRC rules (Windows).** The app ships the open QPDK rules (`backend/drc_decks`), which need no service. To check against a foundry's rules, copy its deck into
`<install folder>\user_data\drc_vault\` (e.g. `foundry.json`) and press **Start DRC service** in the Design tab. The file name is the rule set's name: lowercase letters, digits and underscores, starting with a letter. A foundry profile uses the deck it names (`drc_ruleset`), else the one named like the foundry (`acme.json`), else its newest versioned deck such as `acme3_1.json` (docs/foundry/README.md). The first
time, it sets up the DRC service (`packaging/windows/drc-service-setup.ps1` -> `drc-service-install.ps1`). A message box
says what the request is for, then Windows asks once for administrator rights (its prompt only names "Windows
PowerShell"), and the setup asks for a passphrase you choose. The deck is encrypted with that passphrase (`foundry.qdeck`;
the plain file is overwritten and deleted), and only the service and administrators can read the file. The service runs
as Windows' built-in Local Service account, which needs no password or batch-logon right, and only while it is started
from the app. The app and agents get rule codes and regions only. The passphrase is never stored. After each start of
the service the rules are locked until you type it. Start DRC service opens the passphrase window, and **Unlock rules**
next to Stop DRC service opens it again. An encrypted `.qdeck` is safe to copy to another computer instead of the plain
deck. The setup also makes a recovery key in `<drive>\QuDeS-DRC-recovery`, a folder only Administrators and SYSTEM
can open (not your account, and not the service). Every deck written while it is there carries a second copy that this
key opens, so an administrator can recover the rules when the passphrase is forgotten.
The **DRC rules** menu next to Start DRC service has four items, and each asks for administrator rights. **Edit
rules** opens a deck in a window that decrypts it in memory only. **Change passphrase** encrypts every deck again with a
new passphrase once you have typed the current one. **Recover rules** is for a forgotten passphrase: you choose a new
one, and every deck is opened with the recovery key and encrypted again with it. **Start over** stops the service,
moves the encrypted decks to `<drive>\QuDeS-DRC-recovery\set-aside` (only administrators can open it; the decks there
stay encrypted, and those with a recovery copy can still be recovered), and gives the empty rule folder back to your
account. Copy the foundry's deck into it and press Start DRC service to choose a new passphrase.
`packaging\windows\drc-edit.ps1` does the same from a terminal (`-ChangePassphrase`, `-Recover`, `-StartOver`). Keep
the passphrase in a password manager, and the foundry's original deck somewhere off this computer. An upgrade that changes the DRC code asks again for administrator rights at the next Start DRC service,
because the service runs its own checked copy of it (`docs/drc-signing.md`). Uninstalling removes the service and
unlocks the vault folder (an encrypted deck stays encrypted). Uninstalling leaves the recovery folder
(`<drive>\QuDeS-DRC-recovery`; `/opt/qudes-drc-recovery` on Linux, `/Library/Application Support/QuDeS-DRC-recovery` on
macOS) in place on purpose: it holds the recovery key and the decks set aside by Start over, and a later install reuses
the key. Delete it yourself when you no longer need them. Each release runs `packaging/sign_drc.py sign` (the key
outside the app folder) and commits the manifest and its signature before it is built (`docs/drc-signing.md`). A copy
built with `--release` carries `packaging/release.json` and never offers the UNSIGNED override.

**macOS.** Unzip the file and drag the app to Applications. On first open it
copies itself to `~/Library/Application Support/QuDeS` and sets up the
environments, with progress in its window. The app is unsigned: the first
time, right-click it and choose Open. Apple silicon only.

**Linux.** Unpack the tarball and run `./install.sh` (`packaging/linux/install.sh`, the port of `setup-env.ps1`): it
checks uv and git, looks for Node.js, copies `app/` to `~/.local/share/QuDeS`, runs `uv sync` with every cache inside
the app folder, and adds a menu entry and a `qudes` command. `--with-optional-tools` also sets up every optional tool. Run from a source checkout it also installs the web app's packages
(`npm ci`), because the launcher runs the Vite dev server there, and then Node.js 20.19+ or 22.12+ is required.
`uninstall.sh` removes it, moving `user_data` and `custom_components` next to the app folder first unless `--purge` is
given.

**What the environment leaves out.** An installed app syncs without the default dependency groups of
`pyproject.toml` (`dev`: pytest, pre-commit; `ensight-viz`: the trame viewer stack), which the app does not use. The
Windows and Linux setups and the macOS launcher pass `--no-default-groups`; a source checkout keeps the groups for
development. Each payload carries only its own platform's numpy wheel from `packaging/wheels` (none for macOS yet),
because `uv sync --frozen` reads only the wheel it installs.

**The optional tools.** The gdswell / gdsfactory environment (`tools/layout_env`), the mesh environment
(`tools/mesh_env`), Julia with DeviceLayout.jl and JosephsonCircuits.jl, and Claude Code (`tools/claude_code`) take
about 3 GB together, so a fresh install sets none of them up. The page that needs one offers it: the Design tab for
gdswell, gdsfactory and DeviceLayout.jl, the Mesh subtab, the Schematic tab's harmonic balance, and the Assistant panel
for Claude Code. The setup runs in the backend (`backend/services/optional_tools.py`), one tool at a time, while the
rest of the app stays usable. All of it runs the steps of `launcher/layout_setup.py`, which also sets the tools up
ahead of time, for a computer that will be offline later (`--tool <name>` for one, `--status` to see what is there):
`setup-env.ps1 -WithOptionalTools` on Windows (the Start menu entry above), `install.sh --with-optional-tools` on Linux,
or `python launcher/layout_setup.py` in the app folder. Every step is stamped when it is done, so a setup that was cut
short goes on where it stopped (the Julia download continues with a range request), and none of it can stop the app
from starting. The setups and the launcher (with `--setup`) run `layout_setup.py --update`, which brings only the tools
already set up to the new version's pins. In an installed app the downloads stay in the app folder: uv's and npm's
caches go to `.setup` and are deleted afterwards, and Julia's packages go to `tools/julia-depot`.

**The tutorial pack.** The tutorials' pictures and clips and the tutorial search model are not in the installers. The
build moves them into `dist/QuDeS-tutorials-<version>.zip` (`make_tutorial_pack` in `build_payload.py`) and keeps the
getting-started tutorial's media and `frontend/dist/tutorials/pack.json`, which names the pack and its SHA-256. The
release attaches the pack, and the Tutorials page offers it: Download fetches it from the release, and Install from file
takes a copy downloaded by hand, for a computer that is offline or a release that is not public. Either way the app
installs it into `tools/tutorials` only when its SHA-256 is the one `pack.json` names
(`backend/services/tutorial_pack.py`), and `backend/web_server.py` serves the media and the model from there. Upgrades
keep `tools/tutorials`; a new version asks for its own pack. Until the pack is installed the tutorials show their text
and search matches words. The zip is stored, not compressed, with fixed dates and a sorted order, so every platform's
build makes the same file; the release workflow checks that the three builds want the same pack and attaches the Linux
build's. A source checkout needs no pack, since Vite serves `frontend/public/tutorials`.

**uv.** When uv is missing, the setups download the release pinned in `packaging/uv-pin.txt` (the version CI uses)
from GitHub and install it only if its SHA-256 matches the one recorded there: `setup-env.ps1` on Windows,
`packaging/uv-bootstrap.sh` on Linux and macOS. To move to a newer uv, change `UV_VERSION` in the workflows and the
version and hashes in `uv-pin.txt` together (from the `.sha256` files of uv's GitHub release); a test checks they agree.

**Release builds.** `build_installer.ps1 -Release`, `make_tarball.py --release`, `make_app.py --release` and
`QUDES_RELEASE=1 build_dmg.sh` build from git-tracked files only, refuse uncommitted changes and DRC code that is not
signed for this version, and write `packaging/release.json`. Every build writes `FILES.sha256` into the payload, and
`packaging/scan_payload.py <folder or archive>` checks a payload for files and text that must not ship. The release
workflow and what it publishes are described in `docs/releasing.md`.

**The DRC service.** Windows: `packaging/windows/drc-service-*.ps1` (a scheduled task as Local Service). Linux and
macOS: `packaging/drc_service_install.py` with thin wrappers in `packaging/linux` and `packaging/macos` (a systemd unit
as the system user `qudes-drc`, or a LaunchDaemon as `_qudesdrc`). The Design tab's Start DRC service runs the right one.

**Other details**

- Logs: `<app>/user_data/logs` (the launcher's), and on macOS the launch script's in `~/Library/Logs/QuDeS`.
- Ports 5174 / 8767 are the same as in development. If the app is already
  running on them, the icon just opens the browser.
- The icon is drawn by `launcher/make_icons.py`.

**Bug reports and feature requests.** The sidebar's Report Bug / Request Feature buttons save a report
(name, related project, description and the files or folders the user attached) under `user_data/settings/reports`,
with credentials redacted, and wait there until the user reviews the exact Issue and file list and sends it. The
attachments are uploaded only to a private repository (the Issues' one, or `reports.attachments_repo`) as assets of a
`user-reports` release, and the Issue says where they are. An approved report that cannot be sent yet stays in that
folder and is retried every few minutes. Per machine, set `{"reports": {"repo": "owner/name"}}` in `config/site.json`
(or `user_data/settings/site.json`) and save a fine-grained GitHub token (Issues + Contents read/write on that one
repository) with `python -m backend.services.reports set-token`. It is kept in the app's credential store (DPAPI on
Windows). `QUDES_REPORT_TOKEN` overrides it; a logged-in `gh` is used only with `"use_gh": true`. A token in the old
plain `user_data/settings/report_token` file is moved into the store and the file deleted. To pull a report's files on
another machine:
`python -m backend.services.reports fetch <report-id>`.
