/**
 * Checks of a job's Slurm resource settings, made on the page before a script is written.
 *
 * The backend checks the basic rules again (check_resources in services/hpc.py). Each check returns a list of messages
 * for the user; an empty list means the settings are fine.
 */

const MEM_RE = /^\d+[KMGT]?$/i
const TIME_RE = /^(\d+-)?\d+(:\d{1,2}){0,2}$/
// A GPU count, optionally with its type, as Slurm's --gpus=[type:]count takes it: 2, a100:2.
const GPU_RE = /^([A-Za-z0-9_.-]+:)?[1-9]\d*$/

// Settings that must be whole numbers above 0, with their labels on the page.
const COUNT_LABELS = { nodes: 'Nodes', ntasks: 'Tasks', ntasks_per_node: 'Tasks per node', cpus: 'CPUs per task' }
const GPU_LABELS = [['gpus', 'GPUs'], ['gpus_per_node', 'GPUs per node']]
const CORE_SETTINGS = ['cpus', 'ntasks', 'ntasks_per_node']

/**
 * Returns a setting as trimmed text. parallelism.js reads the settings the same way.
 *
 * @param {*} v The setting.
 * @returns {string} The text, or '' when unset.
 */
export const str = (v) => (v == null ? '' : String(v).trim())

/**
 * Returns a setting as a whole number.
 *
 * @param {*} v The setting.
 * @returns {number|null} The number, or null when the setting is not a whole number.
 */
export const count = (v) => (/^\d+$/.test(str(v)) ? Number(str(v)) : null)

function toGigabytes(amount, unit) {
  switch (unit) {
    case 'K':
      return amount / 1024 ** 2
    case 'M':
    case '':
      return amount / 1024
    case 'G':
      return amount
    case 'T':
      return amount * 1024
    default:
      return undefined
  }
}

/**
 * Converts a Slurm memory value to GB.
 *
 * @param {*} v A Slurm memory value such as "32G". A bare number is in MB ("4096").
 * @returns {number|null} The memory in GB, or null when `v` is not a Slurm memory value.
 */
export function memGB(v) {
  const match = str(v).match(/^(\d+)([KMGT]?)$/i)
  if (!match) return null
  return toGigabytes(Number(match[1]), match[2].toUpperCase())
}

/** Index of the first column whose header matches `pattern`, or -1. */
function columnIndex(table, pattern) {
  return table.columns.findIndex((column) => pattern.test(column))
}

/**
 * Finds the biggest node of a partition in the site's node table.
 *
 * The node table is the one with CPUs/node and Memory/node columns.
 *
 * @param {object} resources The site's resource tables.
 * @param {string} partition The partition name.
 * @returns {{cpus: number|null, memGB: number|null}|null} The node's limits, or null when the table does not list it.
 */
export function partitionLimits(resources, partition) {
  if (!partition) return null
  for (const table of resources?.tables || []) {
    if (table.partitions || table.partition_column == null) continue
    const cpuColumn = columnIndex(table, /cpus\s*\/\s*node/i)
    const memColumn = columnIndex(table, /mem(ory)?\s*\/\s*node/i)
    if (cpuColumn < 0 && memColumn < 0) continue
    let cpus = 0
    let mem = 0
    for (const row of table.rows) {
      const partitions = String(row[table.partition_column]).split(',').map((name) => name.trim())
      if (!partitions.includes(partition)) continue
      if (cpuColumn >= 0) cpus = Math.max(cpus, Number(row[cpuColumn]) || 0)
      // Memory cells read like "256 GB".
      if (memColumn >= 0) mem = Math.max(mem, parseFloat(String(row[memColumn])) || 0)
    }
    if (cpus || mem) return { cpus: cpus || null, memGB: mem || null }
  }
  return null
}

/** Problems with the form of each setting and with how they combine. */
function settingProblems(slurm) {
  const problems = []
  for (const [key, label] of Object.entries(COUNT_LABELS)) {
    if (str(slurm[key]) && !(count(slurm[key]) > 0)) problems.push(`${label} must be a whole number above 0.`)
  }
  for (const [key, label] of GPU_LABELS) {
    if (str(slurm[key]) && !GPU_RE.test(str(slurm[key]))) {
      problems.push(`${label} must be a count above 0, optionally with its type (2, a100:2).`)
    }
  }
  if (!CORE_SETTINGS.some((key) => str(slurm[key]))) {
    problems.push('Say how many cores the job needs: CPUs per task (and/or tasks, tasks per node).')
  }
  const mem = str(slurm.mem)
  const memCpu = str(slurm.mem_per_cpu)
  if (!mem && !memCpu) problems.push('Say how much memory the job needs: memory per node or memory per CPU.')
  if (mem && memCpu) problems.push('Set memory per node or memory per CPU, not both.')
  if (mem && !MEM_RE.test(mem)) problems.push('Memory per node must look like 32G (a whole number, optional K/M/G/T).')
  if (memCpu && !MEM_RE.test(memCpu)) problems.push('Memory per CPU must look like 4G (a whole number, optional K/M/G/T).')
  if (str(slurm.time) && !TIME_RE.test(str(slurm.time))) problems.push('Time limit must look like 04:00:00 or 1-00:00:00.')

  const nodes = count(slurm.nodes)
  const tasks = count(slurm.ntasks)
  const tasksPerNode = count(slurm.ntasks_per_node)
  if (nodes && tasks && tasksPerNode && tasks > nodes * tasksPerNode) {
    problems.push(`${tasks} tasks do not fit on ${nodes} node(s) × ${tasksPerNode} per node.`)
  }
  if (nodes && tasks && tasks < nodes) problems.push(`${tasks} task(s) cannot spread over ${nodes} nodes.`)
  return problems
}

/** Problems with the settings against the partition's biggest node. */
function nodeLimitProblems(slurm, limits, partition) {
  const problems = []
  const nodes = count(slurm.nodes)
  const tasks = count(slurm.ntasks)
  let tasksHere = count(slurm.ntasks_per_node)
  if (!tasksHere) tasksHere = tasks ? Math.ceil(tasks / (nodes || 1)) : 1
  const cores = tasksHere * (count(slurm.cpus) || 1)
  if (limits.cpus && cores > limits.cpus) {
    problems.push(`${cores} CPUs per node is more than the biggest ${partition} node has (${limits.cpus}).`)
  }
  const mem = str(slurm.mem)
  const memCpu = str(slurm.mem_per_cpu)
  let perNode = null
  if (mem) perNode = memGB(mem)
  else if (memCpu) perNode = memGB(memCpu) * cores
  if (limits.memGB && perNode != null && perNode > limits.memGB) {
    problems.push(`${Math.round(perNode)} GB per node is more than the biggest ${partition} node has (${limits.memGB} GB).`)
  }
  return problems
}

/**
 * Checks a job's Slurm settings.
 *
 * The settings are checked against the partition's biggest node only when their form is right.
 *
 * @param {object} slurm The Slurm settings as typed (nodes, ntasks, ntasks_per_node, cpus, gpus, mem, time, ...).
 * @param {object} [context]
 * @param {object} [context.resources] The site's resource tables, for the node limits.
 * @param {string} [context.partition] The partition the job goes to.
 * @returns {string[]} Messages for the user; empty when the settings are fine.
 */
export function checkSlurm(slurm, { resources, partition } = {}) {
  const problems = settingProblems(slurm)
  if (problems.length) return problems
  const limits = partitionLimits(resources, partition)
  if (!limits) return []
  return nodeLimitProblems(slurm, limits, partition)
}
