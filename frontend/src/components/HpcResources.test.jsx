import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import HpcResources from './HpcResources.jsx'

const RES = {
  title: 'Cluster resources', source: 'https://hpc.example.edu/r', updated: 'today', summary: 'Lots of cores.',
  tables: [
    { title: 'Partitions', partitions: true },
    { title: 'Node types', columns: ['CPU', 'CPUs/node', 'Partitions'], partition_column: 2,
      rows: [['cpu-a', 64, 'main, big'], ['cpu-b', 32, 'gpu']], note: 'Logical CPUs.' },
  ],
}
const PARTS = [{ name: 'main', purpose: 'General' }, { name: 'gpu', purpose: 'GPUs' }]

describe('HpcResources', () => {
  it('collapsed until opened; tables with the chosen partition highlighted', () => {
    const { container } = render(<HpcResources resources={RES} partitions={PARTS} partition="main" />)
    const details = container.querySelector('details')
    expect(details.open).toBe(false)
    fireEvent.click(screen.getByText('Cluster resources'))
    expect(screen.getByText('cpu-a').closest('tr')).toHaveClass('hpc-res-hit')
    expect(screen.getByText('cpu-b').closest('tr')).not.toHaveClass('hpc-res-hit')
    expect(screen.getByText('General').closest('tr')).toHaveClass('hpc-res-hit')
    expect(screen.getByText('Logical CPUs.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Source/ })).toHaveAttribute('href', 'https://hpc.example.edu/r')
  })

  it('nothing without tables', () => {
    const { container } = render(<HpcResources resources={null} partitions={[]} partition="" />)
    expect(container).toBeEmptyDOMElement()
  })
})

// The reference card comes from the site config (GET /api/hpc/config ->
// hpc.resources). A table flagged `partitions: true` is drawn from the
// `partitions` prop (name + purpose); other tables are drawn as given, with
// `partition_column` naming the column (comma-separated partition list) used
// to highlight rows on the chosen partition.
describe('HpcResources: details', () => {
  it('shows the summary, the "last updated" note and the highlighted partition name', () => {
    render(<HpcResources resources={RES} partitions={PARTS} partition="main" />)
    expect(screen.getByText('Lots of cores.')).toBeInTheDocument()
    expect(screen.getByText('(last updated today)')).toBeInTheDocument()
    expect(screen.getByText(/rows on the/)).toHaveTextContent('Highlighted: rows on the main partition.')
  })

  it('draws the partitions table from the partitions prop and other tables from their columns/rows', () => {
    render(<HpcResources resources={RES} partitions={PARTS} partition="" />)
    expect(screen.getByRole('heading', { name: 'Partitions' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Purpose' })).toBeInTheDocument()
    expect(screen.getByText('GPUs')).toBeInTheDocument()
    for (const c of ['CPU', 'CPUs/node']) expect(screen.getByRole('columnheader', { name: c })).toBeInTheDocument()
    expect(screen.getByText('64')).toBeInTheDocument() // numbers are stringified
  })

  it('highlights nothing when no partition is chosen (and says nothing about it)', () => {
    const { container } = render(<HpcResources resources={RES} partitions={PARTS} partition="" />)
    expect(container.querySelectorAll('.hpc-res-hit')).toHaveLength(0)
    expect(screen.queryByText(/Highlighted/)).toBeNull()
  })

  it('matches whole partition names in the list, not substrings', () => {
    const res = { title: 'R', tables: [{ title: 'T', columns: ['n', 'p'], partition_column: 1,
      rows: [['x', 'main-long, gpu'], ['y', ' main ']] }] }
    render(<HpcResources resources={res} partitions={[]} partition="main" />)
    expect(screen.getByText('x').closest('tr')).not.toHaveClass('hpc-res-hit')
    expect(screen.getByText('y').closest('tr')).toHaveClass('hpc-res-hit')
  })

  it('never highlights rows of a table without a partition column', () => {
    const res = { title: 'R', tables: [{ title: 'GPUs', columns: ['GPU', 'Partitions'], rows: [['a100', 'main']] }] }
    render(<HpcResources resources={res} partitions={[]} partition="main" />)
    expect(screen.getByText('a100').closest('tr')).not.toHaveClass('hpc-res-hit')
  })

  it('leaves out the source link, summary and "updated" note when the config has none', () => {
    const res = { title: 'R', tables: [{ title: 'T', columns: ['a'], rows: [['1']] }] }
    render(<HpcResources resources={res} partitions={[]} partition="" />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByText(/last updated/)).toBeNull()
  })

  it('renders nothing for an empty table list', () => {
    const { container } = render(<HpcResources resources={{ title: 'R', tables: [] }} partitions={[]} partition="" />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('HpcResources: the nodes read from the cluster', () => {
  const GPU_NODE = {
    name: 'gpu-01', partitions: ['gpu'], arch: 'x86_64', cpus: 64, cpus_alloc: 32, memory_mb: 262144,
    memory_alloc_mb: 245760, gpus: [{ type: 'a100', count: 2 }], gpus_alloc: 1, features: ['avx2', 'a100'], state: 'MIXED',
  }

  it('lists the nodes of the user\'s partitions - also for a cluster whose site entry has no tables', () => {
    render(<HpcResources resources={{ title: 'Example cluster resources', summary: 'Example GPU nodes.', tables: [] }} partitions={[]}
      partition="gpu" nodes={[GPU_NODE]} />)
    const table = screen.getByRole('table', { name: 'Nodes of your partitions' })
    const row = within(table).getByText('gpu-01').closest('tr')
    expect(row).toHaveClass('hpc-res-hit')
    expect(within(row).getByText('x86_64')).toBeInTheDocument()
    expect(within(row).getByText('32 / 64')).toBeInTheDocument()
    expect(within(row).getByText('16 GB / 256 GB')).toBeInTheDocument()
    expect(within(row).getByText('2 × a100 (1 in use)')).toBeInTheDocument()
  })

  it('stays visible with the summary and why the node list is missing when it could not be read', () => {
    render(<HpcResources resources={{ title: 'Example cluster resources', summary: 'Example GPU nodes.', tables: [] }} partitions={[]}
      nodesError="Not Found" />)
    expect(screen.getByText('Example cluster resources')).toBeInTheDocument()
    expect(screen.getByText(/could not be read from the cluster: Not Found/)).toHaveTextContent(/restart it/)
  })

  it('shows nothing without tables or nodes', () => {
    const { container } = render(<HpcResources resources={{ tables: [] }} partitions={[]} nodes={[]} />)
    expect(container).toBeEmptyDOMElement()
  })
})
