---
id: palace-running
title: Running Palace - here, on the HPC, on GPUs
section: palace
order: 8
summary: Where a Palace run can go and what each place needs - the bundle, Run here (natively, or through WSL on Windows), Slurm jobs on the HPC page, GPU builds - and how the results come back.
module: /hpc
code: backend/services/palace/bundle.py, backend/services/palace/local_run.py, backend/services/palace/local.py, backend/services/palace/jobs.py, backend/services/palace/slurm.py
status: Shared by every type
---

## Input

- A Palace type set up on the Simulate page (and a mesh on the Mesh page, optional).
- For **Run here**: Palace installed on this computer (site.json `palace_local`: on Windows a Linux build inside WSL, on Linux and macOS a native build),
  and its MPI process count.
- For the **HPC**: a host on the HPC page, resources (nodes, tasks, CPUs per task, memory, time, GPUs), setup lines
  (module loads, a Python environment with meshwell and gmsh), optionally a custom Palace command (e.g. an Apptainer
  image), CPU or GPU.

## What is done

### 1. The bundle

Every run starts from one folder, `<project>_palace/`, rewritten on every call so it always matches the design and
settings:

| File | What |
|---|---|
| `design.gds` | the geometry (same writer as the Ansys build) |
| `manifest.json` | the mesh spec and the solver settings |
| `mesh.msh`, `mesh_tags.json` | the Mesh page's mesh, while it matches |
| `qudes_palace_run.py` | the runner: mesh if needed, `palace.json`, Palace, `results.json` |
| `qudes_palace_config.py`, `qudes_palace_rf.py`, `qudes_palace_fields.py` | configuration, ports and RF results, field views |
| `qudes_mesh.py`, `qudes_mesh_export.py` | the mesher, for a job that meshes itself, and the mesh view writer |

The same scripts run everywhere, so a result looks the same wherever Palace ran.

### 2. Run here

The bundle's runner is run on this computer with the mesh environment's Python (gmsh, Meshwell, numpy). On Windows
Palace starts inside WSL in the bundle folder's `/mnt/<drive>` path. On Linux and macOS it is a native build, started
directly through `bash -lc` (so the login shell's PATH and module setup apply) from the path in site.json
`palace_local.palace`. Either way `$SLURM_NTASKS` gives it the MPI process count. One job at a time; Stop ends the
runner together with mpirun and every Palace rank. The answer lands in `<bundle>/results`, as an HPC download would.
Good for 2D runs, small 3D models and checks; the local build is CPU only.

A native Linux or macOS install is the same CPU build the WSL one is: build Palace with its CMake superbuild (or install
it with Spack, `spack install palace`) into a folder of your choice. The app runs `palace` from the PATH; if yours is
elsewhere, set `palace_local.palace` to its path, and `np` to the number of MPI processes. `wsl_distro` is ignored off Windows.

### 3. On the HPC

The HPC page uploads the bundle, writes a Slurm script (the resources, the setup lines, then the runner), submits it and watches its state. The runner starts Palace as `palace -np $SLURM_NTASKS palace.json` (Palace's own
launcher calls MPI). Palace parallelizes over MPI tasks: **tasks** set the speed; CPUs per task only speed up the meshing on the cluster; memory must hold the mesh and the solver for every task
on a node. When the job completes, the small result files come back (results, Touchstone, CSVs,
the mesh and field views) - the big field data stays on the cluster.

### 4. GPUs

A GPU build of Palace (CUDA or HIP), GPUs in the resources, **one MPI task per GPU** (tasks = GPU count), device GPU.
The build must match the nodes' CPU architecture (x86_64 or ARM, e.g. an ARM GPU node). The app's configuration is device
neutral.

## Output

`<bundle>/results/`: `results.json`, `postpro/*.csv`, the Touchstone file, `view/mesh.npz`,
`view/fields.npz` - opened on Results page > Palace (Summary, Mesh, Fields).

## Tips

- Change the design or the mesh settings and the Mesh page's mesh no longer matches: the bundle then meshes on the
  cluster (or re-mesh first to see it).
- Memory scales with DOFs: order 2 tetrahedra give about 6 DOFs per element for edge elements; budget per task, not
  per job.
- A local run and an HPC run of the same bundle should agree to the solver tolerance; if they do not, compare the
  meshes first.

## References

- Palace documentation: [installation and running](https://awslabs.github.io/palace/stable/) and the
  [configuration reference](https://awslabs.github.io/palace/stable/config/reference/) (Solver.Device).
