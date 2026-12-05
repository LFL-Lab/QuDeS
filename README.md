<h1 align="center">QuDeS</h1>

<p align="center"><b>Quantum Device Design &amp; Simulation</b><br>
From circuit sketch to chip layout to electromagnetic simulation and back to circuit parameters, in one local app.</p>

<p align="center">
  <a href="https://doi.org/10.5281/zenodo.24845317"><img alt="DOI 10.5281/zenodo.24845317" src="https://zenodo.org/badge/DOI/10.5281/zenodo.24845317.svg"></a>
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-blue.svg"></a>
  <img alt="Python 3.13" src="https://img.shields.io/badge/python-3.13-blue.svg">
  <img alt="Node.js 20.19+ or 22.12+" src="https://img.shields.io/badge/node.js-%E2%89%A520.19%20or%20%E2%89%A522.12-green.svg">
  <img alt="Windows, Linux, macOS" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey.svg">
  <a href="https://codespaces.new/LFL-Lab/QuDeS"><img alt="Open in GitHub Codespaces" src="https://github.com/codespaces/badge.svg"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#try-it-without-installing">Try it</a> ·
  <a href="#first-steps">First steps</a> ·
  <a href="docs/tutorials.md">Tutorials</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#contributing">Contributing</a>
</p>

<p align="center">
  <img src="docs/images/home.webp" width="820"
       alt="The QuDeS home page: the sidebar with every page, and cards for Schematic, Design, Simulate, Results and HPC">
</p>

QuDeS is a desktop web app for designing and simulating superconducting quantum chips: transmons, resonators,
couplers and parametric amplifiers. It runs on your own computer, with a [FastAPI] backend and a [React] app in your
browser, and it drives the open-source and commercial tools you already use. You draw a circuit, lay the chip out,
check it against design rules, simulate it and turn the results back into circuit parameters, without leaving the app.

```
Schematic  ->  Design  ->  GDS 4 Fab  ->  Simulate (Ansys / Palace)  ->  Results / Modules
 circuit       layout      fab prep       mesh, ports, junctions         S-parameters, qubit parameters
```

## Contents

