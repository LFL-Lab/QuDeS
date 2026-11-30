---
name: qudes-hpc
description: Run QuDeS simulations on the clusters (several can be logged in at once) - check the logins and the queue, submit an AEDT project or a Palace bundle, run commands, move files, follow, cancel, re-run or fetch Slurm jobs. Use when the user mentions a cluster, HPC, Slurm, a job or the queue.
---

# The clusters

1. `hpc_status` first. It lists every cluster login (`logged_in`, and per host its state, user, site partitions,
   accounts and storage) and the host the HPC page runs on (`page_host`). Tell the user which clusters are logged in.
   A cluster that is needed but not logged in: ask the user to log in on the **HPC** page (never ask for or type a
   password).
2. Name the cluster with `host` (full name or a unique part) whenever more than one is logged in. Without it the
   read-only tools use the page's host; a submit, a command or a file transfer refuses to guess. A job's own actions
   (`hpc_job_log`, `hpc_fetch`, `hpc_rerun` and the rest) go to the job's own cluster by themselves.
3. Before submitting, `hpc_queue` for the partition on that cluster: free cores and the expected wait for the cores
   asked for. Suggest resources from the project size (memory of a local solve, `results_setup`'s profile) and say why.
4. `hpc_submit` with the local `.aedt` path and the `host`; `slurm` only for what differs (time, cpus, mem, partition,
   account). On the page's own cluster the page's remote folder and Slurm settings are used; on another cluster that
   cluster's site defaults and storage place (the reply lists them under `used_cluster_defaults`), or `remote_base`.
   The user is asked first: say what you submit, where, and with which resources.
5. Palace: `palace_bundle` writes the bundle from the Simulate design and settings, then `palace_submit` with the
   bundle folder and the `host` (`device` CPU or GPU). `palace_run_local` runs the same bundle on this computer.
6. Follow with `hpc_jobs` (every cluster, or `host` for one) and `hpc_job_log` (`lines` for more of the log). A
   timeout or out-of-memory job: `hpc_rerun` with more time or memory (asked first). A finished one: `hpc_fetch`
   brings the results next to the local project, then skill `qudes-results` (Palace: `palace_results`).
7. Anything else on a cluster: `hpc_run` runs one command that ends by itself on the login node (`squeue`, `sacct`,
   `sinfo`, `module avail`, `ls`, `du`, `tail`), `hpc_put` / `hpc_get` move files over SFTP. All three are asked
   first. Never start heavy work on a login node, never leave a polling loop running, and check a job by asking once.
8. `hpc_cancel` only for a job the user asked to cancel.
