"""Palace (AWS) simulations on the HPC and on this computer.

Palace takes a mesh file as its input. That mesh is the initial mesh made on the Mesh page (``services/mesh/``), which
is independent of Palace. The webapp writes a self-contained *bundle* (see ``bundle.py``) and uploads it. The bundle
holds the GDS, the manifest (the mesh spec plus the solver settings), the runner, the Palace config generator, the
mesher, and the Mesh page's mesh while it still matches. A Slurm job on the cluster then does::

    mesh.msh (made on the Mesh page, or meshed there from the same spec) --(config.py)--> palace.json --> palace

Modules
-------
manifest.py
    Design and settings to ``manifest.json`` (the mesh spec, the solver and the junctions).
config.py
    Manifest and mesh tags to a Palace config. Pure, and also shipped in the bundle.
runner.py
    Runs on the HPC. Takes or makes the mesh, writes the config and runs Palace. Shipped in the bundle.
slurm.py
    The Slurm script.
bundle.py
    Writes the bundle folder.
jobs.py
    Upload, sbatch and fetch, on the HPC session of ``services/hpc.py``.
rf.py
    Driven and eigenmode runs: face groups, ports, junctions and the results file. Runs on the HPC. Shipped in the
    bundle.
fields.py
    Palace's field output to one compact file for the Results page. Shipped in the bundle.
results_view.py
    What the Results page shows of a finished run: its answer, its mesh and its saved fields.
local.py
    Palace on this computer (inside WSL on Windows), for small solves.
local_run.py
    A bundle's runner run on this computer instead of in a Slurm job.
"""
