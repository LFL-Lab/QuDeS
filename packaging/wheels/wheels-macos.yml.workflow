# Builds numpy 1.26.4 for Python 3.13 on Apple silicon against OpenBLAS (scipy-openblas32), the macOS twin of
# packaging/wheels/numpy-1.26.4-cp313-cp313-win_amd64.whl and the manylinux wheel (packaging/wheels/README.md). PyPI
# has no Python 3.13 wheel of numpy 1.26 and the sdist builds without BLAS. Run it by hand only (Actions tab, "Run
# workflow"); the wheel is uploaded as an artifact, to be put in packaging/wheels and named in pyproject.toml.
# MACOSX_DEPLOYMENT_TARGET below sets the oldest macOS the wheel installs on (14), which is higher than the app's own
# minimum (macOS 11, packaging/macos/make_app.py); using the wheel raises the app's minimum to macOS 14.
name: numpy wheel (macOS arm64)

on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  build:
    runs-on: macos-14  # Apple silicon
    env:
      SDIST_SHA256: 2a02aba9ed12e4ac4eb3ea9421c420301a0c6460d9830d74a9df87efa4912010
      MACOSX_DEPLOYMENT_TARGET: "14.0"
    steps:
      - uses: actions/setup-python@v5
        with:
          python-version: "3.13"
      - name: Build tools
        run: |
          python -m pip install --no-cache-dir "Cython>=0.29.34,<3.1" "meson-python>=0.15,<0.16" ninja pkgconf scipy-openblas32 delocate
      - name: The sdist (checked)
        run: |
          python -m pip download --no-cache-dir --no-binary :all: --no-deps "numpy==1.26.4" -d sdist
          echo "$SDIST_SHA256  sdist/numpy-1.26.4.tar.gz" | shasum -a 256 -c -
          tar xzf sdist/numpy-1.26.4.tar.gz
      - name: Build against scipy-openblas32
        run: |
          mkdir pc
          python -c "import scipy_openblas32 as s; open('pc/scipy-openblas.pc', 'w').write(s.get_pkg_config().replace('Name: openblas', 'Name: scipy-openblas'))"
          echo "# OpenBLAS is bundled into the wheel by delocate (numpy/.dylibs): nothing to import here." > numpy-1.26.4/numpy/_distributor_init_local.py
          cd numpy-1.26.4
          PKG_CONFIG_PATH="$GITHUB_WORKSPACE/pc" python -m pip wheel . --no-build-isolation --no-deps --no-cache-dir -w ../dist \
            -Csetup-args=-Dblas=openblas -Csetup-args=-Dlapack=openblas -Csetup-args=-Dallow-noblas=false
      - name: Bundle the library (delocate)
        run: |
          LIB="$(python -c 'import scipy_openblas32, os; print(os.path.dirname(scipy_openblas32.__file__) + "/lib")')"
          DYLD_LIBRARY_PATH="$LIB" delocate-wheel --require-archs arm64 -w wheelhouse -v dist/numpy-1.26.4-cp313-cp313-*.whl
          ls -l wheelhouse
      - name: Check it in a fresh venv
        run: |
          python -m venv check
          check/bin/python -m pip install --no-cache-dir --no-deps wheelhouse/numpy-1.26.4-*.whl
          check/bin/python - <<'EOF'
          import time, numpy as np
          blas = np.show_config(mode='dicts')['Build Dependencies']['blas']['name']
          a = np.random.rand(1875, 1875)
          t = time.perf_counter(); a @ a; dt = time.perf_counter() - t
          print(f'numpy {np.__version__} blas={blas} 1875x1875 matmul {dt:.3f} s')
          assert 'openblas' in blas, blas
          assert dt < 2.0, 'no BLAS: the product is too slow'
          EOF
          shasum -a 256 wheelhouse/*.whl
      - uses: actions/upload-artifact@v4
        with:
          name: numpy-1.26.4-cp313-macos-arm64
          path: wheelhouse/*.whl
