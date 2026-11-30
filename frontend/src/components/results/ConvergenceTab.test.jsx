import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ConvergenceTab, { Table } from './ConvergenceTab.jsx'
import MeshStatsTab from './MeshStatsTab.jsx'

// ConvergenceTab (Results page) shows the adaptive convergence of a setup as AEDT exported it:
// data.convergence = {raw: text, tables: [{title, columns, rows}]}. The first all-numeric column (normally "Pass") is the
// x axis; any other all-numeric column (null cells allowed) can be plotted against it. By default ONE column is plotted:
// the first whose name says delta / error / change / diff, else the second numeric column, on a log y axis (it can be
// switched to linear). The stop criteria the report states (data.convergence.criteria: [{name, target, current,
// converged}]) are listed above the plot, and each target is a dashed marker line on the plot of its own column only.
// With several tables a picker chooses one (and resets the plotted columns). The table itself is listed below
// (numbers to 6 significant digits, blank cells as "—"), and the raw export is kept in a collapsed box. Without
// convergence data, or when it could not be parsed as a table, it says so (and shows the raw text).
// MeshStatsTab (also here, it reuses Table) shows data.mesh_stats: each table's last row - the final pass - as cards,
// then the table; the raw export is open when nothing could be parsed.
// The plot is a LineChart, stubbed to expose its inputs.

vi.mock('../LineChart.jsx', () => ({
  default: (p) => <pre data-testid="chart">{JSON.stringify({ series: p.series, xLabel: p.xLabel, yLabel: p.yLabel, logY: p.logY, markers: p.markers, padX: p.padX, ticks: [1, 2.5, 0.123456].map(p.xFormat) })}</pre>,
}))
const chart = () => JSON.parse(screen.getByTestId('chart').textContent)

const T1 = {
  title: 'Adaptive passes',
  columns: ['Pass', 'Tetrahedra', 'Max Mag. Delta S', 'Status'],
  rows: [[1, 1000, null, 'ok'], [2, 1500, 0.02, 'ok'], [3, 2100, 0.0004, 'converged']],
}
const T2 = { title: '', columns: ['Pass', 'Freq (GHz)', 'Q'], rows: [[1, 5.1, 1e6], [2, 5.05, 2e6]] }

