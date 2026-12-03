# Prebuilt wheels

`pyproject.toml` (`[tool.uv.sources]`) points uv at these files instead of PyPI, so every install - the dev venv and
the installer's `uv sync` on users' computers - gets them. Each installer payload carries only the wheel of its own
platform (`packaging/build_payload.py`), since `uv sync --frozen` reads only the wheel it installs.

## numpy-1.26.4-cp313-cp313-win_amd64.whl

numpy stays below 2 (Quantum Metal requires `numpy<2`), and PyPI has no Python 3.13 wheel of 1.26.4: uv would compile
the sdist, and that build finds no BLAS and uses numpy's internal fallback - a large matrix product takes tens of seconds
instead of a fraction of a second, and `numpy.linalg` is as slow. This wheel is the same 1.26.4 sdist (PyPI, sha256 `2a02aba9...4912010`)
built against OpenBLAS 0.3.34 from `scipy-openblas32` (the OpenBLAS the numpy / SciPy projects ship), BLAS and LAPACK,
with the OpenBLAS DLL bundled in `numpy.libs` by delvewheel - nothing else to install.

sha256 of the wheel: `61f74c176376d2b18e8a95d88285962ea709f2cbe99ef630295440a35039f9ae`

To build it again (Windows, Visual Studio Build Tools 2022, Python 3.13), in an empty folder on a drive with room (keep
TEMP / TMP there too). The build folder and the Python install are compiled into the wheel, so use neutral folders with
no user name in them, such as `D:\build\numpy-win` and a Python installed with
`UV_PYTHON_INSTALL_DIR=D:\build\python uv python install 3.13`:

```bash
python -m venv venv
venv/Scripts/python -m pip install --no-cache-dir "Cython>=0.29.34,<3.1" "meson-python>=0.15,<0.16" ninja pkgconf scipy-openblas32 delvewheel
# the sdist from PyPI, unpacked to numpy-1.26.4/
mkdir pc
venv/Scripts/python -c "import scipy_openblas32 as s; open('pc/scipy-openblas.pc', 'w').write(s.get_pkg_config().replace('Name: openblas', 'Name: scipy-openblas'))"
# numpy's meson.build installs this file when it builds with scipy-openblas; the DLL is bundled, so it imports nothing
echo "# OpenBLAS is bundled into the wheel by delvewheel (numpy.libs): nothing to import here." > numpy-1.26.4/numpy/_distributor_init_local.py
cd numpy-1.26.4
PATH="../venv/Scripts:$PATH" PKG_CONFIG_PATH="$PWD/../pc" python -m pip wheel . --no-build-isolation --no-deps --no-cache-dir -w ../dist \
  -Csetup-args=--vsenv -Csetup-args=-Dblas=openblas -Csetup-args=-Dlapack=openblas -Csetup-args=-Dallow-noblas=false
cd ..
venv/Scripts/delvewheel repair --add-path venv/Lib/site-packages/scipy_openblas32/lib -w wheelhouse dist/numpy-1.26.4-cp313-cp313-win_amd64.whl
```

Check: `python -c "import numpy; numpy.show_config()"` lists `scipy-openblas` under blas.

Replacing numpy in a venv that running Python processes have loaded fails half-way on Windows (a loaded `.pyd` cannot
be deleted): stop the app, Simulate jobs and scripts that use the venv first.

## numpy-1.26.4-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl

The Linux x86_64 twin of the Windows wheel, for the same reason: the same 1.26.4 sdist built against OpenBLAS 0.3.34
from `scipy-openblas32` 0.3.34.481.3, with `libscipy_openblas` copied into `numpy.libs` by auditwheel 6.8.2. The
compilers are conda-forge's GCC with the glibc 2.28 sysroot, so the wheel runs on any distribution with glibc 2.28 or
newer (RHEL 8, Debian 10, Ubuntu 20.04 and later) whatever glibc the build machine has. `pyproject.toml` installs it on
`sys_platform == 'linux' and platform_machine == 'x86_64'`; Linux on ARM (aarch64) still builds the sdist, without
BLAS.

sha256 of the wheel: `47ddac625140b2478af0f76c77b01a986800203847f37cd4b3a9f87b2202aefb`

To build it again, on any x86_64 Linux (WSL works) with micromamba, mamba or conda on the PATH:

```bash
MAMBA_ROOT_PREFIX=/tmp/mamba-root bash packaging/wheels/build-numpy-linux.sh [work folder, default /tmp/numpy-wheel]
```

The script makes the compiler environment, checks the sdist's sha256, builds, repairs the wheel with auditwheel, then
installs it into a fresh venv and checks that `numpy.show_config()` reports `scipy-openblas` and that a large
matrix product is fast (well under a second, against tens of seconds without BLAS). It copies the wheel here.

## macOS (Apple silicon)

There is no macOS wheel here yet, so a Mac installs numpy 1.26.4 from its sdist. Two ways to get BLAS speed there:

1. Build the wheel on GitHub: copy `wheels-macos.yml.workflow` from this folder to `.github/workflows/wheels-macos.yml`
   (it is kept here because pushing a workflow file needs a token with the `workflow` scope), then run it (manual trigger only, "Run workflow" on
   the Actions tab). It builds `numpy-1.26.4-cp313-cp313-macosx_14_0_arm64.whl` against `scipy-openblas32` on an Apple
   silicon runner, bundles the library with delocate and uploads the wheel as an artifact. The wheel installs on macOS 14
   or newer only, so using it raises the app's minimum from macOS 11 to macOS 14. Put it in this folder, add
   a line to `[tool.uv.sources]` numpy in `pyproject.toml`:

   ```toml
   { path = "packaging/wheels/numpy-1.26.4-cp313-cp313-macosx_14_0_arm64.whl", marker = "sys_platform == 'darwin' and platform_machine == 'arm64' and python_version == '3.13'" },
   ```

   and run `uv lock`.
2. Or build numpy from its sdist against Apple's Accelerate (macOS 14 or newer), once, in the app's environment:

   ```bash
   uv pip install --python .venv/bin/python --reinstall --no-binary numpy "numpy==1.26.4" \
     -C setup-args=-Dblas=accelerate -C setup-args=-Dlapack=accelerate
   ```

   This needs the Xcode Command Line Tools. A later `uv sync` puts the sdist build back, so repeat it after updates.

Intel Macs are not supported: numba, llvmlite and cryptography have no Python 3.13 wheels for them, and
`[tool.uv] environments` leaves them out of the lock.
