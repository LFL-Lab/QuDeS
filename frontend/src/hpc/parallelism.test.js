import { describe, expect, it } from 'vitest'
import { layout, memoryProblem, memPerNodeGB, parallelHint, sweepParallelism } from './parallelism.js'

// What Slurm resources mean for AEDT: one engine per task; frequency points and variations are spread over the
// tasks (one frequency at a time per task); the CPUs of a task only speed up that task's own solve.
describe('layout', () => {
  it('counts tasks like the job script: tasks per node x nodes, else tasks, else 1', () => {
    expect(layout({ cpus: 64 })).toMatchObject({ tasks: 1, cpusPerTask: 64, cores: 64 })
    expect(layout({ ntasks: 8, cpus: 8 })).toMatchObject({ tasks: 8, cores: 64, tasksPerNode: 8 })
    expect(layout({ nodes: 2, ntasks_per_node: 4, cpus: 8 })).toMatchObject({ tasks: 8, cores: 64, tasksPerNode: 4 })
    expect(layout({ nodes: 2, ntasks: 8, cpus: 4 })).toMatchObject({ tasks: 8, tasksPerNode: 4, cores: 32 })
    expect(layout({})).toMatchObject({ tasks: 1, cpusPerTask: 1, cores: 1 })
    expect(layout({ ntasks: 'x', cpus: 'y' })).toMatchObject({ tasks: 1, cpusPerTask: 1 })
  })
})

describe('parallelHint', () => {
  it('warns about many cores in a single task: frequencies are solved one at a time', () => {
    const h = parallelHint({ cpus: 64, mem: '64G' })
    expect(h.warn).toBe(true)
    expect(h.text).toContain('1 task × 64 CPUs = 64 cores')
    expect(h.text).toContain('one frequency point at a time')
    expect(h.text).toContain('rebuilds the mesh and matrices in its own memory') // splitting is not free: memory first
  })

  it('does not warn for several tasks, or for a small single task', () => {
    const many = parallelHint({ ntasks: 8, cpus: 8 })
    expect(many.warn).toBe(false)
    expect(many.text).toContain('8 tasks × 8 CPUs = 64 cores')
    expect(many.text).toContain('own copy of the matrices')
    expect(parallelHint({ cpus: 8 }).warn).toBe(false)
    expect(parallelHint({ cpus: 1 }).text).toContain('1 task × 1 CPU = 1 core')
  })
})

describe('sweepParallelism', () => {
  it('says what each sweep type lets AEDT run at once', () => {
    expect(sweepParallelism('Discrete')).toMatch(/independent.*number of tasks/)
    expect(sweepParallelism('Fast')).toMatch(/not split over tasks/)
    expect(sweepParallelism('Interpolating')).toMatch(/in rounds/)
  })
})

describe('memory per task', () => {
  it('memPerNodeGB: --mem, or --mem-per-cpu x the cores of a node, else unknown', () => {
    expect(memPerNodeGB({ mem: '256G' })).toBe(256)
    expect(memPerNodeGB({ mem_per_cpu: '4G', ntasks: 2, cpus: 8 })).toBe(64)
    expect(memPerNodeGB({ mem_per_cpu: '4G', nodes: 2, ntasks: 4, cpus: 8 })).toBe(64) // 2 tasks per node x 8 CPUs x 4G
    expect(memPerNodeGB({})).toBeNull()
  })

  it('memoryProblem: tasks per node x the memory one task needs must fit the node memory the job asks for', () => {
    // An example job that needs 150 GB per process (made-up figures): 1 task x 64 CPUs, 256G.
    expect(memoryProblem({ ntasks: 1, cpus: 64, mem: '256G' }, 150)).toBeNull()
    expect(memoryProblem({ ntasks: 2, cpus: 32, mem: '256G' }, 150)).toBe(
      '2 tasks per node × 150 GB = 300 GB is more than the 256 GB per node this job asks for: use fewer tasks per node (more nodes), or more memory.')
    expect(memoryProblem({ nodes: 2, ntasks: 2, cpus: 32, mem: '256G' }, 150)).toBeNull() // one task per node
    expect(memoryProblem({ ntasks: 8, cpus: 8, mem: '256G' }, null)).toBeNull() // no figure from the log: no claim
    expect(memoryProblem({ ntasks: 8, cpus: 8 }, 150)).toBeNull() // memory not set: nothing to compare
  })
})
