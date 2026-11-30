import { describe, expect, it } from 'vitest'
import { checkSlurm, memGB, partitionLimits } from './checkSlurm.js'

const RES = {
  tables: [
    { title: 'Partitions', partitions: true },
    { title: 'Nodes', columns: ['CPU', 'CPUs/node', 'Memory/node', 'Partitions'], partition_column: 3,
      rows: [['a', 64, '128 GB', 'cpu, bigmem'], ['b', 24, '64 GB', 'cpu'], ['c', 64, '1024 GB', 'bigmem']] },
  ],
}

describe('checkSlurm', () => {
  it('needs cores and memory', () => {
    expect(checkSlurm({})).toEqual([
      'Say how many cores the job needs: CPUs per task (and/or tasks, tasks per node).',
      'Say how much memory the job needs: memory per node or memory per CPU.',
    ])
    expect(checkSlurm({ cpus: 8, mem: '32G' })).toEqual([])
    expect(checkSlurm({ ntasks: 4, mem_per_cpu: '2G', time: '1-00:00:00' })).toEqual([])
  })

  it('formats and consistency', () => {
    expect(checkSlurm({ cpus: 8, mem: '32G', mem_per_cpu: '4G' })[0]).toMatch(/not both/)
    expect(checkSlurm({ cpus: 8, mem: '32 GB' })[0]).toMatch(/like 32G/)
    expect(checkSlurm({ cpus: '2.5', mem: '8G' })[0]).toMatch(/whole number/)
    expect(checkSlurm({ cpus: 8, mem: '8G', time: 'soon' })[0]).toMatch(/Time limit/)
    expect(checkSlurm({ nodes: 2, ntasks: 10, ntasks_per_node: 4, mem: '8G' })[0]).toMatch(/do not fit/)
    // GPUs: a count, optionally with its type
    expect(checkSlurm({ cpus: 8, mem: '8G', gpus: 'a100:2', gpus_per_node: '2' })).toEqual([])
    expect(checkSlurm({ cpus: 8, mem: '8G', gpus: '0' })[0]).toMatch(/GPUs must be a count/)
    expect(checkSlurm({ cpus: 8, mem: '8G', gpus_per_node: 'four' })[0]).toMatch(/GPUs per node must be a count/)
  })

  it("against the partition's biggest node", () => {
    expect(partitionLimits(RES, 'cpu')).toEqual({ cpus: 64, memGB: 128 })
    expect(partitionLimits(RES, 'nope')).toBeNull()
    const opts = { resources: RES, partition: 'cpu' }
    expect(checkSlurm({ cpus: 64, mem: '128G' }, opts)).toEqual([])
    expect(checkSlurm({ ntasks_per_node: 4, cpus: 32, mem: '8G' }, opts)[0]).toMatch(/128 CPUs per node .* \(64\)/)
    expect(checkSlurm({ cpus: 8, mem: '500G' }, opts)[0]).toMatch(/500 GB per node .* \((128 GB)\)/)
    expect(checkSlurm({ cpus: 32, mem_per_cpu: '16G' }, opts)[0]).toMatch(/512 GB/)
    expect(checkSlurm({ cpus: 8, mem: '500G' }, { resources: RES, partition: 'bigmem' })).toEqual([])
  })

  it('memory units', () => {
    expect(memGB('32G')).toBe(32)
    expect(memGB('2048')).toBe(2) // MB by default
    expect(memGB('1T')).toBe(1024)
    expect(memGB('x')).toBeNull()
  })
})