describe('ConvergenceTab', () => {
  it('says when nothing was exported', () => {
    render(<ConvergenceTab data={{}} />)
    expect(screen.getByText('No convergence data was exported for this setup.')).toBeInTheDocument()
  })

  it('shows the raw text when no table could be read', () => {
    render(<ConvergenceTab data={{ convergence: { raw: 'PASS 1 ... garbled', tables: [] } }} />)
    expect(screen.getByText(/could not be read as a table/)).toBeInTheDocument()
    expect(screen.getByText('PASS 1 ... garbled')).toBeInTheDocument()
  })

  it('plots the delta column against the pass by default; text columns are not offered', () => {
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1] } }} />)
    const c = chart()
    expect(c.xLabel).toBe('Pass')
    expect(c.yLabel).toBe('Max Mag. Delta S')
    expect(c.series).toEqual([{ id: '2', label: 'Max Mag. Delta S', color: '#2f6fed', x: [1, 2, 3], y: [null, 0.02, 0.0004] }])
    const list = screen.getByRole('list', { name: 'Convergence columns' })
    expect([...list.querySelectorAll('label')].map((l) => l.textContent)).toEqual(['Tetrahedra', 'Max Mag. Delta S'])
    expect(screen.getByText('Plot against Pass')).toBeInTheDocument()
  })

  it('pass numbers are written as integers, other x values to 3 digits', () => {
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1] } }} />)
    expect(chart().ticks).toEqual(['1', '2.5', '0.123'])
  })

  it('without a delta column the second numeric column is plotted', () => {
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T2] } }} />)
    expect(chart().yLabel).toBe('Freq (GHz)')
  })

  it('ticking more columns plots them together with no single y label; unticking all leaves an empty plot', () => {
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1] } }} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tetrahedra' }))
    expect(chart().series.map((s) => s.label)).toEqual(['Max Mag. Delta S', 'Tetrahedra'])
    expect(chart().series.map((s) => s.color)).toEqual(['#2f6fed', '#d64545'])
    expect(chart().yLabel).toBe('')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tetrahedra' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Max Mag. Delta S' }))
    expect(chart().series).toEqual([])
  })

  it('the y axis is logarithmic, and can be switched to linear', () => {
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1] } }} />)
    expect(chart().logY).toBe(true)
    expect(chart().padX).toBe(0.06) // the first and last pass are not drawn on the frame
    fireEvent.click(screen.getByLabelText(/Log y axis/))
    expect(chart().logY).toBe(false)
  })

  it('adds the mesh size and matrix size of each pass from the solver profile, and leaves out the report’s Solved Elements', () => {
    const t25 = { title: '', columns: ['Pass Number', 'Solved Elements', 'Max Mag. Delta S'], rows: [[1, 100000, null], [2, 150000, 0.02], [3, 150400, 0.004]] }
    const pass = (n, steps) => ({ name: `Adaptive Pass ${n} Group`, props: {}, children: steps })
    const step = (name, props) => ({ name, props, children: [] })
    const profile = { tree: [{ name: 'Setup1', props: {}, children: [{ name: 'Adaptive Meshing Group', props: {}, children: [
      pass(1, [step('Simulation Setup', { Tetrahedra: '100000' }), step('Matrix Solve', { 'Matrix size': '120000' })]),
      pass(2, [step('Adaptive Refine', { Tetrahedra: '150,000' }), step('Simulation Setup', { Tetrahedra: '1' })]),
    ] }] }] }
    const { unmount } = render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [t25] }, profile }} />)
    expect([...document.querySelectorAll('th')].map((th) => th.textContent)).toEqual(
      ['Pass Number', 'Tetrahedra', 'Matrix size', 'Max Mag. Delta S'])
    expect(screen.queryByRole('checkbox', { name: 'Solved Elements' })).toBeNull()
    expect([...document.querySelectorAll('tbody tr')].map((tr) => tr.children[1].textContent)).toEqual(['100000', '150000', '—'])
    expect([...document.querySelectorAll('tbody tr')].map((tr) => tr.children[2].textContent)).toEqual(['120000', '—', '—'])
    expect(screen.getByRole('checkbox', { name: 'Matrix size' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tetrahedra' }))
    expect(chart().series.find((s) => s.label === 'Tetrahedra').y).toEqual([100000, 150000, null])
    unmount()
    // Q3D / Q2D profiles count triangles
    const tri = { tree: [pass(1, [step('Mesh', { Triangles: '1200' })])] }
    const r = render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [t25] }, profile: tri }} />)
    expect(screen.getByRole('checkbox', { name: 'Triangles' })).toBeInTheDocument()
    r.unmount()
    // no profile: the table as it is; a report with its own Tetrahedra column (older AEDT) only gets the matrix size
    const a = render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [t25] } }} />)
    expect(screen.queryByRole('checkbox', { name: 'Tetrahedra' })).toBeNull()
    expect([...document.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['Pass Number', 'Max Mag. Delta S'])
    a.unmount()
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1] }, profile }} />)
    expect([...document.querySelectorAll('th')].map((th) => th.textContent)).toEqual(
      ['Pass', 'Matrix size', 'Tetrahedra', 'Max Mag. Delta S', 'Status'])
  })

  it('the stop criterion is stated above the plot and its target is a dashed line on its own column', () => {
    const criteria = [{ name: 'Max Mag. Delta S', target: 0.002, current: 0.0004, converged: true }]
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1], criteria } }} />)
    expect(screen.getByRole('list', { name: 'Stop criteria' })).toHaveTextContent(
      'Stop criterion: Max Mag. Delta S below 0.002 - converged (last 0.0004)')
    expect(chart().markers).toEqual([{ label: 'stop: Max Mag. Delta S = 0.002', y: 0.002 }])
    // another column alone: the target is in other units, so no line
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tetrahedra' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Max Mag. Delta S' }))
    expect(chart().markers).toEqual([])
  })

  it('a criterion that did not converge says so; one without a target or without criteria shows nothing', () => {
    const { unmount } = render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1], criteria: [
      { name: 'Max Mag. Delta S', target: 0.0001, current: 0.0004, converged: false },
      { name: 'Delta Freq', target: null, current: null, converged: null },
    ] } }} />)
    expect(screen.getByRole('list', { name: 'Stop criteria' })).toHaveTextContent(
      'Stop criterion: Max Mag. Delta S below 0.0001 - not converged (last 0.0004)')
    expect(screen.getAllByRole('listitem').filter((li) => /Stop criterion/.test(li.textContent))).toHaveLength(1)
    unmount()
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1] } }} />)
    expect(screen.queryByRole('list', { name: 'Stop criteria' })).toBeNull()
    expect(chart().markers).toEqual([])
  })

  it('with several tables a picker chooses one (untitled ones are numbered) and the plotted columns reset', () => {
    render(<ConvergenceTab data={{ convergence: { raw: 'r', tables: [T1, T2] } }} />)
    const pick = screen.getByLabelText('Table')
    expect([...pick.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Adaptive passes', 'Table 2'])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tetrahedra' }))
    fireEvent.change(pick, { target: { value: '1' } })
    expect(chart().series.map((s) => s.label)).toEqual(['Freq (GHz)'])
    expect(screen.getByRole('cell', { name: '5.05' })).toBeInTheDocument()
  })

  it('lists the table with numbers to 6 digits (tiny ones in exponent form), blanks as a dash, text as is, and keeps the raw export', () => {
    render(<ConvergenceTab data={{ convergence: { raw: 'the raw export', tables: [T1] } }} />)
    expect(screen.getByRole('columnheader', { name: 'Max Mag. Delta S' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '4.000e-4' })).toBeInTheDocument() // below 1e-3: exponent form
    expect(screen.getByRole('cell', { name: '—' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: 'converged' })).toBeInTheDocument()
    expect(screen.getByText('the raw export').closest('details')).not.toHaveAttribute('open')
  })
})

