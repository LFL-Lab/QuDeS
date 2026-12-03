# Third-party notices

QuDeS is licensed under the Apache License, Version 2.0 (see `LICENSE` and `NOTICE`). The parts listed here are the work
of others. Each keeps the license of its original authors, and that license applies to it.

The notices fall into two groups. The first part lists what is stored in this repository or built into the web app.
The second part lists what the setup or the app downloads onto your computer from the original sources; none of that
is part of QuDeS or stored in this repository, and each package is used under its own license.

## Part 1: in this repository and in the built web app

### Tutorial search model

`frontend/public/tutorials/search-model/` (`embeddings.bin`, `vocab.txt`, `meta.json`) is derived from the static
embedding model potion-base-8M by Minish (https://huggingface.co/minishlab/potion-base-8M):
`frontend/scripts/build-search-model.mjs` quantizes its embeddings and keeps its vocabulary. The model card gives the
license as MIT. It names no copyright holder and has no license text, so the standard MIT text is repeated below without
a copyright line. The card asks to cite the Model2Vec repository (Stephan Tulkens and Thomas van Dongen, Model2Vec: Fast
State-of-the-Art Static Embeddings, 2024, doi 10.5281/zenodo.17270888).

The card says the model is a distilled version of the BAAI/bge-base-en-v1.5 sentence transformer, whose card states the
MIT License (FlagEmbedding is licensed under the MIT License).

The vocabulary in `vocab.txt` is the WordPiece vocabulary of BERT base uncased (Google,
https://huggingface.co/google-bert/bert-base-uncased, the tokenizer bge-base-en-v1.5 uses) with its 994 `[unused...]`
placeholder entries removed: the remaining 29,528 entries are the same, in the same order. BERT is licensed under the
Apache License, Version 2.0 (https://github.com/google-research/bert), whose text is in `LICENSES/Apache-2.0.txt`.

MIT License. Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT
OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

### numpy wheels

`packaging/wheels/numpy-1.26.4-*.whl` are builds of numpy 1.26.4 (BSD 3-Clause License, Copyright (c) 2005-2023, NumPy
Developers; its license text is inside each wheel) linked against OpenBLAS from scipy-openblas (BSD 3-Clause License),
which each wheel bundles in `numpy.libs`. `packaging/wheels/README.md` says how they were built.

The bundled OpenBLAS library contains LAPACK and traces of the GCC Fortran runtime (libgfortran; the Windows library
also carries MinGW strings and the Linux library a GCC compiler string). The OpenBLAS, LAPACK and libgfortran notices
below are the ones the SciPy project lists for the same scipy-openblas libraries, read from the dist-info
`LICENSE.txt` of the SciPy 1.17.1 wheel. The wheels' own dist-info holds only numpy's license text. No libquadmath was
found in either library.

OpenBLAS (https://github.com/OpenMathLib/OpenBLAS/), BSD-3-Clause:

```
Copyright (c) 2011-2014, The OpenBLAS Project
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   1. Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.

   2. Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in
      the documentation and/or other materials provided with the
      distribution.
   3. Neither the name of the OpenBLAS project nor the names of
      its contributors may be used to endorse or promote products
      derived from this software without specific prior written
      permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE
USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

LAPACK (bundled in OpenBLAS), BSD-3-Clause-Open-MPI:

```
Copyright (c) 1992-2013 The University of Tennessee and The University
                        of Tennessee Research Foundation.  All rights
                        reserved.
Copyright (c) 2000-2013 The University of California Berkeley. All
                        rights reserved.
Copyright (c) 2006-2013 The University of Colorado Denver.  All rights
                        reserved.

$COPYRIGHT$

Additional copyrights may follow

$HEADER$

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

- Redistributions of source code must retain the above copyright
  notice, this list of conditions and the following disclaimer.

- Redistributions in binary form must reproduce the above copyright
  notice, this list of conditions and the following disclaimer listed
  in this license in the documentation and/or other materials
  provided with the distribution.

- Neither the name of the copyright holders nor the names of its
  contributors may be used to endorse or promote products derived from
  this software without specific prior written permission.

The copyright holders provide no reassurances that the source code
provided does not infringe any patent, copyright, or any other
intellectual property rights of third parties.  The copyright holders
disclaim any liability to any recipient for claims brought against
recipient by any third party for infringement of that parties
intellectual property rights.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

GCC runtime library (libgfortran, statically linked), GPL-3.0-or-later with the GCC Runtime Library Exception, version
3.1. Copyright (C) 2002-2017 Free Software Foundation, Inc. Libgfortran is free software; you can redistribute it and/or
modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either
version 3 of the License, or (at your option) any later version, with the additional permissions of the GCC Runtime
Library Exception, version 3.1. The texts are at https://www.gnu.org/licenses/gpl-3.0.html and
https://www.gnu.org/licenses/gcc-exception-3.1.html, and the source is at
https://gcc.gnu.org/git/?p=gcc.git;a=tree;f=libgfortran.

### QPDK design rules and layer numbers

`backend/drc_decks/qpdk.json` (the built-in DRC rule set) and
`backend/builtin_foundries/qpdk.json` (the built-in foundry profile) take their rules and layer numbers from QPDK,
https://github.com/gdsfactory/quantum-rf-pdk, under the MIT License. The same notice is kept in
`backend/drc_decks/LICENSE-QPDK.txt` and `backend/builtin_foundries/LICENSE-QPDK.txt`.

The MIT License (MIT)

Copyright (c) 2024 gdsfactory

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of
the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

### DeviceLayout.jl example sizes

The default component sizes of the example transmon and readout resonator in
`backend/services/layout/engine_devicelayout.py` follow the ExamplePDK of DeviceLayout.jl
(https://github.com/aws-cqc/DeviceLayout.jl, version 1.19.0), which is under the MIT License, Copyright Amazon.com, Inc.
or its affiliates. All Rights Reserved. Its license file (read in the Julia package folder of that version) reads:

MIT License. Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction, including without
limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software,
and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above
copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

### Web app libraries

The built web app and the static demo bundle the production (non-development) packages of `frontend/package-lock.json`,
listed here with the version and the license the lock file records. The license texts ship inside each package in
`node_modules` after `npm ci`. The license file of every one of them was read there, except splaytree, which declares MIT
in its `package.json` and has no license file. KaTeX is MIT (Copyright (c) 2013-2020 Khan Academy and other
contributors). Its distribution also contains the KaTeX fonts (20 `.ttf` files in `katex/dist/fonts`, and the `.woff` and
`.woff2` versions of them). Every one of the `.ttf` files carries this notice in its font name table: "Copyright (c)
2009-2010, Design Science, Inc. (<www.mathjax.org>), Copyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>), with
Reserved Font Name" (the name of the font, for example KaTeX_AMS), and states that the font software is licensed under
the SIL Open Font License, Version 1.1 (http://scripts.sil.org/OFL, https://openfontlicense.org). The glyph-derived
SVG paths in `katex.js` have the same notice.

The app's text and number fonts are IBM Plex Sans (400, 500 and 600) and IBM Plex Mono (400 and 500), installed through the
`@fontsource` packages listed below and bundled with the app, so the built web app and the static demo load no font from
any server. Both are under the SIL Open Font License, Version 1.1 (http://scripts.sil.org/OFL, https://openfontlicense.org),
whose full text and copyright notice (Copyright 2019 IBM Corp. for Sans, Copyright 2017 IBM Corp. for Mono, all rights
reserved) ship in the `LICENSE` file of each package in `node_modules`.

- @fontsource/ibm-plex-mono 5.2.7, OFL-1.1 (IBM Plex Mono, Copyright 2017 IBM Corp.)
- @fontsource/ibm-plex-sans 5.2.8, OFL-1.1 (IBM Plex Sans, Copyright 2019 IBM Corp.)
- @xterm/addon-fit 0.11.0, MIT
- @xterm/addon-web-links 0.12.0, MIT
- @xterm/xterm 6.0.0, MIT
- commander 15.0.0, MIT
- cookie 1.1.1, MIT
- katex 0.19.0, MIT
- lucide-react 1.47.0, ISC
- polygon-clipping 0.15.7, MIT
- react 19.3.0, MIT
- react-dom 19.3.0, MIT
- react-router 7.18.4, MIT
- react-router-dom 7.18.4, MIT
- robust-predicates 3.0.3, Unlicense
- scheduler 0.28.0, MIT
- set-cookie-parser 2.7.2, MIT
- splaytree 3.2.3, MIT
- three 0.186.1, MIT

### Color scale of the heatmap

The diverging color scale of the heatmap (`frontend/src/components/Heatmap.jsx`, the blue, white and red stops around
zero) is the seven-class RdBu scheme of ColorBrewer. This product includes color specifications and designs developed
by Cynthia Brewer (http://colorbrewer.org/). The scheme is under the Apache-Style Software License for ColorBrewer
software and ColorBrewer Color Schemes, Copyright 2002 Cynthia Brewer, Mark Harrower, and The Pennsylvania State
University, Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0). The software
is distributed on an "AS IS" BASIS, without warranties or conditions of any kind, either express or implied.

### Resonator circle fit

The resonator circle fit (`backend/services/schematic/skrf/resfit.py`) is implemented from the method of S. Probst, F.
B. Song, P. A. Bushev, A. V. Ustinov and M. Weides, Rev. Sci. Instrum. 86, 024706 (2015), arXiv:1410.3365, with the
diameter correction of Khalil et al., J. Appl. Phys. 111, 054510 (2012). It was written from the papers; no code is
taken from the resonator_tools package of the paper's authors (LGPL-3.0), which QuDeS neither imports nor ships.

## Part 2: downloaded onto your computer, not part of QuDeS

### Coding assistants

The setup installs Anthropic's Claude Code (`tools/claude_code/package.json`) from npm into the app folder (the Windows
setup in `packaging/windows/setup-env.ps1` and `packaging/linux/install.sh` do it with `npm ci`). The Assistant tab can
also install Codex, Gemini CLI, Grok Build and GitHub Copilot CLI from npm (`tools/agents/<agent>/package-lock.json`)
when you pick one of them. None of them is part of QuDeS, and each is used under its vendor's terms.

Claude Code and GitHub Copilot CLI are proprietary software: their npm packages declare "SEE LICENSE IN" a license file
of the vendor (Anthropic's and GitHub's terms). Grok Build is a vendor product too: its npm metadata declares
Apache-2.0, but the metadata checked shows no license text, so treat it as used under xAI's terms (https://x.ai/legal). Codex
(`@openai/codex`) and Gemini CLI (`@google/gemini-cli`) declare Apache-2.0 in their packages, and the lock files record
their other dependencies as Apache-2.0, MIT or ISC. The `package.json` files in `tools/` declare Apache-2.0 for the
small wrapper projects of QuDeS only, not for the packages they install.

### Python packages

uv installs the Python packages from PyPI, from the git repositories named in `pyproject.toml` (Qiskit Metal, and the
`ansys-fixes` branch of a pyEPR fork, below), and on Linux the CPU build of PyTorch from the PyTorch CPU wheel index
(https://download.pytorch.org/whl/cpu). Several have
copyleft or other notable licenses. Licenses are as the installed package metadata states them; a package that was
not installed on the checking machine was read from the file of the same version in the uv cache.

- KLayout 0.30.12, GPL-3.0-or-later (main and layout environments).
- Gmsh (Python package) 4.15.2, GPL-2.0-or-later (main and mesh environments).
- Meshwell 2.5.1, GPL-3.0 (the mesh sidecar environment, `tools/mesh_env`). `backend/services/mesh/mesher.py` imports
  it and runs in that environment, so the GPL-3.0 applies to a mesher run.
- pylint 4.0.9, GPL-2.0-or-later, and its dependency astroid 4.0.4, LGPL-2.1-or-later.
- pygit2 1.20.1, GPL-2.0 with a linking exception (layout environment, through gdsfactory).
- PySide6 and its Essentials and Addons packages 6.9.3, and shiboken6 6.9.3, LGPL-3.0-only or GPL-2.0-only or
  GPL-3.0-only (the launcher window).
- paramiko 5.0.0, LGPL-2.1.
- casadi 3.8.1, LGPL-3.0-or-later (mesh environment).
- py7zr 1.1.3 and its helpers pybcj 1.0.8, pyppmd 1.3.1, inflate64 1.0.4 and multivolumefile 0.2.3, LGPL-2.1-or-later.
- colorcet 3.2.1, CC-BY-4.0 (color maps; credit: Peter Kovesi, the colorcet project).
- gdstk 1.0.1, Boost Software License 1.0 (BSL-1.0).
- SQuADDS 0.5.3, MIT.
- quantum-metal 0.8.1 (Qiskit Metal, https://github.com/qiskit-community/qiskit-metal, the revision pinned in
  `pyproject.toml`), Apache-2.0, Copyright 2017 IBM and its contributors.
- pyEPR-quantum 0.9.0, BSD-3-Clause, Copyright (c) 2015-present Zlatko Minev, Zaki Leghtas, Phil Reinhold. It is
  installed from the `ansys-fixes` branch of the fork https://github.com/abhishekchak52/pyEPR (the revision pinned in
  `pyproject.toml`); the license file of the installed fork is the BSD 3-clause text.
- cadquery 2.8.0, Apache-2.0, and cadquery-ocp 7.9.3.1.1, whose metadata declares Apache-2.0 for the Python wrapper
  (mesh environment). The wheel bundles the OpenCASCADE Technology libraries, which are LGPL 2.1 with the Open CASCADE
  exception 1.0, as for OCCT_jll below.
- nlopt 2.11.0 (mesh environment, through cadquery): its metadata declares MIT, and its license file states that the
  bundled routines are under the conjunction of their own terms, the most restrictive being LGPL 2.1 or later (the
  luksan code), with the rest under the MIT License (Copyright (c) 2007-2011 Massachusetts Institute of Technology).
- certifi 2026.7.22 (MPL-2.0) and tqdm 4.70.1 (MPL-2.0 AND MIT).

### Julia and its packages

The setup (`launcher/layout_setup.py`) downloads Julia 1.10.10 from julialang.org, checks its SHA-256 and unpacks it
into `tools/julia`. Julia is under the MIT License, Copyright (c) 2009-2023 Jeff Bezanson, Stefan Karpinski, Viral B.
Shah, and other contributors (read in its `LICENSE.md`, which points to a THIRDPARTY.md for the software inside it).
Julia then installs the packages pinned in `tools/layout_env/julia/Manifest.toml` and
`tools/schematic_env/julia/Manifest.toml` into `tools/julia-depot`. The ones QuDeS uses directly:

- DeviceLayout.jl 1.19.0, MIT, Copyright Amazon.com, Inc. or its affiliates (layout environment).
- JosephsonCircuits.jl, MIT, Copyright (c) 2022 Kevin O'Brien (schematic environment).
- JSON3.jl 1.14.3, MIT "Expat" License, Copyright (c) 2019: Jacob Quinn, Julia Computing (schematic environment; the
  license file was read in another release of the package).

Their dependencies include binary packages (JLLs) with other licenses. These license files were read in the downloaded
artifacts on a development machine, which were mostly other releases than the ones pinned, so check the file inside the
artifact you receive:

- Intel oneMKL (MKL_jll, installed through FFTW.jl in the schematic environment): the Intel Simplified Software License
  (Version October 2022), for software "provided in binary form only". This is a proprietary license that allows use
  and redistribution under its conditions. The MKL artifact pinned in the manifest (2025.2.0) was not on the machine,
  so its own file was not read. The Intel OpenMP runtime (IntelOpenMP_jll 2025.2.0, Windows artifact) is under the
  Intel End User License Agreement for Developer Tools (Version August 2024).
- FFTW (FFTW_jll 3.3.12, schematic environment), GNU General Public License version 2 (its copyright file also reads
  "or (at your option) any later version", Copyright (c) 2003, 2007-14 Matteo Frigo and the Massachusetts Institute of
  Technology). oneTBB (oneTBB_jll), Apache-2.0.
- Gmsh (gmsh_jll 4.15.2, layout environment), GPL version 2 or later with an exception that allows combining it with
  Netgen, METIS, OpenCASCADE and ParaView.
- OpenCASCADE (OCCT_jll 7.9.3), LGPL 2.1 with the Open CASCADE exception 1.0.
- MMG (MMG_jll 5.8.0), LGPL version 3 or later, Copyright (c) Bx INP/Inria/UBordeaux/UPMC.
- SCOTCH (SCOTCH_jll 7.0.11), CeCILL-C. METIS (METIS_jll 5.1.4), Apache-2.0.
- Cairo (Cairo_jll 1.18.8), LGPL 2.1 or MPL 1.1. FLTK (FLTK_jll 1.3.8), LGPL with the FLTK exceptions.
- HDF5 (HDF5_jll 2.1.2), the HDF Group's BSD-style license (Copyright 2006 by The HDF Group, and 1998-2006 by The Board of Trustees of the University of Illinois).

The remaining packages in the manifests were not checked one by one. Each carries its license in its own folder in
`tools/julia-depot`.

### Data and models, downloaded on demand

- The SQuADDS package (git revision pinned in `pyproject.toml`) is MIT, and the SQuADDS_DB dataset on Hugging Face
  (https://huggingface.co/datasets/SQuADDS/SQuADDS_DB) states the MIT license on its page. The Modules tab fetches it
  as `backend/services/squadds/store.py` does. Cite: S. A. Shanto et al., Quantum (2024), doi 10.22331/q-2024-09-09-1465.
- The QCap model weights (https://huggingface.co/SQuADDS/QCap, MIT) and the PlanarCapacitance dataset
  (https://huggingface.co/datasets/SQuADDS/SQuADDS_PlanarCapacitance, CC-BY-4.0), fetched by
  `backend/services/qcap/store.py`. The card of the dataset asks: "If you use these data or models, please cite our
  paper and SQuADDS", giving the QCap paper (Shanto, Das and Levenson-Falk, 2026, arXiv:2611.22057) and the SQuADDS
  paper above. It credits the dataset to its contributors, as listed on the card. Under CC-BY-4.0 you must give credit
  to the authors, link to the license (https://creativecommons.org/licenses/by/4.0/) and say if you changed anything.

### Tools you provide, or that the setup installs

- Palace (https://github.com/awslabs/palace) is Apache-2.0. QuDeS never ships it; you point the app at your own build.
- Ansys Electronics Desktop (AEDT) is commercial software under your own license. QuDeS never ships it and only drives
  an installation you already have.
- uv (https://github.com/astral-sh/uv) is under your choice of the Apache-2.0 or MIT license. Git is under the GNU GPL
  version 2 (the project's COPYING file). Node.js is under the MIT License (Copyright Node.js contributors) plus the
  licenses of the software it contains (see its LICENSE file). The setup offers to install them, from their
  own sources, when they are missing.