// checkSlurm runs on the HPC page before a job script is made. The slurm
// object mirrors the form: nodes, ntasks, ntasks_per_node, cpus (per task),
// mem (per node), mem_per_cpu, time. Values may be numbers or strings.
// Basic format/consistency errors come first; only if there are none is the
// request checked against the biggest node of the chosen partition.
describe('checkSlurm: counts', () => {
  it.each([
    ['nodes', 'Nodes'],
    ['ntasks', 'Tasks'],
    ['ntasks_per_node', 'Tasks per node'],
    ['cpus', 'CPUs per task'],
  ])('%s must be a whole number above 0', (key, label) => {
    const msg = `${label} must be a whole number above 0.`
    for (const bad of ['0', 0, '-1', 'x', '1.5']) {
      expect(checkSlurm({ cpus: 1, mem: '8G', [key]: bad })).toContain(msg)
    }
    expect(checkSlurm({ cpus: 1, mem: '8G', [key]: ' 4 ' })).not.toContain(msg) // trimmed
  })

  it('blank or null counts are simply not set', () => {
    expect(checkSlurm({ nodes: '', ntasks: null, cpus: 4, mem: '8G' })).toEqual([])
  })

  it('any one of cpus / ntasks / ntasks_per_node is enough to say how many cores', () => {
    expect(checkSlurm({ ntasks_per_node: 4, mem: '8G' })).toEqual([])
    expect(checkSlurm({ nodes: 2, mem: '8G' })[0]).toMatch(/how many cores/)
  })

  it('fewer tasks than nodes cannot spread', () => {
    expect(checkSlurm({ nodes: 3, ntasks: 2, mem: '8G' })).toEqual(['2 task(s) cannot spread over 3 nodes.'])
  })

  it('tasks that exactly fill nodes × tasks-per-node fit', () => {
    expect(checkSlurm({ nodes: 2, ntasks: 8, ntasks_per_node: 4, mem: '8G' })).toEqual([])
    expect(checkSlurm({ nodes: 2, ntasks: 9, ntasks_per_node: 4, mem: '8G' })).toEqual([
      '9 tasks do not fit on 2 node(s) × 4 per node.',
    ])
  })

  it('reports every basic problem at once', () => {
    expect(checkSlurm({ cpus: 'x', mem: 'lots', time: 'soon' })).toEqual([
      'CPUs per task must be a whole number above 0.',
      'Memory per node must look like 32G (a whole number, optional K/M/G/T).',
      'Time limit must look like 04:00:00 or 1-00:00:00.',
    ])
  })
})

describe('checkSlurm: memory and time formats', () => {
  it.each(['32G', '32g', '4096', '512M', '1T', '100K'])('accepts memory %s', (m) => {
    expect(checkSlurm({ cpus: 1, mem: m })).toEqual([])
    expect(checkSlurm({ cpus: 1, mem_per_cpu: m })).toEqual([])
  })

  it.each(['32 GB', '1.5G', 'G', '32GB', '-4G'])('rejects memory %s', (m) => {
    expect(checkSlurm({ cpus: 1, mem: m })[0]).toMatch(/Memory per node must look like 32G/)
    expect(checkSlurm({ cpus: 1, mem_per_cpu: m })[0]).toMatch(/Memory per CPU must look like 4G/)
  })

  it.each(['30', '4:00', '04:00:00', '1-00:00:00', '2-12', '2-12:30'])('accepts time %s', (t) => {
    expect(checkSlurm({ cpus: 1, mem: '1G', time: t })).toEqual([])
  })

  it.each(['1-', '04:000', 'a:b', '1:2:3:4', '-1'])('rejects time %s', (t) => {
    expect(checkSlurm({ cpus: 1, mem: '1G', time: t })).toEqual(['Time limit must look like 04:00:00 or 1-00:00:00.'])
  })
})

