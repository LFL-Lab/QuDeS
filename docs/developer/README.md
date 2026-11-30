# Developer documentation

This folder holds the Sphinx sources of the QuDeS developer guide: an overview of the processes, setup, the
architecture and main flows, testing, coding conventions, and an API reference generated from the backend's
docstrings. The output goes to `_build/html` (ignored by git), and `index.html` there is the start page.

## Build it

The guide is built with its own small environment, so the app's `pyproject.toml`, `uv.lock` and `.venv` stay as they
are. Run these from the repository root. The examples are for Windows; on Linux and macOS use `.docs-venv/bin/python`
and the app's `.venv/lib/python3.13/site-packages`.

1. If your system drive is small, check `uv cache dir` and point `UV_CACHE_DIR` at a folder on another drive first.

2. Make the docs environment once, on the same Python as the app (3.13), at the untracked path `.docs-venv`:

   ```powershell
   uv venv --python .venv\Scripts\python.exe .docs-venv
   uv pip install --python .docs-venv\Scripts\python.exe sphinx furo
   ```

   In a git worktree without its own `.venv`, use the main checkout's interpreter instead, for example
   `uv venv --python <main checkout>\.venv\Scripts\python.exe .docs-venv`.

3. Tell `conf.py` where the app's packages are, so autodoc can import the backend modules:

   ```powershell
   $env:QUDES_DOCS_SITE = '<main checkout>\.venv\Lib\site-packages'
   ```

   Several folders may be joined with `;` (`:` on Linux and macOS). When the variable is not set, `conf.py` uses the
   site-packages of a `.venv` in the repository root if there is one, which is the case in the main checkout.

4. Build:

   ```powershell
   .docs-venv\Scripts\python.exe -m sphinx -b html docs/developer docs/developer/_build/html
   ```

   Add `-w docs/developer/_build/warnings.txt` to keep the warnings in a file. A first build takes a few minutes,
   because autodoc imports all of the backend's modules (about 270) and autosummary writes a page for each.
   Later builds only redo what changed. Add `-E` to start from scratch, for example after modules were added or
   renamed.

When the guide is built, delete `.docs-venv` if you no longer need it. It is not part of the repository.

## How imports work

`conf.py` puts the repository root on `sys.path` so `import backend` finds this checkout, then appends the app's
site-packages (through `site.addsitedir`, which also reads its `.pth` files). The docs environment's Sphinx, docutils
and Jinja2 come first; numpy, SciPy, shapely, FastAPI, pydantic, KLayout, scikit-rf and the rest come from the app.

Some packages are never imported, because they are heavy, Windows-only, or live in another environment. They are
listed in `autodoc_mock_imports`: Qiskit Metal and Qt, pyaedt and ansys, torch, pywin32 and pywinpty, the layout
sidecar's gdsfactory, gdswell and qpdk, the mesh environment's gmsh, Meshwell and meshio, and the modules a Palace
bundle ships. If a new top-level import of such a package makes a module fail to import, add it to that list.

Without any app site-packages, `conf.py` mocks the app's packages too. The build still finishes, but routes, numba
kernels and other members made by decorators of mocked packages drop out of the reference, so prefer the real
environment.

Importing some backend modules creates folders (`backend/services/app_paths.py`). Before autodoc imports anything,
`conf.py` points `QUDES_DATA_DIR`, `ANSYS_SIM_STATE_DIR`, `QUDES_DRC_VAULT` and `QUDES_TEMP_DIR` at
`docs/developer/_build/.qudes_data`, and sets `QUDES_NO_WARM` and `QUDES_NO_NATIVE_DIALOGS`. A
build therefore never touches the app's `user_data`.

## Files

| Path | Contents |
|---|---|
| `conf.py` | Sphinx settings: extensions, mocks, import path, theme (furo, or alabaster when furo is missing). |
| `index.rst` | Start page and table of contents. |
| `overview.rst` | Processes, ports, LocalGuard and the tokens. |
| `getting-started.rst` | Setup, running the app, where data lives. |
| `architecture/` | Backend services, frontend layout and the main flows. |
| `testing.rst`, `conventions.rst` | How to test and how the code is written. |
| `api/index.rst` | The generated backend reference (autosummary writes `api/generated/`, ignored by git). |
| `api/frontend.rst` | Hand-written list of the main frontend modules. JSDoc in the source is the reference. |
| `_templates/autosummary/module.rst` | The module page template: all members (with or without docstrings), then tables of classes and functions, then submodules. |

Write in short, plain sentences in American English, without em dashes.