describe('Table', () => {
  it('writes very small and very large numbers in exponent form, whole numbers (counts) in full', () => {
    render(<Table table={{ columns: ['a', 'b', 'c'], rows: [[0.00001234, 12345678.5, 2500000]] }} />)
    expect(screen.getByRole('cell', { name: '1.234e-5' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '1.235e+7' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '2500000' })).toBeInTheDocument()
  })
})

describe('MeshStatsTab', () => {
  it('says when nothing was exported', () => {
    render(<MeshStatsTab data={{}} />)
    expect(screen.getByText('No mesh statistics were exported for this setup.')).toBeInTheDocument()
  })

  it('shows the final pass of every table as cards, with the table title', () => {
    const stats = { raw: 'r', tables: [{ title: 'Solid statistics', columns: ['Pass', 'Tets', 'Note'], rows: [[1, 10, 'a'], [2, 20, null]] }] }
    render(<MeshStatsTab data={{ mesh_stats: stats }} />)
    expect(screen.getByRole('heading', { name: 'Solid statistics' })).toBeInTheDocument()
    const cards = screen.getByLabelText('Final pass')
    expect([...cards.querySelectorAll('.results-card')].map((c) => c.textContent)).toEqual(['Pass2', 'Tets20', 'Note—'])
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(3)
    expect(screen.getByText('Raw export').closest('details')).not.toHaveAttribute('open')
  })

  it('a table without rows has no cards; with no tables the raw export is opened', () => {
    const { unmount } = render(<MeshStatsTab data={{ mesh_stats: { raw: 'r', tables: [{ title: '', columns: ['Pass'], rows: [] }] } }} />)
    expect(screen.queryByLabelText('Final pass')).toBeNull()
    unmount()
    render(<MeshStatsTab data={{ mesh_stats: { raw: 'garbled stats' } }} />)
    expect(screen.getByText(/could not be read as a table/)).toBeInTheDocument()
    expect(screen.getByText('garbled stats').closest('details')).toHaveAttribute('open')
  })
})