describe('checkSlurm: against the partition', () => {
  const opts = { resources: RES, partition: 'cpu' } // biggest cpu node: 64 CPUs, 128 GB

  it('spreads ntasks over the nodes when tasks-per-node is not given', () => {
    // 8 tasks on 2 nodes = 4 per node, × 16 CPUs = 64 per node: fits.
    expect(checkSlurm({ nodes: 2, ntasks: 8, cpus: 16, mem: '8G' }, opts)).toEqual([])
    expect(checkSlurm({ nodes: 2, ntasks: 8, cpus: 17, mem: '8G' }, opts)).toEqual([
      '68 CPUs per node is more than the biggest cpu node has (64).',
    ])
    // ntasks alone = all on one node.
    expect(checkSlurm({ ntasks: 65, mem: '8G' }, opts)[0]).toMatch(/^65 CPUs per node/)
  })

  it('memory per CPU is multiplied by the cores on a node', () => {
    expect(checkSlurm({ cpus: 16, mem_per_cpu: '8G' }, opts)).toEqual([]) // 128 GB
    expect(checkSlurm({ cpus: 17, mem_per_cpu: '8G' }, opts)).toEqual([
      '136 GB per node is more than the biggest cpu node has (128 GB).',
    ])
  })

  it('reports both CPU and memory overruns', () => {
    expect(checkSlurm({ cpus: 128, mem: '1T' }, opts)).toHaveLength(2)
  })

  it('skips the partition check when there are basic errors', () => {
    expect(checkSlurm({ cpus: 128, mem: '1T', time: 'x' }, opts)).toEqual(['Time limit must look like 04:00:00 or 1-00:00:00.'])
  })

  it('skips it with no partition, no resources, or an unknown partition', () => {
    const huge = { cpus: 1000, mem: '9T' }
    expect(checkSlurm(huge)).toEqual([])
    expect(checkSlurm(huge, { resources: RES, partition: '' })).toEqual([])
    expect(checkSlurm(huge, { resources: null, partition: 'cpu' })).toEqual([])
    expect(checkSlurm(huge, { resources: RES, partition: 'nope' })).toEqual([])
  })
})

describe('partitionLimits', () => {
  it('is null without a partition or without tables', () => {
    expect(partitionLimits(RES, '')).toBeNull()
    expect(partitionLimits(null, 'cpu')).toBeNull()
    expect(partitionLimits({}, 'cpu')).toBeNull()
  })

  it('takes the biggest CPUs and memory over all nodes on the partition', () => {
    expect(partitionLimits(RES, 'bigmem')).toEqual({ cpus: 64, memGB: 1024 })
  })

  it('skips the partitions table and tables without a partition column or size columns', () => {
    const res = {
      tables: [
        { title: 'GPUs', columns: ['GPU', 'Partitions'], partition_column: 1, rows: [['a100', 'cpu']] },
        { title: 'No column', columns: ['CPUs/node'], rows: [[999]] },
        { title: 'Nodes', columns: ['Mem / node', 'Partitions'], partition_column: 1, rows: [['256 GB', 'cpu']] },
      ],
    }
    // Only a memory column here: cpus stays unknown (null).
    expect(partitionLimits(res, 'cpu')).toEqual({ cpus: null, memGB: 256 })
  })

  it('uses the first table that has the partition, not later ones', () => {
    const res = {
      tables: [
        { columns: ['CPUs/node', 'P'], partition_column: 1, rows: [[8, 'x']] },
        { columns: ['CPUs/node', 'P'], partition_column: 1, rows: [[16, 'cpu'], [99, 'other']] },
        { columns: ['CPUs/node', 'P'], partition_column: 1, rows: [[128, 'cpu']] },
      ],
    }
    expect(partitionLimits(res, 'cpu')).toEqual({ cpus: 16, memGB: null })
  })
})

describe('memGB', () => {
  it('handles K, M, lowercase units, whitespace and plain numbers', () => {
    expect(memGB('1048576K')).toBe(1)
    expect(memGB('512M')).toBe(0.5)
    expect(memGB('8g')).toBe(8)
    expect(memGB(' 16G ')).toBe(16)
    expect(memGB(1024)).toBe(1)
    expect(memGB(null)).toBeNull()
    expect(memGB('')).toBeNull()
    expect(memGB('1.5G')).toBeNull()
  })
})