- [Features](#features)
- [Try it without installing](#try-it-without-installing)
- [Install](#install)
- [First steps](#first-steps)
- [Design rule checks](#design-rule-checks)
- [Optional tools](#optional-tools)
- [Configuration](#configuration)
- [Bug reports and feature requests](#bug-reports-and-feature-requests)
- [Documentation](#documentation)
- [Development](#development)
- [Contributing](#contributing)
- [Authors](#authors)
- [Citation](#citation)
- [Acknowledgments](#acknowledgments)
- [License](#license)

## Features

| Page | What you do there |
|---|---|
| **Schematic** | Draw a circuit and analyze it with [scikit-rf] (S-parameters, Smith chart, junction modes, harmonic balance of a junction in the full circuit), [JosephsonCircuits.jl] (harmonic balance) or [scqubits] (levels, wavefunctions, sweeps, coherence). |
| **Design** | Place components, join their pins and build the layout with [Quantum Metal] (formerly Qiskit Metal), [gdswell], [gdsfactory] or [DeviceLayout.jl]. Meanders, connection pads, multi-select editing, chip stacks (flip chip, interposer) with a 3D view, etch bias and design rule checks. |
| **GDS 4 Fab** | Open or start a GDS or OASIS layout, edit layers, cells and shapes, run boolean operations, check the design rules and save the file with [KLayout] metadata. |
| **Simulate** | Load a design, place ports, junctions and open ends, set the mesh and build an [Ansys][Ansys AEDT] model (HFSS driven or eigenmode, Q3D, Maxwell) or a [Palace] run. The **Mesh** subtab shows the Palace mesh in 3D. |
| **Results** | Browse S-parameters, convergence, mesh and the solver profile of an AEDT project, and the fields and results of a Palace run. |
| **Modules** | Work on finished simulations and on design targets: LOM, EPR and black-box quantization, transmon design, coherence budgets, surface loss, meander resonator frequencies, [QCap] capacitance estimates and a capacitance database. |
| **Simulation Tracker** | Every run (schematic analyses, Modules runs, AEDT and Palace solves here or on a cluster, meshing) is kept for 30 days. Save the ones you want to keep, in full or as their key results. |
| **HPC** | Log in to a [Slurm] cluster, submit Ansys or Palace jobs, watch the queue, read logs and bring results back. |
| **Tutorials** | 280 guided tutorials (about 19 hours). Follow one on the real screen with **Guide me**, or read it as a written guide. |
| **Knowledge** | Short pages on the solvers and models the app uses. |
| **Assistant** | [Claude Code] in the sidebar, signed in with your own Claude account, with tools that act on the open pages. |

The sidebar groups the pages under Build, Analyze and Help and folds to a narrow icon rail. **Search** in it, or Ctrl+K,
finds any page, Modules subtab, action or tutorial by name. **Appearance** (at the bottom of the sidebar) sets the
surface style (Flat, Soft or Vivid), light or dark, one of seven color schemes and the accessibility options, all kept in
your browser. The fonts ([IBM Plex]) are bundled with the app, so it makes no request to a font service.

<table>
  <tr>
    <td><img src="frontend/public/tutorials/media/schematic-first-circuit/plot.webp" alt="The Schematic page with a two-port circuit"></td>
    <td><img src="frontend/public/tutorials/media/mesh-page-tour/stage.webp" alt="The Palace mesh of a design in 3D"></td>
  </tr>
  <tr>
    <td align="center">Schematic: a circuit in scikit-rf</td>
    <td align="center">Simulate: the Palace mesh in 3D</td>
  </tr>
</table>

## Try it without installing

**Static demo.** The demo at [lfl-lab.github.io/QuDeS](https://lfl-lab.github.io/QuDeS/) shows every page with prepared examples. Nothing is
computed in it: every result is a prepared example. It goes live once GitHub Pages is enabled for the repository
(Settings > Pages > Source: GitHub Actions).

**[GitHub Codespaces].** The badge at the top opens the real app on a cloud machine, in your browser. Everything except
Ansys works there, and Palace can be added. The first start takes several minutes. Codespaces use your own GitHub
quota, so stop the Codespace when you are done. See [docs/codespaces.md](docs/codespaces.md).

## Install

### Requirements

| | Windows | Linux | macOS |
|---|---|---|---|
| System | Windows | glibc 2.28 or newer (RHEL 8, Debian 10, Ubuntu 20.04 and later) | Apple silicon (M1 or newer) |
| Programs the app needs | [uv](https://docs.astral.sh/uv/), [git](https://git-scm.com/); [Node.js](https://nodejs.org/) 22 or newer only for the assistant | same | same |
| System libraries | included | [OpenGL] (with GLU), [EGL], [X11] (Xft, Xcursor, Xinerama, Xrender), [xkbcommon] and [fontconfig]. Most desktops have them, and the installer names any that are missing | included |
| Disk space for a first install | about 10 GB | about 10 GB | about 10 GB |
| [Ansys AEDT] (optional) | yes | yes | not available |

The Windows setup offers to install uv, git or Node.js when one is missing or too old; on Linux and macOS the installer offers uv
and checks git, saying what to install, and looks for Node.js. The app brings its own [Python] 3.13 and its web app ready built,
and everything it downloads stays inside the app folder. The first install needs an internet connection and takes
several minutes, because it sets up the Python environment and the design tools (gdswell, gdsfactory,
[Julia] with DeviceLayout.jl, about 2 GB).

### Windows

1. Download `QuDeS-Setup-<version>.exe` from the [Releases](https://github.com/LFL-Lab/QuDeS/releases) page and run it.
   It installs to `%LOCALAPPDATA%\Programs\QuDeS` by default, needs no administrator rights and can add a desktop
   shortcut.
2. Start **QuDeS** from the Start menu or the shortcut. It starts the backend and the web app and opens your browser.
   A small window stays open while the app runs; closing it stops the app.

To update, run a newer setup file. Your designs, settings and environments are kept. To uninstall, use Windows
Settings > Apps > Installed apps > **QuDeS**. It asks whether to keep your saved files.

### Linux

```bash
tar -xzf QuDeS-linux-<version>.tar.gz
cd QuDeS-linux-<version>
./install.sh
```

The app goes to `~/.local/share/QuDeS` and gets an entry in your application menu and a `qudes` command. Run
`./install.sh --check-only` to check the requirements first. Running `install.sh` again repairs or upgrades an
installation.

### macOS

Open `QuDeS-<version>.dmg` and drag QuDeS into Applications. The app is not signed by Apple, so open it the first time
with right click > Open. It sets up its environments on the first start.

[docs/install-linux-macos.md](docs/install-linux-macos.md) covers Linux and macOS in detail, including Palace and what
does not work on a Mac. [packaging/README.md](packaging/README.md) covers all platforms, the log folders and the ports.

### From source

Clone the repository, then set up Python 3.13 with any one of uv, [conda] or [pip]. All three install the same package
versions: uv reads `uv.lock`, and conda and pip read `requirements/app.txt`, which is exported from it. You also need
[git](https://git-scm.com/) and [Node.js](https://nodejs.org/) 20.19+ or 22.12+ (conda installs both for you).

```bash
git clone https://github.com/LFL-Lab/QuDeS.git qudes
cd qudes
```

**With uv** (what the installers use):

```bash
uv sync
uv run python launcher/launcher.py --setup
```

**With conda** (or [mamba]):

```bash
conda env create -f environment.yml
conda activate qudes
pip install --no-deps --ignore-requires-python -r requirements/app.txt
python launcher/launcher.py --use-this-python --setup
```

**With pip** (from Python 3.13):

```bash
python3.13 -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install --no-deps --ignore-requires-python -r requirements/app.txt
python launcher/launcher.py --setup
```

`requirements/app.txt` lists every package at its locked version, so pip installs it as it is (`--no-deps`), as uv
does; uv's lock also settles two version ranges that pip would refuse on its own (one package asks for a newer
[PySide6], and [pyEPR] still declares Python below 3.13 although the app runs it on 3.13). Run pip from the repository
root: the file points at the bundled [NumPy] wheels by their path in the repository.

The first start with `--setup` installs the web app with [npm] (`npm ci`). The optional tools (gdswell and gdsfactory,
[Meshwell] and [Gmsh], Julia with DeviceLayout.jl and JosephsonCircuits.jl, and Claude Code) live in their own environments under
`tools/`. The app offers each one where it is first needed, and `python launcher/layout_setup.py` sets them all up at
once. Later starts can leave `--setup` out. The launcher then opens the app in your browser, restarts the backend when a backend file changes, and
lets [Vite] reload the web app. To run the two servers yourself instead:

```bash
python backend/run.py                # API on http://localhost:8767 (with uv: uv run python backend/run.py)
cd frontend && npm run dev           # app on http://localhost:5174
```

After a pull that changed `uv.lock`, run `uv sync` again, or with conda or pip run the `pip install` line again.

## First steps

1. Open **Tutorials** in the sidebar and start **Getting started**. Each tutorial can guide you on the real screen.
2. On **Simulate**, click **Open practice design**. It loads a small chip with one qubit and a short feedline, so you
   can try ports, junctions and the mesh right away.
3. On **Design**, add a qubit and a launchpad from the library, join their pins with a route and click
   **Send to Simulate**.
4. Generate the mesh on the **Mesh** subtab, or build an Ansys model if AEDT is installed.

The tutorial catalog is in [docs/tutorials.md](docs/tutorials.md).

## Design rule checks

The app ships the design rules of [QPDK], the open superconducting
process design kit of gdsfactory, as a built-in rule set, so **Run DRC** works out of the box on the Design and GDS 4 Fab
pages. The rules come from QPDK's published design rules and keep QPDK's MIT license. They are a plain, readable JSON
file (`backend/drc_decks/qpdk.json`), so they are also a worked example of how to write a deck of your own.

Your own foundry's rules are a deck you add yourself. The rule language is described in
[docs/drc/rule-language.md](docs/drc/rule-language.md), with a template in
[docs/drc/template-deck.json](docs/drc/template-deck.json). A DRC service can keep such a deck readable only by its
own system account, so the rule values are never shown in the app: see
[docs/install-linux-macos.md](docs/install-linux-macos.md#setting-up-the-drc-service) and
[docs/drc-signing.md](docs/drc-signing.md).

## Optional tools

| Tool | What it adds | How to get it |
|---|---|---|
| [Ansys AEDT] ([HFSS], [Q3D], [Maxwell]) | Building, solving and exporting Ansys projects, and reading their results with [PyAEDT] | A licensed installation on Windows or Linux; the app finds it by itself |
| [Palace] | Open-source finite-element solves (driven, eigenmode, electrostatic, mode analysis) here or on a cluster | See [docs/install-linux-macos.md](docs/install-linux-macos.md#palace-on-your-own-computer) |
| A [Slurm] cluster | Running large Ansys or Palace jobs from the HPC page | Your cluster account; settings in `config/site.json`. See [docs/hpc-login.md](docs/hpc-login.md) for host keys, SSH agents and jump hosts |
| [Claude Code] | The sidebar assistant | Node.js 22 or newer and your own Claude account; the app installs the CLI in its own folder |

## Configuration

Settings that belong to a site or a person (cluster host and storage, where reports are filed) are kept out of the
code. They are read from the first of `$ANSYS_SIM_SITE_CONFIG`, `config/site.json` (git-ignored),
`user_data/settings/site.json` and `config/site.example.json`. Copy [config/site.example.json](config/site.example.json)
and fill it in; its `_comment` field explains every key.

## Bug reports and feature requests

**Report Bug** and **Request Feature** in the sidebar ask for a description and any files needed to reproduce the
problem. Every report is first saved on your computer (`user_data/settings/reports`), with credentials found in the
text and in copied text files replaced by `[REDACTED]`. Nothing is sent until you name a GitHub repository for reports
with `{"reports": {"repo": "owner/name"}}` in `config/site.json` and press **Send to GitHub** in the report's review,
which shows the exact Issue text, the repository and every file that would be uploaded. Files are uploaded only to a
private repository, as assets of its `user-reports` release: the Issues' repository, or a separate private one named
by `"attachments_repo"`. For a public Issues repository without one, the Issue carries the text alone and the files
stay on your computer.

Each computer needs a fine-grained GitHub token for that repository (Issues and Contents, read and write). Save it in
the app's credential store, which is encrypted for your Windows user (an owner-only file on Linux and macOS):

```bash
uv run python -m backend.services.reports set-token
```

`forget-token` removes it, and `QUDES_REPORT_TOKEN` overrides it. A logged-in `gh` CLI is used only when site.json opts
in with `"use_gh": true`, because its login reaches every repository of the account.

To download a report's files on another computer:

```bash
uv run python -m backend.services.reports fetch <report-id>
```

You can also open an Issue on this repository directly.

## Documentation

| Where | What |
|---|---|
| Tutorials page in the app, [docs/tutorials.md](docs/tutorials.md) | 280 guided tutorials, by page and level |
| Knowledge page in the app | The solvers and models behind each feature |
| [docs/developer/](docs/developer/) | Developer guide ([Sphinx]): architecture, conventions, API reference |
| [docs/install-linux-macos.md](docs/install-linux-macos.md) | Linux and macOS install, DRC service, Palace |
| [docs/drc/](docs/drc/) and [docs/foundry/](docs/foundry/) | The DRC rule language, the QPDK decks and foundry profiles |
| [docs/codespaces.md](docs/codespaces.md) | Running QuDeS in a Codespace |
| [TESTING.md](TESTING.md) | Every test layer and which tests cover which feature |
| [packaging/README.md](packaging/README.md) | Building and installing the packages |

## Development

```
backend/            FastAPI app: api/ (routes), services/ (the work), tests/ (unit, integration, aedt)
frontend/           React + Vite app: src/ (pages, components, tutorials, knowledge), e2e/ (Playwright)
launcher/           desktop launcher
packaging/          Windows setup (Inno Setup), Linux tarball, macOS app
custom_components/  your own components for the Design tab
tools/              environments for the design tools, mesh and schematic engines
docs/               tutorial catalog, developer guide, DRC and foundry docs, install notes
config/             site.example.json
```

See [TESTING.md](TESTING.md) for details on the [pytest], [Vitest] and [Playwright] tests, including the rules for
end-to-end tests.

```bash
uv run pytest -q -p no:cacheprovider      # backend: unit and API tests (Ansys is faked)
cd frontend && npm test                   # frontend: components and utilities
cd frontend && npm run test:e2e:isolated  # end to end, with its own backend and Vite
```

Tests with a real Ansys AEDT are marked `aedt` and skipped by default (`uv run pytest -m aedt`).

Versions follow `MAJOR.MINOR.PATCH`. `main` holds the released versions, each tagged `vX.Y.Z`. A release bumps the
version in `pyproject.toml`, `uv.lock`, `frontend/package.json` and `frontend/package-lock.json`, and the Windows setup
is built with [Inno Setup] through `packaging\windows\build_installer.ps1`.

## Contributing

Bug reports, feature requests and pull requests are welcome.

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to set up the [pre-commit] hooks and run the checks and tests.

- Open an Issue first for a larger change, so the approach can be agreed before you write it.
- Keep a pull request to one topic and add tests for what it changes. Run the backend and frontend tests before you
  open it.
- Follow the style of the code around you. The conventions (docstrings, naming, units in names) are in
  [docs/developer/conventions.rst](docs/developer/conventions.rst).
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), for example
  `fix(design): keep route lengths when a pin moves`.

## Authors

QuDeS is written and maintained by **Saikat Das**.

## Citation

If you use QuDeS in your work, please cite it. Citation metadata is available in [CITATION.cff](CITATION.cff).

```bibtex
@software{das_qudes_2026,
  author  = {Das, Saikat and Levenson-Falk, Eli and {Levenson-Falk Lab}},
  title   = {{QuDeS: Quantum Device Design \& Simulation}},
  year    = {2026},
  month   = {12},
  version = {1.0.0},
  doi     = {10.5281/zenodo.24845318},
  url     = {https://doi.org/10.5281/zenodo.24845318}
}
```

## Acknowledgments

QuDeS was built using Claude Opus 5.5.

It stands on many open-source projects, among them [Quantum Metal], [gdsfactory] and [QPDK], [gdswell], [DeviceLayout.jl],
[KLayout], [Gmsh] and [Meshwell], [Palace], [scikit-rf], [JosephsonCircuits.jl], [scqubits], [pyEPR], [SQuADDS] and [QCap].
Parts of other projects that are included in this repository, with their licenses, are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

QuDeS is licensed under the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Some parts keep their
original licenses; [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists them.

[Ansys AEDT]: https://www.ansys.com/products/electronics
[Claude Code]: https://code.claude.com/docs/en/overview
[conda]: https://docs.conda.io/
[DeviceLayout.jl]: https://github.com/aws-cqc/DeviceLayout.jl
[EGL]: https://www.khronos.org/egl/
[FastAPI]: https://fastapi.tiangolo.com/
[fontconfig]: https://wiki.freedesktop.org/Software/fontconfig/
[gdsfactory]: https://github.com/gdsfactory/gdsfactory
[gdswell]: https://github.com/HelgeGehring/gdswell
[GitHub Codespaces]: https://github.com/features/codespaces
[Gmsh]: https://gmsh.info/
[HFSS]: https://www.ansys.com/products/electronics/ansys-hfss
[IBM Plex]: https://github.com/IBM/plex
[Inno Setup]: https://jrsoftware.org/isinfo.php
[JosephsonCircuits.jl]: https://josephsoncircuits.org/stable/
[Julia]: https://github.com/JuliaLang/julia
[KLayout]: https://github.com/KLayout/klayout
[mamba]: https://mamba.readthedocs.io/
[Maxwell]: https://www.ansys.com/products/electronics/ansys-maxwell
[Meshwell]: https://github.com/simbilod/meshwell
[npm]: https://docs.npmjs.com/
[NumPy]: https://numpy.org/
[OpenGL]: https://www.khronos.org/opengl/
[Palace]: https://github.com/awslabs/palace
[pip]: https://pip.pypa.io/en/stable/
[Playwright]: https://playwright.dev/
[pre-commit]: https://pre-commit.com/
[PyAEDT]: https://aedt.docs.pyansys.com/
[pyEPR]: https://github.com/zlatko-minev/pyEPR
[PySide6]: https://pypi.org/project/PySide6/
[pytest]: https://docs.pytest.org/
[Python]: https://www.python.org/
[QCap]: https://lfl-lab.github.io/SQuADDS/qcap/
[Q3D]: https://www.ansys.com/products/electronics/ansys-q3d-extractor
[QPDK]: https://github.com/gdsfactory/quantum-rf-pdk
[Quantum Metal]: https://github.com/qiskit-community/qiskit-metal
[React]: https://react.dev/
[scikit-rf]: https://scikit-rf.org/
[scqubits]: https://scqubits.readthedocs.io/en/latest/
[Slurm]: https://slurm.schedmd.com/
[Sphinx]: https://www.sphinx-doc.org/
[SQuADDS]: https://github.com/LFL-Lab/SQuADDS
[Vite]: https://vite.dev/
[Vitest]: https://vitest.dev/
[X11]: https://www.x.org/
[xkbcommon]: https://xkbcommon.org/
