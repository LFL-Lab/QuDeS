#!/usr/bin/env bash
# Builds numpy-1.26.4-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl against OpenBLAS (scipy-openblas32), the Linux twin of
# the Windows wheel described in README.md. Run on any x86_64 Linux with micromamba (or conda/mamba) on the PATH:
#
#     bash packaging/wheels/build-numpy-linux.sh [work folder, default /tmp/numpy-wheel]
#
# The compilers come from conda-forge with the glibc 2.28 sysroot, so the wheel runs on every distribution with glibc
# 2.28 or newer (RHEL 8, Debian 10, Ubuntu 20.04 and later), whatever glibc the build machine has. auditwheel copies
# the OpenBLAS library into numpy.libs, so the wheel needs nothing else installed.
set -euo pipefail
WORK="${1:-/tmp/numpy-wheel}"  # its path is compiled into the wheel: keep it free of user names
OUT="$(cd "$(dirname "$0")" && pwd)"
SDIST_SHA=2a02aba9ed12e4ac4eb3ea9421c420301a0c6460d9830d74a9df87efa4912010
MAMBA="$(command -v micromamba || command -v mamba || command -v conda)"
mkdir -p "$WORK"
cd "$WORK"

if [ ! -x tc/bin/python ]; then
  "$MAMBA" create -y -p "$WORK/tc" -c conda-forge --override-channels \
    python=3.13 gcc_linux-64 gxx_linux-64 'sysroot_linux-64=2.28' pkg-config patchelf
fi
run() { "$MAMBA" run -p "$WORK/tc" "$@"; }
run python -m pip install --no-cache-dir 'Cython>=0.29.34,<3.1' 'meson-python>=0.15,<0.16' ninja scipy-openblas32 auditwheel

if [ ! -d numpy-1.26.4 ]; then
  run python -m pip download --no-cache-dir --no-binary :all: --no-deps 'numpy==1.26.4' -d sdist
  echo "$SDIST_SHA  sdist/numpy-1.26.4.tar.gz" | sha256sum -c -
  tar xzf sdist/numpy-1.26.4.tar.gz
fi
mkdir -p pc
run python -c "import scipy_openblas32 as s; open('pc/scipy-openblas.pc', 'w').write(s.get_pkg_config().replace('Name: openblas', 'Name: scipy-openblas'))"
# numpy's meson.build installs this file when it builds with scipy-openblas; the library is bundled, so it imports nothing
echo "# OpenBLAS is bundled into the wheel by auditwheel (numpy.libs): nothing to import here." > numpy-1.26.4/numpy/_distributor_init_local.py

rm -rf dist wheelhouse
(cd numpy-1.26.4 && PKG_CONFIG_PATH="$WORK/pc" run python -m pip wheel . --no-build-isolation --no-deps --no-cache-dir -w ../dist \
  -Csetup-args=-Dblas=openblas -Csetup-args=-Dlapack=openblas -Csetup-args=-Dallow-noblas=false)
LIB="$(run python -c 'import scipy_openblas32, os; print(os.path.dirname(scipy_openblas32.__file__) + "/lib")')"
LD_LIBRARY_PATH="$LIB" run auditwheel repair --plat manylinux_2_28_x86_64 -w wheelhouse dist/numpy-1.26.4-cp313-cp313-linux_x86_64.whl
WHEEL="$(ls wheelhouse/numpy-1.26.4-cp313-cp313-*manylinux*_x86_64.whl)"

# check: a fresh venv imports it, reports scipy-openblas, and multiplies matrices at BLAS speed
rm -rf check && run python -m venv check
check/bin/python -m pip install --no-cache-dir --no-deps "$WHEEL"
check/bin/python - <<'EOF'
import time, numpy as np
cfg = np.show_config(mode='dicts')
blas = cfg['Build Dependencies']['blas']['name']
a = np.random.rand(1875, 1875)
t = time.perf_counter(); a @ a; dt = time.perf_counter() - t
print(f'numpy {np.__version__} blas={blas} 1875x1875 matmul {dt:.3f} s')
assert 'openblas' in blas, blas
assert dt < 2.0, 'no BLAS: the product is too slow'
EOF
cp "$WHEEL" "$OUT/"
sha256sum "$OUT/$(basename "$WHEEL")"
