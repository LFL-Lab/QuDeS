/**
 * How a job's Slurm resources become AEDT parallelism, so the page can say what will and will not run at once.
 *
 * AEDT starts one engine per task of the machine list (host:tasks:cores, from the Slurm allocation; see
 * MACHINES_SNIPPET in services/hpc.py). With -distributed "includeTypes=Variations,Frequencies" the engines split the
 * work, each taking whole frequency points and Optimetrics variations. The CPUs of a task only speed up that engine's
 * own solve (the matrix factorization), which gains less and less as cores are added. So "1 task x 64 CPUs" solves one
 * frequency at a time on 64 cores, while "8 tasks x 8 CPUs" solves eight frequencies at once.
 *
 * How many independent frequency points each sweep type has to hand out:
 *
 * - Discrete: every point is independent, so the speed-up goes up to the number of tasks.
 * - Interpolating: points are chosen in rounds from the previous ones, so only the points of one round run at once.
 * - Fast: one matrix solve at a single frequency, then a fast expansion, so it is not distributed by frequency.
 */

import { count, memGB, str } from './checkSlurm.js'

// A rule of thumb, not a measured limit: a single task with at least this many cores most likely wanted several tasks.
const MANY_CORES = 16

const plural = (n) => (n === 1 ? '' : 's')

/**
 * Works out the task layout of the settings, the way the job script computes it.
 *
 * @param {object} slurm The Slurm settings.
 * @returns {{nodes: number, tasks: number, tasksPerNode: number, cpusPerTask: number, cores: number}} `tasks` and
 *   `cores` are totals over all nodes.
 */
export function layout(slurm) {
  const nodes = count(slurm.nodes) || 1
  const totalTasks = count(slurm.ntasks)
  const tasksPerNode = count(slurm.ntasks_per_node)
  const tasks = tasksPerNode ? tasksPerNode * nodes : totalTasks || 1
  const cpusPerTask = count(slurm.cpus) || 1
  return { nodes, tasks, tasksPerNode: Math.max(1, Math.ceil(tasks / nodes)), cpusPerTask, cores: tasks * cpusPerTask }
}

/**
 * Says in one line what runs at once, and warns when many cores sit on a single task.
 *
 * @param {object} slurm The Slurm settings.
 * @returns {{warn: boolean, text: string}}
 */
export function parallelHint(slurm) {
  const { tasks, cpusPerTask, cores } = layout(slurm)
  const base = `${tasks} task${plural(tasks)} × ${cpusPerTask} CPU${plural(cpusPerTask)} = ${cores} core${plural(cores)}.`
  if (tasks === 1 && cores >= MANY_CORES) {
    return {
      warn: true,
      text: `${base} AEDT solves one frequency point at a time on that single task, so the extra cores only speed up each solve. ` +
        'To solve frequency points (and variations) at the same time, split the cores over several tasks - but every task ' +
        'rebuilds the mesh and matrices in its own memory, which for a big solve can be very large, so check the ' +
        'memory first.',
    }
  }
  return {
    warn: false,
    text: `${base} Frequency points and variations are spread over the ${tasks} task${plural(tasks)} (one at a time per task); ` +
      'the CPUs of a task speed up its own solve. Every task holds its own copy of the matrices, so memory per node must cover the tasks on a node.',
  }
}

/**
 * Says what a sweep type lets AEDT run at once, for the sweep panels.
 *
 * @param {string} type 'Discrete', 'Interpolating' or 'Fast'.
 * @returns {string}
 */
export function sweepParallelism(type) {
  if (type === 'Discrete') return 'Every frequency point is independent, so it speeds up with the number of tasks (up to one task per point).'
  if (type === 'Fast') return 'A Fast sweep is one solve at a single frequency followed by a fast expansion, so it is not split over tasks by frequency.'
  return 'An Interpolating sweep picks its points in rounds from the previous ones, so only the points of one round run at the same time: more tasks help less than for a Discrete sweep, which has no such dependence.'
}

/**
 * Returns the memory per node the job asks for, from --mem or from --mem-per-cpu times the cores of a node.
 *
 * @param {object} slurm The Slurm settings.
 * @returns {number|null} The memory (GB), or null when unknown.
 */
export function memPerNodeGB(slurm) {
  const { tasksPerNode, cpusPerTask } = layout(slurm)
  if (str(slurm.mem)) return memGB(slurm.mem)
  if (!str(slurm.mem_per_cpu)) return null
  const perCpu = memGB(slurm.mem_per_cpu)
  if (perCpu == null) return null
  return perCpu * tasksPerNode * cpusPerTask
}

/**
 * Checks whether a node's AEDT processes fit in the memory the job asks for.
 *
 * @param {object} slurm The Slurm settings.
 * @param {number} perTaskGB The memory one AEDT process needs (GB).
 * @returns {string|null} A message when they do not fit, or null when they fit or the memory is unknown.
 */
export function memoryProblem(slurm, perTaskGB) {
  const have = memPerNodeGB(slurm)
  const { tasksPerNode } = layout(slurm)
  if (!perTaskGB || have == null) return null
  const need = tasksPerNode * perTaskGB
  if (need <= have) return null
  return `${tasksPerNode} task${plural(tasksPerNode)} per node × ${Math.round(perTaskGB)} GB = ${Math.round(need)} GB is more than the ` +
    `${Math.round(have)} GB per node this job asks for: use fewer tasks per node (more nodes), or more memory.`
}
