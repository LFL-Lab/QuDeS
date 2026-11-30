// Section: HPC cluster - the HPC page (/hpc): log in over SSH, set up and submit Slurm jobs for an Ansys (AEDT) project or
// a Palace bundle, watch the queue, jobs and logs, download the results and add new frequency sweeps.
//
// Split into parts (files starting with "_" are helpers, see tutorials/README.md):
//   _hpc-login.js    the page tour, log in / out, queue, cluster card, terminal
//   _hpc-submit.js   remote folder, sizing, script preview, settings problems, from Simulate, submit Ansys / Palace, auto download
//   _hpc-jobs.js     jobs table, logs, downloads, new sweep, re-run
//   _hpc-extras.js   custom job script, cancel a login, stop a download, little features
//   _hpc-e2e.js      the whole journey in one tutorial
//
// Automation: there is no cluster. The runner fakes /api/hpc/* and the terminal socket (e2e/pages-helpers.js mockHpc);
// the start states are the presets in e2e/tutorials/setups.hpc.js. Real-cluster caveats are stated in the texts.
import login from './_hpc-login.js'
import submit from './_hpc-submit.js'
import jobs from './_hpc-jobs.js'
import e2e from './_hpc-e2e.js'
import extras from './_hpc-extras.js'

export default {
  id: 'hpc',
  order: 10,
  title: 'HPC cluster',
  icon: 'Server',
  summary: 'Run simulations on the cluster: log in, submit Slurm jobs, watch the queue and logs, and download the results.',
  tutorials: [...login, ...submit, ...jobs, ...extras, ...e2e],
}
